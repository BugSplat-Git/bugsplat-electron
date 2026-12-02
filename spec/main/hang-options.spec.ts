import { describe, expect, it } from 'vitest';
import { resolveOptions } from '../../src/main/options';

const defaults = { appName: 'app', appVersion: '1.0.0' };

describe('hang options', () => {
    it('reports renderer hangs by default and leaves experimental hang detection off', () => {
        const options = resolveOptions({ database: 'db' }, defaults);

        expect(options.unresponsive).toBe(true);
        expect(options.experimentalNativeRendererHangs).toBe(false);
    });

    it('turns each on or off on its own', () => {
        const options = resolveOptions(
            { database: 'db', unresponsive: false, experimentalNativeRendererHangs: true },
            defaults,
        );

        expect(options.unresponsive).toBe(false);
        expect(options.experimentalNativeRendererHangs).toBe(true);
    });
});
