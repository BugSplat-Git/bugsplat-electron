import type { BugSplatAttachment } from 'bugsplat';
import { join } from 'node:path';
import {
    BREADCRUMB_LIMITS,
    fitBreadcrumb,
    type BreadcrumbData,
    type BreadcrumbLevel,
    type BreadcrumbOptions,
} from '../shared/breadcrumbs';
import type { Logger } from '../shared/logger';
import {
    BreadcrumbJournal,
    breadcrumbsAttachment,
    capAndOrder,
    type BreadcrumbEntry,
    type BreadcrumbSession,
} from './breadcrumb-journal';
import { sessionNowMs, sessionStartMs } from './clock';
import type { Breadcrumb, ResolvedBreadcrumbOptions } from './options';

const RECORDER_KEY = Symbol.for('@bugsplat/electron/breadcrumbs');

type GlobalWithRecorder = typeof globalThis & { [RECORDER_KEY]?: BreadcrumbRecorder };

/** The breadcrumbs journal of a run: `breadcrumbs` in its run directory. */
export function breadcrumbsDirectoryOf(runDirectory: string): string {
    return join(runDirectory, 'breadcrumbs');
}

/**
 * Breadcrumbs and log lines of this session, newest kept, in two lists with their own caps so
 * log lines never push breadcrumbs out. Entries added before `init()` are kept until
 * `configure()`, which drops them when breadcrumbs are off, or runs them through `beforeAdd` and
 * starts writing everything to disk.
 */
export class BreadcrumbRecorder {
    private readonly lanes: Record<BreadcrumbEntry['kind'], BreadcrumbEntry[]> = {
        breadcrumb: [],
        log: [],
    };
    private readonly seq = { breadcrumb: 0, log: 0 };
    private options: ResolvedBreadcrumbOptions | null = null;
    private disabled = false;
    private journal: BreadcrumbJournal | null = null;
    private journalDirectory: string | undefined;
    private adding = false;
    private logger: Logger | null = null;
    private sdkVersion = '';
    private runId: string | undefined;
    /** @internal Stops the automatic sources. */
    stopSources: (() => void) | null = null;

    constructor(
        private readonly now: () => number = sessionNowMs,
        private readonly wallNow: () => number = Date.now,
    ) {}

    get session(): BreadcrumbSession {
        return { sdkVersion: this.sdkVersion, sessionStartMs: sessionStartMs(), runId: this.runId };
    }

    get directory(): string | undefined {
        return this.journalDirectory;
    }

    get enabled(): boolean {
        return !this.disabled;
    }

    /** A breadcrumb (`kind: 'breadcrumb'`) or a log line (`kind: 'log'`). */
    add(
        kind: BreadcrumbEntry['kind'],
        message: unknown,
        options?: BreadcrumbOptions,
        timeMs?: number,
    ): void {
        if (this.disabled || this.adding) {
            return;
        }
        this.adding = true;
        try {
            const fitted = this.filter(kind, fitBreadcrumb(message, options ?? {}), timeMs);
            if (fitted) {
                this.commit(kind, fitted, timeMs ?? this.now());
            }
        } catch (error) {
            this.logger?.warn('breadcrumbs: cannot add an entry', error);
        } finally {
            this.adding = false;
        }
    }

    configure(
        options: false | ResolvedBreadcrumbOptions,
        context: {
            sdkVersion: string;
            logger: Logger;
            /** This run's journal directory; without one, breadcrumbs are kept in memory only. */
            directory?: string;
            /** The run the journal directory belongs to, written as the file's session id. */
            runId?: string;
        },
    ): void {
        this.sdkVersion = context.sdkVersion;
        this.runId = context.runId;
        this.logger = context.logger;
        if (!options) {
            this.disabled = true;
            this.lanes.breadcrumb = [];
            this.lanes.log = [];
            return;
        }
        this.options = options;
        this.disabled = false;
        if (options.beforeAdd) {
            // As in add(): what the hook adds or logs while it runs is not recorded.
            this.adding = true;
            try {
                for (const kind of ['breadcrumb', 'log'] as const) {
                    this.lanes[kind] = this.lanes[kind].flatMap((entry) => {
                        const kept = this.filter(kind, entry, entry.timeMs);
                        const { seq, timeMs, lastTimeMs, repeat } = entry;
                        return kept ? [{ kind, seq, timeMs, lastTimeMs, repeat, ...kept }] : [];
                    });
                }
            } finally {
                this.adding = false;
            }
        }
        if (context.directory) {
            // The run's own directory: the journal never shares it with another run.
            this.journalDirectory = context.directory;
            this.journal = new BreadcrumbJournal({
                directory: context.directory,
                session: this.session,
                logger: context.logger,
                snapshot: () => this.entries(),
                clock: () => {
                    const clockAtMs = this.now();
                    return { clockAtMs, clockOffsetMs: this.wallNow() - clockAtMs };
                },
            });
            this.journal.start();
        }
    }

    entries(): BreadcrumbEntry[] {
        return capAndOrder([...this.lanes.breadcrumb, ...this.lanes.log]);
    }

    /**
     * `breadcrumbs.bsb`, or nothing when there are no entries. With `untilWallMs`
     * (Unix ms, such as a dump's time), only entries that started by then, and a repeat folded
     * past it counted once at its first occurrence.
     */
    attachments(untilWallMs?: number): BugSplatAttachment[] {
        let entries = this.entries();
        if (untilWallMs !== undefined) {
            const until = untilWallMs - (this.wallNow() - this.now());
            entries = entries
                .filter((entry) => entry.timeMs <= until)
                .map((entry) =>
                    entry.lastTimeMs <= until
                        ? entry
                        : { ...entry, lastTimeMs: entry.timeMs, repeat: 1 },
                );
        }
        return breadcrumbsAttachment(this.session, entries);
    }

    flush(): Promise<void> {
        return this.journal?.flush() ?? Promise.resolve();
    }

    private filter(
        kind: BreadcrumbEntry['kind'],
        entry: ReturnType<typeof fitBreadcrumb>,
        timeMs: number | undefined,
    ): ReturnType<typeof fitBreadcrumb> | null {
        const hook = this.options?.beforeAdd;
        if (!hook) {
            return entry;
        }
        const candidate: Breadcrumb = {
            kind,
            timeMs: timeMs ?? this.now(),
            level: entry.level,
            category: entry.category,
            message: entry.message,
            data: entry.data ? { ...entry.data } : undefined,
        };
        let result: Breadcrumb | null | undefined | void;
        try {
            result = hook(candidate);
        } catch (error) {
            this.logger?.warn('breadcrumbs: beforeAdd threw; the entry was dropped', error);
            return null;
        }
        if (result === null || (result as unknown) === false) {
            return null;
        }
        const chosen = !result || typeof result !== 'object' ? candidate : result;
        const fitted = fitBreadcrumb(chosen.message, chosen);
        // The hook saw the entry already shortened, so refitting it can't tell it was.
        if (entry.truncated) {
            fitted.truncated = true;
        }
        return fitted;
    }

    private commit(
        kind: BreadcrumbEntry['kind'],
        fitted: ReturnType<typeof fitBreadcrumb>,
        timeMs: number,
    ): void {
        const lane = this.lanes[kind];
        const latest = lane.at(-1);
        if (latest && sameContent(latest, fitted)) {
            latest.repeat += 1;
            // Renderer times can arrive out of order: keep the earliest and the latest.
            latest.timeMs = Math.min(latest.timeMs, timeMs);
            latest.lastTimeMs = Math.max(latest.lastTimeMs, timeMs);
            // An occurrence that lost content leaves the folded entry marked.
            if (fitted.truncated) {
                latest.truncated = true;
            }
            this.journal?.write(latest);
            return;
        }
        this.seq[kind] += 1;
        const entry: BreadcrumbEntry = {
            kind,
            seq: this.seq[kind],
            timeMs,
            lastTimeMs: timeMs,
            repeat: 1,
            ...fitted,
        };
        lane.push(entry);
        const cap =
            kind === 'breadcrumb' ? BREADCRUMB_LIMITS.breadcrumbs : BREADCRUMB_LIMITS.logLines;
        if (lane.length > cap) {
            lane.splice(0, lane.length - cap);
        }
        this.journal?.write(entry);
    }
}

function sameData(a: BreadcrumbData | undefined, b: BreadcrumbData | undefined): boolean {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function sameContent(
    entry: BreadcrumbEntry,
    next: { level: BreadcrumbLevel; category: string; message: string; data?: BreadcrumbData },
): boolean {
    return (
        entry.level === next.level &&
        entry.category === next.category &&
        entry.message === next.message &&
        sameData(entry.data, next.data)
    );
}

/** The breadcrumbs of this process, shared by every copy of the SDK loaded into it. */
export function breadcrumbRecorder(): BreadcrumbRecorder {
    const scope = globalThis as GlobalWithRecorder;
    scope[RECORDER_KEY] ??= new BreadcrumbRecorder();
    return scope[RECORDER_KEY];
}

/** @internal */
export function resetBreadcrumbsForTests(): void {
    (globalThis as GlobalWithRecorder)[RECORDER_KEY]?.stopSources?.();
    delete (globalThis as GlobalWithRecorder)[RECORDER_KEY];
}

/**
 * Leave a breadcrumb: a short message, shown with the next report beside the replay
 * recording, if there is one. Experimental. Does nothing while breadcrumbs are off (the
 * default): turn them on with `breadcrumbs: true` in `init()`. Safe to call before `init()`;
 * what is added before it is kept only if `init()` turns breadcrumbs on.
 */
export function addBreadcrumb(message: string, options?: BreadcrumbOptions): void {
    breadcrumbRecorder().add('breadcrumb', message, options);
}
