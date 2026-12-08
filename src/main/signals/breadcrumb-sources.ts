import {
    app,
    autoUpdater,
    BrowserWindow,
    powerMonitor,
    session,
    type Session,
    type WebContents,
} from 'electron';
import type { EventEmitter } from 'node:events';
import { format } from 'node:util';
import {
    levelRank,
    urlWithoutQuery,
    type BreadcrumbData,
    type BreadcrumbLevel,
} from '../../shared/breadcrumbs';
import { LOG_PREFIX, type Logger } from '../../shared/logger';
import type { BreadcrumbRecorder } from '../breadcrumbs';
import type { BugSplatElectron } from '../client';
import type { ResolvedBreadcrumbOptions } from '../options';
import { isCreatingTransportSession } from '../transport';
import { chainWebRequest } from '../web-request-chain';
import {
    defaultTrackerDeps,
    trackWebContents,
    type WebContentsTrackerDeps,
} from './track-web-contents';

type Emitter = Pick<EventEmitter, 'on' | 'removeListener'>;

export interface BreadcrumbSourceDeps {
    app: Emitter &
        Pick<typeof app, 'whenReady' | 'isReady'> &
        Pick<EventEmitter, 'prependListener'>;
    windows: () => BrowserWindow[];
    powerMonitor: () => Emitter | null;
    autoUpdater: () => (Emitter & Pick<EventEmitter, 'listenerCount'>) | null;
    defaultSession: () => Session;
    tracker: WebContentsTrackerDeps;
    console: Console;
}

function safe<T>(fn: () => T): T | undefined {
    try {
        return fn();
    } catch {
        return undefined;
    }
}

export const defaultBreadcrumbSourceDeps = (): BreadcrumbSourceDeps => ({
    app: app as unknown as BreadcrumbSourceDeps['app'],
    windows: () => BrowserWindow.getAllWindows(),
    powerMonitor: () => powerMonitor as unknown as Emitter,
    autoUpdater: () =>
        safe(() => autoUpdater as unknown as ReturnType<BreadcrumbSourceDeps['autoUpdater']>) ??
        null,
    defaultSession: () => session.defaultSession,
    tracker: defaultTrackerDeps(),
    console,
});

const CONSOLE_LEVELS: Record<string, BreadcrumbLevel> = {
    verbose: 'debug',
    debug: 'debug',
    info: 'info',
    warning: 'warning',
    error: 'error',
};
const CONSOLE_LEVEL_NUMBERS: BreadcrumbLevel[] = ['debug', 'info', 'warning', 'error'];
const MAIN_CONSOLE_METHODS = [
    ['debug', 'debug'],
    ['log', 'info'],
    ['info', 'info'],
    ['warn', 'warning'],
    ['error', 'error'],
] as const;
const IGNORED_SCHEMES = ['devtools:', 'chrome:', 'chrome-extension:', 'data:', 'blob:'];

const isSdkLine = (text: unknown): boolean =>
    typeof text === 'string' && text.startsWith(LOG_PREFIX.slice(0, -1));

function goneLevel(reason: string): BreadcrumbLevel {
    if (reason === 'clean-exit') {
        return 'info';
    }
    return reason === 'killed' ? 'warning' : 'error';
}

/** Automatic breadcrumbs and log lines, each behind its switch. Returns a disposer. */
export function installBreadcrumbSources(
    client: BugSplatElectron,
    recorder: BreadcrumbRecorder,
    options: ResolvedBreadcrumbOptions,
    logger: Logger,
    deps: BreadcrumbSourceDeps = defaultBreadcrumbSourceDeps(),
): () => void {
    const { automatic } = options;
    const disposers: Array<() => void> = [];
    let stopped = false;
    const add = (
        message: string,
        category: string,
        level: BreadcrumbLevel,
        data?: BreadcrumbData,
    ): void => {
        if (!stopped) {
            recorder.add('breadcrumb', message, { category, level, data });
        }
    };
    const listen = (
        target: Emitter,
        event: string,
        listener: Parameters<Emitter['on']>[1],
        prepend = false,
    ): void => {
        if (prepend && 'prependListener' in target) {
            (target as BreadcrumbSourceDeps['app']).prependListener(event, listener);
        } else {
            target.on(event, listener);
        }
        disposers.push(() => target.removeListener(event, listener));
    };
    const keepsLog = (level: BreadcrumbLevel): boolean =>
        levelRank(level) >= levelRank(options.logLevel);

    if (automatic.error) {
        client.onErrorReported = (error, origin) => {
            const firstLine = `${error.name || 'Error'}: ${error.message}`.split('\n')[0];
            add(firstLine, 'error', 'error', { origin });
        };
        disposers.push(() => (client.onErrorReported = null));
    }

    if (automatic.window) {
        const watched = new WeakSet<BrowserWindow>();
        const watch = (browserWindow: BrowserWindow): void => {
            if (watched.has(browserWindow)) {
                return;
            }
            watched.add(browserWindow);
            const id = safe(() => browserWindow.id);
            const data = id === undefined ? undefined : { id };
            const events: Array<[string, string, BreadcrumbLevel]> = [
                ['focus', 'Window focused', 'info'],
                ['blur', 'Window lost focus', 'info'],
                ['enter-full-screen', 'Window entered full screen', 'info'],
                ['leave-full-screen', 'Window left full screen', 'info'],
                ['unresponsive', 'Window unresponsive', 'warning'],
                ['responsive', 'Window responsive again', 'info'],
                ['closed', 'Window closed', 'info'],
            ];
            for (const [event, message, level] of events) {
                safe(() =>
                    browserWindow.on(event as never, () => add(message, 'window', level, data)),
                );
            }
        };
        listen(deps.app, 'browser-window-created', ((
            _event: unknown,
            browserWindow: BrowserWindow,
        ) => {
            add('Window created', 'window', 'info', { id: browserWindow.id });
            watch(browserWindow);
        }) as never);
        for (const browserWindow of safe(deps.windows) ?? []) {
            watch(browserWindow);
        }
    }

    if (automatic.process) {
        // Ahead of the SDK's own listeners, so a process-gone report already carries it.
        listen(
            deps.app,
            'render-process-gone',
            ((
                _event: unknown,
                contents: WebContents,
                details: { reason: string; exitCode: number },
            ) =>
                add('Renderer process gone', 'process', goneLevel(details.reason), {
                    reason: details.reason,
                    exitCode: details.exitCode,
                    ...(safe(() => contents.id) !== undefined
                        ? { webContentsId: contents.id }
                        : {}),
                })) as never,
            true,
        );
        listen(
            deps.app,
            'child-process-gone',
            ((
                _event: unknown,
                details: {
                    type: string;
                    reason: string;
                    exitCode: number;
                    name?: string;
                    serviceName?: string;
                },
            ) =>
                add('Child process gone', 'process', goneLevel(details.reason), {
                    type: details.type,
                    reason: details.reason,
                    exitCode: details.exitCode,
                    ...(details.serviceName || details.name
                        ? { name: (details.serviceName || details.name) as string }
                        : {}),
                })) as never,
            true,
        );
    }

    if (automatic.lifecycle) {
        listen(deps.app, 'before-quit', (() => add('App quitting', 'lifecycle', 'info')) as never);
    }

    if (automatic.update) {
        const updater = deps.autoUpdater();
        if (updater) {
            const events: Array<[string, string, BreadcrumbLevel]> = [
                ['checking-for-update', 'Checking for an update', 'info'],
                ['update-available', 'Update available', 'info'],
                ['update-not-available', 'No update available', 'info'],
                ['before-quit-for-update', 'Quitting to install an update', 'info'],
            ];
            for (const [event, message, level] of events) {
                safe(() => listen(updater, event, (() => add(message, 'update', level)) as never));
            }
            safe(() =>
                listen(updater, 'update-downloaded', ((
                    _event: unknown,
                    _notes: unknown,
                    releaseName: unknown,
                ) =>
                    add(
                        'Update downloaded',
                        'update',
                        'info',
                        typeof releaseName === 'string' && releaseName
                            ? { release: releaseName }
                            : undefined,
                    )) as never),
            );
            const onError = (error: unknown): void => {
                add('Update failed', 'update', 'error', {
                    error: error instanceof Error ? error.message : String(error),
                });
                // Without this listener the emitter would have thrown; keep it that way.
                if (updater.listenerCount('error') === 1) {
                    throw error;
                }
            };
            safe(() => listen(updater, 'error', onError as never));
        }
    }

    if (automatic.navigation || automatic.console) {
        const tracked = new WeakSet<WebContents>();
        disposers.push(
            trackWebContents((contents) => {
                if (tracked.has(contents) || safe(() => contents.getType()) === 'webview') {
                    return;
                }
                tracked.add(contents);
                if (automatic.navigation) {
                    contents.on(
                        'did-fail-load',
                        (
                            _event,
                            code: number,
                            description: string,
                            url: string,
                            isMainFrame: boolean,
                        ) => {
                            // -3 is ERR_ABORTED: a navigation that was replaced or stopped.
                            if (code === -3) {
                                return;
                            }
                            add(
                                'Page failed to load',
                                'navigation',
                                isMainFrame ? 'error' : 'warning',
                                {
                                    url: urlWithoutQuery(url),
                                    code,
                                    description,
                                    mainFrame: isMainFrame,
                                },
                            );
                        },
                    );
                }
                if (automatic.console) {
                    contents.on('console-message', ((...args: unknown[]) =>
                        onConsoleMessage(args)) as never);
                }
            }, deps.tracker),
        );
    }

    const onConsoleMessage = (args: unknown[]): void => {
        const [event] = args as [Record<string, unknown> | undefined];
        const positional = typeof args[1] === 'number';
        const level = positional
            ? CONSOLE_LEVEL_NUMBERS[args[1] as number]
            : CONSOLE_LEVELS[String(event?.level)];
        const message = positional ? args[2] : event?.message;
        if (!level || !keepsLog(level) || typeof message !== 'string' || isSdkLine(message)) {
            return;
        }
        const source = positional ? args[4] : event?.sourceId;
        const line = positional ? args[3] : event?.lineNumber;
        const data: BreadcrumbData = {};
        if (typeof source === 'string' && source) {
            data.source = urlWithoutQuery(source);
        }
        if (typeof line === 'number' && line > 0) {
            data.line = line;
        }
        recorder.add('log', message, { category: 'console', level, data });
    };

    if (automatic.console) {
        const target = deps.console as unknown as Record<string, unknown>;
        for (const [method, level] of MAIN_CONSOLE_METHODS) {
            const original = target[method];
            if (typeof original !== 'function' || !keepsLog(level)) {
                continue;
            }
            const wrapped = function (this: unknown, ...args: unknown[]): void {
                original.apply(this, args);
                if (!stopped && !isSdkLine(args[0])) {
                    recorder.add('log', format(...args), { category: 'main', level });
                }
            };
            target[method] = wrapped;
            disposers.push(() => {
                if (target[method] === wrapped) {
                    target[method] = original;
                }
            });
        }
    }

    const ready = safe(() => deps.app.isReady()) === true;
    const onReady = (): void => {
        if (stopped) {
            return;
        }
        if (automatic.lifecycle) {
            const monitor = safe(deps.powerMonitor);
            const events: Array<[string, string]> = [
                ['suspend', 'System suspended'],
                ['resume', 'System resumed'],
                ['lock-screen', 'Screen locked'],
                ['unlock-screen', 'Screen unlocked'],
            ];
            for (const [event, message] of monitor ? events : []) {
                safe(() =>
                    listen(monitor!, event, (() => add(message, 'lifecycle', 'info')) as never),
                );
            }
        }
        if (automatic.network && !ready) {
            const defaultSession = safe(deps.defaultSession);
            if (defaultSession) {
                watchNetwork(defaultSession);
            }
        }
    };

    const watchedSessions = new WeakSet<Session>();
    const watchNetwork = (target: Session): void => {
        const webRequest = safe(() => target.webRequest);
        if (!webRequest || watchedSessions.has(target)) {
            return;
        }
        watchedSessions.add(target);
        const ignored = (url: string): boolean =>
            IGNORED_SCHEMES.some((scheme) => url.startsWith(scheme));
        chainWebRequest(webRequest, 'onCompleted', (details) => {
            const { url, method, statusCode, resourceType } = details as {
                url: string;
                method?: string;
                statusCode?: number;
                resourceType?: string;
            };
            if (typeof statusCode !== 'number' || statusCode < 400 || ignored(url)) {
                return;
            }
            add(
                `Request failed: ${method ?? 'GET'} ${urlWithoutQuery(url)}`,
                'network',
                statusCode >= 500 ? 'error' : 'warning',
                { status: statusCode, ...(resourceType ? { type: resourceType } : {}) },
            );
        });
        chainWebRequest(webRequest, 'onErrorOccurred', (details) => {
            const { url, method, error, resourceType } = details as {
                url: string;
                method?: string;
                error?: string;
                resourceType?: string;
            };
            if (error === 'net::ERR_ABORTED' || ignored(url)) {
                return;
            }
            add(`Request failed: ${method ?? 'GET'} ${urlWithoutQuery(url)}`, 'network', 'error', {
                error: String(error ?? 'unknown'),
                ...(resourceType ? { type: resourceType } : {}),
            });
        });
    };

    if (automatic.network) {
        if (ready) {
            logger.warn(
                'network breadcrumbs are off for sessions created before init(); call init() before the app is ready',
            );
        }
        listen(deps.app, 'session-created', ((created: Session) => {
            if (!stopped && !isCreatingTransportSession()) {
                watchNetwork(created);
            }
        }) as never);
    }

    void Promise.resolve(safe(() => deps.app.whenReady()))
        .then(onReady)
        .catch(() => undefined);

    return () => {
        stopped = true;
        for (const dispose of disposers.splice(0)) {
            safe(dispose);
        }
    };
}
