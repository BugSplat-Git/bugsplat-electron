import { describe, expect, it } from 'vitest';
import { mergeReportOptions } from '../../src/main/report';
import { emptyIdentity } from '../../src/shared/identity';

describe('mergeReportOptions', () => {
    it("lets a report's attributes override the identity's but not the SDK's own", () => {
        const identity = { ...emptyIdentity(), attributes: { plan: 'free', channel: 'beta' } };
        const merged = mergeReportOptions(
            identity,
            '1.2.3',
            { 'bugsplat.processType': 'renderer', 'bugsplat.origin': 'renderer.manual' },
            {
                attributes: {
                    plan: 'pro',
                    'bugsplat.processType': 'browser',
                    'bugsplat.origin': 'main.uncaughtException',
                    'bugsplat.sdk': 'spoofed',
                },
            },
        );
        expect(merged.attributes).toEqual({
            plan: 'pro',
            channel: 'beta',
            'bugsplat.processType': 'renderer',
            'bugsplat.origin': 'renderer.manual',
            'bugsplat.sdk': '@bugsplat/electron/1.2.3',
        });
    });

    it("drops a report's bugsplat.* attributes that the SDK leaves unset", () => {
        const merged = mergeReportOptions(
            emptyIdentity(),
            '1.2.3',
            { 'bugsplat.processType': 'renderer' },
            {
                attributes: {
                    plan: 'pro',
                    'bugsplat.url': 'https://spoofed/',
                    'bugsplat.title': 't',
                },
            },
        );
        expect(merged.attributes).toEqual({
            plan: 'pro',
            'bugsplat.processType': 'renderer',
            'bugsplat.sdk': '@bugsplat/electron/1.2.3',
        });
    });
});
