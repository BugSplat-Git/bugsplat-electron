import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
    BREADCRUMBS_FILE,
    JOURNAL_FILES,
    readBreadcrumbDirectory,
} from '../../src/main/breadcrumb-journal';
import { BreadcrumbRecorder } from '../../src/main/breadcrumbs';
import { sessionNowMs, sessionStartMs } from '../../src/main/clock';
import { resolveBreadcrumbs, type ResolvedBreadcrumbOptions } from '../../src/main/options';
import type { BugSplatAttachment } from 'bugsplat';

const logger = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** Reads the file a report carries the way the contract's reader does. */
function read(attachments: BugSplatAttachment[]) {
    expect(attachments.map((a) => a.filename)).toEqual([BREADCRUMBS_FILE]);
    const lines = new TextDecoder()
        .decode(attachments[0].data as Uint8Array)
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({
        kind: 'header',
        format: 'bugsplat-breadcrumbs',
        version: 1,
        sdk: 'electron',
    });
    return { header: lines[0], entries: lines.slice(1) };
}

function recorder(
    options: Partial<ResolvedBreadcrumbOptions> = {},
    directory?: string,
    wallOffsetMs = () => 0,
) {
    const base = sessionStartMs() + 1000;
    let now = base;
    const crumbs = new BreadcrumbRecorder(
        () => now,
        () => now + wallOffsetMs(),
    );
    const configure = () =>
        crumbs.configure(
            { ...(resolveBreadcrumbs(true) as ResolvedBreadcrumbOptions), ...options },
            {
                sdkVersion: '1.2.3',
                logger: logger(),
                directory,
            },
        );
    return { crumbs, configure, base, tick: (ms: number) => (now += ms) };
}

describe('BreadcrumbRecorder', () => {
    it('keeps entries added before it is configured', () => {
        const { crumbs, configure } = recorder();
        crumbs.add('breadcrumb', 'early', { category: 'ui' });
        configure();
        crumbs.add('breadcrumb', 'late');
        expect(read(crumbs.attachments()).entries.map((e) => e.message)).toEqual(['early', 'late']);
    });

    it('caps breadcrumbs and log lines separately, so log lines never push breadcrumbs out', () => {
        const { crumbs, configure, tick } = recorder();
        configure();
        for (let i = 0; i < 200; i++) {
            crumbs.add('breadcrumb', `step ${i}`);
            tick(1);
        }
        for (let i = 0; i < 1000; i++) {
            crumbs.add('log', `line ${i}`, { level: 'warning' });
            tick(1);
        }
        const { entries } = read(crumbs.attachments());
        const breadcrumbs = entries.filter((e) => e.kind === 'breadcrumb');
        const logs = entries.filter((e) => e.kind === 'log');
        expect(breadcrumbs).toHaveLength(128);
        expect(breadcrumbs[0].message).toBe('step 72');
        expect(logs).toHaveLength(256);
        expect(logs.at(-1).message).toBe('line 999');
    });

    it('folds repeats of the latest entry into one with a count and the last time', () => {
        const { crumbs, configure, tick, base } = recorder();
        configure();
        for (let i = 0; i < 3; i++) {
            crumbs.add('log', 'Deprecated API', { level: 'warning', category: 'console' });
            tick(1000);
        }
        crumbs.add('log', 'Deprecated API', { level: 'error', category: 'console' });
        expect(read(crumbs.attachments()).entries).toEqual([
            {
                kind: 'log',
                timeMs: base,
                lastTimeMs: base + 2000,
                repeat: 3,
                level: 'warning',
                category: 'console',
                message: 'Deprecated API',
            },
            expect.objectContaining({ level: 'error', repeat: 1 }),
        ]);
    });

    it('runs beforeAdd on every entry, including the early ones, to change or drop them', () => {
        const beforeAdd = vi.fn((b) =>
            b.message.includes('secret') ? null : { ...b, message: b.message.toUpperCase() },
        );
        const { crumbs, configure } = recorder({ beforeAdd });
        crumbs.add('breadcrumb', 'early');
        crumbs.add('breadcrumb', 'early secret');
        configure();
        crumbs.add('log', 'late', { level: 'error' });
        crumbs.add('breadcrumb', 'late secret');
        expect(read(crumbs.attachments()).entries.map((e) => e.message)).toEqual(['EARLY', 'LATE']);
        expect(beforeAdd).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'log', level: 'error', category: 'default' }),
        );
    });

    it('keeps an entry marked truncated through a beforeAdd that passes it on', () => {
        const { crumbs, configure } = recorder({ beforeAdd: (b) => b });
        configure();
        crumbs.add('breadcrumb', 'x'.repeat(10_000));
        crumbs.add('breadcrumb', 'short', { data: { big: 'y'.repeat(10_000) } });
        crumbs.add('breadcrumb', 'whole');
        expect(read(crumbs.attachments()).entries.map((e) => e.truncated ?? false)).toEqual([
            true,
            true,
            false,
        ]);
    });

    it('marks a folded repeat truncated when a later occurrence lost content', () => {
        const { crumbs, configure } = recorder();
        configure();
        crumbs.add('breadcrumb', 'same');
        crumbs.add('breadcrumb', 'same', { data: { big: 'y'.repeat(10_000) } });
        const [entry] = read(crumbs.attachments()).entries;
        expect(entry).toEqual(expect.objectContaining({ repeat: 2, truncated: true }));
    });

    it('does not recurse when beforeAdd adds while filtering the early entries', () => {
        const { crumbs, configure } = recorder({
            beforeAdd: (b) => {
                crumbs.add('breadcrumb', b.message);
                return b;
            },
        });
        crumbs.add('breadcrumb', 'early');
        configure();
        const entries = read(crumbs.attachments()).entries;
        expect(entries.map((e) => [e.message, e.repeat])).toEqual([['early', 1]]);
    });

    it('keeps the changes beforeAdd makes in place when it returns nothing', () => {
        const { crumbs, configure } = recorder({
            beforeAdd: (b) => {
                b.message = 'redacted';
                delete b.data?.email;
            },
        });
        configure();
        crumbs.add('breadcrumb', 'signed in as fred@example.com', {
            data: { email: 'fred@example.com', plan: 'pro' },
        });
        const [entry] = read(crumbs.attachments()).entries;
        expect(entry.message).toBe('redacted');
        expect(entry.data).toEqual({ plan: 'pro' });
    });

    it('does not recurse when beforeAdd adds or logs, and drops what a throwing filter saw', () => {
        const { crumbs, configure } = recorder({
            beforeAdd: (b) => {
                crumbs.add('log', 'from beforeAdd');
                if (b.message === 'private') {
                    throw new Error('oops');
                }
                return b;
            },
        });
        configure();
        crumbs.add('breadcrumb', 'kept');
        crumbs.add('log', 'private', { level: 'error' });
        expect(read(crumbs.attachments()).entries.map((e) => e.message)).toEqual(['kept']);
    });

    it('turned off, it drops what it had and ignores new entries', () => {
        const crumbs = new BreadcrumbRecorder();
        crumbs.add('breadcrumb', 'early');
        crumbs.configure(false, { sdkVersion: '1', logger: logger() });
        crumbs.add('breadcrumb', 'late');
        expect(crumbs.attachments()).toEqual([]);
    });

    it('writes a journal a later run reads back, with repeats and wrapped lists', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        crumbs.add('breadcrumb', 'before init');
        configure();
        for (let i = 0; i < 300; i++) {
            crumbs.add('breadcrumb', `step ${i}`, { data: { i } });
            crumbs.add('log', 'same line', { level: 'warning' });
            tick(10);
        }
        await crumbs.flush();
        const fromDisk = read(await readBreadcrumbDirectory(directory));
        const inMemory = read(crumbs.attachments());
        expect(fromDisk).toEqual(inMemory);
        expect(inMemory.entries.filter((e) => e.kind === 'log')).toEqual([
            expect.objectContaining({ repeat: 300 }),
        ]);
    });

    it('gives a dump only the entries up to its time, a later repeat counted once', () => {
        const { crumbs, configure, tick, base } = recorder({}, undefined, () => 5_000);
        configure();
        crumbs.add('breadcrumb', 'before');
        crumbs.add('breadcrumb', 'repeated');
        const crashedAt = base + 500 + 5_000; // on the wall clock
        tick(1000);
        crumbs.add('breadcrumb', 'repeated');
        tick(1000);
        crumbs.add('breadcrumb', 'after');
        const { entries } = read(crumbs.attachments(crashedAt));
        expect(entries.map((e) => [e.message, e.repeat])).toEqual([
            ['before', 1],
            ['repeated', 1],
        ]);
        expect(read(crumbs.attachments()).entries).toHaveLength(3);
    });

    it('catches up with a snapshot instead of queueing a burst the disk cannot keep up with', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        configure();
        // All in one turn: nothing drains in between.
        for (let i = 0; i < 5000; i++) {
            crumbs.add('breadcrumb', `burst ${i}`);
            tick(1);
        }
        await crumbs.flush();
        const lines = JOURNAL_FILES.map(
            (file) =>
                readFileSync(join(directory, file), 'utf8').split('\n').filter(Boolean).length,
        );
        expect(Math.max(...lines)).toBeLessThan(1600);
        const { entries } = read(await readBreadcrumbDirectory(directory));
        expect(entries).toHaveLength(128);
        expect(entries.at(-1).message).toBe('burst 4999');
    });

    it('keeps the earliest and latest time of a repeat that arrives out of order', () => {
        const { crumbs, configure, base } = recorder();
        configure();
        crumbs.add('breadcrumb', 'same', {}, base + 3000);
        crumbs.add('breadcrumb', 'same', {}, base + 1000);
        const [entry] = read(crumbs.attachments()).entries;
        expect([entry.timeMs, entry.lastTimeMs, entry.repeat]).toEqual([
            base + 1000,
            base + 3000,
            2,
        ]);
        expect(read(crumbs.attachments(base + 2000)).entries).toHaveLength(1);
    });

    it('keeps the journals of two concurrent instances apart', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const first = recorder({}, join(root, 'runs', 'a', 'breadcrumbs'));
        const second = recorder({}, join(root, 'runs', 'b', 'breadcrumbs'));
        first.configure();
        second.configure();
        first.crumbs.add('breadcrumb', 'first instance');
        second.crumbs.add('breadcrumb', 'second instance');
        await Promise.all([first.crumbs.flush(), second.crumbs.flush()]);
        const messages = async (directory: string) =>
            read(await readBreadcrumbDirectory(directory)).entries.map((e) => e.message);
        expect(await messages(first.crumbs.directory!)).toEqual(['first instance']);
        expect(await messages(second.crumbs.directory!)).toEqual(['second instance']);
    });

    it('starts the other journal file with a snapshot when the current one is full', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        configure();
        for (let i = 0; i < 2000; i++) {
            crumbs.add('breadcrumb', `step ${i}`);
            tick(1);
            if (i % 100 === 0) {
                await crumbs.flush();
            }
        }
        await crumbs.flush();
        expect(readdirSync(directory).sort()).toEqual([...JOURNAL_FILES]);
        const lines = (file: string) =>
            readFileSync(join(directory, file), 'utf8').split('\n').filter(Boolean).length;
        expect(lines(JOURNAL_FILES[0]) + lines(JOURNAL_FILES[1])).toBeLessThan(2 * 1600);
        const { entries } = read(await readBreadcrumbDirectory(directory));
        expect(entries).toHaveLength(128);
        expect(entries.at(-1).message).toBe('step 1999');

        // A torn last line, as after a crash mid-write, is skipped.
        writeFileSync(join(directory, JOURNAL_FILES[1]), '{"kind":"brea', { flag: 'a' });
        writeFileSync(join(directory, JOURNAL_FILES[0]), '{"kind":"brea', { flag: 'a' });
        expect(read(await readBreadcrumbDirectory(directory)).entries).toEqual(entries);
    });

    it('reads only what a session wrote up to a time, and nothing from a later session', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        configure();
        crumbs.add('breadcrumb', 'one');
        tick(5000);
        crumbs.add('breadcrumb', 'two');
        await crumbs.flush();
        const start = sessionStartMs();
        const firstTime = read(crumbs.attachments()).entries[0].timeMs;
        expect(
            read(await readBreadcrumbDirectory(directory, { until: firstTime })).entries.map(
                (e) => e.message,
            ),
        ).toEqual(['one']);
        expect(await readBreadcrumbDirectory(directory, { until: start - 1 })).toEqual([]);
    });

    it('compares the cutoff through the wall clock the session saw last', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        let wallOffset = 0;
        const { crumbs, configure, tick } = recorder({}, directory, () => wallOffset);
        configure();
        crumbs.add('breadcrumb', 'before the clock change');
        tick(5000);
        // The wall clock is set back an hour; a dump written now has an mtime an hour earlier.
        wallOffset = -3_600_000;
        crumbs.add('breadcrumb', 'after the clock change');
        await crumbs.flush();
        const lastTime = read(crumbs.attachments()).entries[1].timeMs;
        const dumpWrittenAt = lastTime + wallOffset + 1000;
        expect(
            read(await readBreadcrumbDirectory(directory, { until: dumpWrittenAt })).entries.map(
                (e) => e.message,
            ),
        ).toEqual(['before the clock change', 'after the clock change']);
        expect(
            await readBreadcrumbDirectory(directory, { until: sessionStartMs() + wallOffset - 1 }),
        ).toEqual([]);
    });

    it('keeps what followed a dump out after a later clock change', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        let wallOffset = 0;
        const { crumbs, configure, tick } = recorder({}, directory, () => wallOffset);
        configure();
        crumbs.add('breadcrumb', 'before the crash');
        await crumbs.flush();
        const crashedAt = read(crumbs.attachments()).entries[0].timeMs + 500;
        tick(5000);
        // The run went on, then the wall clock was set back an hour.
        wallOffset = -3_600_000;
        crumbs.add('breadcrumb', 'after the crash');
        await crumbs.flush();
        expect(
            read(await readBreadcrumbDirectory(directory, { until: crashedAt })).entries.map(
                (e) => e.message,
            ),
        ).toEqual(['before the crash']);
    });

    it('keeps a repeated entry as it was at the cutoff', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        configure();
        crumbs.add('log', 'same', { level: 'warning' });
        await crumbs.flush();
        const firstTime = read(crumbs.attachments()).entries[0].timeMs;
        tick(5000);
        crumbs.add('log', 'same', { level: 'warning' });
        await crumbs.flush();
        const [entry] = read(
            await readBreadcrumbDirectory(directory, { until: firstTime + 1 }),
        ).entries;
        expect(entry).toEqual(expect.objectContaining({ repeat: 1, lastTimeMs: firstTime }));
        tick(5000);
        crumbs.add('log', 'same', { level: 'warning' });
        await crumbs.flush();
        const only = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        for (const name of readdirSync(directory)) {
            const lines = readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean);
            writeFileSync(join(only, name), [lines[0], lines.at(-1)].join('\n') + '\n');
        }
        const [spanning] = read(
            await readBreadcrumbDirectory(only, { until: firstTime + 6000 }),
        ).entries;
        expect(spanning).toEqual(expect.objectContaining({ repeat: 1, lastTimeMs: firstTime }));
    });
});

describe('session clock', () => {
    it('reads the wall clock once and then only moves forward', () => {
        const start = sessionStartMs();
        const wall = vi.spyOn(Date, 'now').mockReturnValue(0);
        const a = sessionNowMs();
        const b = sessionNowMs();
        expect(sessionStartMs()).toBe(start);
        expect(a).toBeGreaterThanOrEqual(start);
        expect(b).toBeGreaterThanOrEqual(a);
        expect(wall).not.toHaveBeenCalled();
    });
});
