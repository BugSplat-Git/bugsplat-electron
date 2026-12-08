import type { BugSplatAttachment } from 'bugsplat';
import { promises as fs, watch as watchFiles, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { Logger } from '../shared/logger';
import { readBreadcrumbDirectory } from './breadcrumb-journal';
import { readMinidumpUploadInfo } from './minidump';
import type { FetchLike } from './options';
import { readReplayDirectory } from './replay-segments';

export const NATIVE_UPLOAD_LIMITS = {
    /** Dumps from earlier runs sent per launch, newest first; the rest wait for the next launch. */
    maxPerLaunch: 5,
    /** Dumps older than this are never sent. */
    maxAgeMs: 7 * 24 * 60 * 60 * 1000,
    /** Tries per dump within one run, with these waits between them. */
    retryDelaysMs: [2_000, 10_000],
    /** Runs that may try a dump before it is given up. */
    maxRuns: 5,
    /** A recording belongs to a dump when it was last written this long before the dump, at most. */
    pairWindowMs: 120_000,
    /** How long to look for the dump of a process that just went away. */
    processGoneWaitMs: 15_000,
    /** A dump written less than this long ago may still be in progress. */
    settleMs: 1_000,
    /** Wait after the app is ready before sending dumps from earlier runs. */
    startupDelayMs: 3_000,
} as const;

/** Crashpad keeps reports here (`new/` holds dumps still being written). */
const REPORT_DIRECTORIES = ['pending', 'completed', 'reports'];
const DUMP_NAME = /^([0-9a-f-]{36})\.dmp$/i;

export interface Dump {
    id: string;
    path: string;
    mtimeMs: number;
}

interface ReportState {
    status: 'sent' | 'skipped' | 'trying';
    runs: number;
    at: number;
}

interface UploadState {
    version: 1;
    reports: Record<string, ReportState>;
}

export interface NativeUploaderDeps {
    databasePath: string;
    statePath: string;
    submitUrl: string;
    compress: boolean;
    fetch: FetchLike;
    logger: Logger;
    /** The files a dump written during this run carries (recording, breadcrumbs). */
    currentAttachments: () => Promise<BugSplatAttachment[]>;
    previousReplayDirectory: string | null;
    previousBreadcrumbsDirectory: string | null;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

const gzipAsync = promisify(gzip);

export async function listDumps(databasePath: string): Promise<Dump[]> {
    const dumps = new Map<string, Dump>();
    for (const directory of REPORT_DIRECTORIES) {
        const names = await fs.readdir(join(databasePath, directory)).catch(() => [] as string[]);
        for (const name of names) {
            const match = DUMP_NAME.exec(name);
            if (!match) {
                continue;
            }
            const path = join(databasePath, directory, name);
            const stat = await fs.stat(path).catch(() => null);
            if (stat?.isFile()) {
                dumps.set(match[1].toLowerCase(), {
                    id: match[1].toLowerCase(),
                    path,
                    mtimeMs: stat.mtimeMs,
                });
            }
        }
    }
    return [...dumps.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The URL Crashpad posts to: the submit URL plus product, version and client id. */
export function uploadUrl(submitUrl: string, parameters: Record<string, string>): string {
    const query = new URLSearchParams();
    for (const [field, key] of [
        ['product', 'prod'],
        ['version', 'ver'],
        ['guid', 'guid'],
    ]) {
        if (parameters[key] !== undefined) {
            query.append(field, parameters[key]);
        }
    }
    const text = query.toString();
    return text ? `${submitUrl}${submitUrl.includes('?') ? '&' : '?'}${text}` : submitUrl;
}

export function buildUploadForm(
    parameters: Record<string, string>,
    dump: { id: string; data: Uint8Array },
    attachments: readonly BugSplatAttachment[],
): FormData {
    const form = new FormData();
    for (const [key, value] of Object.entries(parameters)) {
        form.append(key, value);
    }
    form.append(
        'upload_file_minidump',
        new Blob([dump.data], { type: 'application/octet-stream' }),
        `${dump.id}.dmp`,
    );
    for (const attachment of attachments) {
        form.append(
            attachment.filename,
            new Blob([attachment.data as Uint8Array], { type: 'application/octet-stream' }),
            attachment.filename,
        );
    }
    return form;
}

export class NativeUploader {
    readonly launchedAt: number;
    private state: UploadState = { version: 1, reports: {} };
    private loaded: Promise<void>;
    private readonly busy = new Set<string>();
    private readonly attempted = new Set<string>();
    private chain: Promise<unknown> = Promise.resolve();
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(private readonly deps: NativeUploaderDeps) {
        this.now = deps.now ?? Date.now;
        this.sleep =
            deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()));
        this.launchedAt = this.now();
        this.loaded = this.load();
    }

    /** Send dumps left by earlier runs. Resolves how many were sent. */
    async uploadEarlierDumps(): Promise<number> {
        await this.loaded;
        const candidates = (await listDumps(this.deps.databasePath)).filter(
            (dump) => dump.mtimeMs < this.launchedAt && this.isPending(dump.id),
        );
        let sent = 0;
        let tried = 0;
        for (const dump of candidates) {
            if (this.now() - dump.mtimeMs > NATIVE_UPLOAD_LIMITS.maxAgeMs) {
                await this.mark(dump.id, 'skipped');
                continue;
            }
            if (tried >= NATIVE_UPLOAD_LIMITS.maxPerLaunch) {
                break;
            }
            tried += 1;
            const replay = this.deps.previousReplayDirectory
                ? await readReplayDirectory(this.deps.previousReplayDirectory, {
                      newestBetween: [
                          dump.mtimeMs - NATIVE_UPLOAD_LIMITS.pairWindowMs,
                          dump.mtimeMs + 5_000,
                      ],
                  })
                : [];
            // Breadcrumbs can be quiet for longer than the recording's pairing window, so they
            // pair by session instead: the run that wrote them started before the dump.
            const breadcrumbs = this.deps.previousBreadcrumbsDirectory
                ? await readBreadcrumbDirectory(this.deps.previousBreadcrumbsDirectory, {
                      until: dump.mtimeMs + NATIVE_UPLOAD_LIMITS.settleMs,
                  })
                : [];
            if (await this.enqueue(dump, async () => [...replay, ...breadcrumbs])) {
                sent += 1;
            }
        }
        await this.prune();
        return sent;
    }

    /** Send dumps written during this run as they appear, for processes whose exit Electron doesn't report. */
    watch(): () => void {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let watcher: FSWatcher | null = null;
        try {
            watcher = watchFiles(this.deps.databasePath, { recursive: true }, (_event, name) => {
                const path = String(name ?? '');
                if (!path.endsWith('.dmp') || path.split(/[\\/]/)[0] === 'new') {
                    return;
                }
                clearTimeout(timer);
                timer = setTimeout(
                    () => void this.uploadNewDumps().catch(() => undefined),
                    NATIVE_UPLOAD_LIMITS.settleMs,
                );
            });
            watcher.on('error', () => watcher?.close());
            watcher.unref();
        } catch (error) {
            this.deps.logger.warn('cannot watch for new crash dumps', error);
        }
        return () => {
            clearTimeout(timer);
            watcher?.close();
        };
    }

    private async uploadNewDumps(): Promise<void> {
        await this.loaded;
        const dumps = (await listDumps(this.deps.databasePath)).filter(
            (dump) =>
                dump.mtimeMs >= this.launchedAt &&
                this.isPending(dump.id) &&
                !this.busy.has(dump.id),
        );
        for (const dump of dumps) {
            await this.enqueue(dump, this.deps.currentAttachments);
        }
    }

    /** A child process went away: send its dump, if one appears, with the current recording. */
    async onProcessGone(): Promise<number> {
        await this.loaded;
        const since = Math.max(this.launchedAt, this.now() - 5_000);
        const deadline = this.now() + NATIVE_UPLOAD_LIMITS.processGoneWaitMs;
        let sent = 0;
        while (this.now() < deadline) {
            const dumps = (await listDumps(this.deps.databasePath)).filter(
                (dump) =>
                    dump.mtimeMs >= since && this.isPending(dump.id) && !this.busy.has(dump.id),
            );
            const ready = dumps.filter(
                (dump) => this.now() - dump.mtimeMs >= NATIVE_UPLOAD_LIMITS.settleMs,
            );
            for (const dump of ready) {
                if (await this.enqueue(dump, this.deps.currentAttachments)) {
                    sent += 1;
                }
            }
            if (
                ready.some((dump) => this.attempted.has(dump.id)) &&
                dumps.length === ready.length
            ) {
                return sent;
            }
            await this.sleep(500);
        }
        if (!sent) {
            this.deps.logger.log(
                `no crash dump written since ${new Date(since).toISOString()} to send`,
            );
        }
        return sent;
    }

    private isPending(id: string): boolean {
        const report = this.state.reports[id];
        return !this.attempted.has(id) && (!report || report.status === 'trying');
    }

    private enqueue(
        dump: Dump,
        attachments: () => Promise<BugSplatAttachment[]>,
    ): Promise<boolean> {
        if (this.busy.has(dump.id)) {
            return Promise.resolve(false);
        }
        this.busy.add(dump.id);
        const run = this.chain.then(() => this.upload(dump, attachments));
        this.chain = run.catch(() => undefined);
        return run.finally(() => this.busy.delete(dump.id));
    }

    private async upload(dump: Dump, files: () => Promise<BugSplatAttachment[]>): Promise<boolean> {
        if (!this.isPending(dump.id)) {
            return false;
        }
        const data = await fs.readFile(dump.path).catch(() => null);
        const info = data ? readMinidumpUploadInfo(new Uint8Array(data)) : null;
        if (!data || !info) {
            if (this.now() - dump.mtimeMs > 60_000) {
                this.deps.logger.warn(`skipping an unreadable crash dump: ${basename(dump.path)}`);
                await this.mark(dump.id, 'skipped');
            }
            return false;
        }
        const runs = (this.state.reports[dump.id]?.runs ?? 0) + 1;
        if (runs > NATIVE_UPLOAD_LIMITS.maxRuns) {
            this.attempted.add(dump.id);
            await this.mark(dump.id, 'skipped');
            return false;
        }
        this.attempted.add(dump.id);
        await this.mark(dump.id, 'trying', runs);
        const attachments = await files().catch(() => [] as BugSplatAttachment[]);
        const form = buildUploadForm(
            info.parameters,
            { id: dump.id, data: new Uint8Array(data) },
            attachments,
        );
        const encoded = new Response(form);
        const contentType = encoded.headers.get('content-type') ?? 'multipart/form-data';
        let body = new Uint8Array(await encoded.arrayBuffer());
        const headers: Record<string, string> = { 'content-type': contentType };
        if (this.deps.compress) {
            body = new Uint8Array(await gzipAsync(body));
            headers['content-encoding'] = 'gzip';
        }
        const url = uploadUrl(this.deps.submitUrl, info.parameters);
        const delays = [0, ...NATIVE_UPLOAD_LIMITS.retryDelaysMs];
        for (const delay of delays) {
            if (delay) {
                await this.sleep(delay);
            }
            try {
                const response = await this.deps.fetch(url, { method: 'POST', headers, body });
                if (response.ok) {
                    await this.mark(dump.id, 'sent', runs);
                    return true;
                }
                if (response.status >= 400 && response.status < 500 && response.status !== 429) {
                    this.deps.logger.warn(
                        `the crash dump ${dump.id} was rejected (HTTP ${response.status}); it will not be sent again`,
                    );
                    await this.mark(dump.id, 'skipped', runs);
                    return false;
                }
            } catch (error) {
                this.deps.logger.warn(`failed to send crash dump ${dump.id}`, error);
            }
        }
        this.deps.logger.warn(
            `crash dump ${dump.id} was not sent; it will be retried at the next launch`,
        );
        return false;
    }

    private async load(): Promise<void> {
        try {
            const parsed = JSON.parse(
                await fs.readFile(this.deps.statePath, 'utf8'),
            ) as UploadState;
            if (parsed?.version === 1 && parsed.reports && typeof parsed.reports === 'object') {
                this.state = parsed;
            }
        } catch {
            return;
        }
    }

    private async mark(id: string, status: ReportState['status'], runs = 0): Promise<void> {
        this.state.reports[id] = { status, runs, at: this.now() };
        await this.save();
    }

    private async prune(): Promise<void> {
        const present = new Set((await listDumps(this.deps.databasePath)).map((dump) => dump.id));
        let changed = false;
        for (const [id, report] of Object.entries(this.state.reports)) {
            if (!present.has(id) && this.now() - report.at > NATIVE_UPLOAD_LIMITS.maxAgeMs) {
                delete this.state.reports[id];
                changed = true;
            }
        }
        if (changed) {
            await this.save();
        }
    }

    private async save(): Promise<void> {
        const temporary = `${this.deps.statePath}.${process.pid}.tmp`;
        try {
            await fs.mkdir(dirname(this.deps.statePath), { recursive: true });
            await fs.writeFile(temporary, JSON.stringify(this.state));
            await fs.rename(temporary, this.deps.statePath);
        } catch (error) {
            this.deps.logger.warn('cannot record which crash dumps were sent', error);
        }
    }
}
