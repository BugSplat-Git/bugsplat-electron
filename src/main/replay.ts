import type { BugSplatAttachment } from 'bugsplat';
import {
    BrowserWindow,
    app,
    ipcMain,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
    type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
import { REPLAY_RUN_FILE, SegmentWriter } from './replay-segments';

export const RRWEB_VERSION: string = __RRWEB_VERSION__;

/** Absolute path of the replay preload (`dist/replay.js`), next to the main bundle. */
export const replayPreloadPath: string = join(__dirname, 'replay.js');

export interface ReplayDeps {
    directory: string;
    previousDirectory: string;
    logger: Logger;
    ipcMain: Pick<typeof ipcMain, 'on' | 'handle' | 'removeHandler' | 'removeListener'>;
    app: Pick<typeof app, 'on' | 'removeListener'>;
    focused: () => WebContents | null;
    trust: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
}

/** `<userData>/bugsplat/replay` and `<userData>/bugsplat/replay-previous`. */
export function defaultReplayDirectories(): { directory: string; previousDirectory: string } {
    const root = join(app.getPath('userData'), 'bugsplat');
    return { directory: join(root, 'replay'), previousDirectory: join(root, 'replay-previous') };
}

/**
 * Remove the replay directories on a launch with replay off, so a later launch never takes an
 * older run's recording for this run's. Never throws.
 */
export function removeReplayDirectories(
    directories: { directory: string; previousDirectory: string },
    logger: Logger,
): void {
    try {
        rmSync(directories.directory, { recursive: true, force: true });
        rmSync(directories.previousDirectory, { recursive: true, force: true });
    } catch (error) {
        logger.warn(`replay: cannot remove ${directories.directory}`, error);
    }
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
    /** Written into the manifest; a hang report saved for the next launch carries it too. */
    readonly runId: string = randomUUID();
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
            runId: this.runId,
        });
        const { maxSegmentBytes: _cap, ...config } = options;
        this.config = config;
    }

    get directory(): string {
        return this.deps.directory;
    }

    get previousDirectory(): string {
        return this.deps.previousDirectory;
    }

    get isPaused(): boolean {
        return this.paused;
    }

    /** @internal */
    get activeContents(): WebContents | null {
        return this.active;
    }

    /**
     * Move the previous run's recording aside so it is never attached as this run's, but stays
     * available to a report that run left behind for this launch to post.
     */
    prepareDirectory(): void {
        const { directory, previousDirectory, logger } = this.deps;
        try {
            rmSync(previousDirectory, { recursive: true, force: true });
            try {
                renameSync(directory, previousDirectory);
            } catch {
                rmSync(directory, { recursive: true, force: true });
            }
            mkdirSync(directory, { recursive: true });
            writeFileSync(
                join(directory, REPLAY_RUN_FILE),
                JSON.stringify({ startedAt: sessionStartMs() }),
            );
        } catch (error) {
            logger.warn(`replay: cannot prepare ${directory}`, error);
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
): ReplayController {
    const replay = new ReplayController(options, {
        ...defaultReplayDirectories(),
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
