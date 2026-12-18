// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { installNetworkBreadcrumbs } from '../../src/renderer/network';

class FakeXhr extends EventTarget {
    status = 0;
    readyState = 0;
    open(_method: string, _url: string): void {
        this.status = 0;
        this.readyState = 1;
    }
    send(): void {}
    /** Finish the request as a browser does: DONE, then the failure event, load, loadend. */
    finish(status: number, failure?: string): void {
        this.status = status;
        this.readyState = 4;
        this.dispatchEvent(new Event('readystatechange'));
        this.dispatchEvent(new Event(failure ?? 'load'));
        this.dispatchEvent(new Event('loadend'));
    }
}

function fakeScope() {
    const fetch = vi.fn(async (input: unknown, _init?: unknown) => {
        const url = String(input);
        if (url.includes('offline')) {
            throw new TypeError('Failed to fetch');
        }
        if (url.includes('cancel')) {
            throw new DOMException('The user aborted a request.', 'AbortError');
        }
        return { status: url.includes('missing') ? 404 : 200 };
    });
    const XMLHttpRequest = class extends FakeXhr {};
    return { fetch, XMLHttpRequest, location: { href: 'app://bundle/index.html' } };
}

describe('installNetworkBreadcrumbs', () => {
    it("records the page's failed fetches with relative URLs resolved and no query", async () => {
        const scope = fakeScope();
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        await scope.fetch('/api/missing?token=1', { method: 'delete' });
        await expect(scope.fetch('https://api.test/offline')).rejects.toThrow('Failed to fetch');
        await expect(scope.fetch('https://api.test/cancel')).rejects.toThrow();
        await scope.fetch('https://api.test/fine');
        expect(record.mock.calls.map(([crumb]) => crumb)).toEqual([
            {
                message: 'Request failed: DELETE app://bundle/api/missing',
                level: 'warning',
                data: { status: 404, api: 'fetch' },
            },
            {
                message: 'Request failed: GET https://api.test/offline',
                level: 'error',
                data: { error: 'Failed to fetch', api: 'fetch' },
            },
        ]);
    });

    it("resolves relative URLs against the document's base URL when the request starts", async () => {
        const scope = {
            ...fakeScope(),
            location: { href: 'app://bundle/index.html' },
            document: { baseURI: 'app://bundle/api/' },
        };
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const pending = scope.fetch('missing');
        scope.location.href = 'app://bundle/other/page.html';
        scope.document.baseURI = 'app://bundle/other/';
        await pending;
        expect(record.mock.calls[0][0].message).toBe(
            'Request failed: GET app://bundle/api/missing',
        );
    });

    it('records failed XMLHttpRequests once per send, and restores everything', () => {
        const scope = fakeScope();
        const { fetch } = scope;
        const { open, send } = scope.XMLHttpRequest.prototype;
        const record = vi.fn();
        const dispose = installNetworkBreadcrumbs(scope as never, record);
        const xhr = new scope.XMLHttpRequest();
        xhr.open('GET', 'https://api.test/orders?id=2');
        xhr.send();
        xhr.finish(500);
        xhr.open('GET', 'https://api.test/orders');
        xhr.send();
        xhr.finish(0, 'error');
        xhr.open('GET', 'https://api.test/orders');
        xhr.send();
        xhr.finish(0, 'abort');
        xhr.open('GET', 'https://api.test/orders');
        xhr.send();
        xhr.finish(200);
        expect(record.mock.calls.map(([crumb]) => [crumb.level, crumb.data])).toEqual([
            ['error', { status: 500, api: 'xhr' }],
            ['error', { error: 'Network error', api: 'xhr' }],
        ]);
        dispose();
        expect(scope.fetch).toBe(fetch);
        expect(scope.XMLHttpRequest.prototype.open).toBe(open);
        expect(scope.XMLHttpRequest.prototype.send).toBe(send);
    });

    it('records an XMLHttpRequest the page reuses from its load or loadend handlers', () => {
        const scope = fakeScope();
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const xhr = new scope.XMLHttpRequest();
        let reuses = 0;
        // Registered before send(), so these run before the SDK's listeners.
        const reuse = () => {
            if (reuses++ < 2) {
                xhr.open('GET', `https://api.test/next-${reuses}`);
                xhr.send();
            }
        };
        xhr.addEventListener('load', reuse);
        xhr.addEventListener('loadend', reuse);
        xhr.open('GET', 'https://api.test/first');
        xhr.send();
        xhr.finish(503);
        expect(record.mock.calls.map(([crumb]) => [crumb.message, crumb.data])).toEqual([
            ['Request failed: GET https://api.test/first', { status: 503, api: 'xhr' }],
        ]);
    });

    it.each(['readystatechange', 'error', 'timeout'])(
        'records an XMLHttpRequest the page retries from its %s handler',
        (event) => {
            const scope = fakeScope();
            const record = vi.fn();
            installNetworkBreadcrumbs(scope as never, record);
            const xhr = new scope.XMLHttpRequest();
            let retried = false;
            const retry = () => {
                if (!retried && xhr.readyState === 4) {
                    retried = true;
                    xhr.open('GET', 'https://api.test/retry');
                    xhr.send();
                }
            };
            // Registered before send(), as page handlers usually are.
            xhr.addEventListener(event, retry);
            xhr.open('GET', 'https://api.test/first');
            xhr.send();
            if (event === 'readystatechange') {
                xhr.finish(503);
            } else {
                xhr.finish(0, event);
            }
            xhr.finish(404);
            const error = event === 'timeout' ? 'Timeout' : 'Network error';
            expect(record.mock.calls.map(([crumb]) => [crumb.message, crumb.data])).toEqual([
                [
                    'Request failed: GET https://api.test/first',
                    event === 'readystatechange'
                        ? { status: 503, api: 'xhr' }
                        : { error, api: 'xhr' },
                ],
                ['Request failed: GET https://api.test/retry', { status: 404, api: 'xhr' }],
            ]);
        },
    );

    it('records a failed XMLHttpRequest the page retries as soon as it reaches DONE', () => {
        const scope = fakeScope();
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const xhr = new scope.XMLHttpRequest();
        let retried = false;
        xhr.addEventListener('readystatechange', () => {
            if (!retried && xhr.readyState === 4 && xhr.status === 0) {
                retried = true;
                xhr.open('GET', 'https://api.test/retry');
                xhr.send();
            }
        });
        xhr.open('GET', 'https://api.test/first');
        xhr.send();
        xhr.finish(0, 'error');
        xhr.finish(404);
        expect(record.mock.calls.map(([crumb]) => [crumb.message, crumb.data])).toEqual([
            ['Request failed: GET https://api.test/first', { error: 'Network error', api: 'xhr' }],
            ['Request failed: GET https://api.test/retry', { status: 404, api: 'xhr' }],
        ]);
    });

    it('converts a URL argument once, so the request and its breadcrumb agree', async () => {
        const scope = fakeScope();
        const { open } = scope.XMLHttpRequest.prototype;
        const opened = vi.fn();
        scope.XMLHttpRequest.prototype.open = function (method: string, url: string) {
            opened(method, url);
            open.call(this, method, url);
        };
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const fickle = () => {
            const urls = ['https://api.test/missing', 'https://api.test/other'];
            return { toString: () => urls.shift() };
        };
        const xhr = new scope.XMLHttpRequest();
        xhr.open('GET', fickle() as never);
        xhr.send();
        xhr.finish(404);
        await scope.fetch(fickle());
        expect(opened).toHaveBeenCalledWith('GET', 'https://api.test/missing');
        expect(record.mock.calls.map(([crumb]) => crumb.message)).toEqual([
            'Request failed: GET https://api.test/missing',
            'Request failed: GET https://api.test/missing',
        ]);
    });

    it('records a URL-like object with a url property by what fetch uses, its string', async () => {
        const scope = fakeScope();
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const input = {
            url: 'https://wrong.test/other',
            method: 'POST',
            toString: () => 'https://api.test/missing',
        };
        await scope.fetch(input);
        expect(record.mock.calls.map(([crumb]) => crumb.message)).toEqual([
            'Request failed: GET https://api.test/missing',
        ]);
    });

    it('ignores internal schemes whatever their case', async () => {
        const scope = fakeScope();
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        await scope.fetch('DATA:text/plain,missing-secret');
        await scope.fetch(' da\tta:text/plain,missing-secret');
        expect(record).not.toHaveBeenCalled();
    });

    it('rejects, as fetch would, when converting the URL throws, without converting again', async () => {
        const scope = fakeScope();
        const original = scope.fetch;
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        let calls = 0;
        const flaky = {
            toString: () => {
                calls += 1;
                if (calls === 1) {
                    throw new TypeError('not yet');
                }
                return 'https://api.test/missing';
            },
        };
        await expect(scope.fetch(flaky)).rejects.toThrow('not yet');
        expect(calls).toBe(1);
        expect(original).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();

        const xhr = new scope.XMLHttpRequest();
        calls = 0;
        expect(() => xhr.open('GET', flaky as never)).toThrow('not yet');
        expect(calls).toBe(1);
    });

    it('records a request the page sends from the readystatechange event open() fires', () => {
        const scope = fakeScope();
        const { open } = scope.XMLHttpRequest.prototype;
        scope.XMLHttpRequest.prototype.open = function (method: string, url: string) {
            open.call(this, method, url);
            this.dispatchEvent(new Event('readystatechange'));
        };
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const xhr = new scope.XMLHttpRequest();
        xhr.addEventListener('readystatechange', () => {
            if (xhr.readyState === 1) {
                xhr.send();
            }
        });
        xhr.open('GET', 'https://api.test/a');
        xhr.finish(500);
        xhr.open('GET', 'https://api.test/b');
        xhr.finish(502);
        expect(record.mock.calls.map(([crumb]) => crumb.message)).toEqual([
            'Request failed: GET https://api.test/a',
            'Request failed: GET https://api.test/b',
        ]);
    });

    it('keeps the earlier request when open() throws', () => {
        const scope = fakeScope();
        const { open } = scope.XMLHttpRequest.prototype;
        scope.XMLHttpRequest.prototype.open = function (method: string, url: string) {
            if (method === 'CONNECT') {
                throw new DOMException('not allowed', 'SecurityError');
            }
            open.call(this, method, url);
        };
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const xhr = new scope.XMLHttpRequest();
        xhr.open('GET', 'https://api.test/a');
        expect(() => xhr.open('CONNECT', 'https://api.test/b')).toThrow('not allowed');
        xhr.send();
        xhr.finish(500);
        expect(record.mock.calls.map(([crumb]) => crumb.message)).toEqual([
            'Request failed: GET https://api.test/a',
        ]);
    });

    it('passes a URL-like argument whose url getter throws on to fetch unchanged', async () => {
        const scope = fakeScope();
        installNetworkBreadcrumbs(scope as never, vi.fn());
        const input = {
            get url(): string {
                throw new Error('no url');
            },
            toString: () => 'https://api.test/fine',
        };
        await expect(scope.fetch(input)).resolves.toEqual({ status: 200 });
    });

    it('records a fetch whose init drops an aborted Request signal', async () => {
        const scope = fakeScope();
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const controller = new AbortController();
        controller.abort();
        const url = 'https://api.test/offline';
        const request = { url, signal: controller.signal, toString: () => url };
        await expect(scope.fetch(request, { signal: null })).rejects.toThrow('Failed to fetch');
        expect(record).toHaveBeenCalledTimes(1);
    });

    it('does not record a fetch canceled with a reason of its own', async () => {
        const scope = fakeScope();
        scope.fetch.mockImplementationOnce(async (_input, init) => {
            throw (init as { signal: AbortSignal }).signal.reason;
        });
        const record = vi.fn();
        installNetworkBreadcrumbs(scope as never, record);
        const controller = new AbortController();
        controller.abort(new Error('Route changed'));
        await expect(
            scope.fetch('https://api.test/orders', { signal: controller.signal }),
        ).rejects.toThrow('Route changed');
        expect(record).not.toHaveBeenCalled();
    });

    it('installs once per page and never throws into it', async () => {
        const scope = fakeScope();
        const record = vi.fn(() => {
            throw new Error('bridge gone');
        });
        installNetworkBreadcrumbs(scope as never, record);
        const wrapped = scope.fetch;
        installNetworkBreadcrumbs(scope as never, record);
        expect(scope.fetch).toBe(wrapped);
        await expect(scope.fetch('https://api.test/missing')).resolves.toEqual({ status: 404 });
    });
});
