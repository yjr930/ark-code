import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { arkHome } from "./config.js";

/** The service interface version this build provides. */
export const SERVICE_API = 1;

const SCHEMA_VERSION = 1;
const CLIENT_MAX_AGE_MS = 60_000;
const CLIENTS_WRITE_INTERVAL_MS = 2_000;
/** Interval of the heartbeat field of clients.json; only this field moves while a client polls. */
const CLIENTS_HEARTBEAT_INTERVAL_MS = 60_000;
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
/** Lifetime of one release feed answer; `refresh=true` bypasses it. */
const CANDIDATE_CACHE_MS = 5 * 60_000;
const CANDIDATE_CHECK_TIMEOUT_MS = 20_000;
const CANDIDATE_CHECK_MAX_BUFFER = 4 * 1024 * 1024;
const RESTART_HANDSHAKE_POLL_MS = 100;
const SERVICE_DIRECTORY = dirname(fileURLToPath(import.meta.url));

export type ComponentName = "agent-service";
export type ComponentOrigin = "installed" | "source";
export type ComponentAction = "update" | "rollback";

/** Statuses that block a new install; `ready` counts because its restart is still pending. */
export const BLOCKING_JOB_STATUSES: readonly string[] = ["queued", "running", "ready"];

export interface ComponentEntry {
  version: string | null;
  serviceApi: number | null;
  current: string | null;
  previous: string | null;
  installedAt: string | null;
  failed: Record<string, unknown> | null;
}

export interface ComponentsRegistry {
  schemaVersion: number;
  servicePrefix: string;
  updatedAt: string;
  components: Record<ComponentName, ComponentEntry> & Partial<Record<"ide", ComponentEntry>>;
  pending: Record<string, unknown> | null;
}

export interface ClientRecord {
  id: string;
  version: string;
  requiresServiceApi: number[];
  lastSeen: string;
}

export interface JobProgress {
  receivedBytes: number;
  totalBytes: number;
}

export interface JobStep {
  phase: string;
  startedAt: string;
  finishedAt?: string;
  message?: string;
}

/** One release feed candidate of the agent service, independent of any job. */
export interface CandidateRelease {
  version: string;
  size: number | null;
  source: string;
  archive: string;
  compatible: boolean;
}

/** The answer of `/api/components/agent-service/candidate`, cached per install prefix and channel. */
export interface CandidateView {
  installed: boolean;
  current: string | null;
  checkedAt: string;
  candidate: CandidateRelease | null;
  reason?: string;
  allowPrerelease?: boolean;
}

export interface ComponentJob {
  jobId: string;
  component: ComponentName;
  action: ComponentAction;
  /** `queued` and `running` while the updater works, `ready` when it waits for the restart, then a terminal status. */
  status: string;
  phase: string;
  targetVersion?: string;
  message?: string;
  error?: string;
  logPath?: string;
  progress?: JobProgress;
  steps?: JobStep[];
  restartRequired?: boolean;
  startedAt: string;
  finishedAt?: string;
  [key: string]: unknown;
}

export interface WebRootInfo {
  version: string;
  requiresServiceApi: number[];
}

export interface ReleaseManifest {
  version: string;
  piCoreVersion?: string;
  component?: string;
  [key: string]: unknown;
}

export interface ComponentsView {
  installed: boolean;
  origin: ComponentOrigin;
  service: {
    version: string;
    serviceApi: number;
    current: string | null;
    previous: string | null;
    channel: string;
    installedRelease: boolean;
    origin: ComponentOrigin;
  };
  clients: ClientRecord[];
  pending: Record<string, unknown> | null;
  jobs: ComponentJob[];
  feed: { configured: boolean; source: "local" | "github" };
}

export interface ManagementRequest {
  ip?: string;
  socket?: { remoteAddress?: string };
  headers: Record<string, string | string[] | undefined>;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSemVerVersion(value: unknown): value is string {
  return typeof value === "string" && SEMVER_PATTERN.test(value);
}

function pathKey(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function realPathKey(value: string): string {
  let resolved = resolve(value);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // A missing path or a path the user cannot traverse keeps its resolved text.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInside(parent: string, candidate: string): boolean {
  const nested = relative(pathKey(parent), pathKey(candidate));
  return nested !== "" && nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
}

function isRealPathInside(parent: string, candidate: string): boolean {
  const nested = relative(realPathKey(parent), realPathKey(candidate));
  return nested !== "" && nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
}

function headerText(headers: ManagementRequest["headers"], name: string): string | undefined {
  const value = headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed || undefined;
}

function parseRequiresServiceApi(value: string | undefined): number[] | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    if (!parsed.every((entry) => Number.isInteger(entry) && (entry as number) >= 1)) return undefined;
    return parsed as number[];
  } catch {
    return undefined;
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.toLowerCase();
  return value === "::1" || value === "::ffff:127.0.0.1" || value === "127.0.0.1" || value.startsWith("127.");
}

/**
 * The client list without `lastSeen`, the heartbeat field that moves on every request. The written
 * list is ordered by `lastSeen`, so the comparison orders by client id instead.
 */
function clientsContent(clients: ClientRecord[]): string {
  return JSON.stringify(clients
    .map((client) => ({ id: client.id, version: client.version, requiresServiceApi: client.requiresServiceApi }))
    .sort((left, right) => left.id.localeCompare(right.id)));
}

function tokensMatch(provided: string, expected: string): boolean {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    const deadline = Date.now() + 5000;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await rename(temporary, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "") || Date.now() >= deadline) throw error;
        await delay(Math.min(attempt * 10, 100));
      }
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function isByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function normalizeProgress(value: unknown): JobProgress | undefined {
  if (!isPlainObject(value) || !isByteCount(value.receivedBytes) || !isByteCount(value.totalBytes)) return undefined;
  return { receivedBytes: value.receivedBytes, totalBytes: value.totalBytes };
}

function normalizeSteps(value: unknown): JobStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps: JobStep[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry) || typeof entry.phase !== "string" || typeof entry.startedAt !== "string") continue;
    steps.push({
      phase: entry.phase,
      startedAt: entry.startedAt,
      finishedAt: typeof entry.finishedAt === "string" ? entry.finishedAt : undefined,
      message: typeof entry.message === "string" ? entry.message : undefined,
    });
  }
  return steps.length > 0 ? steps : undefined;
}

/** A helper process counts as live until the operating system denies the signal call itself. */
function isLiveProcess(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Runs `arkcode update service --check --json` and answers its standard output. */
function runUpdateCheck(cliPath: string, prefix: string, environment: NodeJS.ProcessEnv, allowPrerelease: boolean): Promise<string> {
  const args = [cliPath, "update", "service", "--check", "--json", ...(allowPrerelease ? ["--allow-prerelease"] : [])];
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(process.execPath, args, {
      cwd: prefix,
      env: environment,
      timeout: CANDIDATE_CHECK_TIMEOUT_MS,
      maxBuffer: CANDIDATE_CHECK_MAX_BUFFER,
      encoding: "utf8",
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (!error) {
        resolvePromise(stdout);
        return;
      }
      // The feed error of the CLI is the only description of the failure the caller can act on.
      const detail = `${stderr ?? ""}`.trim();
      const message = detail || (error.killed ? `The update check timed out after ${CANDIDATE_CHECK_TIMEOUT_MS} ms` : error.message);
      rejectPromise(Object.assign(new Error(message), { statusCode: 502 }));
    });
  });
}

function parseCheckOutput(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim();
  if (!text.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps a candidate only when its version is usable; a malformed answer counts as no candidate. */
function normalizeCandidate(value: unknown): CandidateRelease | null {
  if (!isPlainObject(value) || !isSemVerVersion(value.version)) return null;
  return {
    version: value.version,
    size: typeof value.size === "number" && Number.isFinite(value.size) && value.size >= 0 ? value.size : null,
    source: typeof value.source === "string" ? value.source : "unknown",
    archive: typeof value.archive === "string" ? value.archive : "",
    compatible: value.compatible === true,
  };
}

function normalizeJob(raw: Record<string, unknown>): ComponentJob {
  const component: ComponentName = "agent-service";
  const action: ComponentAction = raw.action === "rollback" ? "rollback" : "update";
  const startedAt = typeof raw.startedAt === "string" ? raw.startedAt : typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString();
  return {
    ...raw,
    jobId: typeof raw.jobId === "string" ? raw.jobId : "",
    component,
    action,
    status: typeof raw.status === "string" ? raw.status : "unknown",
    phase: typeof raw.phase === "string" ? raw.phase : "unknown",
    targetVersion: typeof raw.targetVersion === "string" ? raw.targetVersion : undefined,
    message: typeof raw.message === "string" ? raw.message : undefined,
    error: typeof raw.error === "string" ? raw.error : undefined,
    logPath: typeof raw.logPath === "string" ? raw.logPath : typeof raw.log === "string" ? raw.log : undefined,
    progress: normalizeProgress(raw.progress),
    steps: normalizeSteps(raw.steps),
    restartRequired: typeof raw.restartRequired === "boolean" ? raw.restartRequired : undefined,
    startedAt,
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
  };
}

function timeValue(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Reads a registry and validates the release pointers used by this service. */
export async function readValidatedRegistry(prefix: string): Promise<ComponentsRegistry | undefined> {
  const raw = await readJsonFile(join(prefix, "components.json"));
  if (!isPlainObject(raw)) return undefined;
  if (raw.schemaVersion !== SCHEMA_VERSION) return undefined;
  if (typeof raw.servicePrefix !== "string" || !isAbsolute(raw.servicePrefix) || pathKey(raw.servicePrefix) !== pathKey(prefix)) return undefined;
  if (!isPlainObject(raw.components)) return undefined;
  const names = Object.keys(raw.components);
  // A legacy registry can still carry an agent-web entry from the split release model; it is ignored here.
  if (names.some((name) => name !== "agent-service" && name !== "ide" && name !== "agent-web")) return undefined;
  const releasesRoot = join(prefix, "releases");
  const readEntry = (name: "agent-service" | "ide", entry: unknown, requireServiceApi: boolean): ComponentEntry | undefined => {
    if (!isPlainObject(entry)) return undefined;
    const version = entry.version;
    if (version !== null && version !== undefined && !isSemVerVersion(version)) return undefined;
    const serviceApi = entry.serviceApi;
    if (requireServiceApi) {
      if (!Number.isInteger(serviceApi) || (serviceApi as number) < 1) return undefined;
    } else if (serviceApi !== null && serviceApi !== undefined) {
      return undefined;
    }
    for (const key of ["current", "previous"] as const) {
      const value = entry[key];
      if (value === null || value === undefined) continue;
      if (typeof value !== "string" || !isAbsolute(value) || !isPathInside(releasesRoot, value)) return undefined;
    }
    return {
      version: typeof version === "string" ? version : null,
      serviceApi: requireServiceApi ? (serviceApi as number) : null,
      current: typeof entry.current === "string" ? entry.current : null,
      previous: typeof entry.previous === "string" ? entry.previous : null,
      installedAt: typeof entry.installedAt === "string" ? entry.installedAt : null,
      failed: isPlainObject(entry.failed) ? entry.failed : null,
    };
  };
  const serviceEntry = readEntry("agent-service", raw.components["agent-service"], true);
  if (!serviceEntry) return undefined;
  const components = { "agent-service": serviceEntry } as Record<ComponentName, ComponentEntry> & Partial<Record<"ide", ComponentEntry>>;
  if (raw.components.ide !== undefined) {
    const ideEntry = readEntry("ide", raw.components.ide, false);
    if (!ideEntry) return undefined;
    components.ide = ideEntry;
  }
  let pending: Record<string, unknown> | null = null;
  if (raw.pending !== null && raw.pending !== undefined) {
    if (!isPlainObject(raw.pending)) return undefined;
    pending = raw.pending;
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    servicePrefix: resolve(prefix),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
    components,
    pending,
  };
}

/** Reads the RELEASE.json of a release directory, or undefined when it is missing or invalid. */
export async function readReleaseManifest(directory: string): Promise<ReleaseManifest | undefined> {
  const raw = await readJsonFile(join(directory, "RELEASE.json"));
  if (!isPlainObject(raw) || !isSemVerVersion(raw.version)) return undefined;
  return {
    ...raw,
    version: raw.version,
    piCoreVersion: typeof raw.piCoreVersion === "string" ? raw.piCoreVersion : undefined,
    component: typeof raw.component === "string" ? raw.component : undefined,
  };
}

async function readServicePackageVersion(serverDir: string): Promise<string | undefined> {
  const candidates = [
    resolve(serverDir, "..", "package.json"),
    resolve(process.cwd(), "packages/agent-service/package.json"),
  ];
  for (const candidate of candidates) {
    const raw = await readJsonFile(candidate);
    if (isPlainObject(raw) && isSemVerVersion(raw.version)) return raw.version;
  }
  return undefined;
}

async function readInstallServicePrefix(): Promise<string | undefined> {
  const raw = await readJsonFile(join(arkHome, "install.json"));
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.servicePrefix !== "string" || !isAbsolute(raw.servicePrefix)) return undefined;
  return resolve(raw.servicePrefix);
}

/** Resolves the install prefix in the documented order, or undefined for a source checkout. */
export async function resolveInstallPrefix(): Promise<string | undefined> {
  if (process.env.ARKCODE_SOURCE_MODE === "1") return undefined;
  const explicit = typeof process.env.ARKCODE_INSTALL_PREFIX === "string" ? process.env.ARKCODE_INSTALL_PREFIX.trim() : "";
  if (explicit) return resolve(explicit);
  return readInstallServicePrefix();
}

/** The installed layout, web root, clients, jobs, control token and event data of the service. */
export class ComponentService {
  prefix?: string;
  installed = false;
  origin: ComponentOrigin = "source";
  registry?: ComponentsRegistry;

  private readonly clients = new Map<string, ClientRecord>();
  private controlToken?: string;
  private webRootPath?: string;
  private webInfo: WebRootInfo = { version: "unknown", requiresServiceApi: [SERVICE_API] };
  private webVersionValue: string | null = null;
  private lastClientsWriteAt = 0;
  /** Time of the last write that also refreshed `lastSeen` of every client. */
  private lastClientsHeartbeatAt = 0;
  private clientsDirty = false;
  private clientsTimer?: NodeJS.Timeout;
  /** Deadline of the pending clients write, so an earlier deadline replaces a later one. */
  private clientsTimerDeadline = 0;
  /** Client list without the heartbeat field as written last time; undefined until a write succeeded. */
  private lastClientsContent?: string;
  private lastRegistryStamp?: string;
  /** Release feed answers by install prefix and prerelease flag, together with the time each one was read. */
  private readonly candidateCache = new Map<string, { readAt: number; value: CandidateView }>();
  /** One CLI run per prefix and prerelease flag at a time, so concurrent requests share the answer. */
  private readonly candidateRequests = new Map<string, Promise<CandidateView>>();

  static async create(): Promise<ComponentService> {
    const service = new ComponentService();
    await service.initialize();
    return service;
  }

  private async initialize(): Promise<void> {
    const prefix = await resolveInstallPrefix();
    const ownsRelease = Boolean(
      prefix &&
      process.env.ARKCODE_SOURCE_MODE !== "1" &&
      existsSync(join(prefix, "components.json")) &&
      isRealPathInside(join(prefix, "releases", "agent-service"), SERVICE_DIRECTORY),
    );
    this.installed = ownsRelease;
    this.origin = ownsRelease ? "installed" : "source";
    this.prefix = ownsRelease ? prefix : undefined;
    await this.initializeControlToken(this.installed && this.prefix ? this.prefix : arkHome);
    if (!this.installed || !this.prefix) return;
    this.registry = await readValidatedRegistry(this.prefix);
    this.lastRegistryStamp = await this.registryStamp();
    await this.loadClients();
  }

  private async initializeControlToken(directory: string): Promise<void> {
    this.controlToken = randomBytes(32).toString("hex");
    try {
      const runDirectory = join(directory, "run");
      await mkdir(runDirectory, { recursive: true, mode: 0o700 });
      const tokenPath = join(runDirectory, "control.token");
      await writeFile(tokenPath, `${this.controlToken}\n`, { mode: 0o600 });
      if (process.platform !== "win32") await chmod(tokenPath, 0o600);
    } catch (error) {
      console.warn(`component service: cannot write control token: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async loadClients(): Promise<void> {
    if (!this.prefix) return;
    const raw = await readJsonFile(join(this.prefix, "run", "clients.json"));
    if (!isPlainObject(raw) || !Array.isArray(raw.clients)) return;
    const cutoff = Date.now() - CLIENT_MAX_AGE_MS;
    for (const entry of raw.clients) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.id !== "string" || typeof entry.version !== "string" || typeof entry.lastSeen !== "string") continue;
      const lastSeen = Date.parse(entry.lastSeen);
      if (Number.isNaN(lastSeen) || lastSeen < cutoff) continue;
      const requires = Array.isArray(entry.requiresServiceApi) && entry.requiresServiceApi.every((value) => Number.isInteger(value) && (value as number) >= 1)
        ? entry.requiresServiceApi as number[]
        : [SERVICE_API];
      this.clients.set(entry.id, { id: entry.id, version: entry.version, requiresServiceApi: requires, lastSeen: entry.lastSeen });
    }
  }

  private async registryStamp(): Promise<string> {
    if (!this.prefix) return "";
    try {
      const info = await stat(join(this.prefix, "components.json"));
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return "";
    }
  }

  /** Re-reads components.json when its modification stamp changed. Returns true on a change. */
  async refreshRegistry(): Promise<boolean> {
    if (!this.installed || !this.prefix) return false;
    const stamp = await this.registryStamp();
    if (stamp === this.lastRegistryStamp) return false;
    this.lastRegistryStamp = stamp;
    const registry = await readValidatedRegistry(this.prefix);
    if (!registry) return false;
    this.registry = registry;
    return true;
  }

  /** Initializes the current web root from an explicit directory, the bundled build, or the source build. */
  async initializeWebRoot(options: { serverDir: string; envDir?: string; bundledDir: string; sourceDir: string; packageVersion?: string }): Promise<WebRootInfo> {
    const envDirectory = options.envDir?.trim() ? resolve(options.envDir) : undefined;
    if (envDirectory && existsSync(join(envDirectory, "index.html"))) {
      this.webRootPath = envDirectory;
    } else if (existsSync(join(options.bundledDir, "index.html"))) {
      this.webRootPath = resolve(options.bundledDir);
    } else {
      this.webRootPath = resolve(options.sourceDir);
    }
    const version = options.packageVersion
      ?? await readServicePackageVersion(options.serverDir)
      ?? this.registry?.components["agent-service"].version
      ?? "unknown";
    this.webInfo = { version, requiresServiceApi: [SERVICE_API] };
    this.webVersionValue = version === "unknown" ? null : version;
    return this.webInfo;
  }

  currentWebRoot(): string {
    return this.webRootPath ?? resolve(process.cwd());
  }

  webRootInfo(): WebRootInfo {
    return this.webInfo;
  }

  webVersion(): string | null {
    if (this.webVersionValue) return this.webVersionValue;
    return this.registry?.components["agent-service"].version ?? null;
  }

  /** The web version reported by /api/health; the bundle follows the service release version. */
  healthWebVersion(): string | null {
    return this.webVersionValue;
  }

  serviceManifest(): Promise<ReleaseManifest | undefined> {
    const current = this.registry?.components["agent-service"].current;
    return current ? readReleaseManifest(current) : Promise.resolve(undefined);
  }

  async previousServiceVersion(): Promise<string | undefined> {
    const previous = this.registry?.components["agent-service"].previous;
    if (!previous) return undefined;
    return (await readReleaseManifest(previous))?.version;
  }

  feedView(): { configured: boolean; source: "local" | "github" } {
    const feed = typeof process.env.ARKCODE_RELEASE_FEED === "string" ? process.env.ARKCODE_RELEASE_FEED.trim() : "";
    const installedLocalFeed = Boolean(
      this.installed &&
      this.prefix &&
      existsSync(join(this.prefix, "feed", "index.json")),
    );
    const configured = Boolean(feed) || installedLocalFeed;
    return { configured, source: configured ? "local" : "github" };
  }

  /**
   * The release feed candidate of the agent service. The answer is cached for `CANDIDATE_CACHE_MS`
   * per install prefix and prerelease flag, `refresh` bypasses the cache, and concurrent calls share one CLI run.
   */
  async candidateView(packageVersion: string, options: { refresh?: boolean; allowPrerelease?: boolean } = {}): Promise<CandidateView> {
    const allowPrerelease = options.allowPrerelease !== false;
    if (!this.installed || !this.prefix) {
      return {
        installed: false,
        current: packageVersion,
        checkedAt: new Date().toISOString(),
        candidate: null,
        reason: "the service runs from a source checkout",
        allowPrerelease,
      };
    }
    const prefix = this.prefix;
    const key = `${prefix}\u0000${allowPrerelease ? "true" : "false"}`;
    const cached = this.candidateCache.get(key);
    if (!options.refresh && cached && Date.now() - cached.readAt < CANDIDATE_CACHE_MS) return cached.value;
    const running = this.candidateRequests.get(key);
    if (running) return running;
    const request = this.checkCandidate(prefix, packageVersion, allowPrerelease)
      .then((value) => {
        this.candidateCache.set(key, { readAt: Date.now(), value });
        return value;
      })
      .finally(() => {
        this.candidateRequests.delete(key);
      });
    this.candidateRequests.set(key, request);
    return request;
  }

  /** A failed check leaves the cached answer in place, so a later read still has a value. */
  private async checkCandidate(prefix: string, packageVersion: string, allowPrerelease: boolean): Promise<CandidateView> {
    const environment: NodeJS.ProcessEnv = { ARKCODE_INSTALL_PREFIX: prefix, ARKCODE_HOME: arkHome };
    if (process.env.ARKCODE_RELEASE_FEED) environment.ARKCODE_RELEASE_FEED = process.env.ARKCODE_RELEASE_FEED;
    const stdout = await runUpdateCheck(join(prefix, "bin", "arkcode.mjs"), prefix, environment, allowPrerelease);
    const raw = parseCheckOutput(stdout);
    if (!raw) throw Object.assign(new Error("The update check printed no JSON answer"), { statusCode: 502 });
    const reason = typeof raw.reason === "string" && raw.reason.length > 0 ? raw.reason : undefined;
    return {
      installed: true,
      current: typeof raw.current === "string" ? raw.current : packageVersion,
      checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : new Date().toISOString(),
      candidate: normalizeCandidate(raw.candidate),
      ...(reason ? { reason } : {}),
      allowPrerelease,
    };
  }

  /** The handshake file the restart helper writes before this service may exit. */
  restartHandshakePath(): string | undefined {
    return this.prefix ? join(this.prefix, "run", "restart.json") : undefined;
  }

  restartHandshakeExists(): boolean {
    const path = this.restartHandshakePath();
    return path ? existsSync(path) : false;
  }

  /**
   * Polls the takeover handshake. The handshake counts only when it names the job and its helper is
   * alive, so the service ends after another process is ready to start the new release. Returns the
   * helper pid, or undefined when the deadline passed.
   */
  async awaitRestartHandshake(jobId: string, timeoutMs: number): Promise<number | undefined> {
    const path = this.restartHandshakePath();
    if (!path) return undefined;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const raw = await readJsonFile(path);
      if (isPlainObject(raw) && raw.jobId === jobId && isLiveProcess(raw.helperPid)) return raw.helperPid;
      if (Date.now() >= deadline) return undefined;
      await delay(RESTART_HANDSHAKE_POLL_MS);
    }
  }

  /** Drops a handshake that the service rejected, so a later restart is not blocked by it. */
  async clearRestartHandshake(): Promise<void> {
    const path = this.restartHandshakePath();
    if (path) await rm(path, { force: true }).catch(() => undefined);
  }

  /** Builds the /api/components view, re-reading the registry when another process committed. */
  async view(packageVersion: string): Promise<ComponentsView> {
    await this.refreshRegistry();
    const serviceEntry = this.registry?.components["agent-service"];
    const serviceVersion = serviceEntry?.version ?? packageVersion;
    return {
      installed: this.installed,
      origin: this.origin,
      service: {
        version: serviceVersion,
        serviceApi: SERVICE_API,
        current: serviceEntry?.current ?? null,
        previous: serviceEntry?.previous ?? null,
        channel: serviceVersion.includes("-") ? "development" : "stable",
        installedRelease: this.installed,
        origin: this.origin,
      },
      clients: this.listClients(),
      pending: this.registry?.pending ?? null,
      jobs: this.installed ? await this.listJobs() : [],
      feed: this.feedView(),
    };
  }

  readControlToken(): string | undefined {
    return this.controlToken;
  }

  managementAuthorized(request: ManagementRequest): boolean {
    if (!this.controlToken) return false;
    const address = request.ip || request.socket?.remoteAddress;
    if (!isLoopbackAddress(address)) return false;
    const authorization = request.headers.authorization;
    const value = Array.isArray(authorization) ? authorization[0] : authorization;
    if (typeof value !== "string" || !value.startsWith("Bearer ")) return false;
    return tokensMatch(value.slice("Bearer ".length).trim(), this.controlToken);
  }

  recordClient(headers: ManagementRequest["headers"]): void {
    const id = headerText(headers, "x-arkcode-client-id");
    const version = headerText(headers, "x-arkcode-client-version");
    if (!id || !version) return;
    const requires = parseRequiresServiceApi(headerText(headers, "x-arkcode-requires-service-api")) ?? [SERVICE_API];
    this.clients.set(id.slice(0, 200), {
      id: id.slice(0, 200),
      version: version.slice(0, 200),
      requiresServiceApi: requires,
      lastSeen: new Date().toISOString(),
    });
    this.scheduleClientsWrite();
  }

  listClients(): ClientRecord[] {
    const cutoff = Date.now() - CLIENT_MAX_AGE_MS;
    for (const [id, client] of this.clients) {
      if (Date.parse(client.lastSeen) < cutoff) this.clients.delete(id);
    }
    return [...this.clients.values()].sort((left, right) => right.lastSeen.localeCompare(left.lastSeen));
  }

  /**
   * Arms the clients write after every `/api/` request. A changed client list is written within the
   * write interval; a request that only moved `lastSeen` waits for the heartbeat interval, so a
   * polling client no longer rewrites the whole file every two seconds.
   */
  private scheduleClientsWrite(): void {
    if (!this.installed || !this.prefix) return;
    this.clientsDirty = true;
    const now = Date.now();
    const contentWait = Math.max(0, CLIENTS_WRITE_INTERVAL_MS - (now - this.lastClientsWriteAt));
    const heartbeatWait = Math.max(0, CLIENTS_HEARTBEAT_INTERVAL_MS - (now - this.lastClientsHeartbeatAt));
    const changed = clientsContent(this.listClients()) !== this.lastClientsContent;
    this.armClientsTimer(now + (changed ? contentWait : heartbeatWait));
  }

  /** Moves the single pending clients write to a deadline; an earlier pending deadline stays. */
  private armClientsTimer(deadline: number): void {
    if (this.clientsTimer && this.clientsTimerDeadline <= deadline) return;
    if (this.clientsTimer) clearTimeout(this.clientsTimer);
    this.clientsTimerDeadline = deadline;
    this.clientsTimer = setTimeout(() => {
      this.clientsTimer = undefined;
      this.clientsTimerDeadline = 0;
      void this.flushClients();
    }, Math.max(0, deadline - Date.now()));
    this.clientsTimer.unref();
  }

  /**
   * Writes clients.json when the client list without `lastSeen` changed, or when the heartbeat field
   * is due. The file is a state document of the management view, so a repeat of the last content is
   * not written again. A failed write leaves the payload memo unset, so the next request retries.
   */
  async flushClients(): Promise<void> {
    if (!this.installed || !this.prefix || !this.clientsDirty) return;
    const now = Date.now();
    const clients = this.listClients();
    const content = clientsContent(clients);
    // `lastSeen` moves on every request; only the client list itself or a due heartbeat needs a write.
    if (content === this.lastClientsContent && now - this.lastClientsHeartbeatAt < CLIENTS_HEARTBEAT_INTERVAL_MS) {
      this.armClientsTimer(this.lastClientsHeartbeatAt + CLIENTS_HEARTBEAT_INTERVAL_MS);
      return;
    }
    this.clientsDirty = false;
    this.lastClientsWriteAt = now;
    try {
      await atomicJson(join(this.prefix, "run", "clients.json"), {
        schemaVersion: SCHEMA_VERSION,
        updatedAt: new Date().toISOString(),
        clients,
      });
      this.lastClientsContent = content;
      this.lastClientsHeartbeatAt = now;
    } catch (error) {
      this.lastClientsContent = undefined;
      console.warn(`component service: cannot write clients.json: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async listJobs(limit = 10): Promise<ComponentJob[]> {
    if (!this.installed || !this.prefix) return [];
    const directory = join(this.prefix, "run", "jobs");
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return [];
    }
    const jobs: ComponentJob[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const jobId = name.slice(0, -".json".length);
      if (!JOB_ID_PATTERN.test(jobId)) continue;
      const raw = await readJsonFile(join(directory, name));
      if (isPlainObject(raw) && raw.component === "agent-service") jobs.push(normalizeJob(raw));
    }
    jobs.sort((left, right) => timeValue(right.startedAt) - timeValue(left.startedAt));
    return jobs.slice(0, limit);
  }

  async readJob(jobId: string): Promise<ComponentJob | undefined> {
    if (!this.installed || !this.prefix || !JOB_ID_PATTERN.test(jobId) || jobId.includes("..")) return undefined;
    const raw = await readJsonFile(join(this.prefix, "run", "jobs", `${jobId}.json`));
    if (!isPlainObject(raw) || raw.component !== "agent-service") return undefined;
    return normalizeJob(raw);
  }

  async createJob(input: { component: ComponentName; action: ComponentAction; targetVersion?: string; allowPrerelease?: boolean }): Promise<ComponentJob> {
    if (!this.installed || !this.prefix) throw Object.assign(new Error("Ark Code updates require an installed release"), { statusCode: 409 });
    if (input.targetVersion !== undefined && !isSemVerVersion(input.targetVersion)) throw Object.assign(new Error("version must be a SemVer version"), { statusCode: 400 });
    const now = new Date().toISOString();
    const directory = join(this.prefix, "run", "jobs");
    await mkdir(directory, { recursive: true });
    const base = `${now.replace(/[:.]/g, "-")}-${input.component}`;
    let jobId = base;
    for (let counter = 1; existsSync(join(directory, `${jobId}.json`)); counter += 1) jobId = `${base}-${counter}`;
    const logPath = join(this.prefix, "logs", `update-${jobId}.log`);
    const record: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      jobId,
      component: input.component,
      action: input.action,
      status: "queued",
      phase: "resolving",
      targetVersion: input.targetVersion ?? null,
      targetPath: null,
      rollbackVersion: null,
      rollbackPath: null,
      allowPrerelease: input.allowPrerelease === true,
      message: null,
      error: null,
      log: logPath,
      logPath,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      pid: process.pid,
    };
    await atomicJson(join(directory, `${jobId}.json`), record);
    return normalizeJob(record);
  }

  async updateJob(jobId: string, patch: Record<string, unknown>): Promise<ComponentJob | undefined> {
    if (!this.installed || !this.prefix || !JOB_ID_PATTERN.test(jobId) || jobId.includes("..")) return undefined;
    const path = join(this.prefix, "run", "jobs", `${jobId}.json`);
    const current = await readJsonFile(path);
    if (!isPlainObject(current)) return undefined;
    const next = { ...current, ...patch, jobId: current.jobId ?? jobId, updatedAt: new Date().toISOString() };
    await atomicJson(path, next);
    return normalizeJob(next);
  }

  /** Marks a job failed only when the updater never took it over. */
  async markJobFailedIfQueued(jobId: string, message: string): Promise<void> {
    const job = await this.readJob(jobId);
    if (!job || (job.status !== "queued" && job.status !== "running")) return;
    await this.updateJob(jobId, {
      status: "failed",
      phase: "failed",
      message: "The component update failed",
      error: message,
      finishedAt: new Date().toISOString(),
    });
  }

  /** Modification stamps used by the event stream to notice updater progress. */
  async jobStamps(): Promise<Map<string, string>> {
    const stamps = new Map<string, string>();
    if (!this.installed || !this.prefix) return stamps;
    const directory = join(this.prefix, "run", "jobs");
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return stamps;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const jobId = name.slice(0, -".json".length);
      if (!JOB_ID_PATTERN.test(jobId)) continue;
      try {
        const info = await stat(join(directory, name));
        stamps.set(jobId, `${info.mtimeMs}:${info.size}`);
      } catch {
        // A job removed between readdir and stat is simply not part of this snapshot.
      }
    }
    return stamps;
  }
}
