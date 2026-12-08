import type { BugSplatOptions } from 'bugsplat';
import type { IpcMainEvent, IpcMainInvokeEvent, Session } from 'electron';
import {
    isBreadcrumbLevel,
    type BreadcrumbData,
    type BreadcrumbLevel,
} from '../shared/breadcrumbs';
import type { IdentityPatch } from '../shared/identity';
import type { Logger } from '../shared/logger';
import type { ReportOrigin } from '../shared/protocol';

export type GoneReason =
    | 'clean-exit'
    | 'abnormal-exit'
    | 'killed'
    | 'crashed'
    | 'oom'
    | 'launch-failed'
    | 'integrity-failure'
    | 'memory-eviction';

/** Reasons that never come with a Crashpad minidump, so a JS marker report is the only record. */
export const MINIDUMP_LESS_REASONS: readonly GoneReason[] = [
    'abnormal-exit',
    'launch-failed',
    'integrity-failure',
];
/** Reasons that already produce a minidump (reporting them again would double count). */
export const MINIDUMP_REASONS: readonly GoneReason[] = ['crashed', 'oom'];
export const ALL_GONE_REASONS: readonly GoneReason[] = [
    'abnormal-exit',
    'killed',
    'crashed',
    'oom',
    'launch-failed',
    'integrity-failure',
    'memory-eviction',
];

export interface NativeOptions {
    /** Defaults to `https://{database}.bugsplat.com/post/electron/v2/crash.php`. */
    submitURL?: string;
    /** Electron's `productName` (sent as `_productName`). Defaults to `application`. */
    productName?: string;
    /** Default `true`. */
    uploadToServer?: boolean;
    /** Default `true` (matches the BugSplat docs; suppresses the OS crash dialog for main-process crashes). */
    ignoreSystemCrashHandler?: boolean;
    /** Default `false`. */
    rateLimit?: boolean;
    /** Default `true`. */
    compress?: boolean;
    /** Extra main-process-only crash keys. Reserved/identity names are rejected with a warning. */
    extra?: Record<string, string>;
    /**
     * Immutable crash keys sent with crashes from every process (including GPU/utility).
     * `product`, `version` and identity names are rejected: they would shadow the mutable identity forever.
     */
    globalExtra?: Record<string, string>;
}

export interface PreloadOptions {
    /** Register the SDK preload into every session automatically. Default `true`. */
    register?: boolean;
    /** Override the resolved path of `dist/preload.js` (pnpm/asar edge cases). */
    path?: string;
    /** `'all'` (default) = `session.defaultSession` plus every session created later. */
    sessions?: 'all' | Session[];
    /** Report window `error` events from the preload until the renderer SDK claims capture. Default `true`. */
    fallbackCapture?: boolean;
}

export interface MainProcessOptions {
    /** Default `true`. */
    captureUncaughtExceptions?: boolean;
    /** Default `true`. */
    captureUnhandledRejections?: boolean;
    /** Post, then `app.exit(1)`. Default `false` (keep running, like Electron's built-in handler). */
    exitOnUncaughtException?: boolean;
    /** Default `false`. */
    exitOnUnhandledRejection?: boolean;
    /** Max time to wait for the post before exiting. Default 5000. */
    exitTimeoutMs?: number;
}

export interface RendererCaptureOptions {
    /** Default `true` (window `error`). */
    captureErrors?: boolean;
    /** Default `true` (window `unhandledrejection`; main-world `init()` only). */
    captureUnhandledRejections?: boolean;
    /** Attach the page URL as `bugsplat.url`. Default `true`. */
    includeUrl?: boolean;
}

export interface ProcessGoneOptions {
    /**
     * Reasons that produce a companion JS report for `render-process-gone`.
     * Default: reasons without a minidump (`abnormal-exit`, `launch-failed`, `integrity-failure`),
     * plus `crashed`/`oom` when native reporting is disabled.
     */
    renderer?: false | 'all' | GoneReason[];
    /** Same for `child-process-gone`. */
    child?: false | 'all' | GoneReason[];
}

export type FetchLike = typeof globalThis.fetch;
/**
 * `'node'` (default): Node's global fetch. `'net'`: Electron's `net.fetch` once the app is ready
 * (honours system proxy/PAC and enterprise certificates), Node fetch before. Or a custom fetch.
 */
export type TransportOption = 'node' | 'net' | FetchLike;

export interface PendingReport {
    kind: 'crash' | 'feedback';
    origin: ReportOrigin;
    /** Present for `kind: 'crash'`. */
    error?: Error;
    /** Present for `kind: 'feedback'`. */
    title?: string;
    /** Fully merged post options (identity + context + per-call). */
    options: BugSplatOptions;
}

export type BeforePostHook = (
    report: PendingReport,
) => PendingReport | null | undefined | void | Promise<PendingReport | null | undefined | void>;

export type TrustSender = (event: IpcMainInvokeEvent | IpcMainEvent) => boolean;

export interface SessionReplayOptions {
    /** How often rrweb starts a new segment with a full snapshot. Two segments are kept. Default 15000. */
    checkoutEveryMs?: number;
    /** Size cap per segment file; events past it are dropped until the next checkout. Default 5 MB. */
    maxSegmentBytes?: number;
    /** Default `true`. */
    maskAllInputs?: boolean;
    /** Text in matching elements is replaced with `*`. */
    maskTextSelector?: string;
    maskTextClass?: string;
    /** Matching elements are recorded as empty placeholders of the same size. */
    blockSelector?: string;
    blockClass?: string;
    /** Record `<canvas>` content as sampled images. Default `false` (canvases replay blank). */
    recordCanvas?: boolean;
    /** Embed same-origin images in the recording so they show in the player. Default `true`. */
    inlineImages?: boolean;
    /** Record fonts the page loads with the `FontFace` API. Default `true`. */
    collectFonts?: boolean;
    /**
     * Send native crash dumps with the recording. Default `true`: the SDK uploads the dumps in
     * place of Crashpad, and a main-process crash arrives at the next launch. `false` keeps
     * Crashpad's direct upload, and native crash reports carry no recording.
     */
    attachToNativeCrashes?: boolean;
}

export interface ResolvedSessionReplayOptions {
    checkoutEveryMs: number;
    maxSegmentBytes: number;
    maskAllInputs: boolean;
    maskTextSelector?: string;
    maskTextClass?: string;
    blockSelector?: string;
    blockClass?: string;
    recordCanvas: boolean;
    inlineImages: boolean;
    collectFonts: boolean;
    attachToNativeCrashes: boolean;
}

/** Automatic breadcrumbs and log lines, each on by default. */
export interface AutomaticBreadcrumbs {
    /** Pages that fail to load. */
    navigation?: boolean;
    /** Windows created, closed, focused, blurred, full screen, unresponsive and responsive again. */
    window?: boolean;
    /** Renderer and child processes that go away. */
    process?: boolean;
    /** Suspend, resume, screen lock and unlock, and quit. */
    lifecycle?: boolean;
    /** Failed requests and responses with status 400 or above, without the query string. */
    network?: boolean;
    /** Events from Electron's `autoUpdater`. */
    update?: boolean;
    /** Every error report the SDK sends. */
    error?: boolean;
    /** Console messages from renderers and the main process, from `logLevel` up, as log lines. */
    console?: boolean;
}

/** An entry as `beforeAdd` sees it. */
export interface Breadcrumb {
    kind: 'breadcrumb' | 'log';
    /** Unix milliseconds, on the same clock as the session replay recording. */
    timeMs: number;
    level: BreadcrumbLevel;
    category: string;
    message: string;
    data?: BreadcrumbData;
}

export type BeforeAddBreadcrumb = (breadcrumb: Breadcrumb) => Breadcrumb | null | undefined | void;

export interface BreadcrumbsOptions {
    /** Default `true`. */
    enabled?: boolean;
    automatic?: AutomaticBreadcrumbs;
    /** Lowest console level kept as a log line. Default `warning`. */
    logLevel?: BreadcrumbLevel;
    /** Change a breadcrumb or log line, or return `null` to drop it. An entry is dropped if this throws. */
    beforeAdd?: BeforeAddBreadcrumb;
    /**
     * Send breadcrumbs with native crash dumps. By default they go with the dumps whenever the
     * SDK sends them, which session replay turns on. `true` has the SDK send dumps even with
     * session replay off, so a main-process crash arrives at the next launch. `false` never
     * attaches them to dumps.
     */
    attachToNativeCrashes?: boolean;
}

export interface ResolvedBreadcrumbOptions {
    automatic: Required<AutomaticBreadcrumbs>;
    logLevel: BreadcrumbLevel;
    beforeAdd?: BeforeAddBreadcrumb;
    attachToNativeCrashes?: boolean;
}

export interface BugSplatElectronOptions {
    /** BugSplat database. Required; without it reporting is disabled (with a warning). */
    database: string;
    /** Defaults to `app.name`. Sent as `product` (native) and `appName` (JS). */
    application?: string;
    /** Defaults to `app.getVersion()`. Sent as `version` (native) and `appVersion` (JS). */
    version?: string;
    appKey?: string;
    user?: string;
    email?: string;
    description?: string;
    notes?: string;
    attributes?: Record<string, string>;
    /** Files read at post time and attached to JS reports (10 MB total). */
    additionalFilePaths?: string[];
    /** Native Crashpad reporting. `false` disables `crashReporter.start()`. */
    native?: false | NativeOptions;
    /** Preload delivery. `false` = no auto-registration. */
    preload?: false | PreloadOptions;
    main?: MainProcessOptions;
    /** Defaults pushed to every renderer through the preload bridge. */
    renderer?: RendererCaptureOptions;
    processGone?: ProcessGoneOptions;
    /** Report hung renderers (`webContents` `unresponsive`). Default `true`. */
    unresponsive?: boolean;
    /**
     * Experimental, default `false`. When a renderer hangs outside JavaScript (no JavaScript stack
     * can be collected because none is running), end it with `forcefullyCrashRenderer()` so
     * Crashpad writes a minidump of where it is stuck. The page goes away, as with Chromium's
     * "Exit page" button.
     */
    experimentalNativeRendererHangs?: boolean;
    /**
     * Experimental main-process hang reports. Default `false`. Reports main-process hangs with
     * main's JavaScript stack (watchdog worker thread + inspector).
     */
    experimentalMainProcessHangs?: boolean;
    /**
     * Opt-in, default `false`. Record the focused window's DOM with rrweb, keep the last 15 to 30
     * seconds on disk and attach it to crash, error and hang reports the SDK sends.
     */
    sessionReplay?: boolean | SessionReplayOptions;
    /**
     * On by default. Keep the last 128 breadcrumbs and 256 log lines and attach them to the
     * reports the SDK sends. `false` turns them off.
     */
    breadcrumbs?: boolean | BreadcrumbsOptions;
    transport?: TransportOption;
    /** Single interception point for every report. Return `null` to drop it. */
    beforePost?: BeforePostHook;
    /** Which renderer frames may post reports / change identity. Default: top-level frames. */
    trustSender?: TrustSender;
    /** SDK diagnostics. `null` silences them. */
    logger?: Logger | null;
}

export interface ResolvedNativeOptions {
    submitURL?: string;
    productName: string;
    uploadToServer: boolean;
    ignoreSystemCrashHandler: boolean;
    rateLimit: boolean;
    compress: boolean;
    extra: Record<string, string>;
    globalExtra: Record<string, string>;
}

export interface ResolvedPreloadOptions {
    register: boolean;
    path?: string;
    sessions: 'all' | Session[];
    fallbackCapture: boolean;
}

export interface ResolvedOptions {
    database: string;
    application: string;
    version: string;
    initialIdentity: IdentityPatch;
    additionalFilePaths: string[];
    native: false | ResolvedNativeOptions;
    preload: false | ResolvedPreloadOptions;
    main: Required<MainProcessOptions>;
    renderer: Required<RendererCaptureOptions>;
    processGone: {
        renderer: false | GoneReason[];
        child: false | GoneReason[];
        /**
         * The lists are the defaults, which leave out `crashed` and `oom` because native reporting
         * sends a minidump for those. If native reporting doesn't start, they are reported too.
         */
        defaults: { renderer: boolean; child: boolean };
    };
    unresponsive: boolean;
    experimentalNativeRendererHangs: boolean;
    experimentalMainProcessHangs: boolean;
    sessionReplay: false | ResolvedSessionReplayOptions;
    breadcrumbs: false | ResolvedBreadcrumbOptions;
    transport: TransportOption;
    beforePost?: BeforePostHook;
    trustSender?: TrustSender;
    logger?: Logger | null;
}

function resolveGoneReasons(
    value: false | 'all' | GoneReason[] | undefined,
    nativeEnabled: boolean,
): false | GoneReason[] {
    if (value === false) {
        return false;
    }
    if (value === 'all') {
        return [...ALL_GONE_REASONS];
    }
    if (Array.isArray(value)) {
        return [...value];
    }
    return nativeEnabled
        ? [...MINIDUMP_LESS_REASONS]
        : [...MINIDUMP_LESS_REASONS, ...MINIDUMP_REASONS];
}

function clampInteger(
    value: number | undefined,
    fallback: number,
    min: number,
    max: number,
): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, Math.round(value)));
}

const optionalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value ? value : undefined;

export function resolveSessionReplay(
    value: boolean | SessionReplayOptions | undefined,
): false | ResolvedSessionReplayOptions {
    if (!value) {
        return false;
    }
    const options = value === true ? {} : value;
    return {
        checkoutEveryMs: clampInteger(options.checkoutEveryMs, 15_000, 1000, 600_000),
        maxSegmentBytes: clampInteger(
            options.maxSegmentBytes,
            5 * 1024 * 1024,
            64 * 1024,
            100 * 1024 * 1024,
        ),
        maskAllInputs: options.maskAllInputs !== false,
        maskTextSelector: optionalString(options.maskTextSelector),
        maskTextClass: optionalString(options.maskTextClass),
        blockSelector: optionalString(options.blockSelector),
        blockClass: optionalString(options.blockClass),
        recordCanvas: options.recordCanvas === true,
        inlineImages: options.inlineImages !== false,
        collectFonts: options.collectFonts !== false,
        attachToNativeCrashes: options.attachToNativeCrashes !== false,
    };
}

export function resolveBreadcrumbs(
    value: boolean | BreadcrumbsOptions | undefined,
): false | ResolvedBreadcrumbOptions {
    if (value === false) {
        return false;
    }
    const options = value === true || value === undefined ? {} : value;
    if (options.enabled === false) {
        return false;
    }
    const automatic = options.automatic ?? {};
    return {
        automatic: {
            navigation: automatic.navigation !== false,
            window: automatic.window !== false,
            process: automatic.process !== false,
            lifecycle: automatic.lifecycle !== false,
            network: automatic.network !== false,
            update: automatic.update !== false,
            error: automatic.error !== false,
            console: automatic.console !== false,
        },
        logLevel: isBreadcrumbLevel(options.logLevel) ? options.logLevel : 'warning',
        beforeAdd: typeof options.beforeAdd === 'function' ? options.beforeAdd : undefined,
        attachToNativeCrashes:
            typeof options.attachToNativeCrashes === 'boolean'
                ? options.attachToNativeCrashes
                : undefined,
    };
}

/**
 * Whether the SDK uploads native crash dumps itself, with the files they carry: the session
 * replay recording (`sessionReplay.attachToNativeCrashes`, on by default with session replay)
 * or breadcrumbs (`breadcrumbs.attachToNativeCrashes: true`).
 */
export function usesSdkNativeUpload(options: ResolvedOptions): boolean {
    return (
        !!options.database &&
        options.native !== false &&
        options.native.uploadToServer &&
        ((options.sessionReplay !== false && options.sessionReplay.attachToNativeCrashes) ||
            (options.breadcrumbs !== false && options.breadcrumbs.attachToNativeCrashes === true))
    );
}

/** Whether dumps the SDK uploads carry breadcrumbs. */
export function breadcrumbsOnNativeCrashes(options: ResolvedOptions): boolean {
    return (
        usesSdkNativeUpload(options) &&
        options.breadcrumbs !== false &&
        options.breadcrumbs.attachToNativeCrashes !== false
    );
}

/** Whether dumps the SDK uploads carry the session replay recording. */
export function replayOnNativeCrashes(options: ResolvedOptions): boolean {
    return (
        usesSdkNativeUpload(options) &&
        options.sessionReplay !== false &&
        options.sessionReplay.attachToNativeCrashes
    );
}

export function resolveOptions(
    options: BugSplatElectronOptions,
    defaults: { appName: string; appVersion: string },
): ResolvedOptions {
    const application = options.application || defaults.appName;
    const version = options.version || defaults.appVersion;
    const native: false | ResolvedNativeOptions =
        options.native === false
            ? false
            : {
                  submitURL: options.native?.submitURL,
                  productName: options.native?.productName ?? application,
                  uploadToServer: options.native?.uploadToServer ?? true,
                  ignoreSystemCrashHandler: options.native?.ignoreSystemCrashHandler ?? true,
                  rateLimit: options.native?.rateLimit ?? false,
                  compress: options.native?.compress ?? true,
                  extra: { ...(options.native?.extra ?? {}) },
                  globalExtra: { ...(options.native?.globalExtra ?? {}) },
              };
    const preload: false | ResolvedPreloadOptions =
        options.preload === false
            ? false
            : {
                  register: options.preload?.register ?? true,
                  path: options.preload?.path,
                  sessions: options.preload?.sessions ?? 'all',
                  fallbackCapture: options.preload?.fallbackCapture ?? true,
              };
    return {
        database: (options.database ?? '').trim(),
        application,
        version,
        initialIdentity: {
            appKey: options.appKey,
            user: options.user,
            email: options.email,
            description: options.description,
            notes: options.notes,
            attributes: options.attributes,
        },
        additionalFilePaths: [...(options.additionalFilePaths ?? [])],
        native,
        preload,
        main: {
            captureUncaughtExceptions: options.main?.captureUncaughtExceptions ?? true,
            captureUnhandledRejections: options.main?.captureUnhandledRejections ?? true,
            exitOnUncaughtException: options.main?.exitOnUncaughtException ?? false,
            exitOnUnhandledRejection: options.main?.exitOnUnhandledRejection ?? false,
            exitTimeoutMs: options.main?.exitTimeoutMs ?? 5000,
        },
        renderer: {
            captureErrors: options.renderer?.captureErrors ?? true,
            captureUnhandledRejections: options.renderer?.captureUnhandledRejections ?? true,
            includeUrl: options.renderer?.includeUrl ?? true,
        },
        processGone: {
            renderer: resolveGoneReasons(options.processGone?.renderer, native !== false),
            child: resolveGoneReasons(options.processGone?.child, native !== false),
            defaults: {
                renderer: options.processGone?.renderer === undefined,
                child: options.processGone?.child === undefined,
            },
        },
        unresponsive: options.unresponsive !== false,
        experimentalNativeRendererHangs: options.experimentalNativeRendererHangs === true,
        experimentalMainProcessHangs: options.experimentalMainProcessHangs === true,
        sessionReplay: resolveSessionReplay(options.sessionReplay),
        breadcrumbs: resolveBreadcrumbs(options.breadcrumbs),
        transport: options.transport ?? 'node',
        beforePost: options.beforePost,
        trustSender: options.trustSender,
        logger: options.logger,
    };
}
