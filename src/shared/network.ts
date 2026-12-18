import { urlWithoutQuery, type BreadcrumbData, type BreadcrumbLevel } from './breadcrumbs';

const IGNORED_SCHEMES = ['devtools:', 'chrome:', 'chrome-extension:', 'data:', 'blob:'];
const ABORTED = ['AbortError', 'net::ERR_ABORTED'];

export type RequestOutcome = { status: number } | { error: string };

export interface RequestBreadcrumb {
    message: string;
    level: BreadcrumbLevel;
    data: BreadcrumbData;
}

/**
 * The breadcrumb for a finished request, or `null` when it succeeded, was aborted or used an
 * internal scheme. Only the method, the URL without credentials, query or fragment, the status
 * or error, and the API that sent it are kept.
 */
export function requestBreadcrumb(
    method: string | undefined,
    url: string,
    outcome: RequestOutcome,
    api: string,
): RequestBreadcrumb | null {
    // As the URL parser reads it: leading spaces and controls dropped, tabs and newlines removed
    // anywhere, the scheme in any case. `DATA:` or `da\tta:` must not carry their payload.
    const start = url
        .replace(/[\t\n\r]/g, '')
        // eslint-disable-next-line no-control-regex -- the URL parser strips these
        .replace(/^[\u0000-\u0020]+/, '')
        .slice(0, 24)
        .toLowerCase();
    if (IGNORED_SCHEMES.some((scheme) => start.startsWith(scheme))) {
        return null;
    }
    const message = `Request failed: ${(method || 'GET').toUpperCase()} ${urlWithoutQuery(url)}`;
    if ('status' in outcome) {
        if (outcome.status < 400) {
            return null;
        }
        return {
            message,
            level: outcome.status >= 500 ? 'error' : 'warning',
            data: { status: outcome.status, api },
        };
    }
    if (ABORTED.includes(outcome.error)) {
        return null;
    }
    return { message, level: 'error', data: { error: outcome.error, api } };
}

/**
 * Captures the signal a `fetch(input, init)` call can be canceled with. The returned check says
 * whether it was: a request canceled with any reason, not only an `AbortError`, is not a
 * failure. Neither throws.
 */
export function fetchAborted(input: unknown, init: unknown): () => boolean {
    let signal: { aborted?: unknown } | undefined;
    try {
        // `init.signal: null` drops the Request's signal; only `undefined` inherits it.
        const own = (init as { signal?: unknown } | null | undefined)?.signal;
        signal = (
            own === undefined ? (input as { signal?: unknown } | null | undefined)?.signal : own
        ) as typeof signal;
    } catch {
        signal = undefined;
    }
    return () => {
        try {
            return signal?.aborted === true;
        } catch {
            return false;
        }
    };
}

/** A genuine `Request` (of this realm or another), not an object that merely has a `url`. */
function isRequest(input: object): boolean {
    if (typeof Request === 'function' && input instanceof Request) {
        return true;
    }
    return Object.prototype.toString.call(input) === '[object Request]';
}

/**
 * `fetch()` arguments with a URL-like first argument (a `URL` or any other object that is not a
 * `Request`) turned into its string once, so the request and its breadcrumb use the same
 * conversion. A conversion that throws is thrown, once: the caller rejects with it, as `fetch()`
 * would, rather than converting again.
 */
export function fetchArguments(args: unknown[]): unknown[] {
    const [input] = args;
    let keep: boolean;
    try {
        keep =
            args.length === 0 ||
            input === null ||
            (typeof input !== 'object' && typeof input !== 'function') ||
            isRequest(input);
    } catch {
        return args;
    }
    return keep ? args : [String(input), ...args.slice(1)];
}

const NET_ERROR = /net::ERR_[A-Z0-9_]+/;
// Messages such as "Failed to fetch" or "fetch failed": words only, nothing a URL, a path, a
// token or a password could hide in.
const PLAIN_MESSAGE = /^[A-Za-z][A-Za-z ,.'-]{0,79}$/;

/**
 * What a failed request's error is recorded as: Chromium's `net::ERR_*` code, a plain-words
 * message, or else only the error's name, since a message can carry the request's URL with its
 * credentials or query. Never throws.
 */
export function requestError(error: unknown): string {
    try {
        const { name, message } = (
            typeof error === 'object' && error !== null ? error : { message: error }
        ) as { name?: unknown; message?: unknown };
        if (name === 'AbortError') {
            return 'AbortError';
        }
        const text = typeof message === 'string' ? message.split('\n')[0] : '';
        const code = NET_ERROR.exec(text)?.[0];
        if (code) {
            return code;
        }
        if (PLAIN_MESSAGE.test(text)) {
            return text;
        }
        return typeof name === 'string' && /^[A-Za-z]\w{0,39}$/.test(name) ? name : 'Error';
    } catch {
        return 'Error';
    }
}
