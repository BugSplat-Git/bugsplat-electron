/**
 * @bugsplat/electron replay preload. Registered into every session by `init()` when
 * `replay` is on (or imported from your own preload). Records the page's DOM with rrweb
 * from the preload's isolated world and streams the events to the main process, which writes
 * them to disk, so the recording survives a renderer crash.
 */
import { ipcRenderer } from 'electron';
import { record } from 'rrweb';
import { continueClock } from '../shared/breadcrumbs';
import {
    CHANNELS,
    type ReplayControlMessage,
    type ReplayReadyResponse,
    type ReplayRecordConfig,
} from '../shared/protocol';

const INSTALLED_FLAG = '__bugsplatReplayInstalled';
const FLUSH_MS = 250;
const META = 4;
const FULL_SNAPSHOT = 2;
const INCREMENTAL_SNAPSHOT = 3;
const MOUSE_INTERACTION = 2;
const INPUT = 5;
// rrweb's MouseUp, Click, ContextMenu, DblClick and TouchEnd: the end of each interaction.
const INTERACTION_ENDS = new Set([0, 2, 3, 4, 9]);

// rrweb's maskAllInputs list leaves out hidden inputs, which often carry tokens.
const MASK_ALL_INPUTS = {
    color: true,
    date: true,
    'datetime-local': true,
    email: true,
    month: true,
    number: true,
    range: true,
    search: true,
    tel: true,
    text: true,
    time: true,
    url: true,
    week: true,
    textarea: true,
    select: true,
    // A select's options keep their value attributes in snapshots and mutations.
    option: true,
    password: true,
    hidden: true,
    // and file inputs, whose value carries the chosen file's name.
    file: true,
};

// rrweb records radio and checkbox values unmasked whatever maskInputOptions says, so with
// maskAllInputs they are blocked (recorded as empty boxes) instead.
const UNMASKABLE_INPUTS = 'input[type="radio" i], input[type="checkbox" i]';

/** @internal Exposed for tests. */
export function blockSelector(config: ReplayRecordConfig): string | undefined {
    const selectors = [config.blockSelector, config.maskAllInputs ? UNMASKABLE_INPUTS : undefined];
    return selectors.filter(Boolean).join(', ') || undefined;
}

/**
 * rrweb records later edits to a textarea's text node as text mutations, which input masking
 * does not cover, so masked textareas are also text-masked.
 * @internal Exposed for tests.
 */
export function maskTextSelector(config: ReplayRecordConfig): string | undefined {
    const selectors = [config.maskTextSelector, config.maskAllInputs ? 'textarea' : undefined];
    return selectors.filter(Boolean).join(', ') || undefined;
}

// Input types the browser knows. A missing, empty or unknown type makes a text input.
const INPUT_TYPES = new Set([
    ...Object.keys(MASK_ALL_INPUTS).filter((key) => key !== 'textarea' && key !== 'select'),
    'button',
    'checkbox',
    'image',
    'radio',
    'reset',
    'submit',
]);

function inputType(type: unknown): string {
    const value = String(type ?? '').toLowerCase();
    return INPUT_TYPES.has(value) ? value : 'text';
}

type RecordedEvent = { type: number; data?: unknown };

interface SerializedNode {
    type: number;
    tagName?: string;
    attributes?: Record<string, unknown>;
    textContent?: string;
    childNodes?: SerializedNode[];
}

const ELEMENT_NODE = 2;
const TEXT_NODE = 3;
const MUTATION = 0;
const stars = (text: string): string => '*'.repeat(text.length);

/**
 * rrweb masks a control's live value, but when that value is empty it keeps the `value`
 * attribute (and a textarea's text) the page was loaded with, unmasked. Mask those too.
 */
function maskInitialValues(node: SerializedNode, masked: Record<string, boolean>): void {
    if (node.type === ELEMENT_NODE && node.attributes) {
        const tag = node.tagName?.toLowerCase() ?? '';
        // rrweb marks an input that was a password field before its type changed (a "show
        // password" toggle) and keeps treating it as one, as must this.
        const type =
            tag === 'input'
                ? node.attributes['data-rr-is-password'] !== undefined
                    ? 'password'
                    : inputType(node.attributes.type)
                : undefined;
        if (masked[tag] || (type && masked[type])) {
            const { value } = node.attributes;
            if (typeof value === 'string') {
                node.attributes.value = stars(value);
            }
            if (tag === 'textarea') {
                for (const child of node.childNodes ?? []) {
                    if (child.type === TEXT_NODE && child.textContent) {
                        child.textContent = stars(child.textContent);
                    }
                }
            }
        }
    }
    node.childNodes?.forEach((child) => maskInitialValues(child, masked));
}

/** @internal Exposed for tests. */
export function maskSerializedInputs(event: RecordedEvent, masked: Record<string, boolean>): void {
    const data = event.data as
        | { node?: SerializedNode; source?: number; adds?: Array<{ node?: SerializedNode }> }
        | undefined;
    if (event.type === FULL_SNAPSHOT && data?.node) {
        maskInitialValues(data.node, masked);
    } else if (event.type === INCREMENTAL_SNAPSHOT && data?.source === MUTATION) {
        data.adds?.forEach((add) => add.node && maskInitialValues(add.node, masked));
    }
}

// Clicks and typing go out at once: they are often the last thing before a crash.
function endsInteraction(event: RecordedEvent): boolean {
    if (event.type !== INCREMENTAL_SNAPSHOT) {
        return false;
    }
    const data = event.data as { source?: number; type?: number } | undefined;
    return (
        data?.source === INPUT ||
        (data?.source === MOUSE_INTERACTION && INTERACTION_ENDS.has(data.type ?? -1))
    );
}

export interface ReplayRecorderDeps {
    send: (lines: string[]) => void;
    record: typeof record;
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
    /** The main process's session clock, continued in this process. */
    now: () => number;
}

/** @internal Exposed for tests. */
export function createRecorder(config: ReplayRecordConfig, deps: ReplayRecorderDeps) {
    let stop: (() => void) | undefined;
    let buffer: string[] = [];
    let scheduled = false;
    let checkout: unknown;
    const maskInputOptions: Record<string, boolean> = config.maskAllInputs
        ? MASK_ALL_INPUTS
        : { password: true };

    // rrweb checks checkoutEveryNms only when it emits an event, so an idle page would keep
    // one old segment forever. Each checkout restarts this timer, which takes one when idle.
    const scheduleCheckout = (): void => {
        deps.clearTimeout(checkout);
        checkout = deps.setTimeout(() => {
            checkout = undefined;
            if (stop) {
                deps.record.takeFullSnapshot(true);
            }
        }, config.checkoutEveryMs);
    };

    const flush = (): void => {
        scheduled = false;
        if (buffer.length) {
            const lines = buffer;
            buffer = [];
            deps.send(lines);
        }
    };

    const start = (): void => {
        if (stop) {
            return;
        }
        stop =
            deps.record({
                emit: (event) => {
                    if (event.type === META) {
                        flush();
                        scheduleCheckout();
                    }
                    maskSerializedInputs(event, maskInputOptions);
                    buffer.push(JSON.stringify({ ...event, timestamp: deps.now() }));
                    if (event.type === FULL_SNAPSHOT || endsInteraction(event)) {
                        flush();
                    } else if (!scheduled) {
                        scheduled = true;
                        deps.setTimeout(flush, FLUSH_MS);
                    }
                },
                checkoutEveryNms: config.checkoutEveryMs,
                maskInputOptions,
                maskTextSelector: maskTextSelector(config),
                maskTextClass: config.maskTextClass,
                blockSelector: blockSelector(config),
                blockClass: config.blockClass,
                recordCanvas: config.recordCanvas,
                inlineStylesheet: true,
                inlineImages: config.inlineImages,
                collectFonts: config.collectFonts,
                ...(config.recordCanvas ? { sampling: { canvas: 2 } } : {}),
                recordAfter: 'DOMContentLoaded',
            }) ?? undefined;
    };

    const halt = (): void => {
        const current = stop;
        stop = undefined;
        current?.();
        deps.clearTimeout(checkout);
        checkout = undefined;
        buffer = [];
        scheduled = false;
    };

    return {
        start,
        stop: halt,
        flush,
        get recording() {
            return !!stop;
        },
    };
}

type ElectronProcess = NodeJS.Process & { isMainFrame?: boolean };

/** @internal Exposed for tests; the module runs it on load. */
export async function installReplay(): Promise<void> {
    const scope = globalThis as unknown as Record<string, unknown>;
    if (scope[INSTALLED_FLAG] || typeof window === 'undefined') {
        return;
    }
    scope[INSTALLED_FLAG] = true;
    const isMainFrame = (process as ElectronProcess).isMainFrame ?? window.self === window.top;
    if (!isMainFrame) {
        return;
    }
    // Main can send a control message as soon as it has marked this page ready, before the
    // reply below arrives, so listen first and let the latest message win over the reply.
    const control: { recorder?: ReturnType<typeof createRecorder>; record?: boolean } = {};
    ipcRenderer.on(CHANNELS.replayControl, (_event, message: ReplayControlMessage) => {
        control.record = !!message?.record;
        if (control.record) {
            control.recorder?.start();
        } else {
            control.recorder?.stop();
        }
    });
    const sentAt = performance.now();
    const ready = (await ipcRenderer.invoke(CHANNELS.replayReady)) as ReplayReadyResponse | null;
    if (!ready?.config) {
        return;
    }
    const now = continueClock(ready.clockMs, sentAt, performance.now());
    const recorder = createRecorder(ready.config, {
        send: (lines) => ipcRenderer.send(CHANNELS.replayEvents, lines),
        record,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        now,
    });
    control.recorder = recorder;
    window.addEventListener('pagehide', recorder.flush, true);
    if (control.record ?? ready.record) {
        recorder.start();
    }
}

installReplay().catch((error: unknown) => {
    console.error('[bugsplat replay] failed to initialize', error);
});
