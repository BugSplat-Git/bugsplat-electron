import {
    chmodSync,
    rmSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    promises as fsPromises,
    readFileSync,
    readdirSync,
    statSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { readMinidumpUploadInfo } from '../../src/main/minidump';
import {
    NATIVE_UPLOAD_LIMITS,
    NativeUploader,
    buildUploadForm,
    readRunAttachments,
    listDumps,
    uploadUrl,
} from '../../src/main/native-upload';
import {
    breadcrumbsOnNativeCrashes,
    replayOnNativeCrashes,
    resolveOptions,
    usesSdkNativeUpload,
} from '../../src/main/options';
import { BREADCRUMBS_FILE, JOURNAL_FILES } from '../../src/main/breadcrumb-journal';
import { readBsb } from '../helpers/bsb-read';

const messagesOf = (latin1: string) =>
    readBsb(Buffer.from(latin1, 'latin1'))?.entries.map((entry) => entry.message);
import { MAIN_CRASH_KEY, RUN_CRASH_KEY } from '../../src/main/native';
import { REPLAY_FILE, ReplayRing } from '../../src/main/replay-ring';
import { buildMinidump } from '../helpers/minidump';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
/** The recording a run leaves: a small BSR1 ring with one frame, as the multipart text of it. */
function previousRecording(runId: string, frameAt = NOW - DAY): Buffer {
    const ring = new ReplayRing({
        slotCount: 2,
        slotCapacity: 4096,
        intervalMs: 1000,
        maxSize: 640,
        sessionStartMs: NOW - DAY,
        sdkVersion: '1.0.0',
        runId,
    });
    ring.add(Buffer.from('\xff\xd8 a frame', 'latin1'), 1, 1, frameAt);
    return ring.blob;
}
const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const parameters = {
    prod: 'Electron',
    ver: '45.5.0',
    _productName: 'App',
    _version: '45.5.0',
    process_type: 'renderer',
    platform: 'darwin',
    product: 'App',
    version: '1.0.0',
    key: 'en-US',
    user: 'Fred',
    email: 'fred@bugsplat.com',
    plan: 'pro',
};

function writeJournal(directory: string, sessionStartMs: number, clockOffsetMs?: number) {
    mkdirSync(directory, { recursive: true });
    const entry = (seq: number, timeMs: number) =>
        JSON.stringify({
            seq,
            timeMs,
            lastTimeMs: timeMs,
            repeat: 1,
            level: 'info',
            category: 'ui',
            message: `step ${seq}`,
            ...(clockOffsetMs === undefined ? {} : { clockAtMs: timeMs, clockOffsetMs }),
        });
    writeFileSync(
        join(directory, 'breadcrumbs-0.ndjson'),
        [
            JSON.stringify({
                kind: 'header',
                format: 'bugsplat-breadcrumbs-journal',
                version: 1,
                generation: 0,
                sdkVersion: '1.2.3',
                sessionStartMs,
                ...(clockOffsetMs === undefined
                    ? {}
                    : { clockAtMs: sessionStartMs, clockOffsetMs }),
            }),
            entry(1, NOW - 600_000),
            entry(2, NOW - 30_000),
            '',
        ].join('\n'),
    );
}

interface Posted {
    url: string;
    fields: Record<string, string>;
    files: Record<string, string>;
    gzip: boolean;
}

function setup(options: { compress?: boolean; replay?: boolean; rateLimit?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'bugsplat-native-'));
    const database = join(root, 'Crashpad');
    /** This run, and an earlier run that is over unless added to `live`. */
    const mine = randomUUID();
    const earlier = randomUUID();
    const live = new Set<string>();
    const runDirectory = (runId: string) => join(root, 'runs', runId, 'replay');
    const journalDirectory = (runId: string) => join(root, 'runs', runId, 'breadcrumbs');
    const statePath = join(root, 'native-uploads.json');
    let now = NOW;
    /** How far the wall clock (`now`) has been moved since the session clock started. */
    let wallShift = 0;
    const posted: Posted[] = [];
    const responses: Array<number | Error> = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
        const next = responses.shift() ?? 200;
        const headers = init.headers as Record<string, string>;
        let body = Buffer.from(init.body as Uint8Array);
        const gzip = headers['content-encoding'] === 'gzip';
        if (gzip) {
            body = gunzipSync(body);
        }
        const form = await new Response(body, {
            headers: { 'content-type': headers['content-type'] },
        }).formData();
        const fields: Record<string, string> = {};
        const files: Record<string, string> = {};
        for (const [name, value] of form.entries()) {
            if (typeof value === 'string') {
                fields[name] = value;
            } else {
                files[name] =
                    name === 'upload_file_minidump'
                        ? value.name
                        : Buffer.from(await value.arrayBuffer()).toString('latin1');
            }
        }
        if (next instanceof Error) {
            throw next;
        }
        posted.push({ url, fields, files, gzip });
        return new Response('ok', { status: next });
    });
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const currentAttachments = vi.fn(async (_untilSessionMs: number) => [
        { filename: REPLAY_FILE, data: new TextEncoder().encode('{"current":true}') },
    ]);
    /** A dump written by `run` (by default the earlier run; null: one that names no run). */
    const addDump = (
        n: number,
        ageMs: number,
        directory = 'completed',
        extra: Record<string, string | undefined> = {},
        run: string | null = earlier,
        processId?: number,
    ) => {
        mkdirSync(join(database, directory), { recursive: true });
        const path = join(database, directory, `${uuid(n)}.dmp`);
        const keys: Record<string, string> = run ? { [RUN_CRASH_KEY]: run } : {};
        // A key given as undefined is left out of the dump.
        const process = Object.fromEntries(
            Object.entries({ ...parameters, ...keys, ...extra }).filter(
                (pair): pair is [string, string] => pair[1] !== undefined,
            ),
        );
        writeFileSync(path, buildMinidump({ process, processId }));
        const at = (now - ageMs) / 1000;
        utimesSync(path, at, at);
        return path;
    };
    /** The recording a run left in its directory, its one screenshot taken at `frameAt`. */
    const writeRun = (runId = earlier, frameAt?: number) => {
        const directory = runDirectory(runId);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, REPLAY_FILE), previousRecording(runId, frameAt));
        return directory;
    };
    const uploader = (runId = mine, carries?: { replay: boolean; breadcrumbs: boolean }) =>
        new NativeUploader({
            carries,
            databasePath: database,
            statePath,
            submitUrl: 'https://fred.bugsplat.com/post/electron/v2/crash.php',
            compress: options.compress ?? true,
            rateLimit: options.rateLimit,
            fetch: fetch as never,
            logger,
            currentAttachments,
            sessionNow: () => now - wallShift,
            runId,
            isRunLive: (id) => id === runId || live.has(id),
            runAttachments: (id, dump) =>
                readRunAttachments(
                    {
                        replay: options.replay === false ? undefined : runDirectory(id),
                        breadcrumbs: journalDirectory(id),
                    },
                    id,
                    dump,
                ),
            now: () => now,
            sleep: async (ms) => {
                now += ms;
            },
        });
    const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
    return {
        database,
        posted,
        responses,
        fetch,
        logger,
        currentAttachments,
        addDump,
        writeRun,
        journalDirectory,
        uploader,
        state,
        root,
        mine,
        earlier,
        live,
        advance: (ms: number) => (now += ms),
        /** Set the wall clock forward (or, negative, back); the session clock goes on as it was. */
        shiftWall: (ms: number) => {
            wallShift += ms;
            now += ms;
        },
        sessionNow: () => now - wallShift,
        /** The recording the earlier run left, as the posted form carries it. */
        previous: () => previousRecording(earlier).toString('latin1'),
    };
}

describe('readMinidumpUploadInfo', () => {
    it('reads the fields Crashpad would upload, first value of a key winning', () => {
        const info = readMinidumpUploadInfo(
            buildMinidump({
                reportId: '65e86b4b-cae3-4e86-9b9e-62e19dc4c653',
                clientId: '7fc58ce6-8b38-41f0-82b5-6459e29bb4c9',
                process: { product: 'App', user: 'Fred' },
                module: { user: 'Barney', pid: '42' },
                lists: ['one', 'two'],
                objects: { 'electron.v8-oom.heap.limit': '4096', product: 'Other' },
            }),
        );
        expect(info).toEqual({
            reportId: '65e86b4b-cae3-4e86-9b9e-62e19dc4c653',
            clientId: '7fc58ce6-8b38-41f0-82b5-6459e29bb4c9',
            parameters: {
                product: 'App',
                user: 'Fred',
                pid: '42',
                'electron.v8-oom.heap.limit': '4096',
                list_annotations: 'one\ntwo',
                guid: '7fc58ce6-8b38-41f0-82b5-6459e29bb4c9',
            },
        });
    });

    it('reads the process the dump is of, when the dump holds it', () => {
        expect(readMinidumpUploadInfo(buildMinidump({ processId: 4321 }))?.processId).toBe(4321);
        expect(readMinidumpUploadInfo(buildMinidump())).not.toHaveProperty('processId');
    });

    it('keeps crash keys that share a name with an Object property', () => {
        const info = readMinidumpUploadInfo(
            buildMinidump({ process: { constructor: 'a', toString: 'b' } }),
        );
        expect(info?.parameters).toMatchObject({ constructor: 'a', toString: 'b' });
    });

    it('rejects files that are not complete Crashpad minidumps', () => {
        const dump = buildMinidump({ process: parameters });
        expect(readMinidumpUploadInfo(new Uint8Array(16))).toBeNull();
        expect(readMinidumpUploadInfo(dump.subarray(0, dump.length - 40))).toBeNull();
        expect(readMinidumpUploadInfo(new TextEncoder().encode('MDMP not really'))).toBeNull();
    });

    it('rejects a corrupt entry count without allocating for it', () => {
        const dump = buildMinidump({ process: parameters });
        const view = new DataView(dump.buffer, dump.byteOffset, dump.byteLength);
        const info = view.getUint32(view.getUint32(12, true) + 8, true);
        view.setUint32(view.getUint32(info + 40, true), 4_000_000, true);
        const from = vi.spyOn(Array, 'from');
        try {
            expect(readMinidumpUploadInfo(dump)).toBeNull();
            expect(from).not.toHaveBeenCalled();
        } finally {
            from.mockRestore();
        }
    });
});

describe('upload request', () => {
    it('posts to the submit URL with the query Crashpad adds', () => {
        expect(uploadUrl('https://x/crash.php', { prod: 'Electron', ver: '45', guid: 'g' })).toBe(
            'https://x/crash.php?product=Electron&version=45&guid=g',
        );
        expect(uploadUrl('https://x/crash.php?a=1', { guid: 'g' })).toBe(
            'https://x/crash.php?a=1&guid=g',
        );
    });

    it('sends every parameter as a field, the dump and each recording file', async () => {
        const form = buildUploadForm(
            { product: 'App', 'bugsplat.sdk': '@bugsplat/electron/1' },
            { id: uuid(1), data: new Uint8Array([1, 2]) },
            [{ filename: REPLAY_FILE, data: new Uint8Array([3]) }],
        );
        expect([...form.keys()]).toEqual([
            'product',
            'bugsplat.sdk',
            'upload_file_minidump',
            REPLAY_FILE,
        ]);
        expect((form.get('upload_file_minidump') as File).name).toBe(`${uuid(1)}.dmp`);
        expect((form.get(REPLAY_FILE) as File).name).toBe(REPLAY_FILE);
    });
});

describe('listDumps', () => {
    it('finds dumps in pending, completed and the Windows reports folder, but not new', async () => {
        const { database, addDump } = setup();
        addDump(1, 1000, 'pending');
        addDump(2, 2000, 'completed');
        addDump(3, 3000, 'reports');
        addDump(4, 500, 'new');
        writeFileSync(join(database, 'completed', `${uuid(2)}.meta`), '');
        expect((await listDumps(database)).map((dump) => dump.id)).toEqual([
            uuid(1),
            uuid(2),
            uuid(3),
        ]);
    });
});

describe('NativeUploader', () => {
    it("sends a dump from the last run with that run's recording, once", async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.writeRun();
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        const [post] = test.posted;
        expect(post.gzip).toBe(true);
        expect(post.url).toBe(
            'https://fred.bugsplat.com/post/electron/v2/crash.php?product=Electron&version=45.5.0&guid=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        );
        expect(post.fields).toEqual({
            ...parameters,
            [RUN_CRASH_KEY]: test.earlier,
            guid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        });
        expect(post.files).toEqual({
            upload_file_minidump: `${uuid(1)}.dmp`,
            [REPLAY_FILE]: test.previous(),
        });
        expect(test.state().reports[uuid(1)].status).toBe('sent');

        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.posted).toHaveLength(1);
    });

    it('sends a dump that names no run without a recording', async () => {
        const test = setup({ compress: false });
        test.addDump(1, 60_000, 'completed', {}, null);
        test.writeRun();
        await test.uploader().uploadEarlierDumps();
        expect(test.posted[0].gzip).toBe(false);
        expect(Object.keys(test.posted[0].files)).toEqual(['upload_file_minidump']);
    });

    it("sends a child process's dump with its run's breadcrumbs up to the crash", async () => {
        const test = setup({ replay: false });
        test.addDump(1, 60_000);
        writeJournal(test.journalDirectory(test.earlier), NOW - 3_600_000);
        await test.uploader().uploadEarlierDumps();
        expect(messagesOf(test.posted[0].files[BREADCRUMBS_FILE])).toEqual(['step 1']);
    });

    it("sends a child process's dump without a recording its run went on making", async () => {
        const slack = NATIVE_UPLOAD_LIMITS.settleMs + NATIVE_UPLOAD_LIMITS.recordingSlackMs;
        const test = setup();
        // The run's newest screenshot was taken a minute after the dump was written.
        test.addDump(1, 120_000);
        test.writeRun(test.earlier, NOW - 60_000);
        await test.uploader().uploadEarlierDumps();
        expect(Object.keys(test.posted[0].files)).toEqual(['upload_file_minidump']);

        // One taken as the run ended, just after the dump, still shows the crash.
        const ended = setup();
        ended.addDump(1, 120_000);
        ended.writeRun(ended.earlier, NOW - 120_000 + slack);
        await ended.uploader().uploadEarlierDumps();
        expect(REPLAY_FILE in ended.posted[0].files).toBe(true);
    });

    it("sends a main-process dump with its run's recording, whenever that was made", async () => {
        const test = setup();
        // The crash ended the run, so every screenshot it left came before it, whatever the
        // file times say.
        test.addDump(1, 120_000, 'completed', { process_type: 'browser' });
        test.writeRun(test.earlier, NOW - 60_000);
        await test.uploader().uploadEarlierDumps();
        expect(REPLAY_FILE in test.posted[0].files).toBe(true);
    });

    it('knows a main-process dump by its process id where Electron names no process type', async () => {
        // Electron's Linux builds before 42 name no process type in a dump. Every dump names
        // the run's main process: this one is of that process. The run's newest screenshot is
        // a minute after the dump by the wall clock, which was set back.
        const keys = { process_type: undefined, [MAIN_CRASH_KEY]: '4321' };
        const test = setup();
        test.addDump(1, 120_000, 'completed', keys, test.earlier, 4321);
        test.writeRun(test.earlier, NOW - 60_000);
        await test.uploader().uploadEarlierDumps();
        expect(REPLAY_FILE in test.posted[0].files).toBe(true);

        // A dump of another process is a child's, and the run went on recording after it.
        const child = setup();
        child.addDump(1, 120_000, 'completed', keys, child.earlier, 4400);
        child.writeRun(child.earlier, NOW - 60_000);
        await child.uploader().uploadEarlierDumps();
        expect(Object.keys(child.posted[0].files)).toEqual(['upload_file_minidump']);
    });

    it("goes by the run's session clock for a child process's recording after a clock change", async () => {
        const test = setup();
        const rollback = -3_600_000;
        // Written a minute before now on the session clock, an hour earlier on the wall clock.
        test.addDump(1, 60_000 - rollback);
        writeJournal(test.journalDirectory(test.earlier), NOW - 900_000, rollback);
        // Taken a minute before the dump on the session clock: after it by the wall clock.
        test.writeRun(test.earlier, NOW - 120_000);
        await test.uploader().uploadEarlierDumps();
        expect(REPLAY_FILE in test.posted[0].files).toBe(true);
        expect(messagesOf(test.posted[0].files[BREADCRUMBS_FILE])).toEqual(['step 1']);
    });

    it.each([
        { replay: true, breadcrumbs: false },
        { replay: false, breadcrumbs: true },
    ])(
        'sends only the files still turned on when settings change between launches (%o)',
        async (carries) => {
            const test = setup();
            test.addDump(1, 60_000);
            test.writeRun();
            writeJournal(test.journalDirectory(test.earlier), NOW - 3_600_000);
            // Kept with both files at one launch, sent at the next under other settings.
            expect(await test.uploader().keepEarlierReplays()).toBe(true);
            expect(await test.uploader(undefined, carries).uploadEarlierDumps()).toBe(1);
            expect(REPLAY_FILE in test.posted[0].files).toBe(carries.replay);
            expect(BREADCRUMBS_FILE in test.posted[0].files).toBe(carries.breadcrumbs);
        },
    );

    it("sends a main-process dump with all of its run's breadcrumbs, whatever the clock did", async () => {
        const test = setup({ replay: false });
        // The wall clock went back an hour after the crash was written: nothing is cut off.
        test.addDump(1, 3_600_000, 'completed', { process_type: 'browser' });
        writeJournal(test.journalDirectory(test.earlier), NOW - 7_200_000);
        await test.uploader().uploadEarlierDumps();
        expect(messagesOf(test.posted[0].files[BREADCRUMBS_FILE])).toEqual(['step 1', 'step 2']);
    });

    it("sends a dump with its run's breadcrumbs after that run set the clock back", async () => {
        const test = setup({ replay: false });
        const rollback = -3_600_000;
        // Written a minute before now on the session clock, an hour earlier on the wall clock.
        test.addDump(1, 60_000 - rollback);
        writeJournal(test.journalDirectory(test.earlier), NOW - 900_000, rollback);
        await test.uploader().uploadEarlierDumps();
        expect(messagesOf(test.posted[0].files[BREADCRUMBS_FILE])).toEqual(['step 1']);
    });

    it('takes the recording and breadcrumbs of the run that wrote the dump, never another run', async () => {
        const test = setup();
        const other = randomUUID();
        // Another run that is over left a recording; the run that crashed had replay off.
        test.writeRun(other);
        writeJournal(test.journalDirectory(test.earlier), NOW - 3_600_000);
        test.addDump(1, 60_000);
        await test.uploader().uploadEarlierDumps();
        expect(Object.keys(test.posted[0].files).sort()).toEqual(
            [BREADCRUMBS_FILE, 'upload_file_minidump'].sort(),
        );

        const same = setup();
        same.writeRun();
        writeJournal(same.journalDirectory(same.earlier), NOW - 3_600_000);
        same.addDump(1, 60_000);
        await same.uploader().uploadEarlierDumps();
        expect(Object.keys(same.posted[0].files).sort()).toEqual(
            [BREADCRUMBS_FILE, REPLAY_FILE, 'upload_file_minidump'].sort(),
        );
    });

    it("keeps the run's recording with its dump until a later launch sends it", async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const directory = test.writeRun();
        const tries = NATIVE_UPLOAD_LIMITS.retryDelaysMs.length + 1;
        test.responses.push(...Array.from({ length: tries }, () => new Error('offline')));
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);

        // The run's directory may be gone by a later launch.
        rmSync(dirname(directory), { recursive: true, force: true });
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
        expect(existsSync(join(test.root, 'native-upload-replays', uuid(1)))).toBe(false);
    });

    it('holds back a dump whose kept files cannot be read, and sends it with them later', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const directory = test.writeRun();
        expect(await test.uploader().keepEarlierReplays()).toBe(true);
        // The run's directory is gone by the next launch: the kept copy is the only one.
        rmSync(dirname(directory), { recursive: true, force: true });
        const kept = join(test.root, 'native-upload-replays', uuid(1), '0');
        const recording = readFileSync(kept);
        // A directory in its place: reading it fails, and not because it is missing.
        rmSync(kept);
        mkdirSync(kept);
        const uploader = test.uploader();
        expect(await uploader.uploadEarlierDumps()).toBe(0);
        expect(test.fetch).not.toHaveBeenCalled();
        expect(existsSync(join(test.root, 'native-uploads.json'))).toBe(false);

        rmSync(kept, { recursive: true });
        writeFileSync(kept, recording);
        expect(await uploader.uploadEarlierDumps()).toBe(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
    });

    it('gives up on an attempt that gets no response and tries again', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const test = setup();
            test.addDump(1, 60_000);
            test.fetch.mockImplementationOnce(() => new Promise(() => undefined));
            const sent = test.uploader().uploadEarlierDumps();
            while (!test.fetch.mock.calls.length) {
                await new Promise((resolve) => setImmediate(resolve));
            }
            await vi.advanceTimersByTimeAsync(NATIVE_UPLOAD_LIMITS.attemptTimeoutMs);
            expect(await sent).toBe(1);
            expect(test.fetch).toHaveBeenCalledTimes(2);
            expect(test.fetch.mock.calls[0][1].signal?.aborted).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('sends at most maxPerLaunch dumps per launch, newest first, and the rest later', async () => {
        const test = setup();
        for (let n = 1; n <= 7; n++) {
            test.addDump(n, n * 60_000);
        }
        expect(await test.uploader().uploadEarlierDumps()).toBe(NATIVE_UPLOAD_LIMITS.maxPerLaunch);
        expect(test.posted.map((post) => post.files.upload_file_minidump)).toEqual(
            [1, 2, 3, 4, 5].map((n) => `${uuid(n)}.dmp`),
        );
        expect(await test.uploader().uploadEarlierDumps()).toBe(2);
    });

    it('never sends dumps older than maxAgeMs', async () => {
        const test = setup();
        test.addDump(1, NATIVE_UPLOAD_LIMITS.maxAgeMs + DAY);
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.fetch).not.toHaveBeenCalled();
        expect(test.state().reports[uuid(1)].status).toBe('skipped');
    });

    it('keeps no recording for a dump too old to send', async () => {
        const test = setup();
        test.addDump(1, NATIVE_UPLOAD_LIMITS.maxAgeMs + DAY);
        test.writeRun();
        await test.uploader().keepEarlierReplays();
        expect(existsSync(join(test.root, 'native-upload-replays', uuid(1)))).toBe(false);
    });

    it('retries with backoff, keeps the dump for the next launch, then gives up', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const tries = NATIVE_UPLOAD_LIMITS.retryDelaysMs.length + 1;
        for (let run = 1; run <= NATIVE_UPLOAD_LIMITS.maxRuns; run++) {
            test.responses.push(...Array.from({ length: tries }, () => new Error('offline')));
            expect(await test.uploader().uploadEarlierDumps()).toBe(0);
            expect(test.state().reports[uuid(1)]).toMatchObject({ status: 'trying', runs: run });
        }
        expect(test.fetch).toHaveBeenCalledTimes(tries * NATIVE_UPLOAD_LIMITS.maxRuns);
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.state().reports[uuid(1)].status).toBe('skipped');
        expect(test.fetch).toHaveBeenCalledTimes(tries * NATIVE_UPLOAD_LIMITS.maxRuns);
    });

    it('sends a dump next launch when the app died during the upload', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        writeFileSync(
            join(test.database, '..', 'native-uploads.json'),
            JSON.stringify({
                version: 1,
                reports: { [uuid(1)]: { status: 'trying', runs: 1, at: NOW } },
            }),
        );
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.state().reports[uuid(1)]).toMatchObject({ status: 'sent', runs: 2 });
    });

    it('recovers from a server error by retrying, and gives up on a rejection', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.addDump(2, 120_000);
        test.responses.push(503, 200, 400);
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
        expect(test.state().reports[uuid(2)].status).toBe('skipped');
    });

    it('retries a request timeout (HTTP 408) instead of dropping the dump', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.responses.push(408, 200);
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
    });

    it('sends a dump once when two instances share the crash database', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.addDump(2, 120_000);
        const [first, second] = [test.uploader(), test.uploader()];
        await Promise.all([first.uploadEarlierDumps(), second.uploadEarlierDumps()]);
        // The second read the state before the first sent anything; it must not undo that.
        const third = test.uploader();
        await first.uploadEarlierDumps();
        await second.uploadEarlierDumps();
        await third.uploadEarlierDumps();
        expect(test.posted.map((post) => post.files.upload_file_minidump).sort()).toEqual([
            `${uuid(1)}.dmp`,
            `${uuid(2)}.dmp`,
        ]);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
        expect(test.state().reports[uuid(2)].status).toBe('sent');
    });

    it('keeps a dump another instance sent in the same millisecond it was marked trying', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const statePath = join(test.root, 'native-uploads.json');
        const write = (status: string) =>
            writeFileSync(
                statePath,
                JSON.stringify({
                    version: 1,
                    reports: { [uuid(1)]: { status, runs: 1, at: NOW } },
                }),
            );
        write('trying');
        const uploader = test.uploader();
        await uploader.keepEarlierReplays();
        write('sent');
        expect(await uploader.uploadEarlierDumps()).toBe(0);
        expect(test.posted).toHaveLength(0);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
    });

    it('leaves a dump to the live instance that claimed it, and its claim in place', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const claim = join(test.root, 'native-upload-claims', uuid(1));
        mkdirSync(dirname(claim), { recursive: true });
        writeFileSync(claim, `${process.pid} another-instance`);
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.posted).toHaveLength(0);
        expect(readFileSync(claim, 'utf8')).toBe(`${process.pid} another-instance`);
    });

    it.skipIf(process.platform === 'win32')(
        'keeps the copy of a recording private to the user',
        async () => {
            const test = setup();
            test.addDump(1, 60_000);
            test.writeRun();
            expect(await test.uploader().keepEarlierReplays()).toBe(true);
            const root = join(test.root, 'native-upload-replays');
            expect(statSync(root).mode & 0o777).toBe(0o700);
            expect(statSync(join(root, uuid(1))).mode & 0o777).toBe(0o700);
            for (const name of readdirSync(join(root, uuid(1)))) {
                expect(statSync(join(root, uuid(1), name)).mode & 0o777).toBe(0o600);
            }
        },
    );

    it('keeps one whole recording per dump when two instances keep it at once', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.writeRun();
        await Promise.all([
            test.uploader().keepEarlierReplays(),
            test.uploader().keepEarlierReplays(),
        ]);
        const kept = join(test.root, 'native-upload-replays', uuid(1));
        expect(JSON.parse(readFileSync(join(kept, 'files.json'), 'utf8'))).toEqual([REPLAY_FILE]);
        expect(readdirSync(join(test.root, 'native-upload-replays.tmp'))).toEqual([]);
        expect(test.logger.warn).not.toHaveBeenCalled();
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
    });

    it('leaves the dumps of another instance that is still running to it', async () => {
        const test = setup();
        test.live.add(test.earlier);
        test.writeRun();
        test.addDump(1, 60_000);
        const uploader = test.uploader();
        await uploader.keepEarlierReplays();
        expect(await uploader.uploadEarlierDumps()).toBe(0);
        test.advance(10_000);
        test.addDump(2, 2_000);
        expect(await uploader.onProcessGone()).toBe(0);
        expect(test.posted).toHaveLength(0);
        expect(existsSync(join(test.root, 'native-upload-replays'))).toBe(false);
        expect(existsSync(join(test.root, 'native-uploads.json'))).toBe(false);

        // Once it is over, a later launch sends them with its recording.
        test.live.delete(test.earlier);
        expect(await test.uploader().uploadEarlierDumps()).toBe(2);
        for (const post of test.posted) {
            expect(post.files[REPLAY_FILE]).toBe(test.previous());
        }
    });

    it("sends a dump of another instance that is over with that instance's recording", async () => {
        const test = setup();
        const uploader = test.uploader();
        test.writeRun();
        test.advance(10_000);
        test.addDump(2, 2_000);
        expect(await uploader.onProcessGone()).toBe(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
        expect(test.currentAttachments).not.toHaveBeenCalled();
    });

    it('two concurrent instances each send their own dumps with their own recordings', async () => {
        const test = setup();
        const other = randomUUID();
        test.live.add(test.mine).add(other);
        const mineUploader = test.uploader(test.mine);
        const otherUploader = test.uploader(other);
        test.advance(10_000);
        test.addDump(1, 2_000, 'completed', {}, test.mine);
        test.addDump(2, 2_000, 'completed', {}, other);
        // The other instance looks first: it takes only its own dump.
        expect(await otherUploader.onProcessGone()).toBe(1);
        expect(test.posted.map((post) => post.files.upload_file_minidump)).toEqual([
            `${uuid(2)}.dmp`,
        ]);
        expect(await mineUploader.onProcessGone()).toBe(1);
        expect(test.posted.map((post) => post.files.upload_file_minidump)).toEqual([
            `${uuid(2)}.dmp`,
            `${uuid(1)}.dmp`,
        ]);
    });

    it("reports that it is preserving while it waits for a gone process's dump", async () => {
        const test = setup();
        const uploader = test.uploader();
        expect(uploader.preserving).toBe(false);
        const gone = uploader.onProcessGone();
        expect(uploader.preserving).toBe(true);
        await gone;
        expect(uploader.preserving).toBe(false);
    });

    it("keeps no empty recording, so a later pass can still keep the run's", async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.responses.push(
            ...Array.from(
                { length: NATIVE_UPLOAD_LIMITS.retryDelaysMs.length + 1 },
                () => new Error('offline'),
            ),
        );
        // The run's recording can't be read yet.
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(existsSync(join(test.root, 'native-upload-replays', uuid(1)))).toBe(false);
        test.writeRun();
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
    });

    it('makes each gone process wait for a dump of its own', async () => {
        const test = setup();
        const uploader = test.uploader();
        test.advance(10_000);
        test.addDump(2, 2_000, 'completed', {}, test.mine);
        const results = await Promise.all([uploader.onProcessGone(), uploader.onProcessGone()]);
        expect(results.sort()).toEqual([0, 1]);
        expect(test.posted).toHaveLength(1);
        // The second waited until its deadline for another dump.
        expect(test.logger.log).toHaveBeenCalledWith(
            expect.stringContaining('no crash dump written since'),
        );
    });

    it('counts every run that tried a dump, though the wall clock went back between them', async () => {
        const test = setup();
        test.addDump(1, 2 * 3_600_000);
        const offline = () =>
            test.responses.push(
                ...Array.from(
                    { length: NATIVE_UPLOAD_LIMITS.retryDelaysMs.length + 1 },
                    () => new Error('offline'),
                ),
            );
        offline();
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.state().reports[uuid(1)]).toMatchObject({ status: 'trying', runs: 1 });
        // The wall clock is set back an hour before the next launch: its entry looks older.
        test.advance(-3_600_000);
        offline();
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.state().reports[uuid(1)]).toMatchObject({ status: 'trying', runs: 2 });
    });

    it('keeps a dump sent once the clock went back after it was marked trying', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.writeRun();
        test.fetch.mockImplementationOnce(async () => {
            test.advance(-3_600_000);
            return new Response('ok', { status: 200 });
        });
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
    });

    it('reports a recording it could not keep, so runs are not swept yet', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.writeRun();
        // Where recordings are staged is taken by a file: nothing can be written.
        writeFileSync(join(test.root, 'native-upload-replays.tmp'), '');
        expect(await test.uploader().keepEarlierReplays()).toBe(false);
        rmSync(join(test.root, 'native-upload-replays.tmp'));
        expect(await test.uploader().keepEarlierReplays()).toBe(true);
    });

    it('withholds a dump whose recording could not be kept, and sends it with it later', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.writeRun();
        writeFileSync(join(test.root, 'native-upload-replays.tmp'), '');
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.posted).toHaveLength(0);
        rmSync(join(test.root, 'native-upload-replays.tmp'));
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
    });

    it.skipIf(process.platform === 'win32')(
        'stops, and removes nothing, when a dump folder cannot be listed',
        async () => {
            const test = setup();
            test.addDump(1, 60_000);
            test.writeRun();
            const folder = join(test.database, 'completed');
            chmodSync(folder, 0);
            try {
                await expect(test.uploader().keepEarlierReplays()).rejects.toThrow();
                await expect(test.uploader().uploadEarlierDumps()).rejects.toThrow();
            } finally {
                chmodSync(folder, 0o755);
            }
            expect(test.posted).toHaveLength(0);
            expect(await test.uploader().uploadEarlierDumps()).toBe(1);
            expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
        },
    );

    it.skipIf(process.platform === 'win32')(
        'stops, and removes nothing, when a listed dump cannot be looked at',
        async () => {
            const test = setup();
            test.addDump(1, 60_000);
            test.writeRun();
            const folder = join(test.database, 'completed');
            // Listed, but its files can't be looked at: stat fails with EACCES.
            chmodSync(folder, 0o444);
            try {
                await expect(test.uploader().keepEarlierReplays()).rejects.toThrow();
            } finally {
                chmodSync(folder, 0o755);
            }
            expect(await test.uploader().uploadEarlierDumps()).toBe(1);
            expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
        },
    );

    it('reports a dump it could not read, so runs are not swept yet', async () => {
        const test = setup();
        const path = test.addDump(1, 60_000);
        test.writeRun();
        chmodSync(path, 0);
        try {
            expect(await test.uploader().keepEarlierReplays()).toBe(false);
        } finally {
            chmodSync(path, 0o644);
        }
        expect(await test.uploader().keepEarlierReplays()).toBe(true);
    });

    it.each([REPLAY_FILE])(
        'reports a recording whose %s could not be read, so runs are not swept yet',
        async (file) => {
            const test = setup();
            test.addDump(1, 60_000);
            const path = join(test.writeRun(), file);
            // A directory in its place: reading it fails, and not because it is missing.
            rmSync(path);
            mkdirSync(path);
            expect(await test.uploader().keepEarlierReplays()).toBe(false);
            // The dump waits for its recording instead of going without it.
            expect(await test.uploader().uploadEarlierDumps()).toBe(0);
            rmSync(path, { recursive: true });
            test.writeRun();
            const uploader = test.uploader();
            expect(await uploader.keepEarlierReplays()).toBe(true);
            expect(await uploader.uploadEarlierDumps()).toBe(1);
            expect(test.posted[0].files[REPLAY_FILE]).toBe(test.previous());
        },
    );

    it('reports breadcrumbs it could not read, so runs are not swept yet', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const journal = test.journalDirectory(test.earlier);
        writeJournal(journal, NOW - 3_600_000);
        // A directory in its place: reading it fails, and not because it is missing.
        const path = join(journal, JOURNAL_FILES[1]);
        rmSync(path, { force: true });
        mkdirSync(path);
        expect(await test.uploader().keepEarlierReplays()).toBe(false);
        rmSync(path, { recursive: true });
        expect(await test.uploader().keepEarlierReplays()).toBe(true);
    });

    it('does not hold back the sweep for a run that left no recording', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        expect(await test.uploader().keepEarlierReplays()).toBe(true);
    });

    it("keeps a sent dump's recording while its final state can't be saved", async () => {
        const test = setup();
        test.addDump(1, 60_000);
        test.addDump(2, 120_000);
        test.writeRun();
        // The state can't be written while a directory has its temporary file's name.
        const temporary = `${join(test.root, 'native-uploads.json')}.${process.pid}.tmp`;
        mkdirSync(temporary);
        const uploader = test.uploader();
        await uploader.keepEarlierReplays();
        expect(await uploader.uploadEarlierDumps()).toBe(2);
        const kept = join(test.root, 'native-upload-replays');
        expect(readdirSync(kept).sort()).toEqual([uuid(1), uuid(2)]);
        rmSync(temporary, { recursive: true });
        // The next save, for another dump, records all three and drops their recordings.
        test.addDump(3, 1_000_000);
        expect(await uploader.uploadEarlierDumps()).toBe(1);
        expect(
            Object.values(test.state().reports).map((r) => (r as { status: string }).status),
        ).toEqual(['sent', 'sent', 'sent']);
        expect(readdirSync(kept)).toEqual([]);
    });

    it('keeps its claim on a dump it sent until that is saved, so a second instance cannot send it again', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const statePath = join(test.root, 'native-uploads.json');
        const claim = join(test.root, 'native-upload-claims', uuid(1));
        // The state can't be written while a directory has its temporary file's name.
        const temporary = `${statePath}.${process.pid}.tmp`;
        mkdirSync(temporary);
        const first = test.uploader();
        expect(await first.uploadEarlierDumps()).toBe(1);
        expect(existsSync(statePath)).toBe(false);
        expect(existsSync(claim)).toBe(true);

        // A second instance starts while the first is running. Nothing on disk says the dump
        // was sent, so only the claim keeps it from sending the dump again.
        test.live.add(test.mine);
        const second = test.uploader(randomUUID());
        expect(await second.uploadEarlierDumps()).toBe(0);
        expect(test.posted).toHaveLength(1);

        // The first instance's next save, for another dump, records both and gives the claim up.
        rmSync(temporary, { recursive: true });
        test.addDump(2, 1_000_000);
        expect(await first.uploadEarlierDumps()).toBe(1);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
        expect(existsSync(claim)).toBe(false);
        expect(await second.uploadEarlierDumps()).toBe(0);
        expect(test.posted).toHaveLength(2);
    });

    it('keeps the files of a dump that is written while it clears out leftovers', async () => {
        const test = setup();
        const kept = join(test.root, 'native-upload-replays');
        // Files left for a dump that is gone.
        mkdirSync(join(kept, uuid(9)), { recursive: true });
        const readdir = fsPromises.readdir.bind(fsPromises) as (path: string) => Promise<string[]>;
        let written = false;
        const spy = vi.spyOn(fsPromises, 'readdir').mockImplementation((async (path: string) => {
            if (path === kept && !written) {
                written = true;
                // Another instance's dump, and the files kept for it, arrive just before the
                // kept files are listed.
                test.addDump(2, 0);
                mkdirSync(join(kept, uuid(2)));
                writeFileSync(join(kept, uuid(2), 'files.json'), '[]');
            }
            return readdir(path);
        }) as never);
        try {
            await test.uploader().uploadEarlierDumps();
        } finally {
            spy.mockRestore();
        }
        expect(written).toBe(true);
        expect(readdirSync(kept)).toEqual([uuid(2)]);
    });

    it('sends nothing while it cannot read which dumps were sent, and keeps that record', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        const statePath = join(test.root, 'native-uploads.json');
        const saved = readFileSync(statePath);
        // A directory in its place: reading it fails, and not because it is missing.
        rmSync(statePath);
        mkdirSync(statePath);
        const uploader = test.uploader();
        await expect(uploader.keepEarlierReplays()).rejects.toThrow();
        await expect(uploader.uploadEarlierDumps()).rejects.toThrow();
        expect(test.posted).toHaveLength(1);

        rmSync(statePath, { recursive: true });
        writeFileSync(statePath, saved);
        // The same uploader reads it at its next pass, and finds the dump was sent.
        expect(await uploader.uploadEarlierDumps()).toBe(0);
        expect(test.posted).toHaveLength(1);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
    });

    it('leaves a dump for a later pass when it cannot check whether another instance sent it', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const uploader = test.uploader();
        expect(await uploader.keepEarlierReplays()).toBe(true);
        // Unreadable from here on: another instance may have recorded the dump as sent.
        const statePath = join(test.root, 'native-uploads.json');
        mkdirSync(statePath);
        expect(await uploader.uploadEarlierDumps()).toBe(0);
        expect(test.fetch).not.toHaveBeenCalled();
        rmSync(statePath, { recursive: true });
        expect(await uploader.uploadEarlierDumps()).toBe(1);
    });

    it.skipIf(process.platform === 'win32')(
        'with rateLimit, makes no attempt while the time of the last one cannot be read',
        async () => {
            const test = setup({ rateLimit: true });
            test.addDump(1, 60_000);
            expect(await test.uploader().uploadEarlierDumps()).toBe(1);
            test.addDump(2, 30_000);
            const statePath = join(test.root, 'native-uploads.json');
            chmodSync(statePath, 0);
            try {
                await expect(test.uploader().uploadEarlierDumps()).rejects.toThrow();
            } finally {
                chmodSync(statePath, 0o644);
            }
            expect(test.posted).toHaveLength(1);
            // Readable again and still within the hour: the limit holds, and the first dump
            // is still recorded as sent.
            expect(await test.uploader().uploadEarlierDumps()).toBe(0);
            expect(test.posted).toHaveLength(1);
            expect(test.state().reports[uuid(1)].status).toBe('sent');
            expect(test.state().reports[uuid(2)].status).toBe('skipped');
        },
    );

    /**
     * The first time the uploader writes its state to the temporary file, another instance
     * takes over the state lock, as it does when the holder stalls past the lock's limit,
     * saves `saved` and is gone. Returns a function that undoes it.
     */
    const takeOverStateLock = (root: string, saved: object) => {
        const statePath = join(root, 'native-uploads.json');
        const writeFile = fsPromises.writeFile.bind(fsPromises);
        let taken = false;
        const spy = vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (...args) => {
            await writeFile(...args);
            const path = String(args[0]);
            // The state's own temporary file, not the one a lock's token is written to.
            if (!taken && path === `${statePath}.${process.pid}.tmp`) {
                taken = true;
                writeFileSync(`${statePath}.lock`, '2147483646 another instance');
                writeFileSync(statePath, JSON.stringify(saved));
            }
        });
        return { restore: () => spy.mockRestore(), taken: () => taken };
    };

    it('does not write over what another instance saved after taking over its state lock', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const other = { status: 'sent', runs: 1, at: NOW };
        const takeover = takeOverStateLock(test.root, {
            version: 1,
            reports: { [uuid(9)]: other },
        });
        try {
            expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        } finally {
            takeover.restore();
        }
        expect(takeover.taken()).toBe(true);
        // The save that lost the lock was dropped; the next one merged with the other's.
        expect(test.state().reports[uuid(9)]).toEqual(other);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
    });

    it("removes the unsaved state of a holder whose state lock it takes over, so it can't be saved later", async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const statePath = join(test.root, 'native-uploads.json');
        // A holder that stalled after writing its state, before putting it in place.
        writeFileSync(`${statePath}.lock`, '2147483646 another instance');
        const unsaved = `${statePath}.2147483646.tmp`;
        writeFileSync(unsaved, JSON.stringify({ version: 1, reports: {} }));
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(existsSync(unsaved)).toBe(false);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
    });

    it('with rateLimit, makes no attempt when its state lock was taken over as it reserved one', async () => {
        const test = setup({ rateLimit: true });
        test.addDump(1, 60_000);
        // The other instance reserved its own attempt for this hour.
        const saved = { version: 1, reports: {}, lastAttemptAt: NOW - 1_000 };
        const takeover = takeOverStateLock(test.root, saved);
        try {
            expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        } finally {
            takeover.restore();
        }
        expect(takeover.taken()).toBe(true);
        expect(test.fetch).not.toHaveBeenCalled();
        expect(test.state()).toEqual(saved);
    });

    it('never has two instances hold a claim, though one stalls while it writes its own', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const claim = join(test.root, 'native-upload-claims', uuid(1));
        const other = randomUUID();
        test.live.add(test.mine).add(other);
        const first = test.uploader();
        const second = test.uploader(other);

        // The first instance stalls between creating the file its token goes in and writing
        // the token, as `writeFile` does the two.
        const writeFile = fsPromises.writeFile.bind(fsPromises);
        let created = '';
        let opened = (): void => undefined;
        let resume = (): void => undefined;
        const open = new Promise<void>((resolve) => (opened = resolve));
        const stalled = new Promise<void>((resolve) => (resume = resolve));
        const spy = vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (...args) => {
            if (created || !String(args[0]).startsWith(claim)) {
                return writeFile(...args);
            }
            created = String(args[0]);
            const handle = await fsPromises.open(created, 'wx');
            opened();
            await stalled;
            await handle.writeFile(args[1] as string);
            await handle.close();
        });
        // The second instance's upload waits until the first has gone on.
        const post = test.fetch.getMockImplementation()!;
        let release = (): void => undefined;
        const posting = new Promise<void>((resolve) => (release = resolve));
        test.fetch.mockImplementationOnce(async (url, init) => {
            await posting;
            return post(url, init);
        });
        try {
            const stalling = first.uploadEarlierDumps();
            await open;
            // Long enough ago for a lock that names no run to be taken over.
            const old = (Date.now() - NATIVE_UPLOAD_LIMITS.claimStaleMs - 60_000) / 1000;
            utimesSync(created, old, old);
            const sending = second.uploadEarlierDumps();
            await vi.waitFor(() => expect(test.fetch).toHaveBeenCalledTimes(1));
            resume();
            expect(await stalling).toBe(0);
            release();
            expect(await sending).toBe(1);
        } finally {
            spy.mockRestore();
        }
        expect(test.posted).toHaveLength(1);
        expect(existsSync(claim)).toBe(false);
    });

    it('takes a lock where files cannot be linked, by writing its token in place', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const spy = vi
            .spyOn(fsPromises, 'link')
            .mockRejectedValue(Object.assign(new Error('not supported'), { code: 'EPERM' }));
        try {
            expect(await test.uploader().uploadEarlierDumps()).toBe(1);
            expect(spy).toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
        expect(test.state().reports[uuid(1)].status).toBe('sent');
        expect(readdirSync(join(test.root, 'native-upload-claims'))).toEqual([]);
    });

    /** A lock taken `agoMs` ago by a process that is running, for the run `holder`. */
    const heldLock = (path: string, holder: string, agoMs: number) => {
        mkdirSync(dirname(path), { recursive: true });
        const token = `${process.pid} ${randomUUID()} ${holder}`;
        writeFileSync(path, token);
        const taken = (Date.now() - agoMs) / 1000;
        utimesSync(path, taken, taken);
        return token;
    };

    it('leaves a dump claimed by a run that is still going, however old the claim', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const holder = randomUUID();
        test.live.add(holder);
        const claim = join(test.root, 'native-upload-claims', uuid(1));
        const token = heldLock(claim, holder, NATIVE_UPLOAD_LIMITS.claimStaleMs + 60_000);
        // The holder may only have stalled: taking its claim would send the dump twice, and
        // its release would remove the claim of whoever took it.
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.fetch).not.toHaveBeenCalled();
        expect(readFileSync(claim, 'utf8')).toBe(token);

        // Once that run is over the claim goes by its age, as one that names no run does.
        test.live.delete(holder);
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
    });

    it('waits for a state lock held by a run that is still going, however old the lock', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const holder = randomUUID();
        test.live.add(holder);
        const lock = join(test.root, 'native-uploads.json.lock');
        const token = heldLock(lock, holder, NATIVE_UPLOAD_LIMITS.stateLockStaleMs + 60_000);
        const sending = test.uploader().uploadEarlierDumps();
        await new Promise((resolve) => setTimeout(resolve, 300));
        // Nothing is sent before the attempt is recorded, and recording it waits for the lock.
        expect(readFileSync(lock, 'utf8')).toBe(token);
        expect(test.fetch).not.toHaveBeenCalled();

        // The holder finishes its save and releases the lock.
        rmSync(lock);
        expect(await sending).toBe(1);
        expect(test.state().reports[uuid(1)].status).toBe('sent');
    });

    it('takes over a claim left by a process that is gone', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        mkdirSync(join(test.root, 'native-upload-claims'), { recursive: true });
        writeFileSync(join(test.root, 'native-upload-claims', uuid(1)), '2147483646');
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
    });

    it('sends the dump of a process that just went away with the current recording', async () => {
        const test = setup();
        test.addDump(1, 60_000);
        const uploader = test.uploader();
        test.advance(10_000);
        test.addDump(2, 2_000, 'completed', {}, test.mine);
        expect(await uploader.onProcessGone()).toBe(1);
        expect(test.posted).toHaveLength(1);
        expect(test.posted[0].files.upload_file_minidump).toBe(`${uuid(2)}.dmp`);
        expect(test.posted[0].files[REPLAY_FILE]).toBe('{"current":true}');
        expect(await uploader.onProcessGone()).toBe(0);
        expect(test.posted).toHaveLength(1);
    });

    it('sends a dump of this run written after the wall clock went back past the launch', async () => {
        const test = setup();
        const uploader = test.uploader();
        test.advance(-3_600_000);
        test.addDump(2, 2_000, 'completed', {}, test.mine);
        expect(await uploader.onProcessGone()).toBe(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe('{"current":true}');
    });

    it("holds back this run's dump, and keeps the run, until its files can be kept", async () => {
        const test = setup();
        const uploader = test.uploader();
        test.advance(10_000);
        test.addDump(2, 2_000, 'completed', {}, test.mine);
        // Where files are staged is taken by a file: nothing can be kept.
        writeFileSync(join(test.root, 'native-upload-replays.tmp'), '');
        expect(await uploader.onProcessGone()).toBe(0);
        expect(test.posted).toHaveLength(0);
        // A run that quits now keeps its directory for a later launch.
        expect(uploader.preserving).toBe(true);
        rmSync(join(test.root, 'native-upload-replays.tmp'));
        // The watcher's next scan sends it.
        const stop = uploader.watch();
        try {
            const deadline = Date.now() + 5_000;
            while (!test.posted.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        } finally {
            stop();
        }
        expect(test.posted).toHaveLength(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe('{"current":true}');
        expect(uploader.preserving).toBe(false);
    });

    it('sends a dump written during the run as soon as it appears', async () => {
        const test = setup();
        mkdirSync(join(test.database, 'completed'), { recursive: true });
        const uploader = test.uploader();
        const stop = uploader.watch();
        try {
            await new Promise((resolve) => setTimeout(resolve, 100));
            test.addDump(3, 0, 'completed', {}, test.mine);
            const deadline = Date.now() + 5_000;
            while (!test.posted.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        } finally {
            stop();
        }
        expect(test.posted).toHaveLength(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe('{"current":true}');
    });

    it('sends a dump written this run before the watcher started', async () => {
        const test = setup();
        const uploader = test.uploader();
        test.addDump(4, 0);
        const stop = uploader.watch();
        try {
            const deadline = Date.now() + 5_000;
            while (!test.posted.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        } finally {
            stop();
        }
        expect(test.posted.map((post) => post.files.upload_file_minidump)).toEqual([
            `${uuid(4)}.dmp`,
        ]);
    });

    it('with rateLimit, sends one dump an hour and skips the rest, as Crashpad does', async () => {
        const test = setup({ rateLimit: true });
        test.addDump(1, 60_000);
        test.addDump(2, 120_000);
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
        expect(test.state().reports[uuid(2)].status).toBe('skipped');
        test.advance(NATIVE_UPLOAD_LIMITS.rateLimitIntervalMs);
        test.addDump(3, 1_000);
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
    });

    it('with rateLimit, sends one dump an hour across two instances sharing the database', async () => {
        const test = setup({ rateLimit: true });
        test.addDump(1, 60_000);
        test.addDump(2, 120_000);
        const sent = await Promise.all([
            test.uploader().uploadEarlierDumps(),
            test.uploader(randomUUID()).uploadEarlierDumps(),
        ]);
        expect(sent[0] + sent[1]).toBe(1);
        expect(test.posted).toHaveLength(1);
    });

    it('with rateLimit, makes one attempt, without retries, and leaves the dump for later', async () => {
        const test = setup({ rateLimit: true });
        test.addDump(1, 60_000);
        test.responses.push(503, 200);
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.fetch).toHaveBeenCalledTimes(1);
        expect(test.state().reports[uuid(1)].status).toBe('trying');
    });

    it('stops looking for a dump that never appears', async () => {
        const test = setup();
        expect(await test.uploader().onProcessGone()).toBe(0);
        expect(test.fetch).not.toHaveBeenCalled();
    });

    it('tries a dump it could not open again later instead of giving it up', async () => {
        const test = setup();
        const path = test.addDump(1, 120_000);
        chmodSync(path, 0);
        try {
            expect(await test.uploader().uploadEarlierDumps()).toBe(0);
            expect(existsSync(join(test.root, 'native-uploads.json'))).toBe(false);
        } finally {
            chmodSync(path, 0o644);
        }
        expect(await test.uploader().uploadEarlierDumps()).toBe(1);
    });

    it("takes the files of this run's dump once, up to when it was written on the session clock", async () => {
        const test = setup();
        const uploader = test.uploader();
        const scan = () =>
            (uploader as unknown as { uploadNewDumps(): Promise<void> }).uploadNewDumps();
        const recorded = (text: string) => [
            { filename: REPLAY_FILE, data: new TextEncoder().encode(text) },
        ];
        test.currentAttachments
            .mockResolvedValueOnce(recorded('at the crash'))
            .mockResolvedValue(recorded('a minute later'));
        // The wall clock was set forward an hour before the crash: the session clock wasn't.
        test.shiftWall(3_600_000);
        test.advance(10_000);
        test.addDump(2, 2_000, 'completed', {}, test.mine);
        // Where files are staged is taken by a file: nothing can be kept.
        writeFileSync(join(test.root, 'native-upload-replays.tmp'), '');
        await scan();
        expect(test.posted).toHaveLength(0);
        // Written two seconds ago, less the second a dump is given to settle.
        expect(test.currentAttachments).toHaveBeenCalledWith(test.sessionNow() - 1_000);

        // The run goes on recording. A later pass keeps what the dump had, not what there is now.
        rmSync(join(test.root, 'native-upload-replays.tmp'));
        test.advance(60_000);
        await scan();
        expect(test.currentAttachments).toHaveBeenCalledTimes(1);
        expect(test.posted[0].files[REPLAY_FILE]).toBe('at the crash');
    });

    it(`holds the files of ${NATIVE_UPLOAD_LIMITS.heldSnapshots} dumps it could not keep, and leaves the next to a later launch`, async () => {
        const test = setup();
        const uploader = test.uploader();
        const scan = () =>
            (uploader as unknown as { uploadNewDumps(): Promise<void> }).uploadNewDumps();
        const count = NATIVE_UPLOAD_LIMITS.heldSnapshots + 1;
        test.advance(10_000);
        for (let n = 1; n <= count; n++) {
            test.addDump(n, 2_000 + n, 'completed', {}, test.mine);
        }
        writeFileSync(join(test.root, 'native-upload-replays.tmp'), '');
        await scan();
        expect(test.currentAttachments).toHaveBeenCalledTimes(count);
        rmSync(join(test.root, 'native-upload-replays.tmp'));
        await scan();
        // The last one seen has no files held, so it stays for a launch that reads the run's.
        expect(test.currentAttachments).toHaveBeenCalledTimes(count);
        expect(test.posted).toHaveLength(NATIVE_UPLOAD_LIMITS.heldSnapshots);
        expect(uploader.preserving).toBe(true);
    });

    it("holds back this run's dump when its files cannot be read, for a later launch to send with them", async () => {
        const test = setup({ replay: false });
        const crashed = test.uploader();
        const scan = () =>
            (crashed as unknown as { uploadNewDumps(): Promise<void> }).uploadNewDumps();
        test.advance(10_000);
        test.addDump(1, 2_000, 'completed', {}, test.mine);
        test.currentAttachments.mockRejectedValueOnce(new Error('cannot read the recording'));
        await scan();
        // Not sent without its files, on this pass or a later one, and the run stays.
        await scan();
        expect(test.posted).toHaveLength(0);
        expect(test.currentAttachments).toHaveBeenCalledTimes(1);
        expect(crashed.preserving).toBe(true);
        const cutoff = join(test.root, 'native-upload-cutoffs', uuid(1));
        expect(Number(readFileSync(cutoff, 'utf8'))).toBe(test.sessionNow() - 1_000);

        // A later launch reads the run's directory.
        writeJournal(test.journalDirectory(test.mine), NOW - 3_600_000);
        test.advance(600_000);
        expect(await test.uploader(randomUUID()).uploadEarlierDumps()).toBe(1);
        expect(messagesOf(test.posted[0].files[BREADCRUMBS_FILE])).toEqual(['step 1', 'step 2']);
    });

    it('goes by the time its run kept for a dump whose files that run could not keep', async () => {
        const test = setup({ replay: false });
        const crashed = test.uploader();
        test.advance(10_000);
        test.addDump(1, 2_000, 'completed', {}, test.mine);
        const writtenAt = test.sessionNow() - 2_000;
        writeFileSync(join(test.root, 'native-upload-replays.tmp'), '');
        await (crashed as unknown as { uploadNewDumps(): Promise<void> }).uploadNewDumps();
        const cutoff = join(test.root, 'native-upload-cutoffs', uuid(1));
        expect(Number(readFileSync(cutoff, 'utf8'))).toBe(test.sessionNow() - 1_000);

        // The run went on, and the wall clock was set back an hour: by the wall clock the dump
        // was written both before 'after the crash' and, an hour on, after it.
        const line = (seq: number, message: string, timeMs: number, clockOffsetMs: number) =>
            JSON.stringify({
                seq,
                timeMs,
                lastTimeMs: timeMs,
                repeat: 1,
                level: 'info',
                category: 'ui',
                message,
                clockAtMs: timeMs,
                clockOffsetMs,
            });
        const journal = test.journalDirectory(test.mine);
        mkdirSync(journal, { recursive: true });
        writeFileSync(
            join(journal, 'breadcrumbs-0.ndjson'),
            [
                JSON.stringify({
                    kind: 'header',
                    format: 'bugsplat-breadcrumbs-journal',
                    version: 1,
                    generation: 0,
                    sdkVersion: '1.2.3',
                    sessionStartMs: NOW,
                    clockAtMs: NOW,
                    clockOffsetMs: 0,
                }),
                line(1, 'before the crash', writtenAt - 1_000, 0),
                line(2, 'after the crash', writtenAt + 60_000, -3_600_000),
                '',
            ].join('\n'),
        );

        // A later launch, after that run is over, sends the dump with the run's breadcrumbs.
        rmSync(join(test.root, 'native-upload-replays.tmp'));
        test.advance(600_000);
        expect(await test.uploader(randomUUID()).uploadEarlierDumps()).toBe(1);
        expect(messagesOf(test.posted[0].files[BREADCRUMBS_FILE])).toEqual(['before the crash']);
        // The time is dropped with the dump's final state.
        expect(existsSync(cutoff)).toBe(false);

        // With no time kept, a time the wall clock showed twice is taken for the later one.
        const unseen = setup({ replay: false });
        unseen.advance(610_000);
        unseen.addDump(1, 602_000);
        const earlierJournal = unseen.journalDirectory(unseen.earlier);
        mkdirSync(earlierJournal, { recursive: true });
        writeFileSync(
            join(earlierJournal, 'breadcrumbs-0.ndjson'),
            readFileSync(join(journal, 'breadcrumbs-0.ndjson'), 'utf8'),
        );
        expect(await unseen.uploader().uploadEarlierDumps()).toBe(1);
        expect(messagesOf(unseen.posted[0].files[BREADCRUMBS_FILE])).toEqual([
            'before the crash',
            'after the crash',
        ]);
    });

    it('never sends a dump of this run once it is older than maxAgeMs', async () => {
        const test = setup();
        const uploader = test.uploader();
        test.advance(1_000);
        test.addDump(1, 0);
        test.advance(NATIVE_UPLOAD_LIMITS.maxAgeMs + 1_000);
        await (uploader as unknown as { uploadNewDumps(): Promise<void> }).uploadNewDumps();
        expect(test.fetch).not.toHaveBeenCalled();
        expect(test.state().reports[uuid(1)].status).toBe('skipped');
    });

    it('skips a dump it cannot read once it is old enough not to be in progress', async () => {
        const test = setup();
        const path = test.addDump(1, 120_000);
        writeFileSync(path, 'garbage');
        utimesSync(path, (NOW - 120_000) / 1000, (NOW - 120_000) / 1000);
        expect(await test.uploader().uploadEarlierDumps()).toBe(0);
        expect(test.state().reports[uuid(1)].status).toBe('skipped');
    });
});

describe('usesSdkNativeUpload', () => {
    const resolve = (options: Parameters<typeof resolveOptions>[0]) =>
        resolveOptions(options, { appName: 'a', appVersion: '1' });

    it('is on whenever breadcrumbs or replay is on, and says which files dumps carry', () => {
        // Both are off by default: Crashpad uploads, as without either feature.
        expect(usesSdkNativeUpload(resolve({ database: 'fred' }))).toBe(false);
        const crumbsOnly = resolve({ database: 'fred', breadcrumbs: true });
        expect(usesSdkNativeUpload(crumbsOnly)).toBe(true);
        expect(breadcrumbsOnNativeCrashes(crumbsOnly)).toBe(true);
        expect(replayOnNativeCrashes(crumbsOnly)).toBe(false);

        const replay = resolve({ database: 'fred', replay: true, breadcrumbs: true });
        expect(breadcrumbsOnNativeCrashes(replay)).toBe(true);
        expect(replayOnNativeCrashes(replay)).toBe(true);

        const replayWithoutCrumbs = resolve({ database: 'fred', replay: true, breadcrumbs: false });
        expect(usesSdkNativeUpload(replayWithoutCrumbs)).toBe(true);
        expect(breadcrumbsOnNativeCrashes(replayWithoutCrumbs)).toBe(false);
        expect(replayOnNativeCrashes(replayWithoutCrumbs)).toBe(true);

        expect(usesSdkNativeUpload(resolve({ database: 'fred', breadcrumbs: false }))).toBe(false);
        expect(
            usesSdkNativeUpload(resolve({ database: 'fred', breadcrumbs: { enabled: false } })),
        ).toBe(false);
    });

    const uses = (options: Parameters<typeof resolveOptions>[0]) =>
        usesSdkNativeUpload(resolveOptions(options, { appName: 'a', appVersion: '1' }));

    it('is on only with replay or breadcrumbs, native reporting and uploads all on', () => {
        expect(uses({ database: 'fred', replay: true })).toBe(true);
        expect(uses({ database: 'fred' })).toBe(false);
        expect(uses({ database: 'fred', breadcrumbs: true })).toBe(true);
        expect(uses({ database: 'fred', breadcrumbs: false })).toBe(false);
        expect(uses({ database: 'fred', replay: false, breadcrumbs: false })).toBe(false);
        expect(uses({ database: 'fred', replay: { intervalMs: 2000 } })).toBe(true);
        expect(uses({ database: 'fred', replay: true, native: false })).toBe(false);
        expect(uses({ database: 'fred', replay: true, native: { uploadToServer: false } })).toBe(
            false,
        );
        expect(uses({ database: '', replay: true })).toBe(false);
    });
});
