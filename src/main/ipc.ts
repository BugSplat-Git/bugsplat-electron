import type { BugSplatAttachment } from 'bugsplat';
import {
    BrowserWindow,
    ipcMain,
    webContents,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
    type WebContents,
} from 'electron';
import { emptyIdentity, type IdentityPatch, type IdentitySnapshot } from '../shared/identity';
import { OnceLogger, type Logger } from '../shared/logger';
import {
    CHANNELS,
    LIMITS,
    PROTOCOL_VERSION,
    type BridgeConfig,
    type HelloRequest,
    type HelloResponse,
    type IdentityMessage,
    type PostRequest,
    type PostResult,
    type ReportOrigin,
    type SerializedError,
} from '../shared/protocol';
import { deserializeError } from '../shared/serialize-error';
import { truncateUtf8 } from '../shared/text';
import type { BugSplatElectron } from './client';
import { sessionNowMs, sessionStartMs } from './clock';
import type { ResolvedOptions, TrustSender } from './options';
import { KeyedRateLimiter } from './rate-limit';

const RENDERER_ORIGINS: ReadonlySet<ReportOrigin> = new Set<ReportOrigin>([
    'renderer.error',
    'renderer.unhandledrejection',
    'renderer.manual',
    'renderer.feedback',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, maxBytes: number): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    return truncateUtf8(value, maxBytes);
}

function sanitizeAttributes(value: unknown): Record<string, string> | undefined {
    if (!isRecord(value)) {
        return undefined;
    }
    const result: Record<string, string> = {};
    for (const [key, raw] of Object.entries(value).slice(0, LIMITS.maxAttributes)) {
        if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
            result[truncateUtf8(key, 256)] = truncateUtf8(String(raw), LIMITS.attributeValueBytes);
        }
    }
    return result;
}

function sanitizeAttachments(value: unknown): BugSplatAttachment[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const attachments: BugSplatAttachment[] = [];
    let total = 0;
    for (const item of value) {
        if (!isRecord(item) || typeof item.filename !== 'string') {
            continue;
        }
        let data: Uint8Array | undefined;
        if (item.data instanceof Uint8Array) {
            data = item.data;
        } else if (item.data instanceof ArrayBuffer) {
            data = new Uint8Array(item.data);
        }
        if (!data) {
            continue;
        }
        if (total + data.byteLength > LIMITS.attachmentBytes) {
            break;
        }
        total += data.byteLength;
        attachments.push({ filename: truncateUtf8(item.filename, 255), data });
    }
    return attachments;
}

function sanitizeSerializedError(value: unknown, depth = 0): SerializedError | null {
    if (!isRecord(value) || typeof value.message !== 'string') {
        return null;
    }
    const message = truncateUtf8(value.message, LIMITS.messageBytes);
    const error: SerializedError = {
        name: optionalString(value.name, 256) || 'Error',
        message,
        stack: optionalString(value.stack, LIMITS.stackBytes) || `Error: ${message}`,
    };
    // The renderer stops at LIMITS.causeDepth; a sender that doesn't must not overflow the stack.
    const cause =
        depth < LIMITS.causeDepth ? sanitizeSerializedError(value.cause, depth + 1) : null;
    if (cause) {
        error.cause = cause;
    }
    return error;
}

/** Validate an untrusted `PostRequest` coming from a renderer. Returns `null` when malformed. */
export function validatePostRequest(raw: unknown): PostRequest | null {
    if (!isRecord(raw)) {
        return null;
    }
    const kind = raw.kind === 'feedback' ? 'feedback' : raw.kind === 'crash' ? 'crash' : null;
    if (!kind) {
        return null;
    }
    const origin = RENDERER_ORIGINS.has(raw.origin as ReportOrigin)
        ? (raw.origin as ReportOrigin)
        : kind === 'feedback'
          ? 'renderer.feedback'
          : 'renderer.manual';
    const error = sanitizeSerializedError(raw.error);
    const title = optionalString(raw.title, 1024);
    if (kind === 'crash' && !error) {
        return null;
    }
    if (kind === 'feedback' && !title) {
        return null;
    }
    const options = isRecord(raw.options) ? raw.options : {};
    const context = isRecord(raw.context) ? raw.context : {};
    return {
        kind,
        origin,
        error: error ?? undefined,
        title,
        options: {
            appKey: optionalString(options.appKey, 1024),
            user: optionalString(options.user, 1024),
            email: optionalString(options.email, 1024),
            description: optionalString(options.description, LIMITS.attributeValueBytes),
            attributes: sanitizeAttributes(options.attributes),
            attachments: sanitizeAttachments(options.attachments) as never,
        },
        context: {
            href: optionalString(context.href, 2048),
            visibilityState: optionalString(context.visibilityState, 32),
            isTopLevel: context.isTopLevel !== false,
            capture: context.capture === 'preload' ? 'preload' : 'renderer',
        },
    };
}

/** Validate an untrusted identity patch coming from a renderer. */
export function validateIdentityPatch(raw: unknown): IdentityPatch | null {
    if (!isRecord(raw)) {
        return null;
    }
    const patch: IdentityPatch = {};
    for (const field of ['appKey', 'user', 'email', 'description', 'notes'] as const) {
        const value = optionalString(raw[field], LIMITS.attributeValueBytes);
        if (value !== undefined) {
            patch[field] = value;
        }
    }
    if (isRecord(raw.attributes)) {
        const attributes: Record<string, string | null> = {};
        for (const [key, value] of Object.entries(raw.attributes).slice(0, LIMITS.maxAttributes)) {
            const name = truncateUtf8(key, 256);
            if (value === null) {
                attributes[name] = null;
            } else if (
                typeof value === 'string' ||
                typeof value === 'number' ||
                typeof value === 'boolean'
            ) {
                attributes[name] = truncateUtf8(String(value), LIMITS.attributeValueBytes);
            }
        }
        patch.attributes = attributes;
    }
    if (raw.replaceAttributes === true) {
        patch.replaceAttributes = true;
    }
    return patch;
}

/**
 * Default trust policy: top-level frames of the app's windows may read the identity, change it
 * and post reports. `<webview>` guests are left out: they usually show third-party content.
 */
export const trustTopLevelFrames: TrustSender = (event) => {
    const frame = event.senderFrame;
    if (!frame) {
        return false;
    }
    try {
        return frame.parent === null && event.sender?.getType?.() !== 'webview';
    } catch {
        return false;
    }
};

function safe<T>(fn: () => T): T | undefined {
    try {
        return fn();
    } catch {
        return undefined;
    }
}

/** A renderer's time for its breadcrumb, if it is one this session could have produced. */
function rendererTime(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return undefined;
    }
    const now = sessionNowMs();
    return value >= sessionStartMs() && value <= now ? Math.round(value) : now;
}

/** Context attributes derived from the sending webContents (all `bugsplat.*`). */
export function senderContext(
    sender: WebContents | undefined,
    request: PostRequest,
    includeUrl: boolean,
): Record<string, string> {
    const attributes: Record<string, string> = {
        'bugsplat.processType': 'renderer',
        'bugsplat.capture': request.context.capture,
        'bugsplat.isTopLevel': String(request.context.isTopLevel),
    };
    if (request.context.visibilityState) {
        attributes['bugsplat.visibilityState'] = request.context.visibilityState;
    }
    if (includeUrl) {
        const url = request.context.href ?? safe(() => sender?.getURL());
        if (url) {
            attributes['bugsplat.url'] = url;
        }
    }
    if (!sender) {
        return attributes;
    }
    const title = safe(() => sender.getTitle());
    if (title) {
        attributes['bugsplat.title'] = truncateUtf8(title, 512);
    }
    const type = safe(() => sender.getType());
    if (type) {
        attributes['bugsplat.webContentsType'] = type;
    }
    attributes['bugsplat.webContentsId'] = String(sender.id);
    const pid = safe(() => sender.getOSProcessId());
    if (pid !== undefined) {
        attributes['bugsplat.pid'] = String(pid);
    }
    const visible = safe(() => BrowserWindow.fromWebContents(sender)?.isVisible());
    if (visible !== undefined) {
        attributes['bugsplat.visible'] = String(visible);
    }
    return attributes;
}

export interface IpcDeps {
    ipcMain: Pick<typeof ipcMain, 'on' | 'handle' | 'removeHandler' | 'removeListener'>;
    getAllWebContents: () => WebContents[];
}

const defaultDeps = (): IpcDeps => ({
    ipcMain,
    getAllWebContents: () => webContents.getAllWebContents(),
});

/** Broadcast an identity snapshot to every live webContents. */
export function broadcastIdentity(
    snapshot: IdentitySnapshot,
    contents: WebContents[],
    logger: Logger,
): void {
    const message: IdentityMessage = { identity: snapshot };
    for (const wc of contents) {
        try {
            if (wc.isDestroyed()) {
                continue;
            }
            wc.send(CHANNELS.identity, message);
        } catch (error) {
            logger.warn('failed to broadcast identity to a renderer', error);
        }
    }
}

export function buildBridgeConfig(options: ResolvedOptions, sdkVersion: string): BridgeConfig {
    return {
        database: options.database,
        application: options.application,
        version: options.version,
        sdkVersion,
        capture: {
            errors: options.renderer.captureErrors,
            unhandledRejections: options.renderer.captureUnhandledRejections,
            fallback: options.preload !== false && options.preload.fallbackCapture,
            includeUrl: options.renderer.includeUrl,
        },
        breadcrumbs: {
            network: options.breadcrumbs !== false && options.breadcrumbs.automatic.network,
        },
    };
}

/** Install the main-process side of the preload/renderer protocol. Returns a disposer. */
export function installIpc(
    client: BugSplatElectron,
    logger: Logger,
    deps: IpcDeps = defaultDeps(),
): () => void {
    const options = client.resolvedOptions;
    const trustSender = options.trustSender ?? trustTopLevelFrames;
    // A trustSender that throws trusts nobody.
    const trust = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
        try {
            return trustSender(event) === true;
        } catch (error) {
            logger.warn('trustSender threw; the sender was not trusted', error);
            return false;
        }
    };
    const limiter = new KeyedRateLimiter(5, 1);
    const updateLimiter = new KeyedRateLimiter(20, 5);
    const once = new OnceLogger(logger);
    const watched = new Set<string>();
    // One bucket per webContents in each limiter; drop them when it goes away.
    const limitKey = (sender: WebContents | undefined): string => {
        const id = String(safe(() => sender?.id) ?? 'unknown');
        if (sender && !watched.has(id)) {
            watched.add(id);
            safe(() =>
                sender.once('destroyed', () => {
                    watched.delete(id);
                    limiter.forget(id);
                    updateLimiter.forget(id);
                }),
            );
        }
        return id;
    };
    const config = buildBridgeConfig(options, client.sdkVersion);
    // webContents whose current main-frame document passed `trust` when it said hello. A
    // navigation to another document revokes it until that document says hello and passes.
    const trustedContents = new WeakSet<WebContents>();
    const watchedContents = new WeakSet<WebContents>();
    const trustUntilNavigation = (contents: WebContents): void => {
        trustedContents.add(contents);
        if (watchedContents.has(contents)) {
            return;
        }
        watchedContents.add(contents);
        // `did-navigate` fires for main-frame, cross-document commits only. A same-document
        // navigation (pushState, a fragment) keeps the document and its origin.
        safe(() => contents.on('did-navigate', () => trustedContents.delete(contents)));
    };

    const onHello = (event: IpcMainEvent, request: unknown): void => {
        try {
            const hello = request as HelloRequest | undefined;
            if (
                hello?.protocolVersion !== undefined &&
                hello.protocolVersion !== PROTOCOL_VERSION
            ) {
                logger.warn(
                    `renderer preload speaks protocol v${hello.protocolVersion} but main speaks v${PROTOCOL_VERSION}; update both @bugsplat/electron bundles`,
                );
            }
            // The identity goes only to pages the app trusts; others get none, and no updates.
            // Only the main frame decides for its window: all frames share one webContents.
            const trusted = trust(event);
            if (safe(() => event.senderFrame?.parent) === null) {
                if (trusted) {
                    trustUntilNavigation(event.sender);
                } else {
                    trustedContents.delete(event.sender);
                }
            }
            const response: HelloResponse = {
                protocolVersion: PROTOCOL_VERSION,
                config,
                identity: trusted ? client.store.get() : emptyIdentity(),
                clockMs: sessionNowMs(),
            };
            event.returnValue = response;
        } catch (error) {
            logger.error('hello handler failed', error);
            event.returnValue = null;
        }
    };

    const onPost = async (event: IpcMainInvokeEvent, raw: unknown): Promise<PostResult> => {
        try {
            if (!trust(event)) {
                return { error: 'untrusted sender', response: null };
            }
            const request = validatePostRequest(raw);
            if (!request) {
                return { error: 'invalid request', response: null };
            }
            if (!limiter.take(limitKey(safe(() => event.sender)))) {
                return { error: 'rate limited', response: null };
            }
            const contextAttributes = senderContext(
                safe(() => event.sender),
                request,
                options.renderer.includeUrl,
            );
            const result = await client.report({
                kind: request.kind,
                origin: request.origin,
                error: request.error ? deserializeError(request.error) : undefined,
                title: request.title,
                options: request.options,
                contextAttributes,
                skipDefaultFiles: true,
            });
            return {
                error: result.error ? result.error.message : null,
                response: result.response ?? null,
            };
        } catch (error) {
            logger.error('post handler failed', error);
            return {
                error: error instanceof Error ? error.message : String(error),
                response: null,
            };
        }
    };

    const onUpdate = async (event: IpcMainInvokeEvent, raw: unknown): Promise<void> => {
        try {
            if (!trust(event)) {
                return;
            }
            if (!updateLimiter.take(limitKey(safe(() => event.sender)))) {
                once.warnOnce(
                    'update-rate-limited',
                    'a renderer is changing the identity too often; some changes were dropped',
                );
                return;
            }
            const patch = validateIdentityPatch(raw);
            if (patch) {
                client.store.apply(patch);
            }
        } catch (error) {
            logger.error('identity update handler failed', error);
        }
    };

    const onReplay = async (event: IpcMainInvokeEvent, raw: unknown): Promise<void> => {
        try {
            if (!trust(event)) {
                return;
            }
            const paused = isRecord(raw) ? raw.paused : undefined;
            // Pausing is never throttled: it is how a page keeps sensitive content out.
            if (paused === true) {
                client.pauseReplay();
            } else if (paused === false && updateLimiter.take(limitKey(safe(() => event.sender)))) {
                client.resumeReplay();
            }
        } catch (error) {
            logger.error('replay handler failed', error);
        }
    };

    const onBreadcrumb = (event: IpcMainEvent, raw: unknown): void => {
        try {
            if (!client.breadcrumbs || !isRecord(raw) || !trust(event)) {
                return;
            }
            client.breadcrumbs.add(
                'breadcrumb',
                optionalString(raw.message, LIMITS.messageBytes) ?? '',
                { category: raw.category, level: raw.level, data: raw.data } as never,
                rendererTime(raw.timeMs),
            );
        } catch (error) {
            logger.error('breadcrumb handler failed', error);
        }
    };

    deps.ipcMain.on(CHANNELS.hello, onHello);
    deps.ipcMain.on(CHANNELS.breadcrumb, onBreadcrumb);
    deps.ipcMain.handle(CHANNELS.post, onPost);
    deps.ipcMain.handle(CHANNELS.update, onUpdate);
    deps.ipcMain.handle(CHANNELS.replay, onReplay);
    const unsubscribe = client.store.subscribe((snapshot) =>
        broadcastIdentity(
            snapshot,
            (safe(deps.getAllWebContents) ?? []).filter((wc) => trustedContents.has(wc)),
            logger,
        ),
    );

    return () => {
        unsubscribe();
        deps.ipcMain.removeListener(CHANNELS.hello, onHello);
        deps.ipcMain.removeListener(CHANNELS.breadcrumb, onBreadcrumb);
        deps.ipcMain.removeHandler(CHANNELS.post);
        deps.ipcMain.removeHandler(CHANNELS.update);
        deps.ipcMain.removeHandler(CHANNELS.replay);
    };
}
