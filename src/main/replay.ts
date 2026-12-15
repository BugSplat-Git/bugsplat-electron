import type { BugSplatAttachment } from 'bugsplat';
import {
    BrowserWindow,
    app,
    ipcMain,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
    type WebContents,
} from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../shared/logger';
import {
    CHANNELS,
    type ReplayControlMessage,
    type ReplayReadyResponse,
    type ReplayRecordConfig,
} from '../shared/protocol';
import { sessionNowMs, sessionStartMs } from './clock';
import type { ResolvedReplayOptions } from './options';
import { SegmentWriter } from './replay-segments';
import type { RunRegistry } from './runs';

export const RRWEB_VERSION: string = __RRWEB_VERSION__;

/** Absolute path of the replay preload (`dist/replay.js`), next to the main bundle. */
export const replayPreloadPath: string = join(__dirname, 'replay.js');

export interface ReplayDeps {
    directory: string;
    /** The run the recording belongs to (`RunRegistry.runId`). */
    runId: string;
    logger: Logger;
    ipcMain: Pick<typeof ipcMain, 'on' | 'handle' | 'removeHandler' | 'removeListener'>;
    app: Pick<typeof app, 'on' | 'removeListener'>;
    focused: () => WebContents | null;
    trust: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
}

/** The recording of a run: `replay` in its run directory. */
export function replayDirectoryOf(runDirectory: string): string {
    return join(runDirectory, 'replay');
}

function alive(contents: WebContents | null | undefined): contents is WebContents {
    try {
        return !!contents && !contents.isDestroyed();
    } catch {
        return false;
    }
}

/**
 * Owns the recording: one window at a time records (the focused one, or the first to load),
 * its rrweb events arrive over IPC and are appended to the segment files here, so they survive
 * a renderer crash. Switching windows, pausing and resuming restart recording, and each restart
 * begins a new segment with a full snapshot, so segments never mix windows.
 */
export class ReplayController {
    readonly writer: SegmentWriter;
    private active: WebContents | null = null;
    private readonly ready = new WeakSet<WebContents>();
    private readonly watched = new WeakSet<WebContents>();
    private paused = false;
    private readonly config: ReplayRecordConfig;

    constructor(
        readonly options: ResolvedReplayOptions,
        private readonly deps: ReplayDeps,
    ) {
        this.writer = new SegmentWriter({
            directory: deps.directory,
            rrwebVersion: RRWEB_VERSION,
            checkoutEveryMs: options.checkoutEveryMs,
            maxSegmentBytes: options.maxSegmentBytes,
            sessionStartMs: sessionStartMs(),
            logger: deps.logger,
            runId: deps.runId,
        });
        const { maxSegmentBytes: _cap, ...config } = options;
        this.config = config;
    }

    get directory(): string {
        return this.deps.directory;
    }

    /** Written into the manifest; a hang report saved for the next launch carries it too. */
    get runId(): string {
        return this.deps.runId;
    }

    get isPaused(): boolean {
        return this.paused;
    }

    /** @internal */
    get activeContents(): WebContents | null {
        return this.active;
    }

    /** Create the directory; it is this run's own, so nothing in it is another run's. */
    prepareDirectory(): void {
        try {
            mkdirSync(this.deps.directory, { recursive: true });
        } catch (error) {
            this.deps.logger.warn(`replay: cannot prepare ${this.deps.directory}`, error);
        }
    }

    install(): () => void {
        const { ipcMain: ipc, app: appRef } = this.deps;
        const onFocus = (_event: unknown, focused: { webContents?: WebContents }): void => {
            if (alive(focused?.webContents) && this.ready.has(focused.webContents)) {
                this.activate(focused.webContents);
            }
        };
        ipc.handle(CHANNELS.replayReady, this.onReady);
        ipc.on(CHANNELS.replayEvents, this.onEvents);
        appRef.on('browser-window-focus', onFocus as never);
        return () => {
            ipc.removeHandler(CHANNELS.replayReady);
            ipc.removeListener(CHANNELS.replayEvents, this.onEvents);
            appRef.removeListener('browser-window-focus', onFocus as never);
        };
    }

    pause(): void {
        if (this.paused) {
            return;
        }
        this.paused = true;
        this.writer.interrupt();
        this.control(this.active, false);
    }

    resume(): void {
        if (!this.paused) {
            return;
        }
        this.paused = false;
        if (alive(this.active) && this.ready.has(this.active)) {
            this.control(this.active, true);
        }
    }

    attachments(): Promise<BugSplatAttachment[]> {
        return this.writer.attachments();
    }

    private readonly onReady = (event: IpcMainInvokeEvent): ReplayReadyResponse | null => {
        try {
            if (!this.deps.trust(event)) {
                return null;
            }
            const contents = event.sender;
            this.ready.add(contents);
            this.watch(contents);
            const focused = this.deps.focused();
            if (!alive(this.active) || focused === contents) {
                this.activate(contents, false);
            }
            return {
                config: this.config,
                record: !this.paused && this.active === contents,
                clockMs: sessionNowMs(),
            };
        } catch (error) {
            this.deps.logger.error('replay: ready handler failed', error);
            return null;
        }
    };

    private readonly onEvents = (event: IpcMainEvent, lines: unknown): void => {
        // The active WebContents can have navigated to a page the app does not trust, and its
        // subframes share it as sender, so trust is checked for every batch.
        if (
            this.paused ||
            event.sender !== this.active ||
            !Array.isArray(lines) ||
            !this.deps.trust(event)
        ) {
            return;
        }
        this.writer.append(lines);
    };

    private activate(contents: WebContents, notify = true): void {
        if (contents === this.active) {
            return;
        }
        const previous = this.active;
        this.active = contents;
        this.writer.interrupt();
        this.control(previous, false);
        if (notify && !this.paused) {
            this.control(contents, true);
        }
    }

    private watch(contents: WebContents): void {
        if (this.watched.has(contents)) {
            return;
        }
        this.watched.add(contents);
        try {
            contents.once('destroyed', () => {
                if (this.active === contents) {
                    this.active = null;
                    this.writer.interrupt();
                }
            });
        } catch {
            return;
        }
    }

    private control(contents: WebContents | null, record: boolean): void {
        if (!alive(contents)) {
            return;
        }
        try {
            const message: ReplayControlMessage = { record };
            contents.send(CHANNELS.replayControl, message);
        } catch (error) {
            this.deps.logger.warn('replay: cannot reach a renderer', error);
        }
    }
}

export function installReplay(
    options: ResolvedReplayOptions,
    logger: Logger,
    trust: ReplayDeps['trust'],
    run: Pick<RunRegistry, 'directory' | 'runId'>,
): ReplayController {
    const replay = new ReplayController(options, {
        directory: replayDirectoryOf(run.directory),
        runId: run.runId,
        logger,
        ipcMain,
        app,
        focused: () => BrowserWindow.getFocusedWindow()?.webContents ?? null,
        trust,
    });
    replay.prepareDirectory();
    replay.install();
    return replay;
}
