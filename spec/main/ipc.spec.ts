import { describe, expect, it, vi } from 'vitest';
import {
    installIpc,
    trustTopLevelFrames,
    validateIdentityPatch,
    validatePostRequest,
} from '../../src/main/ipc';
import { BreadcrumbRecorder } from '../../src/main/breadcrumbs';
import { sessionNowMs } from '../../src/main/clock';
import { emptyIdentity } from '../../src/shared/identity';
import { CHANNELS, LIMITS, PROTOCOL_VERSION, type HelloResponse } from '../../src/shared/protocol';
import { createTestClient, postedExceptions } from '../helpers/client';

type Handler = (event: unknown, payload: unknown) => unknown;

function setup(options = {}) {
    const test = createTestClient(options);
    const handlers = new Map<string, Handler>();
    const listeners = new Map<string, Handler>();
    const contents: Array<{ isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> }> = [];
    const ipcMain = {
        on: vi.fn((channel: string, handler: Handler) => listeners.set(channel, handler)),
        handle: vi.fn((channel: string, handler: Handler) => handlers.set(channel, handler)),
        removeHandler: vi.fn(),
        removeListener: vi.fn(),
    };
    const dispose = installIpc(test.client, test.client.logger, {
        ipcMain: ipcMain as never,
        getAllWebContents: () => contents as never,
    });
    const sender = {
        id: 7,
        getURL: () => 'app://index.html',
        getTitle: () => 'Title',
        getType: () => 'window',
        getOSProcessId: () => 1234,
    };
    const event = (overrides = {}) => ({
        sender,
        senderFrame: { parent: null },
        returnValue: undefined as unknown,
        ...overrides,
    });
    return { ...test, handlers, listeners, contents, dispose, event, ipcMain };
}

const validRequest = () => ({
    kind: 'crash',
    origin: 'renderer.error',
    error: { name: 'TypeError', message: 'bad', stack: 'TypeError: bad\n    at x (a.js:1:1)' },
    options: { attributes: { page: 'home' } },
    context: {
        href: 'app://index.html',
        visibilityState: 'visible',
        isTopLevel: true,
        capture: 'renderer',
    },
});

describe('installIpc', () => {
    it('answers hello with config and identity', () => {
        const { listeners, event, logger } = setup({ email: 'e@x.y' });
        const ev = event();
        listeners.get(CHANNELS.hello)!(ev, { protocolVersion: PROTOCOL_VERSION });
        expect(ev.returnValue).toMatchObject({
            protocolVersion: PROTOCOL_VERSION,
            config: {
                database: 'fred',
                application: 'app',
                version: '1.0.0',
                capture: { fallback: true },
            },
            identity: { email: 'e@x.y' },
        });
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('warns on protocol mismatch but still answers', () => {
        const { listeners, event, logger } = setup();
        const ev = event();
        listeners.get(CHANNELS.hello)!(ev, { protocolVersion: 99 });
        expect(ev.returnValue).not.toBeNull();
        expect(logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('protocol v99'),
        );
    });

    it('posts renderer reports with sender context and renderer stack', async () => {
        const { handlers, event, lastBody } = setup({ attributes: { plan: 'pro' } });
        const result = (await handlers.get(CHANNELS.post)!(event(), validRequest())) as {
            error: string | null;
        };
        expect(result.error).toBeNull();
        const body = lastBody();
        expect(postedExceptions(body)[0].stack).toBe('TypeError: bad\n    at x (a.js:1:1)');
        expect(JSON.parse(String(body.get('attributes')))).toMatchObject({
            plan: 'pro',
            page: 'home',
            'bugsplat.origin': 'renderer.error',
            'bugsplat.processType': 'renderer',
            'bugsplat.capture': 'renderer',
            'bugsplat.url': 'app://index.html',
            'bugsplat.title': 'Title',
            'bugsplat.webContentsId': '7',
            'bugsplat.pid': '1234',
            'bugsplat.visibilityState': 'visible',
        });
    });

    it("posts the renderer error's cause chain", async () => {
        const { handlers, event, lastBody } = setup();
        const withCause = {
            ...validRequest(),
            error: {
                name: 'TypeError',
                message: 'bad',
                stack: 'TypeError: bad\n    at x (a.js:1:1)',
                cause: {
                    name: 'SyntaxError',
                    message: 'bad json',
                    stack: 'SyntaxError: bad json\n    at parse (a.js:2:2)',
                },
            },
        };
        await handlers.get(CHANNELS.post)!(event(), withCause);
        const [root, linked] = postedExceptions(lastBody());
        expect(root.stack).toBe('TypeError: bad\n    at x (a.js:1:1)');
        expect(linked).toMatchObject({
            parentId: 0,
            source: 'cause',
            type: 'SyntaxError',
            stack: 'SyntaxError: bad json\n    at parse (a.js:2:2)',
        });
    });

    it('rejects malformed, untrusted and rate limited requests without posting', async () => {
        const { handlers, event, fetchSpy } = setup();
        const post = handlers.get(CHANNELS.post)!;
        for (const bad of [
            null,
            'string',
            {},
            { kind: 'crash' },
            { kind: 'crash', error: { stack: 1 } },
        ]) {
            expect(await post(event(), bad)).toEqual({ error: 'invalid request', response: null });
        }
        expect(await post(event({ senderFrame: { parent: {} } }), validRequest())).toEqual({
            error: 'untrusted sender',
            response: null,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        for (let i = 0; i < 5; i++) {
            expect(((await post(event(), validRequest())) as { error: unknown }).error).toBeNull();
        }
        expect(await post(event(), validRequest())).toEqual({
            error: 'rate limited',
            response: null,
        });
    });

    it('applies identity updates from renderers and broadcasts to live contents', async () => {
        const { handlers, listeners, event, contents, store } = setup();
        const live = { isDestroyed: () => false, send: vi.fn(), getType: () => 'window' };
        const dead = { isDestroyed: () => true, send: vi.fn(), getType: () => 'window' };
        contents.push(live, dead);
        for (const sender of [live, dead]) {
            listeners.get(CHANNELS.hello)!(event({ sender }), {
                protocolVersion: PROTOCOL_VERSION,
            });
        }
        await handlers.get(CHANNELS.update)!(event(), { email: 'r@x.y', attributes: { a: 1 } });
        expect(store.get()).toMatchObject({ email: 'r@x.y', attributes: { a: '1' } });
        expect(live.send).toHaveBeenCalledWith(CHANNELS.identity, {
            identity: expect.objectContaining({ email: 'r@x.y' }),
        });
        expect(dead.send).not.toHaveBeenCalled();
        await handlers.get(CHANNELS.update)!(event({ senderFrame: { parent: {} } }), {
            email: 'no',
        });
        expect(store.get().email).toBe('r@x.y');
    });

    it('keeps the identity from <webview> guests by default', async () => {
        const { handlers, listeners, event, contents, store } = setup({ email: 'e@x.y' });
        const guest = { isDestroyed: () => false, send: vi.fn(), getType: () => 'webview' };
        contents.push(guest);
        const hello = event({ sender: guest });
        listeners.get(CHANNELS.hello)!(hello, { protocolVersion: PROTOCOL_VERSION });
        expect((hello.returnValue as HelloResponse).identity).toEqual(emptyIdentity());

        await handlers.get(CHANNELS.update)!(event({ sender: guest }), { email: 'guest@x.y' });
        expect(store.get().email).toBe('e@x.y');
        const posted = await handlers.get(CHANNELS.post)!(event({ sender: guest }), validRequest());
        expect(posted).toEqual({ error: 'untrusted sender', response: null });

        await handlers.get(CHANNELS.update)!(event(), { email: 'new@x.y' });
        expect(guest.send).not.toHaveBeenCalled();
    });

    it('stops sending identity to a window whose new page is not trusted', async () => {
        const { handlers, listeners, event, contents } = setup({
            trustSender: (e: { sender: { getURL: () => string } }) =>
                e.sender.getURL().startsWith('app://'),
        });
        let url = 'app://index.html';
        const window = {
            isDestroyed: () => false,
            send: vi.fn(),
            getType: () => 'window',
            getURL: () => url,
        };
        contents.push(window);
        listeners.get(CHANNELS.hello)!(event({ sender: window }), {
            protocolVersion: PROTOCOL_VERSION,
        });
        await handlers.get(CHANNELS.update)!(event({ sender: window }), { email: 'a@x.y' });
        expect(window.send).toHaveBeenCalledTimes(1);

        url = 'https://third-party.example';
        const hello = event({ sender: window });
        listeners.get(CHANNELS.hello)!(hello, { protocolVersion: PROTOCOL_VERSION });
        expect((hello.returnValue as HelloResponse).identity).toEqual(emptyIdentity());
        await handlers.get(CHANNELS.update)!(event(), { email: 'b@x.y' });
        expect(window.send).toHaveBeenCalledTimes(1);
    });

    function trackedWindow() {
        const listeners = new Map<string, () => void>();
        return {
            isDestroyed: () => false,
            send: vi.fn(),
            getType: () => 'window',
            getURL: () => 'app://index.html',
            on: vi.fn((name: string, listener: () => void) => listeners.set(name, listener)),
            emit: (name: string) => listeners.get(name)?.(),
        };
    }

    it("revokes a window's trust when it navigates, until the new page says hello", async () => {
        const { handlers, listeners, event, contents } = setup();
        const window = trackedWindow();
        contents.push(window);
        const hello = () =>
            listeners.get(CHANNELS.hello)!(event({ sender: window }), {
                protocolVersion: PROTOCOL_VERSION,
            });
        hello();
        await handlers.get(CHANNELS.update)!(event(), { email: 'a@x.y' });
        expect(window.send).toHaveBeenCalledTimes(1);

        // The new document never initializes the SDK, so it never says hello.
        window.emit('did-navigate');
        await handlers.get(CHANNELS.update)!(event(), { email: 'b@x.y' });
        expect(window.send).toHaveBeenCalledTimes(1);

        hello();
        await handlers.get(CHANNELS.update)!(event(), { email: 'c@x.y' });
        expect(window.send).toHaveBeenCalledTimes(2);
        expect(window.on).toHaveBeenCalledTimes(1);
    });

    it('lets only the main frame decide whether its window is trusted', async () => {
        const { handlers, listeners, event, contents } = setup();
        const window = trackedWindow();
        contents.push(window);
        listeners.get(CHANNELS.hello)!(event({ sender: window }), {
            protocolVersion: PROTOCOL_VERSION,
        });
        const iframeHello = event({ sender: window, senderFrame: { parent: {} } });
        listeners.get(CHANNELS.hello)!(iframeHello, { protocolVersion: PROTOCOL_VERSION });
        expect((iframeHello.returnValue as HelloResponse).identity).toEqual(emptyIdentity());

        await handlers.get(CHANNELS.update)!(event(), { email: 'a@x.y' });
        expect(window.send).toHaveBeenCalledTimes(1);
    });

    it('trusts nobody when trustSender throws', async () => {
        const { handlers, event, store, logger } = setup({
            email: 'e@x.y',
            trustSender: () => {
                throw new Error('bad policy');
            },
        });
        await handlers.get(CHANNELS.update)!(event(), { email: 'x@x.y' });
        expect(store.get().email).toBe('e@x.y');
        expect(await handlers.get(CHANNELS.post)!(event(), validRequest())).toEqual({
            error: 'untrusted sender',
            response: null,
        });
        expect(logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('trustSender threw'),
            expect.any(Error),
        );
    });

    it('rate-limits identity updates per window and truncates attribute names', async () => {
        const { handlers, event, store, logger } = setup();
        for (let i = 0; i < 30; i++) {
            await handlers.get(CHANNELS.update)!(event(), { attributes: { [`k${i}`]: 'v' } });
        }
        expect(Object.keys(store.get().attributes)).toHaveLength(20);
        expect(logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('too often'),
        );

        const other = setup();
        await other.handlers.get(CHANNELS.update)!(other.event(), {
            attributes: { ['n'.repeat(1000)]: 'v' },
        });
        expect(Object.keys(other.store.get().attributes)[0]).toHaveLength(256);
    });

    it("drops a window's rate-limit buckets when it is destroyed", async () => {
        const { handlers, event } = setup();
        const destroyed = new Map<string, () => void>();
        const sender = {
            id: 42,
            getURL: () => 'app://index.html',
            getTitle: () => 'Title',
            getType: () => 'window',
            getOSProcessId: () => 1,
            once: vi.fn((name: string, listener: () => void) => destroyed.set(name, listener)),
        };
        for (let i = 0; i < 6; i++) {
            await handlers.get(CHANNELS.post)!(event({ sender }), validRequest());
        }
        const limited = await handlers.get(CHANNELS.post)!(event({ sender }), validRequest());
        expect(limited).toEqual({ error: 'rate limited', response: null });
        expect(sender.once).toHaveBeenCalledTimes(1);
        destroyed.get('destroyed')!();
        const again = await handlers.get(CHANNELS.post)!(event({ sender }), validRequest());
        expect(again).not.toEqual({ error: 'rate limited', response: null });
    });

    it('disposes handlers', () => {
        const { dispose, ipcMain } = setup();
        dispose();
        expect(ipcMain.removeHandler).toHaveBeenCalledWith(CHANNELS.post);
        expect(ipcMain.removeHandler).toHaveBeenCalledWith(CHANNELS.update);
        expect(ipcMain.removeListener).toHaveBeenCalledWith(CHANNELS.hello, expect.any(Function));
    });
});

describe('validatePostRequest causes', () => {
    it('keeps at most LIMITS.causeDepth causes, even for a cyclic chain', () => {
        const error: Record<string, unknown> = { message: 'top', stack: 'Error: top' };
        error.cause = error;
        const request = validatePostRequest({ ...validRequest(), error })!;
        let depth = 0;
        for (let cause = request.error?.cause; cause; cause = cause.cause) {
            depth += 1;
        }
        expect(depth).toBe(LIMITS.causeDepth);
    });

    it('builds the fallback stack from the truncated message', () => {
        const request = validatePostRequest({
            ...validRequest(),
            error: { message: 'm'.repeat(LIMITS.messageBytes * 4) },
        })!;
        expect(request.error!.stack.length).toBeLessThanOrEqual(
            LIMITS.messageBytes + 'Error: '.length,
        );
    });
});

describe('validatePostRequest', () => {
    it('normalizes origins, truncates and sanitizes attachments', () => {
        const request = validatePostRequest({
            kind: 'crash',
            origin: 'main.manual',
            error: { message: 'm', stack: 's'.repeat(40000), name: 5 },
            options: {
                attributes: { ok: 'v', num: 2, obj: {} },
                attachments: [
                    { filename: 'a.txt', data: new Uint8Array([1, 2]) },
                    { filename: 'b.bin', data: 'nope' },
                ],
            },
            context: { capture: 'preload' },
        })!;
        expect(request.origin).toBe('renderer.manual');
        expect(request.error?.name).toBe('Error');
        expect(request.error?.stack.length).toBe(32 * 1024);
        expect(request.options?.attributes).toEqual({ ok: 'v', num: '2' });
        expect(request.options?.attachments).toHaveLength(1);
        expect(request.context).toEqual({
            href: undefined,
            visibilityState: undefined,
            isTopLevel: true,
            capture: 'preload',
        });
    });

    it('requires a group, sent as title, for feedback', () => {
        expect(validatePostRequest({ kind: 'feedback', context: {} })).toBeNull();
        expect(validatePostRequest({ kind: 'feedback', title: 'T', context: {} })?.origin).toBe(
            'renderer.feedback',
        );
    });
});

describe('validateIdentityPatch', () => {
    it('keeps only known fields and string-ish attributes', () => {
        expect(
            validateIdentityPatch({
                email: 'e',
                bogus: 'x',
                attributes: { a: 'x', b: null, c: true, d: {} },
                replaceAttributes: true,
            }),
        ).toEqual({
            email: 'e',
            attributes: { a: 'x', b: null, c: 'true' },
            replaceAttributes: true,
        });
        expect(validateIdentityPatch('nope')).toBeNull();
    });
});

describe('trustTopLevelFrames', () => {
    it('trusts only top-level frames', () => {
        expect(trustTopLevelFrames({ senderFrame: { parent: null } } as never)).toBe(true);
        expect(trustTopLevelFrames({ senderFrame: { parent: {} } } as never)).toBe(false);
        expect(trustTopLevelFrames({ senderFrame: null } as never)).toBe(false);
    });

    it('adds breadcrumbs from trusted renderers on the session clock', () => {
        const { listeners, event, client } = setup();
        const recorder = new BreadcrumbRecorder();
        client.breadcrumbs = recorder;
        const hello = event();
        listeners.get(CHANNELS.hello)!(hello, { protocolVersion: PROTOCOL_VERSION });
        const clockMs = (hello.returnValue as HelloResponse).clockMs!;
        expect(Math.abs(clockMs - sessionNowMs())).toBeLessThan(1000);

        const add = listeners.get(CHANNELS.breadcrumb)!;
        add(event(), {
            message: 'Saved',
            category: 'ui',
            level: 'info',
            timeMs: clockMs,
            data: { n: 1 },
        });
        add(event(), { message: 'From the future', timeMs: clockMs + 60_000 });
        add(event({ senderFrame: { parent: {} } }), { message: 'Untrusted' });
        add(event(), 'not an object');
        const entries = recorder.entries();
        expect(entries.map((e) => [e.message, e.category, e.data])).toEqual([
            ['Saved', 'ui', { n: 1 }],
            ['From the future', 'default', undefined],
        ]);
        expect(entries[0].timeMs).toBe(clockMs);
        expect(entries[1].timeMs).toBeLessThan(clockMs + 60_000);
    });
});
