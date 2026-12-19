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
import { BSR1, maxSlotsFor } from './replay-ring';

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
    /** Present for `kind: 'feedback'`: the group the feedback is filed under. */
    group?: string;
    /** Fully merged post options (identity + context + per-call). */
    options: BugSplatOptions;
}

export type BeforePostHook = (
    report: PendingReport,
) => PendingReport | null | undefined | void | Promise<PendingReport | null | undefined | void>;

export type TrustSender = (event: IpcMainInvokeEvent | IpcMainEvent) => boolean;

/** Experimental: these options and the file format may change in a minor release. */
export interface ReplayOptions {
    /** Milliseconds between screenshots. Default 1000 (one a second), from 100 to 60,000. */
    intervalMs?: number;
    /**
     * Screenshots kept: the newest replace the oldest. Default 20, at most 120. Fewer when
     * `slotCapacityKB` is large, as the recording is at most 16 MiB (15 screenshots at 1024 KB).
     */
    frameCount?: number;
    /** Space for one JPEG, in KB. Default 96 (4 to 1024). A larger frame is re-encoded smaller or skipped. */
    slotCapacityKB?: number;
    /** Screenshots are scaled so their long edge is at most this many pixels. Default 640 (64 to 4096). */
    maxSize?: number;
}

export interface ResolvedReplayOptions {
    intervalMs: number;
    frameCount: number;
    /** Bytes. */
    slotCapacity: number;
    maxSize: number;
}

/** Automatic breadcrumbs, each on by default once breadcrumbs are on. */
export interface AutomaticBreadcrumbs {
    /** Pages that fail to load. */
    navigation?: boolean;
    /** Windows created, closed, focused, blurred, full screen, unresponsive and responsive again. */
    window?: boolean;
    /** Renderer and child processes that go away. */
    process?: boolean;
    /** Suspend, resume, screen lock and unlock, and quit. */
    lifecycle?: boolean;
    /** Failed `net.fetch()` and `net.request()` calls in main, and `fetch()` and `XMLHttpRequest` in renderers that call the renderer `init()`. */
    network?: boolean;
    /** Events from Electron's `autoUpdater`. */
    update?: boolean;
    /** Every error report the SDK sends. */
    error?: boolean;
    /**
     * Console messages from renderers and the main process, from `logLevel` up, as breadcrumbs in
     * category `log` with `process` (`main` or `renderer`) in their data.
     * They can contain personal data (whatever your app logs); `false` turns off just these.
     */
    console?: boolean;
}

/** A breadcrumb as `beforeAdd` sees it. */
export interface Breadcrumb {
    /** Unix milliseconds, on the same clock as the replay recording. */
    timeMs: number;
    level: BreadcrumbLevel;
    category: string;
    message: string;
    data?: BreadcrumbData;
}

export type BeforeAddBreadcrumb = (breadcrumb: Breadcrumb) => Breadcrumb | null | undefined | void;

/** Experimental: these options and the breadcrumbs file format may change in a minor release. */
export interface BreadcrumbsOptions {
    /** Default `true` when an options object is given; `breadcrumbs` itself is off by default. */
    enabled?: boolean;
    automatic?: AutomaticBreadcrumbs;
    /** Lowest console level kept as a breadcrumb. Default `warning`. */
    logLevel?: BreadcrumbLevel;
    /** Change a breadcrumb, or return `null` to drop it. A breadcrumb is dropped if this throws. */
    beforeAdd?: BeforeAddBreadcrumb;
}

export interface ResolvedBreadcrumbOptions {
    automatic: Required<AutomaticBreadcrumbs>;
    logLevel: BreadcrumbLevel;
    beforeAdd?: BeforeAddBreadcrumb;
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
     * Experimental (the API and file format may change), opt-in, default `false`. Take a
     * screenshot once a second of the focused window, or of the window focused last while the app
     * is in the background, keep the last 20 and attach them to crash, error and hang reports.
     * Screenshots show everything on screen, including what people type: pause it around sensitive
     * screens with `pauseReplay()`.
     */
    replay?: boolean | ReplayOptions;
    /**
     * Experimental (the API and file format may change), opt-in, default `false`. Keep the last
     * 256 breadcrumbs and attach them to the reports the SDK sends. Console messages become
     * breadcrumbs in category `log` and can contain personal data; `{ automatic: { console: false } }`
     * leaves them out. While breadcrumbs are off, `addBreadcrumb()` does nothing.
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
    replay: false | ResolvedReplayOptions;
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
    const chosen = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    return Math.min(max, Math.max(min, Math.round(chosen)));
}

export function resolveReplay(
    value: boolean | ReplayOptions | undefined,
): false | ResolvedReplayOptions {
    if (!value) {
        return false;
    }
    const options = value === true ? {} : value;
    const slotCapacity =
        clampInteger(
            options.slotCapacityKB,
            96,
            BSR1.minSlotCapacity / 1024,
            BSR1.maxSlotCapacity / 1024,
        ) * 1024;
    return {
        intervalMs: clampInteger(options.intervalMs, 1000, 100, 60_000),
        frameCount: clampInteger(options.frameCount, 20, 1, maxSlotsFor(slotCapacity)),
        slotCapacity,
        maxSize: clampInteger(options.maxSize, 640, 64, 4096),
    };
}

export function resolveBreadcrumbs(
    value: boolean | BreadcrumbsOptions | undefined,
): false | ResolvedBreadcrumbOptions {
    // Off unless the app turns breadcrumbs on.
    if (!value) {
        return false;
    }
    const options = value === true ? {} : value;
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
    };
}

/**
 * Whether the SDK uploads native crash dumps itself, with the replay recording and breadcrumbs.
 * It does only when either is on (both are off by default): Electron's crashReporter can't attach
 * files to a minidump. With both off, Crashpad uploads every dump itself, as without replay.
 */
export function usesSdkNativeUpload(options: ResolvedOptions): boolean {
    return (
        !!options.database &&
        options.native !== false &&
        options.native.uploadToServer &&
        (options.replay !== false || options.breadcrumbs !== false)
    );
}

/** Whether dumps the SDK uploads carry breadcrumbs. */
export function breadcrumbsOnNativeCrashes(options: ResolvedOptions): boolean {
    return usesSdkNativeUpload(options) && options.breadcrumbs !== false;
}

/** Whether dumps the SDK uploads carry the replay recording. */
export function replayOnNativeCrashes(options: ResolvedOptions): boolean {
    return usesSdkNativeUpload(options) && options.replay !== false;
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
        replay: resolveReplay(options.replay),
        breadcrumbs: resolveBreadcrumbs(options.breadcrumbs),
        transport: options.transport ?? 'node',
        beforePost: options.beforePost,
        trustSender: options.trustSender,
        logger: options.logger,
    };
}
