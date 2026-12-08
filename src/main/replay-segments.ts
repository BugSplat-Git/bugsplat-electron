/**
 * Session replay segments on disk. No Electron imports: the main-process hang watchdog worker
 * bundles this file to attach the recording while main is stuck.
 */
import type { BugSplatAttachment } from 'bugsplat';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../shared/logger';

export const REPLAY_MANIFEST = 'bugsplat-replay.json';
export const SEGMENT_FILES = [
    'bugsplat-replay-0.rrweb.ndjson',
    'bugsplat-replay-1.rrweb.ndjson',
] as const;

const META_PREFIX = '{"type":4,';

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
}

export interface SegmentWriterOptions {
    directory: string;
    rrwebVersion: string;
    checkoutEveryMs: number;
    maxSegmentBytes: number;
    sessionStartMs: number;
    logger: Logger;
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
                this.startSegment(meta);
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
        };
    }

    /** The manifest and segment files, once everything received so far is on disk. */
    async attachments(): Promise<BugSplatAttachment[]> {
        await this.flush();
        return readReplayDirectory(this.options.directory);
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
            `session replay: ${SEGMENT_FILES[slot]} reached ${this.options.maxSegmentBytes} bytes; recording resumes at the next checkout`,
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
                this.options.logger.warn('session replay: cannot write the recording', error),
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
    /** Attach nothing unless the newest segment was last written within this window (ms since epoch). */
    newestBetween?: [number, number];
}

/** Read a replay directory into attachments. Never throws; `[]` when there is nothing usable. */
export async function readReplayDirectory(
    directory: string,
    options: ReadReplayOptions = {},
): Promise<BugSplatAttachment[]> {
    try {
        const manifestText = await fs.readFile(join(directory, REPLAY_MANIFEST), 'utf8');
        const manifest = parseManifest(manifestText);
        const newest = manifest?.files.at(-1);
        if (!manifest || !newest) {
            return [];
        }
        if (options.newestBetween) {
            const written = (await fs.stat(join(directory, newest))).mtimeMs;
            const [from, to] = options.newestBetween;
            if (written < from || written > to) {
                return [];
            }
        }
        const segments: BugSplatAttachment[] = [];
        for (const file of manifest.files) {
            const data = await fs.readFile(join(directory, file)).catch(() => null);
            if (data?.byteLength) {
                segments.push({ filename: file, data: new Uint8Array(data) });
            }
        }
        if (!segments.length) {
            return [];
        }
        return [
            { filename: REPLAY_MANIFEST, data: new TextEncoder().encode(manifestText) },
            ...segments,
        ];
    } catch {
        return [];
    }
}
