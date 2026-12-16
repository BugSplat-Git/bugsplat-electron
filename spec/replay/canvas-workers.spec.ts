// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { record } from 'rrweb';
import { endCanvasWorkers } from '../../tsup.rrweb';

it('leaves no canvas worker behind when recording stops and starts again', () => {
    const started: Array<{ terminate: ReturnType<typeof vi.fn> }> = [];
    // rrweb adds forEach to it when it has none, and happy-dom leaves it undefined.
    vi.stubGlobal('DOMTokenList', class {});
    vi.stubGlobal(
        'Worker',
        class {
            terminate = vi.fn();
            addEventListener = vi.fn();
            postMessage = vi.fn();
            constructor() {
                started.push(this);
            }
        },
    );
    try {
        const source = readFileSync(
            join(__dirname, '../../node_modules/rrweb/dist/rrweb.js'),
            'utf8',
        );
        const script = endCanvasWorkers(source).replace(/^export \{[^}]*\};?/m, '');
        const rrwebRecord = new Function(`${script}\nreturn record;`)() as typeof record;
        for (let run = 1; run <= 3; run++) {
            const stop = rrwebRecord({
                emit: () => undefined,
                recordCanvas: true,
                sampling: { canvas: 2 },
            });
            expect(started).toHaveLength(run);
            expect(started[run - 1].terminate).not.toHaveBeenCalled();
            stop?.();
            expect(started[run - 1].terminate).toHaveBeenCalledOnce();
        }
    } finally {
        vi.unstubAllGlobals();
    }
});

it('fails the build when rrweb no longer has the code it changes', () => {
    expect(() => endCanvasWorkers('const other = 1;')).toThrow('rrweb changed');
});
