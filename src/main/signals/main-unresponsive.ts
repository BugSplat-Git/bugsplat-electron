import { app, dialog } from 'electron';
import { promises as fs } from 'node:fs';
import { url as inspectorUrl } from 'node:inspector';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import watchdogSource from 'virtual:main-watchdog-worker';
import type { Logger } from '../../shared/logger';
import type { BugSplatElectron } from '../client';
import {
    DEFAULT_HANG_SETTINGS,
    MAIN_HANG_REPORT_INTERVAL_MS,
    mainHangAttributes,
    parsePendingHang,
    pingIntervalFor,
    toMainHangError,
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

/**
 * Post a hang report the watchdog left on disk, through the client (so `beforePost` and the
 * transport apply), then delete the file. Resolves `false` when there was nothing to post.
 */
export async function postPendingHang(
    client: BugSplatElectron,
    pendingPath: string,
    postedFrom: Extract<PostedFrom, 'pending' | 'next-launch'>,
    logger: Logger,
): Promise<boolean> {
    if (!pendingPath) {
        return false;
    }
    let text: string;
    try {
        text = await fs.readFile(pendingPath, 'utf8');
    } catch {
        return false;
    }
    const report = parsePendingHang(text);
    try {
        if (report) {
            await client.report({
                kind: 'crash',
                origin: 'main.unresponsive',
                error: toMainHangError(report),
                contextAttributes: mainHangAttributes(report, postedFrom),
            });
        } else {
            logger.warn(`ignoring an unreadable main-process hang report: ${pendingPath}`);
        }
    } finally {
        await fs.rm(pendingPath, { force: true }).catch(() => undefined);
    }
    return report !== null;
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
