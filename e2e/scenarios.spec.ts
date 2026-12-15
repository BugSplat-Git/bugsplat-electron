import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    electronMajor,
    electronVersion,
    exampleAddon,
    exampleMain,
    launchExample,
    type LaunchOptions,
    type RunningApp,
} from './launch';
import { startCaptureServer, type CaptureServer, type CapturedRequest } from './servers';

const attrs = (request: CapturedRequest): Record<string, string> =>
    JSON.parse(request.fields.attributes ?? '{}') as Record<string, string>;
const isFeedback = (request: CapturedRequest): boolean => 'title' in request.fields;
const isCrash = (request: CapturedRequest): boolean => !isFeedback(request);
/** One entry of the `exceptions` chain: the posted error first, each linked error after it. */
interface PostedException {
    parentId: number | null;
    source: string | null;
    type: string;
    message: string;
    stack?: string;
}
const exceptions = (request: CapturedRequest): PostedException[] =>
    (
        JSON.parse(request.fields.exceptions ?? '{"exceptions":[]}') as {
            exceptions: PostedException[];
        }
    ).exceptions;
/** The posted error's own stack. */
const callstack = (request: CapturedRequest): string => exceptions(request)[0]?.stack ?? '';
/** Crashpad names the process type `process_type` on recent Electron and `ptype` on older Linux builds. */
const processType = (request: CapturedRequest): string | undefined =>
    request.fields.process_type ?? request.fields.ptype;
/** Electron < 42 on Linux uploads no process-type field at all; only assert when one is present or expected. */
const expectProcessType = (crash: CapturedRequest, expected: string): void => {
    const type = processType(crash);
    if (type === undefined && electronMajor < 42) {
        return;
    }
    expect(type, fieldsOf(crash)).toBe(expected);
};
/** Assertion message listing what actually arrived (helps diagnose older Electron/Linux uploads). */
const fieldsOf = (request: CapturedRequest): string =>
    `received fields: ${Object.keys(request.fields).sort().join(', ')}`;

describe('@bugsplat/electron end-to-end (example app)', () => {
    let crashpad: CaptureServer;
    let js: CaptureServer;
    let app: RunningApp | null = null;

    beforeEach(async () => {
        expect(
            existsSync(exampleMain),
            'example must be built (npm run build && npm run build:example)',
        ).toBe(true);
        crashpad = await startCaptureServer('crashpad');
        js = await startCaptureServer('js');
    });

    afterEach(async (context) => {
        app?.save(context.task.name);
        await app?.kill();
        app = null;
        await crashpad.close();
        await js.close();
    });

    const launch = (scenario: string, extra: Partial<LaunchOptions> = {}): RunningApp => {
        app = launchExample({ scenario, submitUrl: crashpad.url, jsUrl: js.url, ...extra });
        return app;
    };

    // Electron < 42 on Linux was observed to omit identity crash keys set at startup from native
    // reports (keys added later arrive). Verified on 42+, so the floor job only checks the rest.
    const nativeIdentityKnownGap = process.platform === 'linux' && electronMajor < 42;

    const expectIdentity = (fields: Record<string, string>, native: boolean): void => {
        if (native && nativeIdentityKnownGap) {
            return;
        }
        if (native) {
            expect(fields.product).toBe('bugsplat-electron-example');
            expect(fields.version).toBe('1.0.0');
            expect(fields.key).toBe('example-key');
            expect(fields.email).toBe('fred@bugsplat.com');
            expect(fields.comments).toBe('BugSplat example app');
            expect(fields.user).toBe('Fred');
            expect(fields.channel).toBe('e2e');
            expect(fields['bugsplat.sdk']).toMatch(/^@bugsplat\/electron\//);
        } else {
            expect(fields.appName).toBe('bugsplat-electron-example');
            expect(fields.appVersion).toBe('1.0.0');
            expect(fields.appKey).toBe('example-key');
            expect(fields.email).toBe('fred@bugsplat.com');
            expect(fields.user).toBe('Fred');
            expect(fields.description).toBe('BugSplat example app');
        }
    };

    it('main-throw: uncaught exception in main is posted, then the app exits', async () => {
        const running = launch('main-throw');
        const report = await js.waitFor(isCrash);
        expectIdentity(report.fields, false);
        expect(callstack(report)).toContain('main-throw');
        expect(callstack(report)).toContain('crasher.js');
        expect(attrs(report)).toMatchObject({
            'bugsplat.origin': 'main.uncaughtException',
            'bugsplat.processType': 'browser',
            channel: 'e2e',
        });
        expect(attrs(report)['bugsplat.sdk']).toMatch(/^@bugsplat\/electron\//);
        expect(report.files['attachment.txt']?.size).toBeGreaterThan(0);
        expect(await running.exited).toBe(1);
        await crashpad.expectNone();
    });

    it('main-reject: unhandled rejection in main is posted', async () => {
        const running = launch('main-reject');
        const report = await js.waitFor(isCrash);
        expect(callstack(report)).toContain('main-reject');
        expect(attrs(report)['bugsplat.origin']).toBe('main.unhandledRejection');
        expect(await running.exited).toBe(1);
    });

    it('main-post: manual post from main carries per-call attributes', async () => {
        launch('main-post');
        const report = await js.waitFor(isCrash);
        expect(callstack(report)).toContain('manual post from main');
        expect(attrs(report)).toMatchObject({ 'bugsplat.origin': 'main.manual', manual: 'true' });
    });

    it('main-post-cause: a post with Error.cause carries the chain', async () => {
        launch('main-post-cause');
        const report = await js.waitFor(isCrash);
        expect(callstack(report)).toContain('loadUserSettings');
        expect(attrs(report)).toMatchObject({ 'bugsplat.origin': 'main.manual', manual: 'true' });
        const [root, linked] = exceptions(report);
        expect(root.message).toBe('Failed to load user settings');
        expect(linked).toMatchObject({ parentId: 0, source: 'cause', type: 'SyntaxError' });
        expect(linked.stack).toContain('loadUserSettings');
    });

    it('renderer-throw: uncaught exception in a sandboxed renderer travels over IPC', async () => {
        launch('renderer-throw');
        const report = await js.waitFor(isCrash);
        expectIdentity(report.fields, false);
        expect(callstack(report)).toContain('renderer-throw');
        expect(callstack(report)).toContain('renderer.js');
        expect(attrs(report)).toMatchObject({
            'bugsplat.origin': 'renderer.error',
            'bugsplat.processType': 'renderer',
            'bugsplat.capture': 'renderer',
            page: 'index',
        });
        expect(attrs(report)['bugsplat.url']).toMatch(/^app:\/\//);
        await crashpad.expectNone();
    });

    it('renderer-reject: unhandled rejection in the renderer', async () => {
        launch('renderer-reject');
        const report = await js.waitFor(isCrash);
        expect(callstack(report)).toContain('renderer-reject');
        expect(attrs(report)['bugsplat.origin']).toBe('renderer.unhandledrejection');
    });

    it('renderer-post + renderer-post-cause + renderer-feedback: manual posts from the page', async () => {
        launch('renderer-post');
        const report = await js.waitFor(isCrash);
        expect(attrs(report)).toMatchObject({
            'bugsplat.origin': 'renderer.manual',
            manual: 'true',
        });
        await app?.kill();

        // The server keeps every request, and waitFor matches ones that already arrived, so
        // only accept a report posted after the first launch.
        const postedBefore = js.requests.length;
        launch('renderer-post-cause');
        const chained = await js.waitFor(
            (request) => isCrash(request) && js.requests.indexOf(request) >= postedBefore,
        );
        expect(attrs(chained)).toMatchObject({
            'bugsplat.origin': 'renderer.manual',
            manual: 'true',
        });
        const [root, linked] = exceptions(chained);
        expect(root.message).toBe('Failed to load user settings');
        expect(callstack(chained)).toContain('renderer.js');
        expect(linked).toMatchObject({ parentId: 0, source: 'cause', type: 'SyntaxError' });
        expect(linked.stack).toContain('loadUserSettings');
        await app?.kill();

        launch('renderer-feedback');
        const feedback = await js.waitFor(isFeedback);
        expect(feedback.fields.title).toBe('Feedback from the example page');
        expect(feedback.fields.description).toBe('BugSplat rocks!');
        expect(feedback.fields.user).toBe('Fred');
    });

    const fromCrashpad = (request: CapturedRequest): boolean =>
        /^Crashpad\//.test(String(request.headers['user-agent'] ?? ''));
    // Replay and breadcrumbs off: Crashpad uploads native crashes itself, right away.
    const crashpadUploads = { extraEnv: { BUGSPLAT_REPLAY: '0', BUGSPLAT_BREADCRUMBS: '0' } };

    it('main-crash: native crash in main uploads a minidump with identity crash keys', async () => {
        launch('main-crash', crashpadUploads);
        const crash = await crashpad.waitFor();
        expect(fromCrashpad(crash)).toBe(true);
        expect(Object.keys(crash.files)).toEqual(['upload_file_minidump']);
        expectProcessType(crash, 'browser');
        expect(crash.fields.prod).toBe('Electron');
        expect(crash.fields.ver).toBe(electronVersion);
        expectIdentity(crash.fields, true);
        expect(crash.files.upload_file_minidump?.magic).toBe('MDMP');
        expect(crash.files.upload_file_minidump?.size).toBeGreaterThan(1024);
        await js.expectNone();
    });

    it('renderer-crash: renderer minidump carries identity applied through the preload', async () => {
        launch('renderer-crash');
        const crash = await crashpad.waitFor();
        expectProcessType(crash, 'renderer');
        expectIdentity(crash.fields, true);
        expect(crash.fields.page).toBe('index');
        expect(crash.files.upload_file_minidump?.magic).toBe('MDMP');
        // `crashed` already has a minidump: no companion JS report by default.
        await js.expectNone();
    });

    it('identity-from-page: identity set in the page reaches both JS and native reports', async () => {
        launch('identity-from-page');
        const report = await js.waitFor(isCrash);
        expect(report.fields.email).toBe('page@bugsplat.com');
        expect(attrs(report).plan).toBe('pro');
        const crash = await crashpad.waitFor();
        expectProcessType(crash, 'renderer');
        if (!nativeIdentityKnownGap) {
            expect(crash.fields.email).toBe('page@bugsplat.com');
        }
        expect(crash.fields.plan).toBe('pro');
    });

    it('utility-crash: crashes in utility processes are captured natively', async () => {
        launch('utility-crash');
        const crash = await crashpad.waitFor();
        expectProcessType(crash, 'utility');
        // Every process's dumps name the run, so the SDK sends each with its run's recording.
        expect(crash.fields['bugsplat.run']).toMatch(/^[0-9a-f-]{36}$/);
        expect(crash.fields.product).toBe('bugsplat-electron-example');
        expect(crash.fields.version).toBe('1.0.0');
        expect(crash.files.upload_file_minidump?.magic).toBe('MDMP');
    });

    it.skipIf(!existsSync(exampleAddon))(
        'addon-crash: native addon crash uploads a minidump',
        async () => {
            launch('addon-crash', crashpadUploads);
            const crash = await crashpad.waitFor();
            expectProcessType(crash, 'browser');
            expect(crash.files.upload_file_minidump?.magic).toBe('MDMP');
        },
    );

    it.skipIf(electronMajor < 42)(
        'renderer-oom: OOM minidump carries the electron.v8-oom.* crash keys',
        async () => {
            launch('renderer-oom');
            const crash = await crashpad.waitFor(
                (request) => processType(request) === 'renderer',
                90_000,
            );
            const keys = Object.keys(crash.fields);
            expect(keys.some((key) => key.startsWith('electron.v8-oom.stack'))).toBe(true);
            expect(crash.fields['electron.v8-oom.heap.limit']).toBeDefined();
            expectIdentity(crash.fields, true);
        },
        120_000,
    );

    it('renderer-hang: unresponsive renderer produces a JS report with the collected call stack', async () => {
        launch('renderer-hang');
        const report = await js.waitFor(isCrash, 110_000);
        expect(attrs(report)).toMatchObject({
            'bugsplat.origin': 'unresponsive',
            'bugsplat.reason': 'unresponsive',
        });
        expect(callstack(report)).toContain('RendererUnresponsive');
        expect(callstack(report)).toContain('renderer.js');
    }, 120_000);

    it('renderer-hang (file://): no report for pages that cannot give a call stack', async () => {
        const running = launch('renderer-hang', { extraArgs: ['--load-file'] });
        const deadline = Date.now() + 100_000;
        while (!running.output().includes('a renderer hang was not reported')) {
            expect(Date.now()).toBeLessThan(deadline);
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        await js.expectNone(isCrash);
    }, 120_000);

    it('main-hang: a JavaScript loop in main is reported by the watchdog while main is stuck', async () => {
        launch('main-hang');
        const report = await js.waitFor(isCrash, 30_000);
        expectIdentity(report.fields, false);
        expect(attrs(report)).toMatchObject({
            'bugsplat.origin': 'main.unresponsive',
            'bugsplat.processType': 'browser',
            'bugsplat.reason': 'unresponsive',
            'bugsplat.stackStatus': 'collected',
            'bugsplat.postedFrom': 'watchdog',
            channel: 'e2e',
        });
        expect(Number(attrs(report)['bugsplat.stallMs'])).toBeGreaterThanOrEqual(5000);
        expect(exceptions(report)[0].type).toBe('MainProcessUnresponsive');
        expect(callstack(report)).toMatch(/at spinMainThread \(.*crasher\.js:\d+:\d+\)/);
        // Main recovers after 10 s; the same stall is not reported again.
        await new Promise((resolve) => setTimeout(resolve, 8_000));
        expect(js.requests.filter(isCrash)).toHaveLength(1);
    }, 60_000);

    it('main-hang-native: main blocked in a native call is reported with its stack once it returns', async () => {
        launch('main-hang-native');
        const report = await js.waitFor(isCrash, 30_000);
        expect(attrs(report)).toMatchObject({
            'bugsplat.origin': 'main.unresponsive',
            'bugsplat.stackStatus': 'collected-on-resume',
            // Main was running again, so it posted through the client (attachments, beforePost).
            'bugsplat.postedFrom': 'main',
        });
        expect(Number(attrs(report)['bugsplat.stallMs'])).toBeGreaterThanOrEqual(7000);
        expect(callstack(report)).toMatch(/at waitOnChildProcess \(.*crasher\.js:\d+:\d+\)/);
        expect(report.files['attachment.txt']?.size).toBeGreaterThan(0);
    }, 60_000);

    const pendingHang = (running: RunningApp): string =>
        join(running.userData, 'bugsplat', 'pending-main-hang.json');
    const isMainHang = (request: CapturedRequest): boolean =>
        isCrash(request) && attrs(request)['bugsplat.origin'] === 'main.unresponsive';

    it('main-hang with beforePost: the worker leaves the report on disk and main posts it through beforePost', async () => {
        const running = launch('main-hang', { extraEnv: { BUGSPLAT_E2E_BEFORE_POST: '1' } });
        const report = await js.waitFor(isMainHang, 30_000);
        expect(attrs(report)).toMatchObject({
            'bugsplat.stackStatus': 'collected',
            // Main was still stuck after the handoff window, and the worker may not post.
            'bugsplat.postedFrom': 'pending',
            beforePost: 'ran',
        });
        // Posted once main ran again: the 10 s loop is over.
        expect(Number(attrs(report)['bugsplat.stallMs'])).toBeGreaterThanOrEqual(5000);
        expect(callstack(report)).toMatch(/at spinMainThread \(.*crasher\.js:\d+:\d+\)/);
        expect(report.files['attachment.txt']?.size).toBeGreaterThan(0);
        // Main deletes the file once the post resolves.
        await expect.poll(() => existsSync(pendingHang(running))).toBe(false);
    }, 60_000);

    it('main-hang killed while hung: the next launch posts the pending report through beforePost', async () => {
        const env = { BUGSPLAT_E2E_BEFORE_POST: '1', BUGSPLAT_E2E_HANG_MS: '120000' };
        const hung = launch('main-hang', { extraEnv: env });
        const pending = pendingHang(hung);
        const deadline = Date.now() + 30_000;
        while (!existsSync(pending) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(existsSync(pending), 'pending report written while main is stuck').toBe(true);
        await hung.kill();
        expect(js.requests.filter(isMainHang)).toHaveLength(0);

        launch('main-post', {
            userData: hung.userData,
            extraEnv: { BUGSPLAT_E2E_BEFORE_POST: '1' },
        });
        const report = await js.waitFor(isMainHang, 30_000);
        expect(attrs(report)).toMatchObject({
            'bugsplat.postedFrom': 'next-launch',
            beforePost: 'ran',
        });
        expect(callstack(report)).toMatch(/at spinMainThread \(/);
        await expect.poll(() => existsSync(pending)).toBe(false);
    }, 90_000);

    it('main-menu: an open context menu is not reported as a main-process hang', async () => {
        launch('main-menu');
        await js.expectNone(isCrash, 12_000);
    }, 30_000);

    it('net transport: main-process reports can be sent through Electron net.fetch', async () => {
        const running = launch('main-throw', { extraEnv: { BUGSPLAT_E2E_TRANSPORT: 'net' } });
        const report = await js.waitFor(isCrash);
        expect(attrs(report)['bugsplat.origin']).toBe('main.uncaughtException');
        expect(report.files['attachment.txt']?.size).toBeGreaterThan(0);
        expect(await running.exited).toBe(1);
    });

    const REPLAY_MANIFEST = 'bugsplat-replay.json';
    /** The directory of the only run that used this userData folder. */
    const runDir = (running: RunningApp) => {
        const runs = join(running.userData, 'bugsplat', 'runs');
        const names = readdirSync(runs);
        expect(names).toHaveLength(1);
        return join(runs, names[0]);
    };
    const replayDir = (running: RunningApp) => join(runDir(running), 'replay');
    const recordedTypes = (text: string) =>
        text
            .split('\n')
            .filter(Boolean)
            .map((line) => (JSON.parse(line) as { type: number }).type);
    const expectRecordingOnDisk = (running: RunningApp) => {
        const manifest = JSON.parse(
            readFileSync(join(replayDir(running), REPLAY_MANIFEST), 'utf8'),
        );
        expect(manifest).toMatchObject({ version: 1, sdk: 'electron', format: 'rrweb' });
        const segment = readFileSync(join(replayDir(running), manifest.files.at(-1)), 'utf8');
        expect(recordedTypes(segment).slice(0, 2)).toEqual([4, 2]);
    };

    it('replay: a renderer error carries the rrweb recording of the window', async () => {
        launch('renderer-throw');
        const report = await js.waitFor(isCrash);
        const manifest = JSON.parse(report.files[REPLAY_MANIFEST]?.text ?? '{}');
        expect(manifest).toMatchObject({
            version: 1,
            sdk: 'electron',
            format: 'rrweb',
            checkoutEveryMs: 15000,
            files: ['bugsplat-replay-0.rrweb.ndjson'],
        });
        expect(manifest.rrwebVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(typeof manifest.width).toBe('number');
        expect(report.files['bugsplat-replay-0.rrweb.ndjson']?.size).toBeGreaterThan(1000);
    });

    it('replay: the recording is on disk after a renderer crash', async () => {
        const running = launch('renderer-crash');
        await crashpad.waitFor();
        expectRecordingOnDisk(running);
    });

    const crashMain = async (extra: Partial<LaunchOptions> = {}): Promise<RunningApp> => {
        const running = launch('main-crash', extra);
        // Older Electron on Linux may not exit promptly after the crash.
        await Promise.race([running.exited, new Promise((resolve) => setTimeout(resolve, 15_000))]);
        await running.kill();
        return running;
    };

    it('replay: the recording is on disk after a native crash in main', async () => {
        expectRecordingOnDisk(await crashMain());
    });

    const expectDumpWithRecording = (crash: CapturedRequest) => {
        expect(fromCrashpad(crash)).toBe(false);
        expect(crash.files.upload_file_minidump?.magic).toBe('MDMP');
        expect(crash.fields.prod).toBe('Electron');
        expect(crash.fields.ver).toBe(electronVersion);
        expect(crash.fields.guid).toMatch(/^[0-9a-f-]{36}$/);
        expectIdentity(crash.fields, true);
        expectRecordingAttached(crash);
    };

    it('replay: a renderer minidump is sent by the SDK with the recording, once', async () => {
        const running = launch('renderer-crash');
        const crash = await crashpad.waitFor();
        expectDumpWithRecording(crash);
        expectProcessType(crash, 'renderer');
        expect(crash.fields.page).toBe('index');
        await js.expectNone();
        const state = join(running.userData, 'bugsplat', 'native-uploads.json');
        const deadline = Date.now() + 10_000;
        while (!readFileSync(state, 'utf8').includes('"sent"') && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        await running.kill();

        launch('main-post', { userData: running.userData });
        await js.waitFor(isCrash);
        await crashpad.expectNone((request) => request !== crash, 8_000);
    }, 60_000);

    it("replay: a main-process minidump is sent at the next launch with the crashed run's recording", async () => {
        const crashed = await crashMain();
        expect(crashpad.requests).toHaveLength(0);
        const crashedSegment = readFileSync(
            join(replayDir(crashed), 'bugsplat-replay-0.rrweb.ndjson'),
            'utf8',
        );

        launch('main-post', { userData: crashed.userData });
        const crash = await crashpad.waitFor(undefined, 30_000);
        expectDumpWithRecording(crash);
        expectProcessType(crash, 'browser');
        expect(crash.files['bugsplat-replay-0.rrweb.ndjson']?.size).toBe(
            Buffer.byteLength(crashedSegment),
        );
    }, 90_000);

    it("replay: with two instances sharing userData, a main crash in one is sent with that one's recording and breadcrumbs", async () => {
        const survivor = launch('main-post');
        await js.waitFor(isCrash);
        const runs = join(survivor.userData, 'bugsplat', 'runs');
        const [survivorRun] = readdirSync(runs);
        const others: RunningApp[] = [];
        const start = (scenario: string) => {
            const running = launchExample({
                scenario,
                submitUrl: crashpad.url,
                jsUrl: js.url,
                userData: survivor.userData,
            });
            others.push(running);
            return running;
        };
        try {
            const crashed = start('main-crash');
            await Promise.race([
                crashed.exited,
                new Promise((resolve) => setTimeout(resolve, 15_000)),
            ]);
            await crashed.kill();
            // The survivor may send it as soon as the crashed run is over; a later launch
            // does otherwise.
            start('main-post');
            const crash = await crashpad.waitFor(undefined, 30_000);
            expectDumpWithRecording(crash);
            expectProcessType(crash, 'browser');
            const crashedRun = crash.fields['bugsplat.run'];
            expect(crashedRun).toMatch(/^[0-9a-f-]{36}$/);
            expect(crashedRun).not.toBe(survivorRun);
            // Its breadcrumbs too: the survivor's ('main-post') are not among them.
            const started = breadcrumbsOf(crash)
                .entries.filter((entry) => entry.message === 'Demo started')
                .map((entry) => (entry.data as { scenario?: string } | undefined)?.scenario);
            expect(started).toEqual(['main-crash']);
            const crashedSegment = readFileSync(
                join(runs, crashedRun, 'replay', 'bugsplat-replay-0.rrweb.ndjson'),
            );
            expect(crash.files['bugsplat-replay-0.rrweb.ndjson']?.size).toBe(
                crashedSegment.byteLength,
            );
            // The survivor kept running, and nothing touched its recording.
            expect(survivor.child.exitCode).toBeNull();
            expect(existsSync(join(runs, survivorRun, 'replay', REPLAY_MANIFEST))).toBe(true);
            await crashpad.expectNone((request) => request !== crash, 5_000);
        } finally {
            await Promise.all(others.map((running) => running.kill()));
        }
    }, 120_000);

    it('without replay or breadcrumbs, Crashpad uploads native crashes directly', async () => {
        launch('renderer-crash', { extraEnv: { BUGSPLAT_REPLAY: '0', BUGSPLAT_BREADCRUMBS: '0' } });
        const crash = await crashpad.waitFor();
        expect(fromCrashpad(crash)).toBe(true);
        expect(Object.keys(crash.files)).toEqual(['upload_file_minidump']);
        expectIdentity(crash.fields, true);
    });

    const expectRecordingAttached = (report: CapturedRequest) => {
        const manifest = JSON.parse(report.files[REPLAY_MANIFEST]?.text ?? '{}');
        expect(manifest.format).toBe('rrweb');
        expect(manifest.files.length).toBeGreaterThan(0);
        for (const file of manifest.files) {
            expect(report.files[file]?.size, file).toBeGreaterThan(1000);
        }
    };

    it('replay: a renderer hang report carries the recording', async () => {
        launch('renderer-hang');
        expectRecordingAttached(await js.waitFor(isCrash, 110_000));
    }, 120_000);

    it('replay: the watchdog attaches the recording while main is stuck', async () => {
        launch('main-hang');
        const report = await js.waitFor(isMainHang, 30_000);
        expect(attrs(report)['bugsplat.postedFrom']).toBe('watchdog');
        expectRecordingAttached(report);
    }, 60_000);

    it("replay: a hang posted at the next launch carries the hung run's recording", async () => {
        const env = { BUGSPLAT_E2E_BEFORE_POST: '1', BUGSPLAT_E2E_HANG_MS: '120000' };
        const hung = launch('main-hang', { extraEnv: env });
        const pending = pendingHang(hung);
        const deadline = Date.now() + 30_000;
        while (!existsSync(pending) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        await hung.kill();
        const hungSegment = readFileSync(
            join(replayDir(hung), 'bugsplat-replay-0.rrweb.ndjson'),
            'utf8',
        );

        launch('main-post', {
            userData: hung.userData,
            extraEnv: { BUGSPLAT_E2E_BEFORE_POST: '1' },
        });
        const report = await js.waitFor(isMainHang, 30_000);
        expect(attrs(report)['bugsplat.postedFrom']).toBe('next-launch');
        expectRecordingAttached(report);
        expect(report.files['bugsplat-replay-0.rrweb.ndjson']?.size).toBe(
            Buffer.byteLength(hungSegment),
        );
    }, 90_000);

    interface CapturedBreadcrumb {
        kind: string;
        timeMs: number;
        lastTimeMs: number;
        level: string;
        category: string;
        message: string;
        data?: Record<string, unknown>;
    }
    const BREADCRUMBS = 'bugsplat-breadcrumbs.ndjson';
    const breadcrumbsOf = (report: CapturedRequest) => {
        const text = report.files[BREADCRUMBS]?.text;
        expect(text, `no ${BREADCRUMBS}: ${Object.keys(report.files).join(', ')}`).toBeDefined();
        const [header, ...entries] = text!
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as CapturedBreadcrumb & Record<string, unknown>);
        expect(header).toMatchObject({
            kind: 'header',
            format: 'bugsplat-breadcrumbs',
            version: 1,
            sdk: 'electron',
        });
        return { header, entries, messages: entries.map((entry) => entry.message) };
    };
    const recordingTimes = (running: RunningApp): number[] =>
        readdirSync(replayDir(running))
            .filter((file) => file.endsWith('.rrweb.ndjson'))
            .flatMap((file) => readFileSync(join(replayDir(running), file), 'utf8').split('\n'))
            .filter(Boolean)
            .map((line) => (JSON.parse(line) as { timestamp: number }).timestamp);

    it('breadcrumbs: a renderer error carries the breadcrumbs, log lines and the session start', async () => {
        launch('renderer-throw');
        const report = await js.waitFor(isCrash);
        const { header, entries, messages } = breadcrumbsOf(report);
        expect(messages).toContain('App starting');
        expect(messages).toContain('Window created');
        expect(entries).toContainEqual(
            expect.objectContaining({
                kind: 'breadcrumb',
                category: 'ui',
                message: 'Demo started',
                data: { scenario: 'renderer-throw' },
            }),
        );
        expect(entries).toContainEqual(
            expect.objectContaining({
                kind: 'log',
                category: 'console',
                level: 'warning',
                message: expect.stringContaining('Settings not found'),
            }),
        );
        expect(entries).toContainEqual(
            expect.objectContaining({
                kind: 'breadcrumb',
                category: 'network',
                level: 'warning',
                message: 'Request failed: GET app://bundle/settings.json',
                data: { status: 404, api: 'fetch' },
            }),
        );
        const manifest = JSON.parse(report.files[REPLAY_MANIFEST]?.text ?? '{}');
        expect(manifest.sessionStartMs).toBe(header.sessionStartMs);
        for (const entry of entries) {
            expect(entry.timeMs).toBeGreaterThanOrEqual(header.sessionStartMs as number);
        }
    });

    // The dump can be sent before the renderer's last console line or the process-gone event
    // reaches main, so only what happened before the crash is certain to be in it.
    const demoStarted = (scenario: string) =>
        expect.objectContaining({ category: 'ui', message: 'Demo started', data: { scenario } });

    it('breadcrumbs: a renderer minidump carries them', async () => {
        launch('renderer-crash');
        const crash = await crashpad.waitFor();
        const { entries, messages } = breadcrumbsOf(crash);
        expect(messages).toContain('Window created');
        expect(entries).toContainEqual(demoStarted('renderer-crash'));
    });

    it("breadcrumbs: a main-process minidump carries the crashed run's breadcrumbs at the next launch", async () => {
        const crashed = await crashMain();
        const times = recordingTimes(crashed);
        launch('main-post', { userData: crashed.userData });
        const crash = await crashpad.waitFor(undefined, 30_000);
        const { messages, entries } = breadcrumbsOf(crash);
        expect(messages).toContain('Crashing the main process on purpose');
        expect(entries).toContainEqual(
            expect.objectContaining({ message: 'Demo started', data: { scenario: 'main-crash' } }),
        );
        expect(times.length).toBeGreaterThan(0);
        const last = Math.max(...entries.map((entry) => entry.lastTimeMs));
        expect(Math.abs(last - Math.max(...times))).toBeLessThan(5_000);
    }, 90_000);

    it('breadcrumbs: with replay off, dumps still carry them', async () => {
        launch('renderer-crash', { extraEnv: { BUGSPLAT_REPLAY: '0' } });
        const crash = await crashpad.waitFor();
        expect(fromCrashpad(crash)).toBe(false);
        expect(crash.files[REPLAY_MANIFEST]).toBeUndefined();
        expect(breadcrumbsOf(crash).entries).toContainEqual(demoStarted('renderer-crash'));
    });

    it('breadcrumbs: the watchdog attaches them while main is stuck', async () => {
        launch('main-hang');
        const report = await js.waitFor(isMainHang, 30_000);
        expect(breadcrumbsOf(report).entries).toContainEqual(
            expect.objectContaining({ message: 'Demo started', data: { scenario: 'main-hang' } }),
        );
    }, 60_000);
});
