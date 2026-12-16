import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
    RUN_LIMITS,
    RUN_LOCK_FILE,
    RunRegistry,
    currentRunId,
    isRunId,
    osRunLiveness,
    type RunLiveness,
} from '../../src/main/runs';

const logger = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** Locks held by fake processes: a directory is live while its lock is held. */
function fakeLocks() {
    const held = new Set<string>();
    const liveness: RunLiveness = {
        acquire: (directory) => {
            writeFileSync(join(directory, 'run.lock'), '');
            held.add(directory);
            return () => held.delete(directory);
        },
        isLive: (directory) =>
            existsSync(join(directory, 'run.lock')) ? held.has(directory) : null,
    };
    /** As if the process that holds `directory`'s lock crashed. */
    const crash = (directory: string) => held.delete(directory);
    return { liveness, crash };
}

function setAge(directory: string, ageMs: number) {
    const at = (Date.now() - ageMs) / 1000;
    for (const path of [join(directory, 'run.lock'), directory]) {
        if (existsSync(path)) {
            utimesSync(path, at, at);
        }
    }
}

describe('currentRunId', () => {
    it('is one id per process', () => {
        expect(currentRunId()).toBe(currentRunId());
        expect(isRunId(currentRunId())).toBe(true);
        expect(isRunId('../escape')).toBe(false);
    });
});

describe('RunRegistry', () => {
    it('gives two concurrent instances their own directories and sees both as live', () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-runs-'));
        const { liveness } = fakeLocks();
        const a = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        const b = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        expect(a.claim()).toBe(true);
        expect(b.claim()).toBe(true);
        expect(a.directory).not.toBe(b.directory);
        writeFileSync(join(a.directory, 'data'), 'a');
        // Each launch sweeps; neither touches the other's live run.
        b.sweep(0);
        a.sweep(0);
        expect(existsSync(join(a.directory, 'data'))).toBe(true);
        expect(existsSync(b.directory)).toBe(true);
        expect(b.isLive(a.runId)).toBe(true);
        expect(a.isLive(b.runId)).toBe(true);
    });

    it('keeps the directory of a run that crashed, and removes one that quit', () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-runs-'));
        const { liveness, crash } = fakeLocks();
        const crashed = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        const quit = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        crashed.claim();
        quit.claim();
        crash(crashed.directory);
        quit.end();
        expect(existsSync(quit.directory)).toBe(false);
        const next = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        next.claim();
        next.sweep();
        expect(next.isLive(crashed.runId)).toBe(false);
        expect(existsSync(crashed.directory)).toBe(true);
    });

    it('can leave its directory at quit for a crash still being handled', () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-runs-'));
        const { liveness } = fakeLocks();
        const run = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        run.claim();
        run.end(true);
        expect(existsSync(run.directory)).toBe(true);
        const next = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        expect(next.isLive(run.runId)).toBe(false);
    });

    it('keeps only the newest dead runs within the age limit', () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-runs-'));
        const { liveness, crash } = fakeLocks();
        const dead = Array.from({ length: RUN_LIMITS.maxDeadRuns + 2 }, (_, index) => {
            const run = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
            run.claim();
            crash(run.directory);
            setAge(run.directory, (index + 1) * 60_000);
            return run;
        });
        const old = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        old.claim();
        crash(old.directory);
        setAge(old.directory, RUN_LIMITS.maxAgeMs + 60_000);
        const live = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        live.claim();
        setAge(live.directory, RUN_LIMITS.maxAgeMs + 60_000);

        const next = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        next.claim();
        next.sweep();
        const kept = dead.map((run) => existsSync(run.directory));
        expect(kept).toEqual(dead.map((_, index) => index < RUN_LIMITS.maxDeadRuns));
        expect(existsSync(old.directory)).toBe(false);
        expect(existsSync(live.directory)).toBe(true);
        expect(existsSync(next.directory)).toBe(true);
    });

    it('treats a directory without a lock as starting for a while, then as over', () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-runs-'));
        const { liveness } = fakeLocks();
        const runs = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        const starting = randomUUID();
        mkdirSync(runs.directoryOf(starting), { recursive: true });
        expect(runs.isLive(starting)).toBe(true);
        setAge(runs.directoryOf(starting), RUN_LIMITS.startGraceMs + 1000);
        expect(runs.isLive(starting)).toBe(false);
        expect(runs.isLive(randomUUID())).toBe(false);
        expect(runs.isLive('../../etc')).toBe(false);
    });

    it('removes every dead run when asked to keep none', () => {
        const root = mkdtempSync(join(tmpdir(), 'bugsplat-runs-'));
        const { liveness, crash } = fakeLocks();
        const crashed = new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness });
        crashed.claim();
        crash(crashed.directory);
        new RunRegistry({ root, logger: logger(), runId: randomUUID(), liveness }).sweep(0);
        expect(existsSync(crashed.directory)).toBe(false);
    });
});

describe('osRunLiveness', () => {
    it('sees the lock of another process until that process is killed', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'bugsplat-run-'));
        const liveness = osRunLiveness();
        expect(liveness.isLive(directory)).toBeNull();
        // The module as the SDK ships it (CommonJS), loaded by a separate Node process.
        const bundle = join(directory, 'runs.cjs');
        buildSync({
            entryPoints: [join(__dirname, '../../src/main/runs.ts')],
            bundle: true,
            platform: 'node',
            format: 'cjs',
            outfile: bundle,
            logLevel: 'silent',
        });
        const source = `
            require(${JSON.stringify(bundle)}).osRunLiveness().acquire(${JSON.stringify(directory)});
            console.log('locked');
            setInterval(() => undefined, 1000);
        `;
        const child = spawn(process.execPath, ['-e', source], {
            stdio: ['ignore', 'pipe', 'inherit'],
        });
        await new Promise<void>((resolve, reject) => {
            child.stdout.once('data', () => resolve());
            child.once('exit', (code) => reject(new Error(`exited with ${code}`)));
        });
        expect(liveness.isLive(directory)).toBe(true);
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGKILL');
        await exited;
        expect(liveness.isLive(directory)).toBe(false);
    });

    it('treats a Linux lock that was cut short as no lock', () => {
        const directory = mkdtempSync(join(tmpdir(), 'bugsplat-run-'));
        const liveness = osRunLiveness('linux');
        for (const text of ['', '{"pid":12']) {
            writeFileSync(join(directory, RUN_LOCK_FILE), text);
            expect(liveness.isLive(directory)).toBeNull();
        }
    });

    it.runIf(process.platform !== 'linux')('releases its own lock', () => {
        const directory = mkdtempSync(join(tmpdir(), 'bugsplat-run-'));
        const liveness = osRunLiveness();
        const release = liveness.acquire(directory);
        release();
        expect(liveness.isLive(directory)).toBe(false);
    });
});
