import type { BugSplatAttachment } from 'bugsplat';
import { app, dialog } from 'electron';
import { promises as fs } from 'node:fs';
import { url as inspectorUrl } from 'node:inspector';
import { basename, dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import watchdogSource from 'virtual:main-watchdog-worker';
import type { Logger } from '../../shared/logger';
import type { BugSplatElectron } from '../client';
import { readBreadcrumbDirectory } from '../breadcrumb-journal';
import { breadcrumbsDirectoryOf } from '../breadcrumbs';
import { replayDirectoryOf } from '../replay';
import { readReplayDirectory } from '../replay-ring';
import { isRunId } from '../runs';
import { sessionNowMs } from '../clock';
import {
    DEFAULT_HANG_SETTINGS,
    MAIN_HANG_REPORT_INTERVAL_MS,
    mainHangAttributes,
    parsePendingHang,
    pingIntervalFor,
    toMainHangError,
    type HangSession,
    type MainToWorker,
    type HangSettings,
    type PostedFrom,
    type WatchdogConfig,
    type WorkerToMain,
} from './main-watchdog';

/** Electron dialogs that block the main thread while the user answers. That is not a hang. */
export const SYNC_DIALOG_METHODS = [
    'showMessageBoxSync',
    'showOpenDialogSync',
    'showSaveDialogSync',
    'showErrorBox',
] as const;

export interface WatchdogWorker {
    postMessage(message: MainToWorker): void;
    on(event: 'message', listener: (message: WorkerToMain) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    unref(): void;
    terminate(): Promise<number> | void;
}

export interface MainUnresponsiveDeps {
    source: string;
    createWorker: (source: string, config: WatchdogConfig) => WatchdogWorker;
    /** `true` while the inspector listens (`--inspect`): a breakpoint would look like a hang. */
    isDebugging: () => boolean;
    app: Pick<typeof app, 'on' | 'removeListener'>;
    dialog: object | undefined;
    /** Where the worker leaves a report that main has to post (see `WatchdogConfig.workerMayPost`). */
    pendingPath: string;
}

/** `<userData>/bugsplat/pending-main-hang.json`, resolved when `init()` runs. */
export function defaultPendingHangPath(): string {
    try {
        return join(app.getPath('userData'), 'bugsplat', 'pending-main-hang.json');
    } catch {
        return '';
    }
}

let claims = 0;

/**
 * When the pending report was written, on the clock screenshots and breadcrumbs are stamped
 * with: the session time saved with it, or, for a report saved without one, the file's time.
 */
async function writtenAt(claim: string, session: HangSession): Promise<number | undefined> {
    if (session.sessionMs !== undefined) {
        return session.sessionMs;
    }
    return (await fs.stat(claim).catch(() => null))?.mtimeMs;
}

/**
 * The recording the hung run left in its run directory (read at the next launch, or by another
 * instance sharing userData), unless it went on recording after the pending file was written:
 * then the run recovered and the recording no longer shows the hang.
 */
async function previousRunReplay(
    client: BugSplatElectron,
    claim: string,
    session: HangSession,
): Promise<BugSplatAttachment[]> {
    const runs = client.runs;
    const runId = session.replayRunId;
    if (!runs || !client.replay || !isRunId(runId)) {
        return [];
    }
    const written = await writtenAt(claim, session);
    if (written === undefined) {
        return [];
    }
    return readReplayDirectory(replayDirectoryOf(runs.directoryOf(runId)), {
        newestBefore: written + 5000,
        runId,
    });
}

/** The breadcrumbs the hung run left in its run directory, up to when the pending file was written. */
async function previousRunBreadcrumbs(
    client: BugSplatElectron,
    claim: string,
    session: HangSession,
): Promise<BugSplatAttachment[]> {
    const runs = client.runs;
    const runId = session.replayRunId;
    if (!runs || !client.breadcrumbs?.directory || !isRunId(runId)) {
        return [];
    }
    const directory = breadcrumbsDirectoryOf(runs.directoryOf(runId));
    // The session time saved with the report is on the journal's own clock; a file time is a
    // wall-clock time, which the journal maps through the clock offsets it recorded.
    if (session.sessionMs !== undefined) {
        return readBreadcrumbDirectory(directory, { untilSessionMs: session.sessionMs + 1000 });
    }
    const written = (await fs.stat(claim).catch(() => null))?.mtimeMs;
    if (written === undefined) {
        return [];
    }
    return readBreadcrumbDirectory(directory, { until: written + 1000 });
}

/**
 * Post the hang report(s) the watchdog left on disk through the client (so `beforePost` and the
 * transport apply), under the database, application, version and identity of the session that
 * hung. Each file is first renamed to a name only this call uses, so a newer report the watchdog
 * writes meanwhile is never deleted. At the next launch (`next-launch`) files claimed by a run
 * that was killed mid-post are posted too. Resolves how many reports were posted.
 */
export async function postPendingHang(
    client: BugSplatElectron,
    pendingPath: string,
    postedFrom: Extract<PostedFrom, 'pending' | 'next-launch'>,
    logger: Logger,
): Promise<number> {
    if (!pendingPath) {
        return 0;
    }
    const directory = dirname(pendingPath);
    const stem = basename(pendingPath, '.json');
    let candidates = [pendingPath];
    if (postedFrom === 'next-launch') {
        const names = await fs.readdir(directory).catch(() => [] as string[]);
        const claimed = names
            .filter((name) => name.startsWith(`${stem}.`) && name.endsWith('.claimed.json'))
            .map((name) => join(directory, name));
        candidates = [...claimed, pendingPath];
    }
    let posted = 0;
    for (const candidate of candidates) {
        claims += 1;
        const claim = join(
            directory,
            `${stem}.${process.pid}-${Date.now()}-${claims}.claimed.json`,
        );
        try {
            await fs.rename(candidate, claim);
        } catch {
            continue; // nothing there, or another call claimed it first
        }
        try {
            const pending = parsePendingHang(await fs.readFile(claim, 'utf8'));
            if (!pending) {
                logger.warn(`ignoring an unreadable main-process hang report: ${candidate}`);
                continue;
            }
            const { report, session } = pending;
            // The current recording and breadcrumbs only go with this run's own report:
            // instances sharing userData share the pending file, so it may be another run's.
            const own =
                postedFrom === 'pending' &&
                isRunId(session.replayRunId) &&
                session.replayRunId === client.runs?.runId;
            const replay = own ? undefined : await previousRunReplay(client, claim, session);
            const breadcrumbs = own
                ? undefined
                : await previousRunBreadcrumbs(client, claim, session);
            await client.report({
                kind: 'crash',
                origin: 'main.unresponsive',
                error: toMainHangError(report),
                contextAttributes: mainHangAttributes(report, postedFrom),
                // The saved snapshot replaces the current identity entirely: an anonymous hang
                // must not be attributed to whoever is signed in now.
                identity: session.identity,
                target: {
                    database: session.database,
                    application: session.application,
                    version: session.version,
                },
                replay,
                breadcrumbs,
            });
            posted += 1;
        } catch (error) {
            logger.error('failed to post a pending main-process hang report', error);
        } finally {
            await fs.rm(claim, { force: true }).catch(() => undefined);
        }
    }
    return posted;
}

export const defaultMainUnresponsiveDeps = (): MainUnresponsiveDeps => ({
    source: watchdogSource,
    createWorker: (source, config) =>
        new Worker(source, { eval: true, workerData: config }) as unknown as WatchdogWorker,
    isDebugging: () => inspectorUrl() !== undefined,
    app,
    dialog,
    pendingPath: defaultPendingHangPath(),
});

/**
 * Wrap Electron's synchronous dialogs so the watchdog knows main is waiting on the user.
 * Returns a function that restores the originals (unless someone else replaced them since).
 */
export function wrapSyncDialogs(
    target: object | undefined,
    notify: (delta: 1 | -1) => void,
): () => void {
    const methods = (target ?? {}) as Record<string, unknown>;
    const restores: Array<() => void> = [];
    for (const name of SYNC_DIALOG_METHODS) {
        const original = methods[name];
        if (typeof original !== 'function') {
            continue;
        }
        const wrapped = function (this: unknown, ...args: unknown[]): unknown {
            notify(1);
            try {
                return original.apply(this, args);
            } finally {
                notify(-1);
            }
        };
        try {
            methods[name] = wrapped;
        } catch {
            continue;
        }
        restores.push(() => {
            if (methods[name] === wrapped) {
                methods[name] = original;
            }
        });
    }
    return () => restores.forEach((restore) => restore());
}

/**
 * Report main-process hangs. A worker thread pings main and, when main stops answering for
 * `thresholdMs`, pauses it with the inspector to read its JavaScript stack. Returns a disposer.
 */
export function installMainUnresponsive(
    client: BugSplatElectron,
    logger: Logger,
    deps: MainUnresponsiveDeps = defaultMainUnresponsiveDeps(),
    settings: HangSettings = DEFAULT_HANG_SETTINGS,
): () => void {
    if (!client.enabled) {
        return () => undefined;
    }
    if (!deps.source) {
        logger.warn('main-process hang detection is unavailable: the watchdog was not bundled');
        return () => undefined;
    }
    const resolved = client.resolvedOptions;
    const config: WatchdogConfig = {
        thresholdMs: settings.thresholdMs,
        intervalMs: pingIntervalFor(settings.thresholdMs),
        stackTimeoutMs: settings.stackTimeoutMs,
        reportWithoutStack: settings.reportWithoutStack,
        reportIntervalMs: MAIN_HANG_REPORT_INTERVAL_MS,
        database: resolved.database,
        application: resolved.application,
        version: resolved.version,
        sdkVersion: client.sdkVersion,
        identity: client.getIdentity(),
        debugging: deps.isDebugging(),
        // beforePost and a custom transport only exist on main: never bypass them.
        workerMayPost: !resolved.beforePost && resolved.transport === 'node',
        pendingPath: deps.pendingPath,
        replayDirectory: client.replay?.directory,
        breadcrumbsDirectory: client.breadcrumbs?.directory,
        replayRunId: client.runs?.runId,
        sessionNowMs: sessionNowMs(),
    };

    let worker: WatchdogWorker;
    try {
        worker = deps.createWorker(deps.source, config);
    } catch (error) {
        logger.warn('main-process hang detection is unavailable: cannot start a worker', error);
        return () => undefined;
    }

    let stopped = false;
    const send = (message: MainToWorker): void => {
        if (!stopped) {
            worker.postMessage(message);
        }
    };
    worker.on('message', (message: WorkerToMain) => {
        if (message.type === 'ping') {
            send({ type: 'pong', seq: message.seq, debugging: deps.isDebugging() });
        } else if (message.type === 'report') {
            void client.report({
                kind: 'crash',
                origin: 'main.unresponsive',
                error: toMainHangError(message.report),
                contextAttributes: mainHangAttributes(message.report, 'main'),
            });
        } else if (message.type === 'pending') {
            void postPendingHang(client, deps.pendingPath, 'pending', logger);
        } else if (message.type === 'log') {
            logger[message.level](message.message);
        }
    });
    worker.on('error', (error) => logger.error('main-process hang watchdog failed', error));
    // Never keep the app alive for the watchdog. This must come after the listeners: adding the
    // first 'message' listener refs the worker's port again.
    worker.unref();

    const unsubscribe = client.store.subscribe((identity) => send({ type: 'identity', identity }));
    const restoreDialogs = wrapSyncDialogs(deps.dialog, (delta) => send({ type: 'modal', delta }));

    const stop = (): void => {
        if (stopped) {
            return;
        }
        stopped = true;
        unsubscribe();
        restoreDialogs();
        deps.app.removeListener('will-quit', stop);
        void worker.terminate();
    };
    // Shutdown can block main for a while; that is not a hang worth reporting.
    deps.app.on('will-quit', stop);
    return stop;
}
