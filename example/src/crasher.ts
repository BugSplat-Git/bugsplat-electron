import { execFileSync } from 'node:child_process';

export function uncaughtException(str = 'uncaughtException') {
    generateStackFramesAndCrash(str);
}

export async function unhandledRejection(str = 'unhandledRejection') {
    return generateStackFramesAndCrash(str);
}

function generateStackFramesAndCrash(str: string) {
    sampleStackFrame0(str);
}

function sampleStackFrame0(str: string) {
    sampleStackFrame1(str);
}

function sampleStackFrame1(str: string) {
    sampleStackFrame2(str);
}

function sampleStackFrame2(str: string) {
    crash(str);
}

function crash(str: string) {
    if (str) {
        throw new Error(`BugSplat: ${str}`);
    } else {
        throw new Error('BugSplat!');
    }
}

/** Throws an Error whose `cause` is the SyntaxError from the bad JSON: a wrapped failure with a chain. */
export function loadUserSettings(): void {
    try {
        JSON.parse('{ not valid json');
    } catch (error) {
        throw new Error('Failed to load user settings', { cause: error });
    }
}

/** Keep the main thread busy in JavaScript: every window freezes until it returns. */
export function spinMainThread(ms: number): void {
    const end = Date.now() + ms;
    let counter = 0;
    while (Date.now() < end) {
        counter = (counter + 1) % 1_000_000;
    }
}

/** Block the main thread in a native call (a synchronous child process) for `ms`. */
export function waitOnChildProcess(ms: number): void {
    execFileSync(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
}
