/**
 * One directory per run of the app, so several instances sharing a userData folder never write
 * to, rotate or delete each other's files. Each run holds a lock on a file in its directory for
 * as long as the process lives; the operating system releases it when the process exits or
 * crashes, which tells a later launch (or another instance) which runs are over.
 */
import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../shared/logger';

export const RUN_LIMITS = {
    /** Runs that ended without quitting (crashed, killed) kept for the reports they left. */
    maxDeadRuns: 5,
    /** A dead run last written longer ago than this is removed; older dumps are never sent. */
    maxAgeMs: 7 * 24 * 60 * 60 * 1000,
    /** A run directory without a lock this new may belong to a run that is still starting. */
    startGraceMs: 60_000,
} as const;

export const RUN_LOCK_FILE = 'run.lock';
const RUN_ID = /^[0-9a-f-]{36}$/i;
const RUN_KEY = Symbol.for('@bugsplat/electron/run-id');

/** Whether `value` has the form of a run id (so it is safe in a path). */
export function isRunId(value: unknown): value is string {
    return typeof value === 'string' && RUN_ID.test(value);
}

type GlobalWithRunId = typeof globalThis & { [RUN_KEY]?: string };

/** This process's run id: the same for every copy of the SDK loaded in it. */
export function currentRunId(): string {
    const scope = globalThis as GlobalWithRunId;
    scope[RUN_KEY] ??= randomUUID();
    return scope[RUN_KEY];
}

/** Takes and checks the lock that marks a run as alive. */
export interface RunLiveness {
    /** Hold the lock in `directory` until this process exits. Returns a release function. */
    acquire(directory: string): () => void;
    /** Whether a live process holds the lock in `directory`; null when it has none. */
    isLive(directory: string): boolean | null;
}

/** macOS `O_EXLOCK` (`<sys/fcntl.h>`): open with an exclusive `flock`. Node doesn't export it. */
const DARWIN_O_EXLOCK = 0x20;

function exclusiveFlags(platform: NodeJS.Platform): number | null {
    if (platform === 'win32') {
        // Opens the file with no sharing: no other process can open it until it is closed.
        return (constants as Record<string, number | undefined>).UV_FS_O_EXLOCK ?? 0x10000000;
    }
    if (platform === 'darwin') {
        return DARWIN_O_EXLOCK | constants.O_NONBLOCK;
    }
    return null;
}

/**
 * Linux: the process start time (clock ticks since boot), so a reused pid isn't taken as alive;
 * `''` for a process that has exited but not been reaped yet (zombie), null when unknown.
 */
function linuxStartTime(pid: number): string | null {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        // The command name (field 2) can contain spaces; fields after it are fixed.
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z' || fields[0] === 'X' || fields[0] === 'x') {
            return '';
        }
        return fields[19] ?? null;
    } catch {
        return null;
    }
}

function running(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * Windows and macOS: a file opened exclusively (no sharing / `flock`), held open for the life of
 * the process. Linux, where Node can't take a file lock: the pid and its start time, checked in
 * `/proc`.
 */
export function osRunLiveness(platform: NodeJS.Platform = process.platform): RunLiveness {
    const exclusive = exclusiveFlags(platform);
    if (exclusive !== null) {
        return {
            acquire(directory) {
                const fd = openSync(
                    join(directory, RUN_LOCK_FILE),
                    constants.O_CREAT | constants.O_RDWR | exclusive,
                );
                return () => closeSync(fd);
            },
            isLive(directory) {
                try {
                    closeSync(
                        openSync(join(directory, RUN_LOCK_FILE), constants.O_RDWR | exclusive),
                    );
                    return false;
                } catch (error) {
                    // Anything but a missing file (in use, locked, access denied) counts as live:
                    // a run is never removed unless it is known to be over.
                    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : true;
                }
            },
        };
    }
    return {
        acquire(directory) {
            const pid = process.pid;
            writeFileSync(
                join(directory, RUN_LOCK_FILE),
                JSON.stringify({ pid, start: linuxStartTime(pid) }),
            );
            return () => undefined;
        },
        isLive(directory) {
            let owner: { pid?: unknown; start?: unknown };
            try {
                owner = JSON.parse(readFileSync(join(directory, RUN_LOCK_FILE), 'utf8')) as {
                    pid?: unknown;
                    start?: unknown;
                };
            } catch (error) {
                // One cut short (a full disk, a power loss) says nothing about its run, so it
                // counts as none rather than keeping the run alive forever.
                return error instanceof SyntaxError ||
                    (error as NodeJS.ErrnoException).code === 'ENOENT'
                    ? null
                    : true;
            }
            const pid = Number(owner?.pid);
            if (!Number.isInteger(pid) || pid <= 0) {
                return false;
            }
            const start = linuxStartTime(pid);
            if (start === '') {
                return false;
            }
            if (start !== null && typeof owner.start === 'string') {
                return start === owner.start;
            }
            return running(pid);
        },
    };
}

export interface RunRegistryOptions {
    /** `<userData>/bugsplat`. Runs live in `runs/<runId>` under it. */
    root: string;
    logger: Logger;
    runId?: string;
    liveness?: RunLiveness;
    now?: () => number;
}

/** The newest modification time in a run directory, one level of subdirectories deep. */
function lastWritten(directory: string): number {
    let newest = 0;
    const visit = (path: string, depth: number): void => {
        const stat = statSync(path, { throwIfNoEntry: false });
        if (!stat) {
            return;
        }
        newest = Math.max(newest, stat.mtimeMs);
        if (stat.isDirectory() && depth < 2) {
            for (const name of readdirSync(path)) {
                visit(join(path, name), depth + 1);
            }
        }
    };
    try {
        visit(directory, 0);
    } catch {
        // A run removed meanwhile.
    }
    return newest;
}

/**
 * The runs under `<userData>/bugsplat/runs`: this one's directory, and the directories of runs
 * that are over, which hold what their crashes need at a later launch.
 */
export class RunRegistry {
    readonly runId: string;
    private release: (() => void) | null = null;
    private readonly liveness: RunLiveness;
    private readonly now: () => number;

    constructor(private readonly options: RunRegistryOptions) {
        this.runId = options.runId ?? currentRunId();
        this.liveness = options.liveness ?? osRunLiveness();
        this.now = options.now ?? Date.now;
    }

    get runsDirectory(): string {
        return join(this.options.root, 'runs');
    }

    /** This run's directory. */
    get directory(): string {
        return this.directoryOf(this.runId);
    }

    /** The directory of a run, by id. */
    directoryOf(runId: string): string {
        return join(this.runsDirectory, runId);
    }

    /**
     * Whether a run is in progress: this one, or another instance's. A run without a directory,
     * or one whose lock is free, is over.
     */
    isLive(runId: string): boolean {
        if (runId === this.runId) {
            return this.release !== null;
        }
        if (!isRunId(runId)) {
            return false;
        }
        const directory = this.directoryOf(runId);
        const live = this.liveness.isLive(directory);
        if (live !== null) {
            return live;
        }
        // No lock: a run that is still starting, or one whose lock was lost.
        const stat = statSync(directory, { throwIfNoEntry: false });
        return !!stat && this.now() - stat.mtimeMs < RUN_LIMITS.startGraceMs;
    }

    /** Create this run's directory and lock it. Never throws; returns whether it is locked. */
    claim(): boolean {
        if (this.release) {
            return true;
        }
        try {
            // Owner-only: replay and breadcrumbs keep what the user saw and did here.
            mkdirSync(this.directory, { recursive: true, mode: 0o700 });
            this.release = this.liveness.acquire(this.directory);
            return true;
        } catch (error) {
            this.options.logger.warn(`cannot lock ${this.directory}`, error);
            return false;
        }
    }

    /**
     * Remove the directories of runs that are over, beyond the newest `keepDead` of them written
     * within `RUN_LIMITS.maxAgeMs`. Live runs are never touched. Never throws.
     */
    sweep(keepDead: number = RUN_LIMITS.maxDeadRuns): void {
        let names: string[];
        try {
            names = readdirSync(this.runsDirectory);
        } catch {
            return;
        }
        const dead: Array<{ directory: string; written: number }> = [];
        for (const name of names) {
            if (name === this.runId) {
                continue;
            }
            const directory = this.directoryOf(name);
            if (isRunId(name) && this.isLive(name)) {
                continue;
            }
            dead.push({ directory, written: lastWritten(directory) });
        }
        dead.sort((a, b) => b.written - a.written);
        dead.forEach(({ directory, written }, index) => {
            if (index < keepDead && this.now() - written <= RUN_LIMITS.maxAgeMs) {
                return;
            }
            try {
                rmSync(directory, { recursive: true, force: true });
            } catch (error) {
                this.options.logger.warn(`cannot remove ${directory}`, error);
            }
        });
    }

    /**
     * At a clean quit: unlock and remove this run's directory, or with `keep`, leave it for a
     * later launch, as a run that crashed does. Never throws.
     */
    end(keep = false): void {
        const release = this.release;
        this.release = null;
        try {
            release?.();
            if (!keep) {
                rmSync(this.directory, { recursive: true, force: true });
            }
        } catch (error) {
            this.options.logger.warn(`cannot remove ${this.directory}`, error);
        }
    }
}
