import { BrowserWindow, app } from 'electron';
import { join } from 'node:path';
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
import { NATIVE_UPLOAD_LIMITS, NativeUploader } from './native-upload';
import { buildSubmitUrl } from './native';
import { usesSdkNativeUpload } from './options';
import { installReplay, replayDirectoryOf, replayPreloadPath } from './replay';
import { readReplayDirectory } from './replay-segments';
import { createFetch } from './transport';
import { RunRegistry } from './runs';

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
            name: 'run directory',
            run: ({ client, options, logger }) => {
                if (!client.enabled) {
                    return;
                }
                const runs = new RunRegistry({
                    root: join(app.getPath('userData'), 'bugsplat'),
                    logger,
                });
                if (!options.replay) {
                    // Nothing this run writes or sends needs the files of runs that are over.
                    runs.sweep(0);
                    return;
                }
                if (runs.claim()) {
                    client.runs = runs;
                    // A run that quits leaves nothing behind, unless a child process's crash
                    // is still waiting for its dump; one that crashes or is killed keeps its
                    // directory for the next launch.
                    app.on('quit', () => runs.end(client.nativeUploader?.preserving ?? false));
                }
                // With the SDK sending dumps, runs that are over are removed only once their
                // recordings were kept for the dumps they left.
                if (!(client.nativeStarted && usesSdkNativeUpload(options) && options.native)) {
                    runs.sweep();
                }
            },
        },

        {
            name: 'replay',
            run: ({ client, options, logger }) => {
                if (!options.replay || !client.enabled) {
                    return;
                }
                if (!client.runs) {
                    logger.warn(
                        'replay is off: its directory under userData cannot be created or locked',
                    );
                    return;
                }
                const trustSender = options.trustSender ?? trustTopLevelFrames;
                client.replay = installReplay(
                    options.replay,
                    logger,
                    (event) => {
                        try {
                            return trustSender(event) === true;
                        } catch {
                            return false;
                        }
                    },
                    client.runs,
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
            name: 'native crash upload',
            run: ({ client, options, logger }) => {
                if (!client.nativeStarted || !usesSdkNativeUpload(options) || !options.native) {
                    return;
                }
                const replay = client.replay;
                // Without a run directory of its own, this run still tells which runs are live.
                const runs =
                    client.runs ??
                    new RunRegistry({ root: join(app.getPath('userData'), 'bugsplat'), logger });
                const uploader = new NativeUploader({
                    databasePath: app.getPath('crashDumps'),
                    statePath: join(app.getPath('userData'), 'bugsplat', 'native-uploads.json'),
                    submitUrl: options.native.submitURL || buildSubmitUrl(options.database),
                    compress: options.native.compress,
                    rateLimit: options.native.rateLimit,
                    fetch: createFetch(options.transport),
                    logger,
                    currentReplay: async () => (replay ? replay.attachments() : []),
                    runId: runs.runId,
                    isRunLive: (runId) => runs.isLive(runId),
                    runReplay: (runId) =>
                        readReplayDirectory(replayDirectoryOf(runs.directoryOf(runId)), {
                            runId,
                            throwOnReadError: true,
                        }),
                });
                client.nativeUploader = uploader;
                // Before anything waits on the network, so an early exit can't lose it.
                // Runs that are over are removed only once every recording they hold for a dump
                // was kept; otherwise a later launch tries again.
                void uploader
                    .keepEarlierReplays()
                    .then((kept) => kept && runs.sweep())
                    .catch(() => undefined);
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
