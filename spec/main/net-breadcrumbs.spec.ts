import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { sdkRequest, wrapNet } from '../../src/main/net-breadcrumbs';

function fakeNet() {
    const requests: EventEmitter[] = [];
    const net = {
        fetch: vi.fn(async (input: unknown, _init?: unknown) => {
            const url = typeof input === 'string' ? input : (input as { url: string }).url;
            if (url.includes('refused')) {
                throw new Error('net::ERR_CONNECTION_REFUSED');
            }
            return { status: url.includes('broken') ? 503 : 200, body: 'untouched' };
        }),
        request: vi.fn((_options: unknown) => {
            const request = new EventEmitter();
            requests.push(request);
            return request;
        }),
    };
    return { net, requests };
}

describe('wrapNet', () => {
    it('records failed fetches and returns what net.fetch returned', async () => {
        const { net } = fakeNet();
        const original = net.fetch;
        const record = vi.fn();
        wrapNet(net, record);
        const ok = await net.fetch('https://api.test/a?token=1');
        expect(ok).toEqual({ status: 200, body: 'untouched' });
        await net.fetch({ url: 'https://user:pw@api.test/broken?x=1', method: 'POST' });
        await expect(net.fetch('https://api.test/refused')).rejects.toThrow('REFUSED');
        expect(original).toHaveBeenCalledTimes(3);
        expect(record.mock.calls.map(([crumb]) => crumb)).toEqual([
            {
                message: 'Request failed: POST https://api.test/broken',
                level: 'error',
                data: { status: 503, api: 'net.fetch' },
            },
            {
                message: 'Request failed: GET https://api.test/refused',
                level: 'error',
                data: { error: 'net::ERR_CONNECTION_REFUSED', api: 'net.fetch' },
            },
        ]);
    });

    it('does not record a fetch canceled with a reason of its own', async () => {
        const { net } = fakeNet();
        net.fetch.mockImplementationOnce(async (_input: unknown, init?: unknown) => {
            throw (init as { signal: AbortSignal }).signal.reason;
        });
        const record = vi.fn();
        wrapNet(net, record);
        const controller = new AbortController();
        controller.abort(new Error('Route changed'));
        await expect(
            net.fetch('https://api.test/a', { signal: controller.signal }),
        ).rejects.toThrow('Route changed');
        expect(record).not.toHaveBeenCalled();
    });

    it('leaves an unhandled rejection unhandled', async () => {
        const { net } = fakeNet();
        wrapNet(net, () => undefined);
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        void net.fetch('https://api.test/refused');
        await new Promise((resolve) => setTimeout(resolve, 20));
        process.off('unhandledRejection', unhandled);
        expect(unhandled).toHaveBeenCalledTimes(1);
    });

    it('watches net.request through the response and error it emits, without adding listeners', () => {
        const { net, requests } = fakeNet();
        const record = vi.fn();
        wrapNet(net, record);
        const failing = net.request({
            method: 'PUT',
            url: 'https://api.test/b?q=1',
        }) as EventEmitter;
        expect(failing.listenerCount('error')).toBe(0);
        failing.emit('response', { statusCode: 404 });
        const erroring = net.request('https://api.test/c') as EventEmitter;
        expect(() => erroring.emit('error', new Error('net::ERR_NAME_NOT_RESOLVED'))).toThrow();
        expect(requests).toHaveLength(2);
        expect(record.mock.calls.map(([crumb]) => [crumb.message, crumb.data])).toEqual([
            ['Request failed: PUT https://api.test/b', { status: 404, api: 'net.request' }],
            [
                'Request failed: GET https://api.test/c',
                { error: 'net::ERR_NAME_NOT_RESOLVED', api: 'net.request' },
            ],
        ]);
    });

    it("skips the SDK's own requests made after an await, as a custom transport may", async () => {
        const { net } = fakeNet();
        const record = vi.fn();
        wrapNet(net, record);
        await sdkRequest(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return net.fetch('https://api.test/broken');
        });
        await net.fetch('https://api.test/broken');
        expect(record).toHaveBeenCalledTimes(1);
    });

    it("skips the SDK's own requests and aborted ones, and restores the originals", async () => {
        const { net } = fakeNet();
        const { fetch, request } = net;
        const record = vi.fn();
        const dispose = wrapNet(net, record);
        await sdkRequest(() => net.fetch('https://api.test/broken'));
        const aborted = net.request('https://api.test/d') as EventEmitter;
        aborted.on('error', () => undefined);
        aborted.emit('error', new Error('net::ERR_ABORTED'));
        expect(record).not.toHaveBeenCalled();
        dispose();
        expect(net.fetch).toBe(fetch);
        expect(net.request).toBe(request);
    });

    it('records a fetch once when net.fetch builds on net.request', async () => {
        const { net } = fakeNet();
        const record = vi.fn();
        net.fetch = vi.fn(async (input: unknown) => {
            const inner = net.request(input) as EventEmitter;
            inner.on('error', () => undefined);
            inner.emit('error', new Error('net::ERR_FILE_NOT_FOUND'));
            throw new Error('net::ERR_FILE_NOT_FOUND');
        });
        wrapNet(net, record);
        await expect(net.fetch('file:///missing.json')).rejects.toThrow();
        expect(record.mock.calls.map(([crumb]) => crumb.data.api)).toEqual(['net.fetch']);
    });

    it('never throws into the call when recording fails', async () => {
        const { net } = fakeNet();
        wrapNet(net, () => {
            throw new Error('recorder broke');
        });
        await expect(net.fetch('https://api.test/broken')).resolves.toMatchObject({ status: 503 });
    });
});
