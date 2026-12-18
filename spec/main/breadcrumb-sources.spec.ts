import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { BreadcrumbRecorder } from '../../src/main/breadcrumbs';
import {
    resolveBreadcrumbs,
    type BreadcrumbsOptions,
    type ResolvedBreadcrumbOptions,
} from '../../src/main/options';
import {
    installBreadcrumbSources,
    type BreadcrumbSourceDeps,
} from '../../src/main/signals/breadcrumb-sources';
import { createTestClient } from '../helpers/client';

function setup(
    options: BreadcrumbsOptions = {},
    ready = false,
    before: (app: EventEmitter) => void = () => undefined,
    trustFrame?: BreadcrumbSourceDeps['trustFrame'],
) {
    const test = createTestClient();
    const recorder = new BreadcrumbRecorder();
    const entries = () => recorder.entries();
    const resolved = resolveBreadcrumbs(options) as ResolvedBreadcrumbOptions;
    recorder.configure(resolved, { sdkVersion: '1', logger: test.client.logger });
    const app = Object.assign(new EventEmitter(), {
        whenReady: vi.fn(() => Promise.resolve()),
        isReady: vi.fn(() => ready),
    });
    before(app);
    const powerMonitor = new EventEmitter();
    const autoUpdater = new EventEmitter();
    const net = {
        fetch: vi.fn(async (url: string) => ({ status: url.includes('missing') ? 404 : 200 })),
    };
    const fakeConsole = {
        warn: vi.fn(),
        error: vi.fn(),
        log: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
    };
    const consoleSpies = { ...fakeConsole };
    const deps: BreadcrumbSourceDeps = {
        app: app as never,
        windows: () => [],
        powerMonitor: () => powerMonitor,
        autoUpdater: () => autoUpdater,
        net: () => net,
        tracker: { app: app as never, existing: () => [] },
        console: fakeConsole as never,
        trustFrame,
    };
    const dispose = installBreadcrumbSources(
        test.client,
        recorder,
        resolved,
        test.client.logger,
        deps,
    );
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    return {
        ...test,
        recorder,
        app,
        powerMonitor,
        autoUpdater,
        net,
        fakeConsole,
        consoleSpies,
        dispose,
        entries,
        settle,
    };
}

const fakeWindow = (id: number) => Object.assign(new EventEmitter(), { id });
const fakeContents = (type = 'window') =>
    Object.assign(new EventEmitter(), { id: 3, getType: () => type });

describe('automatic breadcrumbs', () => {
    it('follows windows from creation to close', () => {
        const { app, entries } = setup();
        const window = fakeWindow(4);
        app.emit('browser-window-created', {}, window);
        for (const event of [
            'focus',
            'blur',
            'enter-full-screen',
            'unresponsive',
            'responsive',
            'closed',
        ]) {
            window.emit(event);
        }
        expect(entries().map((e) => [e.category, e.level, e.message, e.data])).toEqual([
            ['window', 'info', 'Window created', { id: 4 }],
            ['window', 'info', 'Window focused', { id: 4 }],
            ['window', 'info', 'Window lost focus', { id: 4 }],
            ['window', 'info', 'Window entered full screen', { id: 4 }],
            ['window', 'warning', 'Window unresponsive', { id: 4 }],
            ['window', 'info', 'Window responsive again', { id: 4 }],
            ['window', 'info', 'Window closed', { id: 4 }],
        ]);
    });

    it('records gone processes ahead of the listeners that were already there', () => {
        let seen = -1;
        const { app, entries } = setup({}, false, (emitter) =>
            emitter.on('render-process-gone', () => (seen = entries().length)),
        );
        app.emit('render-process-gone', {}, { id: 9 }, { reason: 'crashed', exitCode: 11 });
        app.emit(
            'child-process-gone',
            {},
            {
                type: 'Utility',
                reason: 'clean-exit',
                exitCode: 0,
                serviceName: 'worker',
            },
        );
        expect(seen).toBe(1);
        expect(entries().map((e) => [e.level, e.message, e.data])).toEqual([
            [
                'error',
                'Renderer process gone',
                { reason: 'crashed', exitCode: 11, webContentsId: 9 },
            ],
            [
                'info',
                'Child process gone',
                { type: 'Utility', reason: 'clean-exit', exitCode: 0, name: 'worker' },
            ],
        ]);
    });

    it('records suspend, resume, screen lock and quit', async () => {
        const { app, powerMonitor, entries, settle } = setup();
        await settle();
        powerMonitor.emit('suspend');
        powerMonitor.emit('resume');
        powerMonitor.emit('lock-screen');
        powerMonitor.emit('unlock-screen');
        app.emit('before-quit');
        expect(entries().map((e) => `${e.category}: ${e.message}`)).toEqual([
            'lifecycle: System suspended',
            'lifecycle: System resumed',
            'lifecycle: Screen locked',
            'lifecycle: Screen unlocked',
            'lifecycle: App quitting',
        ]);
    });

    it('records update events and leaves an unhandled update error thrown, as before', () => {
        const { autoUpdater, entries } = setup();
        autoUpdater.emit('checking-for-update');
        autoUpdater.emit('update-downloaded', {}, 'notes', '2.0.0');
        expect(() => autoUpdater.emit('error', new Error('no network'))).toThrow('no network');
        const handled = vi.fn();
        autoUpdater.on('error', handled);
        expect(() => autoUpdater.emit('error', new Error('again'))).not.toThrow();
        expect(handled).toHaveBeenCalled();
        autoUpdater.removeListener('error', handled);
        const once = vi.fn();
        autoUpdater.once('error', once);
        expect(() => autoUpdater.emit('error', new Error('once'))).not.toThrow();
        expect(once).toHaveBeenCalled();
        expect(entries().map((e) => [e.message, e.data])).toEqual([
            ['Checking for an update', undefined],
            ['Update downloaded', { release: '2.0.0' }],
            ['Update failed', { error: 'no network' }],
            ['Update failed', { error: 'again' }],
            ['Update failed', { error: 'once' }],
        ]);
    });

    it('records pages that fail to load, but not aborted navigations', () => {
        const { app, entries } = setup();
        const contents = fakeContents();
        app.emit('web-contents-created', {}, contents);
        contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://a.test/x', true);
        contents.emit(
            'did-fail-load',
            {},
            -105,
            'ERR_NAME_NOT_RESOLVED',
            'https://a.test/x?token=1',
            true,
        );
        expect(entries().map((e) => [e.category, e.level, e.message, e.data])).toEqual([
            [
                'navigation',
                'error',
                'Page failed to load',
                {
                    url: 'https://a.test/x',
                    code: -105,
                    description: 'ERR_NAME_NOT_RESOLVED',
                    mainFrame: true,
                },
            ],
        ]);
    });

    it("keeps renderer console messages from the minimum level up in category log, but not the SDK's own", () => {
        const { app, entries } = setup();
        const contents = fakeContents();
        app.emit('web-contents-created', {}, contents);
        contents.emit('console-message', {
            level: 'info',
            message: 'hello',
            sourceId: 'app://x.js',
            lineNumber: 1,
        });
        contents.emit('console-message', {
            level: 'warning',
            message: 'Deprecated API',
            sourceId: 'app://x.js?v=2',
            lineNumber: 7,
        });
        contents.emit('console-message', { level: 'error', message: '[bugsplat renderer] noise' });
        contents.emit('console-message', {}, 3, 'old style', 12, 'app://y.js');
        const guest = fakeContents('webview');
        app.emit('web-contents-created', {}, guest);
        guest.emit('console-message', { level: 'error', message: 'third party' });
        expect(entries().map((e) => [e.category, e.level, e.message, e.data])).toEqual([
            [
                'log',
                'warning',
                'Deprecated API',
                { process: 'renderer', source: 'app://x.js', line: 7 },
            ],
            ['log', 'error', 'old style', { process: 'renderer', source: 'app://y.js', line: 12 }],
        ]);
    });

    it('stops recording console messages of pages it was tracking once disposed', () => {
        const { app, entries, dispose } = setup();
        const contents = fakeContents();
        app.emit('web-contents-created', {}, contents);
        dispose();
        contents.emit('console-message', { level: 'error', message: 'after dispose' });
        expect(entries()).toEqual([]);
    });

    it('keeps console messages only from frames the trust policy accepts', () => {
        const trustFrame = vi.fn(({ senderFrame }: { senderFrame: unknown }) =>
            (senderFrame as { url: string }).url.startsWith('app://'),
        );
        const { app, entries } = setup({}, false, undefined, trustFrame);
        const contents = fakeContents();
        app.emit('web-contents-created', {}, contents);
        contents.emit('console-message', {
            level: 'error',
            message: 'from the app',
            frame: { url: 'app://index.html' },
        });
        contents.emit('console-message', {
            level: 'error',
            message: 'from sign-in',
            frame: { url: 'https://login.example.com/' },
        });
        expect(entries().map((e) => e.message)).toEqual(['from the app']);
        expect(trustFrame).toHaveBeenCalledWith(expect.objectContaining({ sender: contents }));
    });

    it("keeps the main process's console warnings and errors, and never its own diagnostics", () => {
        const { fakeConsole, consoleSpies, client, entries, dispose } = setup({ logLevel: 'info' });
        const original = consoleSpies.warn;
        const target = fakeConsole as unknown as Console;
        target.warn('disk is %s', 'full');
        target.info('started');
        target.debug('ignored below info');
        target.error('[bugsplat]', 'failed to post report');
        expect(original).toHaveBeenCalledWith('disk is %s', 'full');
        expect(entries().map((e) => [e.category, e.level, e.message, e.data])).toEqual([
            ['log', 'warning', 'disk is full', { process: 'main' }],
            ['log', 'info', 'started', { process: 'main' }],
        ]);
        dispose();
        target.warn('after dispose');
        expect(entries()).toHaveLength(2);
        expect(client).toBeDefined();
    });

    it('never turns a console call that succeeded into an exception', () => {
        const { fakeConsole, consoleSpies, entries } = setup({ logLevel: 'info' });
        let inspections = 0;
        const fussy = {
            [Symbol.for('nodejs.util.inspect.custom')]: () => {
                if (++inspections > 1) {
                    throw new Error('inspected twice');
                }
                return 'fussy';
            },
        };
        // The real console inspects it once; the SDK's second look throws.
        consoleSpies.warn.mockImplementationOnce(() => void inspections++);
        expect(() => (fakeConsole as unknown as Console).warn(fussy)).not.toThrow();
        expect(entries()).toEqual([]);
    });

    it("records the main process's failed net requests, and stops when disposed", async () => {
        const { net, entries, dispose } = setup();
        await net.fetch('https://api.test/orders?id=1');
        await net.fetch('https://api.test/missing?id=1');
        expect(entries().map((e) => [e.category, e.level, e.message, e.data])).toEqual([
            [
                'network',
                'warning',
                'Request failed: GET https://api.test/missing',
                { status: 404, api: 'net.fetch' },
            ],
        ]);
        dispose();
        expect(vi.isMockFunction(net.fetch)).toBe(true);
    });

    it('adds a breadcrumb for each error report the SDK sends', async () => {
        const { client, entries } = setup();
        await client.post(new TypeError('bad thing\nmore'));
        await client.postFeedback('Love it');
        expect(entries().map((e) => [e.category, e.level, e.message, e.data])).toEqual([
            ['error', 'error', 'TypeError: bad thing', { origin: 'main.manual' }],
        ]);
    });

    it('installs only the sources that are on', async () => {
        const { app, powerMonitor, net, fakeConsole, client, entries, settle } = setup({
            automatic: {
                window: false,
                lifecycle: false,
                network: false,
                console: false,
                error: false,
            },
        });
        await settle();
        app.emit('browser-window-created', {}, fakeWindow(1));
        powerMonitor.emit('suspend');
        (fakeConsole as unknown as Console).error('x');
        await client.post(new Error('y'));
        expect(vi.isMockFunction(net.fetch)).toBe(true);
        expect(entries()).toEqual([]);
    });
});
