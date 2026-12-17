import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
    resolveBreadcrumbs,
    resolveOptions,
    type BugSplatElectronOptions,
    type PendingReport,
} from '../../src/main/options';
import {
    installMainUnresponsive,
    postPendingHang,
    wrapSyncDialogs,
    type MainUnresponsiveDeps,
    type WatchdogWorker,
} from '../../src/main/signals/main-unresponsive';
import {
    DEFAULT_HANG_SETTINGS,
    MAIN_HANG_REPORT_INTERVAL_MS,
    StallDetector,
    buildMainHangReport,
    chooseDelivery,
    hasAppCaller,
    parsePendingHang,
    pingIntervalFor,
    serializePendingHang,
    toMainHangError,
    type HangSession,
    type MainToWorker,
    type WatchdogConfig,
    type WatchdogFrame,
    type WorkerToMain,
} from '../../src/main/signals/main-watchdog';
import { createTestClient, postedExceptions } from '../helpers/client';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { BREADCRUMBS_FILE } from '../../src/main/breadcrumb-journal';
import { BreadcrumbRecorder, breadcrumbsDirectoryOf } from '../../src/main/breadcrumbs';
import { RunRegistry } from '../../src/main/runs';

/** The session a pending report was written by (what the worker saves next to the report). */
const savedSession = (overrides: Partial<HangSession> = {}): HangSession => ({
    database: 'fred',
    application: 'app',
    version: '1.0.0',
    identity: {
        seq: 3,
        appKey: 'old-key',
        user: 'Old User',
        email: 'old@bugsplat.com',
        description: '',
        notes: '',
        attributes: { plan: 'old' },
    },
    ...overrides,
});

const config = { thresholdMs: 5000, intervalMs: 1000, reportIntervalMs: 60_000, debugging: false };

/** Drive the detector the way the worker does: one tick per interval, main answering or not. */
function run(detector: StallDetector, from: number, to: number, answer: boolean) {
    const stalls: number[] = [];
    for (let now = from; now <= to; now += config.intervalMs) {
        const { ping, stall } = detector.tick(now);
        if (ping !== undefined && answer) {
            detector.pong(ping, now + 1, false);
        }
        if (stall) {
            stalls.push(stall.durationMs);
        }
    }
    return stalls;
}

describe('StallDetector', () => {
    it('does not report while main answers', () => {
        const detector = new StallDetector(config, 0);
        expect(run(detector, 0, 60_000, true)).toEqual([]);
    });

    it('declares a stall once the threshold passes, and only once per stall', () => {
        const detector = new StallDetector(config, 0);
        expect(detector.tick(1000)).toEqual({ ping: 1 });
        expect(run(detector, 2000, 5000, false)).toEqual([]);
        expect(detector.tick(6000)).toEqual({ stall: { startedAt: 1000, durationMs: 5000 } });
        expect(detector.stalled).toBe(true);
        expect(run(detector, 7000, 30_000, false)).toEqual([]);
        expect(detector.pong(1, 31_000, false)).toEqual({ endedStallMs: 30_000 });
        expect(detector.stalled).toBe(false);
        // A new stall after recovery is detected again.
        expect(detector.tick(32_000)).toEqual({ ping: 2 });
        expect(run(detector, 33_000, 37_000, false)).toEqual([5000]);
    });

    it('ignores stale pongs and pongs without a stall', () => {
        const detector = new StallDetector(config, 0);
        detector.tick(1000);
        expect(detector.pong(99, 1500, false)).toEqual({});
        expect(detector.pong(1, 1500, false)).toEqual({});
    });

    it('treats time in a synchronous dialog as waiting on the user, not a hang', () => {
        const detector = new StallDetector(config, 0);
        detector.tick(1000);
        detector.modal(1);
        expect(run(detector, 2000, 20_000, false)).toEqual([]);
        detector.modal(-1);
        // Measured afresh from the dialog closing.
        expect(run(detector, 21_000, 25_000, false)).toEqual([]);
        expect(run(detector, 26_000, 26_000, false)).toEqual([5000]);
    });

    it('stays quiet while a debugger is listening', () => {
        const detector = new StallDetector(config, 0);
        const { ping } = detector.tick(1000);
        detector.pong(ping!, 1001, true);
        expect(run(detector, 2000, 20_000, false)).toEqual([]);
        // Including before main first answered, when started with --inspect.
        const atStartup = new StallDetector({ ...config, debugging: true }, 0);
        expect(run(atStartup, 1000, 20_000, false)).toEqual([]);
    });

    it('starts over when the worker itself did not run (system sleep)', () => {
        const detector = new StallDetector(config, 0);
        detector.tick(1000);
        // Next tick an hour later: the outstanding ping says nothing about main.
        expect(detector.tick(3_601_000)).toEqual({ ping: 2 });
        expect(run(detector, 3_602_000, 3_605_000, false)).toEqual([]);
    });

    it('rate limits reports', () => {
        const detector = new StallDetector(config, 0);
        expect(detector.canReport(0)).toBe(true);
        detector.markReported(10_000);
        expect(detector.canReport(10_000 + MAIN_HANG_REPORT_INTERVAL_MS - 1)).toBe(false);
        expect(detector.canReport(10_000 + MAIN_HANG_REPORT_INTERVAL_MS)).toBe(true);
    });
});

describe('stack helpers', () => {
    const frame = (functionName: string, url: string): WatchdogFrame => ({
        functionName,
        url,
        line: 3,
        column: 7,
    });

    it('pings five times per threshold, between 100 ms and 1 s', () => {
        expect(pingIntervalFor(5000)).toBe(1000);
        expect(pingIntervalFor(2000)).toBe(400);
        expect(pingIntervalFor(100)).toBe(100);
    });

    it('accepts a stack taken on resume only when app code called the top frame', () => {
        expect(
            hasAppCaller([
                frame('getStderr', 'node:internal/x'),
                frame('execSync', 'node:child_process'),
                frame('loadSettings', 'file:///app/main.js'),
            ]),
        ).toBe(true);
        // Whatever ran first after a native call returned to the event loop.
        expect(
            hasAppCaller([frame('onPing', 'file:///app/main.js'), frame('emit', 'node:events')]),
        ).toBe(false);
        expect(hasAppCaller([])).toBe(false);
    });

    it('builds a grouped error from the frames, or a status frame without them', () => {
        const report = buildMainHangReport(6234, 'collected', [
            frame('busyLoop', 'file:///app/main.js'),
            frame('', 'file:///app/main.js'),
        ]);
        expect(report).toEqual({
            message: 'Main process unresponsive for 6.2s',
            stack:
                'MainProcessUnresponsive: Main process unresponsive for 6.2s\n' +
                '    at busyLoop (file:///app/main.js:3:7)\n' +
                '    at file:///app/main.js:3:7',
            stallMs: 6234,
            stackStatus: 'collected',
        });
        const error = toMainHangError(report);
        expect(error.name).toBe('MainProcessUnresponsive');
        expect(error.stack).toBe(report.stack);

        expect(buildMainHangReport(8000, 'timeout', undefined).stack).toBe(
            'MainProcessUnresponsive: Main process unresponsive for 8s\n' +
                '    at mainUnresponsive.timeout (electron)',
        );
    });
});

describe('resolveOptions experimentalMainProcessHangs', () => {
    const defaults = { appName: 'a', appVersion: '1' };

    it('is off unless the app opts in', () => {
        const resolve = (value?: boolean) =>
            resolveOptions({ database: 'd', experimentalMainProcessHangs: value }, defaults)
                .experimentalMainProcessHangs;
        expect(resolve()).toBe(false);
        expect(resolve(false)).toBe(false);
        expect(resolve(true)).toBe(true);
        expect(DEFAULT_HANG_SETTINGS).toEqual({
            thresholdMs: 5000,
            stackTimeoutMs: 3000,
            reportWithoutStack: false,
        });
    });
});

describe('delivery and the pending file', () => {
    it('hands to main when it recovered, else posts from the worker only when allowed', () => {
        expect(chooseDelivery(true, true)).toBe('main');
        expect(chooseDelivery(true, false)).toBe('main');
        expect(chooseDelivery(false, true)).toBe('watchdog');
        expect(chooseDelivery(false, false)).toBe('pending');
    });

    it('round-trips a report and rejects anything else', () => {
        const report = buildMainHangReport(6000, 'collected', [
            { functionName: 'spin', url: 'file:///app/main.js', line: 1, column: 1 },
        ]);
        const session = savedSession();
        expect(parsePendingHang(serializePendingHang(report, session))).toEqual({
            report,
            session,
        });
        const timed = savedSession({ sessionMs: 1_800_000_000_123 });
        expect(parsePendingHang(serializePendingHang(report, timed))?.session).toEqual(timed);
        // The session is required: without it the report could be filed under the wrong release.
        expect(parsePendingHang(JSON.stringify({ format: 1, report }))).toBeNull();
        expect(
            parsePendingHang(serializePendingHang(report, savedSession({ database: '' }))),
        ).toBeNull();
        expect(parsePendingHang('not json')).toBeNull();
        expect(parsePendingHang('{"format":2,"report":{}}')).toBeNull();
        expect(
            parsePendingHang(JSON.stringify({ format: 1, report: { message: 'x' } })),
        ).toBeNull();
    });
});

describe('wrapSyncDialogs', () => {
    it('signals around sync dialogs, keeps this/args/return and restores the originals', () => {
        const notify = vi.fn();
        const showOpenDialog = vi.fn();
        const dialog = {
            name: 'dialog',
            showMessageBoxSync: vi.fn(function (this: { name: string }, options: unknown) {
                return `${this.name}:${JSON.stringify(options)}`;
            }),
            showErrorBox: vi.fn(() => {
                throw new Error('boom');
            }),
            showOpenDialog,
        };
        const originalBox = dialog.showMessageBoxSync;
        const restore = wrapSyncDialogs(dialog, notify);
        expect(dialog.showMessageBoxSync({ message: 'hi' })).toBe('dialog:{"message":"hi"}');
        expect(notify.mock.calls).toEqual([[1], [-1]]);
        expect(() => dialog.showErrorBox()).toThrow('boom');
        expect(notify.mock.calls).toEqual([[1], [-1], [1], [-1]]);
        // Async dialogs are left alone.
        expect(dialog.showOpenDialog).toBe(showOpenDialog);
        restore();
        expect(dialog.showMessageBoxSync).toBe(originalBox);
    });

    it('does not undo a later replacement, and tolerates a missing dialog module', () => {
        const dialog: Record<string, unknown> = { showMessageBoxSync: () => 0 };
        const restore = wrapSyncDialogs(dialog, vi.fn());
        const replacement = () => 1;
        dialog.showMessageBoxSync = replacement;
        restore();
        expect(dialog.showMessageBoxSync).toBe(replacement);
        expect(() => wrapSyncDialogs(undefined, vi.fn())()).not.toThrow();
    });
});

class FakeWorker extends EventEmitter implements WatchdogWorker {
    sent: MainToWorker[] = [];
    /** 'message' listeners attached when unref() ran (adding one later refs the port again). */
    listenersAtUnref = -1;
    unref = vi.fn(() => {
        this.listenersAtUnref = this.listenerCount('message');
    });
    terminate = vi.fn(async () => 0);
    postMessage(message: MainToWorker): void {
        this.sent.push(message);
    }
    fromWorker(message: WorkerToMain): void {
        this.emit('message', message);
    }
}

function setup(
    overrides: Partial<MainUnresponsiveDeps> = {},
    clientOptions: Partial<BugSplatElectronOptions> = {},
) {
    const test = createTestClient({ database: 'fred', ...clientOptions });
    const pendingPath = join(mkdtempSync(join(tmpdir(), 'bugsplat-hang-')), 'pending.json');
    const worker = new FakeWorker();
    const app = new EventEmitter();
    const dialog = { showMessageBoxSync: vi.fn(() => 0) };
    const createWorker = vi.fn((_source: string, _config: WatchdogConfig) => worker);
    let debugging = false;
    const stop = installMainUnresponsive(test.client, test.client.logger, {
        source: 'worker source',
        createWorker,
        isDebugging: () => debugging,
        app: app as never,
        dialog,
        pendingPath,
        ...overrides,
    });
    return {
        ...test,
        pendingPath,
        worker,
        app,
        dialog,
        createWorker,
        stop,
        setDebugging: (value: boolean) => (debugging = value),
    };
}

describe('installMainUnresponsive', () => {
    it('starts an unref’d worker with the identity and reporting config', () => {
        const { createWorker, worker } = setup();
        expect(worker.unref).toHaveBeenCalled();
        expect(worker.listenersAtUnref).toBe(1);
        const [source, workerConfig] = createWorker.mock.calls[0];
        expect(source).toBe('worker source');
        expect(workerConfig).toMatchObject({
            thresholdMs: 5000,
            intervalMs: 1000,
            stackTimeoutMs: 3000,
            reportWithoutStack: false,
            reportIntervalMs: MAIN_HANG_REPORT_INTERVAL_MS,
            database: 'fred',
            application: 'app',
            version: '1.0.0',
            sdkVersion: '0.0.0-test',
            debugging: false,
            workerMayPost: true,
        });
        expect(workerConfig.pendingPath).toMatch(/pending\.json$/);
    });

    it('never lets the worker post when beforePost or a custom transport is set', () => {
        const config = (options: Partial<BugSplatElectronOptions>) =>
            setup({}, options).createWorker.mock.calls[0][1];
        expect(config({ beforePost: (report) => report }).workerMayPost).toBe(false);
        expect(config({ transport: 'net' }).workerMayPost).toBe(false);
        expect(config({ transport: async () => new Response() }).workerMayPost).toBe(false);
        expect(config({ transport: 'node' }).workerMayPost).toBe(true);
    });

    it('posts a pending report through beforePost when main recovers late, then deletes it', async () => {
        const beforePost = vi.fn((report: PendingReport) => ({
            ...report,
            options: {
                ...report.options,
                attributes: { ...report.options.attributes, scrubbed: 'yes' },
            },
        }));
        const { worker, lastBody, pendingPath } = setup({}, { beforePost });
        writeFileSync(
            pendingPath,
            serializePendingHang(
                buildMainHangReport(9000, 'collected', [
                    { functionName: 'spin', url: 'file:///app/main.js', line: 4, column: 2 },
                ]),
                savedSession(),
            ),
        );
        worker.fromWorker({ type: 'pending' });
        // Claimed (renamed) first, posted, then the claimed copy is deleted.
        await vi.waitFor(() => expect(readdirSync(dirname(pendingPath))).toEqual([]));
        expect(beforePost).toHaveBeenCalledTimes(1);
        expect(postedExceptions(lastBody())[0].stack).toContain(
            'at spin (file:///app/main.js:4:2)',
        );
        expect(JSON.parse(String(lastBody().get('attributes')))).toMatchObject({
            'bugsplat.origin': 'main.unresponsive',
            'bugsplat.postedFrom': 'pending',
            'bugsplat.stallMs': '9000',
            scrubbed: 'yes',
        });
    });

    it('answers pings, telling the worker when a debugger is listening', () => {
        const { worker, setDebugging } = setup();
        worker.fromWorker({ type: 'ping', seq: 1 });
        setDebugging(true);
        worker.fromWorker({ type: 'ping', seq: 2 });
        expect(worker.sent).toEqual([
            { type: 'pong', seq: 1, debugging: false },
            { type: 'pong', seq: 2, debugging: true },
        ]);
    });

    it('posts a report handed back by the worker as a main-process crash', async () => {
        const { worker, lastBody } = setup();
        worker.fromWorker({
            type: 'report',
            report: buildMainHangReport(7000, 'collected-on-resume', [
                { functionName: 'readSettings', url: 'file:///app/main.js', line: 1, column: 2 },
            ]),
        });
        await vi.waitFor(() => expect(() => lastBody()).not.toThrow());
        const [exception] = postedExceptions(lastBody());
        expect(exception.type).toBe('MainProcessUnresponsive');
        expect(exception.stack).toContain('at readSettings (file:///app/main.js:1:2)');
        expect(JSON.parse(String(lastBody().get('attributes')))).toMatchObject({
            'bugsplat.origin': 'main.unresponsive',
            'bugsplat.processType': 'browser',
            'bugsplat.reason': 'unresponsive',
            'bugsplat.stackStatus': 'collected-on-resume',
            'bugsplat.stallMs': '7000',
            'bugsplat.postedFrom': 'main',
        });
    });

    it('forwards worker logs and identity changes', () => {
        const { worker, client, logger } = setup();
        worker.fromWorker({ type: 'log', level: 'warn', message: 'no inspector' });
        expect(logger.warn).toHaveBeenCalledWith('[bugsplat]', 'no inspector');
        client.setUser('Fred');
        expect(worker.sent.at(-1)).toMatchObject({ type: 'identity', identity: { user: 'Fred' } });
    });

    it('tells the worker about sync dialogs', () => {
        const { worker, dialog } = setup();
        dialog.showMessageBoxSync();
        expect(worker.sent).toEqual([
            { type: 'modal', delta: 1 },
            { type: 'modal', delta: -1 },
        ]);
    });

    it('stops at will-quit: terminates the worker and restores the dialogs', () => {
        const { worker, app, dialog } = setup();
        const wrapped = dialog.showMessageBoxSync;
        app.emit('will-quit');
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(dialog.showMessageBoxSync).not.toBe(wrapped);
        worker.fromWorker({ type: 'ping', seq: 1 });
        expect(worker.sent).toEqual([]);
        expect(app.listenerCount('will-quit')).toBe(0);
    });

    it('returns a disposer that stops once', () => {
        const { worker, stop } = setup();
        stop();
        stop();
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('does nothing without a database, and warns when the worker is missing or fails', () => {
        expect(setup({}, { database: '' }).createWorker).not.toHaveBeenCalled();

        const missing = setup({ source: '' });
        expect(missing.createWorker).not.toHaveBeenCalled();
        expect(missing.logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('not bundled'),
        );

        const failing = setup({
            createWorker: () => {
                throw new Error('no workers here');
            },
        });
        expect(failing.logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('cannot start a worker'),
            expect.any(Error),
        );
    });
});

describe('postPendingHang (next launch)', () => {
    const pendingFile = (contents?: string) => {
        const path = join(mkdtempSync(join(tmpdir(), 'bugsplat-hang-')), 'pending-main-hang.json');
        if (contents !== undefined) {
            writeFileSync(path, contents);
        }
        return path;
    };
    const hang = (session = savedSession()) =>
        serializePendingHang(buildMainHangReport(12_000, 'timeout', []), session);
    const field = (body: FormData, name: string) => String(body.get(name));

    it("posts the report left by a killed run under that run's identity, then deletes the file", async () => {
        const beforePost = vi.fn((report: PendingReport) => report);
        const { client, lastBody, fetchSpy, store } = createTestClient({ beforePost });
        store.apply({ appKey: 'new-key', user: 'New User', attributes: { plan: 'new' } });
        const path = pendingFile(hang());
        expect(await postPendingHang(client, path, 'next-launch', client.logger)).toBe(1);
        expect(existsSync(path)).toBe(false);
        // beforePost and the transport (the client's fetch) still apply.
        expect(beforePost).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const body = lastBody();
        expect(field(body, 'appKey')).toBe('old-key');
        expect(field(body, 'user')).toBe('Old User');
        expect(field(body, 'email')).toBe('old@bugsplat.com');
        expect(JSON.parse(field(body, 'attributes'))).toMatchObject({
            plan: 'old',
            'bugsplat.postedFrom': 'next-launch',
            'bugsplat.stackStatus': 'timeout',
        });
    });

    describe("with the hung run's breadcrumbs (replay off)", () => {
        /** A run directory for this launch, and a hung run's journal beside it. */
        /** `wallAheadMs`: the journal saw the wall clock this far ahead of the session clock. */
        const runsWithHungJournal = (wallAheadMs?: number) => {
            const root = mkdtempSync(join(tmpdir(), 'bugsplat-runs-'));
            const runs = new RunRegistry({
                root,
                logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
                runId: randomUUID(),
                liveness: { acquire: () => () => undefined, isLive: () => false },
            });
            runs.claim();
            const hungRun = randomUUID();
            const journal = breadcrumbsDirectoryOf(runs.directoryOf(hungRun));
            mkdirSync(journal, { recursive: true });
            const entry = (seq: number, message: string, timeMs: number) =>
                JSON.stringify({
                    kind: 'breadcrumb',
                    seq,
                    timeMs,
                    lastTimeMs: timeMs,
                    repeat: 1,
                    level: 'info',
                    category: 'ui',
                    message,
                });
            const now = Date.now();
            writeFileSync(
                join(journal, 'breadcrumbs-0.ndjson'),
                [
                    JSON.stringify({
                        kind: 'header',
                        format: 'bugsplat-breadcrumbs-journal',
                        version: 1,
                        generation: 0,
                        sdkVersion: '1.2.3',
                        sessionStartMs: now - 600_000,
                        ...(wallAheadMs === undefined
                            ? {}
                            : { clockAtMs: now - 600_000, clockOffsetMs: wallAheadMs }),
                    }),
                    entry(1, 'before the hang', now - 60_000),
                    entry(2, 'after the hang was saved', now + 60_000),
                    '',
                ].join('\n'),
            );
            return { runs, hungRun, now };
        };
        const breadcrumbMessages = async (body: FormData) => {
            const file = body.get(BREADCRUMBS_FILE) as Blob | null;
            if (!file) {
                return null;
            }
            return (await file.text())
                .trim()
                .split('\n')
                .slice(1)
                .map((line) => (JSON.parse(line) as { message: string }).message);
        };

        it("attaches only the saved run's entries up to the hang, never this run's", async () => {
            const { client, lastBody } = createTestClient();
            const { runs, hungRun } = runsWithHungJournal();
            const current = new BreadcrumbRecorder();
            current.configure(resolveBreadcrumbs(true), {
                sdkVersion: '1.2.3',
                logger: client.logger,
                directory: breadcrumbsDirectoryOf(runs.directory),
            });
            current.add('breadcrumb', 'this run');
            client.runs = runs;
            client.breadcrumbs = current;
            const path = pendingFile(hang(savedSession({ replayRunId: hungRun })));
            expect(await postPendingHang(client, path, 'next-launch', client.logger)).toBe(1);
            expect(await breadcrumbMessages(lastBody())).toEqual(['before the hang']);
        });

        it('cuts at the session time saved with the report, on the journal clock', async () => {
            const { client, lastBody } = createTestClient();
            // The wall clock ran an hour ahead of the session clock: a wall-clock cutoff would
            // be mapped an hour back and keep nothing.
            const { runs, hungRun, now } = runsWithHungJournal(3_600_000);
            const current = new BreadcrumbRecorder();
            current.configure(resolveBreadcrumbs(true), {
                sdkVersion: '1.2.3',
                logger: client.logger,
                directory: breadcrumbsDirectoryOf(runs.directory),
            });
            client.runs = runs;
            client.breadcrumbs = current;
            const path = pendingFile(hang(savedSession({ replayRunId: hungRun, sessionMs: now })));
            expect(await postPendingHang(client, path, 'next-launch', client.logger)).toBe(1);
            expect(await breadcrumbMessages(lastBody())).toEqual(['before the hang']);
        });

        it('attaches none when breadcrumbs are off', async () => {
            const { client, lastBody } = createTestClient();
            const { runs, hungRun } = runsWithHungJournal();
            client.runs = runs;
            client.breadcrumbs = null;
            const path = pendingFile(hang(savedSession({ replayRunId: hungRun })));
            expect(await postPendingHang(client, path, 'next-launch', client.logger)).toBe(1);
            expect(await breadcrumbMessages(lastBody())).toBeNull();
        });
    });

    it('replaces the current identity with the saved one: no fallback, no leftovers, notes kept', async () => {
        const { client, lastBody, store } = createTestClient();
        store.apply({
            appKey: 'new-key',
            user: 'New User',
            email: 'new@bugsplat.com',
            attributes: { plan: 'new', session: 'current-only' },
        });
        const anonymous = savedSession({
            identity: {
                seq: 1,
                appKey: '',
                user: '',
                email: '',
                description: '',
                notes: 'saved notes',
                attributes: { plan: 'old' },
            },
        });
        await postPendingHang(client, pendingFile(hang(anonymous)), 'next-launch', client.logger);
        const body = lastBody();
        expect(field(body, 'appKey')).toBe('');
        expect(field(body, 'user')).toBe('');
        expect(field(body, 'email')).toBe('');
        const attributes = JSON.parse(field(body, 'attributes')) as Record<string, string>;
        expect(attributes).toMatchObject({ plan: 'old', notes: 'saved notes' });
        expect(attributes.session).toBeUndefined();
    });

    it('uses the saved version when the app was updated between launches', async () => {
        const { client, lastBody } = createTestClient({ version: '2.0.0' });
        const path = pendingFile(hang(savedSession({ version: '1.0.0' })));
        await postPendingHang(client, path, 'next-launch', client.logger);
        expect(field(lastBody(), 'appVersion')).toBe('1.0.0');
        expect(field(lastBody(), 'appName')).toBe('app');
    });

    it('posts to the saved database and application even when the app now uses others', async () => {
        const { client, lastBody, lastUrl } = createTestClient({
            database: 'newdb',
            application: 'new-app',
        });
        const path = pendingFile(
            hang(savedSession({ database: 'olddb', application: 'old-app', version: '0.9.0' })),
        );
        expect(await postPendingHang(client, path, 'next-launch', client.logger)).toBe(1);
        expect(field(lastBody(), 'database')).toBe('olddb');
        expect(field(lastBody(), 'appName')).toBe('old-app');
        expect(field(lastBody(), 'appVersion')).toBe('0.9.0');
        if (!process.env.BUGSPLAT_CRASH_POST_URL) {
            expect(lastUrl()).toContain('olddb.bugsplat.com');
        }
    });

    it('never deletes a newer report the watchdog writes while one is being posted', async () => {
        let path = '';
        const { client } = createTestClient({
            beforePost: (report) => {
                writeFileSync(path, hang(savedSession({ version: 'newer' })));
                return report;
            },
        });
        path = pendingFile(hang());
        expect(await postPendingHang(client, path, 'pending', client.logger)).toBe(1);
        expect(parsePendingHang(readFileSync(path, 'utf8'))?.session.version).toBe('newer');
    });

    it('at the next launch, also posts a report a killed run had claimed but not finished', async () => {
        const { client, fetchSpy } = createTestClient();
        const path = pendingFile(hang());
        const inFlight = path.replace(/\.json$/, '.99-1-1.claimed.json');
        writeFileSync(inFlight, hang());
        expect(await postPendingHang(client, path, 'next-launch', client.logger)).toBe(2);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(readdirSync(dirname(path))).toEqual([]);
    });

    it('does nothing without a file, and drops an unreadable one with a warning', async () => {
        const { client, fetchSpy, logger } = createTestClient();
        expect(await postPendingHang(client, pendingFile(), 'next-launch', client.logger)).toBe(0);
        expect(await postPendingHang(client, '', 'next-launch', client.logger)).toBe(0);
        const broken = pendingFile('{"format":1}');
        expect(await postPendingHang(client, broken, 'next-launch', client.logger)).toBe(0);
        expect(readdirSync(dirname(broken))).toEqual([]);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('unreadable'),
        );
    });
});
