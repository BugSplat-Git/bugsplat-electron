import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { installIpc } from '../../src/main/ipc';
import { resolveOptions, resolveReplay } from '../../src/main/options';
import {
    REPLAY_MANIFEST,
    SEGMENT_FILES,
    SegmentWriter,
    parseManifest,
    readReplayDirectory,
} from '../../src/main/replay-segments';
import { ReplayController, removeReplayDirectories } from '../../src/main/replay';
import { buildMainHangReport, serializePendingHang } from '../../src/main/signals/main-watchdog';
import { postPendingHang } from '../../src/main/signals/main-unresponsive';
import { CHANNELS } from '../../src/shared/protocol';
import { createTestClient } from '../helpers/client';

const [SEG0, SEG1] = SEGMENT_FILES;
const tempDir = (prefix = 'bugsplat-replay-') => mkdtempSync(join(tmpdir(), prefix));
const meta = (width = 1280, height = 720, timestamp = 1) =>
    JSON.stringify({ type: 4, data: { href: 'app://x', width, height }, timestamp });
const full = (timestamp = 2) =>
    JSON.stringify({ type: 2, data: { node: {}, initialOffset: {} }, timestamp });
const incremental = (n: number) =>
    JSON.stringify({ type: 3, data: { source: 1, n }, timestamp: n });
const logger = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });

function writer(maxSegmentBytes = 5 * 1024 * 1024) {
    const directory = join(tempDir(), 'replay');
    const log = logger();
    const segments = new SegmentWriter({
        directory,
        rrwebVersion: '2.3.1',
        checkoutEveryMs: 15000,
        maxSegmentBytes,
        sessionStartMs: 1_796_650_000_000,
        logger: log,
    });
    const read = (file: string) => readFileSync(join(directory, file), 'utf8');
    const lines = (file: string) => read(file).split('\n').filter(Boolean);
    const manifest = () => JSON.parse(read(REPLAY_MANIFEST));
    return { segments, directory, log, read, lines, manifest };
}

describe('SegmentWriter', () => {
    it('starts a segment at each Meta event and alternates the two fixed files', async () => {
        const { segments, lines, manifest } = writer();
        segments.append([meta(), full(), incremental(1)]);
        segments.append([incremental(2)]);
        await segments.flush();
        expect(lines(SEG0)).toEqual([meta(), full(), incremental(1), incremental(2)]);
        expect(manifest()).toEqual({
            version: 1,
            sdk: 'electron',
            format: 'rrweb',
            rrwebVersion: '2.3.1',
            checkoutEveryMs: 15000,
            sessionStartMs: 1_796_650_000_000,
            width: 1280,
            height: 720,
            files: [SEG0],
        });

        segments.append([incremental(3), meta(800, 600), full(), incremental(4)]);
        await segments.flush();
        expect(lines(SEG0).at(-1)).toBe(incremental(3));
        expect(lines(SEG1)).toEqual([meta(800, 600), full(), incremental(4)]);
        expect(manifest()).toMatchObject({ width: 800, height: 600, files: [SEG0, SEG1] });

        segments.append([meta(), full()]);
        await segments.flush();
        expect(lines(SEG0)).toEqual([meta(), full()]);
        expect(manifest().files).toEqual([SEG1, SEG0]);
    });

    it('drops events that arrive before the first full snapshot and malformed lines', async () => {
        const { segments, lines } = writer();
        segments.append([incremental(1)]);
        segments.append([meta(), 42, '{"type":3}\n{"type":3}', 'not json', full()]);
        await segments.flush();
        expect(lines(SEG0)).toEqual([meta(), full()]);
        expect(segments.manifest()?.files).toEqual([SEG0]);
    });

    it('stops appending after an interruption until recording restarts with a snapshot', async () => {
        const { segments, lines, manifest } = writer();
        segments.append([meta(), full(), incremental(1)]);
        segments.interrupt();
        segments.append([incremental(2)]);
        segments.append([meta(), full()]);
        await segments.flush();
        expect(lines(SEG0)).toEqual([meta(), full(), incremental(1)]);
        expect(lines(SEG1)).toEqual([meta(), full()]);
        expect(manifest().files).toEqual([SEG0, SEG1]);
    });

    it('caps a segment, notes it in the manifest and recovers at the next checkout', async () => {
        const cap = Buffer.byteLength(meta() + full() + incremental(1)) + 3;
        const { segments, lines, manifest, log } = writer(cap);
        segments.append([meta(), full(), incremental(1), incremental(2), incremental(3)]);
        await segments.flush();
        expect(lines(SEG0)).toEqual([meta(), full(), incremental(1)]);
        expect(manifest().truncated).toEqual([SEG0]);
        expect(log.warn).toHaveBeenCalledTimes(1);

        segments.append([meta(), full()]);
        await segments.flush();
        expect(manifest().truncated).toEqual([SEG0]);
        segments.append([meta(), full()]);
        await segments.flush();
        expect(manifest().truncated).toBeUndefined();
    });

    it('keeps the previous recording when a full snapshot is over the limit', async () => {
        const cap = Buffer.byteLength(meta() + full()) + 2;
        const { segments, lines, manifest, log } = writer(cap);
        segments.append([meta(), full()]);
        const huge = JSON.stringify({ type: 2, data: { node: 'x'.repeat(cap) }, timestamp: 3 });
        segments.append([meta(), huge, incremental(4)]);
        segments.append([meta(), huge]);
        await segments.flush();
        expect(lines(SEG0)).toEqual([meta(), full()]);
        expect(manifest().files).toEqual([SEG0]);
        expect(log.warn).toHaveBeenCalledTimes(2);
    });

    it('attaches the manifest and the segments under the shared names', async () => {
        const { segments } = writer();
        expect(await segments.attachments()).toEqual([]);
        segments.append([meta(), full()]);
        segments.append([meta(), full(), incremental(1)]);
        const attachments = await segments.attachments();
        expect(attachments.map((a) => a.filename)).toEqual([REPLAY_MANIFEST, SEG0, SEG1]);
        const text = new TextDecoder().decode(attachments[2].data as Uint8Array);
        expect(text).toBe(`${meta()}\n${full()}\n${incremental(1)}\n`);
    });
});

describe('replay files on disk', () => {
    it('ignores manifests that are not rrweb manifests and files outside the two slots', () => {
        expect(parseManifest('nope')).toBeNull();
        expect(parseManifest('{"version":1,"format":"frames","files":[]}')).toBeNull();
        expect(
            parseManifest('{"version":1,"format":"rrweb","files":["../x",' + `"${SEG1}"]}`)?.files,
        ).toEqual([SEG1]);
    });

    it('orders segments by their Meta event and lists only the segments attached', async () => {
        const { segments, directory } = writer();
        segments.append([meta(1280, 720, 15000), full()]);
        segments.append([meta(800, 600, 30000), full()]);
        await segments.flush();
        // As if the older slot were reused after the manifest was written.
        writeFileSync(join(directory, SEG0), `${meta(640, 480, 45000)}\n${full()}\n`);
        let attached = await readReplayDirectory(directory);
        expect(attached.map((a) => a.filename)).toEqual([REPLAY_MANIFEST, SEG1, SEG0]);
        expect(JSON.parse(new TextDecoder().decode(attached[0].data as Uint8Array))).toMatchObject({
            width: 640,
            height: 480,
            files: [SEG1, SEG0],
        });

        writeFileSync(join(directory, SEG0), '');
        attached = await readReplayDirectory(directory);
        expect(attached.map((a) => a.filename)).toEqual([REPLAY_MANIFEST, SEG1]);
        expect(JSON.parse(new TextDecoder().decode(attached[0].data as Uint8Array)).files).toEqual([
            SEG1,
        ]);
    });

    it('attaches only complete lines, and only segments that start with a full snapshot', async () => {
        const { segments, directory } = writer();
        segments.append([meta(1280, 720, 15000), full(), incremental(1)]);
        segments.append([meta(800, 600, 30000), full()]);
        await segments.flush();
        writeFileSync(join(directory, SEG0), `${meta(1280, 720, 15000)}\n${full()}\n{"type":3,`);
        writeFileSync(join(directory, SEG1), `${meta(800, 600, 30000)}\n{"type":2,"data":{`);
        const attached = await readReplayDirectory(directory);
        expect(attached.map((a) => a.filename)).toEqual([REPLAY_MANIFEST, SEG0]);
        expect(new TextDecoder().decode(attached[1].data as Uint8Array)).toBe(
            `${meta(1280, 720, 15000)}\n${full()}\n`,
        );
    });

    it('reads a directory only when its newest segment was written within the window', async () => {
        const { segments, directory } = writer();
        segments.append([meta(), full()]);
        await segments.flush();
        const written = Date.UTC(2026, 11, 5, 14, 0, 0);
        utimesSync(join(directory, SEG0), written / 1000, written / 1000);
        expect(
            (
                await readReplayDirectory(directory, {
                    newestBetween: [written - 1000, written + 1000],
                })
            ).length,
        ).toBe(2);
        // Up to one checkout interval (15 s here) older still counts: an idle page.
        expect(
            (
                await readReplayDirectory(directory, {
                    newestBetween: [written + 14_000, written + 20_000],
                })
            ).length,
        ).toBe(2);
        expect(
            await readReplayDirectory(directory, {
                newestBetween: [written + 16_000, written + 20_000],
            }),
        ).toEqual([]);
        expect(await readReplayDirectory(join(directory, 'missing'))).toEqual([]);
    });
});

describe('removeReplayDirectories', () => {
    it("removes both directories, so a later launch can't take them for a later run's", () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-replay-'));
        const directories = {
            directory: join(root, 'replay'),
            previousDirectory: join(root, 'replay-previous'),
        };
        mkdirSync(directories.directory);
        mkdirSync(directories.previousDirectory);
        const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
        removeReplayDirectories(directories, logger);
        expect(existsSync(directories.directory)).toBe(false);
        expect(existsSync(directories.previousDirectory)).toBe(false);
        expect(logger.warn).not.toHaveBeenCalled();
    });
});

describe('resolveReplay', () => {
    it('is off by default and masks inputs when on', () => {
        expect(resolveOptions({ database: 'fred' }, { appName: 'a', appVersion: '1' }).replay).toBe(
            false,
        );
        expect(resolveReplay(true)).toEqual({
            checkoutEveryMs: 15000,
            maxSegmentBytes: 5 * 1024 * 1024,
            maskAllInputs: true,
            maskTextSelector: undefined,
            maskTextClass: undefined,
            blockSelector: undefined,
            blockClass: undefined,
            recordCanvas: false,
            inlineImages: true,
            collectFonts: true,
        });
    });

    it('passes masking options through and clamps the numbers', () => {
        expect(
            resolveReplay({
                checkoutEveryMs: 10,
                maskAllInputs: false,
                blockSelector: '.card-number',
                recordCanvas: true,
            }),
        ).toMatchObject({
            checkoutEveryMs: 1000,
            maskAllInputs: false,
            blockSelector: '.card-number',
            recordCanvas: true,
        });
    });
});

type Handler = (event: unknown, payload?: unknown) => unknown;

function fakeContents(id: number) {
    const emitter = new EventEmitter();
    let destroyed = false;
    return Object.assign(emitter, {
        id,
        send: vi.fn(),
        isDestroyed: () => destroyed,
        destroy: () => {
            destroyed = true;
            emitter.emit('destroyed');
        },
        getType: () => 'window',
    });
}

function controller(trust = (_event: unknown) => true) {
    const root = tempDir();
    const handlers = new Map<string, Handler>();
    const listeners = new Map<string, Handler>();
    const app = new EventEmitter();
    let focused: ReturnType<typeof fakeContents> | null = null;
    const replay = new ReplayController(resolveReplay({ maskTextClass: 'secret' }) as never, {
        directory: join(root, 'replay'),
        previousDirectory: join(root, 'replay-previous'),
        logger: logger(),
        ipcMain: {
            handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
            on: (channel: string, handler: Handler) => listeners.set(channel, handler),
            removeHandler: vi.fn(),
            removeListener: vi.fn(),
        } as never,
        app: app as never,
        focused: () => focused as never,
        trust: trust as never,
    });
    const dispose = replay.install();
    const ready = (contents: ReturnType<typeof fakeContents>) =>
        handlers.get(CHANNELS.replayReady)!({ sender: contents, senderFrame: { parent: null } });
    const events = (contents: ReturnType<typeof fakeContents>, lines: unknown) =>
        listeners.get(CHANNELS.replayEvents)!({ sender: contents }, lines);
    const focus = (contents: ReturnType<typeof fakeContents>) => {
        focused = contents;
        app.emit('browser-window-focus', {}, { webContents: contents });
    };
    const controls = (contents: ReturnType<typeof fakeContents>) =>
        contents.send.mock.calls.map(([, message]) => (message as { record: boolean }).record);
    return { replay, ready, events, focus, controls, dispose, app };
}

describe('ReplayController', () => {
    it('records the first window with the masking config, and only its events', async () => {
        const { replay, ready, events } = controller();
        const a = fakeContents(1);
        const b = fakeContents(2);
        expect(ready(a)).toEqual({
            record: true,
            clockMs: expect.any(Number),
            config: expect.objectContaining({
                checkoutEveryMs: 15000,
                maskAllInputs: true,
                maskTextClass: 'secret',
            }),
        });
        expect(ready(b)).toMatchObject({ record: false });
        events(a, [meta(), full()]);
        events(b, [meta(), full(), incremental(9)]);
        expect((await replay.attachments()).map((x) => x.filename)).toEqual([
            REPLAY_MANIFEST,
            SEG0,
        ]);
    });

    it('moves recording to the focused window so segments never mix windows', async () => {
        const { replay, ready, events, focus, controls } = controller();
        const a = fakeContents(1);
        const b = fakeContents(2);
        ready(a);
        ready(b);
        events(a, [meta(), full(), incremental(1)]);
        focus(b);
        expect(controls(a)).toEqual([false]);
        expect(controls(b)).toEqual([true]);
        events(a, [incremental(2)]);
        events(b, [meta(), full()]);
        await replay.writer.flush();
        expect(replay.writer.manifest()?.files).toEqual([SEG0, SEG1]);
        const text = (await replay.attachments()).map((x) =>
            new TextDecoder().decode(x.data as Uint8Array),
        );
        expect(text[1]).not.toContain('"n":2');
    });

    it('becomes active for a focused window that loads after another one', () => {
        const { ready, focus } = controller();
        const a = fakeContents(1);
        const b = fakeContents(2);
        ready(a);
        focus(b);
        expect(ready(b)).toMatchObject({ record: true });
        expect(a.send).toHaveBeenCalledWith(CHANNELS.replayControl, { record: false });
    });

    it('pauses and resumes; resuming asks the renderer for a fresh snapshot', async () => {
        const { replay, ready, events, controls } = controller();
        const a = fakeContents(1);
        ready(a);
        events(a, [meta(), full()]);
        replay.pause();
        expect(replay.isPaused).toBe(true);
        events(a, [incremental(1)]);
        expect(ready(fakeContents(3))).toMatchObject({ record: false });
        replay.resume();
        expect(controls(a)).toEqual([false, true]);
        events(a, [incremental(2)]);
        events(a, [meta(), full()]);
        await replay.writer.flush();
        expect(replay.writer.manifest()?.files).toEqual([SEG0, SEG1]);
        const segments = (await replay.attachments()).map((x) =>
            new TextDecoder().decode(x.data as Uint8Array),
        );
        expect(segments.join('')).not.toContain('"n":1');
        expect(segments.join('')).not.toContain('"n":2');
    });

    it('ignores untrusted senders and a closed window', async () => {
        const { replay, ready, events } = controller(() => false);
        const a = fakeContents(1);
        expect(ready(a)).toBeNull();
        events(a, [meta(), full()]);
        expect(await replay.attachments()).toEqual([]);

        const open = controller();
        const b = fakeContents(2);
        open.ready(b);
        b.destroy();
        expect(open.replay.activeContents).toBeNull();
        expect(open.ready(fakeContents(3))).toMatchObject({ record: true });
    });

    it('drops event batches once the sender is no longer trusted', async () => {
        let trusted = true;
        const { replay, ready, events } = controller(() => trusted);
        const a = fakeContents(1);
        ready(a);
        trusted = false;
        events(a, [meta(), full()]);
        expect(await replay.attachments()).toEqual([]);
    });

    it("moves the previous run's recording aside at launch", async () => {
        const first = controller();
        first.replay.prepareDirectory();
        const a = fakeContents(1);
        first.ready(a);
        first.events(a, [meta(), full()]);
        await first.replay.writer.flush();
        const second = new ReplayController(first.replay.options, {
            directory: first.replay.directory,
            previousDirectory: first.replay.previousDirectory,
            logger: logger(),
            ipcMain: { handle: vi.fn(), on: vi.fn() } as never,
            app: new EventEmitter() as never,
            focused: () => null,
            trust: () => true,
        });
        second.prepareDirectory();
        expect(await second.attachments()).toEqual([]);
        expect((await readReplayDirectory(second.previousDirectory)).length).toBe(2);
    });

    it("never attaches an earlier run's recording left in the directory", async () => {
        const first = controller();
        first.replay.prepareDirectory();
        const a = fakeContents(1);
        first.ready(a);
        first.events(a, [meta(), full()]);
        await first.replay.writer.flush();
        // As if the directory could not be moved aside at launch.
        const second = new ReplayController(first.replay.options, {
            directory: first.replay.directory,
            previousDirectory: first.replay.previousDirectory,
            logger: logger(),
            ipcMain: { handle: vi.fn(), on: vi.fn() } as never,
            app: new EventEmitter() as never,
            focused: () => null,
            trust: () => true,
        });
        expect((await readReplayDirectory(second.directory)).length).toBe(2);
        expect(await second.attachments()).toEqual([]);
    });
});

describe('reports', () => {
    const recorded = async () => {
        const test = createTestClient();
        const ctl = controller();
        const a = fakeContents(1);
        ctl.ready(a);
        ctl.events(a, [meta(), full()]);
        test.client.replay = ctl.replay;
        return { ...test, ctl };
    };
    const replayFields = (body: FormData) =>
        [...body.keys()].filter((key) => key.startsWith('bugsplat-replay'));

    it('attaches the recording to crash reports but not to feedback', async () => {
        const { client, lastBody } = await recorded();
        await client.post(new Error('boom'));
        expect(replayFields(lastBody())).toEqual([REPLAY_MANIFEST, SEG0]);
        await client.postFeedback('hi');
        expect(replayFields(lastBody())).toEqual([]);
    });

    it('lets beforePost strip the recording', async () => {
        const test = createTestClient({
            beforePost: (report) => ({
                ...report,
                options: {
                    ...report.options,
                    attachments: report.options.attachments?.filter(
                        (a) => !a.filename.startsWith('bugsplat-replay'),
                    ),
                },
            }),
        });
        test.client.replay = (await recorded()).ctl.replay;
        await test.client.post(new Error('boom'));
        expect(replayFields(test.lastBody())).toEqual([]);
    });

    it('pauses and resumes from the client and from trusted renderers only', async () => {
        const { client } = await recorded();
        client.pauseReplay();
        expect(client.isReplayPaused()).toBe(true);
        client.resumeReplay();
        expect(client.isReplayPaused()).toBe(false);

        const handlers = new Map<string, Handler>();
        installIpc(client, client.logger, {
            ipcMain: {
                on: vi.fn(),
                handle: vi.fn((channel: string, handler: Handler) =>
                    handlers.set(channel, handler),
                ),
                removeHandler: vi.fn(),
                removeListener: vi.fn(),
            } as never,
            getAllWebContents: () => [],
        });
        const sender = { id: 3, getType: () => 'window', once: vi.fn() };
        const toggle = handlers.get(CHANNELS.replay)!;
        await toggle({ sender, senderFrame: { parent: {} } }, { paused: true });
        expect(client.isReplayPaused()).toBe(false);
        await toggle({ sender, senderFrame: { parent: null } }, { paused: true });
        expect(client.isReplayPaused()).toBe(true);
        await toggle({ sender, senderFrame: { parent: null } }, { paused: 'yes' });
        expect(client.isReplayPaused()).toBe(true);
        await toggle({ sender, senderFrame: { parent: null } }, { paused: false });
        expect(client.isReplayPaused()).toBe(false);

        for (let i = 0; i < 50; i++) {
            await toggle({ sender, senderFrame: { parent: null } }, { paused: false });
        }
        await toggle({ sender, senderFrame: { parent: null } }, { paused: true });
        expect(client.isReplayPaused()).toBe(true);
    });

    it('does nothing without replay', async () => {
        const { client, lastBody } = createTestClient();
        client.pauseReplay();
        expect(client.isReplayPaused()).toBe(false);
        await client.post(new Error('boom'));
        expect(replayFields(lastBody())).toEqual([]);
    });
});

describe("a hang report posted at the next launch carries the hung run's recording", () => {
    const session = {
        database: 'fred',
        application: 'app',
        version: '1.0.0',
        identity: {
            seq: 1,
            appKey: '',
            user: '',
            email: '',
            description: '',
            notes: '',
            attributes: {},
        },
    };

    async function scenario(pendingOffsetMs: number, sameRun = true) {
        const test = createTestClient();
        const hung = controller();
        hung.replay.prepareDirectory();
        const a = fakeContents(1);
        hung.ready(a);
        hung.events(a, [meta(), full(), incremental(1)]);
        await hung.replay.writer.flush();
        const pendingPath = join(tempDir('bugsplat-hang-'), 'pending-main-hang.json');
        writeFileSync(
            pendingPath,
            serializePendingHang(buildMainHangReport(9000, 'timeout', []), {
                ...session,
                replayRunId: sameRun ? hung.replay.runId : 'another-run',
            }),
        );
        const at = (Date.now() + pendingOffsetMs) / 1000;
        utimesSync(pendingPath, at, at);

        const next = new ReplayController(hung.replay.options, {
            directory: hung.replay.directory,
            previousDirectory: hung.replay.previousDirectory,
            logger: logger(),
            ipcMain: { handle: vi.fn(), on: vi.fn() } as never,
            app: new EventEmitter() as never,
            focused: () => null,
            trust: () => true,
        });
        next.prepareDirectory();
        test.client.replay = next;
        expect(await postPendingHang(test.client, pendingPath, 'next-launch', test.logger)).toBe(1);
        return [...test.lastBody().keys()].filter((key) => key.startsWith('bugsplat-replay'));
    }

    it('attaches the recording moved aside at launch', async () => {
        expect(await scenario(5000)).toEqual([REPLAY_MANIFEST, SEG0]);
    });

    it('attaches nothing when that recording stopped long before the hang was saved', async () => {
        expect(await scenario(24 * 3600 * 1000)).toEqual([]);
    });

    it('attaches nothing when another run recorded it', async () => {
        expect(await scenario(5000, false)).toEqual([]);
    });
});
