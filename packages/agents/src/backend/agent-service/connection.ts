import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { Emitter, type Event } from '@theia/core/lib/common/event';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { injectable } from '@theia/core/shared/inversify';
import type { AgentServiceConnectInput, AgentServicePhase, AgentServiceStatus } from '../../common/agent-service-api';
import { AgentIdePreferences } from './preferences';
import {
    AgentServiceHttp,
    AgentServiceHttpError,
    isConnectionRefused,
    normalizeServiceUrl
} from './http';
import { AgentServiceClient } from './service-client';
import type { ServiceHealth, ServiceSessionAuth } from './types';

/**
 * Age of the last applied status that `getStatus` answers from the cache.
 *
 * The Theia backend used to probe the service on a fixed five-second interval. `getStatus` now
 * answers from the cache while the last probe is younger than this constant, so the burst of
 * callers that read the status at the same moment (several windows and the status bar) produces
 * one probe pair instead of one pair per caller.
 */
export const PROBE_FRESH_MS = 2_000;

/**
 * Interval of the idle fallback probe.
 *
 * A probe runs on construction, after each connection or lifecycle operation, after every
 * failed session request, and when a caller asks for a status older than `PROBE_FRESH_MS`. The
 * fallback covers the state that this set misses: a service that becomes unreachable while the
 * IDE is idle. It bounds the detection delay of that state to this interval.
 */
export const FALLBACK_PROBE_MS = 30_000;

const PROBE_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 30_000;
const OUTPUT_TAIL_CHARS = 4_000;

/**
 * `serviceApi` values this IDE speaks.
 *
 * The service reports its value in `/api/health`; a value outside this list makes the IDE
 * enter the `incompatible` phase and skip the session probe. Version 1 is the legacy protocol
 * without prompt acknowledgements, and version 2 adds `prompt-ack` frames and queued items that
 * carry the client id.
 */
export const SUPPORTED_SERVICE_API: readonly number[] = [1, 2];

/** Client id, client version and required API sent with every health and session probe. */
const CLIENT_ID_HEADER = 'X-ArkCode-Client-Id';
const CLIENT_VERSION_HEADER = 'X-ArkCode-Client-Version';
const REQUIRES_SERVICE_API_HEADER = 'X-ArkCode-Requires-Service-Api';

/**
 * Node error codes that mean the service did not answer a request.
 *
 * `ETIMEDOUT` covers the request timeout of `AgentServiceHttp` and the snapshot timeouts of the
 * session streams; the other codes cover a socket that was reset, refused or unresolved.
 */
const REACHABILITY_ERROR_CODES: ReadonlySet<string> = new Set([
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ENOTFOUND',
    'EHOSTUNREACH'
]);

/** Status message reported while the service answers `/api/health` but no session request. */
export const SESSION_REQUEST_FAILURE_MESSAGE = 'The Ark Code agent service is not responding to session requests.';

/** At most one degradation from a session-level failure within this interval. */
const REQUEST_FAILURE_THROTTLE_MS = 10_000;

/**
 * True when a session-level failure means the service stopped answering requests.
 *
 * A transport failure carries status `0`. A `401` answer stays with the unauthorized handling of
 * the probe, and any other status means the service answered, so the phase stays `connected`.
 */
export function isSessionRequestReachabilityFailure(error: unknown): boolean {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    if (typeof code !== 'string' || !REACHABILITY_ERROR_CODES.has(code)) {
        return false;
    }
    if (error instanceof AgentServiceHttpError) {
        return error.statusCode === 0;
    }
    return true;
}

export type AgentServiceChangeReason = 'probe' | 'connect' | 'disconnect' | 'start' | 'restart' | 'stop';

export interface AgentServiceConnectionChange {
    status: AgentServiceStatus;
    /** Phase before the change; the facade compares it with the new phase. */
    previous: AgentServicePhase;
    reason: AgentServiceChangeReason;
    /** True while a connection or lifecycle operation is running. */
    operationPending: boolean;
}

interface ConnectionHints {
    url?: string;
    username?: string;
    cookie?: string;
    remember?: boolean;
    /** Persistent id of this IDE in the client list of the service. */
    clientId?: string;
}

interface CliInvocation {
    command: string;
    args: string[];
    shell: boolean;
    cwd: string;
}

interface CliResult {
    code: number;
    output: string;
}

/**
 * IDE backend client of the machine-level Ark Code agent service.
 *
 * One instance exists per Theia backend. It owns the service URL, the session cookie,
 * the login hints in `<ARKCODE_HOME>/ide-service.json`, the lifecycle commands and the
 * on-demand health probe. Per-window facades read `http` and subscribe to `onDidChange`.
 */
@injectable()
export class AgentServiceConnection implements BackendApplicationContribution {

    readonly home: string;
    readonly preferences: AgentIdePreferences;
    readonly logPath: string;

    protected readonly changeEmitter = new Emitter<AgentServiceConnectionChange>();
    readonly onDidChange: Event<AgentServiceConnectionChange> = this.changeEmitter.event;

    protected statusValue: AgentServiceStatus;
    protected clientValue: AgentServiceHttp | undefined;
    protected hints: ConnectionHints = {};
    /** Raw content of `ide-service.json`, so writing the client id keeps the other entries. */
    protected storedHints: Record<string, unknown> = {};
    /** Version of this IDE from `<appRoot>/package.json`. */
    protected readonly clientVersion: string;
    protected readonly initializeTask: Promise<void>;
    /** Idle fallback probe; the only fixed schedule of this class. */
    protected fallbackTimer: NodeJS.Timeout | undefined;
    /** Time of the last status applied to `statusValue`, measured against `PROBE_FRESH_MS`. */
    protected probedAt = 0;
    protected probing: Promise<AgentServiceStatus> | undefined;
    /** Serializes connection and lifecycle operations against the on-demand probe. */
    protected operationQueue: Promise<void> = Promise.resolve();
    protected pendingOperations = 0;
    protected generation = 0;
    protected disposed = false;
    /** Set while the reported phase is `unreachable` because of a session-level failure. */
    protected degradedByRequest = false;
    /** Time of the last degradation, so repeated failures leave the phase in place. */
    protected requestFailureAt = 0;

    constructor() {
        this.home = resolveAgentServiceHome();
        this.logPath = join(this.home, 'logs', 'arkcode.log');
        this.preferences = new AgentIdePreferences(this.home);
        this.clientVersion = readClientVersion(this.resolveAppRoot());
        this.statusValue = {
            phase: 'unknown',
            url: readConfiguredServiceUrl(this.home),
            clientVersion: this.clientVersion,
            supportedServiceApi: [...SUPPORTED_SERVICE_API],
            logPath: this.logPath,
            updatedAt: Date.now()
        };
        this.initializeTask = this.loadHints().then(() => this.ensureClientId()).then(() => undefined);
    }

    onStart(): void {
        void this.ready().catch(error => {
            console.warn(`[agent-service] connection probe did not start: ${describeError(error)}`);
        });
    }

    onStop(): void {
        this.dispose();
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.fallbackTimer) {
            clearInterval(this.fallbackTimer);
            this.fallbackTimer = undefined;
        }
        this.changeEmitter.dispose();
    }

    get currentStatus(): AgentServiceStatus {
        return { ...this.statusValue };
    }

    /** HTTP client usable by facades; only defined while the probe reports `connected`. */
    get http(): AgentServiceHttp | undefined {
        return this.statusValue.phase === 'connected' ? this.clientValue : undefined;
    }

    requireHttp(): AgentServiceHttp {
        // A facade request acts on the phase that the caller just read, so the cached status is no
        // longer authoritative: the next `getStatus` probes again instead of repeating the cache.
        this.probedAt = 0;
        const http = this.http;
        if (!http) {
            throw new Error('Not connected to the Ark Code agent service. Connect it from the service status menu.');
        }
        return http;
    }

    async ready(): Promise<void> {
        await this.initializeTask;
        if (this.disposed) {
            return;
        }
        this.startProbing();
    }

    /**
     * Starts the probe on construction and the idle fallback probe.
     *
     * The previous implementation probed every five seconds for the whole lifetime of the IDE
     * backend, which put about 1.2 probe pairs per second on the wire with two windows open and
     * read the same two constant payloads. The probe now follows the events that can change the
     * phase, and the fallback timer covers only the disappearance of the service while the IDE is
     * idle. The timer does not keep the process alive.
     */
    protected startProbing(): void {
        if (this.fallbackTimer || this.disposed) {
            return;
        }
        this.fallbackTimer = setInterval(() => {
            void this.probe().catch(error => {
                console.warn(`[agent-service] fallback health probe failed: ${describeError(error)}`);
            });
        }, FALLBACK_PROBE_MS);
        this.fallbackTimer.unref?.();
        void this.probe().catch(error => {
            console.warn(`[agent-service] initial health probe failed: ${describeError(error)}`);
        });
    }

    /**
     * Returns the connection status, answering from the cache while the last probe is fresh.
     *
     * The facade reads this method on demand, so the request frequency of the windows decides the
     * probe frequency. `/api/health` and `/api/auth/session` return the same payload until the
     * service restarts or the login changes, and `PROBE_FRESH_MS` keeps a burst of callers from
     * repeating both requests. Concurrent callers that do need a probe share one in-flight probe
     * through `inspectOnce`. `force` bypasses the cache for a refresh that a user asked for.
     */
    async getStatus(force = false): Promise<AgentServiceStatus> {
        await this.ready();
        if (!force && this.pendingOperations === 0 && this.probedAt > 0
            && Date.now() - this.probedAt < PROBE_FRESH_MS) {
            return this.currentStatus;
        }
        return this.probe();
    }

    /**
     * Reports a failed session-level request.
     *
     * `/api/health` answers while the service process is alive, so a service that cannot serve
     * session requests still looked `connected` to the shell. A transport failure now drops the
     * reported phase to `unreachable` together with a message; the next successful probe or
     * request restores `connected`. One degradation happens at most every ten seconds, and a
     * degraded phase stays in place until it recovers.
     */
    reportRequestFailure(error: unknown): void {
        if (this.disposed || !isSessionRequestReachabilityFailure(error)) {
            return;
        }
        if (this.statusValue.phase !== 'connected') {
            return;
        }
        const now = Date.now();
        if (now - this.requestFailureAt < REQUEST_FAILURE_THROTTLE_MS) {
            return;
        }
        this.requestFailureAt = now;
        this.degradedByRequest = true;
        console.warn(`[agent-service] a session request did not reach the service: ${describeError(error)}`);
        this.applyStatus({
            ...this.statusValue,
            phase: 'unreachable',
            error: SESSION_REQUEST_FAILURE_MESSAGE,
            updatedAt: now
        }, 'probe');
        // The failed request is the trigger for the next probe: the degradation stays in place
        // until a probe or a session request succeeds, and the ten-second throttle above limits
        // how often a failing stream starts a probe.
        void this.probe().catch(error => {
            console.warn(`[agent-service] probe after a failed session request failed: ${describeError(error)}`);
        });
    }

    /** Reports a successful session request and clears a phase degraded by a failed one. */
    reportRequestSuccess(): void {
        if (this.disposed || !this.degradedByRequest) {
            return;
        }
        this.degradedByRequest = false;
        if (this.statusValue.phase !== 'unreachable') {
            return;
        }
        this.applyStatus({
            ...this.statusValue,
            phase: 'connected',
            error: undefined,
            updatedAt: Date.now()
        }, 'probe');
    }

    async connect(input: AgentServiceConnectInput): Promise<AgentServiceStatus> {
        await this.ready();
        return this.exclusive(() => this.connectInternal(input));
    }

    protected async connectInternal(input: AgentServiceConnectInput): Promise<AgentServiceStatus> {
        let url: string;
        try {
            url = normalizeServiceUrl(input.url || this.hints.url || readConfiguredServiceUrl(this.home));
        } catch (error) {
            const message = describeError(error);
            this.applyStatus({
                ...this.statusValue,
                phase: 'unreachable',
                error: message,
                updatedAt: Date.now()
            }, 'connect', true);
            return this.currentStatus;
        }

        const http = new AgentServiceHttp(url);
        try {
            await new AgentServiceClient(http).login(input.username, input.password);
        } catch (error) {
            const phase: AgentServicePhase = error instanceof AgentServiceHttpError && error.statusCode === 401 ? 'unauthorized' : 'unreachable';
            this.clientValue = undefined;
            this.hints = { url, username: input.username, remember: Boolean(input.remember) };
            this.applyStatus({
                ...this.statusValue,
                url,
                username: input.username,
                version: '',
                home: '',
                phase,
                error: describeError(error),
                updatedAt: Date.now()
            }, 'connect', true);
            return this.currentStatus;
        }

        this.clientValue = http;
        this.hints = {
            url,
            username: input.username,
            remember: Boolean(input.remember),
            cookie: http.cookie
        };
        this.statusValue = {
            ...this.statusValue,
            url,
            username: input.username,
            phase: 'unknown',
            error: undefined,
            updatedAt: Date.now()
        };
        await this.saveHints();
        const probed = await this.inspectOnce();
        this.applyStatus({
            ...probed,
            username: probed.username || input.username,
            error: probed.phase === 'connected' ? undefined : probed.error
        }, 'connect', true);
        return this.currentStatus;
    }

    async disconnect(): Promise<AgentServiceStatus> {
        await this.ready();
        return this.exclusive(() => this.disconnectInternal());
    }

    protected async disconnectInternal(): Promise<AgentServiceStatus> {
        this.clientValue?.clearCookie();
        this.clearHintsCookie();
        await this.saveHints();
        this.applyStatus({
            ...this.statusValue,
            phase: 'unauthorized',
            error: undefined,
            updatedAt: Date.now()
        }, 'disconnect', true);
        const probed = await this.inspectOnce();
        this.applyStatus(probed, 'probe');
        return this.currentStatus;
    }

    async start(): Promise<AgentServiceStatus> {
        await this.ready();
        return this.exclusive(() => this.startInternal('start'));
    }

    async restart(): Promise<AgentServiceStatus> {
        await this.ready();
        return this.exclusive(() => this.startInternal('restart'));
    }

    protected async startInternal(action: 'start' | 'restart'): Promise<AgentServiceStatus> {
        // A setup run may have created config.json with a different port after the IDE started.
        if (!this.hints.url) {
            const configured = readConfiguredServiceUrl(this.home);
            if (configured !== this.statusValue.url) {
                this.statusValue = { ...this.statusValue, url: configured };
                this.clientValue = undefined;
            }
        }
        const configPath = join(this.home, 'config.json');
        if (!existsSync(configPath)) {
            this.applyStatus({
                ...this.statusValue,
                phase: 'stopped',
                error: `The Ark Code agent service is not configured. Run "arkcode setup" to create ${configPath}.`,
                updatedAt: Date.now()
            }, action, true);
            return this.currentStatus;
        }

        if (action === 'restart') {
            // Close streams before the process changes so the next connected event reopens them.
            // Keep the login cookie and let the CLI handle any pending release.
            this.applyStatus({ ...this.statusValue, phase: 'unknown', error: undefined, updatedAt: Date.now() }, action, true);
        }
        const result = await this.runCli(action);
        if (result.code !== 0) {
            const status = await this.inspectOnce();
            this.applyStatus({
                ...status,
                error: result.output || `arkcode ${action} exited with code ${result.code}.`
            }, action, true);
            return this.currentStatus;
        }

        let status = await this.inspectOnce();
        for (let attempt = 0; attempt < 6 && status.phase === 'stopped'; attempt += 1) {
            await delay(500);
            status = await this.inspectOnce();
        }
        this.applyStatus(status, action, true);
        return this.currentStatus;
    }

    async stop(): Promise<AgentServiceStatus> {
        await this.ready();
        return this.exclusive(() => this.stopInternal());
    }

    protected async stopInternal(): Promise<AgentServiceStatus> {
        const result = await this.runCli('stop');
        this.clientValue?.clearCookie();
        this.clearHintsCookie();
        await this.saveHints();
        const cliError = result.code === 0 ? undefined : result.output || `arkcode stop exited with code ${result.code}.`;
        this.applyStatus({
            ...this.statusValue,
            phase: 'stopped',
            error: cliError,
            updatedAt: Date.now()
        }, 'stop', true);
        const status = await this.inspectOnce();
        this.applyStatus(cliError ? { ...status, error: cliError } : status, 'probe');
        return this.currentStatus;
    }

    /** Probes once and emits only when the phase, URL or version changed. */
    protected async probe(): Promise<AgentServiceStatus> {
        if (this.disposed || this.pendingOperations > 0) {
            return this.currentStatus;
        }
        const generation = this.generation;
        const status = await this.inspectOnce();
        if (generation !== this.generation) {
            return this.currentStatus;
        }
        // A probe that answers after a failure reports `connected` from the two requests of this
        // run, so the recovery from `unreachable` needs no second probe.
        this.applyStatus(status, 'probe');
        return this.currentStatus;
    }

    /**
     * Runs one lifecycle operation at a time and invalidates probes that started before it.
     * The frontend reads `getStatus` on demand, so a connect or start must not race with a health
     * probe of the previous URL, and the cached status must not survive the operation.
     */
    protected exclusive<T>(task: () => Promise<T>): Promise<T> {
        this.generation += 1;
        this.pendingOperations += 1;
        // The operation changes the URL or the cookie, so the cached status describes a
        // configuration that no longer exists. The operation applies its own result afterwards.
        this.probedAt = 0;
        const result = this.operationQueue.catch(() => undefined).then(async () => {
            // Join a probe that already talks to the previous URL so the operation sees its own state.
            if (this.probing) {
                await this.probing.catch(() => undefined);
            }
            return task();
        });
        this.operationQueue = result.then(() => undefined, () => undefined).finally(() => {
            this.pendingOperations -= 1;
        });
        return result;
    }

    protected async inspectOnce(): Promise<AgentServiceStatus> {
        if (this.probing) {
            return this.probing;
        }
        const task = this.runProbe().catch(error => ({
            ...this.statusValue,
            phase: 'unreachable' as const,
            error: describeError(error),
            updatedAt: Date.now()
        })).finally(() => {
            if (this.probing === task) {
                this.probing = undefined;
            }
        });
        this.probing = task;
        return task;
    }

    protected async runProbe(): Promise<AgentServiceStatus> {
        const url = this.statusValue.url;
        const http = this.httpFor(url);
        const base: AgentServiceStatus = {
            ...this.statusValue,
            url,
            clientVersion: this.clientVersion,
            supportedServiceApi: [...SUPPORTED_SERVICE_API],
            logPath: this.logPath,
            updatedAt: Date.now()
        };
        const headers = await this.probeHeaders();

        let health: ServiceHealth;
        try {
            health = await http.request<ServiceHealth>('GET', '/api/health', undefined, { timeoutMs: PROBE_TIMEOUT_MS, headers });
        } catch (error) {
            return {
                ...base,
                phase: isConnectionRefused(error) ? 'stopped' : 'unreachable',
                version: '',
                serviceApi: undefined,
                home: '',
                error: describeError(error)
            };
        }
        const version = typeof health.version === 'string' ? health.version : '';
        const home = typeof health.home === 'string' ? health.home : '';
        const serviceApi = typeof health.serviceApi === 'number' && Number.isInteger(health.serviceApi) ? health.serviceApi : undefined;
        if (serviceApi !== undefined && !SUPPORTED_SERVICE_API.includes(serviceApi)) {
            return {
                ...base,
                phase: 'incompatible',
                version,
                serviceApi,
                home,
                error: incompatibleServiceApiMessage(version, serviceApi, this.clientVersion)
            };
        }
        if (!http.cookie) {
            return { ...base, phase: 'unauthorized', version, serviceApi, home, error: undefined };
        }
        try {
            const session: ServiceSessionAuth = await http.request<ServiceSessionAuth>('GET', '/api/auth/session', undefined, { timeoutMs: PROBE_TIMEOUT_MS, headers });
            return {
                ...base,
                phase: 'connected',
                version,
                serviceApi,
                home,
                ...(session.username ? { username: session.username } : {}),
                error: undefined
            };
        } catch (error) {
            if (error instanceof AgentServiceHttpError && error.statusCode === 401) {
                return {
                    ...base,
                    phase: 'unauthorized',
                    version,
                    serviceApi,
                    home,
                    error: 'The Ark Code agent service login expired. Connect again.'
                };
            }
            return { ...base, phase: 'unreachable', version, serviceApi, home, error: describeError(error) };
        }
    }

    /**
     * Request headers that identify this IDE to the service.
     *
     * `Requires-Service-Api` lets the service keep the list of connected clients before it
     * updates; the id stays the same across restarts of the IDE.
     */
    protected async probeHeaders(): Promise<Record<string, string>> {
        return {
            [CLIENT_ID_HEADER]: await this.ensureClientId(),
            [CLIENT_VERSION_HEADER]: this.clientVersion,
            [REQUIRES_SERVICE_API_HEADER]: JSON.stringify([...SUPPORTED_SERVICE_API])
        };
    }

    protected httpFor(url: string): AgentServiceHttp {
        if (this.clientValue && this.clientValue.baseUrl === url) {
            return this.clientValue;
        }
        this.clientValue = new AgentServiceHttp(url, this.hints.cookie);
        return this.clientValue;
    }

    protected applyStatus(next: AgentServiceStatus, reason: AgentServiceChangeReason, force = false): void {
        const previous = this.statusValue;
        // Any status that reaches `connected` comes from a successful probe or request, so the
        // degradation of a failed session request ends here.
        this.degradedByRequest = next.phase === 'connected' ? false : this.degradedByRequest;
        this.statusValue = { ...next };
        // Every applied status comes from a probe or from an operation that probed, so the cache
        // measures its freshness from here, including the status that changed nothing.
        this.probedAt = Date.now();
        const changed = previous.phase !== next.phase
            || previous.error !== next.error
            || previous.url !== next.url
            || previous.version !== next.version
            || previous.serviceApi !== next.serviceApi;
        if (!changed && !force) {
            return;
        }
        try {
            this.changeEmitter.fire({ status: this.currentStatus, previous: previous.phase, reason, operationPending: this.pendingOperations > 0 });
        } catch (error) {
            console.warn(`[agent-service] cannot deliver the connection change: ${describeError(error)}`);
        }
    }

    protected async loadHints(): Promise<void> {
        const path = join(this.home, 'ide-service.json');
        try {
            const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
            if (!isRecord(parsed)) {
                return;
            }
            this.storedHints = parsed;
            const hints: ConnectionHints = {};
            if (typeof parsed.url === 'string' && parsed.url.trim()) {
                try {
                    hints.url = normalizeServiceUrl(parsed.url);
                } catch (error) {
                    console.warn(`[agent-service] ignoring the stored service URL: ${describeError(error)}`);
                }
            }
            if (typeof parsed.username === 'string') {
                hints.username = parsed.username;
            }
            if (typeof parsed.cookie === 'string' && parsed.cookie.trim()) {
                hints.cookie = parsed.cookie.trim();
            }
            if (typeof parsed.remember === 'boolean') {
                hints.remember = parsed.remember;
            }
            if (typeof parsed.clientId === 'string' && parsed.clientId.trim()) {
                hints.clientId = parsed.clientId.trim();
            }
            this.hints = hints;
            if (hints.url) {
                this.statusValue = { ...this.statusValue, url: hints.url };
            }
            if (hints.username) {
                this.statusValue = { ...this.statusValue, username: hints.username };
            }
            if (hints.cookie) {
                this.clientValue = new AgentServiceHttp(this.statusValue.url, hints.cookie);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn(`[agent-service] cannot read connection hints at ${path}: ${describeError(error)}`);
            }
        }
    }

    /**
     * Returns the persistent client id and creates it in `ide-service.json` when absent.
     * The file keeps the URL, the username, the remembered cookie and this id together.
     */
    protected async ensureClientId(): Promise<string> {
        if (this.hints.clientId) {
            return this.hints.clientId;
        }
        const clientId = randomUUID();
        this.hints = { ...this.hints, clientId };
        this.storedHints = { ...this.storedHints, clientId };
        await this.writeHints(this.storedHints);
        return clientId;
    }

    protected async saveHints(): Promise<void> {
        const hints: Record<string, unknown> = {
            url: this.hints.url ?? this.statusValue.url,
            username: this.hints.username ?? this.statusValue.username,
            remember: Boolean(this.hints.remember),
            ...(this.hints.remember && this.hints.cookie ? { cookie: this.hints.cookie } : {}),
            ...(this.hints.clientId ? { clientId: this.hints.clientId } : {})
        };
        this.storedHints = hints;
        await this.writeHints(hints);
    }

    protected async writeHints(hints: Record<string, unknown>): Promise<void> {
        const path = join(this.home, 'ide-service.json');
        try {
            await mkdir(this.home, { recursive: true, mode: 0o700 });
            const temporary = `${path}.${process.pid}.tmp`;
            await writeFile(temporary, `${JSON.stringify(hints, null, 2)}\n`, { mode: 0o600 });
            await rename(temporary, path);
        } catch (error) {
            console.warn(`[agent-service] cannot save connection hints at ${path}: ${describeError(error)}`);
        }
    }

    protected clearHintsCookie(): void {
        this.hints = { ...this.hints, cookie: undefined };
    }

    protected async runCli(action: 'start' | 'restart' | 'stop'): Promise<CliResult> {
        const invocation = this.resolveCli();
        const args = [...invocation.args, action];
        console.info(`[agent-service] running ${action}: ${invocation.command} ${args.join(' ')}`);
        return new Promise<CliResult>(resolveResult => {
            let output = '';
            let settled = false;
            let timer: NodeJS.Timeout | undefined;
            const append = (chunk: Buffer): void => {
                output = `${output}${chunk.toString('utf8')}`;
                if (output.length > OUTPUT_TAIL_CHARS) {
                    output = output.slice(-OUTPUT_TAIL_CHARS);
                }
            };
            const finish = (code: number): void => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                }
                resolveResult({ code, output: output.trim().slice(-OUTPUT_TAIL_CHARS) });
            };
            let child: ChildProcess;
            try {
                child = spawn(invocation.command, args, {
                    cwd: invocation.cwd,
                    env: this.cliEnvironment(invocation),
                    shell: invocation.shell,
                    windowsHide: true,
                    stdio: ['ignore', 'pipe', 'pipe']
                });
            } catch (error) {
                output = describeError(error);
                finish(-1);
                return;
            }
            child.stdout?.on('data', append);
            child.stderr?.on('data', append);
            child.once('error', error => {
                output = `${output}\n${describeError(error)}`;
                finish(-1);
            });
            child.once('close', code => finish(code ?? -1));
            const timeout = action === 'stop' ? STOP_TIMEOUT_MS : START_TIMEOUT_MS;
            timer = setTimeout(() => {
                output = `${output}\narkcode ${action} did not exit within ${Math.round(timeout / 1000)} seconds.`;
                child.kill();
                finish(-1);
            }, timeout);
            timer.unref?.();
        });
    }

    protected resolveCli(): CliInvocation {
        const appRoot = this.resolveAppRoot();
        const configured = process.env.ARKCODE_AGENT_CLI?.trim();
        if (configured) {
            if (/\.(mjs|js|cjs)$/i.test(configured)) {
                const entry = isAbsolute(configured) ? configured : resolve(appRoot, configured);
                return { command: process.execPath, args: [entry], shell: false, cwd: appRoot };
            }
            const command = process.platform === 'win32' && /\s/.test(configured) && !configured.startsWith('"')
                ? `"${configured}"`
                : configured;
            return { command, args: [], shell: process.platform === 'win32', cwd: appRoot };
        }
        const bundled = join(appRoot, 'bin', 'arkcode.mjs');
        if (existsSync(bundled)) {
            return { command: process.execPath, args: [bundled], shell: false, cwd: appRoot };
        }
        return { command: 'arkcode', args: [], shell: process.platform === 'win32', cwd: appRoot };
    }

    /**
     * Finds the `app` directory from the compiled backend location.
     *
     * Theia loads the extension from `packages/agents/lib/backend/agent-service`; a bundled
     * backend may instead live in `app/lib/backend/agent-service`. Both layouts are checked
     * through the CLI entry point.
     */
    protected resolveAppRoot(): string {
        const candidates = [
            resolve(__dirname, '..', '..', '..', '..', '..'),
            resolve(__dirname, '..', '..', '..'),
            resolve(process.cwd())
        ];
        return candidates.find(candidate => existsSync(join(candidate, 'bin', 'arkcode.mjs'))) ?? candidates[0];
    }

    protected cliEnvironment(invocation: CliInvocation): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = { ...process.env, ARKCODE_HOME: this.home };
        if (invocation.command === process.execPath && process.versions.electron) {
            env.ELECTRON_RUN_AS_NODE = '1';
        }
        return env;
    }
}

/** ARKCODE_HOME of the IDE, defaulting to the same directory as the service CLI. */
export function resolveAgentServiceHome(): string {
    const configured = process.env.ARKCODE_HOME?.trim();
    return resolve(configured || join(homedir(), '.arkcode'));
}

/** Reads the service URL from `<home>/config.json`; falls back to the documented default. */
export function readConfiguredServiceUrl(home: string): string {
    try {
        const parsed = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as unknown;
        if (!isRecord(parsed) || !isRecord(parsed.listen)) {
            return 'https://127.0.0.1:8444';
        }
        const rawHost = typeof parsed.listen.host === 'string' && parsed.listen.host.trim() ? parsed.listen.host.trim() : '127.0.0.1';
        const host = rawHost === '0.0.0.0' || rawHost === '::' || rawHost === '[::]' ? '127.0.0.1' : rawHost;
        const rawPort = parsed.listen.port;
        const port = typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65_536 ? rawPort : 8444;
        const formatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
        return `https://${formatted}:${port}`;
    } catch {
        return 'https://127.0.0.1:8444';
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** Version of this IDE from `<appRoot>/package.json`; `0.0.0` when the file is unreadable. */
function readClientVersion(appRoot: string): string {
    try {
        const parsed = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')) as unknown;
        if (isRecord(parsed) && typeof parsed.version === 'string' && parsed.version.trim()) {
            return parsed.version.trim();
        }
    } catch {
        // A bundled application without a readable package.json keeps the fallback version.
    }
    return '0.0.0';
}

/** Error text of the `incompatible` phase, shown by the status dialog and the blocking panel. */
function incompatibleServiceApiMessage(serviceVersion: string, serviceApi: number, clientVersion: string): string {
    const service = serviceVersion ? `${serviceVersion} ` : '';
    return `The Ark Code agent service ${service}provides serviceApi ${serviceApi}, and IDE ${clientVersion} supports ${SUPPORTED_SERVICE_API.join(', ')}. Update the IDE or the service to matching versions.`;
}

function describeError(error: unknown): string {
    if (error instanceof AgentServiceHttpError || error instanceof Error) {
        return error.message;
    }
    return String(error);
}

function delay(milliseconds: number): Promise<void> {
    return new Promise(resolveDelay => {
        const timer = setTimeout(resolveDelay, milliseconds);
        timer.unref?.();
    });
}
