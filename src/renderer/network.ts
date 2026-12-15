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
            const args = fetchArguments(given);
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
        const sends = new WeakMap<XMLHttpRequest, { target?: Target; noted: boolean }>();
        const watch = (xhr: XMLHttpRequest): void => {
            const settle = (outcome: () => RequestOutcome | null) => () => {
                const current = sends.get(xhr);
                if (!current || current.noted) {
                    return;
                }
                const result = outcome();
                if (result) {
                    current.noted = true;
                    if (current.target) {
                        note(current.target, result, 'xhr');
                    }
                }
            };
            // A response sets a status before readystatechange reports DONE; a failure leaves
            // it 0 and fires error, timeout or abort next.
            xhr.addEventListener(
                'readystatechange',
                settle(() =>
                    xhr.readyState === 4 && xhr.status > 0 ? { status: xhr.status } : null,
                ),
                CAPTURE,
            );
            xhr.addEventListener(
                'error',
                settle(() => ({ error: 'Network error' })),
                CAPTURE,
            );
            xhr.addEventListener(
                'timeout',
                settle(() => ({ error: 'Timeout' })),
                CAPTURE,
            );
            xhr.addEventListener(
                'abort',
                settle(() => ({ error: 'AbortError' })),
                CAPTURE,
            );
        };
        const open = prototype.open;
        const send = prototype.send;
        swap(prototype, 'open', function (this: XMLHttpRequest, ...args: unknown[]): void {
            // The method and URL are converted once, here, and open() gets the strings, so the
            // request and its breadcrumb agree. With fewer than two arguments, or a conversion
            // that throws, open() gets what it was given and reports the error itself.
            let call = args;
            targets.delete(this);
            if (args.length >= 2) {
                try {
                    const method = `${args[0] as string}`;
                    const url = `${args[1] as string}`;
                    call = [method, url, ...args.slice(2)];
                    targets.set(this, { method, url: absolute(url) });
                } catch {
                    call = args;
                }
            }
            return (open as (...a: unknown[]) => void).apply(this, call);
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
