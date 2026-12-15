import {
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
        swap(scope, 'fetch', function (this: unknown, ...args: unknown[]): unknown {
            const result = (originalFetch as (...a: unknown[]) => unknown).apply(this, args);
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
                    note(target, { error: requestError(error) }, 'fetch');
                    throw error;
                },
            );
        });
    }

    const prototype = scope.XMLHttpRequest?.prototype;
    if (prototype && typeof prototype.open === 'function' && typeof prototype.send === 'function') {
        const targets = new WeakMap<XMLHttpRequest, Target>();
        const failures = new WeakMap<XMLHttpRequest, string | null>();
        const watched = new WeakSet<XMLHttpRequest>();
        const watch = (xhr: XMLHttpRequest): void => {
            watched.add(xhr);
            const fail = (error: string) => () => failures.set(xhr, error);
            xhr.addEventListener('error', fail('Network error'));
            xhr.addEventListener('timeout', fail('Timeout'));
            xhr.addEventListener('abort', fail('AbortError'));
            xhr.addEventListener('loadend', () => {
                const target = targets.get(xhr);
                const failure = failures.get(xhr);
                if (target) {
                    note(target, failure ? { error: failure } : { status: xhr.status }, 'xhr');
                }
            });
        };
        const open = prototype.open;
        const send = prototype.send;
        swap(prototype, 'open', function (this: XMLHttpRequest, ...args: unknown[]): void {
            try {
                targets.set(this, { method: String(args[0]), url: absolute(String(args[1])) });
            } catch {
                // keep going without a breadcrumb
            }
            return (open as (...a: unknown[]) => void).apply(this, args);
        });
        swap(prototype, 'send', function (this: XMLHttpRequest, ...args: unknown[]): void {
            try {
                failures.set(this, null);
                if (!watched.has(this)) {
                    watch(this);
                }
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
