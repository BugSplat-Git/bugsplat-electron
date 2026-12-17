import type { BugSplatAttachment } from 'bugsplat';
import { BrowserWindow, app, type NativeImage } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../shared/logger';
import { sessionNowMs, sessionStartMs } from './clock';
import type { ResolvedReplayOptions } from './options';
import { REPLAY_FILE, ReplayRing } from './replay-ring';
import type { RunRegistry } from './runs';

/** JPEG quality of each screenshot, and of the second try when one doesn't fit its slot. */
export const JPEG_QUALITY = 60;
export const FALLBACK_JPEG_QUALITY = 30;

/** The window surface replay needs; a `BrowserWindow` has it. */
export interface CaptureWindow {
    isDestroyed(): boolean;
    isVisible(): boolean;
    isMinimized(): boolean;
    webContents: {
        capturePage(): Promise<NativeImage>;
        executeJavaScript(code: string): Promise<unknown>;
    };
}

export interface ReplayDeps {
    directory: string;
    /** The run the recording belongs to (`RunRegistry.runId`), written as its session id. */
    runId: string;
    sdkVersion: string;
    logger: Logger;
    app: Pick<typeof app, 'on' | 'removeListener'>;
    focused: () => CaptureWindow | null;
    windows: () => CaptureWindow[];
    /** Unix milliseconds. */
    now: () => number;
    sessionStartMs: number;
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (handle: unknown) => void;
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
}

/** The recording of a run: `replay` in its run directory. */
export function replayDirectoryOf(runDirectory: string): string {
    return join(runDirectory, 'replay');
}

function usable(win: CaptureWindow | null | undefined): win is CaptureWindow {
    try {
        return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
    } catch {
        return false;
    }
}

/**
 * Owns the recording: a screenshot of the focused window (or the window focused last, while the
 * app is in the background) every `intervalMs`, scaled and saved as JPEG into a BSR1 ring. The
 * ring is also kept in `bugsplat-replay.bsr` in the run's directory, updated with every frame,
 * so it is on disk when the main process crashes. Hidden and minimized windows are skipped, and
 * so is a screenshot identical to the previous one.
 */
export class ReplayController {
    readonly ring: ReplayRing;
    private paused = false;
    /** Bumped on every pause, so a screenshot started before it is never kept. */
    private generation = 0;
    private timer: unknown = null;
    private capturing = false;
    private failing = false;
    /** Windows whose renderer hasn't answered the last check yet. */
    private readonly busy = new WeakSet<CaptureWindow['webContents']>();
    private lastFocused: CaptureWindow | null = null;
    private previous: Buffer | null = null;
    private uninstall: (() => void) | null = null;

    constructor(
        readonly options: ResolvedReplayOptions,
        private readonly deps: ReplayDeps,
    ) {
        this.ring = new ReplayRing(
            {
                slotCount: options.frameCount,
                slotCapacity: options.slotCapacity,
                intervalMs: options.intervalMs,
                maxSize: options.maxSize,
                sessionStartMs: deps.sessionStartMs,
                sdkVersion: deps.sdkVersion,
                runId: deps.runId,
            },
            deps.logger,
        );
    }

    get directory(): string {
        return this.deps.directory;
    }

    /** Written into the recording; a hang report saved for the next launch carries it too. */
    get runId(): string {
        return this.deps.runId;
    }

    get isPaused(): boolean {
        return this.paused;
    }

    /** Create the directory and the file the recording is kept in. */
    prepareDirectory(): void {
        try {
            mkdirSync(this.deps.directory, { recursive: true, mode: 0o700 });
        } catch (error) {
            this.deps.logger.warn(`replay: cannot prepare ${this.deps.directory}`, error);
            return;
        }
        this.ring.openFile(join(this.deps.directory, REPLAY_FILE));
    }

    install(): () => void {
        const onFocus = (_event: unknown, win: CaptureWindow): void => {
            this.lastFocused = win;
        };
        this.deps.app.on('browser-window-focus', onFocus as never);
        this.start();
        this.uninstall = () => {
            this.deps.app.removeListener('browser-window-focus', onFocus as never);
            this.stop();
        };
        return this.uninstall;
    }

    /** Stop taking screenshots; the ones already taken are kept. */
    pause(): void {
        if (this.paused) {
            return;
        }
        this.paused = true;
        this.generation++;
        this.stop();
    }

    resume(): void {
        if (!this.paused) {
            return;
        }
        this.paused = false;
        if (this.uninstall) {
            this.start();
        }
    }

    /** The recording, copied from memory; `[]` before the first screenshot. */
    attachments(): Promise<BugSplatAttachment[]> {
        return Promise.resolve(
            this.ring.frameCount
                ? [{ filename: REPLAY_FILE, data: new Uint8Array(this.ring.snapshot()) }]
                : [],
        );
    }

    /** Stop for good and close the file (the recording stays on disk). */
    close(): void {
        this.uninstall?.();
        this.uninstall = null;
        this.ring.closeFile();
    }

    /** @internal Take one screenshot now. */
    async capture(): Promise<void> {
        if (this.paused || this.capturing) {
            return;
        }
        const win = this.target();
        if (!win) {
            return;
        }
        const generation = this.generation;
        const current = (): boolean => !this.paused && generation === this.generation;
        this.capturing = true;
        try {
            // The window may have been hidden or minimized while its renderer was asked.
            if (!(await this.responsive(win)) || !current() || !usable(win)) {
                return;
            }
            // Stamped before the page is read back and encoded, as the other SDKs do.
            const time = this.deps.now();
            const image = await win.webContents.capturePage();
            if (!current() || image.isEmpty()) {
                return;
            }
            this.store(image, time);
            this.failing = false;
        } catch (error) {
            // A window closing or a renderer gone mid-capture; the next tick tries again.
            if (!this.failing) {
                this.deps.logger.log('replay: screenshot failed', error);
            }
            this.failing = true;
        } finally {
            this.capturing = false;
        }
    }

    /**
     * Whether the window's renderer runs JavaScript within one interval. A screenshot of a busy
     * renderer can keep Chromium from ever finding it unresponsive, which would hide the hang
     * from BugSplat, so none is taken until it answers again.
     */
    private async responsive(win: CaptureWindow): Promise<boolean> {
        const contents = win.webContents;
        if (this.busy.has(contents)) {
            return false;
        }
        this.busy.add(contents);
        let timer: unknown;
        const answered = contents.executeJavaScript('0').then(
            () => {
                this.busy.delete(contents);
                return true;
            },
            () => {
                this.busy.delete(contents);
                return false;
            },
        );
        const late = new Promise<false>((resolve) => {
            timer = this.deps.setTimeout(() => resolve(false), this.options.intervalMs);
        });
        try {
            return await Promise.race([answered, late]);
        } finally {
            this.deps.clearTimeout(timer);
        }
    }

    private store(image: NativeImage, time: number): void {
        const { width, height } = image.getSize();
        const longEdge = Math.max(width, height);
        const max = this.options.maxSize;
        const scaled =
            longEdge > max
                ? image.resize({
                      width: Math.max(1, Math.round((width * max) / longEdge)),
                      height: Math.max(1, Math.round((height * max) / longEdge)),
                      quality: 'good',
                  })
                : image;
        let jpeg = scaled.toJPEG(JPEG_QUALITY);
        if (jpeg.length > this.options.slotCapacity) {
            jpeg = scaled.toJPEG(FALLBACK_JPEG_QUALITY);
        }
        if (this.previous?.equals(jpeg)) {
            return;
        }
        const size = scaled.getSize();
        if (this.ring.add(jpeg, size.width, size.height, time)) {
            this.previous = jpeg;
        }
    }

    private target(): CaptureWindow | null {
        const focused = this.deps.focused();
        if (usable(focused)) {
            return focused;
        }
        if (usable(this.lastFocused)) {
            return this.lastFocused;
        }
        return this.deps.windows().find(usable) ?? null;
    }

    private start(): void {
        if (this.timer === null) {
            this.timer = this.deps.setInterval(() => void this.capture(), this.options.intervalMs);
        }
    }

    private stop(): void {
        if (this.timer !== null) {
            this.deps.clearInterval(this.timer);
            this.timer = null;
        }
    }
}

export function installReplay(
    options: ResolvedReplayOptions,
    logger: Logger,
    run: Pick<RunRegistry, 'directory' | 'runId'>,
    sdkVersion: string,
): ReplayController {
    const replay = new ReplayController(options, {
        directory: replayDirectoryOf(run.directory),
        runId: run.runId,
        sdkVersion,
        logger,
        app,
        focused: () => BrowserWindow.getFocusedWindow(),
        windows: () => BrowserWindow.getAllWindows(),
        now: sessionNowMs,
        sessionStartMs: sessionStartMs(),
        setInterval: (fn, ms) => {
            const timer = setInterval(fn, ms);
            // Screenshots never keep the app alive.
            timer.unref?.();
            return timer;
        },
        clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
        setTimeout: (fn, ms) => {
            const timer = setTimeout(fn, ms);
            timer.unref?.();
            return timer;
        },
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    replay.prepareDirectory();
    replay.install();
    return replay;
}
