import { crc32 } from '../../src/main/replay-ring';

const LEVELS = ['debug', 'info', 'warning', 'error', 'fatal'] as const;
const KINDS: Record<number, 'breadcrumb' | 'log'> = { 1: 'breadcrumb', 2: 'log' };

export interface ReadEntry {
    kind: 'breadcrumb' | 'log';
    timeMs: number;
    lastTimeMs: number;
    repeat: number;
    level: (typeof LEVELS)[number];
    category: string;
    message: string;
    data?: Record<string, unknown>;
    truncated?: true;
}

export interface ReadBreadcrumbs {
    header: {
        sdk: string;
        sdkVersion: string;
        sessionStartMs: number;
        sessionId: string;
    };
    entries: ReadEntry[];
    invalidSlots: number;
}

const cString = (bytes: Uint8Array) => {
    const end = bytes.indexOf(0);
    return Buffer.from(end < 0 ? bytes : bytes.subarray(0, end)).toString('utf8');
};

/** The reader rule of the BSB1 contract, written apart from the SDK's writer; null when not a BSB1 file. */
export function readBsb(data: Uint8Array): ReadBreadcrumbs | null {
    const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (
        b.length < 128 ||
        b.toString('ascii', 0, 8) !== 'BSCRUMBS' ||
        b.readUInt16LE(8) !== 1 ||
        b.readUInt32LE(124) !== crc32(b.subarray(0, 124))
    ) {
        return null;
    }
    const headerSize = b.readUInt32LE(12);
    const laneCount = b.readUInt32LE(16);
    const tableAt = b.readUInt32LE(20);
    const laneEntrySize = b.readUInt32LE(24);
    if (
        headerSize < 128 ||
        laneCount < 1 ||
        laneCount > 4 ||
        laneEntrySize < 32 ||
        tableAt + laneEntrySize * laneCount > b.length
    ) {
        return null;
    }
    const entries: Array<ReadEntry & { seq: number }> = [];
    let invalidSlots = 0;
    for (let i = 0; i < laneCount; i++) {
        const at = tableAt + laneEntrySize * i;
        const kind = KINDS[b.readUInt32LE(at)];
        const count = b.readUInt32LE(at + 4);
        const size = b.readUInt32LE(at + 8);
        const offset = b.readUInt32LE(at + 12);
        if (
            b.readUInt32LE(at + 16) !== crc32(b.subarray(at, at + 16)) ||
            !kind ||
            count < 1 ||
            count > 4096 ||
            size < 128 ||
            size > 4096
        ) {
            continue;
        }
        const lane: Array<ReadEntry & { seq: number }> = [];
        for (let j = 0; j < count; j++) {
            const slotAt = offset + j * size;
            if (slotAt + size > b.length) {
                break;
            }
            const slot = b.subarray(slotAt, slotAt + size);
            const seq = slot.readUInt32LE(0);
            if (seq === 0) {
                continue;
            }
            const categoryLength = slot.readUInt16LE(30);
            const messageLength = slot.readUInt16LE(32);
            const dataLength = slot.readUInt16LE(34);
            const used = 40 + categoryLength + messageLength + dataLength;
            const seqBytes = Buffer.alloc(4);
            seqBytes.writeUInt32LE(seq);
            if (
                seq % 2 !== 0 ||
                slot[28] > 4 ||
                slot.readUInt32LE(24) < 1 ||
                categoryLength > 64 ||
                used > size ||
                slot.readUInt32LE(4) !== crc32(slot.subarray(8, used), crc32(seqBytes))
            ) {
                invalidSlots += 1;
                continue;
            }
            const text = (from: number, length: number) =>
                slot.toString('utf8', 40 + from, 40 + from + length);
            let parsed: Record<string, unknown> | undefined;
            if (dataLength) {
                try {
                    const value = JSON.parse(text(categoryLength + messageLength, dataLength));
                    parsed = value && typeof value === 'object' ? value : undefined;
                } catch {
                    parsed = undefined;
                }
            }
            lane.push({
                kind,
                seq: seq / 2,
                timeMs: Number(slot.readBigInt64LE(8)) / 1000,
                lastTimeMs: Number(slot.readBigInt64LE(16)) / 1000,
                repeat: slot.readUInt32LE(24),
                level: LEVELS[slot[28]],
                category: text(0, categoryLength) || 'default',
                message: text(categoryLength, messageLength),
                ...(parsed ? { data: parsed } : {}),
                ...(slot[29] & 3 ? { truncated: true as const } : {}),
            });
        }
        entries.push(...lane.sort((x, y) => x.seq - y.seq));
    }
    entries.sort(
        (x, y) =>
            x.timeMs - y.timeMs ||
            (x.kind === y.kind ? 0 : x.kind === 'breadcrumb' ? -1 : 1) ||
            x.seq - y.seq,
    );
    return {
        header: {
            sdk: cString(b.subarray(40, 56)),
            sdkVersion: cString(b.subarray(56, 72)),
            sessionStartMs: Number(b.readBigInt64LE(32)) / 1000,
            sessionId: b.toString('hex', 72, 88),
        },
        entries: entries.map(({ seq: _seq, ...entry }) => entry),
        invalidSlots,
    };
}
