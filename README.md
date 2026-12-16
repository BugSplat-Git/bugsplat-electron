[![bugsplat-github-banner-basic-outline](https://user-images.githubusercontent.com/20464226/149019306-3186103c-5315-4dad-a499-4fd1df408475.png)](https://bugsplat.com)
<br/>

# <div align="center">BugSplat</div>

### **<div align="center">Crash and error reporting built for busy developers.</div>**

<div align="center">
    <a href="https://bsky.app/profile/bugsplatco.bsky.social"><img alt="Follow BugSplat on Bluesky" src="https://img.shields.io/badge/Follow%20BugSplat-Bluesky-blue?logo=bluesky&style=social"></a>
    <a href="https://discord.gg/K4KjjRV5ve"><img alt="Join BugSplat on Discord" src="https://img.shields.io/discord/664965194799251487?label=Join%20Discord&logo=Discord&style=social"></a>
    <br/>
    <a href="https://www.npmjs.com/package/@bugsplat/electron"><img alt="@bugsplat/electron on npm" src="https://img.shields.io/npm/v/@bugsplat/electron?label=npm&logo=npm"></a>
</div>

## Introduction

`@bugsplat/electron` is BugSplat's crash and error reporting SDK for Electron. One `init()` in the main process gives you:

- **Native crashes** in every process (main, renderers, GPU, utility, native addons) as Crashpad minidumps, symbolicated by BugSplat.
- **JavaScript errors** in the main process (`uncaughtException`, `unhandledRejection`) and in every renderer (`error`, `unhandledrejection`) — renderer reports travel to the main process over IPC, so no Content Security Policy changes are needed.
- **Renderer hangs** with the JavaScript call stack that was running when the page stopped responding.
- **Out-of-memory crashes** with the JavaScript stack, heap statistics and OOM location as searchable attributes (Electron 42.10.1+).
- **One identity everywhere**: the user, email, application key, description and attributes you set in main or in a renderer are applied to native crash keys in every process, to main-process reports and to renderer reports.

Supported: Electron 35 and later (OOM crash keys need 42.10.1+). Before you start, [sign up](https://app.bugsplat.com/v2/sign-up) for BugSplat and create a database. The [example app](example/) in this repo demonstrates every feature.

## Installation

```sh
npm i @bugsplat/electron
```

`bugsplat` is a peer dependency and is installed automatically by npm 7+. Set a `BUGSPLAT_DATABASE` environment variable to your BugSplat database on the machine that builds your app. [`@bugsplat/symbol-upload`](https://github.com/BugSplat-Git/symbol-upload) reads the same variable, so the SDK and your symbol uploads share one value and the database stays out of your repository:

```sh
export BUGSPLAT_DATABASE=fred
```

## Quick start

**Main process** — call `init()` at the top level of your main script, before `app.whenReady()`:

```ts
import { init } from '@bugsplat/electron';

const bugsplat = init({ database: process.env.BUGSPLAT_DATABASE! });

bugsplat.setUser('Fred');
bugsplat.setEmail('fred@bedrock.com');
bugsplat.setAttribute('plan', 'pro');
```

`BUGSPLAT_DATABASE` is not set on your users' machines, so have your bundler replace `process.env.BUGSPLAT_DATABASE` with its value at build time. With Vite, add a `define` entry to the main-process config:

```ts
import { defineConfig } from 'vite';

export default defineConfig({
    define: {
        'process.env.BUGSPLAT_DATABASE': JSON.stringify(process.env.BUGSPLAT_DATABASE),
    },
});
```

webpack's `EnvironmentPlugin` and esbuild's `--define` do the same. `application` and `version` default to `app.name` and `app.getVersion()`, which Electron reads from `package.json`.

Electron sets `app.name` to `productName` when `package.json` has one, while `symbol-upload` uses `name`. If the two differ, give both the same application name, or your source maps and symbols are uploaded under a different application than your reports. Either pass `application` to `init()`:

```ts
const bugsplat = init({ database: process.env.BUGSPLAT_DATABASE!, application: 'my-electron-app' });
```

or pass `-a "My App"` to the `symbol-upload` commands in [Symbols and source maps](#symbols-and-source-maps).

**Renderer** — one line in your page or bundle:

```ts
import { init } from '@bugsplat/electron/renderer';

init();
```

No bundler in the renderer? Load the global build instead:

```html
<script src="./vendor/renderer.global.js"></script>
<script>
    BugSplatElectron.init();
</script>
```

(`node_modules/@bugsplat/electron/dist/renderer.global.js` — copy it next to your page at build time.)

That's it. Throw an error in either process, or call `process.crash()`, and the report shows up on the [Crashes](https://app.bugsplat.com/v2/crashes) page a few seconds later.

## Configuration

`init()` accepts the following options. Everything but `database` is optional.

| Option                            | Type                            | Default                          | Description                                                                                                                                                                                       |
| --------------------------------- | ------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `database`                        | `string`                        | —                                | Your BugSplat database. Without it reporting is disabled (with a warning).                                                                                                                        |
| `application`                     | `string`                        | `app.name`                       | Application name (`product` on native reports, `appName` on JS reports).                                                                                                                          |
| `version`                         | `string`                        | `app.getVersion()`               | Application version.                                                                                                                                                                              |
| `appKey`                          | `string`                        |                                  | Application key (`key` on native reports).                                                                                                                                                        |
| `user`, `email`                   | `string`                        |                                  | User identity. `email` is what BugSplat's Electron endpoint reads today; `user` is searchable as an attribute.                                                                                    |
| `description`                     | `string`                        |                                  | Description (`comments` on native reports).                                                                                                                                                       |
| `notes`                           | `string`                        |                                  | Notes (`notes` on native reports, `notes` attribute on JS reports).                                                                                                                               |
| `attributes`                      | `Record<string, string>`        | `{}`                             | Searchable key/value attributes, applied to native crash keys and JS reports.                                                                                                                     |
| `additionalFilePaths`             | `string[]`                      | `[]`                             | Files attached to main-process JS reports (10 MB total).                                                                                                                                          |
| `native`                          | `false \| NativeOptions`        | see below                        | `crashReporter.start()` options. `false` disables native reporting.                                                                                                                               |
| `preload`                         | `false \| PreloadOptions`       | `{ register: true }`             | Automatic preload registration (see [Renderer setup](#renderer-setup)).                                                                                                                           |
| `main`                            | `MainProcessOptions`            | see below                        | Main-process JS error handling.                                                                                                                                                                   |
| `renderer`                        | `RendererCaptureOptions`        | capture everything               | Defaults pushed to every renderer (`captureErrors`, `captureUnhandledRejections`, `includeUrl`).                                                                                                  |
| `processGone`                     | `ProcessGoneOptions`            | minidump-less reasons            | Companion JS reports for `render-process-gone` / `child-process-gone` (see [How it works](#how-it-works)).                                                                                        |
| `unresponsive`                    | `boolean`                       | `true`                           | Report hung renderers, with the JavaScript stack. Requires serving your UI from a custom protocol; see [Renderer hangs](#renderer-hangs).                                                         |
| `experimentalNativeRendererHangs` | `boolean`                       | `false`                          | Experimental. End a renderer hung outside JavaScript to capture a minidump of it; see [Renderer hangs outside JavaScript](#renderer-hangs-outside-javascript).                                    |
| `experimentalMainProcessHangs`    | `boolean`                       | `false`                          | Experimental. Report main-process hangs with main's JavaScript stack; see [Main-process hangs (experimental)](#main-process-hangs-experimental).                                                  |
| `replay`                          | `boolean \| ReplayOptions`      | `false`                          | Opt-in. Attach the last 15 to 30 seconds of the focused window, recorded with rrweb; see [Replay](#replay).                                                                                       |
| `breadcrumbs`                     | `boolean \| BreadcrumbsOptions` | `true`                           | Breadcrumbs and log lines attached to the reports the SDK sends; see [Breadcrumbs](#breadcrumbs).                                                                                                 |
| `transport`                       | `'node' \| 'net' \| fetch`      | `'node'`                         | `'net'` sends JS reports through Electron's network stack from an in-memory session (system proxy, PAC and enterprise certificates; your app's cookies are never sent).                           |
| `beforePost`                      | `(report) => report \| null`    |                                  | Inspect, modify or drop (`null`) every report before it is sent.                                                                                                                                  |
| `trustSender`                     | `(event) => boolean`            | top-level frames, no `<webview>` | Which renderer frames may read the identity, change it and post reports. Set it if your app loads third-party pages in its own windows (see [Identity and attributes](#identity-and-attributes)). |
| `logger`                          | `Logger \| null`                | `console`                        | SDK diagnostics. `null` silences them.                                                                                                                                                            |

`native`: `submitURL` (default `https://{database}.bugsplat.com/post/electron/v2/crash.php`), `productName`, `uploadToServer` (`true`), `ignoreSystemCrashHandler` (`true`), `rateLimit` (`false`), `compress` (`true`), `extra` (main-process crash keys), `globalExtra` (crash keys sent with every process; they cannot change after startup, so identity fields are rejected here).

`main`: `captureUncaughtExceptions` (`true`), `captureUnhandledRejections` (`true`), `exitOnUncaughtException` (`false`), `exitOnUnhandledRejection` (`false`), `exitTimeoutMs` (`5000`). Note that installing these handlers replaces Electron's "A JavaScript error occurred in the main process" dialog; set `exitOnUncaughtException: true` if you prefer to quit after reporting.

The client returned by `init()` (also available through `getClient()`):

```ts
bugsplat.setAppKey(key); bugsplat.setUser(user); bugsplat.setEmail(email);
bugsplat.setDescription(text); bugsplat.setNotes(text);
bugsplat.setAttribute(key, value); bugsplat.setAttributes({ ... }); bugsplat.removeAttribute(key);
bugsplat.getIdentity();                       // current snapshot
await bugsplat.post(error, options);          // never rejects; resolves { error, response, original }
await bugsplat.postFeedback(title, options);  // user feedback
bugsplat.addBreadcrumb(message, options);     // see Breadcrumbs
bugsplat.pauseReplay();                // stop recording (replay only)
bugsplat.resumeReplay();               // record again, starting with a full snapshot
bugsplat.crash();                             // process.crash(), for testing
```

The renderer client (`init()` / `getClient()` from `@bugsplat/electron/renderer`) has the same setters, `post()` and `postFeedback()`, plus `mode` (`'bridge'`, `'ipc'` or `'http'`), `getIdentity()`, `addBreadcrumb()`, `pauseReplay()` and `resumeReplay()`.

## How it works

| Failure                                                                                                | Captured by                                                                | Arrives at BugSplat as                                             |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Native crash (main, renderer, GPU, utility, `.node` addon)                                             | Electron `crashReporter` (Crashpad)                                        | Minidump with native call stacks and your crash keys as attributes |
| JS error in main                                                                                       | `process.on('uncaughtException' / 'unhandledRejection')`                   | JavaScript report with the JS call stack                           |
| JS error in a renderer                                                                                 | `window` `error` / `unhandledrejection` → preload bridge → IPC → main      | JavaScript report with the renderer call stack, URL and title      |
| Renderer hang (UI served from a custom protocol)                                                       | `webContents` `unresponsive` + `WebFrameMain.collectJavaScriptCallStack()` | `RendererUnresponsive` report grouped by the hung JS frame         |
| Renderer out of memory                                                                                 | Electron ≥ 42.10.1 writes `electron.v8-oom.*` crash keys                   | Minidump with `electron.v8-oom.stack`, heap statistics, location   |
| Renderer/child process gone without a minidump (`abnormal-exit`, `launch-failed`, `integrity-failure`) | `app` `render-process-gone` / `child-process-gone`                         | `RenderProcessGone` / `ChildProcessGone` report grouped by reason  |
| Main-process hang, experimental and opt-in (sync fs or `execSync`, heavy JavaScript in main)           | Watchdog worker thread + `inspector` `Debugger.pause` on main              | `MainProcessUnresponsive` report grouped by main's stuck JS frame  |
| Error in a preload script                                                                              | `webContents` `preload-error`                                              | JavaScript report                                                  |

**Error chains.** A JavaScript error with a `cause` (posted with `post()` or captured in main or a renderer) is sent as a chain: each linked error appears in the BugSplat callstack as a `Caused by:` row with its own stack.

> [!IMPORTANT]
> **With breadcrumbs or replay on, a main-process native crash is reported at the next launch, not when it happens.** Breadcrumbs are on by default. Electron's `crashReporter` can't attach files to a minidump, so the SDK uploads minidumps itself, with the breadcrumbs and the recording, instead of Crashpad. If the app is never opened again, that crash is never reported. Renderer, GPU and utility process crashes are still sent right away. To have Crashpad upload every native crash right away, without breadcrumbs or the recording, set `breadcrumbs: false` and leave replay off. See [Native crashes](#native-crashes-with-replay).

**About mixed-mode stacks.** A native crash report contains native frames from the minidump; JavaScript frames come from the OOM and hang mechanisms above or from JavaScript reports. Electron does not provide a single interleaved native+JavaScript stack, so a crash inside a native addon shows the native stack only. If you need the JS side of a native crash, add context with `setAttribute()` before calling into native code.

### Renderer hangs

When a window stops responding, the SDK asks Electron for the JavaScript stack of the hung page and sends it as a `RendererUnresponsive` report, grouped by the function that hung. A hang report is sent only with that stack: without one it can't be grouped or acted on.

Chromium gives the stack only for pages served with the `Document-Policy: include-js-call-stacks-in-crash-reports` response header. **Serve your UI from a custom protocol** such as `app://` and add the header with `withJsCallStackPolicy()`:

```ts
import { app, net, protocol } from 'electron';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withJsCallStackPolicy } from '@bugsplat/electron';

// Before the app is ready.
protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

app.whenReady().then(() => {
    const root = path.join(__dirname, 'renderer');
    protocol.handle('app', async (request) => {
        const file = path.resolve(root, `.${decodeURIComponent(new URL(request.url).pathname)}`);
        const relative = path.relative(root, file);
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
            return new Response('Forbidden', { status: 403 });
        }
        const response = await net.fetch(pathToFileURL(file).toString());
        return new Response(response.body, {
            status: response.status,
            headers: withJsCallStackPolicy({
                'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
            }),
        });
    });
    // ...then load the UI with win.loadURL('app://bundle/index.html') instead of loadFile().
});
```

Electron's [security checklist](https://www.electronjs.org/docs/latest/tutorial/security#18-avoid-usage-of-the-file-protocol-and-prefer-usage-of-custom-protocols) recommends a custom protocol over `file://` anyway. If you move an existing app from `loadFile()` to `app://`, the page's origin changes, so data saved in `localStorage` or IndexedDB under `file://` isn't visible to the new origin until you migrate it.

Hangs of pages loaded with `loadFile()` (`file://` pages can't send headers) or from a server that doesn't send the header aren't reported; the SDK logs a warning the first time. For a page loaded from your own server, send the header there.

### Renderer hangs outside JavaScript

A renderer can hang while no JavaScript is running, for example in a blocking native call or a deadlock. Electron then can't collect a JavaScript stack, so no hang report is sent. Set `experimentalNativeRendererHangs: true` to capture a native stack instead: the SDK ends the renderer with `webContents.forcefullyCrashRenderer()`.

- On macOS and Windows, Electron first has Crashpad write a minidump of the hung renderer. Its main thread shows where the renderer is stuck. On macOS, Crashpad uploads that minidump the next time the app starts.
- On Linux, Electron makes the renderer crash on its IO thread instead, so the minidump's crashing thread is the IO thread and the hung main thread appears beside it.
- Mac App Store builds can't write the minidump, so the SDK leaves the renderer running there.

The page goes away, as with Chromium's "Exit page" button, which is why this is experimental and off by default. The SDK ends a renderer only when collecting its JavaScript stack timed out. When the stack can't be collected for another reason (for example, the page lacks the `Document-Policy` header, as every `loadFile()` page does), the hang may be in JavaScript, so the renderer is left running.

`crashed` and `oom` renderer exits already produce a minidump, so they don't create a second JavaScript report by default; `processGone: { renderer: 'all' }` changes that. `killed`, `memory-eviction` and `clean-exit` are never reported unless listed explicitly.

### Main-process hangs (experimental)

`experimentalMainProcessHangs: true` turns on experimental reports of main-process hangs. The option is off by default and has no other settings.

**Main-process hangs.** When the main process blocks, every window freezes and main can't report its own hang. A watchdog on a Node worker thread pings main. When main hasn't answered for 5 seconds, the watchdog pauses it with the inspector (`connectToMainThread()` and `Debugger.pause`), reads its JavaScript stack and resumes it. The result is a `MainProcessUnresponsive` report (`bugsplat.origin: main.unresponsive`) whose stack is main's stack. There is at most one report per stall and one per minute.

- **Main stuck in JavaScript** (a long loop, heavy computation): the stack shows the running function.
- **Main stuck in a native call** (`execSync`, sync `fs` on a slow disk, a `.node` addon): the stack is read when the call returns (`bugsplat.stackStatus: collected-on-resume`). For an addon, the top frame can be the next function your code calls. A native call that never returns is not reported.
- **Who posts the report:** if main recovers within a second, main posts it like any other report. Otherwise, with `beforePost` or a `transport` other than `'node'`, the watchdog writes it to `<userData>/bugsplat/pending-main-hang.json`. Main posts that file through `beforePost` and the transport when it runs again, or at the next `init()` if the app was killed. The file keeps the database, application name, version and identity of the run that hung, and the report is posted under those, even if the app was updated or now uses another database. Without either, the watchdog posts the report itself, without `additionalFilePaths`. `bugsplat.postedFrom` records which path was used.
- **Sync dialogs aren't hangs:** `dialog.showMessageBoxSync()`, `showOpenDialogSync()`, `showSaveDialogSync()` and `showErrorBox()` block main until the user answers. `init()` replaces these four methods on Electron's `dialog` with wrappers that tell the watchdog. Call `init()` before any code copies a reference to them (for example `const { showMessageBoxSync } = dialog`). A copy taken earlier bypasses the wrapper. Context menus (`Menu.popup()`) don't block main on macOS.
- **No reports while debugging:** while the inspector listens (`--inspect`), a paused debugger would look like a hang.
- **No reports across system sleep, or after `will-quit`.**

The watchdog's code ships inside the main bundle, so it works from `app.asar` and in bundled apps. Electron's `nodeCliInspect` fuse doesn't disable it. Until main stalls, it costs one idle worker thread (about 11 MB).

## Replay

`replay: true` records the focused window's DOM with [rrweb](https://github.com/rrweb-io/rrweb) and attaches the last 15 to 30 seconds to the crash, error and hang reports the SDK sends. Nothing is uploaded unless a report is sent, and feedback reports never carry the recording. Replay is off by default.

> [!IMPORTANT]
> **With replay on, a main-process native crash is reported at the next launch, not when it happens**, as it is with breadcrumbs (on by default). See [Native crashes](#native-crashes-with-replay).

```ts
init({
    database: process.env.BUGSPLAT_DATABASE!,
    replay: { blockSelector: '.payment-form', maskTextClass: 'private' },
});
```

| Option                              | Default | Description                                                                                       |
| ----------------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| `checkoutEveryMs`                   | `15000` | How often a new segment starts with a full snapshot. Two segments are kept.                       |
| `maxSegmentBytes`                   | 5 MB    | Size cap per segment. Past it, events are dropped until the next segment and a warning is logged. |
| `maskAllInputs`                     | `true`  | Replace the value of every input with `*`; radio buttons and checkboxes are blocked.              |
| `maskTextSelector`, `maskTextClass` |         | Replace the text inside matching elements with `*`.                                               |
| `blockSelector`, `blockClass`       |         | Record matching elements as empty boxes of the same size.                                         |
| `recordCanvas`                      | `false` | Record `<canvas>` content as images sampled twice a second. Otherwise canvases replay blank.      |
| `inlineImages`                      | `true`  | Embed same-origin images in each full snapshot so they show in the player.                        |
| `collectFonts`                      | `true`  | Record fonts loaded with the `FontFace` API.                                                      |

**What you add.** Nothing, when the SDK registers its preloads (the default). `init()` registers a second preload, `dist/replay.js`, only when `replay` is on; it works with `contextIsolation` and `sandbox`, and needs no Content Security Policy change. If you bundle the preload yourself (`preload: { register: false }`), also `import '@bugsplat/electron/replay'` from your preload.

**Pausing.** Call `pauseReplay()` on screens that show account, chat or payment details, from the main process or from the renderer client, and `resumeReplay()` when they close. Nothing is recorded while paused. Resuming starts a new segment with a full snapshot.

**How it works.** rrweb runs in the preload of the focused window (or the first window to load) and sends its events to the main process every 250 ms. The main process appends them to `bugsplat-replay-0.rrweb.ndjson` and `bugsplat-replay-1.rrweb.ndjson` in `<userData>/bugsplat/runs/<run id>/replay`, one event per line, so the recording survives a renderer crash. Every `checkoutEveryMs`, rrweb takes a full snapshot and the older file is restarted with it. `bugsplat-replay.json` lists the files oldest first, with the rrweb version and window size. When another window gets focus, recording moves to it and starts a new segment, so one file never mixes windows. `beforePost` receives the files as attachments and can remove them.

**Which reports carry it.**

- JavaScript errors in main and renderers, `post()` calls, renderer hangs, main-process hangs and process-gone reports, on every platform.
- A main-process hang posted at the next launch carries the recording of the run that hung, found by that run's id.
- Native crashes (minidumps) of the main, renderer, GPU and utility processes, as described below.

<a id="native-crashes-with-replay"></a>**Native crashes.** Electron's `crashReporter` can't attach files to a minidump, so with replay or breadcrumbs on, the SDK sends minidumps itself. It starts `crashReporter` with `uploadToServer: false` and a crash dump folder of its own (`bugsplat-replay` inside `app.getPath('crashDumps')`), and posts each minidump with the recording and breadcrumbs to the same URL and with the same fields Crashpad would have used.

- A renderer, GPU or utility process crash is sent as soon as its minidump is written, with the recording as it is then. The process-gone report sent for that crash, if you turned one on, carries no recording, so it isn't sent twice.
- A main-process crash is sent at the next launch, a few seconds after the app is ready, with the crashed run's recording and breadcrumbs. **If the app is never opened again, the crash is never reported.** To have Crashpad upload main-process crashes right away, set `breadcrumbs: false` and leave replay off.
- Each minidump names the run that wrote it in the `bugsplat.run` crash key, and is sent with that run's recording and breadcrumbs. With several instances running, an instance never sends another's recording or breadcrumbs with its dumps, and leaves the minidumps of an instance that is still running to that instance. A minidump that names no run (written before this version) is sent without them.
- Each minidump is sent once. Failed uploads are retried twice in the same run (after 2 and 10 seconds), then at up to 5 launches. At most 5 minidumps from earlier runs are sent per launch, newest first, and minidumps older than 7 days are not sent.
- `beforePost` doesn't see native crashes, as with Crashpad's own upload. `native.uploadToServer: false` still means nothing is uploaded.

<a id="several-instances"></a>**Several instances.** Copies of the app running at the same time with the same userData folder are supported; you don't need `app.requestSingleInstanceLock()`. Each run writes to its own directory, `<userData>/bugsplat/runs/<run id>`, and holds a lock on a file in it while it runs (an exclusively opened file on Windows and macOS; the process id and start time on Linux). A run that quits removes its directory. One that crashed or was killed keeps it for the reports it left; at each launch the SDK removes the directories of runs that are over, beyond the newest 5 and any last written more than 7 days ago. It never touches the directory of a run that is still going.

**What looks different in the replay.** The player loads nothing from the network or from your app, so images and styles show only if the recording contains them. Stylesheets and same-origin images (including `file://` and custom protocols such as `app://`) are embedded at every full snapshot; images embedded this way add their size to each segment (about 700 KB per segment for 1 MB of PNGs in our measurements, well under the 5 MB cap). The rest differs:

- Cross-origin images, video, iframes from other origins and anything referenced by CSS `url()` or `@import` (background images, web fonts declared with `@font-face`) don't load. Text uses fallback fonts.
- `<canvas>` and WebGL content is blank unless `recordCanvas` is on.
- Input values are `*` (`maskAllInputs`), and masked or blocked elements appear as configured.
- Nothing is recorded while paused, and the replay jumps to the snapshot taken on resume.

**Limits.** rrweb runs in the preload's isolated world. It sees the DOM, mutations, scrolling, mouse and input events, but not CSS rules a page adds with `CSSStyleSheet.insertRule()` after a segment's full snapshot (those appear at the next snapshot), nor fonts a page script loads with `FontFace`. `<webview>` guests and pages that fail `trustSender` are never recorded.

## Breadcrumbs

Breadcrumbs are short notes about what happened before a report: a window opening, a request failing, a step your app marks. The SDK keeps the last 128 breadcrumbs and, separately, the last 256 console warnings and errors, so log lines never push breadcrumbs out. Every crash, error, hang and feedback report the SDK sends carries them as `bugsplat-breadcrumbs.ndjson`. They are on by default and work with or without replay. When both are on, breadcrumbs and recording share one clock, so they line up in time.

Leave your own from the main process, before or after `init()`, or from a renderer:

```ts
import { addBreadcrumb } from '@bugsplat/electron';

addBreadcrumb('Opened settings', { category: 'ui', data: { tab: 'privacy' } });
```

```ts
import { addBreadcrumb } from '@bugsplat/electron/renderer';

addBreadcrumb('Checkout started', { level: 'info', data: { items: 3 } });
```

`level` is `debug`, `info` (the default), `warning`, `error` or `fatal`. `data` holds strings, numbers and booleans. An entry's category, message and data together are kept under 512 bytes: a longer message is cut and its data dropped. An entry that repeats the one before it is counted rather than added again. Renderer breadcrumbs travel through the SDK preload, from pages that pass `trustSender`; without the preload they are ignored.

The SDK also adds these, each with its own switch under `automatic`:

| Switch       | Category     | What                                                                                 |
| ------------ | ------------ | ------------------------------------------------------------------------------------ |
| `navigation` | `navigation` | Pages that fail to load.                                                             |
| `window`     | `window`     | Windows created, closed, focused, blurred, full screen, unresponsive and responsive. |
| `process`    | `process`    | Renderer and child processes that go away.                                           |
| `lifecycle`  | `lifecycle`  | Suspend, resume, screen lock and unlock, and quit.                                   |
| `network`    | `network`    | Failed requests; see [Network breadcrumbs](#network-breadcrumbs).                    |
| `update`     | `update`     | Events from Electron's `autoUpdater`.                                                |
| `error`      | `error`      | Each error report the SDK sends.                                                     |
| `console`    | log lines    | Console messages from renderers (`console`) and from the main process (`main`).      |

Clicks, typing and page changes are not added as breadcrumbs: with replay on, the recording already shows them.

<a id="network-breadcrumbs"></a>**Network breadcrumbs.** The SDK adds a breadcrumb for each request that fails: a response with status 400 or above, or a request that never gets a response. Aborted requests and successful ones are not recorded. Each breadcrumb keeps the method, the URL without credentials, query string or fragment, the status or the error message, and the API that made the request. Headers and bodies are never read.

We cover these requests:

- In the main process, `net.fetch()` and `net.request()`. The SDK wraps both when `init()` runs, and your code gets back exactly what Electron returns. The SDK's own report uploads are not recorded.
- In a renderer, `fetch()` and `XMLHttpRequest` from pages that call `init()` from `@bugsplat/electron/renderer`. The wrappers are installed by that `init()`, so requests made before it are not recorded.

Requests from pages that don't load the renderer entry are not covered, nor are resource loads (images, scripts, stylesheets), Node's `http`, `https` and global `fetch` in the main process, or `session.fetch()`. A page that fails to load still shows up under `navigation`.

```ts
init({
    database: process.env.BUGSPLAT_DATABASE!,
    breadcrumbs: {
        logLevel: 'error',
        automatic: { network: false },
        beforeAdd: (breadcrumb) => (breadcrumb.message.includes('token') ? null : breadcrumb),
    },
});
```

| Option      | Default   | Description                                                                                                                                                     |
| ----------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`   | `true`    | `false` (or `breadcrumbs: false`) keeps nothing.                                                                                                                |
| `automatic` | all on    | One switch per source above.                                                                                                                                    |
| `logLevel`  | `warning` | Lowest console level kept as a log line.                                                                                                                        |
| `beforeAdd` |           | Receives each breadcrumb and log line (`kind` tells them apart) and returns it, changed or not, or `null` to drop it. An entry is dropped if the filter throws. |

**Native crashes.** Native crash reports carry breadcrumbs too. Electron's `crashReporter` can't attach files to a minidump, so with breadcrumbs on the SDK sends minidumps itself, as described in [Native crashes](#native-crashes-with-replay): **a main-process crash is sent at the next launch, not when it happens.** `breadcrumbs: false` turns breadcrumbs off everywhere and, with replay off too, leaves native uploads to Crashpad.

**On disk.** The main process keeps breadcrumbs in memory and appends them to `breadcrumbs` in the run's directory, `<userData>/bugsplat/runs/<run id>` (see [Several instances](#several-instances)), so a main-process crash doesn't lose them. A report that run left is sent at a later launch with them; a main-process crash takes all of them, and a renderer, GPU or utility crash those up to it.

**Removing breadcrumbs.** Use `beforeAdd` to change or drop entries: it applies to every kind of report. `beforePost` receives the file as an attachment and can remove it from JavaScript error, feedback, hang and process-gone reports, but native crash reports don't go through `beforePost`.

## Identity and attributes

`setUser`, `setEmail`, `setAppKey`, `setDescription`, `setNotes` and `setAttribute` can be called from the main process or from any renderer. Every change is applied to:

1. the main-process JavaScript client,
2. `crashReporter.addExtraParameter()` in the main process **and in every trusted renderer** (Crashpad crash keys are per process), and
3. every trusted renderer's JavaScript client.

A renderer is trusted when its top-level frame passes `trustSender`. By default that is every top-level frame except `<webview>` guests, which usually show third-party content. A page that isn't trusted can't read the identity, change it or post reports. If your app opens third-party pages in its own windows (a sign-in provider in a `BrowserWindow`, say), set `trustSender` so only your pages are trusted:

```ts
init({
    database,
    trustSender: (event) => event.senderFrame?.url.startsWith('app://') ?? false,
});
```

The identity holds at most 256 attributes, and renderers can change it up to 20 times in a burst, then 5 times a second.

Crashpad limits crash key names to 39 bytes and values to 20,320 bytes; longer names are kept for JavaScript reports only and longer values are truncated. Values above ~4 KB may be uploaded in chunks (`key__1`, `key__2`, …). The names `product`, `version`, `key`, `email`, `comments`, `notes`, `user`, `ipAddress` and anything starting with `electron.` or `bugsplat.` are reserved — use the dedicated setters.

Known limitation: Electron 35 on Linux was observed to omit identity crash keys set from the main process at startup from its native reports (keys added later, e.g. from a renderer, do arrive). Electron 42 and later is verified on all platforms.

Known limitation: native crashes in processes started with `utilityProcess.fork()` carry no app key, user, email, description or attributes. Electron gives utility processes no API for crash keys, so their minidumps carry only the values passed to `crashReporter.start()` as `native.globalExtra`. The SDK doesn't put identity in `globalExtra`: Electron fixes those values when the crash reporter starts, and they override the identity the SDK sets later in the main and renderer processes. Reports from utility processes still arrive with the application and version.

## Renderer setup

- **Sandbox and context isolation** (Electron's defaults) are fully supported. `init()` registers the SDK preload into `session.defaultSession` and every session created later with `session.registerPreloadScript()`, so you don't have to touch your own preload. The preload exposes `window.__bugsplat`, which the renderer SDK uses to talk to the main process.
- **Bundling the preload yourself**: if your packager inlines `@bugsplat/electron` into your main bundle, the SDK can't find `dist/preload.js`. Either set `preload: { path }` to its location, or `import '@bugsplat/electron/preload'` from your own preload (sandboxed preloads must be bundled by webpack/Vite; add the package to `noExternal`) and pass `preload: { register: false }`.
- **Custom sessions and partitions** are covered automatically; `preload: { sessions: [...] }` restricts registration.
- **Content Security Policy**: no `connect-src` is needed. Renderer reports are posted by the main process. Only when no preload bridge exists and you pass `database`/`application`/`version` to the renderer `init()` does it post directly to `https://<database>.bugsplat.com`, which then needs `connect-src`.
- **`nodeIntegration: true` without a preload** also works: the renderer SDK uses `ipcRenderer` directly.
- **Hang reports** need your UI served from a custom protocol with `withJsCallStackPolicy()`; see [Renderer hangs](#renderer-hangs).

    For pages you load over HTTP(S) from your own server, add the header there.

- **React / Angular**: keep using [`@bugsplat/react`](https://github.com/BugSplat-Git/bugsplat-react) or [`bugsplat-ng`](https://github.com/BugSplat-Git/bugsplat-ng) for component-tree errors. The renderer client is a `BugSplat` instance, so `<ErrorBoundary scope={{ getClient }}>` with `getClient` from `@bugsplat/electron/renderer` reuses the shared identity.

## Symbols and source maps

BugSplat resolves Electron's own symbols automatically. Upload symbols for anything you build yourself with [`@bugsplat/symbol-upload`](https://github.com/BugSplat-Git/symbol-upload) for every released version:

```sh
# JavaScript source maps (main and renderer bundles)
npx @bugsplat/symbol-upload -i $SYMBOL_UPLOAD_CLIENT_ID -s $SYMBOL_UPLOAD_CLIENT_SECRET -d ./dist -f "**/*.js.map"

# Native addons: generate and upload Breakpad symbols from the binaries
npx @bugsplat/symbol-upload -i $SYMBOL_UPLOAD_CLIENT_ID -s $SYMBOL_UPLOAD_CLIENT_SECRET -d ./dist -f "**/*.node" -m
```

`symbol-upload` reads the database from `BUGSPLAT_DATABASE` and `name` and `version` from `package.json` (add `-a` if your `package.json` has a `productName`, see [Quick start](#quick-start)); create client credentials on BugSplat's [Integrations](https://app.bugsplat.com/v2/settings/database/integrations) page.

## Testing your integration

Run the example app against your own database:

```sh
git clone https://github.com/BugSplat-Git/bugsplat-electron.git
cd bugsplat-electron && npm ci && npm run build
BUGSPLAT_DATABASE=your-database npm start
```

Each button triggers one scenario: JS errors in main and renderer, manual posts and feedback, native crashes in main, renderer, utility process and native addon, a renderer hang, a renderer OOM, and identity changes from the page. The same scenarios drive the end-to-end suite (`npm run e2e`), which launches the app against local fake BugSplat endpoints and asserts what each one receives.

## Troubleshooting

- **No native report**: `init()` must run before `app.whenReady()`; check `getClient().nativeStarted` and `crashReporter.getLastCrashReport()`. On Linux, Electron's `chrome-sandbox` must be setuid root when the user namespace sandbox is unavailable.
- **No renderer reports / `window.__bugsplat` is undefined**: the preload wasn't injected. See [Renderer setup](#renderer-setup) (bundled package, custom `preload.path`) and make sure `init()` ran before the window was created.
- **No hang report for a hidden window**: Chromium only runs its hung-renderer monitor for visible widgets, so a renderer that hangs while its window is hidden, minimized or fully occluded is not reported until it becomes visible again.
- **No hang reports**: the page wasn't served with the `Document-Policy` header, as with every `loadFile()` page; see [Renderer hangs](#renderer-hangs). A renderer hung outside JavaScript has no JavaScript stack either; see [Renderer hangs outside JavaScript](#renderer-hangs-outside-javascript). Electron 33.2 and earlier can't collect hang stacks.
- **OOM reports without a stack or reading `(stack pending)`**: upgrade to Electron 42.10.1 or later.
- **TypeScript can't find `@bugsplat/electron/renderer`**: the package ships `typesVersions` for `moduleResolution: node`; make sure you are on TypeScript 4.7+ or use `moduleResolution: bundler`/`node16`.
- **Two reports for one renderer crash**: you enabled `processGone: { renderer: 'all' }`; the default reports only exits without a minidump.

## Contributing

Issues and pull requests are welcome at [BugSplat-Git/bugsplat-electron](https://github.com/BugSplat-Git/bugsplat-electron). See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow (conventional commits, `npm test`, `npm run e2e`).

## License

MIT © BugSplat
