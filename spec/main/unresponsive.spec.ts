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
    it('normalizes frames and groups hangs without stacks by status', () => {
        expect(formatCollectedStack('at a (x.js:1:1)\n  b (y.js:2:2)\n\n')).toBe(
            '    at a (x.js:1:1)\n    at b (y.js:2:2)',
        );
        const withStack = buildHangError('Renderer unresponsive: T', {
            status: 'collected',
            stack: 'at hot (x.js:1:1)',
        });
        expect(withStack.name).toBe('RendererUnresponsive');
        expect(withStack.stack).toBe(
            'RendererUnresponsive: Renderer unresponsive: T\n    at hot (x.js:1:1)',
        );
        const without = buildHangError('Renderer unresponsive: T', { status: 'timeout' });
        expect(without.stack).toBe(
            'RendererUnresponsive: Renderer unresponsive: T\n    at unresponsive.timeout (electron)',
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
        {
            collectStack: true,
            stackTimeoutMs: 10,
            enableFeature: true,
            injectDocumentPolicyHeader: false,
            reportWithoutStack: true,
            crashRendererWithoutStack: false,
            ...overrides,
        },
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
            'bugsplat.stackStatus': 'collected',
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

    it('reports without a stack by default and warns once about the Document-Policy opt-in', async () => {
        const { contents, report, logger } = setup(
            {},
            fakeContents(async () => `${NOT_OPTED_IN_PREFIX} for JS call stacks in crash reports`),
        );
        contents.emit('unresponsive');
        await flush();
        expect(report.mock.calls[0][0].contextAttributes?.['bugsplat.stackStatus']).toBe(
            'not-opted-in',
        );
        expect(report.mock.calls[0][0].error?.stack).toContain(
            'at unresponsive.not-opted-in (electron)',
        );
        expect(logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('Document-Policy'),
        );
    });

    it('can drop hangs without a stack and skip collection entirely', async () => {
        const dropped = setup(
            { reportWithoutStack: false },
            fakeContents(async () => undefined),
        );
        dropped.contents.emit('unresponsive');
        await flush();
        expect(dropped.report).not.toHaveBeenCalled();

        const noCollect = setup({ collectStack: false });
        noCollect.contents.emit('unresponsive');
        await flush();
        expect(noCollect.report.mock.calls[0][0].contextAttributes?.['bugsplat.stackStatus']).toBe(
            'unavailable',
        );
    });

    describe('crashRendererWithoutStack', () => {
        it('reports the hang, then ends a renderer stuck outside JavaScript', async () => {
            const { contents, report } = setup(
                { crashRendererWithoutStack: true },
                hungInNativeCode(),
            );
            contents.emit('unresponsive');
            await flush();
            expect(report.mock.calls[0][0].contextAttributes?.['bugsplat.stackStatus']).toBe(
                'timeout',
            );
            expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
            expect(report.mock.invocationCallOrder[0]).toBeLessThan(
                contents.forcefullyCrashRenderer.mock.invocationCallOrder[0],
            );
        });

        it('still ends the renderer when hangs without a stack are not reported', async () => {
            const { contents, report } = setup(
                { crashRendererWithoutStack: true, reportWithoutStack: false },
                hungInNativeCode(),
            );
            contents.emit('unresponsive');
            await flush();
            expect(report).not.toHaveBeenCalled();
            expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
        });

        it('leaves the renderer running when its JS stack was collected', async () => {
            const { contents, report } = setup({ crashRendererWithoutStack: true });
            contents.emit('unresponsive');
            await flush();
            expect(report).toHaveBeenCalledTimes(1);
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a renderer whose stack could not be collected for another reason', async () => {
            const notOptedIn = setup(
                { crashRendererWithoutStack: true },
                fakeContents(
                    async () => `${NOT_OPTED_IN_PREFIX} for JS call stacks in crash reports`,
                ),
            );
            notOptedIn.contents.emit('unresponsive');
            const notCollected = setup({ crashRendererWithoutStack: true, collectStack: false });
            notCollected.contents.emit('unresponsive');
            await flush();
            expect(
                notOptedIn.report.mock.calls[0][0].contextAttributes?.['bugsplat.stackStatus'],
            ).toBe('not-opted-in');
            expect(notOptedIn.contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
            expect(
                notCollected.report.mock.calls[0][0].contextAttributes?.['bugsplat.stackStatus'],
            ).toBe('unavailable');
            expect(notCollected.contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('is off by default', async () => {
            const { contents } = setup({}, hungInNativeCode());
            contents.emit('unresponsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a renderer that recovered while the stack was collected', async () => {
            const { contents } = setup({ crashRendererWithoutStack: true }, hungInNativeCode());
            contents.emit('unresponsive');
            contents.emit('responsive');
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a renderer that recovered and hung again while the first stack was collected', async () => {
            const { contents, report } = setup(
                { crashRendererWithoutStack: true },
                nativeHangThenJsHang(),
            );
            contents.emit('unresponsive');
            contents.emit('responsive');
            contents.emit('unresponsive');
            await flush();
            expect(
                report.mock.calls.map(
                    (call) => call[0].contextAttributes?.['bugsplat.stackStatus'],
                ),
            ).toEqual(['collected', 'timeout']);
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a renderer that recovered and hung again while the first report was posted', async () => {
            const { contents, report, advance } = setup(
                { crashRendererWithoutStack: true },
                nativeHangThenJsHang(),
            );
            let finishFirstReport: () => void = () => undefined;
            report.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        finishFirstReport = () =>
                            resolve({ error: null, response: null, original: '' } as never);
                    }),
            );
            contents.emit('unresponsive');
            await flush();
            expect(report).toHaveBeenCalledTimes(1);
            contents.emit('responsive');
            // Past the one-report-per-minute limit, so the second hang is reported too.
            advance(61_000);
            contents.emit('unresponsive');
            await flush();
            finishFirstReport();
            await flush();
            expect(report).toHaveBeenCalledTimes(2);
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('leaves a reloaded renderer alone when the hung one went away while its report was posted', async () => {
            const { contents, report } = setup(
                { crashRendererWithoutStack: true },
                hungInNativeCode(),
            );
            let finishReport: () => void = () => undefined;
            report.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        finishReport = () =>
                            resolve({ error: null, response: null, original: '' } as never);
                    }),
            );
            contents.emit('unresponsive');
            await flush();
            expect(report).toHaveBeenCalledTimes(1);
            // The renderer crashed and the app reloaded the page: no `responsive` event.
            contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 });
            finishReport();
            await flush();
            expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        });

        it('handles the next hang after ending a renderer', async () => {
            const { contents, report, advance } = setup(
                { crashRendererWithoutStack: true },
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
            expect(report).toHaveBeenCalledTimes(2);
            expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(2);
        });

        it('leaves the renderer running when native crash reporting is not running', async () => {
            const { contents, logger } = setup(
                { crashRendererWithoutStack: true },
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
                { crashRendererWithoutStack: true },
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
