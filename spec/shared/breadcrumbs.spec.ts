import { describe, expect, it } from 'vitest';
import {
    BREADCRUMB_LIMITS,
    continueClock,
    fitBreadcrumb,
    urlWithoutQuery,
} from '../../src/shared/breadcrumbs';
import { requestError } from '../../src/shared/network';

describe('fitBreadcrumb', () => {
    it('defaults the category and level and keeps scalar data only', () => {
        expect(
            fitBreadcrumb('Opened settings', {
                level: 'nope',
                data: { tab: 'privacy', count: 2, on: true, nested: {}, bad: Number.NaN },
            }),
        ).toEqual({
            level: 'info',
            category: 'default',
            message: 'Opened settings',
            data: { tab: 'privacy', count: 2, on: true },
        });
    });

    it('cuts the category to 64 bytes and the message to what is left, on a character boundary', () => {
        const fitted = fitBreadcrumb('é'.repeat(1600), {
            category: 'c'.repeat(100),
            data: { a: 1 },
        });
        expect(fitted.category).toHaveLength(BREADCRUMB_LIMITS.categoryBytes);
        expect(Buffer.byteLength(fitted.message)).toBe(BREADCRUMB_LIMITS.entryBytes - 64);
        expect(fitted.data).toBeUndefined();
        expect(fitted.truncated).toBe(true);
    });

    it('drops data that does not fit whole, and says so', () => {
        const fitted = fitBreadcrumb('short', { data: { blob: 'x'.repeat(2100) } });
        expect(fitted).toEqual({
            level: 'info',
            category: 'default',
            message: 'short',
            truncated: true,
        });
    });
});

describe('urlWithoutQuery', () => {
    it('removes the query, fragment and credentials', () => {
        expect(urlWithoutQuery('https://user:pw@example.com/api/orders?id=1#top')).toBe(
            'https://example.com/api/orders',
        );
        expect(urlWithoutQuery('not a url?x=1')).toBe('not a url');
        expect(urlWithoutQuery('https://alice:secret@example.com:invalid/api?token=x')).toBe(
            'https://example.com:invalid/api',
        );
    });

    it('removes credentials from URLs the parser rejects, however they are written', () => {
        // Leading whitespace, as the URL parser ignores it.
        expect(urlWithoutQuery(' https://alice:secret@example.com:invalid/api?token=x')).toBe(
            'https://example.com:invalid/api',
        );
        // Tabs and newlines inside the scheme.
        expect(urlWithoutQuery('ht\ttps://alice:secret@example.com:invalid/api')).toBe(
            'https://example.com:invalid/api',
        );
        expect(urlWithoutQuery('ht\nt\rps://alice:secret@example.com:invalid/api')).toBe(
            'https://example.com:invalid/api',
        );
        // A password with `@` in it.
        expect(urlWithoutQuery('https://alice:p@ss@word@example.com:invalid/api')).toBe(
            'https://example.com:invalid/api',
        );
        // Backslashes, and no scheme at all.
        expect(urlWithoutQuery('https:\\\\alice:secret@example.com:invalid\\api')).toBe(
            'https:\\\\example.com:invalid\\api',
        );
        expect(urlWithoutQuery('//alice:secret@example.com:invalid/api')).toBe(
            '//example.com:invalid/api',
        );
        // One slash, or none, after a special scheme.
        expect(urlWithoutQuery('https:/alice:secret@example.com:invalid/api')).toBe(
            'https:/example.com:invalid/api',
        );
        expect(urlWithoutQuery('https:alice:secret@example.com:invalid/api')).toBe(
            'https:example.com:invalid/api',
        );
        // Paths and relative URLs are left alone.
        expect(urlWithoutQuery('/@scope/pkg?x=1')).toBe('/@scope/pkg');
    });

    it("removes credentials whose password has a backslash, after a scheme of the app's own", () => {
        // What the URL parser makes of it: only a forward slash ends the host of such a URL.
        expect(new URL('app://alice:sec\\ret@example.com/api').password).toBe('sec%5Cret');
        expect(urlWithoutQuery('app://alice:sec\\ret@example.com:invalid/api?token=x')).toBe(
            'app://example.com:invalid/api',
        );
        expect(urlWithoutQuery('my-app+v2://alice:p@ss\\word@example.com:invalid/a\\b')).toBe(
            'my-app+v2://example.com:invalid/a\\b',
        );
        // Without a scheme, as a page loaded from that scheme may write it.
        expect(urlWithoutQuery('//alice:sec\\ret@example.com:invalid/api')).toBe(
            '//example.com:invalid/api',
        );
        // No credentials: nothing is removed, backslash or not.
        expect(urlWithoutQuery('app://example.com:invalid/a\\b@c')).toBe(
            'app://example.com:invalid/a\\b@c',
        );
        expect(urlWithoutQuery('//example.com:invalid\\api/v1')).toBe(
            '//example.com:invalid\\api/v1',
        );
    });
});

describe('continueClock', () => {
    it("continues the main process's clock from the middle of the round trip", () => {
        let monotonic = 1000;
        const clock = continueClock(1_796_650_000_000, 990, 1010, () => monotonic);
        expect(clock()).toBe(1_796_650_000_000);
        monotonic = 1250.4;
        expect(clock()).toBe(1_796_650_000_250);
    });
});

describe('requestError', () => {
    it('keeps net error codes and plain messages, and only the name of anything else', () => {
        expect(requestError(new Error('net::ERR_CONNECTION_REFUSED (-102) at /x?y=1'))).toBe(
            'net::ERR_CONNECTION_REFUSED',
        );
        expect(requestError(new TypeError('Failed to fetch'))).toBe('Failed to fetch');
        expect(
            requestError(new TypeError('fetch https://alice:secret password@example.com/api')),
        ).toBe('TypeError');
        expect(requestError(new Error('GET /api?token=PRIVATE failed'))).toBe('Error');
        expect(requestError('GET https://bob:pw@example.com/x#frag')).toBe('Error');
        expect(requestError(Object.create(null))).toBe('Error');
    });
});
