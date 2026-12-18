import {
    fetchAborted,
    fetchArguments,
    requestBreadcrumb,
    requestError,
    type RequestBreadcrumb,
    type RequestOutcome,
} from '../shared/network';

type Target = { method?: string; url: string };

interface NetworkScope {
    fetch?: unknown;
    XMLHttpRequest?: { prototype: XMLHttpRequest };
    location?: { href: string };
    document?: { baseURI?: string };
}

const INSTALLED_KEY = '__bugsplatNetworkBreadcrumbs';
const CAPTURE = { capture: true };

/**
 * Leave a breadcrumb for each failed `fetch()` and `XMLHttpRequest` the page makes. Nothing
 * reads request or response bodies or headers, the page gets back what it would have, and no
 * error from the SDK reaches the page. Returns a disposer that puts the originals back if
 * nothing replaced them since.
 */
export function installNetworkBreadcrumbs(
    scope: NetworkScope,
    record: (crumb: RequestBreadcrumb) => void,
): () => void {
    const flags = scope as Record<string, unknown>;
    if (flags[INSTALLED_KEY]) {
        return () => undefined;
    }
    flags[INSTALLED_KEY] = true;
    // Resolved when the request starts, against the document's base URL, as the browser does.
    const absolute = (url: string): string => {
        try {
            return new URL(url, scope.document?.baseURI ?? scope.location?.href).href;
        } catch {
            return url;
        }
    };
    const note = (target: Target, outcome: RequestOutcome, api: string): void => {
        try {
            const crumb = requestBreadcrumb(target.method, target.url, outcome, api);
            if (crumb) {
                record(crumb);
            }
        } catch {
            // never let a breadcrumb break the page's request
        }
    };
    const restore: Array<() => void> = [() => delete flags[INSTALLED_KEY]];
    const swap = <T extends object>(owner: T, name: keyof T, wrapped: unknown): void => {
        const original = owner[name];
        try {
            owner[name] = wrapped as T[keyof T];
        } catch {
            return;
        }
        restore.push(() => {
            if (owner[name] === wrapped) {
                owner[name] = original;
            }
        });
    };

    const originalFetch = scope.fetch;
    if (typeof originalFetch === 'function') {
        swap(scope, 'fetch', function (this: unknown, ...given: unknown[]): unknown {
            let args: unknown[];
            try {
                args = fetchArguments(given);
            } catch (error) {
                return Promise.reject(error);
            }
            const result = (originalFetch as (...a: unknown[]) => unknown).apply(this, args);
            const aborted = fetchAborted(args[0], args[1]);
            let target: Target;
            try {
                const input = args[0] as { url?: unknown; method?: unknown } | null;
                const request = typeof input?.url === 'string' ? input : null;
                const method =
                    (args[1] as { method?: unknown } | undefined)?.method ?? request?.method;
                target = {
                    url: absolute(request ? (request.url as string) : String(args[0])),
                    method: typeof method === 'string' ? method : undefined,
                };
            } catch {
                return result;
            }
            if (!(result instanceof Promise)) {
                return result;
            }
            return result.then(
                (response: unknown) => {
                    const status = (response as { status?: unknown } | null)?.status;
                    if (typeof status === 'number') {
                        note(target, { status }, 'fetch');
                    }
                    return response;
                },
                (error: unknown) => {
                    if (!aborted()) {
                        note(target, { error: requestError(error) }, 'fetch');
                    }
                    throw error;
                },
            );
        });
    }

    const prototype = scope.XMLHttpRequest?.prototype;
    if (prototype && typeof prototype.open === 'function' && typeof prototype.send === 'function') {
        const targets = new WeakMap<XMLHttpRequest, Target>();
        // The request each send() started. Its outcome is noted as soon as it is known, by
        // capturing listeners, which run before the page's own handlers on the request, so a
        // handler that open()s the same object for the next request can't change it first.
        type Send = { target?: Target; noted: boolean };
        const sends = new WeakMap<XMLHttpRequest, Send>();
        // A send that reached DONE without a status: its error, timeout or abort event follows,
        // even if a page handler has started the next request in between.
        const failing = new WeakMap<XMLHttpRequest, Send>();
        const watch = (xhr: XMLHttpRequest): void => {
            const settle = (current: Send | undefined, result: RequestOutcome): void => {
                if (!current || current.noted) {
                    return;
                }
                current.noted = true;
                if (current.target) {
                    note(current.target, result, 'xhr');
                }
            };
            const fail = (error: string) => () => {
                const current = failing.get(xhr) ?? sends.get(xhr);
                failing.delete(xhr);
                settle(current, { error });
            };
            // A response sets a status before readystatechange reports DONE; a failure leaves
            // it 0 and fires error, timeout or abort next.
            xhr.addEventListener(
                'readystatechange',
                () => {
                    if (xhr.readyState !== 4) {
                        return;
                    }
                    const current = sends.get(xhr);
                    if (xhr.status > 0) {
                        settle(current, { status: xhr.status });
                    } else if (current && !current.noted) {
                        failing.set(xhr, current);
                    }
                },
                CAPTURE,
            );
            xhr.addEventListener('error', fail('Network error'), CAPTURE);
            xhr.addEventListener('timeout', fail('Timeout'), CAPTURE);
            xhr.addEventListener('abort', fail('AbortError'), CAPTURE);
        };
        const open = prototype.open;
        const send = prototype.send;
        swap(prototype, 'open', function (this: XMLHttpRequest, ...args: unknown[]): void {
            // The method and URL are converted once, here, and open() gets the strings, so the
            // request and its breadcrumb agree. A conversion that throws is thrown, as open()
            // would; converting again could configure another request. With fewer than two
            // arguments open() gets what it was given and reports the error itself.
            let call = args;
            let target: { method: string; url: string } | undefined;
            if (args.length >= 2) {
                const method = `${args[0] as string}`;
                const url = `${args[1] as string}`;
                call = [method, url, ...args.slice(2)];
                try {
                    target = { method, url: absolute(url) };
                } catch {
                    target = undefined;
                }
            }
            // Set before open(), which fires readystatechange at once: a handler may send() there.
            // An open() that throws leaves the earlier request in place.
            const previous = targets.get(this);
            const set = (value: Target | undefined): void => {
                if (value) {
                    targets.set(this, value);
                } else {
                    targets.delete(this);
                }
            };
            set(target);
            try {
                (open as (...a: unknown[]) => void).apply(this, call);
            } catch (error) {
                set(previous);
                throw error;
            }
        });
        swap(prototype, 'send', function (this: XMLHttpRequest, ...args: unknown[]): void {
            try {
                if (!sends.has(this)) {
                    watch(this);
                }
                sends.set(this, { target: targets.get(this), noted: false });
            } catch {
                // keep going without a breadcrumb
            }
            return (send as (...a: unknown[]) => void).apply(this, args);
        });
    }

    return () => {
        for (const undo of restore.splice(0).reverse()) {
            undo();
        }
    };
}
