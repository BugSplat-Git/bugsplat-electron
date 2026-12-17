/**
 * The replay recording: a BSR1 ring of JPEG frames, `bugsplat-replay.bsr`, the format the
 * Unity, Unreal and native SDKs attach. No Electron imports: the main-process hang watchdog
 * worker bundles this file to attach the recording while main is stuck.
 *
 * Layout (little-endian): a 128-byte header, a directory of 32-byte entries, one per slot, then
 * the slots, each `slotCapacity` bytes, from `dataOffset` (aligned to 4096). Each entry holds a
 * sequence number (odd while its slot is written, `2k` once frame `k` is committed), the JPEG's
 * length, a CRC-32 over the entry and the JPEG, the frame's size and its capture time in Unix
 * microseconds. A reader keeps a slot only when its sequence number is even and non-zero and
 * its CRC matches, so a copy taken mid-write loses that one frame rather than misplacing it.
 */
import type { BugSplatAttachment } from 'bugsplat';
import { closeSync, fchmodSync, openSync, promises as fs, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../shared/logger';

export const REPLAY_FILE = 'bugsplat-replay.bsr';

export const BSR1 = {
    headerSize: 128,
    entrySize: 32,
    maxSlots: 120,
    minSlotCapacity: 4 * 1024,
    maxSlotCapacity: 1024 * 1024,
    maxTotalSize: 16 * 1024 * 1024,
    contentJpeg: 1,
    /** Header flag bit 0: the blob was copied from memory by the process that recorded it. */
    flagInProcess: 1,
} as const;

const MAGIC = 'BSREPLAY';
const FLAGS_OFFSET = 52;
const HEADER_CRC_OFFSET = 124;

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

/** CRC-32 (zlib's). Continues `crc`, a previous result (0 to start), over `data`. */
export function crc32(data: Uint8Array, crc = 0): number {
    let c = (crc ^ 0xffffffff) >>> 0;
    for (let i = 0; i < data.length; i++) {
        c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

export function dataOffset(slotCount: number): number {
    return Math.ceil((BSR1.headerSize + BSR1.entrySize * slotCount) / 4096) * 4096;
}

/** Bytes a ring of this geometry takes. */
export function ringSize(slotCount: number, slotCapacity: number): number {
    return dataOffset(slotCount) + slotCount * slotCapacity;
}

/** The most slots of `slotCapacity` bytes that fit in a ring, up to the BSR1 limits. */
export function maxSlotsFor(slotCapacity: number): number {
    let slots: number = BSR1.maxSlots;
    while (slots > 1 && ringSize(slots, slotCapacity) > BSR1.maxTotalSize) {
        slots -= 1;
    }
    return slots;
}

function isUuid(id: string | undefined): id is string {
    return typeof id === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

/** A UUID's 16 bytes in RFC 4122 order, or zeros when `id` isn't one. */
export function uuidBytes(id: string | undefined): Buffer {
    return isUuid(id) ? Buffer.from(id.replace(/-/g, ''), 'hex') : Buffer.alloc(16);
}

export interface RingConfig {
    slotCount: number;
    slotCapacity: number;
    intervalMs: number;
    /** The long edge frames are scaled to fit; written as both max width and max height. */
    maxSize: number;
    /** Unix milliseconds. */
    sessionStartMs: number;
    sdkVersion: string;
    /** The run that recorded it: a UUID, written as the session id. */
    runId: string;
}

function entryCrc(entry: Uint8Array, payload: Uint8Array): number {
    return crc32(payload, crc32(entry.subarray(12, BSR1.entrySize), crc32(entry.subarray(0, 8))));
}

function sealHeader(blob: Buffer): void {
    blob.writeUInt32LE(crc32(blob.subarray(0, HEADER_CRC_OFFSET)), HEADER_CRC_OFFSET);
}

function putText(blob: Buffer, offset: number, text: string): void {
    const bytes = Buffer.from(text, 'utf8').subarray(0, 15);
    bytes.copy(blob, offset);
}

/**
 * One recording in memory, and optionally in a file kept up to date frame by frame, so it is
 * on disk when the main process crashes. Single writer: frames are added one at a time.
 */
export class ReplayRing {
    readonly blob: Buffer;
    private frames = 0;
    private fd: number | null = null;
    private readonly offset: number;

    constructor(
        readonly config: RingConfig,
        private readonly logger?: Logger,
    ) {
        this.offset = dataOffset(config.slotCount);
        this.blob = Buffer.alloc(ringSize(config.slotCount, config.slotCapacity));
        const b = this.blob;
        b.write(MAGIC, 0, 'ascii');
        b.writeUInt16LE(1, 8);
        b.writeUInt16LE(0, 10);
        b.writeUInt32LE(BSR1.headerSize, 12);
        b.writeUInt32LE(config.slotCount, 16);
        b.writeUInt32LE(config.slotCapacity, 20);
        b.writeUInt32LE(BSR1.headerSize, 24);
        b.writeUInt32LE(BSR1.entrySize, 28);
        b.writeUInt32LE(this.offset, 32);
        b.writeUInt32LE(b.length, 36);
        b.writeUInt32LE(BSR1.contentJpeg, 40);
        b.writeUInt32LE(config.intervalMs, 44);
        b.writeUInt16LE(Math.min(config.maxSize, 0xffff), 48);
        b.writeUInt16LE(Math.min(config.maxSize, 0xffff), 50);
        b.writeBigInt64LE(BigInt(Math.round(config.sessionStartMs * 1000)), 56);
        putText(b, 64, 'electron');
        putText(b, 80, config.sdkVersion);
        uuidBytes(config.runId).copy(b, 96);
        sealHeader(b);
    }

    /** Frames committed so far that the ring still holds. */
    get frameCount(): number {
        return Math.min(this.frames, this.config.slotCount);
    }

    /**
     * Keep the ring in `path` too: written whole now, then each frame's slot and entry. Returns
     * whether the file was written.
     */
    openFile(path: string): boolean {
        try {
            // Owner-only: the screenshots show whatever was on screen.
            this.fd = openSync(path, 'w', 0o600);
            try {
                fchmodSync(this.fd, 0o600);
            } catch {
                // An existing file on a file system without POSIX modes.
            }
            writeSync(this.fd, this.blob, 0, this.blob.length, 0);
            return true;
        } catch (error) {
            this.logger?.warn(`replay: cannot write ${path}`, error);
            this.closeFile();
            return false;
        }
    }

    closeFile(): void {
        if (this.fd !== null) {
            try {
                closeSync(this.fd);
            } catch {
                // Already closed.
            }
            this.fd = null;
        }
    }

    /**
     * Store a JPEG in the oldest slot. Returns false, changing nothing, when it is larger than a
     * slot or the frame numbers ran out.
     */
    add(jpeg: Uint8Array, width: number, height: number, captureTimeMs: number): boolean {
        const { slotCount, slotCapacity } = this.config;
        if (!jpeg.length || jpeg.length > slotCapacity || this.frames >= 0x7fffffff) {
            return false;
        }
        const k = this.frames + 1;
        const slot = (k - 1) % slotCount;
        const at = BSR1.headerSize + BSR1.entrySize * slot;
        const payloadAt = this.offset + slot * slotCapacity;
        const b = this.blob;
        const oldLength = Math.min(b.readUInt32LE(at + 4), slotCapacity);

        const next = Buffer.alloc(BSR1.entrySize);
        next.writeUInt32LE(k * 2, 0);
        next.writeUInt32LE(jpeg.length, 4);
        next.writeUInt16LE(Math.min(width, 0xffff), 12);
        next.writeUInt16LE(Math.min(height, 0xffff), 14);
        next.writeBigInt64LE(BigInt(Math.round(captureTimeMs * 1000)), 16);
        next.writeUInt32LE(entryCrc(next, jpeg), 8);

        b.writeUInt32LE(k * 2 - 1, at);
        b.set(jpeg, payloadAt);
        if (oldLength > jpeg.length) {
            b.fill(0, payloadAt + jpeg.length, payloadAt + oldLength);
        }
        next.copy(b, at + 4, 4);
        b.writeUInt32LE(k * 2, at);
        this.frames = k;

        if (this.fd !== null) {
            // The payload, then its entry: a file cut off between the two keeps the old entry,
            // whose CRC no longer matches, so the reader drops the slot.
            try {
                const written = Math.max(jpeg.length, oldLength);
                writeSync(this.fd, b, payloadAt, written, payloadAt);
                writeSync(this.fd, b, at, BSR1.entrySize, at);
            } catch (error) {
                this.logger?.warn('replay: cannot update the recording on disk', error);
                this.closeFile();
            }
        }
        return true;
    }

    /** A copy of the blob, marked as written by this process. */
    snapshot(): Buffer {
        const copy = Buffer.from(this.blob);
        copy.writeUInt32LE(copy.readUInt32LE(FLAGS_OFFSET) | BSR1.flagInProcess, FLAGS_OFFSET);
        sealHeader(copy);
        return copy;
    }
}

export interface RingFrame {
    seq: number;
    slot: number;
    width: number;
    height: number;
    /** Unix milliseconds. */
    timeMs: number;
    offset: number;
    length: number;
}

export interface RingContents {
    slotCount: number;
    slotCapacity: number;
    intervalMs: number;
    maxWidth: number;
    maxHeight: number;
    sdk: string;
    sdkVersion: string;
    sessionStartMs: number;
    sessionId: Buffer;
    /** Valid frames, oldest first. */
    frames: RingFrame[];
}

function text(bytes: Buffer): string {
    const end = bytes.indexOf(0);
    return bytes.subarray(0, end < 0 ? bytes.length : end).toString('utf8');
}

/** The BSR1 reader rule: the blob's valid frames, or null when it is not a replay. */
export function readRing(blob: Uint8Array): RingContents | null {
    const b = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    if (b.length < BSR1.headerSize || b.toString('ascii', 0, 8) !== MAGIC) {
        return null;
    }
    if (
        b.readUInt16LE(8) !== 1 ||
        b.readUInt32LE(HEADER_CRC_OFFSET) !== crc32(b.subarray(0, HEADER_CRC_OFFSET))
    ) {
        return null;
    }
    const headerSize = b.readUInt32LE(12);
    const slotCount = b.readUInt32LE(16);
    const slotCapacity = b.readUInt32LE(20);
    const directory = b.readUInt32LE(24);
    const entrySize = b.readUInt32LE(28);
    const offset = b.readUInt32LE(32);
    if (
        headerSize < BSR1.headerSize ||
        slotCount < 1 ||
        slotCount > BSR1.maxSlots ||
        slotCapacity > BSR1.maxSlotCapacity ||
        entrySize < BSR1.entrySize ||
        offset < directory + slotCount * entrySize
    ) {
        return null;
    }
    const frames: RingFrame[] = [];
    for (let slot = 0; slot < slotCount; slot++) {
        const at = directory + slot * entrySize;
        if (at + BSR1.entrySize > b.length) {
            break;
        }
        const entry = b.subarray(at, at + BSR1.entrySize);
        const seq = entry.readUInt32LE(0);
        const length = entry.readUInt32LE(4);
        const payloadAt = offset + slot * slotCapacity;
        if (
            seq === 0 ||
            seq % 2 !== 0 ||
            length > slotCapacity ||
            payloadAt + length > b.length ||
            entryCrc(entry, b.subarray(payloadAt, payloadAt + length)) !== entry.readUInt32LE(8)
        ) {
            continue;
        }
        frames.push({
            seq,
            slot,
            width: entry.readUInt16LE(12),
            height: entry.readUInt16LE(14),
            timeMs: Number(entry.readBigInt64LE(16)) / 1000,
            offset: payloadAt,
            length,
        });
    }
    frames.sort((a, b) => a.seq - b.seq);
    return {
        slotCount,
        slotCapacity,
        intervalMs: b.readUInt32LE(44),
        maxWidth: b.readUInt16LE(48),
        maxHeight: b.readUInt16LE(50),
        sdk: text(b.subarray(64, 80)),
        sdkVersion: text(b.subarray(80, 96)),
        sessionStartMs: Number(b.readBigInt64LE(56)) / 1000,
        sessionId: Buffer.from(b.subarray(96, 112)),
        frames,
    };
}

export interface ReadReplayOptions {
    /** Attach nothing unless the recording was made by this run. */
    runId?: string;
    /** Attach nothing when the newest frame was captured after this time (Unix ms). */
    newestBefore?: number;
    /** Throw when the file is there but can't be read (too many open files, in use). */
    throwOnReadError?: boolean;
}

/**
 * The recording in a replay directory as an attachment; `[]` when there is none with a frame.
 * Never throws unless `throwOnReadError` is set.
 */
export async function readReplayDirectory(
    directory: string,
    options: ReadReplayOptions = {},
): Promise<BugSplatAttachment[]> {
    let data: Buffer;
    try {
        data = await fs.readFile(join(directory, REPLAY_FILE));
    } catch (error) {
        if (options.throwOnReadError && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw error;
        }
        return [];
    }
    const ring = readRing(data);
    const newest = ring?.frames.reduce((latest, frame) => Math.max(latest, frame.timeMs), 0);
    if (
        !ring?.frames.length ||
        (options.runId !== undefined &&
            (!isUuid(options.runId) || !ring.sessionId.equals(uuidBytes(options.runId)))) ||
        (options.newestBefore !== undefined && newest! > options.newestBefore)
    ) {
        return [];
    }
    return [{ filename: REPLAY_FILE, data: new Uint8Array(data) }];
}
