/**
 * Breadcrumbs on disk. No Electron imports: the main-process hang watchdog worker bundles this
 * file to attach the breadcrumbs while main is stuck.
 */
import type { BugSplatAttachment } from 'bugsplat';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { BREADCRUMB_LIMITS, levelRank, type FittedBreadcrumb } from '../shared/breadcrumbs';
import type { Logger } from '../shared/logger';
import { BREADCRUMBS_FILE, BSB1, BreadcrumbRing, DEFAULT_LANES } from './breadcrumb-ring';
import { uuidBytes } from './replay-ring';

export { BREADCRUMBS_FILE };
export const JOURNAL_FILES = ['breadcrumbs-0.ndjson', 'breadcrumbs-1.ndjson'] as const;

const JOURNAL_FORMAT = 'bugsplat-breadcrumbs-journal';
/** Batches queued for the disk at most; past this the journal catches up with a snapshot. */
const MAX_QUEUED_WRITES = 32;

export interface BreadcrumbEntry extends FittedBreadcrumb {
    /** Entry number, from 1. A repeat rewrites the entry with the same number. */
    seq: number;
    timeMs: number;
    lastTimeMs: number;
    repeat: number;
}

export interface BreadcrumbSession {
    sdkVersion: string;
    sessionStartMs: number;
    /** The run (`RunRegistry.runId`), written as the session id the replay recording also has. */
    runId?: string;
}

interface JournalHeader extends BreadcrumbSession {
    kind: 'header';
    format: typeof JOURNAL_FORMAT;
    version: 1;
    generation: number;
    clockAtMs?: number;
    clockOffsetMs?: number;
}

/**
 * The clocks when a journal line was written: the session time, and the wall clock minus the
 * session clock. A wall-clock time (a dump's modification time) is turned into session time
 * through the offset that was in effect at that time, even if the wall clock was changed
 * before or after it.
 */
export interface JournalClock {
    clockAtMs: number;
    clockOffsetMs: number;
}

type JournalLine = BreadcrumbEntry & Partial<JournalClock>;

/** Keep the newest entries within the cap, ordered for a reader. */
export function capAndOrder(entries: Iterable<BreadcrumbEntry>): BreadcrumbEntry[] {
    return [...entries]
        .sort((a, b) => a.seq - b.seq)
        .slice(-BREADCRUMB_LIMITS.breadcrumbs)
        .sort((a, b) => a.timeMs - b.timeMs || a.seq - b.seq);
}

/** The `breadcrumbs.bsb` a report carries, or nothing when there are no entries. */
export function breadcrumbsAttachment(
    session: BreadcrumbSession,
    entries: readonly BreadcrumbEntry[],
): BugSplatAttachment[] {
    if (!entries.length) {
        return [];
    }
    const ring = new BreadcrumbRing(DEFAULT_LANES, {
        sessionStartUs: session.sessionStartMs * 1000,
        sdk: 'electron',
        sdkVersion: session.sdkVersion,
        sessionId: uuidBytes(session.runId),
    });
    for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
        ring.write(0, {
            timeUs: entry.timeMs * 1000,
            lastTimeUs: entry.lastTimeMs * 1000,
            repeat: entry.repeat,
            level: levelRank(entry.level),
            flags: entry.truncated ? BSB1.flagMessageTruncated : 0,
            category: entry.category,
            message: entry.message,
            data: entry.data ? JSON.stringify(entry.data) : '',
        });
    }
    return [{ filename: BREADCRUMBS_FILE, data: new Uint8Array(ring.blob) }];
}

export interface BreadcrumbJournalOptions {
    directory: string;
    session: BreadcrumbSession;
    logger: Logger;
    /** Everything kept in memory, written at the top of each new journal file. */
    snapshot: () => BreadcrumbEntry[];
    /** Lines per file before the other file is started with a snapshot. */
    maxLines?: number;
    /** The session time now, and the wall clock minus the session clock. */
    clock?: () => JournalClock;
}

/**
 * Two alternating journal files. Each entry (and each update of a repeated entry) is appended
 * as one line, in batches, off the main thread's critical path. When the current file is
 * full, the other file is started with a snapshot of everything kept in memory, so the newest
 * file alone holds the whole list and the older one covers a crash in the middle of a rotation.
 */
export class BreadcrumbJournal {
    private slot: 0 | 1 = 0;
    private generation = 0;
    private lines = 0;
    private pending: string[] = [];
    private scheduled = false;
    /** Writes queued and not finished yet. */
    private queued = 0;
    /** Lines were dropped from the queue; a snapshot is written once it is empty. */
    private behind = false;
    private chain: Promise<void> = Promise.resolve();
    private closed = false;
    private readonly maxLines: number;

    constructor(private readonly options: BreadcrumbJournalOptions) {
        this.maxLines = options.maxLines ?? 4 * BREADCRUMB_LIMITS.breadcrumbs;
    }

    get directory(): string {
        return this.options.directory;
    }

    start(): void {
        this.rotate();
    }

    /**
     * Stop writing, before the run removes its directory at a clean quit: nothing is written,
     * created or reported after this. Lines not on disk yet are dropped.
     */
    close(): void {
        this.closed = true;
    }

    write(entry: BreadcrumbEntry): void {
        if (!this.behind) {
            const line: JournalLine = { ...entry, ...this.clock() };
            this.pending.push(`${JSON.stringify(line)}\n`);
            // More than a file holds before the next drain: a snapshot replaces them.
            if (this.pending.length > this.maxLines) {
                this.fallBehind();
            }
        }
        this.schedule();
    }

    /** Resolves once everything written so far is on disk. */
    async flush(): Promise<void> {
        this.drain();
        for (;;) {
            const chain = this.chain;
            await chain;
            if (chain === this.chain && !this.behind) {
                return;
            }
        }
    }

    private schedule(): void {
        if (!this.scheduled) {
            this.scheduled = true;
            setImmediate(() => this.drain());
        }
    }

    /**
     * Stop queueing lines when the disk can't keep up: everything is kept in memory (within the
     * caps), and once the queued writes are done a snapshot of it starts a new file.
     */
    private fallBehind(): void {
        this.behind = true;
        this.pending = [];
    }

    private drain(): void {
        this.scheduled = false;
        if (this.behind) {
            if (this.queued === 0) {
                this.behind = false;
                this.rotate();
            }
            return;
        }
        if (!this.pending.length) {
            return;
        }
        if (this.queued >= MAX_QUEUED_WRITES) {
            this.fallBehind();
            return;
        }
        if (this.lines + this.pending.length > this.maxLines) {
            this.rotate();
            return;
        }
        const text = this.pending.join('');
        this.lines += this.pending.length;
        this.pending = [];
        const path = join(this.options.directory, JOURNAL_FILES[this.slot]);
        this.enqueue(() => fs.appendFile(path, text));
    }

    private clock(): Partial<JournalClock> {
        try {
            return this.options.clock?.() ?? {};
        } catch {
            return {};
        }
    }

    private rotate(): void {
        this.pending = [];
        if (this.generation > 0) {
            this.slot = this.slot === 0 ? 1 : 0;
        }
        const header: JournalHeader = {
            kind: 'header',
            format: JOURNAL_FORMAT,
            version: 1,
            generation: this.generation,
            ...this.options.session,
            ...this.clock(),
        };
        this.generation += 1;
        const entries = this.options.snapshot();
        this.lines = entries.length;
        const text = [header, ...entries].map((line) => `${JSON.stringify(line)}\n`).join('');
        const path = join(this.options.directory, JOURNAL_FILES[this.slot]);
        this.enqueue(async () => {
            await fs.mkdir(this.options.directory, { recursive: true });
            await fs.writeFile(path, text);
        });
    }

    private enqueue(task: () => Promise<void>): void {
        this.queued += 1;
        this.chain = this.chain
            .then(() => (this.closed ? undefined : task()))
            .catch((error: unknown) => {
                // A write under way when the journal was closed fails once the directory is gone.
                if (!this.closed) {
                    this.options.logger.warn('breadcrumbs: cannot write to disk', error);
                }
            })
            .finally(() => {
                this.queued -= 1;
                if (this.behind && this.queued === 0) {
                    this.drain();
                }
            });
    }
}

function parseLine(line: string): unknown {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

function isEntry(value: unknown): value is BreadcrumbEntry {
    const entry = value as Partial<BreadcrumbEntry> | null;
    return (
        !!entry &&
        typeof entry.seq === 'number' &&
        typeof entry.timeMs === 'number' &&
        typeof entry.lastTimeMs === 'number' &&
        typeof entry.repeat === 'number' &&
        typeof entry.message === 'string' &&
        typeof entry.category === 'string' &&
        typeof entry.level === 'string'
    );
}

export interface ReadBreadcrumbsOptions {
    /**
     * Only entries that started by this wall-clock time (Unix ms), and nothing from a session
     * that started after it. It is compared through the clock offset in effect at that time,
     * the later one for a time the wall clock showed twice.
     */
    until?: number;
    /** As `until`, but already on the session clock the entries are stamped with. */
    untilSessionMs?: number;
    /** Throw when a file is there but can't be read (too many open files, in use). */
    throwOnReadError?: boolean;
}

type JournalFile = { header: JournalHeader; lines: unknown[] };

/** The newest session's journal files, oldest first, with their lines parsed. */
async function readJournal(directory: string, throwOnReadError = false): Promise<JournalFile[]> {
    const files: JournalFile[] = [];
    for (const name of JOURNAL_FILES) {
        const text = await fs.readFile(join(directory, name), 'utf8').catch((error: unknown) => {
            if (throwOnReadError && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                throw error;
            }
            return '';
        });
        const lines = text.split('\n');
        const header = parseLine(lines[0]) as JournalHeader | null;
        if (header?.format === JOURNAL_FORMAT && header.version === 1) {
            files.push({ header, lines: lines.slice(1).map(parseLine) });
        }
    }
    files.sort((a, b) => a.header.generation - b.header.generation);
    const session = files.at(-1)?.header;
    if (session && files.some((file) => file.header.sessionStartMs !== session.sessionStartMs)) {
        files.splice(0, files.length - 1);
    }
    return files;
}

/** The clocks each line of the session was written with, in the order it wrote them. */
function clockReadings(files: readonly JournalFile[]): JournalClock[] {
    const readings: JournalClock[] = [];
    for (const file of files) {
        for (const line of [file.header, ...file.lines]) {
            const { clockAtMs, clockOffsetMs } = (line ?? {}) as Partial<Record<string, unknown>>;
            if (
                typeof clockAtMs === 'number' &&
                Number.isFinite(clockAtMs) &&
                typeof clockOffsetMs === 'number' &&
                Number.isFinite(clockOffsetMs)
            ) {
                readings.push({ clockAtMs, clockOffsetMs });
            }
        }
    }
    return readings;
}

/**
 * A wall-clock time as session time, through the offset in effect when it was that time: the
 * stretch between two readings it falls in on that stretch's offset. Otherwise (before the
 * first reading, or none) through the latest offset, or with the clocks taken to agree.
 *
 * Once the wall clock was set back it showed some times twice, and such a time falls in two
 * stretches. It is taken for the later one. A run keeps the files, or failing that the time, of
 * every dump it sees, so a dump this is asked for is one its run didn't get to: it was written
 * as the run ended.
 */
function toSessionTime(wallMs: number, readings: readonly JournalClock[]): number {
    for (let index = readings.length - 1; index >= 0; index--) {
        const reading = readings[index];
        const sessionMs = wallMs - reading.clockOffsetMs;
        const next = readings[index + 1];
        if (sessionMs >= reading.clockAtMs && (!next || sessionMs < next.clockAtMs)) {
            return sessionMs;
        }
    }
    return wallMs - (readings.at(-1)?.clockOffsetMs ?? 0);
}

/**
 * A wall-clock time (Unix ms) on the session clock of the run whose journal is in `directory`,
 * through the clock offset in effect at that time. The same time when the run left no journal.
 */
export async function journalSessionTime(
    directory: string,
    wallMs: number,
    throwOnReadError = false,
): Promise<number> {
    return toSessionTime(wallMs, clockReadings(await readJournal(directory, throwOnReadError)));
}

/** Read a journal directory back into the file a report carries. Never throws; `[]` when empty. */
export async function readBreadcrumbDirectory(
    directory: string,
    options: ReadBreadcrumbsOptions = {},
): Promise<BugSplatAttachment[]> {
    const files = await readJournal(directory, options.throwOnReadError);
    if (!files.length) {
        return [];
    }
    const session = files[files.length - 1].header;
    const until =
        options.untilSessionMs !== undefined
            ? options.untilSessionMs
            : options.until === undefined
              ? undefined
              : toSessionTime(options.until, clockReadings(files));
    if (until !== undefined && session.sessionStartMs > until) {
        return [];
    }
    const merged = new Map<number, BreadcrumbEntry>();
    // Revisions of a repeated entry that run past the cutoff: only its first occurrence is known
    // to be before it, so that is all such an entry keeps when no earlier revision survived.
    const spanning = new Map<number, BreadcrumbEntry>();
    for (const file of files) {
        for (const entry of file.lines) {
            if (!isEntry(entry)) {
                continue;
            }
            const key = entry.seq;
            if (until === undefined || entry.lastTimeMs <= until) {
                merged.set(key, entry);
            } else if (entry.timeMs <= until && !spanning.has(key)) {
                spanning.set(key, { ...entry, lastTimeMs: entry.timeMs, repeat: 1 });
            }
        }
    }
    for (const [key, entry] of spanning) {
        if (!merged.has(key)) {
            merged.set(key, entry);
        }
    }
    return breadcrumbsAttachment(
        {
            sdkVersion: session.sdkVersion,
            sessionStartMs: session.sessionStartMs,
            runId: session.runId,
        },
        capAndOrder(merged.values()),
    );
}
