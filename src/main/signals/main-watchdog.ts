/**
 * Pure logic shared by the main-process hang watchdog (worker thread) and its installer.
 * No Electron or Node imports: this file is bundled into the worker source string.
 */
import type { IdentitySnapshot } from '../../shared/identity';

/** Minimum time between two main-process hang reports (same as renderer hangs). */
export const MAIN_HANG_REPORT_INTERVAL_MS = 60_000;

export const MAIN_HANG_ERROR_NAME = 'MainProcessUnresponsive';

/** Tuning BugSplat picks for `experimentalMainProcessHangs` (not user options). */
export interface HangSettings {
    /** How long main's event loop must stop answering before it counts as a hang. */
    thresholdMs: number;
    /** With `reportWithoutStack`, how long to wait for a stack before posting without one. */
    stackTimeoutMs: number;
    /** Post when no stack can be read (main stuck in a native call that never returns). */
    reportWithoutStack: boolean;
}

export const DEFAULT_HANG_SETTINGS: Readonly<HangSettings> = {
    thresholdMs: 5000,
    stackTimeoutMs: 3000,
    reportWithoutStack: false,
};

/**
 * - `collected`: main was running JavaScript; the stack shows where.
 * - `collected-on-resume`: main was blocked outside JavaScript (a native call such as
 *   `execSync` or sync fs); the stack was taken when JavaScript ran again.
 * - `timeout`: main did not reach JavaScript within `stackTimeoutMs` (`reportWithoutStack` only).
 * - `unavailable`: the inspector could not pause main, or the stack had no app frames.
 */
export type MainStackStatus = 'collected' | 'collected-on-resume' | 'timeout' | 'unavailable';

/** One frame of `Debugger.paused`'s `callFrames`, reduced to what a stack line needs. */
export interface WatchdogFrame {
    functionName: string;
    url: string;
    /** 1-based. */
    line: number;
    /** 1-based. */
    column: number;
}

/** Everything the worker needs, passed as `workerData`. */
export interface WatchdogConfig {
    thresholdMs: number;
    intervalMs: number;
    stackTimeoutMs: number;
    reportWithoutStack: boolean;
    reportIntervalMs: number;
    /** Whether the inspector was listening at startup (updated with every pong). */
    debugging: boolean;
    database: string;
    application: string;
    version: string;
    sdkVersion: string;
    identity: IdentitySnapshot;
    /**
     * Whether the worker may post a report itself while main is stuck. `false` when the app set
     * `beforePost` or a non-default `transport`: those only run on main, so the worker writes the
     * report to `pendingPath` instead and main posts it once it runs again (or at the next launch).
     */
    workerMayPost: boolean;
    pendingPath: string;
    /** Replay directory; the worker attaches the recording while main is stuck. */
    replayDirectory?: string;
    /** Breadcrumbs journal directory, attached the same way. */
    breadcrumbsDirectory?: string;
    /** This run's id, saved with a pending report to find its recording and breadcrumbs later. */
    replayRunId?: string;
    /**
     * The session clock (shared by breadcrumbs and screenshots) when this config was made. The
     * worker carries it forward on its own monotonic clock, so a pending report records when it
     * was written in the clock its recording uses, whatever the wall clock does.
     */
    sessionNowMs?: number;
}

/** A hang the worker found, ready to post. */
export interface MainHangReport {
    message: string;
    stack: string;
    stallMs: number;
    stackStatus: MainStackStatus;
}

export type WorkerToMain =
    | { type: 'ping'; seq: number }
    | { type: 'report'; report: MainHangReport }
    | { type: 'pending' }
    | { type: 'log'; level: 'log' | 'warn' | 'error'; message: string };

export type MainToWorker =
    | { type: 'pong'; seq: number; debugging: boolean }
    | { type: 'identity'; identity: IdentitySnapshot }
    | { type: 'modal'; delta: 1 | -1 };

/** How often the worker pings main: a fifth of the threshold, between 100 ms and 1 s. */
export function pingIntervalFor(thresholdMs: number): number {
    return Math.max(100, Math.min(1000, Math.floor(thresholdMs / 5)));
}

export interface StallInfo {
    /** When the unanswered ping was sent. */
    startedAt: number;
    durationMs: number;
}

/**
 * Tracks pings to the main thread and decides when main counts as stalled.
 * The clock is passed in so the logic is testable; the worker uses `performance.now()`.
 */
export class StallDetector {
    private seq = 0;
    private pending: { seq: number; sentAt: number } | null = null;
    private lastTick: number;
    private stallDeclared = false;
    private lastReportAt = Number.NEGATIVE_INFINITY;
    private modalDepth = 0;
    private debugging: boolean;

    constructor(
        private readonly config: Pick<
            WatchdogConfig,
            'thresholdMs' | 'intervalMs' | 'reportIntervalMs' | 'debugging'
        >,
        now: number,
    ) {
        this.lastTick = now;
        this.debugging = config.debugging;
    }

    /**
     * Call every `intervalMs`. Returns a ping to send, or a newly detected stall (once per stall).
     */
    tick(now: number): { ping?: number; stall?: StallInfo } {
        const gap = now - this.lastTick;
        this.lastTick = now;
        // The worker itself did not run for a long time (system sleep, heavy throttling): the
        // outstanding ping says nothing about main, so start over.
        if (gap > this.config.intervalMs + this.config.thresholdMs / 2) {
            this.pending = null;
            this.stallDeclared = false;
        }
        if (!this.pending) {
            this.seq += 1;
            this.pending = { seq: this.seq, sentAt: now };
            return { ping: this.seq };
        }
        if (this.stallDeclared || this.suppressed) {
            return {};
        }
        const durationMs = now - this.pending.sentAt;
        if (durationMs < this.config.thresholdMs) {
            return {};
        }
        this.stallDeclared = true;
        return { stall: { startedAt: this.pending.sentAt, durationMs } };
    }

    /** Main answered. Returns how long the stall lasted when one had been declared. */
    pong(seq: number, now: number, debugging: boolean): { endedStallMs?: number } {
        this.debugging = debugging;
        if (!this.pending || seq !== this.pending.seq) {
            return {};
        }
        const sentAt = this.pending.sentAt;
        const wasStalled = this.stallDeclared;
        this.pending = null;
        this.stallDeclared = false;
        return wasStalled ? { endedStallMs: now - sentAt } : {};
    }

    /** A synchronous Electron dialog opened (+1) or closed (-1) on main. */
    modal(delta: 1 | -1): void {
        this.modalDepth = Math.max(0, this.modalDepth + delta);
        // Time spent in the dialog is not a hang; measure afresh from here.
        this.pending = null;
        this.stallDeclared = false;
    }

    /** Whether main is in a sync dialog or a debugger is attached (pauses look like hangs). */
    get suppressed(): boolean {
        return this.modalDepth > 0 || this.debugging;
    }

    /** Whether the current stall is still going (no pong since it was declared). */
    get stalled(): boolean {
        return this.stallDeclared;
    }

    canReport(now: number): boolean {
        return now - this.lastReportAt >= this.config.reportIntervalMs;
    }

    markReported(now: number): void {
        this.lastReportAt = now;
    }
}

/** Frames from Node and Electron internals (`node:...`) or without a script. */
export function isInternalFrame(frame: WatchdogFrame): boolean {
    return !frame.url || frame.url.startsWith('node:');
}

/**
 * A stack taken when main returned from a native call is only meaningful if code below the
 * top frame belongs to the app; otherwise it is whatever callback ran next (for example the
 * watchdog's own ping handler), not the code that blocked.
 */
export function hasAppCaller(frames: readonly WatchdogFrame[]): boolean {
    return frames.slice(1).some((frame) => !isInternalFrame(frame));
}

export function formatFrame(frame: WatchdogFrame): string {
    const location = `${frame.url || '<anonymous>'}:${frame.line}:${frame.column}`;
    return frame.functionName ? `    at ${frame.functionName} (${location})` : `    at ${location}`;
}

export function buildMainHangReport(
    stallMs: number,
    stackStatus: MainStackStatus,
    frames: readonly WatchdogFrame[] | undefined,
): MainHangReport {
    const message = `Main process unresponsive for ${Math.round(stallMs / 100) / 10}s`;
    const body =
        frames && frames.length && stackStatus.startsWith('collected')
            ? frames.map(formatFrame).join('\n')
            : `    at mainUnresponsive.${stackStatus} (electron)`;
    return {
        message,
        stack: `${MAIN_HANG_ERROR_NAME}: ${message}\n${body}`,
        stallMs: Math.round(stallMs),
        stackStatus,
    };
}

/** Turn a report into the `Error` posted to BugSplat (main and worker post the same thing). */
export function toMainHangError(report: MainHangReport): Error {
    const error = new Error(report.message);
    error.name = MAIN_HANG_ERROR_NAME;
    error.stack = report.stack;
    return error;
}

/** Context attributes for a main-process hang report. */
/**
 * Who posted a report: `main` (main answered within the handoff window), `watchdog` (the worker,
 * while main was stuck), `pending` (main, from the pending file, after it recovered) or
 * `next-launch` (main, from the pending file, at the next `init()` after the app was killed).
 */
export type PostedFrom = 'main' | 'watchdog' | 'pending' | 'next-launch';

/** How long the worker waits for main to answer again before it delivers the report another way. */
export const HANDOFF_MS = 1000;

/** How the worker delivers a finished report. */
export function chooseDelivery(
    recovered: boolean,
    workerMayPost: boolean,
): 'main' | 'watchdog' | 'pending' {
    if (recovered) {
        return 'main';
    }
    return workerMayPost ? 'watchdog' : 'pending';
}

/** The session a pending report came from: it is posted under these values, not the next run's. */
export interface HangSession {
    database: string;
    application: string;
    version: string;
    identity: IdentitySnapshot;
    /** The run whose recording may be attached at the next launch. */
    replayRunId?: string;
    /** When the report was written, on the session clock of the run that hung. */
    sessionMs?: number;
}

export interface PendingHang {
    report: MainHangReport;
    session: HangSession;
}

/** Contents of the pending-report file. */
export function serializePendingHang(report: MainHangReport, session: HangSession): string {
    return JSON.stringify({ format: 1, report, session });
}

const isString = (value: unknown): value is string => typeof value === 'string';

/** Parse the pending-report file; `null` when it is not one. */
export function parsePendingHang(text: string): PendingHang | null {
    try {
        const parsed = JSON.parse(text) as {
            format?: unknown;
            report?: Partial<MainHangReport>;
            session?: Partial<HangSession>;
        };
        const { report, session } = parsed ?? {};
        if (
            parsed?.format !== 1 ||
            !report ||
            !isString(report.message) ||
            !isString(report.stack) ||
            typeof report.stallMs !== 'number' ||
            !isString(report.stackStatus) ||
            !session ||
            !isString(session.database) ||
            !session.database ||
            !isString(session.application) ||
            !isString(session.version) ||
            typeof session.identity !== 'object' ||
            session.identity === null
        ) {
            return null;
        }
        return {
            report: {
                message: report.message,
                stack: report.stack,
                stallMs: report.stallMs,
                stackStatus: report.stackStatus,
            },
            session: {
                database: session.database,
                application: session.application,
                version: session.version,
                identity: session.identity,
                ...(isString(session.replayRunId) ? { replayRunId: session.replayRunId } : {}),
                ...(typeof session.sessionMs === 'number' && Number.isFinite(session.sessionMs)
                    ? { sessionMs: session.sessionMs }
                    : {}),
            },
        };
    } catch {
        return null;
    }
}

export function mainHangAttributes(
    report: MainHangReport,
    postedFrom: PostedFrom,
): Record<string, string> {
    return {
        'bugsplat.reason': 'unresponsive',
        'bugsplat.stackStatus': report.stackStatus,
        'bugsplat.stallMs': String(report.stallMs),
        'bugsplat.postedFrom': postedFrom,
    };
}
