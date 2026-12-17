// Page script (plain <script>, no bundler). One line initializes BugSplat in this renderer.
const client = BugSplatElectron.init({ attributes: { page: 'index' } });

const logEl = document.getElementById('log')!;
const logEmptyEl = document.getElementById('log-empty')!;

// Adds a row to the Recent activity card, newest first.
function log(message: string): void {
    const row = document.createElement('div');
    row.className = 'row';
    const what = document.createElement('span');
    what.textContent = message;
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = new Date().toLocaleTimeString();
    row.append(what, when);
    logEl.prepend(row);
    logEmptyEl.hidden = true;
}

document.getElementById('version')!.textContent = `Electron ${window.demo.versions.electron}`;
document.getElementById('connected')!.textContent = client.database ? 'Connected' : 'No database';
document.getElementById('connected-dot')!.classList.toggle('on', Boolean(client.database));
if (client.database) {
    (document.getElementById('dashboard') as HTMLAnchorElement).href =
        `https://app.bugsplat.com/v2/crashes?database=${encodeURIComponent(client.database)}`;
}
log(`Ready · mode: ${client.mode} · database: ${client.database || '(none)'}`);

// A few frames so renderer stacks look like real application code.
function rendererFrame0(message: string): never {
    return rendererFrame1(message);
}
function rendererFrame1(message: string): never {
    return rendererFrame2(message);
}
function rendererFrame2(message: string): never {
    throw new Error(`BugSplat: ${message}`);
}

// A wrapped failure: the SyntaxError from the bad JSON travels on `cause`.
function loadUserSettings(): void {
    try {
        JSON.parse('{ not valid json');
    } catch (error) {
        throw new Error('Failed to load user settings', { cause: error });
    }
}

function hangFrame0(): void {
    hangFrame1();
}
function hangFrame1(): void {
    spinForever();
}
function spinForever(): void {
    let counter = 0;
    for (;;) {
        counter = (counter + 1) % 1_000_000;
    }
}

// The settings file doesn't exist: the failed request shows up as a network breadcrumb.
async function fetchSettings(): Promise<void> {
    const response = await fetch('app://bundle/settings.json?user=fred').catch(() => null);
    if (!response?.ok) {
        console.warn(`Settings not found (HTTP ${response?.status ?? 'error'}), using defaults`);
    }
}

async function runRendererScenario(name: string): Promise<void> {
    log(`scenario: ${name}`);
    // A breadcrumb for every demo button, sent with the next report from any process.
    client.addBreadcrumb('Demo started', { category: 'ui', data: { scenario: name } });
    switch (name) {
        case 'renderer-throw':
            await fetchSettings();
            setTimeout(() => rendererFrame0('renderer-throw'), 10);
            return;
        case 'renderer-reject':
            void Promise.reject(new Error('BugSplat: renderer-reject'));
            return;
        case 'renderer-post': {
            const result = await client.post(new Error('BugSplat: manual post from renderer'), {
                attributes: { manual: 'true' },
            });
            log(result.error ? `post failed: ${result.error.message}` : 'posted from renderer');
            return;
        }
        case 'renderer-post-cause': {
            try {
                loadUserSettings();
                log('loadUserSettings did not throw');
                return;
            } catch (error) {
                const result = await client.post(error as Error, {
                    attributes: { manual: 'true' },
                });
                log(
                    result.error
                        ? `post failed: ${result.error.message}`
                        : 'posted from renderer with cause',
                );
                return;
            }
        }
        case 'renderer-feedback': {
            const result = await client.postFeedback('Feedback from the example page', {
                description: 'BugSplat rocks!',
            });
            log(result.error ? `feedback failed: ${result.error.message}` : 'feedback posted');
            return;
        }
        case 'renderer-crash':
            console.error('Crashing the renderer on purpose');
            // Let the breadcrumb and log line above reach the main process first: a crash in
            // the same task can drop messages the renderer has not sent yet.
            setTimeout(() => window.demo.crashRenderer(), 100);
            return;
        case 'renderer-hang':
            // A long-running JavaScript loop: the kind of hang whose call stack Electron can collect.
            setTimeout(() => hangFrame0(), 10);
            return;
        case 'renderer-hang-native':
            // process.hang() spins in native code: no JavaScript runs, so no call stack is available.
            setTimeout(() => window.demo.hangRenderer(), 10);
            return;
        case 'renderer-oom': {
            const hoard: unknown[] = [];
            const allocateUntilOom = (): void => {
                for (;;) {
                    hoard.push(new Array(100_000).fill('bugsplat-oom'));
                }
            };
            setTimeout(allocateUntilOom, 10);
            return;
        }
        case 'identity-from-page': {
            client.setEmail('page@bugsplat.com');
            client.setAttribute('plan', 'pro');
            const result = await client.post(new Error('BugSplat: identity from page'));
            log(
                result.error ? `post failed: ${result.error.message}` : 'posted with page identity',
            );
            window.demo.crashRenderer();
            return;
        }
        default:
            log(await window.demo.run(name));
    }
}

window.demo.onScenario((name) => void runRendererScenario(name));

// A hang is only reported once the main process is watching for it (Chromium flags a renderer
// as unresponsive only when it stops answering input), so the hang buttons go through main,
// which arms the monitor and sends the scenario back here.
const HANG_SCENARIOS = new Set(['renderer-hang', 'renderer-hang-native']);

document.querySelectorAll<HTMLButtonElement>('button[data-scenario]').forEach((button) => {
    button.addEventListener('click', () => {
        const name = button.dataset.scenario!;
        if (HANG_SCENARIOS.has(name)) {
            void window.demo.run(name).then(log);
            return;
        }
        void runRendererScenario(name);
    });
});

const identityForm = document.getElementById('identity') as HTMLFormElement;
identityForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(identityForm);
    const user = String(data.get('user') ?? '');
    const email = String(data.get('email') ?? '');
    const appKey = String(data.get('appKey') ?? '');
    if (user) client.setUser(user);
    if (email) client.setEmail(email);
    if (appKey) client.setAppKey(appKey);
    client.addBreadcrumb('Identity updated', { category: 'ui' });
    log(`identity updated (user=${user || '-'}, email=${email || '-'}, key=${appKey || '-'})`);
});

client.onIdentity((identity) =>
    log(`identity from main: seq ${identity.seq}, email ${identity.email || '-'}`),
);

// Stop taking screenshots while sensitive content is on screen.
const replayToggle = document.getElementById('replay-toggle') as HTMLButtonElement;
let replayPaused = false;
replayToggle.addEventListener('click', () => {
    replayPaused = !replayPaused;
    void (replayPaused ? client.pauseReplay() : client.resumeReplay());
    replayToggle.textContent = replayPaused ? 'Resume replay' : 'Pause replay';
    client.addBreadcrumb(replayPaused ? 'Replay paused' : 'Replay resumed');
    log(replayPaused ? 'replay paused' : 'replay resumed');
});
