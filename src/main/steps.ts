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
import { app } from 'electron';
import { join } from 'node:path';
import { NATIVE_UPLOAD_LIMITS, NativeUploader } from './native-upload';
import { buildSubmitUrl } from './native';
import { usesSdkNativeUpload } from './options';
import { installSessionReplay, replayPreloadPath } from './session-replay';
import { createFetch } from './transport';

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
                if (!client.nativeStarted || !usesSdkNativeUpload(options) || !options.native) {
                    return;
                }
                const replay = client.sessionReplay;
                const uploader = new NativeUploader({
                    databasePath: app.getPath('crashDumps'),
                    statePath: join(app.getPath('userData'), 'bugsplat', 'native-uploads.json'),
                    submitUrl: options.native.submitURL || buildSubmitUrl(options.database),
                    compress: options.native.compress,
                    fetch: createFetch(options.transport),
                    logger,
                    currentReplay: () => replay.attachments(),
                    previousReplayDirectory: replay.previousDirectory,
                });
                client.nativeUploader = uploader;
                void app
                    .whenReady()
                    .then(() => {
                        uploader.watch();
                        setTimeout(
                            () => void uploader.uploadEarlierDumps().catch(() => undefined),
                            NATIVE_UPLOAD_LIMITS.startupDelayMs,
                        ).unref?.();
                    })
                    .catch(() => undefined);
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
