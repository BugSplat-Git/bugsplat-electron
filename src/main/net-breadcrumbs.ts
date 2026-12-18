import { AsyncLocalStorage } from 'node:async_hooks';
import {
    fetchAborted,
    fetchArguments,
    requestBreadcrumb,
    requestError,
    type RequestBreadcrumb,
    type RequestOutcome,
} from '../shared/network';

type Method = (...args: unknown[]) => unknown;

interface NetLike {
    fetch?: unknown;
    request?: unknown;
}

// The SDK's own uploads, followed through awaits, so a custom transport that calls net.fetch()
// after an await is still recognised.
const sdkContext = new AsyncLocalStorage<true>();
const inSdkRequest = (): boolean => sdkContext.getStore() === true;
// Electron's net.fetch() builds on net.request(): record such a request once, as the fetch.
let fetchDepth = 0;

/** Run `send` without recording it: the SDK's own report uploads. */
export function sdkRequest<T>(send: () => T): T {
    return sdkContext.run(true, send);
}

function fetchTarget(input: unknown, init: unknown): { method?: string; url: string } {
    const request = input as { url?: unknown; method?: unknown } | null;
    const fromRequest = typeof request?.url === 'string' ? request : null;
    const url = fromRequest ? (fromRequest.url as string) : String(input);
    const method = (init as { method?: unknown } | undefined)?.method ?? fromRequest?.method;
    return { url, method: typeof method === 'string' ? method : undefined };
}

function requestTarget(options: unknown): { method?: string; url: string } {
    if (typeof options === 'string') {
        return { url: options };
    }
    if (options instanceof URL) {
        return { url: options.href };
    }
    const o = (options ?? {}) as Record<string, unknown>;
    const method = typeof o.method === 'string' ? o.method : undefined;
    if (typeof o.url === 'string') {
        return { url: o.url, method };
    }
    const protocol = typeof o.protocol === 'string' ? o.protocol : 'http:';
    const host =
        typeof o.host === 'string'
            ? o.host
            : `${o.hostname ?? 'localhost'}${o.port ? `:${String(o.port)}` : ''}`;
    const path = typeof o.path === 'string' ? o.path : '/';
    return { url: `${protocol}//${host}${path}`, method };
}

/**
 * Leave a breadcrumb for each failed `net.fetch()` and `net.request()` the app makes. The app
 * gets back what the original returned (a promise that settles the same way for `fetch`, the
 * same `ClientRequest` for `request`); bodies and headers are never read, no listener is added
 * to the request, and nothing the SDK does can throw into the call. Returns a disposer that
 * restores both methods if nothing replaced them since.
 */
export function wrapNet(net: NetLike, record: (crumb: RequestBreadcrumb) => void): () => void {
    const note = (
        target: { method?: string; url: string },
        outcome: RequestOutcome,
        api: string,
    ) => {
        try {
            const crumb = requestBreadcrumb(target.method, target.url, outcome, api);
            if (crumb) {
                record(crumb);
            }
        } catch {
            // never let a breadcrumb break the app's request
        }
    };
    const restore: Array<() => void> = [];
    const replace = (name: 'fetch' | 'request', make: (original: Method) => Method): void => {
        const original = net[name];
        if (typeof original !== 'function') {
            return;
        }
        const wrapped = make(original as Method);
        try {
            net[name] = wrapped;
        } catch {
            return;
        }
        if (net[name] !== wrapped) {
            return;
        }
        restore.push(() => {
            if (net[name] === wrapped) {
                net[name] = original;
            }
        });
    };

    replace(
        'fetch',
        (original) =>
            function (this: unknown, ...given: unknown[]): unknown {
                let args: unknown[];
                try {
                    args = fetchArguments(given);
                } catch (error) {
                    return Promise.reject(error);
                }
                fetchDepth++;
                let result: unknown;
                try {
                    result = original.apply(this, args);
                } finally {
                    fetchDepth--;
                }
                if (inSdkRequest() || !(result instanceof Promise)) {
                    return result;
                }
                const aborted = fetchAborted(args[0], args[1]);
                let target: { method?: string; url: string };
                try {
                    target = fetchTarget(args[0], args[1]);
                } catch {
                    return result;
                }
                return result.then(
                    (response: unknown) => {
                        const status = (response as { status?: unknown } | null)?.status;
                        if (typeof status === 'number') {
                            note(target, { status }, 'net.fetch');
                        }
                        return response;
                    },
                    (error: unknown) => {
                        if (!aborted()) {
                            note(target, { error: requestError(error) }, 'net.fetch');
                        }
                        throw error;
                    },
                );
            },
    );

    replace(
        'request',
        (original) =>
            function (this: unknown, ...args: unknown[]): unknown {
                const request = original.apply(this, args) as { emit?: unknown } | null;
                if (
                    inSdkRequest() ||
                    fetchDepth > 0 ||
                    !request ||
                    typeof request.emit !== 'function'
                ) {
                    return request;
                }
                try {
                    const target = requestTarget(args[0]);
                    const emit = request.emit as Method;
                    let done = false;
                    request.emit = function (this: unknown, event: unknown, ...rest: unknown[]) {
                        if (!done && event === 'response') {
                            done = true;
                            const status = (rest[0] as { statusCode?: unknown } | null)?.statusCode;
                            if (typeof status === 'number') {
                                note(target, { status }, 'net.request');
                            }
                        } else if (!done && event === 'error') {
                            done = true;
                            note(target, { error: requestError(rest[0]) }, 'net.request');
                        }
                        return emit.call(this, event, ...rest);
                    };
                } catch {
                    // leave the request as it is
                }
                return request;
            },
    );

    return () => {
        for (const undo of restore.splice(0)) {
            undo();
        }
    };
}
