import { BrowserWindow } from 'electron';
import { enableJsCallStacks } from './features';
import type { InitStep } from './init';
import { installIpc, trustTopLevelFrames } from './ipc';
import { registerPreloadEverywhere } from './preload-registrar';
import { installPreloadErrorCapture } from './signals/preload-error';
import { installProcessGone } from './signals/process-gone';
import { defaultTrackerDeps } from './signals/track-web-contents';
import {
    defaultPendingHangPath,
    installMainUnresponsive,
    postPendingHang,
} from './signals/main-unresponsive';
import { installUnresponsive } from './signals/unresponsive';
import { installSessionReplay, replayPreloadPath } from './session-replay';

/** Setup steps run by `init()` after the native reporter and main-process handlers. */
export function defaultSteps(): InitStep[] {
    return [
        {
            name: 'js call stacks feature',
            run: ({ options, logger }) => {
                if (options.unresponsive) {
                    enableJsCallStacks(logger);
                }
            },
        },

        {
            name: 'preload registration',
            run: ({ options, logger }) => {
                if (options.preload !== false && options.preload.register) {
                    registerPreloadEverywhere(options.preload, logger);
                }
            },
        },

        {
            name: 'renderer ipc',
            run: ({ client, logger }) => {
                installIpc(client, logger);
            },
        },

        {
            name: 'process-gone reports',
            run: ({ client, options, logger }) => {
                installProcessGone(client, options.processGone, logger);
            },
        },

        {
            name: 'unresponsive reports',
            run: ({ client, options, logger }) => {
                if (!options.unresponsive) {
                    return;
                }
                const hangOptions = { endHungRenderers: options.experimentalNativeRendererHangs };
                installUnresponsive(client, hangOptions, logger, {
                    ...defaultTrackerDeps(),
                    isVisible: (contents) => BrowserWindow.fromWebContents(contents)?.isVisible(),
                    now: () => Date.now(),
                    isMasBuild: () => process.mas === true,
                });
            },
        },

        {
            name: 'session replay',
            run: ({ client, options, logger }) => {
                if (!options.sessionReplay || !client.enabled) {
                    return;
                }
                const trustSender = options.trustSender ?? trustTopLevelFrames;
                client.sessionReplay = installSessionReplay(
                    options.sessionReplay,
                    logger,
                    (event) => {
                        try {
                            return trustSender(event) === true;
                        } catch {
                            return false;
                        }
                    },
                );
                if (options.preload !== false && options.preload.register) {
                    registerPreloadEverywhere(options.preload, logger, undefined, {
                        filePath: replayPreloadPath,
                        id: 'bugsplat-replay',
                    });
                }
            },
        },

        {
            name: 'main-process hang reports',
            run: ({ client, options, logger }) => {
                // A hang report left on disk by the previous run (the app was killed while hung).
                if (client.enabled) {
                    void postPendingHang(client, defaultPendingHangPath(), 'next-launch', logger);
                }
                if (options.experimentalMainProcessHangs) {
                    installMainUnresponsive(client, logger);
                }
            },
        },

        {
            name: 'preload-error reports',
            run: ({ client, logger }) => {
                installPreloadErrorCapture(client, logger, defaultTrackerDeps());
            },
        },
    ];
}
