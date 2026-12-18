import { app, crashReporter } from 'electron';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClient, init, registerInitStep, resetForTests } from '../../src/main/init';
import { addBreadcrumb } from '../../src/main/breadcrumbs';
import { readBreadcrumbDirectory } from '../../src/main/breadcrumb-journal';
import { BREADCRUMBS_FILE } from '../../src/main/breadcrumb-ring';
import { readBsb } from '../helpers/bsb-read';
import type { Logger } from '../../src/shared/logger';

const quiet = { captureUncaughtExceptions: false, captureUnhandledRejections: false };
const logger = (): Logger => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('init', () => {
    beforeEach(() => resetForTests());
    afterEach(() => resetForTests());

    it('starts the crash reporter with the BugSplat endpoint and syncs identity to crash keys', () => {
        const client = init({
            database: 'fred',
            application: 'App',
            version: '3.0.0',
            email: 'fred@bugsplat.com',
            attributes: { plan: 'pro' },
            main: quiet,
            logger: null,
        });
        expect(client.nativeStarted).toBe(true);
        expect(crashReporter.start).toHaveBeenCalledTimes(1);
        const options = (crashReporter.start as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(options.submitURL).toBe('https://fred.bugsplat.com/post/electron/v2/crash.php');
        expect(options.globalExtra).toMatchObject({ product: 'App', version: '3.0.0' });
        expect(options.globalExtra.email).toBeUndefined();
        expect(crashReporter.addExtraParameter).toHaveBeenCalledWith('email', 'fred@bugsplat.com');
        expect(crashReporter.addExtraParameter).toHaveBeenCalledWith('plan', 'pro');

        client.setUser('Fred');
        expect(crashReporter.addExtraParameter).toHaveBeenCalledWith('user', 'Fred');
        client.removeAttribute('plan');
        expect(crashReporter.removeExtraParameter).toHaveBeenCalledWith('plan');
        expect(getClient()).toBe(client);
    });

    describe('native uploads with replay', () => {
        const startOptions = () =>
            (crashReporter.start as ReturnType<typeof vi.fn>).mock.calls[0][0];
        beforeEach(() => {
            const root = mkdtempSync(join(tmpdir(), 'bugsplat-init-'));
            vi.mocked(app.getPath).mockImplementation((name) => join(root, name));
            vi.mocked(app.setPath).mockClear();
        });
        afterEach(() => vi.mocked(app.getPath).mockImplementation(() => '/tmp/fake'));

        it('handles native crashes exactly as without replay and breadcrumbs by default', () => {
            const client = init({ database: 'fred', main: quiet, logger: null });
            // The options main's crashReporter.start() gets: Crashpad uploads every dump itself,
            // from its usual folder, at once, and no dump names a run.
            expect(startOptions()).toEqual({
                submitURL: 'https://fred.bugsplat.com/post/electron/v2/crash.php',
                productName: 'FakeApp',
                uploadToServer: true,
                ignoreSystemCrashHandler: true,
                rateLimit: false,
                compress: true,
                extra: {},
                globalExtra: {
                    product: 'FakeApp',
                    version: '1.2.3',
                    'bugsplat.sdk': expect.stringMatching(/^@bugsplat\/electron\//),
                },
            });
            expect(app.setPath).not.toHaveBeenCalled();
            expect(client.nativeUploader).toBeNull();
            expect(client.dumpsCarryBreadcrumbs).toBe(false);
            expect(client.dumpsCarryReplay).toBe(false);
            // No run directory either: nothing is kept on disk for a later launch.
            expect(client.runs).toBeNull();
            expect(client.breadcrumbs?.enabled).toBe(false);
        });

        it('leaves Crashpad uploading, and creates no uploader, with replay and breadcrumbs off', () => {
            const client = init({
                database: 'fred',
                breadcrumbs: false,
                main: quiet,
                logger: null,
            });
            expect(startOptions().uploadToServer).toBe(true);
            expect(app.setPath).not.toHaveBeenCalled();
            expect(client.nativeUploader).toBeNull();
        });

        it('uploads nothing when native.uploadToServer is false', () => {
            const client = init({
                database: 'fred',
                replay: true,
                native: { uploadToServer: false },
                main: quiet,
                logger: null,
            });
            expect(startOptions().uploadToServer).toBe(false);
            expect(client.nativeUploader).toBeNull();
        });

        it('keeps dumps in a database of its own and uploads them itself when replay is on', () => {
            const client = init({
                database: 'fred',
                replay: true,
                main: quiet,
                logger: null,
            });
            expect(startOptions().uploadToServer).toBe(false);
            expect(startOptions().submitURL).toBe(
                'https://fred.bugsplat.com/post/electron/v2/crash.php',
            );
            expect(app.setPath).toHaveBeenCalledWith(
                'crashDumps',
                expect.stringMatching(/crashDumps[\\/]bugsplat-replay$/),
            );
            expect(client.nativeUploader).not.toBeNull();
            // Every process's dumps name the run, so each is sent with its own run's recording.
            expect(startOptions().globalExtra?.['bugsplat.run']).toBe(client.runs?.runId);
            // And the main process, so a dump of it is known where Electron names no type.
            expect(startOptions().globalExtra?.['bugsplat.main']).toBe(String(process.pid));
        });

        it('names no run in the crash keys when Crashpad uploads', () => {
            init({ database: 'fred', breadcrumbs: false, main: quiet, logger: null });
            expect(startOptions().globalExtra).not.toHaveProperty('bugsplat.run');
            expect(startOptions().globalExtra).not.toHaveProperty('bugsplat.main');
        });

        it('uploads dumps itself with breadcrumbs alone', () => {
            const client = init({
                database: 'fred',
                breadcrumbs: true,
                main: quiet,
                logger: null,
            });
            expect(startOptions().uploadToServer).toBe(false);
            expect(client.nativeUploader).not.toBeNull();
            expect(client.dumpsCarryBreadcrumbs).toBe(true);
            expect(client.dumpsCarryReplay).toBe(false);
        });
    });

    describe('breadcrumbs', () => {
        beforeEach(() => {
            const root = mkdtempSync(join(tmpdir(), 'bugsplat-init-'));
            vi.mocked(app.getPath).mockImplementation((name) => join(root, name));
        });
        afterEach(() => vi.mocked(app.getPath).mockImplementation(() => '/tmp/fake'));

        it('keeps breadcrumbs left before init and attaches them with replay off', async () => {
            addBreadcrumb('Starting up', { category: 'lifecycle' });
            const fetchImpl = vi.fn(async () => new Response('{}', { status: 500 }));
            const client = init({
                database: 'fred',
                breadcrumbs: true,
                main: quiet,
                logger: null,
                transport: fetchImpl as never,
            });
            client.addBreadcrumb('Signed in');
            await client.post(new Error('x'));
            const body = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
                .body as FormData;
            const file = body.get(BREADCRUMBS_FILE) as Blob;
            expect(
                readBsb(new Uint8Array(await file.arrayBuffer()))?.entries.map((e) => e.message),
            ).toEqual(['Starting up', 'Signed in']);
        });

        it('writes nothing to the run directory it removed at a clean quit, and warns of nothing', async () => {
            // Other tests' clients would end their runs too.
            app.removeAllListeners('before-quit').removeAllListeners('quit');
            const log = logger();
            const client = init({ database: 'fred', breadcrumbs: true, main: quiet, logger: log });
            await client.breadcrumbs?.flush();
            const directory = client.runs?.directory as string;
            expect(existsSync(directory)).toBe(true);
            // "App quitting" is queued for the disk, and then the run removes its directory.
            app.emit('before-quit');
            app.emit('quit');
            await new Promise((resolve) => setImmediate(resolve));
            await client.breadcrumbs?.flush();
            expect(
                vi.mocked(log.warn).mock.calls.filter((call) => /breadcrumbs/.test(String(call))),
            ).toEqual([]);
            expect(existsSync(directory)).toBe(false);
            // The breadcrumb is still in memory, for a report sent while the app quits.
            expect(client.breadcrumbs?.entries().map((entry) => entry.message)).toEqual([
                'App quitting',
            ]);
        });

        it('goes on writing breadcrumbs to a run directory it keeps at quit', async () => {
            app.removeAllListeners('before-quit').removeAllListeners('quit');
            const client = init({ database: 'fred', breadcrumbs: true, main: quiet, logger: null });
            await client.breadcrumbs?.flush();
            // A child process's dump is still waiting for this run's files.
            vi.spyOn(client.nativeUploader!, 'preserving', 'get').mockReturnValue(true);
            app.emit('before-quit');
            app.emit('quit');
            await client.breadcrumbs?.flush();
            const [file] = await readBreadcrumbDirectory(client.breadcrumbs?.directory as string);
            expect(readBsb(file.data as Uint8Array)?.entries.map((entry) => entry.message)).toEqual(
                ['App quitting'],
            );
        });

        it('is off by default: addBreadcrumb() does nothing and reports carry none', async () => {
            addBreadcrumb('Starting up');
            const fetchImpl = vi.fn(async () => new Response('{}', { status: 500 }));
            const client = init({
                database: 'fred',
                main: quiet,
                logger: null,
                transport: fetchImpl as never,
            });
            client.addBreadcrumb('Signed in');
            addBreadcrumb('Opened settings');
            expect(client.breadcrumbs?.attachments()).toEqual([]);
            await client.post(new Error('x'));
            const body = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
                .body as FormData;
            expect(body.get(BREADCRUMBS_FILE)).toBeNull();
        });

        it('keeps nothing when turned off', async () => {
            addBreadcrumb('Starting up');
            const client = init({
                database: 'fred',
                breadcrumbs: false,
                main: quiet,
                logger: null,
            });
            client.addBreadcrumb('Signed in');
            expect(client.breadcrumbs?.attachments()).toEqual([]);
        });
    });

    it('re-issues crash keys once the app is ready', async () => {
        init({ database: 'fred', email: 'fred@bugsplat.com', main: quiet, logger: null });
        const calls = () =>
            (crashReporter.addExtraParameter as ReturnType<typeof vi.fn>).mock.calls.filter(
                (call) => call[0] === 'email',
            ).length;
        expect(calls()).toBe(1);
        await app.whenReady();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls()).toBe(2);
    });

    it('defaults application/version from app', () => {
        const client = init({ database: 'fred', main: quiet, logger: null });
        expect(client.application).toBe('FakeApp');
        expect(client.version).toBe('1.2.3');
    });

    it('is idempotent', () => {
        const log = logger();
        const first = init({ database: 'fred', main: quiet, logger: log });
        const second = init({ database: 'other', main: quiet, logger: log });
        expect(second).toBe(first);
        expect(crashReporter.start).toHaveBeenCalledTimes(1);
        expect(log.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('more than once'),
        );
    });

    it('does not start native reporting without a database or when disabled', () => {
        const log = logger();
        const disabled = init({ database: '', main: quiet, logger: log });
        expect(disabled.enabled).toBe(false);
        expect(crashReporter.start).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('no "database"'),
        );
        resetForTests();
        init({ database: 'fred', native: false, main: quiet, logger: null });
        expect(crashReporter.start).not.toHaveBeenCalled();
    });

    it('warns when called after ready', () => {
        (app.isReady as ReturnType<typeof vi.fn>).mockReturnValue(true);
        const log = logger();
        init({ database: 'fred', main: quiet, logger: log });
        expect(log.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('after the app was ready'),
        );
    });

    it('isolates failures: a throwing step or crashReporter does not prevent the client', () => {
        (crashReporter.start as ReturnType<typeof vi.fn>).mockImplementation(() => {
            throw new Error('native unavailable');
        });
        registerInitStep({
            name: 'exploding step',
            run: () => {
                throw new Error('step failed');
            },
        });
        const log = logger();
        const client = init({ database: 'fred', main: quiet, logger: log });
        expect(client.enabled).toBe(true);
        expect(client.nativeStarted).toBe(false);
        expect(log.error).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('crashReporter.start() failed'),
            expect.any(Error),
        );
        expect(log.error).toHaveBeenCalledWith(
            '[bugsplat]',
            'exploding step setup failed',
            expect.any(Error),
        );
    });

    it('starts main-process hang detection only when the app turns it on', () => {
        // In unit tests the watchdog is not bundled, so trying to start it logs a warning.
        const notBundled = (log: Logger) =>
            (log.warn as ReturnType<typeof vi.fn>).mock.calls.some((call) =>
                String(call[1]).includes('watchdog was not bundled'),
            );
        const off = logger();
        init({ database: 'fred', main: quiet, logger: off });
        expect(notBundled(off)).toBe(false);
        resetForTests();
        const on = logger();
        init({ database: 'fred', main: quiet, logger: on, experimentalMainProcessHangs: true });
        expect(notBundled(on)).toBe(true);
    });
});
