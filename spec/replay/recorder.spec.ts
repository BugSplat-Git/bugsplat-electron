// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { blockSelector, createRecorder, maskTextSelector } from '../../src/replay';

type Emit = (event: { type: number; data?: unknown; timestamp: number }) => void;

function setup() {
    let emit: Emit = () => undefined;
    const stopRecording = vi.fn();
    const record = Object.assign(
        vi.fn((options: { emit: Emit }) => {
            emit = options.emit;
            return stopRecording;
        }),
        { takeFullSnapshot: vi.fn() },
    );
    const timers: Array<() => void> = [];
    const checkouts = new Map<number, () => void>();
    let nextCheckout = 0;
    const send = vi.fn();
    let clock = 1_796_650_000_000;
    const recorder = createRecorder(
        {
            checkoutEveryMs: 15000,
            maskAllInputs: true,
            blockClass: 'private',
            recordCanvas: false,
            inlineImages: true,
            collectFonts: true,
        },
        {
            send,
            record: record as never,
            setTimeout: (fn, ms) => {
                if (ms !== 15000) {
                    return timers.push(fn);
                }
                checkouts.set(++nextCheckout, fn);
                return nextCheckout;
            },
            clearTimeout: (handle) => checkouts.delete(handle as number),
            now: () => (clock += 10),
        },
    );
    return {
        recorder,
        record,
        stopRecording,
        send,
        timers,
        checkouts,
        emit: (e: Parameters<Emit>[0]) => emit(e),
    };
}

describe('replay recorder', () => {
    it('records with checkouts and masking, and ships a snapshot at once', () => {
        const { recorder, record, send, emit } = setup();
        recorder.start();
        recorder.start();
        expect(record).toHaveBeenCalledTimes(1);
        expect(record.mock.calls[0][0]).toMatchObject({
            checkoutEveryNms: 15000,
            maskInputOptions: expect.objectContaining({
                text: true,
                password: true,
                hidden: true,
                file: true,
                option: true,
            }),
            maskTextSelector: 'textarea',
            blockClass: 'private',
            recordCanvas: false,
            inlineStylesheet: true,
            inlineImages: true,
            collectFonts: true,
            recordAfter: 'DOMContentLoaded',
        });
        emit({ type: 4, data: { width: 1, height: 1 }, timestamp: 1 });
        emit({ type: 2, data: {}, timestamp: 2 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0].map((line: string) => JSON.parse(line).type)).toEqual([4, 2]);
    });

    it('stamps events with the session clock, not the time rrweb read', () => {
        const { recorder, send, emit } = setup();
        recorder.start();
        emit({ type: 4, data: { width: 1, height: 1 }, timestamp: 1 });
        emit({ type: 2, data: {}, timestamp: 2 });
        expect(send.mock.calls[0][0].map((line: string) => JSON.parse(line).timestamp)).toEqual([
            1_796_650_000_010, 1_796_650_000_020,
        ]);
    });

    it('batches incremental events and flushes before the next checkout', () => {
        const { recorder, send, emit, timers } = setup();
        recorder.start();
        emit({ type: 3, timestamp: 3 });
        emit({ type: 3, timestamp: 4 });
        expect(send).not.toHaveBeenCalled();
        expect(timers).toHaveLength(1);
        emit({ type: 4, timestamp: 5 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0]).toHaveLength(2);
        timers[0]();
        expect(send.mock.calls[1][0].map((line: string) => JSON.parse(line).type)).toEqual([4]);
    });

    it('sends clicks and typing at once, with what was waiting before them', () => {
        const { recorder, send, emit } = setup();
        recorder.start();
        emit({ type: 3, data: { source: 0 }, timestamp: 3 });
        emit({ type: 3, data: { source: 1 }, timestamp: 4 });
        expect(send).not.toHaveBeenCalled();
        emit({ type: 3, data: { source: 2, type: 2 }, timestamp: 5 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0]).toHaveLength(3);
        emit({ type: 3, data: { source: 5, text: '*' }, timestamp: 6 });
        expect(send).toHaveBeenCalledTimes(2);
        emit({ type: 3, data: { source: 3 }, timestamp: 7 });
        emit({ type: 3, data: { source: 2, type: 1 }, timestamp: 8 });
        emit({ type: 3, data: { source: 2, type: 5 }, timestamp: 9 });
        expect(send).toHaveBeenCalledTimes(2);
        emit({ type: 3, data: { source: 2, type: 0 }, timestamp: 10 });
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls[2][0]).toHaveLength(4);
    });

    it('takes a checkout when the page stays idle for checkoutEveryMs', () => {
        const { recorder, record, checkouts, emit } = setup();
        recorder.start();
        emit({ type: 4, data: { width: 1, height: 1 }, timestamp: 1 });
        emit({ type: 2, data: {}, timestamp: 2 });
        expect(checkouts.size).toBe(1);
        emit({ type: 4, data: { width: 1, height: 1 }, timestamp: 3 });
        expect(checkouts.size).toBe(1);
        const [[id, fire]] = [...checkouts];
        checkouts.delete(id);
        fire();
        expect(record.takeFullSnapshot).toHaveBeenCalledWith(true);
        emit({ type: 4, data: { width: 1, height: 1 }, timestamp: 4 });
        expect(checkouts.size).toBe(1);
        recorder.stop();
        expect(checkouts.size).toBe(0);
    });

    it('blocks radio buttons and checkboxes when masking inputs, keeping the app selector', () => {
        const base = { checkoutEveryMs: 15000, recordCanvas: false } as never as Parameters<
            typeof blockSelector
        >[0];
        expect(blockSelector({ ...base, maskAllInputs: false })).toBeUndefined();
        expect(blockSelector({ ...base, maskAllInputs: false, blockSelector: '.x' })).toBe('.x');
        expect(blockSelector({ ...base, maskAllInputs: true, blockSelector: '.x' })).toBe(
            '.x, input[type="radio" i], input[type="checkbox" i]',
        );
    });

    it('text-masks textareas when masking inputs, keeping the app selector', () => {
        const base = { checkoutEveryMs: 15000, recordCanvas: false } as never as Parameters<
            typeof maskTextSelector
        >[0];
        expect(maskTextSelector({ ...base, maskAllInputs: false })).toBeUndefined();
        expect(maskTextSelector({ ...base, maskAllInputs: false, maskTextSelector: '.x' })).toBe(
            '.x',
        );
        expect(maskTextSelector({ ...base, maskAllInputs: true, maskTextSelector: '.x' })).toBe(
            '.x, textarea',
        );
    });

    it('stops recording and drops what it has not sent', () => {
        const { recorder, stopRecording, send, emit } = setup();
        recorder.start();
        emit({ type: 3, timestamp: 3 });
        recorder.stop();
        expect(stopRecording).toHaveBeenCalledTimes(1);
        expect(recorder.recording).toBe(false);
        recorder.flush();
        expect(send).not.toHaveBeenCalled();
    });
});
