import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
    NOT_OPTED_IN_PREFIX,
    buildHangError,
    collectStack,
    formatCollectedStack,
    installUnresponsive,
} from '../../src/main/signals/unresponsive';
import { createTestClient } from '../helpers/client';

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('collectStack', () => {
    it('maps every outcome to a status', async () => {
        expect(await collectStack(null, 10)).toEqual({ status: 'unsupported' });
        expect(await collectStack({}, 10)).toEqual({ status: 'unsupported' });
        expect(
            await collectStack({ collectJavaScriptCallStack: async () => 'at foo (a.js:1:1)' }, 10),
        ).toEqual({ status: 'collected', stack: 'at foo (a.js:1:1)' });
        expect(
            await collectStack(
                { collectJavaScriptCallStack: () => new Promise(() => undefined) },
                10,
            ),
        ).toEqual({
            status: 'timeout',
        });
        expect(
            await collectStack({ collectJavaScriptCallStack: async () => undefined }, 10),
        ).toEqual({
            status: 'unavailable',
        });
        expect(
            await collectStack(
                {
                    collectJavaScriptCallStack: async () =>
                        `${NOT_OPTED_IN_PREFIX} for JS call stacks in crash reports`,
                },
                10,
            ),
        ).toEqual({ status: 'not-opted-in' });
        expect(
            await collectStack(
                {
                    collectJavaScriptCallStack: async () => {
                        throw new Error('gone');
                    },
                },
                10,
            ),
        ).toEqual({ status: 'unavailable' });
    });
});

describe('formatCollectedStack / buildHangError', () => {
    it('normalizes frames', () => {
        expect(formatCollectedStack('at a (x.js:1:1)\n  b (y.js:2:2)\n\n')).toBe(
            '    at a (x.js:1:1)\n    at b (y.js:2:2)',
        );
        const withStack = buildHangError('Renderer unresponsive: T', 'at hot (x.js:1:1)');
        expect(withStack.name).toBe('RendererUnresponsive');
        expect(withStack.stack).toBe(
            'RendererUnresponsive: Renderer unresponsive: T\n    at hot (x.js:1:1)',
        );
    });
});

function fakeContents(stack: () => Promise<string | void>) {
    return Object.assign(new EventEmitter(), {
        id: 9,
        getURL: () => 'app://page',
        getTitle: () => 'Page',
        getType: () => 'window',
        mainFrame: { collectJavaScriptCallStack: stack },
        isDestroyed: () => false,
        forcefullyCrashRenderer: vi.fn(),
    });
}

/** A renderer stuck outside JavaScript: Electron's stack collection never settles. */
const hungInNativeCode = () => fakeContents(() => new Promise<string>(() => undefined));

/** First hang outside JavaScript, every later one with a JS stack. */
const nativeHangThenJsHang = () => {
    let calls = 0;
    return fakeContents(() =>
        calls++ === 0 ? new Promise<string>(() => undefined) : Promise.resolve('at hot (x.js:1:1)'),
    );
};

function setup(
    overrides = {},
    contents = fakeContents(async () => 'at hot (x.js:1:1)'),
    isMasBuild = false,
    nativeStarted = true,
) {
    const test = createTestClient();
    test.client.nativeStarted = nativeStarted;
    const report = vi
        .spyOn(test.client, 'report')
        .mockResolvedValue({ error: null, response: null, original: '' } as never);
    const app = new EventEmitter();
    let now = 0;
    installUnresponsive(
        test.client,
        { stackTimeoutMs: 10, endHungRenderers: false, ...overrides },
        test.client.logger,
        {
            app: app as never,
            existing: () => [contents as never],
            isVisible: () => true,
            now: () => now,
            isMasBuild: () => isMasBuild,
        },
    );
    return { ...test, report, app, contents, advance: (ms: number) => (now += ms) };
}

describe('installUnresponsive', () => {
    it('reports a hang with the collected JS stack and dedupes until responsive', async () => {
        const { contents, report, advance } = setup();
        contents.emit('unresponsive');
        contents.emit('unresponsive');
        await flush();
        expect(report).toHaveBeenCalledTimes(1);
        const input = report.mock.calls[0][0];
        expect(input.origin).toBe('unresponsive');
        expect(input.error?.stack).toBe(
            'RendererUnresponsive: Renderer unresponsive: Page\n    at hot (x.js:1:1)',
        );
        expect(input.contextAttributes).toMatchObject({
            'bugsplat.reason': 'unresponsive',
            'bugsplat.url': 'app://page',
            'bugsplat.webContentsId': '9',
        });
        contents.emit('responsive');
        advance(1000);
        contents.emit('unresponsive');
        await flush();
        expect(report).toHaveBeenCalledTimes(1);
        contents.emit('responsive');
        advance(61_000);
        contents.emit('unresponsive');
        await flush();
        expect(report).toHaveBeenCalledTimes(2);
    });

    it('tracks webContents created later', async () => {
        const { app, report } = setup();
        const later = fakeContents(async () => 'at x (y.js:1:1)');
        app.emit('web-contents-created', {}, later);
        later.emit('unresponsive');
        await flush();
        expect(report).toHaveBeenCalledTimes(1);
    });

    it('sends no report without a stack, and says how to get one', async () => {
        const { contents, report, logger } = setup(
            {},
            fakeContents(async () => `${NOT_OPTED_IN_PREFIX} for JS call stacks in crash reports`),
        );
        contents.emit('unresponsive');
        await flush();
        expect(report).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('withJsCallStackPolicy()'),
        );

        const native = setup({}, hungInNativeCode());
        native.contents.emit('unresponsive');
        await flush();
        expect(native.report).not.toHaveBeenCalled();
    });

    describe('endHungRenderers', () => {
        it('ends a renderer stuck outside JavaScript, sending its minidump instead of a report', async () => {
            const { contents, report } = setup({ endHungRenderers: true }, hungInNativeCode());
            contents.emit('unresponsive');
            await flush();
            expect(report).not.toHaveBeenCalled();
            expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
        });

        it('leaves the renderer running when its JS stack was collected', async () => {
            const { contents, report } = setup({ endHungRenderers: true });
            contents.emit('unresponsive');
            await flush();
            expect(report).toHaveBeenCalledTimes(1);
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a renderer whose stack could not be collected for another reason', async () => {
            const notOptedIn = setup(
                { endHungRenderers: true },
                fakeContents(
                    async () => `${NOT_OPTED_IN_PREFIX} for JS call stacks in crash reports`,
                ),
            );
            notOptedIn.contents.emit('unresponsive');
            const unsupported = fakeContents(async () => 'unused');
            unsupported.mainFrame = {} as never;
            const notCollected = setup({ endHungRenderers: true }, unsupported);
            notCollected.contents.emit('unresponsive');
            await flush();
            expect(notOptedIn.report).not.toHaveBeenCalled();
            expect(notOptedIn.contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
            expect(notCollected.report).not.toHaveBeenCalled();
            expect(notCollected.contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('is off by default', async () => {
            const { contents } = setup({}, hungInNativeCode());
            contents.emit('unresponsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a renderer that recovered while the stack was collected', async () => {
            const { contents } = setup({ endHungRenderers: true }, hungInNativeCode());
            contents.emit('unresponsive');
            contents.emit('responsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a renderer that recovered and hung again while the first stack was collected', async () => {
            const { contents, report } = setup({ endHungRenderers: true }, nativeHangThenJsHang());
            contents.emit('unresponsive');
            contents.emit('responsive');
            contents.emit('unresponsive');
            await flush();
            expect(report).toHaveBeenCalledTimes(1);
            expect(report.mock.calls[0][0].error?.stack).toContain('at hot (x.js:1:1)');
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('handles the next hang when the previous one recovered before its stack timed out', async () => {
            const { contents } = setup({ endHungRenderers: true }, hungInNativeCode());
            contents.emit('unresponsive');
            contents.emit('responsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
            // No minidump was written, so no one-per-minute limit applies to the next hang.
            contents.emit('unresponsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
        });

        it('handles the next hang after ending a renderer', async () => {
            const { contents, report, advance } = setup(
                { endHungRenderers: true },
                hungInNativeCode(),
            );
            contents.emit('unresponsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
            contents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 2 });
            // The page is reloaded and hangs again, past the one-report-per-minute limit.
            advance(61_000);
            contents.emit('unresponsive');
            await flush();
            expect(report).not.toHaveBeenCalled();
            expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(2);
        });

        it('leaves the renderer running when native crash reporting is not running', async () => {
            const { contents, logger } = setup(
                { endHungRenderers: true },
                hungInNativeCode(),
                false,
                false,
            );
            contents.emit('unresponsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                '[bugsplat]',
                expect.stringContaining('native crash reporting is not running'),
            );
        });

        it('leaves the renderer running in Mac App Store builds, which cannot write the dump', async () => {
            const { contents, logger } = setup(
                { endHungRenderers: true },
                hungInNativeCode(),
                true,
            );
            contents.emit('unresponsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                '[bugsplat]',
                expect.stringContaining('Mac App Store'),
            );
        });
    });
});
