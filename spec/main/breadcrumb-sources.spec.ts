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

class FakeWebRequest {
    listeners: Record<string, ((details: unknown) => void) | null> = {};
    onCompleted(...args: unknown[]) {
        this.listeners.onCompleted = (typeof args[0] === 'function' ? args[0] : args[1]) as never;
    }
    onErrorOccurred(...args: unknown[]) {
        this.listeners.onErrorOccurred = (
            typeof args[0] === 'function' ? args[0] : args[1]
        ) as never;
    }
}

function setup(
    options: BreadcrumbsOptions = {},
    ready = false,
    before: (app: EventEmitter) => void = () => undefined,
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
    const defaultSession = { webRequest: new FakeWebRequest() };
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
        defaultSession: () => defaultSession as never,
        tracker: { app: app as never, existing: () => [] },
        console: fakeConsole as never,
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
        defaultSession,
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
        expect(entries().map((e) => [e.message, e.data])).toEqual([
            ['Checking for an update', undefined],
            ['Update downloaded', { release: '2.0.0' }],
            ['Update failed', { error: 'no network' }],
            ['Update failed', { error: 'again' }],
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

    it("keeps renderer console messages from the minimum level up as log lines, but not the SDK's own", () => {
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
        expect(entries().map((e) => [e.kind, e.category, e.level, e.message, e.data])).toEqual([
            ['log', 'console', 'warning', 'Deprecated API', { source: 'app://x.js', line: 7 }],
            ['log', 'console', 'error', 'old style', { source: 'app://y.js', line: 12 }],
        ]);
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
        expect(entries().map((e) => [e.category, e.level, e.message])).toEqual([
            ['main', 'warning', 'disk is full'],
            ['main', 'info', 'started'],
        ]);
        dispose();
        target.warn('after dispose');
        expect(entries()).toHaveLength(2);
        expect(client).toBeDefined();
    });

    it('records failed requests and error responses without the query string', async () => {
        const { defaultSession, entries, settle } = setup();
        await settle();
        const completed = defaultSession.webRequest.listeners.onCompleted!;
        const failed = defaultSession.webRequest.listeners.onErrorOccurred!;
        completed({ url: 'https://api.test/orders?id=1', method: 'GET', statusCode: 200 });
        completed({
            url: 'https://api.test/orders?id=1',
            method: 'POST',
            statusCode: 503,
            resourceType: 'xhr',
        });
        completed({ url: 'devtools://devtools/x', method: 'GET', statusCode: 404 });
        failed({ url: 'https://api.test/a', method: 'GET', error: 'net::ERR_ABORTED' });
        failed({
            url: 'https://api.test/b#x',
            method: 'GET',
            error: 'net::ERR_CONNECTION_REFUSED',
        });
        expect(entries().map((e) => [e.level, e.message, e.data])).toEqual([
            ['error', 'Request failed: POST https://api.test/orders', { status: 503, type: 'xhr' }],
            [
                'error',
                'Request failed: GET https://api.test/b',
                { error: 'net::ERR_CONNECTION_REFUSED' },
            ],
        ]);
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
        const { app, powerMonitor, defaultSession, fakeConsole, client, entries, settle } = setup({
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
        expect(defaultSession.webRequest.listeners.onCompleted).toBeUndefined();
        expect(entries()).toEqual([]);
    });
});
