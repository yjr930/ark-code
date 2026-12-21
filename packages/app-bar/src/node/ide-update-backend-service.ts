import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { injectable } from '@theia/core/shared/inversify';
import type {
    IdeCancelResult,
    IdeCandidate,
    IdeComponentSummary,
    IdeRestartResult,
    IdeUpdateCheckRequest,
    IdeUpdateCheckResult,
    IdeUpdateJob,
    IdeUpdateJobResult,
    IdeUpdateService,
    IdeUpdateStartRequest,
    IdeUpdateState
} from '../common/ide-update-api';

const NOT_INSTALLED_REASON = 'Ark Code updates require an installed release.';
const CHECK_TIMEOUT_MS = 60_000;
const JOB_START_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface CliResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

interface InstallInspection {
    prefix: string;
    registryPath: string;
    registry: Record<string, unknown> | null;
    installed: boolean;
    runningRoot: string | null;
    message?: string;
}

/**
 * Backend of the Ark Code IDE update dialog.
 *
 * The class reads the installed component registry and updater jobs with Node built-ins and runs the
 * installed CLI at `<prefix>/bin/arkcode.mjs` through `process.execPath`. It carries no Electron
 * dependency, so the same code runs in the browser backend and in an Electron main process.
 */
@injectable()
export class IdeUpdateBackendService implements IdeUpdateService {

    async getState(): Promise<IdeUpdateState> {
        try {
            const inspection = await this.inspectInstall();
            const { prefix, registry } = inspection;
            const version = await this.readRunningVersion();
            if (!inspection.installed) {
                return {
                    installed: false,
                    origin: 'source',
                    version,
                    releasePath: inspection.runningRoot ?? null,
                    installPrefix: null,
                    channel: null,
                    ide: this.emptyComponent(),
                    agentService: this.emptyComponent(),
                    pending: null,
                    job: null,
                    message: inspection.message ?? null
                };
            }
            const components = this.readComponents(registry);
            const ideEntry = components.ide;
            const pending = this.readPending(registry);
            const job = await this.readLatestIdeJob(prefix, pending);
            const releasePath = this.envText('ARKCODE_IDE_RELEASE') ?? ideEntry.current ?? inspection.runningRoot ?? null;
            return {
                installed: true,
                origin: 'installed',
                version,
                releasePath,
                installPrefix: prefix,
                channel: this.channelFor(version),
                ide: ideEntry,
                agentService: components.agentService,
                pending,
                job,
                message: inspection.message ?? null
            };
        } catch (error) {
            return {
                installed: false,
                origin: 'source',
                version: await this.readRunningVersion().catch(() => '0.0.0'),
                releasePath: this.resolveRunningRoot(),
                installPrefix: null,
                channel: null,
                ide: this.emptyComponent(),
                agentService: this.emptyComponent(),
                pending: null,
                job: null,
                message: this.describeError(error)
            };
        }
    }

    async checkForUpdate(request: IdeUpdateCheckRequest = {}): Promise<IdeUpdateCheckResult> {
        const inspection = await this.inspectInstall();
        const current = await this.readRunningVersion();
        if (!inspection.installed) {
            return { ok: false, current, reason: NOT_INSTALLED_REASON };
        }
        const cli = this.cliPath(inspection.prefix);
        if (!existsSync(cli)) {
            return { ok: false, current, reason: `The Ark Code CLI is missing at ${cli}.` };
        }
        const args = ['update', 'ide', '--check', '--json'];
        if (request.allowPrerelease !== false) {
            args.push('--allow-prerelease');
        }
        const result = await this.runCli(inspection.prefix, args, CHECK_TIMEOUT_MS);
        if (result.exitCode !== 0) {
            return {
                ok: false,
                current,
                reason: result.stderr.trim() || result.stdout.trim() || `arkcode exited with status ${result.exitCode}.`
            };
        }
        const parsed = this.parseJsonObject(result.stdout);
        if (!parsed) {
            return {
                ok: false,
                current,
                reason: result.stderr.trim() || result.stdout.trim() || 'arkcode printed no update check result.'
            };
        }
        if (parsed.installed === false) {
            return {
                ok: false,
                current,
                reason: this.text(parsed.reason) ?? NOT_INSTALLED_REASON
            };
        }
        const reportedCurrent = this.text(parsed.current) ?? current;
        const candidate = this.readCandidate(parsed.candidate, parsed);
        const reason = this.text(parsed.reason) ?? candidate?.reason ?? null;
        return {
            ok: true,
            current: reportedCurrent,
            candidate,
            reason,
            checkedAt: new Date().toISOString()
        };
    }

    async startUpdate(request: IdeUpdateStartRequest = {}): Promise<IdeUpdateJobResult> {
        const inspection = await this.inspectInstall();
        if (!inspection.installed) {
            return { status: 'failed', reason: NOT_INSTALLED_REASON };
        }
        const args = ['update', 'ide', '--no-restart'];
        if (request.allowPrerelease !== false) {
            args.push('--allow-prerelease');
        }
        const targetVersion = this.text(request.targetVersion ?? undefined);
        if (targetVersion) {
            args.push('--to', targetVersion);
        }
        return this.startJob(inspection.prefix, args);
    }

    async startRollback(request: IdeUpdateStartRequest = {}): Promise<IdeUpdateJobResult> {
        const inspection = await this.inspectInstall();
        if (!inspection.installed) {
            return { status: 'failed', reason: NOT_INSTALLED_REASON };
        }
        const args = ['rollback', 'ide', '--no-restart'];
        const targetVersion = this.text(request.targetVersion ?? undefined);
        if (targetVersion) {
            args.push('--to', targetVersion);
        }
        return this.startJob(inspection.prefix, args);
    }

    async getJob(jobId: string): Promise<IdeUpdateJob | null> {
        if (!this.isValidJobId(jobId)) {
            return null;
        }
        const prefix = await this.resolvePrefix();
        return this.readJob(prefix, jobId);
    }

    async restart(jobId: string): Promise<IdeRestartResult> {
        if (!this.isValidJobId(jobId)) {
            return { restarting: false, reason: 'Invalid job id.' };
        }
        const inspection = await this.inspectInstall();
        if (!inspection.installed || !inspection.registry) {
            return { restarting: false, reason: NOT_INSTALLED_REASON };
        }
        const pending = this.readPendingRecord(inspection.registry);
        if (!pending) {
            return { restarting: false, reason: 'No staged Ark Code IDE release waits for a restart.' };
        }
        if (pending.component !== 'ide') {
            return { restarting: false, reason: `The pending transaction belongs to ${pending.component ?? 'another component'} instead of the IDE.` };
        }
        if (pending.jobId !== jobId) {
            return { restarting: false, reason: `The pending transaction belongs to job ${pending.jobId ?? 'unknown'}, and ${jobId} was requested.` };
        }
        const cli = this.cliPath(inspection.prefix);
        if (!existsSync(cli)) {
            return { restarting: false, reason: `The Ark Code CLI is missing at ${cli}.` };
        }
        try {
            // The IDE backend runs inside the old IDE tree, and its exit handler terminates every
            // descendant before the switch completes. An intermediate launcher spawns the restart
            // helper detached and exits immediately, which reparents the helper outside that tree.
            const launcher = [
                "const { spawn } = require('node:child_process');",
                "const child = spawn(process.execPath, [process.env.ARKCODE_SWITCH_CLI, '__switch', '--job', process.env.ARKCODE_SWITCH_JOB], {",
                '    cwd: process.env.ARKCODE_SWITCH_CWD,',
                '    env: process.env,',
                '    detached: true,',
                "    stdio: 'ignore',",
                '    windowsHide: true',
                '});',
                "child.on('error', () => undefined);",
                'child.unref();'
            ].join('\n');
            const child = spawn(process.execPath, ['-e', launcher], {
                cwd: inspection.prefix,
                env: {
                    ...this.cliEnvironment(inspection.prefix),
                    ARKCODE_SWITCH_CLI: cli,
                    ARKCODE_SWITCH_JOB: jobId,
                    ARKCODE_SWITCH_CWD: inspection.prefix
                },
                detached: true,
                stdio: 'ignore',
                windowsHide: true
            });
            child.on('error', () => undefined);
            child.unref();
            return { restarting: true };
        } catch (error) {
            return { restarting: false, reason: this.describeError(error) };
        }
    }

    async cancel(jobId: string): Promise<IdeCancelResult> {
        if (!this.isValidJobId(jobId)) {
            return { cancelled: false, reason: 'Invalid job id.' };
        }
        const prefix = await this.resolvePrefix();
        const registryPath = join(prefix, 'components.json');
        const registry = await this.readJsonFile(registryPath);
        if (!this.isRecord(registry)) {
            return { cancelled: false, reason: `Cannot read the component registry at ${registryPath}.` };
        }
        const pending = this.readPendingRecord(registry);
        if (!pending) {
            return { cancelled: false, reason: 'No staged Ark Code IDE release waits for its restart.' };
        }
        if (pending.component !== 'ide') {
            return { cancelled: false, reason: `The pending transaction belongs to ${pending.component ?? 'another component'} instead of the IDE.` };
        }
        if (pending.jobId !== jobId) {
            return { cancelled: false, reason: `The pending transaction belongs to job ${pending.jobId ?? 'unknown'}, and ${jobId} was requested.` };
        }
        const job = await this.readJob(prefix, jobId);
        if (!job) {
            return { cancelled: false, reason: `Cannot read the update job ${jobId}; the pending transaction was kept.` };
        }
        if (job.status !== 'ready') {
            return { cancelled: false, reason: `Job ${jobId} is ${job.status}, and only a ready job can be cancelled. The pending transaction was kept.` };
        }
        const now = new Date().toISOString();
        const targetVersion = this.text(pending.targetVersion as string | undefined) ?? 'the staged release';
        const rollbackVersion = this.text(pending.rollbackVersion as string | undefined) ?? 'the current release';
        const message = `Cancelled the staged Ark Code IDE ${targetVersion}; the IDE keeps running ${rollbackVersion}.`;
        try {
            await this.writeJsonAtomic(registryPath, {
                ...registry,
                pending: null,
                updatedAt: now
            });
            const jobPath = this.jobFilePath(prefix, jobId);
            await this.writeJsonAtomic(jobPath, {
                ...job,
                status: 'cancelled',
                phase: 'cancelled',
                restartRequired: false,
                finishedAt: now,
                updatedAt: now,
                message
            });
            return { cancelled: true };
        } catch (error) {
            return { cancelled: false, reason: this.describeError(error) };
        }
    }

    protected async startJob(prefix: string, args: string[]): Promise<IdeUpdateJobResult> {
        const cli = this.cliPath(prefix);
        if (!existsSync(cli)) {
            return { status: 'failed', reason: `The Ark Code CLI is missing at ${cli}.` };
        }
        const result = await this.runCli(prefix, args, JOB_START_TIMEOUT_MS);
        const output = result.stdout.trim() || null;
        const jobId = this.parseJobId(result.stdout);
        if (jobId) {
            return { jobId, status: 'running', output };
        }
        return {
            status: 'failed',
            reason: result.stderr.trim() || result.stdout.trim() || `arkcode exited with status ${result.exitCode}.`
        };
    }

    /** Runs the installed CLI without a shell and resolves with its exit code and output. */
    protected runCli(prefix: string, args: string[], timeoutMs: number): Promise<CliResult> {
        const cli = this.cliPath(prefix);
        return new Promise(resolvePromise => {
            execFile(process.execPath, [cli, ...args], {
                env: this.cliEnvironment(prefix),
                timeout: timeoutMs,
                maxBuffer: MAX_BUFFER_BYTES,
                windowsHide: true
            }, (error, stdout, stderr) => {
                const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
                const err = typeof stderr === 'string' ? stderr : String(stderr ?? '');
                if (!error) {
                    resolvePromise({ exitCode: 0, stdout: out, stderr: err });
                    return;
                }
                const rawCode = (error as NodeJS.ErrnoException & { code?: number | string }).code;
                resolvePromise({
                    exitCode: typeof rawCode === 'number' ? rawCode : 1,
                    stdout: out,
                    stderr: err || this.describeError(error)
                });
            });
        });
    }

    protected cliPath(prefix: string): string {
        return join(prefix, 'bin', 'arkcode.mjs');
    }

    protected cliEnvironment(prefix: string): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = { ...process.env, ARKCODE_INSTALL_PREFIX: prefix };
        if (process.versions.electron) {
            env.ELECTRON_RUN_AS_NODE = '1';
        }
        return env;
    }

    protected parseJobId(stdout: string): string | undefined {
        for (const line of stdout.split(/\r?\n/)) {
            const match = /^jobId\s+(\S+)/.exec(line.trim());
            if (match && this.isValidJobId(match[1])) {
                return match[1];
            }
        }
        return undefined;
    }

    protected isValidJobId(jobId: string): boolean {
        return typeof jobId === 'string' && JOB_ID_PATTERN.test(jobId) && !jobId.includes('..');
    }

    protected jobFilePath(prefix: string, jobId: string): string {
        if (!this.isValidJobId(jobId)) {
            throw new Error(`Invalid job id: ${JSON.stringify(jobId)}.`);
        }
        const directory = join(prefix, 'run', 'jobs');
        const file = resolve(directory, `${jobId}.json`);
        const root = resolve(directory);
        if (file !== join(root, `${jobId}.json`)) {
            throw new Error(`Invalid job id: ${JSON.stringify(jobId)}.`);
        }
        return file;
    }

    protected async readJob(prefix: string, jobId: string): Promise<IdeUpdateJob | null> {
        if (!this.isValidJobId(jobId)) {
            return null;
        }
        let parsed: unknown;
        try {
            parsed = await this.readJsonFile(this.jobFilePath(prefix, jobId));
        } catch {
            return null;
        }
        return this.toJob(parsed);
    }

    protected async readLatestIdeJob(prefix: string, pending: IdeUpdateState['pending']): Promise<IdeUpdateJob | null> {
        const directory = join(prefix, 'run', 'jobs');
        let names: string[];
        try {
            names = await readdir(directory);
        } catch {
            return null;
        }
        const jobs: Array<{ job: IdeUpdateJob; modified: number }> = [];
        for (const name of names) {
            if (!name.endsWith('.json') || name.startsWith('.')) {
                continue;
            }
            const file = join(directory, name);
            let parsed: unknown;
            try {
                parsed = await this.readJsonFile(file);
            } catch {
                continue;
            }
            const job = this.toJob(parsed);
            if (!job || job.component !== 'ide') {
                continue;
            }
            let modified = 0;
            try {
                modified = (await stat(file)).mtimeMs;
            } catch {
                modified = 0;
            }
            jobs.push({ job, modified });
        }
        if (jobs.length === 0) {
            return null;
        }
        if (pending && pending.component === 'ide' && pending.jobId) {
            const pendingJob = jobs.find(entry => entry.job.jobId === pending.jobId);
            if (pendingJob) {
                return pendingJob.job;
            }
        }
        jobs.sort((left, right) => {
            const leftTime = Date.parse(left.job.startedAt ?? '') || 0;
            const rightTime = Date.parse(right.job.startedAt ?? '') || 0;
            if (leftTime !== rightTime) {
                return rightTime - leftTime;
            }
            return right.modified - left.modified;
        });
        return jobs[0].job;
    }

    protected async inspectInstall(): Promise<InstallInspection> {
        const prefix = await this.resolvePrefix();
        const registryPath = join(prefix, 'components.json');
        const runningRoot = this.resolveRunningRoot();
        if (!existsSync(registryPath)) {
            return { prefix, registryPath, registry: null, installed: false, runningRoot };
        }
        let registry: unknown;
        try {
            registry = await this.readJsonFile(registryPath);
        } catch (error) {
            return { prefix, registryPath, registry: null, installed: false, runningRoot, message: this.describeError(error) };
        }
        if (!this.isRecord(registry)) {
            return {
                prefix,
                registryPath,
                registry: null,
                installed: false,
                runningRoot,
                message: `Invalid JSON in ${registryPath}.`
            };
        }
        const components = this.isRecord(registry.components) ? registry.components : undefined;
        const ide = components && this.isRecord(components.ide) ? components.ide : undefined;
        const installed = this.isInstalledIdeRoot(prefix, ide, runningRoot);
        return { prefix, registryPath, registry, installed, runningRoot };
    }

    /** True only when the running IDE backend executes from the installed IDE releases tree. */
    protected isInstalledIdeRoot(prefix: string, ide: Record<string, unknown> | undefined, runningRoot: string | null): boolean {
        if (process.env.ARKCODE_IDE_INSTALLED !== '1' || !ide || !runningRoot) {
            return false;
        }
        const current = this.text(ide.current as string | undefined);
        if (!current) {
            return false;
        }
        const releasesRoot = join(prefix, 'releases', 'ide');
        const runningResolved = this.realPathOrResolved(runningRoot);
        if (!this.isPathInside(releasesRoot, runningResolved)) {
            return false;
        }
        // The registry current path and version normally name this directory; the tree check also
        // accepts a running previous release after a committed update.
        const currentResolved = this.realPathOrResolved(current);
        if (this.samePath(currentResolved, runningResolved)) {
            return true;
        }
        const version = this.text(ide.version as string | undefined);
        if (version) {
            const versionPath = this.realPathOrResolved(join(releasesRoot, version));
            if (this.samePath(versionPath, runningResolved)) {
                return true;
            }
        }
        return this.isPathInside(releasesRoot, runningResolved);
    }

    /** Resolves the running IDE application root from the backend entry point or the project path. */
    protected resolveRunningRoot(): string | null {
        const entry = process.argv[1];
        if (entry) {
            const resolvedEntry = resolve(entry);
            const candidates = [resolvedEntry, this.realPathOrResolved(resolvedEntry)];
            for (const candidate of candidates) {
                const root = this.releaseRootFromBackendEntry(candidate);
                if (root) {
                    return root;
                }
            }
        }
        const projectPath = this.envText('THEIA_APP_PROJECT_PATH');
        if (projectPath) {
            return this.realPathOrResolved(projectPath);
        }
        try {
            return this.realPathOrResolved(process.cwd());
        } catch {
            return null;
        }
    }

    protected releaseRootFromBackendEntry(entry: string): string | null {
        const normalized = entry.replace(/\\/g, '/');
        const marker = '/lib/backend/main.js';
        if (!normalized.endsWith(marker)) {
            return null;
        }
        const root = normalized.slice(0, -marker.length);
        if (!root) {
            return null;
        }
        return this.realPathOrResolved(root);
    }

    protected realPathOrResolved(value: string): string {
        const resolved = resolve(value);
        try {
            return realpathSync(resolved);
        } catch {
            return resolved;
        }
    }

    protected pathKey(value: string): string {
        const resolved = this.realPathOrResolved(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }

    protected samePath(left: string, right: string): boolean {
        return this.pathKey(left) === this.pathKey(right);
    }

    protected isPathInside(parent: string, candidate: string): boolean {
        const nested = relative(this.pathKey(parent), this.pathKey(candidate));
        return nested !== '' && nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
    }

    protected async resolvePrefix(): Promise<string> {
        const explicit = this.envText('ARKCODE_INSTALL_PREFIX');
        if (explicit) {
            return resolve(explicit);
        }
        const home = this.arkcodeHome();
        const record = await this.readJsonFile(join(home, 'install.json')).catch(() => undefined);
        if (this.isRecord(record)) {
            const servicePrefix = this.text(record.servicePrefix as string | undefined);
            if (servicePrefix) {
                return resolve(servicePrefix);
            }
        }
        return this.defaultPrefix();
    }

    protected arkcodeHome(): string {
        return resolve(this.envText('ARKCODE_HOME') ?? join(homedir(), '.arkcode'));
    }

    protected defaultPrefix(): string {
        const platform = process.platform;
        const homeDirectory = homedir();
        if (platform === 'win32') {
            const localAppData = this.envText('LOCALAPPDATA') ?? join(homeDirectory, 'AppData', 'Local');
            return join(localAppData, 'ArkCode');
        }
        if (platform === 'darwin') {
            return join(homeDirectory, 'Library', 'Application Support', 'ArkCode');
        }
        if (platform === 'linux') {
            const fallback = join(homeDirectory, '.local', 'share', 'arkcode');
            if (existsSync('/opt/arkcode')) {
                return this.canWriteDirectory('/opt/arkcode') ? '/opt/arkcode' : fallback;
            }
            return this.canWriteDirectory('/opt') ? '/opt/arkcode' : fallback;
        }
        return join(homeDirectory, '.local', 'share', 'arkcode');
    }

    protected canWriteDirectory(path: string): boolean {
        try {
            accessSync(path, constants.W_OK);
            return true;
        } catch {
            return false;
        }
    }

    /** Runs version: running root package.json, else ARKCODE_IDE_VERSION, else THEIA_APP_PROJECT_PATH package.json, else 0.0.0. */
    protected async readRunningVersion(): Promise<string> {
        const runningRoot = this.resolveRunningRoot();
        if (runningRoot) {
            const parsed = await this.readJsonFile(join(runningRoot, 'package.json')).catch(() => undefined);
            if (this.isRecord(parsed)) {
                const version = this.text(parsed.version as string | undefined);
                if (version) {
                    return version;
                }
            }
        }
        const configured = this.envText('ARKCODE_IDE_VERSION');
        if (configured) {
            return configured;
        }
        const projectPath = this.envText('THEIA_APP_PROJECT_PATH');
        if (projectPath) {
            const parsed = await this.readJsonFile(join(projectPath, 'package.json')).catch(() => undefined);
            if (this.isRecord(parsed)) {
                const version = this.text(parsed.version as string | undefined);
                if (version) {
                    return version;
                }
            }
        }
        return '0.0.0';
    }

    protected readComponents(registry: Record<string, unknown> | null): {
        ide: IdeComponentSummary;
        agentService: IdeComponentSummary;
    } {
        const raw = registry && this.isRecord(registry.components) ? registry.components : undefined;
        if (!raw) {
            return {
                ide: this.emptyComponent(),
                agentService: this.emptyComponent()
            };
        }
        const ide = this.isRecord(raw.ide) ? raw.ide : {};
        const agentService = this.isRecord(raw['agent-service']) ? raw['agent-service'] : {};
        // The registry validates `components.ide.serviceApi` as null, so read it only for the service.
        const serviceApi = typeof agentService.serviceApi === 'number' ? agentService.serviceApi : null;
        return {
            ide: this.componentSummary(ide, null),
            agentService: this.componentSummary(agentService, serviceApi)
        };
    }

    protected componentSummary(entry: Record<string, unknown>, serviceApi: number | null): IdeComponentSummary {
        return {
            version: this.text(entry.version as string | undefined) ?? null,
            current: this.text(entry.current as string | undefined) ?? null,
            previous: this.text(entry.previous as string | undefined) ?? null,
            serviceApi
        };
    }

    protected emptyComponent(): IdeComponentSummary {
        return { version: null, current: null, previous: null, serviceApi: null };
    }

    protected readPending(registry: Record<string, unknown> | null): IdeUpdateState['pending'] {
        const pending = this.readPendingRecord(registry);
        if (!pending) {
            return null;
        }
        return {
            jobId: pending.jobId,
            component: pending.component,
            action: pending.action,
            targetVersion: pending.targetVersion,
            rollbackVersion: pending.rollbackVersion
        };
    }

    protected readPendingRecord(registry: Record<string, unknown> | null): {
        jobId?: string;
        component?: string;
        action?: string;
        targetVersion?: string;
        rollbackVersion?: string;
    } | null {
        if (!registry || !this.isRecord(registry.pending)) {
            return null;
        }
        const pending = registry.pending;
        return {
            jobId: this.text(pending.jobId as string | undefined),
            component: this.text(pending.component as string | undefined),
            action: this.text(pending.action as string | undefined),
            targetVersion: this.text(pending.targetVersion as string | undefined),
            rollbackVersion: this.text(pending.rollbackVersion as string | undefined)
        };
    }

    protected readCandidate(value: unknown, parent: Record<string, unknown>): IdeCandidate | null {
        if (!this.isRecord(value)) {
            return null;
        }
        const version = this.text(value.version as string | undefined);
        if (!version) {
            return null;
        }
        const compatible = value.compatible !== false && parent.compatible !== false;
        return {
            version,
            size: typeof value.size === 'number' && Number.isFinite(value.size) ? value.size : null,
            source: this.text(value.source as string | undefined) ?? null,
            archive: this.text(value.archive as string | undefined) ?? null,
            compatible,
            reason: this.text(value.reason as string | undefined) ?? this.text(parent.reason as string | undefined) ?? null
        };
    }

    protected toJob(value: unknown): IdeUpdateJob | null {
        if (!this.isRecord(value)) {
            return null;
        }
        const jobId = this.text(value.jobId as string | undefined);
        const status = this.text(value.status as string | undefined);
        if (!jobId || !status) {
            return null;
        }
        return { ...(value as unknown as IdeUpdateJob), jobId, status };
    }

    protected async readJsonFile(path: string): Promise<unknown> {
        const text = await readFile(path, 'utf8');
        return JSON.parse(text) as unknown;
    }

    protected parseJsonObject(text: string): Record<string, unknown> | undefined {
        const trimmed = text.trim();
        const parsed = this.tryParseJson(trimmed);
        if (this.isRecord(parsed)) {
            return parsed;
        }
        const start = trimmed.indexOf('{');
        const end = trimmed.lastIndexOf('}');
        if (start >= 0 && end > start) {
            const inner = this.tryParseJson(trimmed.slice(start, end + 1));
            if (this.isRecord(inner)) {
                return inner;
            }
        }
        return undefined;
    }

    protected tryParseJson(text: string): unknown {
        try {
            return JSON.parse(text) as unknown;
        } catch {
            return undefined;
        }
    }

    protected async writeJsonAtomic(path: string, value: unknown): Promise<void> {
        const directory = dirname(path);
        await mkdir(directory, { recursive: true });
        const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
        try {
            await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
            const deadline = Date.now() + 5000;
            for (let attempt = 1; ; attempt += 1) {
                try {
                    await rename(temporary, path);
                    return;
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException).code;
                    if (process.platform !== 'win32' || !code || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || Date.now() >= deadline) {
                        throw error;
                    }
                    await new Promise(resolvePromise => setTimeout(resolvePromise, Math.min(attempt * 10, 100)));
                }
            }
        } finally {
            await rm(temporary, { force: true }).catch(() => undefined);
        }
    }

    protected channelFor(version: string): string | null {
        if (!version) {
            return null;
        }
        return version.includes('-') ? 'development' : 'stable';
    }

    protected envText(name: string): string | undefined {
        const value = process.env[name];
        if (typeof value !== 'string') {
            return undefined;
        }
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }

    protected text(value: unknown): string | undefined {
        if (typeof value !== 'string') {
            return undefined;
        }
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }

    protected isRecord(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    protected describeError(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
