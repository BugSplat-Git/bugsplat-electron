const CLOCK_KEY = Symbol.for('@bugsplat/electron/clock');

interface ClockOrigin {
    wallMs: number;
    monotonicMs: number;
}

type GlobalWithClock = typeof globalThis & { [CLOCK_KEY]?: ClockOrigin };

function origin(): ClockOrigin {
    const scope = globalThis as GlobalWithClock;
    scope[CLOCK_KEY] ??= { wallMs: Date.now(), monotonicMs: performance.now() };
    return scope[CLOCK_KEY];
}

/** When the session clock started, Unix milliseconds. */
export function sessionStartMs(): number {
    return origin().wallMs;
}

/**
 * The one clock for breadcrumbs and the session replay recording: the wall clock read once,
 * then the monotonic clock, so a clock change mid-session cannot reorder anything.
 */
export function sessionNowMs(): number {
    const { wallMs, monotonicMs } = origin();
    return Math.round(wallMs + performance.now() - monotonicMs);
}

/** @internal */
export function resetClockForTests(): void {
    delete (globalThis as GlobalWithClock)[CLOCK_KEY];
}
