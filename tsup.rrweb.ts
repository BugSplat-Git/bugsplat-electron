import { readFileSync } from 'node:fs';
import type { Options } from 'tsup';

type Plugin = NonNullable<Options['esbuildPlugins']>[number];

const RESET =
    /(this\.resetObservers = \(\) => \{\s*canvasContextReset\(\);\s*cancelAnimationFrame\(rafId\);)/g;

/**
 * rrweb starts a worker for sampled canvases each time it starts recording and never ends it, so
 * every pause and window switch would leave one behind, with the images it keeps. This ends it
 * when recording stops. Throws when rrweb's code no longer matches, to be looked at on upgrade.
 */
export function endCanvasWorkers(source: string): string {
    if (source.match(RESET)?.length !== 1) {
        throw new Error('rrweb changed: check whether it ends its canvas worker in reset()');
    }
    return source.replace(RESET, '$1 worker.terminate();');
}

export const rrwebCanvasWorkers: Plugin = {
    name: 'rrweb-canvas-workers',
    setup(build) {
        build.onLoad({ filter: /[\\/]rrweb[\\/]dist[\\/]rrweb\.js$/ }, ({ path }) => ({
            contents: endCanvasWorkers(readFileSync(path, 'utf8')),
            loader: 'js',
        }));
    },
};
