import { BrowserWindow, app, type WebContents } from 'electron';
import type { Logger } from '../../shared/logger';
import type { BugSplatElectron } from '../client';
import { MINIDUMP_REASONS, type GoneReason, type ResolvedOptions } from '../options';
import { KeyedRateLimiter } from '../rate-limit';
import { describeWebContents } from './track-web-contents';

export interface RenderGoneDetails {
    reason: string;
    exitCode: number;
}

export interface ChildGoneDetails extends RenderGoneDetails {
    type: string;
    serviceName?: string;
    name?: string;
}

function goneError(name: string, message: string, reason: string, event: string): Error {
    const error = new Error(message);
    error.name = name;
    error.stack = `${name}: ${message}\n    at ${event}.${reason} (electron)`;
    return error;
}

export interface ProcessGoneDeps {
    app: Pick<typeof app, 'on' | 'removeListener'>;
    isVisible: (contents: WebContents) => boolean | undefined;
}

const defaultDeps = (): ProcessGoneDeps => ({
    app,
    isVisible: (contents) => BrowserWindow.fromWebContents(contents)?.isVisible(),
});

/**
 * Companion JS reports for `render-process-gone` / `child-process-gone`. By default only reasons
 * that never produce a minidump are reported, so native crashes are not double counted.
 */
export function installProcessGone(
    client: BugSplatElectron,
    options: ResolvedOptions['processGone'],
    logger: Logger,
    deps: ProcessGoneDeps = defaultDeps(),
): () => void {
    const limiter = new KeyedRateLimiter(5, 0.2);

    // With the default lists, a crash or OOM is left to its minidump, unless native reporting
    // never started (crashReporter.start() failed, or no database), when there is none.
    const shouldReport = (list: false | GoneReason[], defaults: boolean, reason: string): boolean =>
        list !== false &&
        (list.includes(reason as GoneReason) ||
            (defaults &&
                !client.nativeStarted &&
                MINIDUMP_REASONS.includes(reason as GoneReason))) &&
        limiter.take(reason);

    // The dump of a crashed process carries the recording, so its companion report doesn't.
    const companionReplay = (reason: string) =>
        client.dumpsCarryReplay && MINIDUMP_REASONS.includes(reason as GoneReason) ? [] : undefined;
    const companionBreadcrumbs = (reason: string) =>
        client.dumpsCarryBreadcrumbs && MINIDUMP_REASONS.includes(reason as GoneReason)
            ? []
            : undefined;
    const uploadDump = (reason: string): void => {
        if (client.nativeUploader && reason !== 'clean-exit') {
            void client.nativeUploader.onProcessGone().catch(() => undefined);
        }
    };

    const onRenderGone = (
        _event: unknown,
        contents: WebContents,
        details: RenderGoneDetails,
    ): void => {
        uploadDump(details.reason);
        try {
            if (!shouldReport(options.renderer, options.defaults.renderer, details.reason)) {
                return;
            }
            const context = describeWebContents(contents, deps.isVisible);
            const target = context['bugsplat.title'] || context['bugsplat.url'] || 'renderer';
            const message = `Renderer process gone: ${details.reason} (exit code ${details.exitCode}) — ${target}`;
            void client.report({
                kind: 'crash',
                origin: 'render-process-gone',
                error: goneError(
                    'RenderProcessGone',
                    message,
                    details.reason,
                    'render-process-gone',
                ),
                contextAttributes: {
                    'bugsplat.processType': 'renderer',
                    'bugsplat.reason': details.reason,
                    'bugsplat.exitCode': String(details.exitCode),
                    ...context,
                },
                replay: companionReplay(details.reason),
                breadcrumbs: companionBreadcrumbs(details.reason),
            });
        } catch (error) {
            logger.error('render-process-gone handler failed', error);
        }
    };

    const onChildGone = (_event: unknown, details: ChildGoneDetails): void => {
        uploadDump(details.reason);
        try {
            if (!shouldReport(options.child, options.defaults.child, details.reason)) {
                return;
            }
            const suffix = details.serviceName || details.name;
            const message = `${details.type} process gone: ${details.reason} (exit code ${details.exitCode})${suffix ? ` — ${suffix}` : ''}`;
            const attributes: Record<string, string> = {
                'bugsplat.processType': details.type,
                'bugsplat.reason': details.reason,
                'bugsplat.exitCode': String(details.exitCode),
            };
            if (details.serviceName) {
                attributes['bugsplat.serviceName'] = details.serviceName;
            }
            if (details.name) {
                attributes['bugsplat.name'] = details.name;
            }
            void client.report({
                kind: 'crash',
                origin: 'child-process-gone',
                error: goneError('ChildProcessGone', message, details.reason, 'child-process-gone'),
                contextAttributes: attributes,
                replay: companionReplay(details.reason),
                breadcrumbs: companionBreadcrumbs(details.reason),
            });
        } catch (error) {
            logger.error('child-process-gone handler failed', error);
        }
    };

    deps.app.on('render-process-gone', onRenderGone as never);
    deps.app.on('child-process-gone', onChildGone as never);
    return () => {
        deps.app.removeListener('render-process-gone', onRenderGone as never);
        deps.app.removeListener('child-process-gone', onChildGone as never);
    };
}
