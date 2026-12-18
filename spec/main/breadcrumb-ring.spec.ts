import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    BREADCRUMBS_FILE,
    BSB1,
    BreadcrumbRing,
    DEFAULT_LANES,
    bsb1Size,
    type Bsb1Lane,
} from '../../src/main/breadcrumb-ring';
import { breadcrumbsAttachment, type BreadcrumbEntry } from '../../src/main/breadcrumb-journal';
import { readBsb } from '../helpers/bsb-read';

// The calls bugsplat-native's tests/tools/gen_ring_golden.c makes for each golden file.
const T0 = 1796650000000000;
const SESSION_ID = Uint8Array.from({ length: 16 }, (_, i) => i);
const B = BSB1.kindBreadcrumbs;
const small: Bsb1Lane[] = [{ kind: B, slotCount: 4, slotSize: 128 }];

const golden = (name: string) =>
    readFileSync(join(__dirname, '..', 'fixtures', 'bsb1', `${name}.bsb`));

function make(lanes: Bsb1Lane[], sdk: string, version: string) {
    const ring = new BreadcrumbRing(lanes, {
        sessionStartUs: T0,
        sdk,
        sdkVersion: version,
        sessionId: SESSION_ID,
    });
    const add = (
        lane: number,
        atMs: number,
        level: number,
        category: string,
        message: string,
        data = '',
        collapse = true,
    ) =>
        expect(ring.add(lane, T0 + atMs * 1000, level, category, message, data, collapse)).toBe(
            true,
        );
    return { ring, add };
}

const generators: Record<string, () => Buffer> = {
    empty: () => make(small, 'unity', '5.2.0').ring.blob,
    basic: () => {
        const { ring, add } = make([{ kind: B, slotCount: 16, slotSize: 256 }], 'unity', '5.2.0');
        add(0, 1000, 1, 'navigation', 'Scene loaded', '{"scene":"MainMenu"}');
        add(0, 4200, 1, '', 'Opened inventory');
        add(0, 5100, 2, 'log', 'Texture "sword_d" has no mipmaps');
        add(
            0,
            6300,
            2,
            'store',
            'Purchase failed ⚠ réseau',
            '{"sku":"gems_100","price":4.99,"retry":true}',
        );
        add(0, 7400, 3, 'log', 'NullReferenceException: Object reference not set');
        return ring.blob;
    },
    // Files written before the SDKs kept one lane: a second lane of kind 2.
    'two-lanes': () => {
        const { ring, add } = make(
            [
                { kind: B, slotCount: 8, slotSize: 256 },
                { kind: 2, slotCount: 8, slotSize: 256 },
            ],
            'unity',
            '5.2.0',
        );
        add(0, 1000, 1, 'navigation', 'Scene loaded', '{"scene":"MainMenu"}');
        add(0, 4200, 1, '', 'Opened inventory');
        add(1, 5100, 2, 'unity', 'Texture "sword_d" has no mipmaps');
        add(
            0,
            6300,
            2,
            'store',
            'Purchase failed ⚠ réseau',
            '{"sku":"gems_100","price":4.99,"retry":true}',
        );
        add(1, 7400, 3, 'unity', 'NullReferenceException: Object reference not set');
        return ring.blob;
    },
    wrapped: () => {
        const { ring, add } = make(small, 'unreal', '1.11.0');
        for (let i = 1; i <= 10; i++) add(0, i * 1000, 1, 'default', `Checkpoint ${i}`);
        return ring.blob;
    },
    repeat: () => {
        const { ring, add } = make([{ kind: B, slotCount: 8, slotSize: 128 }], 'unreal', '1.11.0');
        const shaders = '{"channel":"LogShaders"}';
        add(0, 500, 1, 'ui', 'Clicked Retry');
        add(0, 900, 1, 'ui', 'Clicked Retry');
        add(0, 1000, 2, 'log', 'Shader not found', shaders);
        for (let i = 1; i < 120; i++) add(0, 1000 + i * 16, 2, 'log', 'Shader not found', shaders);
        add(0, 3000, 3, 'log', 'Shader not found', shaders);
        add(0, 3100, 2, 'log', 'Shader not found', shaders, false);
        add(0, 3200, 2, 'log', 'Shader not found', shaders, false);
        return ring.blob;
    },
    long: () => {
        const { ring, add } = make(small, 'native', '10.0.0');
        add(0, 1000, 1, 'ab', 'é'.repeat(100), '{"dropped":true}');
        add(
            0,
            2000,
            1,
            'default',
            'Short message',
            '{"note":"this data object is far too long to fit in what is left of a 128 byte slot"}',
        );
        add(
            0,
            3000,
            1,
            'a-category-name-that-is-much-longer-than-the-sixty-four-bytes-the-format-allows',
            'm',
        );
        return ring.blob;
    },
    'unknown-lane': () => {
        const { ring, add } = make(
            [
                { kind: B, slotCount: 4, slotSize: 128 },
                { kind: 99, slotCount: 4, slotSize: 128 },
            ],
            'native',
            '10.0.0',
        );
        add(0, 1000, 1, 'default', 'Known lane');
        add(1, 1500, 1, 'default', 'Unknown lane kind');
        add(0, 2000, 4, 'main', 'Out of memory');
        return ring.blob;
    },
    'default-size': () => {
        const { ring, add } = make([{ kind: B, slotCount: 256, slotSize: 512 }], 'unity', '5.2.0');
        add(0, 250, 1, 'lifecycle', 'Focus gained');
        add(0, 1250, 1, 'navigation', 'Scene loaded', '{"scene":"Level1"}');
        add(0, 2250, 0, 'log', 'Debug line');
        add(0, 19000, 3, 'error', 'Exception reported: InvalidOperationException');
        return ring.blob;
    },
};

describe('BreadcrumbRing', () => {
    it.each(Object.keys(generators))('writes %s.bsb byte for byte', (name) => {
        expect(generators[name]().equals(golden(name))).toBe(true);
    });

    it('uses the default geometry: one lane of 256 breadcrumbs of 2,048 bytes', () => {
        expect(DEFAULT_LANES).toEqual([{ kind: B, slotCount: 256, slotSize: 2048 }]);
        expect(bsb1Size(DEFAULT_LANES)).toBe(524_480);
    });

    it.each(Object.keys(generators))('reads %s.bsb as its expected JSON', (name) => {
        const expected = JSON.parse(
            readFileSync(join(__dirname, '..', 'fixtures', 'bsb1', `${name}.json`), 'utf8'),
        ) as { entries: Array<{ message: string; category: string; repeat: number }> };
        const read = readBsb(golden(name))!;
        expect(
            read.entries.map(({ message, category, repeat }) => ({ message, category, repeat })),
        ).toEqual(
            expected.entries.map(({ message, category, repeat }) => ({
                message,
                category,
                repeat,
            })),
        );
    });

    it('rejects lanes outside the format limits', () => {
        expect(bsb1Size([{ kind: B, slotCount: 4, slotSize: 100 }])).toBe(0);
        expect(bsb1Size([{ kind: B, slotCount: 5000, slotSize: 128 }])).toBe(0);
        expect(
            () => new BreadcrumbRing([], { sessionStartUs: 0, sdk: '', sdkVersion: '' }),
        ).toThrow();
    });
});

describe('breadcrumbsAttachment', () => {
    const entry = (overrides: Partial<BreadcrumbEntry>): BreadcrumbEntry => ({
        seq: 1,
        timeMs: 1_796_650_001_000,
        lastTimeMs: 1_796_650_001_000,
        repeat: 1,
        level: 'info',
        category: 'ui',
        message: 'Clicked',
        ...overrides,
    });
    const runId = '00010203-0405-0607-0809-0a0b0c0d0e0f';

    it('writes breadcrumbs.bsb with the session and folded repeats, in one lane', () => {
        const [file] = breadcrumbsAttachment(
            { sdkVersion: '1.2.3', sessionStartMs: 1_796_650_000_000, runId },
            [
                entry({ data: { tab: 'privacy' } }),
                entry({
                    seq: 2,
                    timeMs: 1_796_650_002_000,
                    lastTimeMs: 1_796_650_004_500,
                    repeat: 3,
                    level: 'warning',
                    category: 'log',
                    message: 'Deprecated API',
                    data: { process: 'renderer' },
                }),
                entry({
                    seq: 3,
                    timeMs: 1_796_650_003_000,
                    lastTimeMs: 1_796_650_003_000,
                    truncated: true,
                }),
            ],
        );
        expect(file.filename).toBe(BREADCRUMBS_FILE);
        expect((file.data as Uint8Array).length).toBe(524_480);
        const read = readBsb(file.data as Uint8Array)!;
        expect(read.header).toEqual({
            sdk: 'electron',
            sdkVersion: '1.2.3',
            sessionStartMs: 1_796_650_000_000,
            sessionId: '000102030405060708090a0b0c0d0e0f',
        });
        expect(read.entries).toEqual([
            {
                timeMs: 1_796_650_001_000,
                lastTimeMs: 1_796_650_001_000,
                repeat: 1,
                level: 'info',
                category: 'ui',
                message: 'Clicked',
                data: { tab: 'privacy' },
            },
            {
                timeMs: 1_796_650_002_000,
                lastTimeMs: 1_796_650_004_500,
                repeat: 3,
                level: 'warning',
                category: 'log',
                message: 'Deprecated API',
                data: { process: 'renderer' },
            },
            expect.objectContaining({ message: 'Clicked', truncated: true }),
        ]);
    });

    it('keeps the newest entries when there are more than the file holds', () => {
        const entries = Array.from({ length: 300 }, (_, i) =>
            entry({
                seq: i + 1,
                timeMs: 1_796_650_000_000 + i,
                message: `line ${i + 1}`,
            }),
        );
        const [file] = breadcrumbsAttachment(
            { sdkVersion: '1.2.3', sessionStartMs: 1_796_650_000_000 },
            entries,
        );
        const messages = readBsb(file.data as Uint8Array)!.entries.map((e) => e.message);
        expect(messages).toHaveLength(256);
        expect(messages[0]).toBe('line 45');
        expect(messages.at(-1)).toBe('line 300');
    });

    it('cuts a message that does not fit a slot at a character boundary and marks it truncated', () => {
        const [file] = breadcrumbsAttachment(
            { sdkVersion: '1.2.3', sessionStartMs: 1_796_650_000_000 },
            [entry({ category: 'ui', message: 'é'.repeat(2000), data: { a: 1 } })],
        );
        const [read] = readBsb(file.data as Uint8Array)!.entries;
        expect(Buffer.byteLength(read.message)).toBe(2008 - 2);
        expect(read.message).toBe('é'.repeat(1003));
        expect(read.data).toBeUndefined();
        expect(read.truncated).toBe(true);
    });

    it('sends nothing when there are no entries', () => {
        expect(breadcrumbsAttachment({ sdkVersion: '1', sessionStartMs: 0 }, [])).toEqual([]);
    });
});
