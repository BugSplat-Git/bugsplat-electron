import type { BugSplatAttachment } from 'bugsplat';
import { randomUUID } from 'node:crypto';
import { promises as fs, watch as watchFiles, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { Logger } from '../shared/logger';
import {
    BREADCRUMBS_FILE,
    journalSessionTime,
    readBreadcrumbDirectory,
} from './breadcrumb-journal';
import { readMinidumpUploadInfo } from './minidump';
import { MAIN_CRASH_KEY, RUN_CRASH_KEY } from './native';
import type { FetchLike } from './options';
import { REPLAY_FILE, readReplayDirectory } from './replay-ring';
import { isRunId } from './runs';

export const NATIVE_UPLOAD_LIMITS = {
    /** Dumps from earlier runs sent per launch, newest first; the rest wait for the next launch. */
    maxPerLaunch: 5,
    /** Dumps older than this are never sent. */
    maxAgeMs: 7 * 24 * 60 * 60 * 1000,
    /** Tries per dump within one run, with these waits between them. */
    retryDelaysMs: [2_000, 10_000],
    /** Runs that may try a dump before it is given up. */
    maxRuns: 5,
    /** One upload attempt is abandoned after this long, so a stalled request frees the queue. */
    attemptTimeoutMs: 120_000,
    /** How long to look for the dump of a process that just went away. */
    processGoneWaitMs: 15_000,
    /** A dump written less than this long ago may still be in progress. */
    settleMs: 1_000,
    /**
     * A child process's dump left for a later launch carries its run's recording only when the
     * newest screenshot is no later than this after the dump. A later one means the run went on
     * recording, and the screenshots no longer show the crash.
     */
    recordingSlackMs: 5_000,
    /**
     * Dumps of this run whose files are held in memory because they couldn't be kept on disk
     * yet. A dump past this waits for a later launch, which reads its run's directory.
     */
    heldSnapshots: 2,
    /** With `rateLimit`, as Crashpad does: no upload within this long of the last attempt. */
    rateLimitIntervalMs: 60 * 60 * 1000,
    /** Wait after the app is ready before sending dumps from earlier runs. */
    startupDelayMs: 3_000,
    /**
     * A claim on a dump older than this was left by a process that died while sending it. Only
     * for a claim whose run is over: one held by a run that is still going is never taken over.
     */
    claimStaleMs: 10 * 60 * 1000,
    /** The same for the lock on the state file, left by a process that died while saving. */
    stateLockStaleMs: 10_000,
} as const;

/** Crashpad keeps reports here (`new/` holds dumps still being written). */
const REPORT_DIRECTORIES = ['pending', 'completed', 'reports'];
const DUMP_NAME = /^([0-9a-f-]{36})\.dmp$/i;

export interface Dump {
    id: string;
    path: string;
    mtimeMs: number;
    /** Crashpad's `process_type` (`browser` for the main process), once the dump was read. */
    processType?: string;
    /**
     * When it was written, on its run's session clock: kept by the run for a dump it saw and
     * couldn't keep the files of, so a later launch doesn't go by the wall clock.
     */
    untilSessionMs?: number;
}

interface ReportState {
    status: 'sent' | 'skipped' | 'trying';
    runs: number;
    at: number;
}

interface UploadState {
    version: 1;
    reports: Record<string, ReportState>;
    /** When an upload was last attempted, for `rateLimit`. */
    lastAttemptAt?: number;
}

export interface NativeUploaderDeps {
    databasePath: string;
    statePath: string;
    submitUrl: string;
    compress: boolean;
    /** `native.rateLimit`: the throttle Crashpad would apply, now that the SDK uploads. */
    rateLimit?: boolean;
    fetch: FetchLike;
    logger: Logger;
    /**
     * The files a dump this run wrote carries: the recording as it is now, and the breadcrumbs
     * up to `untilSessionMs`, when the dump was written on the session clock.
     */
    currentAttachments: (untilSessionMs: number) => Promise<BugSplatAttachment[]>;
    /** The session clock, which screenshots and breadcrumbs are stamped with. */
    sessionNow: () => number;
    /** This run's id, which the dumps it writes carry in the `bugsplat.run` crash key. */
    runId: string;
    /** Whether another run is still going: its dumps are left to it. */
    isRunLive: (runId: string) => boolean;
    /**
     * The files a dump written by a run that is over carries, from that run's directory. Rejects
     * when they can't be read now, so the run is kept and a later pass tries again.
     */
    runAttachments: (runId: string, dump: Dump) => Promise<BugSplatAttachment[]>;
    /**
     * Which files dumps carry under the current settings. Files kept for a dump at an earlier
     * launch are sent only if the app still turns their feature on. Default: both.
     */
    carries?: { replay: boolean; breadcrumbs: boolean };
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

const gzipAsync = promisify(gzip);

/** A recovery lock left this long was left by a process that died while taking over a lock. */
const RECOVERY_STALE_MS = 10_000;

function running(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** Who takes a lock: the run it is for, and how to tell whether a run is still going. */
interface LockOwner {
    runId: string;
    isRunLive: (runId: string) => boolean;
}

/**
 * Whether the lock at `path` can be taken over. Never while the run that took it is going,
 * however long ago that was: a holder that only stalled goes on from where it was, and must
 * find the lock still its own when it saves, sends or releases. Once that run is over, or for a
 * lock that names no run: when its process is gone, or it was taken longer than `staleMs` ago.
 */
async function isStale(path: string, staleMs: number, owner: LockOwner): Promise<boolean> {
    const stat = await fs.stat(path).catch(() => null);
    if (!stat) {
        return true;
    }
    const [pid, , run] = (await fs.readFile(path, 'utf8').catch(() => '')).split(' ');
    if (isRunId(run) && owner.isRunLive(run)) {
        return false;
    }
    const holder = Number(pid);
    const alive = !Number.isInteger(holder) || holder <= 0 || running(holder);
    return !alive || Date.now() - stat.mtimeMs >= staleMs;
}

/**
 * Create `path` holding `token`, unless it exists. The token is written to a file of its own,
 * which is then linked to `path`: the lock is never there without its token. One caught half
 * written would name no run, and could be taken over while its holder is still going.
 */
async function create(path: string, token: string): Promise<boolean> {
    const written = `${path}.${process.pid}-${randomUUID()}.tmp`;
    try {
        await fs.writeFile(written, token, { flag: 'wx' });
        await fs.link(written, path);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
        }
        if (!(await fs.stat(written).catch(() => null))) {
            throw error;
        }
        // The token was written and could not be linked: on to a file system without links.
    } finally {
        await fs.rm(written, { force: true }).catch(() => undefined);
    }
    try {
        await fs.writeFile(path, token, { flag: 'wx' });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
        }
        throw error;
    }
    // Written in place, so it may have been taken over half written: only if it is still ours.
    return (await fs.readFile(path, 'utf8').catch(() => null)) === token;
}

/** Remove `path` if it still holds `token`, so a lock someone else took over is left alone. */
async function removeOwn(path: string, token: string): Promise<void> {
    if ((await fs.readFile(path, 'utf8').catch(() => null)) === token) {
        await fs.rm(path, { force: true }).catch(() => undefined);
    }
}

/** Releases a lock. `held()` says whether it is still this holder's, and not taken over. */
type Lock = (() => Promise<void>) & { held: () => Promise<boolean> };

/**
 * Create `path` exclusively, so only one process (another instance of the app may share the
 * crash database) holds it. One that `isStale()` is taken over, after `displace` is called with
 * what that lock held. Resolves a function that releases it, or null when someone else holds
 * it.
 */
async function tryLock(
    path: string,
    staleMs: number,
    owner: LockOwner,
    displace?: (previous: string) => Promise<void>,
): Promise<Lock | null> {
    await fs.mkdir(dirname(path), { recursive: true });
    const token = `${process.pid} ${randomUUID()} ${owner.runId}`;
    const release: Lock = Object.assign(() => removeOwn(path, token), {
        held: async () => (await fs.readFile(path, 'utf8').catch(() => null)) === token,
    });
    if (await create(path, token)) {
        return release;
    }
    if (!(await isStale(path, staleMs, owner))) {
        return null;
    }
    // One process at a time takes over a stale lock, and checks again first: another may
    // already have replaced it with a live one.
    const recovery = `${path}.recovery`;
    if (!(await create(recovery, token))) {
        if (await isStale(recovery, RECOVERY_STALE_MS, owner)) {
            await fs.rm(recovery, { force: true }).catch(() => undefined);
        }
        return null;
    }
    try {
        if (!(await isStale(path, staleMs, owner))) {
            return null;
        }
        await displace?.(await fs.readFile(path, 'utf8').catch(() => ''));
        await fs.rm(path, { force: true });
        return (await create(path, token)) ? release : null;
    } finally {
        await removeOwn(recovery, token);
    }
}

function parseState(text: string): UploadState | null {
    try {
        const parsed = JSON.parse(text) as UploadState;
        return parsed?.version === 1 && parsed.reports && typeof parsed.reports === 'object'
            ? parsed
            : null;
    } catch {
        return null;
    }
}

export async function listDumps(databasePath: string): Promise<Dump[]> {
    const dumps = new Map<string, Dump>();
    for (const directory of REPORT_DIRECTORIES) {
        // A missing directory has no dumps; any other error is thrown, so no pass mistakes an
        // unreadable directory for an empty one and removes recordings its dumps still need.
        const names = await fs
            .readdir(join(databasePath, directory))
            .catch((error: NodeJS.ErrnoException) => {
                if (error?.code === 'ENOENT') {
                    return [] as string[];
                }
                throw error;
            });
        for (const name of names) {
            const match = DUMP_NAME.exec(name);
            if (!match) {
                continue;
            }
            const path = join(databasePath, directory, name);
            // Gone since the listing: skip it. Any other error is thrown, as for the listing.
            const stat = await fs.stat(path).catch((error: NodeJS.ErrnoException) => {
                if (error?.code === 'ENOENT') {
                    return null;
                }
                throw error;
            });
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

/**
 * What a dump written by a run that is over carries, from that run's directories: its recording,
 * and its breadcrumbs. A main-process dump ends its run and takes all of them. A child process's
 * dump takes the breadcrumbs up to it, and the recording only if the run stopped recording
 * about then, so it doesn't carry what followed. Rejects when a file can't be read.
 */
export async function readRunAttachments(
    directories: { replay?: string; breadcrumbs?: string },
    runId: string,
    dump: Dump,
): Promise<BugSplatAttachment[]> {
    const main = dump.processType === 'browser';
    const until = main ? undefined : dump.mtimeMs + NATIVE_UPLOAD_LIMITS.settleMs;
    // The time the run kept for the dump is on its session clock already.
    const kept = main ? undefined : dump.untilSessionMs;
    // Screenshots are stamped on the run's session clock. Its journal, when it kept one, says
    // what the wall clock read then; without one the two clocks are taken to agree.
    const untilSessionMs =
        kept ??
        (until === undefined || !directories.replay
            ? undefined
            : directories.breadcrumbs
              ? await journalSessionTime(directories.breadcrumbs, until, true)
              : until);
    return [
        ...(directories.replay
            ? await readReplayDirectory(directories.replay, {
                  runId,
                  newestBefore:
                      untilSessionMs === undefined
                          ? undefined
                          : untilSessionMs + NATIVE_UPLOAD_LIMITS.recordingSlackMs,
                  throwOnReadError: true,
              })
            : []),
        ...(directories.breadcrumbs
            ? await readBreadcrumbDirectory(directories.breadcrumbs, {
                  ...(kept === undefined ? { until } : { untilSessionMs: kept }),
                  throwOnReadError: true,
              })
            : []),
    ];
}

export class NativeUploader {
    readonly launchedAt: number;
    private state: UploadState = { version: 1, reports: {} };
    private loaded: Promise<void>;
    private readonly busy = new Set<string>();
    private readonly attempted = new Set<string>();
    /** The run each dump was written by (`null`: none named), read once per dump. */
    private readonly runIds = new Map<string, string | null>();
    private readonly processTypes = new Map<string, string>();
    private waiting = 0;
    /** Dumps whose final state is not on disk yet: their recordings are kept until it is. */
    private readonly unsaved = new Set<string>();
    /** The claims this instance holds on dumps, each until `releaseClaim()`. */
    private readonly claims = new Map<string, Lock>();
    private retrySave: ReturnType<typeof setTimeout> | undefined;
    /** Dumps a process-gone notification has already waited for. */
    private readonly goneDumps = new Set<string>();
    /** Dumps of this run held back because their files couldn't be kept: the run stays. */
    private readonly withheld = new Set<string>();
    /**
     * What each of those carried when the run first saw it, held until it is kept: a later pass
     * keeps that, never what the run has recorded since. `null` for one past `heldSnapshots`.
     */
    private readonly held = new Map<string, BugSplatAttachment[] | null>();
    /** Entries pruned this run: never brought back from another instance's copy. */
    private readonly pruned = new Set<string>();
    private chain: Promise<unknown> = Promise.resolve();
    private saving: Promise<void> = Promise.resolve();
    private prepared: Promise<void> = Promise.resolve();
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(private readonly deps: NativeUploaderDeps) {
        this.now = deps.now ?? Date.now;
        this.sleep =
            deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()));
        this.launchedAt = this.now();
        this.loaded = this.load();
        // Each pass awaits it through ready(); a failed read is not an unhandled rejection.
        this.loaded.catch(() => undefined);
    }

    /**
     * The saved state, read before anything is kept or sent. A read that failed is tried again
     * by the next pass; until one succeeds every pass rejects, so nothing is sent twice.
     */
    private ready(): Promise<void> {
        const loaded = this.loaded.catch(() => this.load());
        loaded.catch(() => undefined);
        this.loaded = loaded;
        return loaded;
    }

    private earlierDumps(): Promise<Dump[]> {
        return listDumps(this.deps.databasePath).then((dumps) =>
            dumps.filter((dump) => dump.mtimeMs < this.launchedAt && this.isPending(dump.id)),
        );
    }

    /**
     * Keep the recording and breadcrumbs of the run that wrote each dump left by an earlier run, until that dump
     * is sent, whichever launch sends it. Call it at startup, without waiting for the network or
     * for `uploadEarlierDumps()`.
     */
    async keepEarlierReplays(): Promise<boolean> {
        await this.ready();
        // Dumps past maxAgeMs are never sent, so their recordings aren't kept.
        const dumps = (await this.earlierDumps()).filter(
            (dump) => this.now() - dump.mtimeMs <= NATIVE_UPLOAD_LIMITS.maxAgeMs,
        );
        return (await this.take(dumps)).complete;
    }

    /** Send dumps left by earlier runs. Resolves how many were sent. */
    async uploadEarlierDumps(): Promise<number> {
        await this.keepEarlierReplays();
        const candidates = await this.earlierDumps();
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
            if (!(await this.takeable([dump])).length) {
                continue;
            }
            tried += 1;
            if (await this.enqueue(dump)) {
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
        const scan = (): void => {
            clearTimeout(timer);
            timer = setTimeout(
                () => void this.uploadNewDumps().catch(() => undefined),
                NATIVE_UPLOAD_LIMITS.settleMs,
            );
        };
        try {
            watcher = watchFiles(this.deps.databasePath, { recursive: true }, (_event, name) => {
                const path = String(name ?? '');
                if (!path.endsWith('.dmp') || path.split(/[\\/]/)[0] === 'new') {
                    return;
                }
                scan();
            });
            watcher.on('error', () => watcher?.close());
            watcher.unref();
        } catch (error) {
            this.deps.logger.warn('cannot watch for new crash dumps', error);
        }
        // A dump written this run before the watcher started raises no event.
        scan();
        return () => {
            clearTimeout(timer);
            watcher?.close();
        };
    }

    private async uploadNewDumps(): Promise<void> {
        await this.ready();
        const dumps: Dump[] = [];
        for (const dump of await listDumps(this.deps.databasePath)) {
            if (!this.isPending(dump.id) || this.busy.has(dump.id)) {
                continue;
            }
            // Written this run: after launch, or named by this run's id (the wall clock may
            // have gone back since launch).
            if (dump.mtimeMs >= this.launchedAt || (await this.runOf(dump)) === 'self') {
                dumps.push(dump);
            }
        }
        for (const dump of await this.takeable(dumps)) {
            await this.enqueue(dump);
        }
    }

    /** A child process went away: send its dump, if one appears, with the current recording. */
    async onProcessGone(): Promise<number> {
        this.waiting += 1;
        try {
            return await this.sendGoneProcessDump();
        } finally {
            this.waiting -= 1;
        }
    }

    /**
     * Whether a child process went away and its dump has not been kept with its recording yet:
     * a run that quits now must leave its directory for a later launch to take it from.
     */
    get preserving(): boolean {
        return this.waiting > 0 || this.withheld.size > 0;
    }

    private async sendGoneProcessDump(): Promise<number> {
        await this.ready();
        const since = Math.max(this.launchedAt, this.now() - 5_000);
        const deadline = this.now() + NATIVE_UPLOAD_LIMITS.processGoneWaitMs;
        let sent = 0;
        while (this.now() < deadline) {
            const dumps: Dump[] = [];
            for (const dump of await listDumps(this.deps.databasePath)) {
                if (!this.isPending(dump.id) || this.busy.has(dump.id)) {
                    continue;
                }
                const run = await this.runOf(dump);
                // A dump of this run that looks older than the launch was written after the
                // wall clock went back.
                const recent =
                    dump.mtimeMs >= since || (dump.mtimeMs < this.launchedAt && run === 'self');
                if (recent && run !== 'live') {
                    dumps.push(dump);
                }
            }
            const ready = await this.takeable(
                dumps.filter((dump) => this.now() - dump.mtimeMs >= NATIVE_UPLOAD_LIMITS.settleMs),
            );
            for (const dump of ready) {
                if (await this.enqueue(dump)) {
                    sent += 1;
                }
            }
            // Each gone process waits for a dump of its own: two that went away together don't
            // both stop at the first dump while the other's is still being written.
            const own = ready.find(
                (dump) => this.attempted.has(dump.id) && !this.goneDumps.has(dump.id),
            );
            if (own && dumps.length === ready.length) {
                this.goneDumps.add(own.id);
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

    /**
     * The run that wrote a dump, from its `bugsplat.run` crash key: this one (`'self'`), another
     * that is still going (`'live'`), the id of one that is over, `null` when the dump names no
     * run (written without the key, or not a complete minidump), or `undefined` when it can't be
     * read now.
     */
    private async runOf(dump: Dump): Promise<'self' | 'live' | string | null | undefined> {
        let runId = this.runIds.get(dump.id);
        if (runId === undefined) {
            const data = await fs.readFile(dump.path).catch(() => null);
            if (!data) {
                return undefined;
            }
            const info = readMinidumpUploadInfo(new Uint8Array(data));
            runId = info?.parameters[RUN_CRASH_KEY] ?? null;
            if (info) {
                this.runIds.set(dump.id, runId);
                // Where Electron names no type, the dump is the main process's when it is of
                // the process its run named as main in the SDK's own key.
                const type =
                    info.parameters.process_type ??
                    info.parameters.ptype ??
                    (info.processId !== undefined &&
                    String(info.processId) === info.parameters[MAIN_CRASH_KEY]
                        ? 'browser'
                        : undefined);
                if (type !== undefined) {
                    this.processTypes.set(dump.id, type);
                }
            }
        }
        if (runId === null) {
            return null;
        }
        if (runId === this.deps.runId) {
            return 'self';
        }
        return this.deps.isRunLive(runId) ? 'live' : runId;
    }

    /**
     * The dumps this instance may send now, each with the recording of the run that wrote it
     * kept first: this run's as it is now, or what a run that is over left in its directory.
     * Dumps of another instance that is still running are left to it, and a dump that names no
     * run carries no recording, as it can't be told whose it is.
     */
    private async takeable(dumps: readonly Dump[]): Promise<Dump[]> {
        return (await this.take(dumps)).dumps;
    }

    /**
     * `takeable()`, plus whether every dump's run was read and every earlier run's recording
     * kept. A dump whose earlier recording couldn't be read or kept is withheld, and its run
     * directory stays, so a later pass sends it with its recording rather than without. Each
     * pass keeps its own result, so passes that overlap never report each other's failures.
     */
    private async take(dumps: readonly Dump[]): Promise<{ dumps: Dump[]; complete: boolean }> {
        let complete = true;
        const mine: Dump[] = [];
        const earlier: Array<{ dump: Dump; runId: string }> = [];
        const result: Dump[] = [];
        for (const dump of dumps) {
            const run = await this.runOf(dump);
            if (run === undefined) {
                // Its run is unknown for now, so no run may be removed yet.
                complete = false;
                continue;
            }
            if (run === 'live') {
                continue;
            }
            if (run === 'self') {
                mine.push(dump);
                continue;
            }
            if (run !== null) {
                earlier.push({
                    dump: { ...dump, processType: this.processTypes.get(dump.id) },
                    runId: run,
                });
                continue;
            }
            result.push(dump);
        }
        // This run's dumps go only once their files are kept; one that couldn't be is held
        // back for another pass, and the run directory stays at quit for a later launch.
        const failed = await this.keepCurrentReplay(mine);
        for (const dump of mine) {
            if (failed.has(dump.id)) {
                this.withheld.add(dump.id);
            } else {
                this.withheld.delete(dump.id);
                result.push(dump);
            }
        }
        if (earlier.length) {
            await this.preparing(async () => {
                for (const { dump, runId } of earlier) {
                    if (await this.keptReplay(dump.id)) {
                        result.push(dump);
                        continue;
                    }
                    let recording: BugSplatAttachment[];
                    try {
                        recording = await this.deps.runAttachments(runId, {
                            ...dump,
                            untilSessionMs: await this.keptCutoff(dump.id),
                        });
                    } catch (error) {
                        complete = false;
                        this.deps.logger.warn(
                            `cannot read the files for crash dump ${dump.id}`,
                            error,
                        );
                        continue;
                    }
                    if (await this.keepReplay(dump.id, recording)) {
                        result.push(dump);
                    } else {
                        complete = false;
                    }
                }
            });
        }
        return { dumps: result, complete };
    }

    /**
     * Save the recording as it is now for each dump in the batch, before any of them waits
     * behind an upload while later activity replaces it. The files are taken once per dump:
     * when they can't be kept, a later pass keeps the same ones, not what the run recorded since.
     */
    private async keepCurrentReplay(dumps: readonly Dump[]): Promise<Set<string>> {
        const failed = new Set<string>();
        await this.preparing(async () => {
            const fresh: Dump[] = [];
            for (const dump of dumps) {
                if (!(await this.keptReplay(dump.id))) {
                    fresh.push(dump);
                }
            }
            for (const dump of fresh) {
                const held = this.held.get(dump.id);
                if (held !== undefined) {
                    // Seen on an earlier pass: the files held for it, or (too many to hold)
                    // none, and a later launch reads the run's directory.
                    if (held && (await this.keepReplay(dump.id, held))) {
                        this.held.delete(dump.id);
                    } else {
                        failed.add(dump.id);
                    }
                    continue;
                }
                // When the dump was written, on the session clock: now, less its age. Worked
                // out this once, so a later change of the wall clock can't move it.
                const untilSessionMs =
                    this.deps.sessionNow() -
                    Math.max(0, this.now() - dump.mtimeMs - NATIVE_UPLOAD_LIMITS.settleMs);
                let recording: BugSplatAttachment[] | null = null;
                try {
                    recording = await this.deps.currentAttachments(untilSessionMs);
                } catch (error) {
                    // Not taken for a dump that has no files: it would be sent without them.
                    this.deps.logger.warn(`cannot read the files for crash dump ${dump.id}`, error);
                }
                if (recording && (await this.keepReplay(dump.id, recording))) {
                    continue;
                }
                // Held back, with its time kept for a launch that reads the run's directory.
                failed.add(dump.id);
                const holding = [...this.held.values()].filter(Boolean).length;
                this.held.set(
                    dump.id,
                    holding < NATIVE_UPLOAD_LIMITS.heldSnapshots ? recording : null,
                );
                await this.keepCutoff(dump.id, untilSessionMs);
            }
        });
        return failed;
    }

    /** Where runs keep the time of a dump whose files they couldn't keep. */
    private get cutoffRoot(): string {
        return join(dirname(this.deps.statePath), 'native-upload-cutoffs');
    }

    private cutoffPath(id: string): string {
        return join(this.cutoffRoot, id);
    }

    /**
     * Keep when a dump of this run was written, on the session clock, for a later launch: if
     * the run ends before the dump's files are kept, that launch reads them from the run's
     * directory up to this time, whatever the wall clock did in between.
     */
    private async keepCutoff(id: string, untilSessionMs: number): Promise<void> {
        try {
            await fs.mkdir(this.cutoffRoot, { recursive: true, mode: 0o700 });
            await fs.writeFile(this.cutoffPath(id), String(untilSessionMs), { mode: 0o600 });
        } catch (error) {
            // A later launch then goes by the dump's file time.
            this.deps.logger.warn(`cannot keep the time of crash dump ${id}`, error);
        }
    }

    /** The time its run kept for a dump, if any. Rejects when it is there and can't be read. */
    private async keptCutoff(id: string): Promise<number | undefined> {
        let text: string;
        try {
            text = await fs.readFile(this.cutoffPath(id), 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                return undefined;
            }
            throw error;
        }
        const untilSessionMs = Number(text);
        return text.trim() && Number.isFinite(untilSessionMs) ? untilSessionMs : undefined;
    }

    /**
     * Recordings are kept one batch at a time, so the watcher and onProcessGone() can't both
     * write a recording for the same dump; each kept recording is checked and written whole.
     */
    private preparing(task: () => Promise<void>): Promise<void> {
        const run = this.prepared.then(task);
        this.prepared = run.catch(() => undefined);
        return run;
    }

    private get replayRoot(): string {
        return join(dirname(this.deps.statePath), 'native-upload-replays');
    }

    private replayDirectory(id: string): string {
        return join(this.replayRoot, id);
    }

    /** Where recordings are written before they are moved into place. */
    private get replayStaging(): string {
        return `${this.replayRoot}.tmp`;
    }

    /**
     * Store a dump's recording once; later calls keep the first one. It is written whole to a
     * directory of its own and then renamed into place, so another instance sharing the crash
     * database never mixes its files with this one's: the first rename wins.
     */
    private async keepReplay(
        id: string,
        recording: readonly BugSplatAttachment[],
    ): Promise<boolean> {
        // Nothing to keep: the dump goes without a recording.
        if (!recording.length || (await this.keptReplay(id))) {
            return true;
        }
        const staging = join(this.replayStaging, `${id}.${process.pid}-${randomUUID()}`);
        try {
            // Owner-only, as in the run directory: screenshots and breadcrumbs stay private
            // to the user through the rename.
            await fs.mkdir(staging, { recursive: true, mode: 0o700 });
            for (const [index, attachment] of recording.entries()) {
                await fs.writeFile(join(staging, String(index)), attachment.data as Uint8Array, {
                    mode: 0o600,
                });
            }
            await fs.writeFile(
                join(staging, 'files.json'),
                JSON.stringify(recording.map((attachment) => attachment.filename)),
                { mode: 0o600 },
            );
            await fs.mkdir(this.replayRoot, { recursive: true, mode: 0o700 });
            await fs.rename(staging, this.replayDirectory(id)).catch(async (error: unknown) => {
                if (!(await this.keptReplay(id))) {
                    throw error;
                }
            });
            return true;
        } catch (error) {
            this.deps.logger.warn(`cannot keep the recording for crash dump ${id}`, error);
            return false;
        } finally {
            await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /** The recording kept for a dump, or null if none was kept or it can't be read now. */
    private keptReplay(id: string): Promise<BugSplatAttachment[] | null> {
        return this.readKeptReplay(id).catch(() => null);
    }

    /**
     * The recording kept for a dump, or null if none was kept. Rejects when one was kept but
     * a file of it can't be read now, so the caller can tell that from a dump that has none.
     */
    private async readKeptReplay(id: string): Promise<BugSplatAttachment[] | null> {
        const directory = this.replayDirectory(id);
        let listing: string;
        try {
            listing = await fs.readFile(join(directory, 'files.json'), 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                return null;
            }
            throw error;
        }
        let names: unknown;
        try {
            names = JSON.parse(listing);
        } catch {
            // Read, and not a list of files: there is nothing to wait for.
            return null;
        }
        if (!Array.isArray(names)) {
            return null;
        }
        const recording: BugSplatAttachment[] = [];
        for (const [index, filename] of names.entries()) {
            const data = await fs.readFile(join(directory, String(index)));
            recording.push({ filename: String(filename), data: new Uint8Array(data) });
        }
        return recording;
    }

    /** Remove what was kept for a dump: its files, and the time its run kept for it. */
    private async dropReplay(id: string): Promise<void> {
        await fs
            .rm(this.replayDirectory(id), { recursive: true, force: true })
            .catch(() => undefined);
        await fs.rm(this.cutoffPath(id), { force: true }).catch(() => undefined);
    }

    private enqueue(dump: Dump): Promise<boolean> {
        if (this.busy.has(dump.id)) {
            return Promise.resolve(false);
        }
        this.busy.add(dump.id);
        const run = this.chain.then(() => this.upload(dump));
        this.chain = run.catch(() => undefined);
        return run.finally(() => this.busy.delete(dump.id));
    }

    /** Upload a dump unless another instance is sending it or already has. */
    private async upload(dump: Dump): Promise<boolean> {
        if (!this.isPending(dump.id)) {
            return false;
        }
        const release = await tryLock(
            join(dirname(this.deps.statePath), 'native-upload-claims', dump.id),
            NATIVE_UPLOAD_LIMITS.claimStaleMs,
            this.deps,
        ).catch(() => null);
        if (!release) {
            return false;
        }
        this.claims.set(dump.id, release);
        try {
            try {
                // Another instance may have sent it since this one read the state.
                await this.merge();
            } catch {
                // Whether it was sent can't be told now: it waits for a later pass.
                return false;
            }
            return this.isPending(dump.id) ? await this.send(dump) : false;
        } finally {
            // A dump whose final state couldn't be saved stays claimed: on disk it still reads
            // as not sent, and another instance would send it again. write() gives the claim
            // up once the state is saved.
            if (!this.unsaved.has(dump.id)) {
                await this.releaseClaim(dump.id);
            }
        }
    }

    private async releaseClaim(id: string): Promise<void> {
        const release = this.claims.get(id);
        this.claims.delete(id);
        await release?.();
    }

    private async send(dump: Dump): Promise<boolean> {
        if (this.now() - dump.mtimeMs > NATIVE_UPLOAD_LIMITS.maxAgeMs) {
            await this.mark(dump.id, 'skipped');
            return false;
        }
        // A file that can't be read now (in use, too many open files) is tried again later;
        // only one that was read and is not a complete minidump is given up.
        const data = await fs.readFile(dump.path).catch(() => null);
        if (!data) {
            return false;
        }
        const info = readMinidumpUploadInfo(new Uint8Array(data));
        if (!info) {
            if (this.now() - dump.mtimeMs > 60_000) {
                this.deps.logger.warn(`skipping an unreadable crash dump: ${basename(dump.path)}`);
                await this.mark(dump.id, 'skipped');
            }
            return false;
        }
        // Read before the attempt is counted: files that were kept but can't be read now make
        // the dump wait for a later pass, with its kept copy, rather than go without them.
        let kept: BugSplatAttachment[] | null;
        try {
            kept = await this.readKeptReplay(dump.id);
        } catch (error) {
            this.deps.logger.warn(`cannot read the files kept for crash dump ${dump.id}`, error);
            return false;
        }
        const runs = (this.state.reports[dump.id]?.runs ?? 0) + 1;
        if (runs > NATIVE_UPLOAD_LIMITS.maxRuns) {
            this.attempted.add(dump.id);
            await this.mark(dump.id, 'skipped');
            return false;
        }
        this.attempted.add(dump.id);
        if (this.deps.rateLimit) {
            const reserved = await this.reserveAttempt();
            if (reserved === 'unknown') {
                // The shared state couldn't be read or written: try at a later launch.
                return false;
            }
            if (reserved === 'limited') {
                this.deps.logger.log(
                    `crash dump ${dump.id} was not sent: rateLimit allows one an hour`,
                );
                await this.mark(dump.id, 'skipped', runs - 1);
                return false;
            }
        } else {
            this.state.lastAttemptAt = this.now();
        }
        await this.mark(dump.id, 'trying', runs);
        const carries = this.deps.carries ?? { replay: true, breadcrumbs: true };
        // Kept at an earlier launch, maybe under other settings: only what is still on goes.
        const attachments = (kept ?? []).filter(
            (file) =>
                (file.filename !== REPLAY_FILE || carries.replay) &&
                (file.filename !== BREADCRUMBS_FILE || carries.breadcrumbs),
        );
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
        // rateLimit allows one attempt an hour, so no retries within this run.
        const delays = this.deps.rateLimit ? [0] : [0, ...NATIVE_UPLOAD_LIMITS.retryDelaysMs];
        for (const delay of delays) {
            if (delay) {
                await this.sleep(delay);
            }
            try {
                const response = await this.post(url, { method: 'POST', headers, body });
                if (response.ok) {
                    await this.mark(dump.id, 'sent', runs);
                    return true;
                }
                // 408 and 429 are transient: retry them like a server error.
                if (
                    response.status >= 400 &&
                    response.status < 500 &&
                    response.status !== 408 &&
                    response.status !== 429
                ) {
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

    /** One attempt, abandoned after attemptTimeoutMs even if the transport ignores the signal. */
    private async post(url: string, init: RequestInit): Promise<Response> {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(new Error(`no response within ${NATIVE_UPLOAD_LIMITS.attemptTimeoutMs} ms`));
            }, NATIVE_UPLOAD_LIMITS.attemptTimeoutMs);
        });
        try {
            return await Promise.race([
                this.deps.fetch(url, { ...init, signal: controller.signal }),
                timeout,
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    private async load(): Promise<void> {
        const parsed = await this.readState();
        if (parsed) {
            this.state = parsed;
        }
    }

    /**
     * The saved state, or null when there is none yet. Rejects when the file is there but can't
     * be read: taking it for empty would send dumps again and write over what it holds.
     */
    private async readState(): Promise<UploadState | null> {
        let text: string;
        try {
            text = await fs.readFile(this.deps.statePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                return null;
            }
            this.deps.logger.warn('cannot read which crash dumps were sent', error);
            throw error;
        }
        return parseState(text);
    }

    /**
     * Take in what another instance sharing the state file recorded: per dump, the newer entry
     * wins, and on a tie a final one (sent or skipped) beats `trying`, so a dump it sent stays
     * sent. Of two `trying` entries the one more runs have tried wins, whatever their times: the
     * wall clock may have gone back between launches, and the count must not.
     */
    private async merge(): Promise<void> {
        const disk = await this.readState();
        if (!disk) {
            return;
        }
        for (const [id, report] of Object.entries(disk.reports)) {
            const mine = this.state.reports[id];
            // A final state (sent, skipped) beats `trying` whatever the clocks say: a dump is
            // never tried again once one is recorded.
            const later =
                mine?.status === 'trying' && report.status === 'trying' && report.runs !== mine.runs
                    ? report.runs > mine.runs
                    : !!mine && report.at > mine.at;
            const newer =
                !mine ||
                (mine.status === 'trying' && report.status !== 'trying') ||
                (later && (mine.status === 'trying') === (report.status === 'trying'));
            if (!this.pruned.has(id) && newer) {
                this.state.reports[id] = report;
            }
        }
        if (
            disk.lastAttemptAt !== undefined &&
            (this.state.lastAttemptAt === undefined ||
                disk.lastAttemptAt > this.state.lastAttemptAt)
        ) {
            this.state.lastAttemptAt = disk.lastAttemptAt;
        }
    }

    private async mark(id: string, status: ReportState['status'], runs = 0): Promise<void> {
        this.state.reports[id] = { status, runs, at: this.now() };
        if (status !== 'trying') {
            // Its recording is dropped once the final state is on disk, not before.
            this.unsaved.add(id);
        }
        await this.save();
    }

    private async prune(): Promise<void> {
        const present = new Set((await listDumps(this.deps.databasePath)).map((dump) => dump.id));
        let changed = false;
        for (const [id, report] of Object.entries(this.state.reports)) {
            if (!present.has(id) && this.now() - report.at > NATIVE_UPLOAD_LIMITS.maxAgeMs) {
                delete this.state.reports[id];
                this.pruned.add(id);
                changed = true;
            }
        }
        if (changed) {
            await this.save();
        }
        // Staging directories a process left when it died while writing them.
        for (const name of await fs.readdir(this.replayStaging).catch(() => [] as string[])) {
            const path = join(this.replayStaging, name);
            const stat = await fs.stat(path).catch(() => null);
            if (stat && Date.now() - stat.mtimeMs > NATIVE_UPLOAD_LIMITS.claimStaleMs) {
                await fs.rm(path, { recursive: true, force: true }).catch(() => undefined);
            }
        }
        // Between this instance's own keeps, so none of them is under way.
        await this.preparing(() => this.dropLeftovers());
    }

    /**
     * Remove what was kept for dumps that are gone or have their final state. The dumps are
     * listed after what was kept: a dump is in the database before anything is kept for it, so
     * one that this or another instance writes meanwhile is never taken for gone.
     */
    private async dropLeftovers(): Promise<void> {
        const kept = new Set([
            ...(await fs.readdir(this.replayRoot).catch(() => [] as string[])),
            ...(await fs.readdir(this.cutoffRoot).catch(() => [] as string[])),
        ]);
        if (!kept.size) {
            return;
        }
        const present = new Set((await listDumps(this.deps.databasePath)).map((dump) => dump.id));
        for (const id of kept) {
            const report = this.state.reports[id];
            if (
                !this.unsaved.has(id) &&
                (!present.has(id) || (report && report.status !== 'trying'))
            ) {
                await this.dropReplay(id);
            }
        }
    }

    /** Saves run one at a time, so two never write the same temporary file. */
    private save(): Promise<void> {
        const run = this.saving.then(() => this.write());
        this.saving = run;
        return run;
    }

    /**
     * With `rateLimit`: check the hour since the last attempt and record this one in one step
     * under the state lock, so two instances sharing the database can't both upload within it.
     */
    private reserveAttempt(): Promise<'reserved' | 'limited' | 'unknown'> {
        const run = this.saving.then(async () => {
            let release: Lock | null = null;
            const temporary = `${this.deps.statePath}.${process.pid}.tmp`;
            try {
                while (!(release = await this.lockState())) {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                await this.merge();
                const last = this.state.lastAttemptAt;
                if (
                    last !== undefined &&
                    this.now() - last < NATIVE_UPLOAD_LIMITS.rateLimitIntervalMs
                ) {
                    return 'limited' as const;
                }
                this.state.lastAttemptAt = this.now();
                await fs.writeFile(temporary, JSON.stringify(this.state));
                await this.commit(temporary, release);
                return 'reserved' as const;
            } catch (error) {
                this.deps.logger.warn('cannot reserve a rate-limited upload attempt', error);
                return 'unknown' as const;
            } finally {
                await release?.();
            }
        });
        this.saving = run.then(() => undefined);
        return run;
    }

    /**
     * The lock every instance takes to save the state. It is taken over only once its holder's
     * run is over (see `isStale()`). A process can outlive its run for a moment, and a lock
     * that names no run goes by its age, so the last holder's temporary file is removed first:
     * the state it merged before that can't go in place once another instance has saved. See
     * `commit()`.
     */
    private lockState(): Promise<Lock | null> {
        return tryLock(
            `${this.deps.statePath}.lock`,
            NATIVE_UPLOAD_LIMITS.stateLockStaleMs,
            this.deps,
            async (previous) => {
                const pid = Number(previous.split(' ')[0]);
                if (Number.isInteger(pid) && pid > 0) {
                    await fs
                        .rm(`${this.deps.statePath}.${pid}.tmp`, { force: true })
                        .catch(() => undefined);
                }
            },
        );
    }

    /**
     * Put the state written to `temporary` in place, unless the lock was taken over meanwhile:
     * then another instance saves in this one's place. What this one merged is older than
     * that, and putting it in place would drop the entries and the attempt time the other one
     * recorded. It rejects instead, and the next save starts from a fresh merge.
     */
    private async commit(temporary: string, lock: Lock): Promise<void> {
        if (!(await lock.held())) {
            await fs.rm(temporary, { force: true }).catch(() => undefined);
            throw new Error('the lock on the state file was taken over while saving');
        }
        await fs.rename(temporary, this.deps.statePath);
    }

    /** Merge with the file and write it back, under a lock other instances respect. */
    private async write(): Promise<void> {
        const temporary = `${this.deps.statePath}.${process.pid}.tmp`;
        let release: Lock | null = null;
        try {
            // Never write unlocked: a lock its holder abandoned is taken over once stale.
            while (!(release = await this.lockState())) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            const saving = [...this.unsaved];
            await this.merge();
            await fs.writeFile(temporary, JSON.stringify(this.state));
            await this.commit(temporary, release);
            await release();
            release = null;
            for (const id of saving) {
                this.unsaved.delete(id);
                await this.dropReplay(id);
                await this.releaseClaim(id);
            }
        } catch (error) {
            this.deps.logger.warn('cannot record which crash dumps were sent', error);
            // Try again later, without sending anything again; the recording stays meanwhile.
            if (this.unsaved.size && !this.retrySave) {
                this.retrySave = setTimeout(() => {
                    this.retrySave = undefined;
                    void this.save();
                }, NATIVE_UPLOAD_LIMITS.retryDelaysMs.at(-1));
                this.retrySave.unref?.();
            }
        } finally {
            await release?.();
        }
    }
}
