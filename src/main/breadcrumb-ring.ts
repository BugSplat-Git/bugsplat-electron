/**
 * The breadcrumbs file a report carries: a BSB1 ring, `breadcrumbs.bsb`, the format the Unity,
 * Unreal and native SDKs attach. No Electron imports: the main-process hang watchdog worker
 * bundles this file.
 *
 * Layout (little-endian): a 128-byte header, a table of 32-byte lane entries, then each lane's
 * slots. A lane is one ring (1 = breadcrumbs, 2 = log lines); entry k of a lane lives in slot
 * `(k - 1) % slotCount`. A slot holds its committed sequence number `2k`, a CRC-32 over that
 * number and the rest of the entry, the first and latest times in Unix microseconds, the repeat
 * count, the level, flags, then the category, message and data JSON as UTF-8.
 */
import { crc32 } from './replay-ring';

export const BREADCRUMBS_FILE = 'breadcrumbs.bsb';

export const BSB1 = {
    headerSize: 128,
    laneEntrySize: 32,
    slotHeaderSize: 40,
    maxLanes: 4,
    maxSlots: 4096,
    minSlotSize: 128,
    maxSlotSize: 4096,
    maxCategory: 64,
    maxTotalSize: 4 * 1024 * 1024,
    kindBreadcrumbs: 1,
    kindLogs: 2,
    flagMessageTruncated: 0x01,
    flagDataDropped: 0x02,
    maxEntries: 0x7fffffff,
} as const;

export interface Bsb1Lane {
    kind: number;
    slotCount: number;
    slotSize: number;
}

export const DEFAULT_LANES: readonly Bsb1Lane[] = [
    { kind: BSB1.kindBreadcrumbs, slotCount: 128, slotSize: 2048 },
    { kind: BSB1.kindLogs, slotCount: 256, slotSize: 2048 },
];

export interface Bsb1Header {
    /** Unix microseconds. */
    sessionStartUs: number;
    sdk: string;
    sdkVersion: string;
    /** 16 bytes, or zeros when absent. */
    sessionId?: Uint8Array;
}

export interface Bsb1Entry {
    /** Unix microseconds. */
    timeUs: number;
    lastTimeUs: number;
    repeat: number;
    /** 0 debug, 1 info, 2 warning, 3 error, 4 fatal. */
    level: number;
    flags: number;
    category: string;
    message: string;
    /** Compact JSON object, or empty. */
    data: string;
}

const alignUp = (value: number, alignment: number) => Math.ceil(value / alignment) * alignment;

const firstSlotsOffset = (laneCount: number) =>
    alignUp(BSB1.headerSize + BSB1.laneEntrySize * laneCount, 64);

/** Bytes a ring of these lanes takes, or 0 when they are outside the format's limits. */
export function bsb1Size(lanes: readonly Bsb1Lane[]): number {
    if (lanes.length < 1 || lanes.length > BSB1.maxLanes) {
        return 0;
    }
    let total = firstSlotsOffset(lanes.length);
    for (const lane of lanes) {
        if (
            !Number.isInteger(lane.slotCount) ||
            lane.slotCount < 1 ||
            lane.slotCount > BSB1.maxSlots ||
            lane.slotSize < BSB1.minSlotSize ||
            lane.slotSize > BSB1.maxSlotSize ||
            lane.slotSize % 64 !== 0
        ) {
            return 0;
        }
        total += lane.slotCount * lane.slotSize;
    }
    return total <= BSB1.maxTotalSize ? total : 0;
}

/** The length of `bytes` cut to at most `max`, backed up to a UTF-8 character boundary. */
function utf8Cut(bytes: Uint8Array, max: number): number {
    if (bytes.length <= max) {
        return bytes.length;
    }
    let cut = max;
    while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) {
        cut -= 1;
    }
    return cut;
}

function slotCrc(seq: number, slot: Buffer, used: number): number {
    const s = Buffer.alloc(4);
    s.writeUInt32LE(seq >>> 0);
    return crc32(slot.subarray(8, used), crc32(s));
}

const toUs = (value: number) => BigInt(Math.round(value));

export class BreadcrumbRing {
    readonly blob: Buffer;

    constructor(lanes: readonly Bsb1Lane[], header: Bsb1Header) {
        const total = bsb1Size(lanes);
        if (!total) {
            throw new RangeError('breadcrumbs: the lanes are outside the format limits');
        }
        const b = (this.blob = Buffer.alloc(total));
        b.write('BSCRUMBS', 0, 'ascii');
        b.writeUInt16LE(1, 8);
        b.writeUInt16LE(0, 10);
        b.writeUInt32LE(BSB1.headerSize, 12);
        b.writeUInt32LE(lanes.length, 16);
        b.writeUInt32LE(BSB1.headerSize, 20);
        b.writeUInt32LE(BSB1.laneEntrySize, 24);
        b.writeUInt32LE(total, 28);
        b.writeBigInt64LE(toUs(header.sessionStartUs), 32);
        Buffer.from(header.sdk, 'utf8').subarray(0, 16).copy(b, 40);
        Buffer.from(header.sdkVersion, 'utf8').subarray(0, 16).copy(b, 56);
        if (header.sessionId?.length === 16) {
            b.set(header.sessionId, 72);
        }
        b.writeUInt32LE(crc32(b.subarray(0, 124)), 124);
        let offset = firstSlotsOffset(lanes.length);
        lanes.forEach((lane, i) => {
            const at = BSB1.headerSize + BSB1.laneEntrySize * i;
            b.writeUInt32LE(lane.kind, at);
            b.writeUInt32LE(lane.slotCount, at + 4);
            b.writeUInt32LE(lane.slotSize, at + 8);
            b.writeUInt32LE(offset, at + 12);
            b.writeUInt32LE(crc32(b.subarray(at, at + 16)), at + 16);
            offset += lane.slotCount * lane.slotSize;
        });
    }

    get laneCount(): number {
        return this.blob.readUInt32LE(16);
    }

    /**
     * A new entry at `timeUs`. With `collapse`, an entry equal to the lane's latest one only
     * bumps its repeat count and latest time. Returns false when the lane is full.
     */
    add(
        lane: number,
        timeUs: number,
        level: number,
        category: string,
        message: string,
        data = '',
        collapse = true,
    ): boolean {
        return this.write(
            lane,
            { timeUs, lastTimeUs: timeUs, repeat: 1, level, flags: 0, category, message, data },
            collapse,
        );
    }

    /** An entry as it is, with its own times, repeat count and flags. */
    write(lane: number, entry: Bsb1Entry, collapse = false): boolean {
        const b = this.blob;
        if (lane < 0 || lane >= this.laneCount || entry.level < 0 || entry.level > 4) {
            return false;
        }
        const at = BSB1.headerSize + BSB1.laneEntrySize * lane;
        const slotCount = b.readUInt32LE(at + 4);
        const slotSize = b.readUInt32LE(at + 8);
        const slots = b.readUInt32LE(at + 12);
        const written = b.readUInt32LE(at + 20);
        const category = Buffer.from(entry.category, 'utf8');
        const message = Buffer.from(entry.message, 'utf8');
        let data = Buffer.from(entry.data, 'utf8');
        let flags = entry.flags;

        const categoryCut = category.length > BSB1.maxCategory;
        const categoryLength = utf8Cut(category, BSB1.maxCategory);
        let room = slotSize - BSB1.slotHeaderSize - categoryLength;
        const messageLength = utf8Cut(message, room);
        if (messageLength < message.length) {
            flags |= BSB1.flagMessageTruncated;
        }
        room -= messageLength;
        if (data.length && (flags & BSB1.flagMessageTruncated || data.length > room)) {
            data = Buffer.alloc(0);
            flags |= BSB1.flagDataDropped;
        }
        const used = BSB1.slotHeaderSize + categoryLength + messageLength + data.length;
        const text = Buffer.concat([
            category.subarray(0, categoryLength),
            message.subarray(0, messageLength),
            data,
        ]);

        // Only whole entries fold, as in the native writer: one that lost text equals others
        // that differ only in what was lost.
        if (collapse && written > 0 && !categoryCut && flags === 0) {
            const lastAt = slots + ((written - 1) % slotCount) * slotSize;
            const last = b.subarray(lastAt, lastAt + slotSize);
            if (
                last.readUInt32LE(0) === written * 2 &&
                last.readUInt16LE(30) + 3 < BSB1.maxCategory &&
                last[28] === entry.level &&
                last[29] === flags &&
                last.readUInt16LE(30) === categoryLength &&
                last.readUInt16LE(32) === messageLength &&
                last.readUInt16LE(34) === data.length &&
                last.subarray(BSB1.slotHeaderSize, used).equals(text)
            ) {
                last.writeBigInt64LE(toUs(entry.lastTimeUs), 16);
                const repeat = last.readUInt32LE(24);
                if (repeat !== 0xffffffff) {
                    last.writeUInt32LE(repeat + 1, 24);
                }
                last.writeUInt32LE(slotCrc(written * 2, last, used), 4);
                return true;
            }
        }

        if (written >= BSB1.maxEntries) {
            return false;
        }
        const k = written + 1;
        const slotAt = slots + ((k - 1) % slotCount) * slotSize;
        const slot = b.subarray(slotAt, slotAt + slotSize);
        slot.fill(0);
        slot.writeBigInt64LE(toUs(entry.timeUs), 8);
        slot.writeBigInt64LE(toUs(entry.lastTimeUs), 16);
        slot.writeUInt32LE(entry.repeat >>> 0, 24);
        slot[28] = entry.level;
        slot[29] = flags;
        slot.writeUInt16LE(categoryLength, 30);
        slot.writeUInt16LE(messageLength, 32);
        slot.writeUInt16LE(data.length, 34);
        text.copy(slot, BSB1.slotHeaderSize);
        slot.writeUInt32LE(slotCrc(k * 2, slot, used), 4);
        slot.writeUInt32LE(k * 2, 0);
        b.writeUInt32LE(k, at + 20);
        return true;
    }
}
