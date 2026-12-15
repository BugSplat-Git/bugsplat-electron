// @vitest-environment happy-dom
import { record } from 'rrweb';
import { afterEach, describe, expect, it } from 'vitest';
import { createRecorder } from '../../src/replay';

// happy-dom declares DOMTokenList without defining it; rrweb's polyfill reads its prototype.
const globals = window as unknown as Record<string, unknown>;
if (!globals.DOMTokenList) {
    globals.DOMTokenList = class {};
}

function recordPage(maskAllInputs: boolean) {
    const lines: string[] = [];
    const recorder = createRecorder(
        {
            checkoutEveryMs: 15000,
            maskAllInputs,
            blockClass: 'private',
            recordCanvas: false,
            inlineImages: false,
            collectFonts: false,
        },
        {
            send: (sent) => lines.push(...sent),
            record,
            setTimeout: () => undefined,
            clearTimeout: () => undefined,
            now: () => 0,
        },
    );
    recorder.start();
    return { lines, recorder };
}

describe('replay masking with rrweb', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('masks the prefilled value of a control whose live value was cleared', async () => {
        document.body.innerHTML =
            '<input id="a" value="prefilled-secret"><textarea id="b">textarea-secret</textarea>';
        (document.getElementById('a') as HTMLInputElement).value = '';
        (document.getElementById('b') as HTMLTextAreaElement).value = '';
        const { lines, recorder } = recordPage(true);
        // Added later: serialized as a mutation, not in the full snapshot.
        const added = document.createElement('input');
        added.setAttribute('value', 'added-secret');
        added.value = '';
        document.body.appendChild(added);
        await new Promise((resolve) => setTimeout(resolve, 50));
        recorder.flush();
        recorder.stop();
        const recorded = lines.join('\n');
        expect(recorded).toContain('"type":2');
        expect(recorded).not.toContain('prefilled-secret');
        expect(recorded).not.toContain('textarea-secret');
        expect(recorded).not.toContain('added-secret');
        expect(recorded).toContain('*'.repeat('prefilled-secret'.length));
    });

    it("masks a select's option values", () => {
        document.body.innerHTML =
            '<select><option value="option-secret-a">A</option><option value="option-secret-b" selected>B</option></select>';
        const { lines, recorder } = recordPage(true);
        recorder.stop();
        const recorded = lines.join('\n');
        expect(recorded).toContain('"type":2');
        expect(recorded).not.toContain('option-secret');
    });

    it('masks the prefilled value of an input with an empty or unknown type', () => {
        document.body.innerHTML =
            '<input type="" value="empty-type-secret"><input type="bogus" value="bogus-type-secret">';
        document.querySelectorAll('input').forEach((input) => (input.value = ''));
        const { lines, recorder } = recordPage(true);
        recorder.stop();
        const recorded = lines.join('\n');
        expect(recorded).not.toContain('empty-type-secret');
        expect(recorded).not.toContain('bogus-type-secret');
    });

    it('masks the prefilled value of a revealed password field when only passwords are masked', async () => {
        document.body.innerHTML = '<input type="password" value="revealed-secret">';
        const input = document.querySelector('input') as HTMLInputElement;
        input.value = '';
        const { lines, recorder } = recordPage(false);
        // A "show password" toggle; rrweb marks the field, and the next checkout keeps it.
        input.type = 'text';
        await new Promise((resolve) => setTimeout(resolve, 50));
        record.takeFullSnapshot(true);
        recorder.flush();
        recorder.stop();
        const recorded = lines.join('\n');
        expect(recorded).toContain('data-rr-is-password');
        expect(recorded).not.toContain('revealed-secret');
    });

    it('leaves values alone when inputs are not masked', () => {
        document.body.innerHTML = '<input value="visible">';
        (document.querySelector('input') as HTMLInputElement).value = '';
        const { lines, recorder } = recordPage(false);
        recorder.stop();
        expect(lines.join('\n')).toContain('visible');
    });
});
