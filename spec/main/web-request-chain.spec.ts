import { describe, expect, it, vi } from 'vitest';
import { chainWebRequest, urlPatternMatcher } from '../../src/main/web-request-chain';

type Listener = ((details: unknown) => void) | null;

/** Like Electron's: one listener per event, the last registration wins. */
function fakeWebRequest() {
    const slot: { listener: Listener; filter: unknown } = { listener: null, filter: undefined };
    const webRequest = {
        onCompleted(...args: unknown[]) {
            const hasFilter = typeof args[0] === 'object' && args[0] !== null;
            slot.filter = hasFilter ? args[0] : undefined;
            slot.listener = (hasFilter ? args[1] : args[0]) as Listener;
        },
    };
    const fire = (details: { url: string; resourceType?: string }) => slot.listener?.(details);
    return { webRequest, slot, fire };
}

describe('chainWebRequest', () => {
    it("keeps the SDK's listener and the app's, with the app's filter applied", () => {
        const { webRequest, fire } = fakeWebRequest();
        const ours = vi.fn();
        expect(chainWebRequest(webRequest, 'onCompleted', ours)).toBe(true);
        const theirs = vi.fn();
        webRequest.onCompleted({ urls: ['https://*.example.com/api/*'], types: ['xhr'] }, theirs);
        fire({ url: 'https://www.example.com/api/orders?x=1', resourceType: 'xhr' });
        fire({ url: 'https://example.org/api/orders', resourceType: 'xhr' });
        fire({ url: 'https://example.com/api/a', resourceType: 'image' });
        expect(ours).toHaveBeenCalledTimes(3);
        expect(theirs).toHaveBeenCalledTimes(1);

        webRequest.onCompleted(null);
        fire({ url: 'https://www.example.com/api/orders', resourceType: 'xhr' });
        expect(ours).toHaveBeenCalledTimes(4);
        expect(theirs).toHaveBeenCalledTimes(1);
    });

    it('gives the app the slot when its filter is one the SDK cannot evaluate', () => {
        const { webRequest, slot, fire } = fakeWebRequest();
        const ours = vi.fn();
        chainWebRequest(webRequest, 'onCompleted', ours);
        const theirs = vi.fn();
        const filter = { urls: ['not a pattern'] };
        webRequest.onCompleted(filter, theirs);
        expect(slot).toEqual({ listener: theirs, filter });
        fire({ url: 'https://a.test/' });
        expect(ours).not.toHaveBeenCalled();
    });

    it('installs once per session and event', () => {
        const { webRequest, fire } = fakeWebRequest();
        const ours = vi.fn();
        chainWebRequest(webRequest, 'onCompleted', ours);
        chainWebRequest(webRequest, 'onCompleted', ours);
        fire({ url: 'https://a.test/' });
        expect(ours).toHaveBeenCalledTimes(1);
    });
});

describe('urlPatternMatcher', () => {
    it.each([
        ['<all_urls>', 'file:///x', true],
        ['*://*/*', 'https://a.test/x', true],
        ['*://*/*', 'file:///x', false],
        ['https://a.test/*', 'https://b.a.test/x', false],
        ['https://*.a.test/*', 'https://a.test/x', true],
        ['http://localhost:*/*', 'http://localhost:4200/x', true],
        ['http://localhost:8080/*', 'http://localhost:4200/x', false],
        ['app://bundle/*.js', 'app://bundle/index.js', true],
    ])('%s matches %s: %s', (pattern, url, expected) => {
        expect(urlPatternMatcher(pattern)!(url)).toBe(expected);
    });
});
