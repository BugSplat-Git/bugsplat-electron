import { defineConfig, type Options } from 'tsup';

type Plugin = NonNullable<Options['esbuildPlugins']>[number];
import { readFileSync } from 'node:fs';
import { rrwebCanvasWorkers } from './tsup.rrweb';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
    version: string;
};
const rrweb = JSON.parse(
    readFileSync(new URL('./node_modules/rrweb/package.json', import.meta.url), 'utf8'),
) as { version: string };

// Note: no per-config `clean` — the four configs build in parallel and a late clean could delete
// another config's output. `npm run build` removes dist/ once up front instead.
const define = {
    __SDK_VERSION__: JSON.stringify(pkg.version),
    __RRWEB_VERSION__: JSON.stringify(rrweb.version),
};

const WATCHDOG_MODULE = 'virtual:main-watchdog-worker';

/**
 * Bundle the main-process hang watchdog (worker thread, with `bugsplat` inlined) and import it
 * as a string. Main starts it with `new Worker(source, { eval: true })`, so it works from
 * app.asar and when an app bundles the SDK, with no separate file to locate at runtime.
 */
const watchdogWorker: Plugin = {
    name: 'main-watchdog-worker',
    setup(build) {
        build.onResolve({ filter: /^virtual:main-watchdog-worker$/ }, () => ({
            path: WATCHDOG_MODULE,
            namespace: 'main-watchdog-worker',
        }));
        build.onLoad({ filter: /.*/, namespace: 'main-watchdog-worker' }, async () => {
            const result = await build.esbuild.build({
                entryPoints: ['src/main/signals/main-watchdog-worker.ts'],
                bundle: true,
                write: false,
                format: 'cjs',
                platform: 'node',
                target: 'node22',
                tsconfig: 'tsconfig.json',
                define,
                legalComments: 'none',
                logLevel: 'silent',
            });
            return {
                contents: `export default ${JSON.stringify(result.outputFiles[0].text)};`,
                loader: 'js',
                watchFiles: ['src/main/signals/main-watchdog-worker.ts'],
            };
        });
    },
};

export default defineConfig([
    {
        entry: { main: 'src/main/index.ts' },
        format: ['cjs', 'esm'],
        platform: 'node',
        target: 'node22',
        tsconfig: 'tsconfig.json',
        dts: true,
        sourcemap: true,
        splitting: false,
        shims: true,
        external: ['electron', 'bugsplat'],
        esbuildPlugins: [watchdogWorker],
        define,
    },
    {
        entry: { renderer: 'src/renderer/index.ts' },
        format: ['cjs', 'esm'],
        platform: 'browser',
        target: 'es2022',
        tsconfig: 'tsconfig.renderer.json',
        dts: true,
        sourcemap: true,
        splitting: false,
        external: ['bugsplat'],
        define,
    },
    {
        entry: { renderer: 'src/renderer/index.ts' },
        format: ['iife'],
        globalName: 'BugSplatElectron',
        platform: 'browser',
        target: 'es2022',
        tsconfig: 'tsconfig.renderer.json',
        outExtension: () => ({ js: '.global.js' }),
        noExternal: ['bugsplat'],
        sourcemap: true,
        dts: false,
        define,
    },
    {
        entry: { preload: 'src/preload/index.ts' },
        format: ['cjs'],
        platform: 'node',
        target: 'node22',
        tsconfig: 'tsconfig.preload.json',
        dts: true,
        sourcemap: true,
        external: ['electron'],
        define,
    },
    {
        entry: { replay: 'src/replay/index.ts' },
        format: ['cjs'],
        platform: 'node',
        target: 'node22',
        tsconfig: 'tsconfig.preload.json',
        dts: true,
        sourcemap: true,
        minify: true,
        external: ['electron'],
        noExternal: ['rrweb'],
        esbuildPlugins: [rrwebCanvasWorkers],
        banner: {
            js: `/*! Includes rrweb ${rrweb.version} (https://github.com/rrweb-io/rrweb), MIT License, Copyright (c) 2018 Contributors (https://github.com/rrweb-io/rrweb/graphs/contributors) */`,
        },
        define,
    },
]);
