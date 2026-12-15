// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => {
    let resolveReady: (value: unknown) => void = () => undefined;
    const listeners = new Map<string, (event: unknown, message: unknown) => void>();
    return {
        listeners,
        ready: (value: unknown) => resolveReady(value),
        ipcRenderer: {
            on: vi.fn((channel: string, listener: (event: unknown, message: unknown) => void) =>
                listeners.set(channel, listener),
            ),
            invoke: vi.fn(() => new Promise((resolve) => (resolveReady = resolve))),
            send: vi.fn(),
        },
    };
});
const rrweb = vi.hoisted(() => ({
    record: Object.assign(
        vi.fn(() => vi.fn()),
        { takeFullSnapshot: vi.fn() },
    ),
}));

vi.mock('electron', () => ({ ipcRenderer: ipc.ipcRenderer }));
vi.mock('rrweb', () => rrweb);

describe('replay preload', () => {
    it('starts recording when main says so before the ready reply arrives', async () => {
        const { CHANNELS } = await import('../../src/shared/protocol');
        await import('../../src/replay');
        await vi.waitFor(() => expect(ipc.ipcRenderer.invoke).toHaveBeenCalled());
        ipc.listeners.get(CHANNELS.replayControl)!({}, { record: true });
        ipc.ready({ config: { checkoutEveryMs: 15000, maskAllInputs: true }, record: false });
        await vi.waitFor(() => expect(rrweb.record).toHaveBeenCalledTimes(1));
    });
});
