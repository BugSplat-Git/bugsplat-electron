/**
 * Worker-thread entry of the main-process hang watchdog. Bundled at build time into a string
 * (see `tsup.config.ts`) and started with `new Worker(source, { eval: true })`, so apps that
 * bundle the SDK need no extra file.
 *
 * The worker pings the main thread. When main stops answering for `thresholdMs`, it attaches
 * to main with the inspector, pauses it to read the JavaScript stack, resumes it and reports.
 * While main is still stuck the worker posts the report itself; once main answers again it
 * hands the report to main, which posts it through the client (`beforePost`, attachments).
 */
import { BugSplat } from 'bugsplat';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { Session, type Debugger } from 'node:inspector';
import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { readBreadcrumbDirectory } from '../breadcrumb-journal';
import { readReplayDirectory } from '../replay-ring';
import { mergeReportOptions } from '../report';
import {
    HANDOFF_MS,
    StallDetector,
    buildMainHangReport,
    chooseDelivery,
    hasAppCaller,
    mainHangAttributes,
    serializePendingHang,
    toMainHangError,
    type MainHangReport,
    type MainStackStatus,
    type MainToWorker,
    type StallInfo,
    type WatchdogConfig,
    type WatchdogFrame,
    type WorkerToMain,
} from './main-watchdog';

/**
 * A pause that lands this soon means main was running JavaScript (measured: 1-40 ms in a busy
 * loop). Later than that, main was blocked in a native call and the pause landed on return.
 */
const IN_JS_PAUSE_MS = 1000;

const config = workerData as WatchdogConfig;
/** Where the session clock was when the worker started, by the worker's monotonic clock. */
const startedAt = performance.now();
const sessionNow = (): number | undefined =>
    config.sessionNowMs === undefined
        ? undefined
        : Math.round(config.sessionNowMs + performance.now() - startedAt);
const port = parentPort;
let identity = config.identity;
const detector = new StallDetector(config, performance.now());
/** Length of the last stall, set when main answers again. */
const lastStall: { endedMs?: number } = {};
let onStallEnded: (() => void) | null = null;

const send = (message: WorkerToMain): void => port?.postMessage(message);
const log = (level: 'log' | 'warn' | 'error', message: string): void =>
    send({ type: 'log', level, message });
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

port?.on('message', (message: MainToWorker) => {
    if (message.type === 'pong') {
        const { endedStallMs } = detector.pong(message.seq, performance.now(), message.debugging);
        if (endedStallMs !== undefined) {
            lastStall.endedMs = endedStallMs;
            onStallEnded?.();
        }
    } else if (message.type === 'identity') {
        identity = message.identity;
    } else if (message.type === 'modal') {
        detector.modal(message.delta);
    }
});

interface Captured {
    status: MainStackStatus;
    frames?: WatchdogFrame[];
}

/** Pause main through the inspector and read its call stack. Main is resumed right away. */
async function captureStack(): Promise<Captured> {
    const session = new Session();
    try {
        session.connectToMainThread();
    } catch (error) {
        log('warn', `main hang stack unavailable: cannot attach the inspector (${String(error)})`);
        return { status: 'unavailable' };
    }
    const post = (method: string): Promise<void> =>
        new Promise((resolve) => session.post(method, () => resolve()));
    const scripts = new Map<string, string>();
    session.on('Debugger.scriptParsed', (event) => {
        scripts.set(event.params.scriptId, event.params.url);
    });
    const paused = new Promise<{ frames: WatchdogFrame[]; at: number }>((resolve) => {
        session.on('Debugger.paused', (event: { params: Debugger.PausedEventDataType }) => {
            const at = performance.now();
            const frames = event.params.callFrames.map((frame) => ({
                functionName: frame.functionName,
                url: frame.url || scripts.get(frame.location.scriptId) || '',
                line: frame.location.lineNumber + 1,
                column: (frame.location.columnNumber ?? 0) + 1,
            }));
            // Never leave main paused, whatever paused it.
            void post('Debugger.resume');
            resolve({ frames, at });
        });
    });
    // Both are queued on main and run at its next interrupt check, which happens while
    // JavaScript runs (including busy loops and Atomics.wait) but not inside a native call.
    const requestedAt = performance.now();
    void post('Debugger.enable');
    void post('Debugger.pause');
    let result = await Promise.race([paused, delay(config.stackTimeoutMs).then(() => null)]);
    if (!result && config.reportWithoutStack) {
        // Disconnecting drops the pending pause, so main never stops later.
        session.disconnect();
        return { status: 'timeout' };
    }
    // Otherwise wait for main to run JavaScript again, however long that takes.
    result ??= await paused;
    void post('Debugger.disable').then(() => session.disconnect());
    if (result.at - requestedAt <= IN_JS_PAUSE_MS) {
        return { status: 'collected', frames: result.frames };
    }
    // Main was blocked outside JavaScript: the stack shows where JavaScript resumed.
    return hasAppCaller(result.frames)
        ? { status: 'collected-on-resume', frames: result.frames }
        : { status: 'unavailable' };
}

async function postFromWorker(report: MainHangReport): Promise<void> {
    const client = new BugSplat(config.database, config.application, config.version);
    const options = mergeReportOptions(
        identity,
        config.sdkVersion,
        {
            'bugsplat.origin': 'main.unresponsive',
            'bugsplat.processType': 'browser',
            ...mainHangAttributes(report, 'watchdog'),
        },
        undefined,
        [
            ...(config.replayDirectory
                ? await readReplayDirectory(config.replayDirectory, { runId: config.replayRunId })
                : []),
            ...(config.breadcrumbsDirectory
                ? await readBreadcrumbDirectory(config.breadcrumbsDirectory)
                : []),
        ],
    );
    const result = await client.post(toMainHangError(report), options);
    if (result.error) {
        log('warn', `failed to post the main-process hang report: ${result.error.message}`);
    }
}

async function waitForStallEnd(ms: number): Promise<boolean> {
    if (!detector.stalled) {
        return true;
    }
    await Promise.race([new Promise<void>((resolve) => (onStallEnded = resolve)), delay(ms)]);
    onStallEnded = null;
    return !detector.stalled;
}

async function handleStall(stall: StallInfo): Promise<void> {
    lastStall.endedMs = undefined;
    const captured = await captureStack();
    const hasStack = captured.status === 'collected' || captured.status === 'collected-on-resume';
    if (!hasStack && !config.reportWithoutStack) {
        return;
    }
    const recovered = await waitForStallEnd(HANDOFF_MS);
    const now = performance.now();
    const stallMs = (recovered ? lastStall.endedMs : undefined) ?? now - stall.startedAt;
    detector.markReported(now);
    const report = buildMainHangReport(stallMs, captured.status, captured.frames);
    const delivery = chooseDelivery(recovered, config.workerMayPost);
    if (delivery === 'main') {
        // Main is running again: let it post through the client (beforePost, attachments).
        send({ type: 'report', report });
    } else if (delivery === 'watchdog') {
        await postFromWorker(report);
    } else {
        // beforePost or a custom transport only run on main. Leave the report on disk; main
        // posts it when this message is handled (it recovered) or at the next launch.
        writePendingHang(report);
        send({ type: 'pending' });
    }
}

/** Write the pending report atomically (temporary file, then rename). */
function writePendingHang(report: MainHangReport): void {
    const temporary = `${config.pendingPath}.${process.pid}.tmp`;
    mkdirSync(dirname(config.pendingPath), { recursive: true });
    writeFileSync(
        temporary,
        serializePendingHang(report, {
            database: config.database,
            application: config.application,
            version: config.version,
            identity,
            replayRunId: config.replayRunId,
            sessionMs: sessionNow(),
        }),
    );
    renameSync(temporary, config.pendingPath);
}

let handling = false;
function tick(): void {
    const now = performance.now();
    const { ping, stall } = detector.tick(now);
    if (ping !== undefined) {
        send({ type: 'ping', seq: ping });
    }
    if (stall && !handling && detector.canReport(now)) {
        handling = true;
        handleStall(stall)
            .catch((error: unknown) => log('error', `main hang watchdog failed: ${String(error)}`))
            .finally(() => {
                handling = false;
            });
    }
}
tick();
setInterval(tick, config.intervalMs);
