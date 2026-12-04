// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { post } from '../../src/renderer/index';

describe('renderer post without a window', () => {
    it('resolves with an error instead of rejecting', async () => {
        const result = await post(new Error('from a worker'));
        expect(result.response).toBeNull();
        expect(result.error?.message).toContain('requires a window');
    });
});
