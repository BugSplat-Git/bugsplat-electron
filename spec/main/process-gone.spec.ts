import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { resolveOptions } from '../../src/main/options';
import { installProcessGone } from '../../src/main/signals/process-gone';
import { createTestClient } from '../helpers/client';

const wc = () => ({
    id: 3,
    getURL: () => 'app://index.html',
    getTitle: () => 'Main Window',
    getType: () => 'window',
});

function setup(processGone = {}, native: false | undefined = undefined, nativeStarted = true) {
    const test = createTestClient();
    test.client.nativeStarted = native !== false && nativeStarted;
    const report = vi
        .spyOn(test.client, 'report')
        .mockResolvedValue({ error: null, response: null, original: '' } as never);
    const app = new EventEmitter();
    const options = resolveOptions(
        { database: 'fred', processGone, native },
        { appName: 'a', appVersion: '1' },
    );
    const dispose = installProcessGone(test.client, options.processGone, test.client.logger, {
        app: app as never,
        isVisible: () => true,
    });
    return { ...test, report, app, dispose, options };
}

describe('installProcessGone', () => {
    it('reports only minidump-less renderer reasons by default', () => {
        const { app, report, options } = setup();
        expect(options.processGone.renderer).toEqual([
            'abnormal-exit',
            'launch-failed',
            'integrity-failure',
        ]);
        for (const reason of ['clean-exit', 'killed', 'crashed', 'oom', 'memory-eviction']) {
            app.emit('render-process-gone', {}, wc(), { reason, exitCode: 1 });
        }
        expect(report).not.toHaveBeenCalled();
        app.emit('render-process-gone', {}, wc(), { reason: 'abnormal-exit', exitCode: 5 });
        expect(report).toHaveBeenCalledTimes(1);
        const input = report.mock.calls[0][0];
        expect(input.origin).toBe('render-process-gone');
        expect(input.error?.name).toBe('RenderProcessGone');
        expect(input.error?.message).toBe(
            'Renderer process gone: abnormal-exit (exit code 5) — Main Window',
        );
        expect(input.error?.stack).toContain('at render-process-gone.abnormal-exit (electron)');
        expect(input.contextAttributes).toMatchObject({
            'bugsplat.processType': 'renderer',
            'bugsplat.reason': 'abnormal-exit',
            'bugsplat.exitCode': '5',
            'bugsplat.url': 'app://index.html',
            'bugsplat.title': 'Main Window',
            'bugsplat.visible': 'true',
            'bugsplat.webContentsId': '3',
        });
    });

    it('also reports crashed/oom when native reporting is disabled', () => {
        const { app, report, options } = setup({}, false);
        expect(options.processGone.renderer).toContain('crashed');
        app.emit('render-process-gone', {}, wc(), { reason: 'oom', exitCode: -1 });
        expect(report).toHaveBeenCalledTimes(1);
    });

    it('also reports crashed/oom by default when native reporting failed to start', () => {
        const { app, report } = setup({}, undefined, false);
        app.emit('render-process-gone', {}, wc(), { reason: 'crashed', exitCode: 11 });
        app.emit('child-process-gone', {}, { type: 'Utility', reason: 'oom', exitCode: -1 });
        expect(report).toHaveBeenCalledTimes(2);
    });

    it('keeps an explicit list as it is when native reporting failed to start', () => {
        const { app, report } = setup({ renderer: ['abnormal-exit'] }, undefined, false);
        app.emit('render-process-gone', {}, wc(), { reason: 'crashed', exitCode: 11 });
        expect(report).not.toHaveBeenCalled();
    });

    it('supports "all" and explicit lists and false', () => {
        const all = setup({ renderer: 'all', child: false });
        all.app.emit('render-process-gone', {}, wc(), { reason: 'crashed', exitCode: 1 });
        all.app.emit('render-process-gone', {}, wc(), { reason: 'clean-exit', exitCode: 0 });
        all.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 });
        expect(all.report).toHaveBeenCalledTimes(1);
        const explicit = setup({ renderer: ['killed'] });
        explicit.app.emit('render-process-gone', {}, wc(), { reason: 'killed', exitCode: 9 });
        explicit.app.emit('render-process-gone', {}, wc(), {
            reason: 'abnormal-exit',
            exitCode: 9,
        });
        expect(explicit.report).toHaveBeenCalledTimes(1);
    });

    it('reports child processes with type and service name', () => {
        const { app, report } = setup();
        app.emit(
            'child-process-gone',
            {},
            {
                type: 'Utility',
                reason: 'abnormal-exit',
                exitCode: 2,
                serviceName: 'my-worker',
                name: 'worker',
            },
        );
        const input = report.mock.calls[0][0];
        expect(input.origin).toBe('child-process-gone');
        expect(input.error?.message).toBe(
            'Utility process gone: abnormal-exit (exit code 2) — my-worker',
        );
        expect(input.contextAttributes).toMatchObject({
            'bugsplat.processType': 'Utility',
            'bugsplat.serviceName': 'my-worker',
            'bugsplat.name': 'worker',
        });
    });

    it('rate limits storms and never throws', () => {
        const { app, report } = setup();
        report.mockRejectedValue(new Error('post failed'));
        for (let i = 0; i < 10; i++) {
            expect(() =>
                app.emit('render-process-gone', {}, wc(), { reason: 'launch-failed', exitCode: 1 }),
            ).not.toThrow();
        }
        expect(report).toHaveBeenCalledTimes(5);
    });

    it('disposes listeners', () => {
        const { app, dispose } = setup();
        expect(app.listenerCount('render-process-gone')).toBe(1);
        dispose();
        expect(app.listenerCount('render-process-gone')).toBe(0);
        expect(app.listenerCount('child-process-gone')).toBe(0);
    });

    describe('with the SDK uploading native dumps', () => {
        const withUploader = (processGone = {}) => {
            const test = setup(processGone);
            const onProcessGone = vi.fn(async () => 1);
            test.client.nativeUploader = { onProcessGone } as never;
            test.client.dumpsCarryReplay = true;
            return { ...test, onProcessGone };
        };

        it('sends the dump of a crashed renderer or child process', () => {
            const { app, onProcessGone } = withUploader();
            app.emit('render-process-gone', {}, wc(), { reason: 'crashed', exitCode: 11 });
            app.emit('child-process-gone', {}, { type: 'GPU', reason: 'oom', exitCode: -1 });
            app.emit('render-process-gone', {}, wc(), { reason: 'clean-exit', exitCode: 0 });
            expect(onProcessGone).toHaveBeenCalledTimes(2);
        });

        it('leaves the recording off companion reports of processes that leave a dump', () => {
            const { app, report } = withUploader({ renderer: ['crashed', 'abnormal-exit'] });
            app.emit('render-process-gone', {}, wc(), { reason: 'crashed', exitCode: 11 });
            app.emit('render-process-gone', {}, wc(), { reason: 'abnormal-exit', exitCode: 1 });
            expect(report.mock.calls[0][0].replay).toEqual([]);
            expect(report.mock.calls[1][0].replay).toBeUndefined();
            expect(report.mock.calls[0][0].breadcrumbs).toBeUndefined();
        });

        it('keeps the recording on those reports when the dumps do not carry it', () => {
            const { app, report, client } = withUploader({ renderer: ['crashed'] });
            client.dumpsCarryReplay = false;
            app.emit('render-process-gone', {}, wc(), { reason: 'crashed', exitCode: 11 });
            expect(report.mock.calls[0][0].replay).toBeUndefined();
        });

        it('leaves the breadcrumbs off those reports only when the dumps carry them', () => {
            const { app, report, client } = withUploader({
                renderer: ['crashed', 'abnormal-exit'],
            });
            client.dumpsCarryBreadcrumbs = true;
            app.emit('render-process-gone', {}, wc(), { reason: 'crashed', exitCode: 11 });
            app.emit('render-process-gone', {}, wc(), { reason: 'abnormal-exit', exitCode: 1 });
            expect(report.mock.calls[0][0].breadcrumbs).toEqual([]);
            expect(report.mock.calls[1][0].breadcrumbs).toBeUndefined();
        });
    });
});
