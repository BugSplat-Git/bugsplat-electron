import {
    existsSync,
    mkdtempSync,
    promises as fsPromises,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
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
import { readBsb } from '../helpers/bsb-read';

const logger = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });

function read(attachments: BugSplatAttachment[]) {
    expect(attachments.map((a) => a.filename)).toEqual([BREADCRUMBS_FILE]);
    const file = readBsb(attachments[0].data as Uint8Array);
    expect(file?.header.sdk).toBe('electron');
    expect(file?.invalidSlots).toBe(0);
    return file!;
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
        crumbs.add('early', { category: 'ui' });
        configure();
        crumbs.add('late');
        expect(read(crumbs.attachments()).entries.map((e) => e.message)).toEqual(['early', 'late']);
    });

    it('keeps the newest 256 breadcrumbs, console messages among them', () => {
        const { crumbs, configure, tick } = recorder();
        configure();
        for (let i = 0; i < 200; i++) {
            crumbs.add(`step ${i}`);
            tick(1);
        }
        for (let i = 0; i < 100; i++) {
            crumbs.add(`line ${i}`, { category: 'log', level: 'warning' });
            tick(1);
        }
        const { entries } = read(crumbs.attachments());
        expect(entries).toHaveLength(256);
        expect(entries[0].message).toBe('step 44');
        expect(entries.at(-1)?.message).toBe('line 99');
    });

    it('folds repeats of the latest entry into one with a count and the last time', () => {
        const { crumbs, configure, tick, base } = recorder();
        configure();
        for (let i = 0; i < 3; i++) {
            crumbs.add('Deprecated API', { level: 'warning', category: 'log' });
            tick(1000);
        }
        crumbs.add('Deprecated API', { level: 'error', category: 'log' });
        expect(read(crumbs.attachments()).entries).toEqual([
            {
                timeMs: base,
                lastTimeMs: base + 2000,
                repeat: 3,
                level: 'warning',
                category: 'log',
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
        crumbs.add('early');
        crumbs.add('early secret');
        configure();
        crumbs.add('late', { category: 'log', level: 'error' });
        crumbs.add('late secret');
        expect(read(crumbs.attachments()).entries.map((e) => e.message)).toEqual(['EARLY', 'LATE']);
        expect(beforeAdd).toHaveBeenCalledWith(
            expect.objectContaining({ level: 'error', category: 'log' }),
        );
    });

    it('keeps an entry marked truncated through a beforeAdd that passes it on', () => {
        const { crumbs, configure } = recorder({ beforeAdd: (b) => b });
        configure();
        crumbs.add('x'.repeat(10_000));
        crumbs.add('short', { data: { big: 'y'.repeat(10_000) } });
        crumbs.add('whole');
        expect(read(crumbs.attachments()).entries.map((e) => e.truncated ?? false)).toEqual([
            true,
            true,
            false,
        ]);
    });

    it('marks a folded repeat truncated when a later occurrence lost content', () => {
        const { crumbs, configure } = recorder();
        configure();
        crumbs.add('same');
        crumbs.add('same', { data: { big: 'y'.repeat(10_000) } });
        const [entry] = read(crumbs.attachments()).entries;
        expect(entry).toEqual(expect.objectContaining({ repeat: 2, truncated: true }));
    });

    it('does not recurse when beforeAdd adds while filtering the early entries', () => {
        const { crumbs, configure } = recorder({
            beforeAdd: (b) => {
                crumbs.add(b.message);
                return b;
            },
        });
        crumbs.add('early');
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
        crumbs.add('signed in as fred@example.com', {
            data: { email: 'fred@example.com', plan: 'pro' },
        });
        const [entry] = read(crumbs.attachments()).entries;
        expect(entry.message).toBe('redacted');
        expect(entry.data).toEqual({ plan: 'pro' });
    });

    it('does not recurse when beforeAdd adds or logs, and drops what a throwing filter saw', () => {
        const { crumbs, configure } = recorder({
            beforeAdd: (b) => {
                crumbs.add('from beforeAdd', { category: 'log' });
                if (b.message === 'private') {
                    throw new Error('oops');
                }
                return b;
            },
        });
        configure();
        crumbs.add('kept');
        crumbs.add('private', { category: 'log', level: 'error' });
        expect(read(crumbs.attachments()).entries.map((e) => e.message)).toEqual(['kept']);
    });

    it('turned off, it drops what it had and ignores new entries', () => {
        const crumbs = new BreadcrumbRecorder();
        crumbs.add('early');
        crumbs.configure(false, { sdkVersion: '1', logger: logger() });
        crumbs.add('late');
        expect(crumbs.attachments()).toEqual([]);
    });

    it('writes a journal a later run reads back, with repeats and wrapped lists', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        crumbs.add('before init');
        configure();
        for (let i = 0; i < 300; i++) {
            crumbs.add(`step ${i}`, { data: { i } });
            tick(10);
        }
        for (let i = 0; i < 300; i++) {
            crumbs.add('same line', { category: 'log', level: 'warning' });
            tick(10);
        }
        await crumbs.flush();
        const fromDisk = read(await readBreadcrumbDirectory(directory));
        const inMemory = read(crumbs.attachments());
        expect(fromDisk).toEqual(inMemory);
        expect(inMemory.entries).toHaveLength(256);
        expect(inMemory.entries.at(-1)).toEqual(expect.objectContaining({ repeat: 300 }));
    });

    it('gives a dump only the entries up to its time, a later repeat counted once', () => {
        // The wall clock is five seconds ahead: the time given is on the session clock.
        const { crumbs, configure, tick, base } = recorder({}, undefined, () => 5_000);
        configure();
        crumbs.add('before');
        crumbs.add('repeated');
        const crashedAt = base + 500;
        tick(1000);
        crumbs.add('repeated');
        tick(1000);
        crumbs.add('after');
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
            crumbs.add(`burst ${i}`);
            tick(1);
        }
        await crumbs.flush();
        const lines = JOURNAL_FILES.map(
            (file) =>
                readFileSync(join(directory, file), 'utf8').split('\n').filter(Boolean).length,
        );
        expect(Math.max(...lines)).toBeLessThan(1600);
        const { entries } = read(await readBreadcrumbDirectory(directory));
        expect(entries).toHaveLength(256);
        expect(entries.at(-1)?.message).toBe('burst 4999');
    });

    it('keeps the earliest and latest time of a repeat that arrives out of order', () => {
        const { crumbs, configure, base } = recorder();
        configure();
        crumbs.add('same', {}, base + 3000);
        crumbs.add('same', {}, base + 1000);
        const [entry] = read(crumbs.attachments()).entries;
        expect([entry.timeMs, entry.lastTimeMs, entry.repeat]).toEqual([
            base + 1000,
            base + 3000,
            2,
        ]);
        expect(read(crumbs.attachments(base + 2000)).entries).toHaveLength(1);
    });

    it('writes nothing once its journal is closed, and does not bring a removed directory back', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const start = (name: string) => {
            const crumbs = new BreadcrumbRecorder();
            const log = logger();
            crumbs.configure(resolveBreadcrumbs(true) as ResolvedBreadcrumbOptions, {
                sdkVersion: '1.2.3',
                logger: log,
                directory: join(root, name, 'breadcrumbs'),
            });
            return { crumbs, log, run: join(root, name) };
        };

        // Closed before its first file was started: that queued write does nothing.
        const early = start('early');
        early.crumbs.closeJournal();
        await early.crumbs.flush();
        expect(existsSync(early.run)).toBe(false);

        // Closed with more waiting than a file holds, which a snapshot in a new file would
        // catch up with, creating the directory.
        const late = start('late');
        await late.crumbs.flush();
        for (let i = 0; i < 1100; i++) {
            late.crumbs.add(`step ${i}`);
        }
        late.crumbs.closeJournal();
        rmSync(late.run, { recursive: true });
        late.crumbs.add('while quitting');
        await new Promise((resolve) => setImmediate(resolve));
        await late.crumbs.flush();
        expect(existsSync(late.run)).toBe(false);
        expect(late.log.warn).not.toHaveBeenCalled();
        expect(late.crumbs.entries().at(-1)?.message).toBe('while quitting');

        // Closed while a write is under way: its failure isn't reported.
        const busy = start('busy');
        await busy.crumbs.flush();
        const spy = vi.spyOn(fsPromises, 'appendFile').mockImplementationOnce(async () => {
            busy.crumbs.closeJournal();
            throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        });
        try {
            busy.crumbs.add('last');
            await busy.crumbs.flush();
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
        expect(busy.log.warn).not.toHaveBeenCalled();
    });

    it('keeps the journals of two concurrent instances apart', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const first = recorder({}, join(root, 'runs', 'a', 'breadcrumbs'));
        const second = recorder({}, join(root, 'runs', 'b', 'breadcrumbs'));
        first.configure();
        second.configure();
        first.crumbs.add('first instance');
        second.crumbs.add('second instance');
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
            crumbs.add(`step ${i}`);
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
        expect(entries).toHaveLength(256);
        expect(entries.at(-1)?.message).toBe('step 1999');

        // A torn last line, as after a crash mid-write, is skipped.
        writeFileSync(join(directory, JOURNAL_FILES[1]), '{"seq":12,"mes', { flag: 'a' });
        writeFileSync(join(directory, JOURNAL_FILES[0]), '{"seq":12,"mes', { flag: 'a' });
        expect(read(await readBreadcrumbDirectory(directory)).entries).toEqual(entries);
    });

    it('reads only what a session wrote up to a time, and nothing from a later session', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        configure();
        crumbs.add('one');
        tick(5000);
        crumbs.add('two');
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
        crumbs.add('before the clock change');
        tick(5000);
        // The wall clock is set back an hour; a dump written now has an mtime an hour earlier.
        wallOffset = -3_600_000;
        crumbs.add('after the clock change');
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

    it('takes a time the wall clock showed twice for the later one', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        let wallOffset = 0;
        const { crumbs, configure, tick } = recorder({}, directory, () => wallOffset);
        configure();
        crumbs.add('an hour and a half before the crash');
        tick(3_600_000);
        // The wall clock is set back an hour, and the run goes on for half an hour.
        wallOffset = -3_600_000;
        crumbs.add('after the clock change');
        tick(1_800_000);
        crumbs.add('just before the crash');
        await crumbs.flush();
        // By the wall clock the dump was written half an hour into the run. The run kept no
        // time for it, so it was written as the run ended: nothing that led up to it is lost.
        const lastTime = read(crumbs.attachments()).entries[2].timeMs;
        const dumpWrittenAt = lastTime + wallOffset + 500;
        expect(
            read(await readBreadcrumbDirectory(directory, { until: dumpWrittenAt })).entries.map(
                (e) => e.message,
            ),
        ).toEqual([
            'an hour and a half before the crash',
            'after the clock change',
            'just before the crash',
        ]);
        // A time its run kept for a dump is on the session clock, and is taken as it is.
        expect(
            read(
                await readBreadcrumbDirectory(directory, { untilSessionMs: lastTime - 1 }),
            ).entries.map((e) => e.message),
        ).toEqual(['an hour and a half before the crash', 'after the clock change']);
    });

    it('keeps a repeated entry as it was at the cutoff', async () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-breadcrumbs-'));
        const directory = join(root, 'breadcrumbs');
        const { crumbs, configure, tick } = recorder({}, directory);
        configure();
        crumbs.add('same', { category: 'log', level: 'warning' });
        await crumbs.flush();
        const firstTime = read(crumbs.attachments()).entries[0].timeMs;
        tick(5000);
        crumbs.add('same', { category: 'log', level: 'warning' });
        await crumbs.flush();
        const [entry] = read(
            await readBreadcrumbDirectory(directory, { until: firstTime + 1 }),
        ).entries;
        expect(entry).toEqual(expect.objectContaining({ repeat: 1, lastTimeMs: firstTime }));
        tick(5000);
        crumbs.add('same', { category: 'log', level: 'warning' });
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
