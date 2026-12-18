import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BREADCRUMBS_FILE } from '../../src/main/breadcrumb-journal';
import { readBsb } from '../helpers/bsb-read';
import { BreadcrumbRecorder } from '../../src/main/breadcrumbs';
import { describe, expect, it, vi } from 'vitest';
import { createTestClient, okResponse, postedExceptions } from '../helpers/client';
import type { PendingReport } from '../../src/main/options';

const postedGroup = (body: FormData) => body.get('group') ?? body.get('title');

describe('BugSplatElectron', () => {
    it('posts with merged identity, notes and context attributes', async () => {
        const { client, lastBody, lastUrl } = createTestClient({
            appKey: 'key',
            user: 'Fred',
            email: 'fred@bugsplat.com',
            description: 'desc',
            notes: 'some notes',
            attributes: { plan: 'pro' },
        });
        const result = await client.post(new Error('boom'), { attributes: { extra: '1' } });
        expect(result.error).toBeNull();
        expect(lastUrl()).toBe('https://fred.bugsplat.com/post/js/');
        const body = lastBody();
        expect(body.get('database')).toBe('fred');
        expect(body.get('appName')).toBe('app');
        expect(body.get('appVersion')).toBe('1.0.0');
        expect(body.get('appKey')).toBe('key');
        expect(body.get('user')).toBe('Fred');
        expect(body.get('email')).toBe('fred@bugsplat.com');
        expect(body.get('description')).toBe('desc');
        expect(postedExceptions(body)[0].stack).toContain('Error: boom');
        expect(JSON.parse(String(body.get('attributes')))).toEqual({
            plan: 'pro',
            notes: 'some notes',
            'bugsplat.sdk': '@bugsplat/electron/0.0.0-test',
            'bugsplat.origin': 'main.manual',
            'bugsplat.processType': 'browser',
            extra: '1',
        });
    });

    it('lets per-call options override identity', async () => {
        const { client, lastBody } = createTestClient({ email: 'a@b.c', user: 'u' });
        await client.post('text error', { email: 'override@x.y' });
        expect(lastBody().get('email')).toBe('override@x.y');
        expect(lastBody().get('user')).toBe('u');
        expect(postedExceptions(lastBody())[0].stack).toContain('Error: text error');
    });

    it('posts the Error.cause chain', async () => {
        const { client, lastBody } = createTestClient();
        const cause = new SyntaxError('Unexpected token');
        await client.post(new Error('Failed to load user settings', { cause }));
        const [root, linked] = postedExceptions(lastBody());
        expect(root).toMatchObject({
            id: 0,
            parentId: null,
            message: 'Failed to load user settings',
        });
        expect(linked).toMatchObject({
            parentId: 0,
            source: 'cause',
            type: 'SyntaxError',
            message: 'Unexpected token',
        });
        expect(linked.stack).toContain('SyntaxError: Unexpected token');
    });

    it('routes setters through the identity store', () => {
        const { client, store } = createTestClient();
        const seen: string[] = [];
        store.subscribe((s) => seen.push(`${s.seq}:${s.email}:${s.attributes.a ?? ''}`));
        client.setEmail('e@x.y');
        client.setDefaultUser('u');
        client.setAttribute('a', '1');
        client.setDefaultAttributes({ b: '2' });
        client.removeAttribute('b');
        expect(seen).toEqual(['1:e@x.y:', '2:e@x.y:', '3:e@x.y:1', '4:e@x.y:', '5:e@x.y:']);
        expect(client.getIdentity()).toMatchObject({ email: 'e@x.y', user: 'u', attributes: {} });
    });

    it('resolves { error } instead of rejecting on network failure', async () => {
        const { client } = createTestClient({}, async () => {
            throw new Error('offline');
        });
        const result = await client.post(new Error('x'));
        expect(result.error?.message).toContain('offline');
        expect(result.response).toBeNull();
    });

    it('resolves { error } on HTTP failure', async () => {
        const { client } = createTestClient({}, async () => new Response('bad', { status: 500 }));
        const result = await client.post(new Error('x'));
        expect(result.error?.message).toBe('BugSplat Error: Unknown error');
    });

    it('is disabled without a database', async () => {
        const { client, fetchSpy } = createTestClient({ database: '' });
        expect(client.enabled).toBe(false);
        const result = await client.post(new Error('x'));
        expect(result.error?.message).toContain('disabled');
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('runs beforePost and can drop or modify reports', async () => {
        const beforePost = vi.fn((report) => {
            if (report.error?.message === 'drop') {
                return null;
            }
            report.options.attributes = { ...report.options.attributes, hooked: 'yes' };
            return report;
        });
        const { client, fetchSpy, lastBody } = createTestClient({ beforePost });
        const dropped = await client.post(new Error('drop'));
        expect(dropped.error?.message).toContain('beforePost');
        expect(fetchSpy).not.toHaveBeenCalled();
        await client.post(new Error('keep'));
        expect(JSON.parse(String(lastBody().get('attributes'))).hooked).toBe('yes');
    });

    it('posts feedback with the same identity', async () => {
        const { client, lastBody, lastUrl } = createTestClient({ user: 'u' });
        await client.postFeedback('Bug');
        expect(lastUrl()).toBe('https://fred.bugsplat.com/post/feedback/');
        expect(postedGroup(lastBody())).toBe('Bug');
        expect(lastBody().get('user')).toBe('u');
    });

    it('hands the feedback group to beforePost, which can change it', async () => {
        const beforePost = vi.fn((report: PendingReport) => ({ ...report, group: 'Friction' }));
        const { client, lastBody } = createTestClient({ beforePost });
        await client.postFeedback('Bug');
        expect(beforePost).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'feedback', group: 'Bug' }),
        );
        expect(postedGroup(lastBody())).toBe('Friction');
    });

    it('attaches additionalFilePaths and skips missing files', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bugsplat-'));
        const file = join(dir, 'log.txt');
        writeFileSync(file, 'hello');
        const { client, lastBody, logger } = createTestClient({
            additionalFilePaths: [file, join(dir, 'missing.txt')],
        });
        await client.post(new Error('x'));
        const part = lastBody().get('log.txt') as Blob;
        expect(part).toBeInstanceOf(Blob);
        expect(await part.text()).toBe('hello');
        expect(lastBody().get('missing.txt')).toBeNull();
        expect(logger.warn).toHaveBeenCalledWith(
            '[bugsplat]',
            expect.stringContaining('missing.txt'),
        );
    });

    it('attaches the breadcrumbs to error reports and feedback', async () => {
        const { client, lastBody } = createTestClient();
        client.breadcrumbs = new BreadcrumbRecorder();
        client.addBreadcrumb('Opened settings', { category: 'ui', data: { tab: 'privacy' } });
        await client.post(new Error('x'));
        const file = lastBody().get(BREADCRUMBS_FILE) as Blob;
        const read = readBsb(new Uint8Array(await file.arrayBuffer()));
        expect(read?.header.sdk).toBe('electron');
        const [entry] = read!.entries;
        expect(entry).toMatchObject({
            category: 'ui',
            message: 'Opened settings',
            data: { tab: 'privacy' },
        });
        await client.postFeedback('Title');
        const again = lastBody().get(BREADCRUMBS_FILE) as Blob;
        expect(
            readBsb(new Uint8Array(await again.arrayBuffer()))?.entries.map((e) => e.message),
        ).toContain('Opened settings');
        await client.report({
            kind: 'crash',
            origin: 'main.unresponsive',
            error: new Error('saved'),
            breadcrumbs: [],
        });
        expect(lastBody().get(BREADCRUMBS_FILE)).toBeNull();
    });

    it('report() lets internal callers add context attributes and skip default files', async () => {
        const { client, lastBody } = createTestClient({ attributes: { a: '1' } });
        await client.report({
            kind: 'crash',
            origin: 'renderer.error',
            error: new Error('r'),
            contextAttributes: { 'bugsplat.processType': 'renderer', 'bugsplat.url': 'app://x' },
            skipDefaultFiles: true,
        });
        expect(JSON.parse(String(lastBody().get('attributes')))).toMatchObject({
            a: '1',
            'bugsplat.origin': 'renderer.error',
            'bugsplat.processType': 'renderer',
            'bugsplat.url': 'app://x',
        });
    });

    it('validates responses', async () => {
        const { client } = createTestClient({}, async () => okResponse({ crash_id: 'nope' }));
        const result = await client.post(new Error('x'));
        expect(result.error?.message).toBe('BugSplat Error: Invalid response received');
    });
});
