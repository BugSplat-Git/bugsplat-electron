/**
 * Every demo scenario, shared by the UI buttons and the `--scenario=<name>` CLI used by e2e.
 * Main-process scenarios run here; renderer scenarios are forwarded to the page.
 */
import { app, Menu, utilityProcess, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { addBreadcrumb, type BugSplatElectron } from '@bugsplat/electron';
import {
    loadUserSettings,
    spinMainThread,
    uncaughtException,
    unhandledRejection,
    waitOnChildProcess,
} from './crasher';

export const MAIN_SCENARIOS = [
    'main-throw',
    'main-reject',
    'main-post',
    'main-post-cause',
    'main-crash',
    'utility-crash',
    'addon-crash',
    'main-hang',
    'main-hang-native',
    'main-menu',
] as const;

export const RENDERER_SCENARIOS = [
    'renderer-throw',
    'renderer-reject',
    'renderer-post',
    'renderer-post-cause',
    'renderer-feedback',
    'renderer-crash',
    'renderer-hang',
    'renderer-hang-native',
    'renderer-oom',
    'identity-from-page',
] as const;

export type ScenarioName = (typeof MAIN_SCENARIOS)[number] | (typeof RENDERER_SCENARIOS)[number];

export function isScenario(name: string): name is ScenarioName {
    return (
        (MAIN_SCENARIOS as readonly string[]).includes(name) ||
        (RENDERER_SCENARIOS as readonly string[]).includes(name)
    );
}

function isMainScenario(name: ScenarioName): boolean {
    return (MAIN_SCENARIOS as readonly string[]).includes(name);
}

export interface ScenarioContext {
    bugsplat: BugSplatElectron;
    window: BrowserWindow | null;
    distDir: string;
    log: (message: string) => void;
}

export async function runScenario(name: ScenarioName, ctx: ScenarioContext): Promise<string> {
    ctx.log(`running scenario: ${name}`);
    if (isMainScenario(name)) {
        addBreadcrumb('Demo started', { category: 'ui', data: { scenario: name } });
    }
    switch (name) {
        case 'main-throw':
            setTimeout(() => uncaughtException('main-throw'), 10);
            return 'throwing in the main process';
        case 'main-reject':
            void unhandledRejection('main-reject');
            return 'rejecting a promise in the main process';
        case 'main-post': {
            const result = await ctx.bugsplat.post(new Error('BugSplat: manual post from main'), {
                attributes: { manual: 'true' },
            });
            return result.error ? `post failed: ${result.error.message}` : 'posted from main';
        }
        case 'main-post-cause': {
            try {
                loadUserSettings();
                return 'loadUserSettings did not throw';
            } catch (error) {
                const result = await ctx.bugsplat.post(error as Error, {
                    attributes: { manual: 'true' },
                });
                return result.error
                    ? `post failed: ${result.error.message}`
                    : 'posted from main with cause';
            }
        }
        case 'main-crash':
            console.warn('Crashing the main process on purpose');
            // Late enough for the session recording to have its first snapshot on disk.
            setTimeout(() => process.crash(), 500);
            return 'crashing the main process natively';
        case 'utility-crash': {
            const child = utilityProcess.fork(path.join(ctx.distDir, 'utility-crasher.js'), [], {
                serviceName: 'bugsplat-example-utility',
            });
            child.on('exit', (code) => ctx.log(`utility process exited with ${code}`));
            return 'forked a utility process that crashes natively';
        }
        case 'addon-crash': {
            const addonPath = path.join(ctx.distDir, 'addon.node');
            if (!existsSync(addonPath)) {
                return 'native addon not built (run `npm run build:addon` in example/)';
            }
            // The addon's add() dereferences a null pointer on purpose.
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const addon = require(addonPath) as { add: (x: number, y: number) => number };
            setTimeout(() => addon.add(1, 2), 10);
            return 'crashing inside the native addon';
        }
        case 'main-hang': {
            // Longer than the 5 s threshold: the watchdog reports while main is still stuck.
            const ms = Number(process.env.BUGSPLAT_E2E_HANG_MS) || 10_000;
            setTimeout(() => spinMainThread(ms), 10);
            return `spinning the main process for ${ms / 1000}s`;
        }
        case 'main-menu': {
            // A native context menu open for 8 s: waiting on the user, not a hang.
            if (!ctx.window || ctx.window.isDestroyed()) {
                return 'no window to open the menu on';
            }
            const window = ctx.window;
            const menu = Menu.buildFromTemplate([{ label: 'Copy' }, { label: 'Paste' }]);
            menu.popup({ window, callback: () => ctx.log('menu closed') });
            setTimeout(() => menu.closePopup(window), 8_000);
            return 'opened a context menu for 8s';
        }
        case 'main-hang-native':
            // Blocked outside JavaScript: the stack is read when main runs JavaScript again.
            setTimeout(() => waitOnChildProcess(8_000), 10);
            return 'blocking the main process in a synchronous child process for 8s';
        default: {
            if (!ctx.window || ctx.window.isDestroyed()) {
                return 'no window to run the renderer scenario in';
            }
            ctx.window.webContents.send('demo:scenario', name);
            if (name === 'renderer-hang' || name === 'renderer-hang-native') {
                armHangMonitor(ctx.window);
            }
            return `forwarded ${name} to the renderer`;
        }
    }
}

/**
 * Chromium reports a renderer as unresponsive only when it stops acknowledging input, so a
 * spinning renderer with no input never fires `unresponsive`. Keep poking it with mouse moves.
 */
function armHangMonitor(window: BrowserWindow): void {
    // Bring a shown window to the front so the hang is visible to whoever is watching. The e2e
    // runs keep it hidden (BUGSPLAT_HIDDEN): the input below still reaches it and Chromium still
    // reports it unresponsive there.
    if (process.env.BUGSPLAT_HIDDEN !== '1') {
        try {
            window.setAlwaysOnTop(true);
            window.show();
            window.moveTop();
            window.focus();
        } catch {
            // best effort
        }
    }
    window.webContents.once('unresponsive', () => console.log('[example] renderer unresponsive'));
    const timer = setInterval(() => {
        if (window.isDestroyed() || window.webContents.isDestroyed()) {
            clearInterval(timer);
            return;
        }
        try {
            window.webContents.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
        } catch (error) {
            console.log('[example] sendInputEvent failed', error);
            clearInterval(timer);
        }
    }, 500);
    window.webContents.once('responsive', () => clearInterval(timer));
    window.webContents.once('destroyed', () => clearInterval(timer));
    app.once('before-quit', () => clearInterval(timer));
}
