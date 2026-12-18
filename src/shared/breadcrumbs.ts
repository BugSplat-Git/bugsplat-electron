import { truncateUtf8, utf8ByteLength } from './text';

export const BREADCRUMB_LEVELS = ['debug', 'info', 'warning', 'error', 'fatal'] as const;

export type BreadcrumbLevel = (typeof BREADCRUMB_LEVELS)[number];

export type BreadcrumbData = Record<string, string | number | boolean>;

export interface BreadcrumbOptions {
    /** Short tag such as `navigation`, `ui` or `network`. Default `default`. */
    category?: string;
    /** Default `info`. */
    level?: BreadcrumbLevel;
    data?: BreadcrumbData;
}

export const BREADCRUMB_LIMITS = {
    /** Breadcrumbs kept; log lines have their own list so they never push breadcrumbs out. */
    breadcrumbs: 128,
    logLines: 256,
    categoryBytes: 64,
    /** Category, message and data together: a 2,048-byte slot less its 40-byte entry header. */
    entryBytes: 2008,
} as const;

/** A breadcrumb or log line after the SDK has validated and fitted it. */
export interface FittedBreadcrumb {
    level: BreadcrumbLevel;
    category: string;
    message: string;
    data?: BreadcrumbData;
    truncated?: true;
}

export function isBreadcrumbLevel(value: unknown): value is BreadcrumbLevel {
    return (BREADCRUMB_LEVELS as readonly unknown[]).includes(value);
}

export function levelRank(level: BreadcrumbLevel): number {
    return BREADCRUMB_LEVELS.indexOf(level);
}

function sanitizeData(value: unknown): BreadcrumbData | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return undefined;
    }
    const data: BreadcrumbData = {};
    let count = 0;
    for (const [key, raw] of Object.entries(value)) {
        if (
            typeof raw === 'string' ||
            typeof raw === 'boolean' ||
            (typeof raw === 'number' && Number.isFinite(raw))
        ) {
            data[key] = raw;
            count += 1;
        }
    }
    return count ? data : undefined;
}

/**
 * Validate untrusted input and fit it into the size every SDK uses: the category is cut to 64
 * bytes, the message to what is left, and data is kept only whole and only when the message
 * was not cut.
 */
export function fitBreadcrumb(
    message: unknown,
    options: { category?: unknown; level?: unknown; data?: unknown } = {},
): FittedBreadcrumb {
    const category =
        truncateUtf8(
            typeof options.category === 'string' ? options.category : '',
            BREADCRUMB_LIMITS.categoryBytes,
        ) || 'default';
    const level = isBreadcrumbLevel(options.level) ? options.level : 'info';
    const text = typeof message === 'string' ? message : String(message ?? '');
    const room = BREADCRUMB_LIMITS.entryBytes - utf8ByteLength(category);
    const fitted: FittedBreadcrumb = { level, category, message: truncateUtf8(text, room) };
    const data = sanitizeData(options.data);
    if (fitted.message.length !== text.length) {
        fitted.truncated = true;
        return fitted;
    }
    if (data) {
        const left = room - utf8ByteLength(fitted.message);
        if (utf8ByteLength(JSON.stringify(data)) <= left) {
            fitted.data = data;
        } else {
            fitted.truncated = true;
        }
    }
    return fitted;
}

/** The URL without credentials, query string or fragment. */
export function urlWithoutQuery(url: string): string {
    try {
        const parsed = new URL(url);
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        return parsed.href;
    } catch {
        // As the URL parser does: tabs and newlines anywhere, and spaces and control characters
        // at either end, are not part of the URL.
        const stripped = url.replace(/[\t\n\r]/g, '');
        let start = 0;
        let end = stripped.length;
        while (start < end && stripped.charCodeAt(start) <= 0x20) {
            start += 1;
        }
        while (end > start && stripped.charCodeAt(end - 1) <= 0x20) {
            end -= 1;
        }
        const cleaned = stripped.slice(start, end);
        const base = cleaned.split(/[?#]/)[0];
        // For http(s), ws(s), ftp and file the parser takes any run of slashes or backslashes
        // after the scheme, even one or none, as the start of the host, and either ends it.
        // After any other scheme only `//` starts the host and only a forward slash ends it,
        // so a backslash can be part of a password. A URL that starts with `//` is read one
        // way or the other, depending on the page it is on: the host is taken to end at the
        // forward slash, which removes the credentials under either reading.
        const [, prefix = '', authority, path] =
            /^((?:https?|wss?|ftp|file):[\\/]*)([^/\\]*)(.*)$/is.exec(base) ??
            /^((?:[a-z][\w+.-]*:)?\/\/)([^/]*)(.*)$/is.exec(base) ??
            /^((?:[a-z][\w+.-]*:)?[\\/]{2})?([^/\\]*)(.*)$/is.exec(base)!;
        // Credentials end at the last `@` of the authority: a password may contain `@` too.
        return prefix + authority.slice(authority.lastIndexOf('@') + 1) + path;
    }
}

/**
 * A clock that continues the main process's session clock in another process: `mainNowMs` is
 * what the main process answered, between `sentAt` and `receivedAt` on this process's
 * monotonic clock. The wall clock is never read here.
 */
export function continueClock(
    mainNowMs: number,
    sentAt: number,
    receivedAt: number,
    monotonic: () => number = () => performance.now(),
): () => number {
    const offset = mainNowMs - (sentAt + receivedAt) / 2;
    return () => Math.round(offset + monotonic());
}
