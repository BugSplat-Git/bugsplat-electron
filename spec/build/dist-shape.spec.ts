import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dist = join(__dirname, '..', '..', 'dist');
const read = (name: string) => readFileSync(join(dist, name), 'utf8');

describe.skipIf(!existsSync(dist))('dist shape', () => {
    it('ships a self-contained preload that only requires electron', () => {
        const preload = read('preload.js');
        const requires = [...preload.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((m) => m[2]);
        expect(new Set(requires)).toEqual(new Set(['electron']));
        expect(preload).not.toMatch(/\bimport\s*\(/);
        expect(preload).toContain('bugsplat:hello');
    });

    it('ships a session replay preload with rrweb inlined that only requires electron', () => {
        const replay = read('replay.js');
        const requires = [...replay.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((m) => m[2]);
        expect(new Set(requires)).toEqual(new Set(['electron']));
        expect(replay).toContain('bugsplat:replay-events');
        expect(replay).toMatch(/Includes rrweb \d+\.\d+\.\d+/);
    });

    it('ships an IIFE renderer bundle exposing BugSplatElectron', () => {
        const iife = read('renderer.global.js');
        expect(iife).toMatch(/var BugSplatElectron\s*=/);
        expect(iife).toContain('post/js/');
    });

    it('embeds a self-contained main-process watchdog worker in both main builds', () => {
        for (const name of ['main.js', 'main.mjs']) {
            const line = read(name)
                .split('\n')
                .find((l) => l.startsWith('var virtual_main_watchdog_worker_default ='));
            expect(line, name).toBeDefined();
            // The value is a string literal emitted by esbuild; evaluate just that literal.
            const literal = line!.slice(line!.indexOf('=') + 1).trim();
            const source = new Function(`return ${literal}`)() as string;
            const requires = [...source.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((m) => m[2]);
            expect(new Set(requires)).toEqual(
                new Set(['node:fs', 'node:inspector', 'node:path', 'node:worker_threads']),
            );
            expect(source).toContain('connectToMainThread');
            expect(source).toContain('post/js/');
        }
    });

    it('keeps main free of DOM globals and exports init', () => {
        const main = read('main.js');
        expect(main).not.toMatch(/\bwindow\./);
        expect(main).toContain('init');
        expect(existsSync(join(dist, 'main.mjs'))).toBe(true);
        expect(existsSync(join(dist, 'renderer.mjs'))).toBe(true);
        expect(existsSync(join(dist, 'preload.d.ts'))).toBe(true);
    });
});
