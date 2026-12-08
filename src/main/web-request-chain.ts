/**
 * `webRequest.onCompleted` and `onErrorOccurred` keep one listener per session: registering one
 * replaces the last. To observe requests without taking the slot from the app, the SDK keeps
 * its listener registered and wraps the method, so the app's listener (and its filter) runs
 * from the SDK's.
 */

type Listener = (details: { url: string; resourceType?: string }) => void;

type Matcher = (details: { url: string; resourceType?: string }) => boolean;

export type ChainedEvent = 'onCompleted' | 'onErrorOccurred';

interface WebRequestLike {
    onCompleted?: unknown;
    onErrorOccurred?: unknown;
}

const escape = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

const ANY_SCHEME = ['http', 'https', 'ws', 'wss'];

/** A matcher for one URL pattern, `<all_urls>` or `scheme://host/path` with `*` wildcards. */
export function urlPatternMatcher(pattern: string): ((url: string) => boolean) | null {
    if (pattern === '<all_urls>') {
        return () => true;
    }
    const parts = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)$/i.exec(pattern);
    if (!parts) {
        return null;
    }
    const scheme = parts[1].toLowerCase();
    const [hostPattern, portPattern] = parts[2].toLowerCase().split(':');
    const path = new RegExp(`^${parts[3].split('*').map(escape).join('.*')}$`);
    return (url) => {
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return false;
        }
        const protocol = parsed.protocol.slice(0, -1);
        if (scheme === '*' ? !ANY_SCHEME.includes(protocol) : protocol !== scheme) {
            return false;
        }
        const host = parsed.hostname;
        if (hostPattern.startsWith('*.')) {
            const base = hostPattern.slice(2);
            if (host !== base && !host.endsWith(`.${base}`)) {
                return false;
            }
        } else if (hostPattern !== '*' && host !== hostPattern) {
            return false;
        }
        if (portPattern !== undefined && portPattern !== '*' && parsed.port !== portPattern) {
            return false;
        }
        return path.test(`${parsed.pathname}${parsed.search}`);
    };
}

/** A matcher for a `WebRequestFilter`, or `null` when it holds something this can't match. */
export function filterMatcher(filter: unknown): Matcher | null {
    if (filter === undefined) {
        return () => true;
    }
    if (typeof filter !== 'object' || filter === null) {
        return null;
    }
    const { urls, excludeUrls, types, ...rest } = filter as Record<string, unknown>;
    if (Object.keys(rest).length) {
        return null;
    }
    const list = (value: unknown) =>
        value === undefined ? [] : Array.isArray(value) ? (value as unknown[]) : null;
    const include = list(urls);
    const exclude = list(excludeUrls);
    const kinds = list(types);
    if (!include || !exclude || !kinds) {
        return null;
    }
    const compile = (patterns: unknown[]) =>
        patterns.map((pattern) =>
            typeof pattern === 'string' ? urlPatternMatcher(pattern) : null,
        );
    const included = compile(include);
    const excluded = compile(exclude);
    if (included.includes(null) || excluded.includes(null)) {
        return null;
    }
    return (details) =>
        (!included.length || included.some((match) => match!(details.url))) &&
        !excluded.some((match) => match!(details.url)) &&
        (!kinds.length || kinds.includes(details.resourceType));
}

const chained = new WeakMap<object, Set<ChainedEvent>>();

/**
 * Keep `ours` registered for `event` on this session's `webRequest`. Returns `false` when it
 * could not be installed.
 */
export function chainWebRequest(
    webRequest: WebRequestLike,
    event: ChainedEvent,
    ours: Listener,
): boolean {
    const original = webRequest[event];
    if (typeof original !== 'function') {
        return false;
    }
    const events = chained.get(webRequest) ?? new Set<ChainedEvent>();
    if (events.has(event)) {
        return true;
    }
    events.add(event);
    chained.set(webRequest, events);
    let app: { listener: Listener; matches: Matcher } | null = null;
    let active = true;
    const register = (): unknown =>
        original.call(webRequest, (details: Parameters<Listener>[0]) => {
            if (active) {
                try {
                    ours(details);
                } catch {
                    // never break the app's listener
                }
            }
            if (app?.matches(details)) {
                app.listener(details);
            }
        });
    webRequest[event] = function (this: unknown, ...args: unknown[]): unknown {
        const [first, second] = args;
        const listener = typeof first === 'function' || first === null ? first : second;
        const filter = typeof first === 'function' || first === null ? undefined : first;
        if (typeof listener !== 'function') {
            app = null;
            active = true;
            return register();
        }
        const matches = filterMatcher(filter);
        if (!matches) {
            // A filter the SDK can't evaluate: give the app the slot as Electron would.
            app = null;
            active = false;
            return original.apply(webRequest, args);
        }
        app = { listener: listener as Listener, matches };
        active = true;
        return register();
    };
    register();
    return true;
}
