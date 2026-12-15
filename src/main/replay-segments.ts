/**
 * Replay segments on disk. No Electron imports: the main-process hang watchdog worker
 * bundles this file to attach the recording while main is stuck.
 */
import type { BugSplatAttachment } from 'bugsplat';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../shared/logger';

export const REPLAY_MANIFEST = 'bugsplat-replay.json';
/** Written when a run starts recording, so a dump can be matched to the run that wrote it. */
export const REPLAY_RUN_FILE = 'bugsplat-replay-run.json';
export const SEGMENT_FILES = [
    'bugsplat-replay-0.rrweb.ndjson',
    'bugsplat-replay-1.rrweb.ndjson',
] as const;

const META_PREFIX = '{"type":4,';
const FULL_SNAPSHOT_PREFIX = '{"type":2,';

export interface ReplayManifest {
    version: 1;
    sdk: 'electron';
    format: 'rrweb';
    rrwebVersion: string;
    checkoutEveryMs: number;
    /** Start of the session clock that stamps the events and the breadcrumbs, Unix ms. */
    sessionStartMs: number;
    width: number;
    height: number;
    files: string[];
    truncated?: string[];
    /** The run that recorded it, so a report saved for the next launch never gets another run's. */
    runId?: string;
}

export interface SegmentWriterOptions {
    directory: string;
    rrwebVersion: string;
    checkoutEveryMs: number;
    maxSegmentBytes: number;
    sessionStartMs: number;
    logger: Logger;
    runId?: string;
}

type Slot = 0 | 1;

function metaSize(line: string): { width: number; height: number } | null {
    try {
        const event = JSON.parse(line) as {
            type?: unknown;
            data?: { width?: unknown; height?: unknown };
        };
        if (event?.type !== 4) {
            return null;
        }
        const { width, height } = event.data ?? {};
        return {
            width: typeof width === 'number' ? width : 0,
            height: typeof height === 'number' ? height : 0,
        };
    } catch {
        return null;
    }
}

/**
 * The Meta event a segment starts with, or null unless a Meta event and a complete full
 * snapshot come first. `data` must end at a line break.
 */
function segmentStart(
    data: Uint8Array,
): { timestamp: number; width: number; height: number } | null {
    const end = data.indexOf(10);
    if (end < 0) {
        return null;
    }
    const next = data.subarray(end + 1, end + 1 + FULL_SNAPSHOT_PREFIX.length);
    if (Buffer.from(next).toString('utf8') !== FULL_SNAPSHOT_PREFIX) {
        return null;
    }
    const line = Buffer.from(data.subarray(0, end)).toString('utf8');
    const size = metaSize(line);
    if (!size) {
        return null;
    }
    const { timestamp } = JSON.parse(line) as { timestamp?: unknown };
    return typeof timestamp === 'number' ? { timestamp, ...size } : null;
}

/**
 * Two alternating NDJSON segment files. Each rrweb Meta event (the start of a full snapshot,
 * at every checkout and whenever recording restarts) truncates the older slot and starts a
 * new segment there; every other event is appended to the current segment.
 */
export class SegmentWriter {
    private newest: Slot | null = null;
    private appending = false;
    private readonly filled = new Set<Slot>();
    private bytes = 0;
    private readonly capped = new Set<Slot>();
    private width = 0;
    private height = 0;
    private pendingMeta: { line: string; size: { width: number; height: number } } | null = null;
    private chain: Promise<void> = Promise.resolve();

    constructor(private readonly options: SegmentWriterOptions) {}

    get directory(): string {
        return this.options.directory;
    }

    /** Append serialized rrweb events (one JSON object per string). */
    append(lines: readonly unknown[]): void {
        let pending: string[] = [];
        const write = (): void => {
            if (pending.length && this.newest !== null) {
                this.enqueueAppend(this.newest, pending.join(''));
            }
            pending = [];
        };
        for (const line of lines) {
            if (typeof line !== 'string' || !line.startsWith('{') || line.includes('\n')) {
                continue;
            }
            const meta = line.startsWith(META_PREFIX) ? metaSize(line) : null;
            if (meta) {
                write();
                this.appending = false;
                this.pendingMeta = { line, size: meta };
                continue;
            }
            if (this.pendingMeta) {
                // A segment starts only once its full snapshot fits, so a snapshot over the
                // limit never replaces a slot that still holds a replayable recording.
                const start = this.pendingMeta;
                this.pendingMeta = null;
                if (!line.startsWith(FULL_SNAPSHOT_PREFIX)) {
                    continue;
                }
                const size = Buffer.byteLength(start.line) + Buffer.byteLength(line) + 2;
                if (size > this.options.maxSegmentBytes) {
                    this.options.logger.warn(
                        `replay: a full snapshot over ${this.options.maxSegmentBytes} bytes was skipped; the previous recording is kept`,
                    );
                    continue;
                }
                this.startSegment(start.size);
                this.bytes = size;
                pending.push(`${start.line}\n`, `${line}\n`);
                continue;
            }
            if (!this.appending || this.newest === null || this.capped.has(this.newest)) {
                continue;
            }
            const size = Buffer.byteLength(line) + 1;
            if (this.bytes + size > this.options.maxSegmentBytes) {
                write();
                this.capSegment(this.newest);
                continue;
            }
            this.bytes += size;
            pending.push(`${line}\n`);
        }
        write();
    }

    /** Stop appending until the next Meta event (recording paused or moved to another window). */
    interrupt(): void {
        this.appending = false;
        this.pendingMeta = null;
    }

    flush(): Promise<void> {
        return this.chain;
    }

    manifest(): ReplayManifest | null {
        const files = this.files();
        if (!files.length) {
            return null;
        }
        const truncated = [...this.capped].map((slot) => SEGMENT_FILES[slot]);
        return {
            version: 1,
            sdk: 'electron',
            format: 'rrweb',
            rrwebVersion: this.options.rrwebVersion,
            checkoutEveryMs: this.options.checkoutEveryMs,
            sessionStartMs: this.options.sessionStartMs,
            width: this.width,
            height: this.height,
            files,
            ...(truncated.length ? { truncated } : {}),
            ...(this.options.runId ? { runId: this.options.runId } : {}),
        };
    }

    /** The manifest and segment files, once everything received so far is on disk. */
    attachments(): Promise<BugSplatAttachment[]> {
        // Read in the write queue, so no slot is reused between reading the manifest and
        // reading the segments.
        // Only this run's manifest: never a recording an earlier run left in the directory.
        const read = this.chain.then(() =>
            readReplayDirectory(this.options.directory, { runId: this.options.runId }),
        );
        this.chain = read.then(() => undefined);
        return read;
    }

    private files(): string[] {
        if (this.newest === null) {
            return [];
        }
        const older: Slot = this.newest === 0 ? 1 : 0;
        return this.filled.has(older)
            ? [SEGMENT_FILES[older], SEGMENT_FILES[this.newest]]
            : [SEGMENT_FILES[this.newest]];
    }

    private startSegment(size: { width: number; height: number }): void {
        const slot: Slot = this.newest === 0 ? 1 : 0;
        this.newest = slot;
        this.appending = true;
        this.filled.add(slot);
        this.bytes = 0;
        this.capped.delete(slot);
        this.width = size.width;
        this.height = size.height;
        const path = join(this.options.directory, SEGMENT_FILES[slot]);
        const manifest = JSON.stringify(this.manifest());
        this.enqueue(async () => {
            await fs.mkdir(this.options.directory, { recursive: true });
            await fs.writeFile(path, '');
            await this.writeManifest(manifest);
        });
    }

    private capSegment(slot: Slot): void {
        this.capped.add(slot);
        this.options.logger.warn(
            `replay: ${SEGMENT_FILES[slot]} reached ${this.options.maxSegmentBytes} bytes; recording resumes at the next checkout`,
        );
        const manifest = JSON.stringify(this.manifest());
        this.enqueue(() => this.writeManifest(manifest));
    }

    private enqueueAppend(slot: Slot, text: string): void {
        const path = join(this.options.directory, SEGMENT_FILES[slot]);
        this.enqueue(() => fs.appendFile(path, text));
    }

    private enqueue(task: () => Promise<void>): void {
        this.chain = this.chain
            .then(task)
            .catch((error: unknown) =>
                this.options.logger.warn('replay: cannot write the recording', error),
            );
    }

    private async writeManifest(text: string): Promise<void> {
        const path = join(this.options.directory, REPLAY_MANIFEST);
        await fs.writeFile(`${path}.tmp`, text);
        await fs.rename(`${path}.tmp`, path);
    }
}

export function parseManifest(text: string): ReplayManifest | null {
    try {
        const parsed = JSON.parse(text) as Partial<ReplayManifest> | null;
        if (parsed?.version !== 1 || parsed.format !== 'rrweb' || !Array.isArray(parsed.files)) {
            return null;
        }
        const allowed: readonly string[] = SEGMENT_FILES;
        return {
            ...(parsed as ReplayManifest),
            files: parsed.files.filter((file) => allowed.includes(file)),
        };
    } catch {
        return null;
    }
}

export interface ReadReplayOptions {
    /**
     * Attach nothing unless the newest segment was last written within this window (ms since
     * epoch). The start is moved back by the recording's checkout interval: an idle page writes
     * only at checkouts, so its newest segment can be that much older.
     */
    newestBetween?: [number, number];
    /** Attach nothing unless the manifest was written by this run. */
    runId?: string;
}

/** Read a replay directory into attachments. Never throws; `[]` when there is nothing usable. */
export async function readReplayDirectory(
    directory: string,
    options: ReadReplayOptions = {},
): Promise<BugSplatAttachment[]> {
    try {
        const manifest = parseManifest(await fs.readFile(join(directory, REPLAY_MANIFEST), 'utf8'));
        if (!manifest || (options.runId !== undefined && manifest.runId !== options.runId)) {
            return [];
        }
        // Another process (the hang watchdog) can read while a slot is being reused, so
        // each segment must start with a Meta event and they are put in the order those
        // were recorded; the attached manifest lists only the segments attached.
        const segments: Array<{
            file: string;
            data: Uint8Array;
            start: NonNullable<ReturnType<typeof segmentStart>>;
        }> = [];
        for (const file of manifest.files) {
            const read = await fs.readFile(join(directory, file)).catch(() => null);
            // A line still being appended (or cut off by a crash) is not valid NDJSON yet.
            const data = read?.subarray(0, read.lastIndexOf(10) + 1);
            const start = data?.byteLength ? segmentStart(data) : null;
            if (data && start) {
                segments.push({ file, data: new Uint8Array(data), start });
            }
        }
        segments.sort((a, b) => a.start.timestamp - b.start.timestamp);
        const newest = segments.at(-1);
        if (!newest) {
            return [];
        }
        if (options.newestBetween) {
            const written = (await fs.stat(join(directory, newest.file))).mtimeMs;
            const [from, to] = options.newestBetween;
            const idle = Number.isFinite(manifest.checkoutEveryMs) ? manifest.checkoutEveryMs : 0;
            if (written < from - idle || written > to) {
                return [];
            }
        }
        const files = segments.map((segment) => segment.file);
        const truncated = Array.isArray(manifest.truncated)
            ? manifest.truncated.filter((file) => files.includes(file))
            : [];
        const { truncated: _truncated, runId: _runId, ...rest } = manifest;
        const attached: ReplayManifest = {
            ...rest,
            width: newest.start.width,
            height: newest.start.height,
            files,
            ...(truncated.length ? { truncated } : {}),
        };
        return [
            {
                filename: REPLAY_MANIFEST,
                data: new TextEncoder().encode(JSON.stringify(attached)),
            },
            ...segments.map(({ file, data }) => ({ filename: file, data })),
        ];
    } catch {
        return [];
    }
}

/** When the run that recorded `directory` started, or null if it is not known. */
export async function readReplayRunStart(directory: string): Promise<number | null> {
    try {
        const parsed = JSON.parse(await fs.readFile(join(directory, REPLAY_RUN_FILE), 'utf8')) as {
            startedAt?: unknown;
        } | null;
        return typeof parsed?.startedAt === 'number' ? parsed.startedAt : null;
    } catch {
        return null;
    }
}
