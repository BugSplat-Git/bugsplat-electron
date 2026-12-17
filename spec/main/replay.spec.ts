import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
    mkdtempSync,
    readFileSync,
    readdirSync,
    statSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { installIpc } from '../../src/main/ipc';
import { resolveOptions, resolveReplay, type ResolvedReplayOptions } from '../../src/main/options';
import {
    FALLBACK_JPEG_QUALITY,
    JPEG_QUALITY,
    ReplayController,
    replayDirectoryOf,
    type CaptureWindow,
} from '../../src/main/replay';
import {
    BSR1,
    REPLAY_FILE,
    ReplayRing,
    crc32,
    dataOffset,
    readReplayDirectory,
    readRing,
    ringSize,
    uuidBytes,
    type RingConfig,
} from '../../src/main/replay-ring';
import { RunRegistry, type RunLiveness } from '../../src/main/runs';
import { buildMainHangReport, serializePendingHang } from '../../src/main/signals/main-watchdog';
import { postPendingHang } from '../../src/main/signals/main-unresponsive';
import { CHANNELS } from '../../src/shared/protocol';
import { createTestClient } from '../helpers/client';

const tempDir = (prefix = 'bugsplat-replay-') => mkdtempSync(join(tmpdir(), prefix));
const logger = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });
const jpeg = (label: string, size = 100) => {
    const bytes = Buffer.alloc(size, 0x20);
    bytes.write(`\xff\xd8${label}`, 'latin1');
    return bytes;
};

function ringConfig(overrides: Partial<RingConfig> = {}): RingConfig {
    return {
        slotCount: 3,
        slotCapacity: 4096,
        intervalMs: 1000,
        maxSize: 640,
        sessionStartMs: 1_796_650_000_000,
        sdkVersion: '1.2.3',
        runId: randomUUID(),
        ...overrides,
    };
}

describe('BSR1 ring', () => {
    it('uses the zlib CRC-32', () => {
        expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
        expect(crc32(Buffer.from('6789'), crc32(Buffer.from('12345')))).toBe(0xcbf43926);
    });

    it('writes the header the other SDKs write', () => {
        const config = ringConfig({ slotCount: 20, slotCapacity: 96 * 1024 });
        const ring = new ReplayRing(config);
        const b = ring.blob;
        expect(b.length).toBe(4096 + 20 * 96 * 1024);
        expect(ringSize(20, 96 * 1024)).toBe(b.length);
        expect(b.toString('ascii', 0, 8)).toBe('BSREPLAY');
        expect([b.readUInt16LE(8), b.readUInt16LE(10)]).toEqual([1, 0]);
        expect(
            [12, 16, 20, 24, 28, 32, 36, 40, 44, 52].map((offset) => b.readUInt32LE(offset)),
        ).toEqual([128, 20, 96 * 1024, 128, 32, 4096, b.length, 1, 1000, 0]);
        expect([b.readUInt16LE(48), b.readUInt16LE(50)]).toEqual([640, 640]);
        expect(b.readBigInt64LE(56)).toBe(1_796_650_000_000_000n);
        expect(b.toString('utf8', 64, 80).replace(/\0+$/, '')).toBe('electron');
        expect(b.toString('utf8', 80, 96).replace(/\0+$/, '')).toBe('1.2.3');
        expect(b.subarray(96, 112)).toEqual(uuidBytes(config.runId));
        expect(b.readUInt32LE(124)).toBe(crc32(b.subarray(0, 124)));
        expect(dataOffset(120)).toBe(4096);
    });

    it('keeps the newest frames, oldest first, and zeroes the rest of a reused slot', () => {
        const ring = new ReplayRing(ringConfig());
        for (let n = 1; n <= 5; n++) {
            expect(ring.add(jpeg(`frame ${n}`, n === 4 ? 50 : 300), 64, 48, 1000 + n)).toBe(true);
        }
        const read = readRing(ring.blob)!;
        expect(read.frames.map((frame) => [frame.seq, frame.slot, frame.timeMs])).toEqual([
            [6, 2, 1003],
            [8, 0, 1004],
            [10, 1, 1005],
        ]);
        const slot0 = ring.blob.subarray(4096, 4096 + 4096);
        expect(slot0.subarray(50).every((byte) => byte === 0)).toBe(true);
        expect(read).toMatchObject({ sdk: 'electron', sdkVersion: '1.2.3', intervalMs: 1000 });
        expect(ring.frameCount).toBe(3);
    });

    it('skips a frame larger than a slot without changing anything', () => {
        const ring = new ReplayRing(ringConfig());
        ring.add(jpeg('a'), 1, 1, 1);
        const before = Buffer.from(ring.blob);
        expect(ring.add(jpeg('big', 4097), 1, 1, 2)).toBe(false);
        expect(ring.blob.equals(before)).toBe(true);
    });

    it('drops torn and corrupted slots, and rejects a damaged header', () => {
        const ring = new ReplayRing(ringConfig());
        ring.add(jpeg('a'), 1, 1, 1);
        ring.add(jpeg('b'), 1, 1, 2);
        ring.add(jpeg('c'), 1, 1, 3);
        const blob = Buffer.from(ring.blob);
        blob.writeUInt32LE(blob.readUInt32LE(128) - 1, 128); // slot 0 mid-write
        blob[4096 + 4096 + 10] ^= 0xff; // slot 1 payload flipped
        expect(readRing(blob)!.frames.map((frame) => frame.slot)).toEqual([2]);
        // A copy that pairs slot 2's old sequence number with its new contents.
        blob.writeUInt32LE(4, 128 + 64);
        expect(readRing(blob)!.frames).toEqual([]);
        blob[20] ^= 1;
        expect(readRing(blob)).toBeNull();
        expect(readRing(Buffer.from('nope'))).toBeNull();
    });

    it('keeps the frames that are present in a truncated blob', () => {
        const ring = new ReplayRing(ringConfig());
        ring.add(jpeg('a'), 1, 1, 1);
        ring.add(jpeg('b'), 1, 1, 2);
        expect(readRing(ring.blob.subarray(0, 4096 + 4096 + 50))!.frames).toHaveLength(1);
    });

    // Copied from bugsplat-native's tests/data/bsr1, which its gen_ring_golden.c generates.
    const vectors = join(__dirname, '../fixtures/bsr1');
    it.each(readdirSync(vectors).filter((name) => name.endsWith('.bsr')))(
        'reads %s as the native SDK expects',
        (name) => {
            const expected = JSON.parse(
                readFileSync(join(vectors, name.replace(/\.bsr$/, '.expected.json')), 'utf8'),
            );
            const ring = readRing(readFileSync(join(vectors, name)));
            expect(ring !== null).toBe(expected.valid);
            if (!ring) {
                return;
            }
            expect(ring).toMatchObject({
                slotCount: expected.header.slotCount,
                slotCapacity: expected.header.slotCapacity,
                intervalMs: expected.header.intervalMs,
                maxWidth: expected.header.maxWidth,
                maxHeight: expected.header.maxHeight,
                sdk: expected.header.sdk,
                sdkVersion: expected.header.sdkVersion,
                sessionStartMs: expected.header.sessionStartMicros / 1000,
            });
            expect(
                ring.frames.map(({ seq, slot, length, width, height, timeMs }) => ({
                    seq,
                    slot,
                    length,
                    width,
                    height,
                    captureTimeMicros: Math.round(timeMs * 1000),
                })),
            ).toEqual(expected.frames);
        },
    );

    it('keeps the file in step with memory, and marks only copies from memory', () => {
        const directory = tempDir();
        const ring = new ReplayRing(ringConfig());
        expect(ring.openFile(join(directory, REPLAY_FILE))).toBe(true);
        if (process.platform !== 'win32') {
            // Only the user who ran the app can read the screenshots.
            expect(statSync(join(directory, REPLAY_FILE)).mode & 0o777).toBe(0o600);
        }
        for (let n = 1; n <= 4; n++) {
            ring.add(jpeg(`frame ${n}`, 400 - n * 50), 1, 1, n);
        }
        const file = readFileSync(join(directory, REPLAY_FILE));
        expect(file.equals(ring.blob)).toBe(true);
        const copy = ring.snapshot();
        expect(copy.readUInt32LE(52)).toBe(BSR1.flagInProcess);
        expect(readRing(copy)!.frames).toEqual(readRing(file)!.frames);
        ring.closeFile();
    });
});

describe('resolveReplay', () => {
    it('is off by default, with the defaults of the other SDKs when on', () => {
        const defaults = { appName: 'a', appVersion: '1' };
        expect(resolveOptions({ database: 'db' }, defaults).replay).toBe(false);
        expect(resolveReplay(true)).toEqual({
            intervalMs: 1000,
            frameCount: 20,
            slotCapacity: 96 * 1024,
            maxSize: 640,
        });
    });

    it('clamps the numbers to what BSR1 allows', () => {
        expect(
            resolveReplay({ intervalMs: 10, frameCount: 500, slotCapacityKB: 1, maxSize: 9999 }),
        ).toEqual({ intervalMs: 100, frameCount: 120, slotCapacity: 4096, maxSize: 4096 });
        // 16 MiB at most in all.
        expect(resolveReplay({ frameCount: 120, slotCapacityKB: 1024 })).toMatchObject({
            frameCount: 15,
        });
        // The default frame count obeys the same limit.
        expect(resolveReplay({ slotCapacityKB: 1024 })).toMatchObject({ frameCount: 15 });
    });
});

interface FakeImage {
    label: string;
    width: number;
    height: number;
    big?: boolean;
}

function nativeImage(image: FakeImage, resized: Array<{ width: number; height: number }>) {
    const make = (width: number, height: number): unknown => ({
        isEmpty: () => image.width === 0,
        getSize: () => ({ width, height }),
        resize: (size: { width: number; height: number }) => {
            resized.push({ width: size.width, height: size.height });
            return make(size.width, size.height);
        },
        toJPEG: (quality: number) =>
            jpeg(`${image.label}@${quality}`, image.big && quality === JPEG_QUALITY ? 5000 : 200),
    });
    return make(image.width, image.height);
}

function fakeWindow(screens: FakeImage[] = [{ label: 'page', width: 2560, height: 1280 }]) {
    const state = { visible: true, minimized: false, destroyed: false, fail: false };
    let answer: (() => void) | null = null;
    const busy = { on: false, answer: () => answer?.() };
    const resized: Array<{ width: number; height: number }> = [];
    let shot = 0;
    const window = {
        state,
        busy,
        resized,
        isDestroyed: () => state.destroyed,
        isVisible: () => state.visible,
        isMinimized: () => state.minimized,
        webContents: {
            executeJavaScript: vi.fn(() =>
                busy.on
                    ? new Promise((resolve) => (answer = () => resolve(0)))
                    : Promise.resolve(0),
            ),
            capturePage: vi.fn(async () => {
                if (state.fail) {
                    throw new Error('UnknownVizError');
                }
                return nativeImage(screens[Math.min(shot++, screens.length - 1)], resized);
            }),
        },
    };
    return window as typeof window & CaptureWindow;
}

function controller(
    options: Partial<ResolvedReplayOptions> = {},
    root = tempDir(),
    runId: string = randomUUID(),
) {
    const app = new EventEmitter();
    let focused: CaptureWindow | null = null;
    const windows: CaptureWindow[] = [];
    let clock = 1_796_650_000_000;
    const timers = { set: vi.fn((_fn: () => void, _ms: number) => 1), clear: vi.fn() };
    const log = logger();
    const replay = new ReplayController(
        { ...(resolveReplay(true) as ResolvedReplayOptions), ...options },
        {
            directory: replayDirectoryOf(join(root, 'runs', runId)),
            runId,
            sdkVersion: '1.2.3',
            logger: log,
            app: app as never,
            focused: () => focused,
            windows: () => windows,
            now: () => (clock += 1000),
            sessionStartMs: 1_796_650_000_000,
            setInterval: timers.set,
            clearInterval: timers.clear,
            setTimeout: (fn: () => void) => setTimeout(fn, 0),
            clearTimeout: (handle: unknown) => clearTimeout(handle as never),
        },
    );
    const focus = (window: CaptureWindow | null) => {
        focused = window;
        if (window) {
            app.emit('browser-window-focus', {}, window);
        }
    };
    const frames = async () => {
        const [attachment] = await replay.attachments();
        return attachment ? readRing(attachment.data as Uint8Array)!.frames : [];
    };
    return { replay, app, focus, windows, timers, frames, log, root };
}

describe('ReplayController', () => {
    it('captures the focused window on the interval, scaled to fit, as JPEG', async () => {
        const { replay, focus, timers, frames } = controller();
        replay.install();
        expect(timers.set).toHaveBeenCalledWith(expect.any(Function), 1000);
        const window = fakeWindow();
        focus(window);
        await replay.capture();
        expect(window.resized).toEqual([{ width: 640, height: 320 }]);
        expect(await frames()).toMatchObject([
            { width: 640, height: 320, timeMs: 1_796_650_001_000 },
        ]);
        const [attachment] = await replay.attachments();
        expect(attachment.filename).toBe('bugsplat-replay.bsr');
    });

    it('re-encodes a frame that does not fit at lower quality', async () => {
        const { replay, focus } = controller({ slotCapacity: 4096 });
        focus(fakeWindow([{ label: 'busy', width: 300, height: 200, big: true }]));
        await replay.capture();
        const [attachment] = await replay.attachments();
        const ring = readRing(attachment.data as Uint8Array)!;
        const frame = ring.frames[0];
        expect(
            Buffer.from(attachment.data as Uint8Array)
                .subarray(frame.offset, frame.offset + 20)
                .toString('latin1'),
        ).toContain(`busy@${FALLBACK_JPEG_QUALITY}`);
        expect(frame).toMatchObject({ width: 300, height: 200 });
    });

    it('skips a screenshot identical to the previous one', async () => {
        const { replay, focus, frames } = controller();
        focus(
            fakeWindow([
                { label: 'a', width: 100, height: 100 },
                { label: 'a', width: 100, height: 100 },
                { label: 'b', width: 100, height: 100 },
            ]),
        );
        await replay.capture();
        await replay.capture();
        await replay.capture();
        expect((await frames()).map((frame) => frame.timeMs)).toEqual([
            1_796_650_001_000, 1_796_650_003_000,
        ]);
    });

    it('falls back to the window focused last, then to any visible one, never a hidden one', async () => {
        const { replay, focus, windows, frames } = controller();
        replay.install();
        const hidden = fakeWindow([{ label: 'hidden', width: 10, height: 10 }]);
        hidden.state.visible = false;
        const minimized = fakeWindow([{ label: 'min', width: 10, height: 10 }]);
        minimized.state.minimized = true;
        windows.push(hidden, minimized);
        await replay.capture();
        expect(hidden.webContents.capturePage).not.toHaveBeenCalled();
        expect(minimized.webContents.capturePage).not.toHaveBeenCalled();
        expect(await replay.attachments()).toEqual([]);

        const other = fakeWindow([{ label: 'other', width: 10, height: 10 }]);
        windows.push(other);
        await replay.capture();
        expect(other.webContents.capturePage).toHaveBeenCalledTimes(1);

        const last = fakeWindow([{ label: 'last', width: 10, height: 10 }]);
        focus(last);
        focus(null);
        await replay.capture();
        expect(last.webContents.capturePage).toHaveBeenCalledTimes(1);
        expect(await frames()).toHaveLength(2);
    });

    it('pauses and resumes the timer, and drops a screenshot taken as it paused', async () => {
        const { replay, focus, timers, frames } = controller();
        replay.install();
        const window = fakeWindow();
        focus(window);
        let finish!: (image: unknown) => void;
        window.webContents.capturePage.mockImplementationOnce(
            () => new Promise((resolve) => (finish = resolve as never)),
        );
        const pending = replay.capture();
        await vi.waitFor(() => expect(window.webContents.capturePage).toHaveBeenCalled());
        replay.pause();
        finish(nativeImage({ label: 'secret', width: 100, height: 100 }, []));
        await pending;
        expect(timers.clear).toHaveBeenCalledTimes(1);
        await replay.capture();
        expect(await frames()).toEqual([]);
        expect(replay.isPaused).toBe(true);

        replay.resume();
        expect(timers.set).toHaveBeenCalledTimes(2);
        await replay.capture();
        expect(await frames()).toHaveLength(1);
    });

    it('drops a screenshot started before a pause even when replay resumes before it arrives', async () => {
        const { replay, focus, frames } = controller();
        replay.install();
        const window = fakeWindow();
        focus(window);
        let finish!: (image: unknown) => void;
        window.webContents.capturePage.mockImplementationOnce(
            () => new Promise((resolve) => (finish = resolve as never)),
        );
        const pending = replay.capture();
        await vi.waitFor(() => expect(window.webContents.capturePage).toHaveBeenCalled());
        replay.pause();
        replay.resume();
        finish(nativeImage({ label: 'secret', width: 100, height: 100 }, []));
        await pending;
        expect(await frames()).toEqual([]);
    });

    it('takes no screenshot of a window hidden while its renderer was being asked', async () => {
        const { replay, focus, frames } = controller();
        const window = fakeWindow();
        focus(window);
        window.busy.on = true;
        const pending = replay.capture();
        await vi.waitFor(() => expect(window.webContents.executeJavaScript).toHaveBeenCalled());
        window.state.minimized = true;
        window.busy.answer();
        await pending;
        expect(window.webContents.capturePage).not.toHaveBeenCalled();
        expect(await frames()).toEqual([]);
    });

    it('takes no screenshot of a renderer busy running JavaScript until it answers', async () => {
        // A screenshot of a hung renderer can keep Chromium from reporting it unresponsive.
        const { replay, focus, frames } = controller();
        const window = fakeWindow([
            { label: 'a', width: 10, height: 10 },
            { label: 'b', width: 10, height: 10 },
        ]);
        focus(window);
        window.busy.on = true;
        await replay.capture();
        await replay.capture();
        expect(window.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
        expect(window.webContents.capturePage).not.toHaveBeenCalled();
        window.busy.on = false;
        window.busy.answer();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await replay.capture();
        expect(await frames()).toHaveLength(1);
    });

    it('logs a failing screenshot once until one succeeds', async () => {
        const { replay, focus, log } = controller();
        const window = fakeWindow();
        focus(window);
        window.state.fail = true;
        await replay.capture();
        await replay.capture();
        expect(log.log).toHaveBeenCalledTimes(1);
    });

    it('keeps the recording on disk, frame by frame, under the run id', async () => {
        const { replay, focus } = controller();
        replay.prepareDirectory();
        focus(fakeWindow());
        await replay.capture();
        const file = readFileSync(join(replay.directory, REPLAY_FILE));
        expect(readRing(file)!.frames).toHaveLength(1);
        expect(await readReplayDirectory(replay.directory, { runId: replay.runId })).toHaveLength(
            1,
        );
        expect(await readReplayDirectory(replay.directory, { runId: randomUUID() })).toEqual([]);
        expect(await readReplayDirectory(replay.directory, { runId: 'not-a-uuid' })).toEqual([]);
        replay.close();
    });

    it('records each of two concurrent instances in its own run directory', async () => {
        const root = tempDir();
        const first = controller({}, root);
        const second = controller({}, root);
        first.replay.prepareDirectory();
        second.replay.prepareDirectory();
        first.focus(fakeWindow([{ label: 'one', width: 100, height: 100 }]));
        second.focus(fakeWindow([{ label: 'two', width: 200, height: 100 }]));
        await first.replay.capture();
        await second.replay.capture();
        expect(first.replay.directory).not.toBe(second.replay.directory);
        const width = async (replay: ReplayController) =>
            readRing(readFileSync(join(replay.directory, REPLAY_FILE)))!.frames[0].width;
        expect(await width(first.replay)).toBe(100);
        expect(await width(second.replay)).toBe(200);
    });
});

describe('reports', () => {
    const recorded = async () => {
        const test = createTestClient();
        const ctl = controller();
        ctl.focus(fakeWindow());
        await ctl.replay.capture();
        test.client.replay = ctl.replay;
        return { ...test, ctl };
    };
    const replayFields = (body: FormData) =>
        [...body.keys()].filter((key) => key.startsWith('bugsplat-replay'));

    it('attaches the recording to crash reports but not to feedback', async () => {
        const { client, lastBody } = await recorded();
        await client.post(new Error('boom'));
        expect(replayFields(lastBody())).toEqual([REPLAY_FILE]);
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

    type Handler = (event: unknown, payload?: unknown) => unknown;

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

    async function scenario(
        pendingOffsetMs: number,
        sameRun = true,
        postedFrom: 'pending' | 'next-launch' = 'next-launch',
        /** Saved with the report, on the session clock; the file time is then off by an hour. */
        sessionOffsetMs?: number,
    ) {
        const test = createTestClient();
        const root = tempDir();
        const hung = controller({}, root);
        hung.replay.prepareDirectory();
        hung.focus(fakeWindow());
        await hung.replay.capture();
        hung.replay.close();
        const newest = readRing(readFileSync(join(hung.replay.directory, REPLAY_FILE)))!.frames[0]
            .timeMs;
        const pendingPath = join(tempDir('bugsplat-hang-'), 'pending-main-hang.json');
        writeFileSync(
            pendingPath,
            serializePendingHang(buildMainHangReport(9000, 'timeout', []), {
                ...session,
                replayRunId: sameRun ? hung.replay.runId : randomUUID(),
                ...(sessionOffsetMs === undefined ? {} : { sessionMs: newest + sessionOffsetMs }),
            }),
        );
        const at = (newest + pendingOffsetMs) / 1000;
        utimesSync(pendingPath, at, at);

        const dead: RunLiveness = { acquire: () => () => undefined, isLive: () => false };
        const runs = new RunRegistry({ root, logger: logger(), liveness: dead });
        runs.claim();
        const next = controller({}, root, runs.runId);
        next.replay.prepareDirectory();
        test.client.replay = next.replay;
        test.client.runs = runs;
        expect(await postPendingHang(test.client, pendingPath, postedFrom, test.logger)).toBe(1);
        next.replay.close();
        return [...test.lastBody().keys()].filter((key) => key.startsWith('bugsplat-replay'));
    }

    it("attaches the recording in the hung run's directory", async () => {
        expect(await scenario(5000)).toEqual([REPLAY_FILE]);
    });

    it('attaches nothing when the run went on recording after the hang was saved', async () => {
        expect(await scenario(-60_000)).toEqual([]);
    });

    it("attaches the hung run's recording, not its own, when another instance posts it", async () => {
        // The instance that recovers first claims the shared pending file of a hung one.
        expect(await scenario(5000, true, 'pending')).toEqual([REPLAY_FILE]);
    });

    it('goes by the session time saved with the report, not the file time, after a clock change', async () => {
        // The wall clock went back an hour: the file looks older than the recording.
        expect(await scenario(-3_600_000, true, 'next-launch', 5000)).toEqual([REPLAY_FILE]);
        // It went forward: the file looks newer than screenshots taken after the hang.
        expect(await scenario(3_600_000, true, 'next-launch', -60_000)).toEqual([]);
    });

    it('attaches nothing when another run recorded it', async () => {
        expect(await scenario(5000, false)).toEqual([]);
    });
});
