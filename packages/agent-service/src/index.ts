import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { AgentService } from "./agents.js";
import { AuthFlowService } from "./auth-flows.js";
import { BLOCKING_JOB_STATUSES, ComponentService, SERVICE_API, isSemVerVersion, type ComponentAction } from "./components.js";
import { AuthService } from "./auth.js";
import { arkHome, ensurePiArkAgentState, ensureWorkspaceState, loadConfig, loadGlobalPreferences, loadMemoryDefaults, migrateLegacyDesktopData, piArkAgentDir, saveApprovalSettings, saveCacheRetentionPreference, saveWorkspaceDefinitions, saveGlobalPreferences, saveGlobalProjectInstructions, saveGlobalSystemPrompt, saveMemoryDefaults, saveTerminalSettings, type TerminalSettings, type GlobalPreferences, type WorkspaceDefinition } from "./config.js";
import { createSessionGroup, deleteSessionGroup, listSessionGroups, moveSessionGroup, renameSessionGroup } from "./session-metadata.js";
import { parseSessionSearchFilters, searchSessions } from "./session-search.js";
import { DEFAULT_AUTO_NAME_PROMPT } from "./session-automation-settings.js";
import { getApprovalSettingsView, saveWorkspaceApprovalSettings } from "./approval-settings.js";
import { McpService } from "./mcp.js";
import { SkillService } from "./skills.js";
import { ExtensionService } from "./extensions.js";
import { createResourceLoader } from "./resource-loader.js";
import { ensureProviderPluginState } from "./provider-plugins.js";
import { PiCoreService } from "./pi-core.js";
import { SettingsService, type GlobalAgentDefaultsInput, type GlobalSettingsInput, type ModelPreferencesInput } from "./settings.js";
import { TerminalService } from "./terminal.js";
import { discoverTerminalProfiles } from "./terminal-shells.js";
import { WorkspaceService } from "./workspaces.js";
import { startHeartbeat } from "./websocket-heartbeat.js";
import { closeSocket, sendJson, SseSubscribers } from "./outbound-flow.js";
import { resolveFileLinks } from "./file-links.js";
import { FileSearchIndex } from "./file-search.js";
import { WorkspaceMemory } from "./workspace-memory.js";
import { registerMemoryDiagnostics } from "./memory-diagnostics.js";
import { registerMemoryRoutes } from "./memory-routes.js";
import { loadProjectInstructionsSettings, projectInstructionsContent } from "./project-instructions.js";
import { installSseEventNameNormalization } from "./sse-event-names.js";
import { FaultChannelLimiter, accessLogPayload, requestSerializer, responseSerializer, shouldSkipAccessLog, stripQuery } from "./access-log.js";
import { startLogRotation, type LogRotationHandle } from "./log-rotation.js";

// The Right Code relay closes failed streams with frames that carry no `event:` line, which the Anthropic SSE reader drops.
installSseEventNameNormalization();

const packageVersion = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
const serverDir = dirname(fileURLToPath(import.meta.url));
const componentService = await ComponentService.create();
const bundledWebDist = join(serverDir, "agents-web");
const sourceWebDist = resolve(serverDir, "../../../lib/agents-web");
await componentService.initializeWebRoot({
  serverDir,
  envDir: process.env.ARKCODE_WEB_DIR,
  bundledDir: bundledWebDist,
  sourceDir: sourceWebDist,
  packageVersion,
});

const previousAgentDir = process.env.ARKCODE_MIGRATE_AGENT_DIR || process.env.PI_CODING_AGENT_DIR;
await ensurePiArkAgentState(previousAgentDir);
await migrateLegacyDesktopData();
await ensureProviderPluginState();
process.env.PI_CODING_AGENT_DIR = piArkAgentDir;
const config = await loadConfig();
const [key, cert] = await Promise.all([readFile(config.tls.keyPath), readFile(config.tls.certPath)]);
// One access record per request instead of the two records of the Fastify default: the request line
// is written by the onResponse hook below, and the serializers drop host and socket data.
const app = Fastify({
    disableRequestLogging: true,
    https: { key, cert },
    bodyLimit: 1024 * 1024,
    logger: { level: "info", serializers: { req: requestSerializer, res: responseSerializer } },
});
let logRotation: LogRotationHandle | undefined;
const auth = new AuthService(config.auth.username, config.auth.passwordHash, join(arkHome, "auth-sessions.json"));
await auth.initialize();
const workspaces = new WorkspaceService(config.workspaces, config.workspaceKeys);
const saveWorkspaces = () => saveWorkspaceDefinitions(workspaces.list(), workspaces.registrationKeys());
if (await workspaces.initializeIdentities((message) => app.log.warn(message))) await saveWorkspaces();
const terminals = new TerminalService(workspaces, (message) => app.log.warn(message));
app.addHook("onClose", async () => {
    logRotation?.stop();
    terminals.dispose();
});
const settings = await SettingsService.create(config.workspaces[0]?.path || process.cwd());
const piCore = new PiCoreService(componentService);
const authFlows = new AuthFlowService((providerId, interaction) => settings.loginSubscription(providerId, interaction));
let workspaceUpdate: Promise<void> = Promise.resolve();
function updateWorkspaces<T>(action: () => Promise<T>): Promise<T> {
  const task = workspaceUpdate.then(action);
  workspaceUpdate = task.then(() => undefined, () => undefined);
  return task;
}
const closingWorkspaces = new Set<string>();
const pendingMemoryStoreCalls = new Map<string, number>();
function ensureMemoryStore(workspace: WorkspaceDefinition): Promise<string> {
  // Close waits for Agent tools, so those tools cannot queue behind their own Workspace close.
  const { id } = workspace;
  if (closingWorkspaces.has(id)) return Promise.reject(Object.assign(new Error("Workspace is closing"), { statusCode: 409 }));
  pendingMemoryStoreCalls.set(id, (pendingMemoryStoreCalls.get(id) ?? 0) + 1);
  return updateWorkspaces(async () => {
    const current = workspaces.currentRegistration(workspace);
    if (!current) throw Object.assign(new Error("Workspace is no longer registered"), { statusCode: 404 });
    return workspaces.ensureMemoryStore(current.id, saveWorkspaces);
  }).finally(() => {
    const remaining = pendingMemoryStoreCalls.get(id)! - 1;
    if (remaining === 0) pendingMemoryStoreCalls.delete(id);
    else pendingMemoryStoreCalls.set(id, remaining);
  });
}

const memory = new WorkspaceMemory(join(arkHome, "memory"), undefined, loadMemoryDefaults);
// The statuses endpoint answers from in-memory handle state, so the service reports the workspaces
// whose status changed and a client fetches the statuses once per change instead of once per second.
const agents = new AgentService(settings, workspaces, memory, ensureMemoryStore, (workspaceId) => broadcast("session-status-changed", { workspaceId }));
agents.subagents.store.enableSummaryIndex(arkHome);
const skills = new SkillService(workspaces, () => agents.reloadIdleSessions());
const mcp = new McpService(() => agents.reloadIdleSessions());
const extensions = new ExtensionService(workspaces, async (workspace) => {
  const preferences = await loadGlobalPreferences();
  return createResourceLoader({ workspace, globalAppend: preferences.agent.systemPrompt.append, contextFilesInSystemPrompt: preferences.agent.projectInstructions.mode === "system" });
}, () => agents.reloadIdleSessions());
const fileSearch = new FileSearchIndex();
// Build the file index of every configured workspace off the request path, so the first `@` in a
// composer answers from a ready index instead of waiting for a build.
for (const workspace of config.workspaces) fileSearch.warm(workspace.path);
await mcp.ensureConfig();

async function releaseWorkspace(workspace: WorkspaceDefinition): Promise<void> {
  // Keep re-registration queued until every resource has finished closing, even on failure.
  const releases = await Promise.allSettled([
    terminals.closeWorkspace(workspace.id),
    agents.closeWorkspace(workspace),
    fileSearch.closeWorkspace(workspace.path),
    mcp.closeWorkspace(workspace.id),
  ]);
  const failure = releases.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

function workspaceFromQuery(workspaceId?: string) {
  if (!workspaceId) throw Object.assign(new Error("A workspace id is required"), { statusCode: 400 });
  return workspaces.get(workspaceId);
}

/** Resolves the optional workspace id of a model settings request; an unknown id answers 404. */
function optionalWorkspaceFromQuery(workspaceId?: string) {
  return workspaceId ? workspaces.get(workspaceId) : undefined;
}

function modelWorkspaceId(workspaceId?: string): string | undefined {
  return optionalWorkspaceFromQuery(workspaceId)?.id;
}

function contentDispositionFilename(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

await app.register(cookie);
// maxPayload 0 disables the websocket message size limit, so large base64 attachments fit in one prompt frame.
await app.register(websocket, { options: { maxPayload: 0 } });

const sseSubscribers = new SseSubscribers();
function broadcast(event: string, data: unknown): void {
  sseSubscribers.broadcast(event, data);
}

app.addHook("onRequest", async (request, reply) => {
  if (request.url.startsWith("/api/")) componentService.recordClient(request.headers);
  const route = request.routeOptions.url;
  const protectedPath = request.url.startsWith("/api/") || request.url.startsWith("/ws/") || route?.startsWith("/api/") || route?.startsWith("/ws/");
  const publicPath = request.url === "/api/health" || request.url === "/api/auth/login";
  if (!protectedPath || publicPath) return;
  const componentManagement = componentService.installed && (route === "/api/components" || route?.startsWith("/api/components/"));
  // Keep query options such as deleteMemory exclusive to cookie-authenticated requests.
  const workspaceManagement = !/[?#;]/.test(request.url) && (
    (request.method === "GET" && route === "/api/workspaces") ||
    (request.method === "DELETE" && route === "/api/workspaces/:workspaceId")
  );
  if ((componentManagement || workspaceManagement) && componentService.managementAuthorized(request)) return;
  if (!auth.authenticated(request, reply)) await reply.code(401).send({ error: "Authentication required" });
});

app.addHook("onResponse", async (request, reply) => {
  if (shouldSkipAccessLog(request.method, request.url, reply.statusCode)) return;
  request.log.info(accessLogPayload(request, reply), "request completed");
});

/** Writes the aggregated failures of one key once, after the aggregation window of that key closed. */
const faultLog = new FaultChannelLimiter((record) => app.log.error(record, "request failed repeatedly"));
app.addHook("onClose", async () => faultLog.stop());

app.setErrorHandler((error, request, reply) => {
  const appError = error instanceof Error ? error : new Error("Unknown server error");
  // The route pattern keeps the key stable when the url carries a workspace, session or job id.
  const route = request.routeOptions.url ?? stripQuery(request.url);
  if (faultLog.note(appError.message, route)) app.log.error(error);
  const statusCode = "statusCode" in appError && typeof appError.statusCode === "number" ? appError.statusCode : 500;
  reply.code(statusCode).send({ error: statusCode === 500 ? "Internal server error" : appError.message });
});

app.get("/api/health", async () => ({ status: "ok", version: packageVersion, home: arkHome, osHome: homedir(), serviceApi: SERVICE_API, webVersion: componentService.healthWebVersion() }));
app.post<{ Body: { username?: string; password?: string } }>("/api/auth/login", async (request, reply) => {
  const { username = "", password = "" } = request.body || {};
  if (!(await auth.login(username, password, reply))) return reply.code(401).send({ error: "Invalid username or password" });
  return { authenticated: true };
});
app.post("/api/auth/logout", async (request, reply) => {
  await auth.logout(request, reply);
  return { authenticated: false };
});
app.get("/api/auth/session", async () => ({ authenticated: true, username: config.auth.username }));
registerMemoryDiagnostics(app, { agents, terminals, sseSubscribers });

app.get("/api/workspaces", async () => ({ workspaces: workspaces.list() }));
app.get<{ Querystring: { path: string } }>("/api/directories", async (request) => workspaces.suggestDirectories(request.query.path || ""));
app.post<{ Body: { name?: string; path: string } }>("/api/workspaces", (request, reply) => updateWorkspaces(async () => {
  const previous = workspaces.list();
  const workspace = await workspaces.add(request.body || { path: "" }, async (existing) => {
    if (closingWorkspaces.has(existing.id)) throw Object.assign(new Error("Workspace is already closing"), { statusCode: 409 });
    // An Agent tool may have queued behind this POST while add was checking workspace paths.
    if (pendingMemoryStoreCalls.has(existing.id)) {
      throw Object.assign(new Error("Workspace memory operations are pending. Retry relocation when they finish."), { statusCode: 409 });
    }
    closingWorkspaces.add(existing.id);
    try { await releaseWorkspace(existing); }
    finally { closingWorkspaces.delete(existing.id); }
  });
  try {
    await ensureWorkspaceState(workspace);
    await saveWorkspaces();
  } catch (error) {
    workspaces.replaceOrder(previous);
    throw error;
  }
  fileSearch.warm(workspace.path);
  return reply.code(201).send(workspace);
}));
app.patch<{ Params: { workspaceId: string }; Body: { name: string } }>("/api/workspaces/:workspaceId", (request) => updateWorkspaces(async () => {
  const previous = workspaces.get(request.params.workspaceId);
  const workspace = workspaces.rename(request.params.workspaceId, request.body?.name);
  try { await saveWorkspaces(); }
  catch (error) { workspaces.rename(previous.id, previous.name); throw error; }
  return workspace;
}));
app.post<{ Params: { workspaceId: string }; Body: { direction?: unknown } }>("/api/workspaces/:workspaceId/move", (request) => updateWorkspaces(async () => {
  const direction = request.body?.direction;
  if (direction !== "up" && direction !== "down") throw Object.assign(new Error("Direction must be up or down"), { statusCode: 400 });
  const previous = workspaces.list();
  workspaces.move(request.params.workspaceId, direction);
  try { await saveWorkspaces(); }
  catch (error) { workspaces.replaceOrder(previous); throw error; }
  return { workspaces: workspaces.list() };
}));
app.delete<{ Params: { workspaceId: string }; Querystring: { deleteMemory?: string } }>("/api/workspaces/:workspaceId", (request, reply) => {
  const { workspaceId } = request.params;
  if (closingWorkspaces.has(workspaceId)) return reply.code(409).send({ error: "Workspace is already closing" });
  closingWorkspaces.add(workspaceId);
  return updateWorkspaces(async () => {
    const previous = workspaces.list();
    const workspace = workspaces.remove(workspaceId);
    try {
      await saveWorkspaces();
      if (request.query.deleteMemory === "true") await memory.purge(workspace.memoryStoreId);
    } catch (error) {
      workspaces.replaceOrder(previous);
      await saveWorkspaces().catch((restoreError) => app.log.error(restoreError));
      throw error;
    }
    await releaseWorkspace(workspace);
    return reply.code(204).send();
  }).finally(() => closingWorkspaces.delete(workspaceId));
});
registerMemoryRoutes(app, {
  memory, workspaces, ensureStore: ensureMemoryStore, loadDefaults: loadMemoryDefaults, saveDefaults: saveMemoryDefaults,
  sourceStatus: (workspace, source) => agents.memorySourceStatus(workspace, source),
});
app.get<{ Querystring: { workspaceId?: string } }>("/api/settings/global", async (request) => settings.getGlobal(modelWorkspaceId(request.query.workspaceId)));
app.get("/api/settings/session-automation", async () => ({ settings: (await loadGlobalPreferences()).sessionAutomation, defaultPrompt: DEFAULT_AUTO_NAME_PROMPT }));
app.put<{ Body: unknown }>("/api/settings/session-automation", async (request) => ({ settings: await settings.saveSessionAutomation(request.body), defaultPrompt: DEFAULT_AUTO_NAME_PROMPT }));
app.get<{ Querystring: { latest?: string } }>("/api/settings/release", async (request) => piCore.info(request.query.latest === "true"));
app.post("/api/settings/release/update", async () => { throw Object.assign(new Error("Ark Code service updates use /api/components/agent-service/update"), { statusCode: 409 }); });
app.post("/api/settings/release/restart", async () => { throw Object.assign(new Error("Ark Code service restarts use /api/components"), { statusCode: 409 }); });
app.post("/api/settings/release/rollback", async () => { throw Object.assign(new Error("Ark Code service rollbacks use /api/components/agent-service/rollback"), { statusCode: 409 }); });

function componentJobPayload(job: { jobId: string; logPath?: string; action: string; component: string }) {
  return { jobId: job.jobId, logPath: job.logPath, component: job.component, action: job.action };
}

/** Spawns an internal Ark Code CLI run detached, with its output appended to `logPath`. */
function spawnArkcodeCli(prefix: string, argumentsList: string[], logPath: string): ChildProcess {
  mkdirSync(join(prefix, "logs"), { recursive: true });
  const logHandle = openSync(logPath, "a");
  try {
    const environment = componentCliEnvironment(prefix);
    return spawn(process.execPath, [join(prefix, "bin", "arkcode.mjs"), ...argumentsList], {
      cwd: prefix,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logHandle, logHandle],
      env: environment,
    });
  } finally {
    closeSync(logHandle);
  }
}

function componentCliEnvironment(prefix: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, ARKCODE_INSTALL_PREFIX: prefix, ARKCODE_HOME: arkHome };
  if (process.env.ARKCODE_RELEASE_FEED) environment.ARKCODE_RELEASE_FEED = process.env.ARKCODE_RELEASE_FEED;
  return environment;
}

/** Ends the helper and its children, so a helper that never took over leaves nothing behind. */
function endProcessTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    // The helper is detached, so its process group id equals its pid.
    else process.kill(-pid, "SIGKILL");
  } catch (error) {
    app.log.warn({ err: error }, `component restart: cannot end the restart helper ${pid}`);
  }
}

async function startComponentJob(action: ComponentAction, body: { version?: unknown; allowPrerelease?: unknown }) {
  if (!componentService.installed || !componentService.prefix) {
    throw Object.assign(new Error("Ark Code updates require an installed release"), { statusCode: 409 });
  }
  const blocking = (await componentService.listJobs(100)).find((job) => BLOCKING_JOB_STATUSES.includes(job.status));
  if (blocking) {
    const waiting = blocking.status === "ready" ? ` Job ${blocking.jobId} is installed and waits for its restart.` : "";
    throw Object.assign(new Error(`Another Ark Code component job is active (job ${blocking.jobId}).${waiting}`), { statusCode: 409 });
  }
  const requested = body.version;
  if (requested !== undefined && requested !== null && requested !== "" && !isSemVerVersion(requested)) {
    throw Object.assign(new Error("version must be a SemVer version"), { statusCode: 400 });
  }
  const targetVersion = typeof requested === "string" && requested.length > 0 ? requested : undefined;
  const allowPrerelease = action === "update" && body.allowPrerelease !== false;
  const job = await componentService.createJob({ component: "agent-service", action, targetVersion, allowPrerelease });
  const logPath = job.logPath;
  if (!logPath) throw Object.assign(new Error("The component job has no log path"), { statusCode: 500 });
  const prefix = componentService.prefix;
  try {
    const child = spawnArkcodeCli(prefix, ["__update", "--job", job.jobId, "--until", "install"], logPath);
    child.on("error", (error) => {
      void componentService.markJobFailedIfQueued(job.jobId, `The component updater could not start: ${error.message}`).catch((failure) => app.log.warn(failure));
    });
    child.on("close", (code) => {
      if (code !== 0) void componentService.markJobFailedIfQueued(job.jobId, `The component updater exited with code ${code}.`).catch((failure) => app.log.warn(failure));
    });
    child.unref();
  } catch (error) {
    await componentService.markJobFailedIfQueued(job.jobId, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw Object.assign(new Error("The component updater could not be started"), { statusCode: 500 });
  }
  broadcast("job-changed", job);
  return componentJobPayload({ ...job, logPath });
}

app.get("/api/components", async () => componentService.view(packageVersion));
app.get<{ Params: { jobId: string } }>("/api/components/jobs/:jobId", async (request, reply) => {
  const job = await componentService.readJob(request.params.jobId);
  if (!job) return reply.code(404).send({ error: "Job not found" });
  return job;
});
/**
 * Attaches one response to the server sent event channel: the stream headers, a connected comment so
 * the client opens the stream, and the heartbeat that keeps an idle proxy or load balancer from
 * closing the connection. Every frame comes from `broadcast`, so both event endpoints share it.
 */
function attachEventStream(request: FastifyRequest, reply: FastifyReply): void {
  reply.hijack();
  const response = reply.raw;
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  sseSubscribers.attach(request.raw, response);
}

app.get("/api/components/events", async (request, reply) => attachEventStream(request, reply));
// The status change channel. Each frame carries one workspace id and no status payload, because the
// client fetches `/api/workspaces/:workspaceId/session-statuses` once per frame. The path is listed in
// `SKIPPED_PATHS` of `access-log.ts`, so the stream request writes no access log record and the frames
// that travel over it are raw response writes rather than requests.
app.get("/api/events", async (request, reply) => attachEventStream(request, reply));
app.post<{ Body: { version?: unknown; allowPrerelease?: unknown } }>("/api/components/agent-service/update", async (request, reply) => {
  const job = await startComponentJob("update", request.body ?? {});
  return reply.code(202).send(job);
});
app.post<{ Body: { version?: unknown } }>("/api/components/agent-service/rollback", async (request, reply) => {
  const job = await startComponentJob("rollback", request.body ?? {});
  return reply.code(202).send(job);
});
/**
 * Reports the release feed candidate of the agent service. A feed failure answers 502 with the CLI
 * error in `reason`, and the previous cached answer stays in place for later reads.
 */
app.get<{ Querystring: { refresh?: string; allowPrerelease?: string } }>("/api/components/agent-service/candidate", async (request, reply) => {
  try {
    const allowPrerelease = request.query.allowPrerelease === undefined ? true : request.query.allowPrerelease !== "false";
    return await componentService.candidateView(packageVersion, { refresh: request.query.refresh === "true", allowPrerelease });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return reply.code(502).send({ error: "The release feed could not be read", reason });
  }
});
/**
 * Starts the confirmed restart. The service ends only after the restart helper recorded its takeover
 * in `run/restart.json` with a live pid, so a failed takeover leaves the service running.
 */
app.post<{ Body: { jobId?: unknown } }>("/api/components/agent-service/restart", async (request, reply) => {
  if (!componentService.installed || !componentService.prefix) {
    throw Object.assign(new Error("Ark Code service restarts require an installed release"), { statusCode: 409 });
  }
  const jobId = typeof request.body?.jobId === "string" ? request.body.jobId.trim() : "";
  if (!jobId) throw Object.assign(new Error("jobId is required"), { statusCode: 400 });
  const job = await componentService.readJob(jobId);
  if (!job) throw Object.assign(new Error(`The component job ${jobId} does not exist`), { statusCode: 404 });
  if (job.status !== "ready") {
    throw Object.assign(new Error(`The component job ${job.jobId} is ${job.status}, and a restart needs the ready status`), { statusCode: 409 });
  }
  if (componentService.restartHandshakeExists()) {
    throw Object.assign(new Error("A restart helper already recorded a takeover for this install"), { statusCode: 409 });
  }
  const prefix = componentService.prefix;
  const logPath = join(prefix, "logs", `restart-${job.jobId}.log`);
  let child: ChildProcess;
  try {
    child = spawnArkcodeCli(prefix, ["__switch", "--job", job.jobId], logPath);
  } catch (error) {
    throw Object.assign(new Error(`The restart helper could not be started: ${error instanceof Error ? error.message : String(error)}`), { statusCode: 500 });
  }
  child.unref();
  let spawnFailure: string | undefined;
  const spawnFailed = new Promise<void>((resolvePromise) => {
    child.once("error", (error) => {
      spawnFailure = error.message;
      resolvePromise();
    });
  });
  const helperPid = await Promise.race([
    componentService.awaitRestartHandshake(job.jobId, RESTART_HANDSHAKE_TIMEOUT_MS),
    spawnFailed.then(() => undefined),
  ]);
  if (helperPid === undefined) {
    endProcessTree(child.pid);
    await componentService.clearRestartHandshake();
    const detail = spawnFailure ? ` The helper failed to start: ${spawnFailure}.` : "";
    throw Object.assign(new Error(`The restart helper did not take over within ${RESTART_HANDSHAKE_TIMEOUT_MS} ms, so the service keeps running.${detail} The log is ${logPath}.`), { statusCode: 503 });
  }
  // The helper owns the takeover now; this process ends through the existing graceful shutdown.
  const timer = setTimeout(() => process.emit("SIGTERM", "SIGTERM"), RESTART_EXIT_DELAY_MS);
  timer.unref();
  return reply.code(202).send({ restarting: true });
});
/** Cancels a job through the CLI, so every registry and lock write stays in the CLI's hands. */
app.post<{ Body: { jobId?: unknown } }>("/api/components/agent-service/cancel", async (request) => {
  if (!componentService.installed || !componentService.prefix) {
    throw Object.assign(new Error("Ark Code update cancels require an installed release"), { statusCode: 409 });
  }
  const jobId = typeof request.body?.jobId === "string" ? request.body.jobId.trim() : "";
  if (!jobId) throw Object.assign(new Error("jobId is required"), { statusCode: 400 });
  const prefix = componentService.prefix;
  const result = spawnSync(process.execPath, [join(prefix, "bin", "arkcode.mjs"), "update", "service", "--cancel", "--job", jobId], {
    cwd: prefix,
    env: componentCliEnvironment(prefix),
    timeout: CANCEL_TIMEOUT_MS,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
    const detail = stderr || result.error?.message || `the cancel command exited with code ${result.status}`;
    throw Object.assign(new Error(detail), { statusCode: 409 });
  }
  const job = await componentService.readJob(jobId);
  if (job) broadcast("job-changed", job);
  return { cancelled: true };
});
app.post("/api/components/agent-service/shutdown", async (request, reply) => {
  if (!componentService.installed) return reply.code(409).send({ error: "Ark Code service shutdowns require an installed release" });
  if (!componentService.managementAuthorized(request)) return reply.code(403).send({ error: "A loopback management token is required" });
  const timer = setTimeout(() => process.emit("SIGTERM", "SIGTERM"), 200);
  timer.unref();
  return reply.code(202).send({ restarting: true });
});
app.get<{ Querystring: { provider: string } }>("/api/settings/models", async (request) => ({ models: settings.getModels(request.query.provider) }));
app.get("/api/settings/provider-plugins", async () => settings.getProviderPlugins());
app.post<{ Querystring: { workspaceId?: string } }>("/api/settings/provider-plugins/reload", async (request) => {
  const workspaceId = modelWorkspaceId(request.query.workspaceId);
  await settings.reloadProviderPlugins();
  await agents.reloadIdleSessions();
  return { plugins: await settings.getProviderPlugins(), global: await settings.getGlobal(workspaceId), preferences: await settings.getModelPreferences(workspaceId) };
});
app.post<{ Querystring: { workspaceId?: string }; Body: { pluginId?: unknown; name?: unknown; apiKey?: unknown } }>("/api/settings/provider-instances", async (request) => {
  const workspaceId = modelWorkspaceId(request.query.workspaceId);
  const result = await settings.createProviderInstance(request.body ?? {});
  await agents.reloadIdleSessions();
  return { ...result, global: await settings.getGlobal(workspaceId), preferences: await settings.getModelPreferences(workspaceId) };
});
app.delete<{ Params: { providerId: string }; Querystring: { workspaceId?: string } }>("/api/settings/provider-instances/:providerId", async (request) => {
  const workspaceId = modelWorkspaceId(request.query.workspaceId);
  const result = await settings.deleteProviderInstance(request.params.providerId);
  await agents.reloadIdleSessions();
  return { ...result, global: await settings.getGlobal(workspaceId), preferences: await settings.getModelPreferences(workspaceId) };
});
app.get<{ Querystring: { workspaceId?: string } }>("/api/settings/model-preferences", async (request) => settings.getModelPreferences(modelWorkspaceId(request.query.workspaceId)));
app.put<{ Body: ModelPreferencesInput }>("/api/settings/model-preferences", async (request) => {
  const body = request.body;
  const workspaceId = modelWorkspaceId(body?.workspaceId);
  const saved = await settings.saveModelPreferences({ ...body, workspaceId });
  // Open idle Sessions of the workspace reload their runtime so they start with the new model scope.
  if (workspaceId) await agents.reloadIdleSessions(workspaceId);
  return saved;
});
app.post<{ Querystring: { workspaceId?: string } }>("/api/settings/models/refresh", async (request) => settings.refreshModels(modelWorkspaceId(request.query.workspaceId)));
app.get<{ Querystring: { workspaceId?: string } }>("/api/settings/session-models", async (request) => ({ models: await settings.getSessionModels(modelWorkspaceId(request.query.workspaceId)) }));
app.post<{ Params: { providerId: string }; Body: { apiKey: string } }>("/api/settings/providers/:providerId/api-key", async (request) => settings.loginApiKey(request.params.providerId, request.body?.apiKey));
app.delete<{ Params: { providerId: string } }>("/api/settings/providers/:providerId/credential", async (request) => settings.disconnectProvider(request.params.providerId));
app.post<{ Body: { providerId: string } }>("/api/settings/subscription-logins", async (request, reply) => reply.code(201).send(authFlows.start(request.body?.providerId)));
app.get<{ Params: { flowId: string } }>("/api/settings/subscription-logins/:flowId", async (request) => authFlows.get(request.params.flowId));
app.post<{ Params: { flowId: string }; Body: { promptId: string; value: string } }>("/api/settings/subscription-logins/:flowId/answer", async (request) => authFlows.answer(request.params.flowId, request.body?.promptId, request.body?.value));
app.delete<{ Params: { flowId: string } }>("/api/settings/subscription-logins/:flowId", async (request, reply) => { authFlows.cancel(request.params.flowId); return reply.code(204).send(); });
app.put<{ Body: GlobalSettingsInput }>("/api/settings/global", async (request) => settings.saveGlobal(request.body));
app.put<{ Body: GlobalAgentDefaultsInput }>("/api/settings/agent-defaults", async (request) => settings.saveAgentDefaults(request.body));
app.get("/api/settings/system-prompt", async () => agents.getGlobalSystemPrompt(workspaces.list()[0] || { id: "global-preview", name: "Global preview", path: process.cwd() }));
app.put<{ Body: GlobalPreferences["agent"]["systemPrompt"] }>("/api/settings/system-prompt", async (request) => saveGlobalSystemPrompt(request.body));
function projectInstructionsResponse(settings: GlobalPreferences["agent"]["projectInstructions"]) {
  const workspace = workspaces.list()[0] || { id: "global-preview", name: "Global preview", path: process.cwd() };
  const { content, files } = projectInstructionsContent(workspace, settings);
  return { settings, files, preview: settings.mode === "message" ? content : "" };
}
app.get("/api/settings/project-instructions", async () => projectInstructionsResponse(await loadProjectInstructionsSettings()));
app.put<{ Body: GlobalPreferences["agent"]["projectInstructions"] }>("/api/settings/project-instructions", async (request) => projectInstructionsResponse((await saveGlobalProjectInstructions(request.body)).agent.projectInstructions));
function terminalSettingsResponse(terminal: TerminalSettings) {
  return { settings: terminal, profiles: discoverTerminalProfiles({ env: { ...process.env, ...terminal.env } }), platform: process.platform };
}
app.get("/api/settings/terminal", async () => terminalSettingsResponse((await loadGlobalPreferences()).terminal));
app.put<{ Body: TerminalSettings }>("/api/settings/terminal", async (request) => terminalSettingsResponse(await saveTerminalSettings(request.body)));
app.get("/api/settings/preferences", async () => loadGlobalPreferences());
app.put<{ Body: { value?: unknown } }>("/api/settings/cache-retention", async (request) => ({ cacheRetention: await saveCacheRetentionPreference(request.body?.value) }));
app.get<{ Querystring: { workspaceId?: string } }>("/api/settings/model-presets", async (request) => settings.getModelPresets(modelWorkspaceId(request.query.workspaceId)));
app.put<{ Body: { workspaceId?: unknown } }>("/api/settings/model-presets", async (request) => {
  const body = request.body ?? {};
  const workspaceId = modelWorkspaceId(typeof body.workspaceId === "string" ? body.workspaceId : undefined);
  const saved = await settings.saveModelPresets(body, workspaceId);
  agents.broadcastModelPresets(workspaceId, saved);
  await agents.reloadIdleSessions(workspaceId);
  return { ...saved, source: workspaceId ? "workspace" as const : "global" as const };
});
app.put<{ Body: { files: GlobalPreferences["files"] } }>("/api/settings/preferences", async (request) => saveGlobalPreferences(request.body));
app.put<{ Body: { deleteCommands?: unknown; deleteCommandsDenyMessage?: unknown } }>("/api/settings/approvals", async (request) => saveApprovalSettings(request.body));
app.get<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId/approvals", async (request) => getApprovalSettingsView(workspaces.get(request.params.workspaceId)));
app.put<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId/approvals", async (request) => saveWorkspaceApprovalSettings(workspaces.get(request.params.workspaceId), request.body));
app.get<{ Querystring: { workspaceId?: string } }>("/api/skills", async (request) => skills.list(workspaceFromQuery(request.query.workspaceId)));
app.put<{ Body: unknown }>("/api/skills/selection", async (request) => {
  const saved = await skills.saveSelection(request.body);
  const workspace = skills.workspaceForSelection();
  const response = workspace ? await skills.list(workspace, saved.selection) : { builtin: [], global: [], workspace: [], diagnostics: [] };
  return { ...response, ...saved.selection, selection: saved.selection, reloaded: saved.reloaded };
});
app.post("/api/skills/reload", async () => ({ reloaded: await skills.reloadIdleSessions() }));
app.get<{ Querystring: { workspaceId?: string } }>("/api/extensions", async (request) => extensions.list(workspaceFromQuery(request.query.workspaceId)));
app.post("/api/extensions/reload", async () => ({ reloaded: await extensions.reloadIdleSessions() }));
app.get<{ Querystring: { workspaceId?: string } }>("/api/mcp", async (request) => mcp.list(workspaceFromQuery(request.query.workspaceId)));
app.put<{ Params: { name: string }; Body: { enabled?: unknown; workspaceId?: string } }>("/api/mcp/servers/:name/state", async (request) => {
  if (typeof request.body?.enabled !== "boolean") throw Object.assign(new Error("MCP server state must be a boolean"), { statusCode: 400 });
  await mcp.setEnabled(request.params.name, request.body.enabled, workspaceFromQuery(request.body?.workspaceId));
  return { ok: true };
});
app.put<{ Params: { name: string }; Body: { enabled?: unknown } }>("/api/mcp/servers/:name/advanced", async (request) => {
  if (typeof request.body?.enabled !== "boolean") throw Object.assign(new Error("Advanced capabilities state must be a boolean"), { statusCode: 400 });
  await mcp.setAdvanced(request.params.name, request.body.enabled);
  return { ok: true };
});
app.get("/api/mcp/configured", async () => ({ servers: await mcp.listConfigured() }));
app.get("/api/mcp/browser", async () => mcp.browserStatus());
app.post("/api/mcp/install-browser", async () => mcp.installBrowser());
app.get<{ Params: { workspaceId: string }; Querystring: { path?: string } }>("/api/workspaces/:workspaceId/files", async (request) => {
  const workspace = workspaces.get(request.params.workspaceId);
  const preferences = await loadGlobalPreferences();
  return { entries: await workspaces.listDirectory(workspace, request.query.path || "", preferences.files.showHiddenFiles) };
});
app.post<{ Params: { workspaceId: string }; Body: unknown }>("/api/workspaces/:workspaceId/file-links/resolve", async (request) => resolveFileLinks(workspaces, request.params.workspaceId, request.body));
app.get<{ Params: { workspaceId: string }; Querystring: { q?: string; limit?: string; refresh?: string } }>("/api/workspaces/:workspaceId/file-search", async (request) => {
  const workspace = workspaces.get(request.params.workspaceId);
  const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
  return fileSearch.search(workspace.path, request.query.q ?? "", { limit, refresh: request.query.refresh === "1" });
});
app.get<{ Params: { workspaceId: string }; Querystring: { path: string } }>("/api/workspaces/:workspaceId/file", async (request) => {
  if (!request.query.path) throw Object.assign(new Error("A file path is required"), { statusCode: 400 });
  const workspace = workspaces.get(request.params.workspaceId);
  const preferences = await loadGlobalPreferences();
  return workspaces.readFilePreview(workspace, request.query.path, preferences.files.maxPreviewSizeMb * 1024 * 1024);
});
app.get<{ Params: { workspaceId: string }; Querystring: { path: string } }>("/api/workspaces/:workspaceId/image", async (request, reply) => {
  if (!request.query.path) throw Object.assign(new Error("An image path is required"), { statusCode: 400 });
  const workspace = workspaces.get(request.params.workspaceId);
  const preferences = await loadGlobalPreferences();
  const image = await workspaces.readImage(workspace, request.query.path, preferences.files.maxPreviewSizeMb * 1024 * 1024);
  reply.header("X-Content-Type-Options", "nosniff").header("Cache-Control", "private, max-age=300").header("Content-Length", image.size).type(image.mimeType);
  return reply.send(image.content);
});
app.get<{ Params: { workspaceId: string }; Querystring: { path: string } }>("/api/workspaces/:workspaceId/download", async (request, reply) => {
  if (!request.query.path) throw Object.assign(new Error("A file path is required"), { statusCode: 400 });
  const download = await workspaces.downloadFile(workspaces.get(request.params.workspaceId), request.query.path);
  reply.header("X-Content-Type-Options", "nosniff").header("Content-Length", download.size).header("Content-Disposition", contentDispositionFilename(download.name)).type("application/octet-stream");
  return reply.send(download.content);
});

app.get<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId/terminals", async (request) => ({ terminals: terminals.list(request.params.workspaceId) }));
app.post<{ Params: { workspaceId: string }; Body: { cols?: number; rows?: number } }>("/api/workspaces/:workspaceId/terminals", async (request, reply) => {
  workspaces.get(request.params.workspaceId);
  const preferences = await loadGlobalPreferences();
  return reply.code(201).send(terminals.create(request.params.workspaceId, preferences.terminal, request.body || {}));
});
app.delete<{ Params: { workspaceId: string; terminalId: string } }>("/api/workspaces/:workspaceId/terminals/:terminalId", async (request, reply) => {
  terminals.close(request.params.workspaceId, request.params.terminalId);
  return reply.code(204).send();
});

app.get<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId/sessions", async (request) => ({
  sessions: await agents.list(workspaces.get(request.params.workspaceId)),
}));
app.get<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId/session-statuses", async (request) => ({
  statuses: agents.statuses(workspaces.get(request.params.workspaceId)),
}));
app.get<{ Params: { workspaceId: string }; Querystring: { q?: string; ai?: string; user?: string; subagent?: string; tool?: string } }>("/api/workspaces/:workspaceId/session-search", async (request) => {
  const workspace = workspaces.get(request.params.workspaceId);
  return searchSessions(workspace, {
    query: request.query.q ?? "",
    filters: parseSessionSearchFilters(request.query),
  }, () => !closingWorkspaces.has(workspace.id) && !!workspaces.currentRegistration(workspace));
});
app.post<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId/sessions", async (request, reply) => {
  const created = await agents.create(workspaces.get(request.params.workspaceId));
  return reply.code(201).send(created);
});
app.get<{ Params: { workspaceId: string } }>("/api/workspaces/:workspaceId/session-groups", async (request) => ({ groups: await listSessionGroups(workspaces.get(request.params.workspaceId)) }));
app.post<{ Params: { workspaceId: string }; Body: { name: string } }>("/api/workspaces/:workspaceId/session-groups", async (request, reply) => reply.code(201).send(await createSessionGroup(workspaces.get(request.params.workspaceId), request.body?.name)));
app.patch<{ Params: { workspaceId: string; groupId: string }; Body: { name: string } }>("/api/workspaces/:workspaceId/session-groups/:groupId", async (request) => renameSessionGroup(workspaces.get(request.params.workspaceId), request.params.groupId, request.body?.name));
app.delete<{ Params: { workspaceId: string; groupId: string } }>("/api/workspaces/:workspaceId/session-groups/:groupId", async (request, reply) => { await deleteSessionGroup(workspaces.get(request.params.workspaceId), request.params.groupId); return reply.code(204).send(); });
app.post<{ Params: { workspaceId: string; groupId: string }; Body: { direction?: unknown } }>("/api/workspaces/:workspaceId/session-groups/:groupId/move", async (request) => {
  const direction = request.body?.direction;
  if (direction !== "up" && direction !== "down") throw Object.assign(new Error("Direction must be up or down"), { statusCode: 400 });
  return { groups: await moveSessionGroup(workspaces.get(request.params.workspaceId), request.params.groupId, direction) };
});
app.post<{ Params: { workspaceId: string; sessionId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/autoname", async (request) => agents.autoName(workspaces.get(request.params.workspaceId), request.params.sessionId));
app.post<{ Params: { workspaceId: string; sessionId: string }; Body: { entryId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/fork", async (request, reply) => reply.code(201).send(await agents.fork(workspaces.get(request.params.workspaceId), request.params.sessionId, request.body?.entryId)));
app.post<{ Params: { workspaceId: string; sessionId: string }; Body: { entryId?: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/rollback", async (request) => agents.rollbackLatest(workspaces.get(request.params.workspaceId), request.params.sessionId, request.body?.entryId));
app.post<{ Params: { workspaceId: string; sessionId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/rollback/restore", async (request, reply) => { await agents.restoreRollback(workspaces.get(request.params.workspaceId), request.params.sessionId); return reply.code(204).send(); });
app.patch<{ Params: { workspaceId: string; sessionId: string; itemId: string }; Body: { direction?: "up" | "down"; mode?: "steering" | "followUp"; operationId?: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/queue/:itemId", async (request) => agents.updateQueue(workspaces.get(request.params.workspaceId), request.params.sessionId, request.params.itemId, request.body || {}, request.body?.operationId));
app.delete<{ Params: { workspaceId: string; sessionId: string; itemId: string }; Querystring: { operationId?: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/queue/:itemId", async (request) => agents.takeQueuedMessage(workspaces.get(request.params.workspaceId), request.params.sessionId, request.params.itemId, request.query.operationId));
app.post<{ Params: { workspaceId: string; sessionId: string }; Body: { operationId?: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/queue/merge-follow-ups", async (request) => agents.mergeFollowUps(workspaces.get(request.params.workspaceId), request.params.sessionId, request.body?.operationId));
app.patch<{ Params: { workspaceId: string; sessionId: string }; Body: { name?: string; pinned?: boolean; archived?: boolean; groups?: string[] } }>("/api/workspaces/:workspaceId/sessions/:sessionId", async (request) => {
  const patch: { name?: string; pinned?: boolean; archived?: boolean; groups?: string[] } = {};
  if (typeof request.body?.name === "string") patch.name = request.body.name;
  if (typeof request.body?.pinned === "boolean") patch.pinned = request.body.pinned;
  if (typeof request.body?.archived === "boolean") patch.archived = request.body.archived;
  if (Array.isArray(request.body?.groups) && request.body.groups.every((id) => typeof id === "string")) patch.groups = request.body.groups;
  if (Object.keys(patch).length === 0) throw Object.assign(new Error("Provide a session update"), { statusCode: 400 });
  return agents.updateSession(workspaces.get(request.params.workspaceId), request.params.sessionId, patch);
});
app.delete<{ Params: { workspaceId: string; sessionId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId", async (request, reply) => {
  await agents.delete(workspaces.get(request.params.workspaceId), request.params.sessionId);
  return reply.code(204).send();
});

app.get<{ Params: { workspaceId: string; sessionId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/subagents", async (request) => {
  const workspace = workspaces.get(request.params.workspaceId);
  await agents.subagents.store.load(workspace, request.params.sessionId);
  return agents.subagents.store.state(workspace, request.params.sessionId);
});
app.post<{ Params: { workspaceId: string; sessionId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/reload", async (request, reply) => {
  await agents.reloadSessionResources(workspaces.get(request.params.workspaceId), request.params.sessionId);
  return reply.code(204).send();
});
app.post<{ Params: { workspaceId: string; sessionId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/abort", async (request, reply) => {
  await agents.abort(workspaces.get(request.params.workspaceId), request.params.sessionId);
  return reply.code(204).send();
});
app.post<{ Params: { workspaceId: string; sessionId: string; toolCallId: string }; Body: { answers?: unknown } }>("/api/workspaces/:workspaceId/sessions/:sessionId/questions/:toolCallId/answer", async (request, reply) => {
  await agents.answerQuestion(workspaces.get(request.params.workspaceId), request.params.sessionId, request.params.toolCallId, request.body?.answers);
  return reply.code(204).send();
});
app.post<{ Params: { workspaceId: string; sessionId: string; toolCallId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/questions/:toolCallId/dismiss", async (request, reply) => {
  await agents.dismissQuestion(workspaces.get(request.params.workspaceId), request.params.sessionId, request.params.toolCallId);
  return reply.code(204).send();
});
app.post<{ Params: { workspaceId: string; sessionId: string; approvalId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/approvals/:approvalId/approve", async (request, reply) => {
  await agents.decideApproval(workspaces.get(request.params.workspaceId), request.params.sessionId, request.params.approvalId, true);
  return reply.code(204).send();
});
app.post<{ Params: { workspaceId: string; sessionId: string; approvalId: string } }>("/api/workspaces/:workspaceId/sessions/:sessionId/approvals/:approvalId/deny", async (request, reply) => {
  await agents.decideApproval(workspaces.get(request.params.workspaceId), request.params.sessionId, request.params.approvalId, false);
  return reply.code(204).send();
});

app.get<{ Params: { workspaceId: string; sessionId: string }; Querystring: { message?: string; start?: string; leafEntryId?: string; snapshotsOnly?: string; oneShot?: string; stream?: string } }>("/ws/agent/:workspaceId/:sessionId", { websocket: true }, (socket, request) => {
  const workspace = workspaces.get(request.params.workspaceId);
  const oneShot = request.query.oneShot === "1";
  const targetMessage = request.query.message?.trim() || undefined;
  const requestedStart = Number(request.query.start);
  const connection = agents.connect(workspace, request.params.sessionId, socket, { oneShot, targetMessage, leafEntryId: request.query.leafEntryId, snapshotsOnly: request.query.snapshotsOnly === "1", stream: request.query.stream, start: Number.isInteger(requestedStart) && requestedStart >= 0 ? requestedStart : undefined });
  const failed = (error: unknown) => {
    sendJson(socket, { type: "error", message: error instanceof Error ? error.message : "Agent connection failed" });
    closeSocket(socket);
  };
  // A one-shot socket never gains a command handler, even during a slow read or runtime fallback.
  if (oneShot) {
    void connection.then(() => closeSocket(socket), failed);
    return;
  }
  startHeartbeat(socket, { notice: true });
  const onMessage = async (raw: Buffer) => {
    try {
      const message = JSON.parse(raw.toString()) as { type?: string; text?: string; name?: string; provider?: string; model?: string; level?: string; value?: string; presetId?: string; instructions?: string; attachments?: Array<{ name: string; mimeType: string; data: string }>; toolCallId?: string; answers?: unknown; approvalId?: string; clientId?: string };
      const clientId = typeof message.clientId === "string" && message.clientId.trim() && message.clientId.trim().length <= 128 ? message.clientId.trim() : undefined;
      if (request.query.leafEntryId && message.type !== "load-earlier") throw Object.assign(new Error("Open the current conversation to send commands"), { statusCode: 409 });
      if (message.type === "prompt" && (message.text?.trim() || message.attachments?.length)) {
        let result: { disposition: "delivered" | "queued"; itemId?: string };
        try {
          result = await agents.prompt(workspace, request.params.sessionId, message.text || "", message.attachments || [], clientId);
        } catch (error) {
          if (clientId) sendJson(socket, { type: "prompt-ack", clientId, status: "rejected", error: error instanceof Error ? error.message : "Agent command failed" });
          throw error;
        }
        if (clientId) sendJson(socket, { type: "prompt-ack", clientId, status: result.disposition, ...(result.itemId ? { itemId: result.itemId } : {}) });
      }
      else if (message.type === "load-earlier") agents.loadEarlier(workspace, request.params.sessionId, socket);
      else if (message.type === "abort") await agents.abort(workspace, request.params.sessionId);
      else if (message.type === "compact") await agents.compact(workspace, request.params.sessionId, message.instructions);
      else if (message.type === "answer-question" && message.toolCallId) await agents.answerQuestion(workspace, request.params.sessionId, message.toolCallId, message.answers);
      else if (message.type === "dismiss-question" && message.toolCallId) await agents.dismissQuestion(workspace, request.params.sessionId, message.toolCallId);
      else if (message.type === "approve-tool" && message.approvalId) await agents.decideApproval(workspace, request.params.sessionId, message.approvalId, true);
      else if (message.type === "deny-tool" && message.approvalId) await agents.decideApproval(workspace, request.params.sessionId, message.approvalId, false);
      else if (message.type === "rename-session" && message.name?.trim()) await agents.updateSession(workspace, request.params.sessionId, { name: message.name });
      else if (message.type === "set-model" && message.provider && message.model) await agents.setModel(workspace, request.params.sessionId, message.provider, message.model);
      else if (message.type === "set-thinking-level" && message.level) await agents.setThinkingLevel(workspace, request.params.sessionId, message.level);
      else if (message.type === "set-cache-retention" && message.value) await agents.setCacheRetention(workspace, request.params.sessionId, message.value);
      else if (message.type === "set-model-preset" && message.presetId !== undefined) await agents.setModelPreset(workspace, request.params.sessionId, message.presetId);
      else sendJson(socket, { type: "error", message: "Unknown agent command" });
    } catch (error) {
      sendJson(socket, { type: "error", message: error instanceof Error ? error.message : "Agent command failed" });
    }
  };
  socket.on("message", onMessage);
  connection.catch(failed);
  socket.on("close", () => {
    socket.off("message", onMessage);
    void connection.then((disconnect) => disconnect()).catch(() => undefined);
  });
});

app.get<{ Params: { workspaceId: string } }>("/ws/terminal/:workspaceId", { websocket: true }, (socket, request) => {
  startHeartbeat(socket);
  const pending: Buffer[] = [];
  const bufferInput = (raw: Buffer) => pending.push(raw);
  socket.on("message", bufferInput);
  void loadGlobalPreferences().then((preferences) => {
    socket.off("message", bufferInput);
    if (socket.readyState === socket.OPEN) {
      terminals.openTemporary(request.params.workspaceId, socket, preferences.terminal);
      for (const raw of pending) socket.emit("message", raw);
    }
  }).catch((error) => {
    socket.off("message", bufferInput);
    sendJson(socket, { type: "error", message: error instanceof Error ? error.message : "Terminal connection failed" });
    closeSocket(socket);
  });
});
app.get<{ Params: { workspaceId: string; terminalId: string }; Querystring: { offset?: string; history?: string } }>("/ws/terminal/:workspaceId/:terminalId", { websocket: true }, (socket, request) => {
  startHeartbeat(socket);
  try { terminals.connect(request.params.workspaceId, request.params.terminalId, socket, request.query.offset ?? "0", request.query.history === "window"); }
  catch (error) {
    sendJson(socket, { type: "error", message: error instanceof Error ? error.message : "Terminal connection failed" });
    closeSocket(socket, 1008, "Terminal connection rejected");
  }
});

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

async function serveWebAsset(pathname: string, reply: import("fastify").FastifyReply) {
  const webRoot = componentService.currentWebRoot();
  const clean = pathname.replace(/^\/+/, "");
  let target = resolve(webRoot, clean || "index.html");
  if (target !== webRoot && !target.startsWith(webRoot + sep)) return reply.code(404).send();
  try {
    if (!(await stat(target)).isFile()) throw new Error("Not a file");
  } catch {
    if (extname(clean)) return reply.code(404).send();
    target = join(webRoot, "index.html");
  }
  reply.type(mimeTypes[extname(target)] || "application/octet-stream");
  if (/\.[a-f0-9]{8,}\./.test(target)) reply.header("Cache-Control", "public, max-age=31536000, immutable");
  else reply.header("Cache-Control", "no-cache");
  return reply.send(await readFile(target));
}
app.get("/", async (_request, reply) => serveWebAsset("", reply));
app.get<{ Params: { "*": string } }>("/*", async (request, reply) => serveWebAsset(request.params["*"], reply));

/** A download writes a job record per few hundred milliseconds, so one tick per second carries its progress. */
const COMPONENT_WATCH_INTERVAL_MS = 1_000;
const RESTART_HANDSHAKE_TIMEOUT_MS = 5_000;
const RESTART_EXIT_DELAY_MS = 300;
const CANCEL_TIMEOUT_MS = 10_000;
const INSTALLED_STATE_TTL_MS = 10 * 60_000;

let installedState: { value: boolean; readAt: number } | undefined;

/**
 * Reads the install state of the component service, refreshed at most once per
 * `INSTALLED_STATE_TTL_MS`. A watch tick asks this question on every run, and the answer of an
 * uninstalled service is `false`, which lets the tick return before any filesystem call.
 */
function installedNow(): boolean {
  const now = Date.now();
  if (!installedState || now - installedState.readAt >= INSTALLED_STATE_TTL_MS) {
    installedState = { value: componentService.installed, readAt: now };
  }
  return installedState.value;
}

let lastJobStamps = await componentService.jobStamps();
const componentWatcher = setInterval(() => {
  void (async () => {
    // An install prefix without components.json holds neither a registry nor jobs to watch.
    if (!installedNow()) return;
    const registryChanged = await componentService.refreshRegistry();
    if (registryChanged) broadcast("components-changed", { webVersion: componentService.webVersion() });
    const stamps = await componentService.jobStamps();
    for (const [jobId, stamp] of stamps) {
      if (lastJobStamps.get(jobId) === stamp) continue;
      const job = await componentService.readJob(jobId);
      if (job) broadcast("job-changed", job);
    }
    lastJobStamps = stamps;
  })().catch((error) => app.log.warn(error));
}, COMPONENT_WATCH_INTERVAL_MS);
componentWatcher.unref();

const SHUTDOWN_TIMEOUT_MS = 15_000;

/** Ends upgraded WebSocket connections, because app.close() does not terminate them. */
function terminateWebSockets(): void {
  const server = app.websocketServer;
  if (!server) return;
  for (const client of server.clients) {
    try {
      client.terminate();
    } catch (error) {
      app.log.warn({ err: error }, "agent-service: WebSocket terminate failed during shutdown");
    }
  }
}

let shutdownPromise: Promise<void> | undefined;
const shutdown = (trigger: string) => shutdownPromise ??= (async () => {
  app.log.info(`agent-service: shutdown started by ${trigger} (pid ${process.pid})`);
  clearInterval(componentWatcher);
  await componentService.flushClients().catch(() => undefined);
  terminals.dispose();
  await agents.dispose();
  terminateWebSockets();
  let shutdownTimer: NodeJS.Timeout | undefined;
  const closed = await Promise.race([
    app.close().then(() => "closed" as const),
    new Promise<"timeout">((resolve) => { shutdownTimer = setTimeout(() => resolve("timeout"), SHUTDOWN_TIMEOUT_MS); shutdownTimer.unref(); }),
  ]);
  if (shutdownTimer) clearTimeout(shutdownTimer);
  if (closed === "timeout") app.log.warn(`agent-service: app.close() did not finish within ${SHUTDOWN_TIMEOUT_MS} ms; exiting`);
})();
const exit = (trigger: string) => {
  void shutdown(trigger)
    .then(
      () => app.log.info(`agent-service: shutdown completed by ${trigger}`),
      (error: unknown) => app.log.error({ err: error }, `agent-service: shutdown by ${trigger} failed`),
    )
    .finally(() => process.exit(0));
};
process.once("SIGINT", () => exit("SIGINT"));
process.once("SIGTERM", () => exit("SIGTERM"));
process.once("SIGBREAK", () => exit("SIGBREAK"));
process.on("message", (message) => { if (typeof message === "object" && message !== null && "type" in message && message.type === "arkcode-shutdown") exit("IPC arkcode-shutdown"); });

try {
  const address = await app.listen(config.listen);
  app.log.info(`agent-service: listening on ${address} (pid ${process.pid})`);
} catch (error) {
  const code = error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
  const reason = code === "EADDRINUSE" ? "the listen address is already in use" : "the listen call failed";
  const detail = error instanceof Error ? error.message : String(error);
  const line = `agent-service: cannot listen on ${config.listen.host}:${config.listen.port} because ${reason} (pid ${process.pid}, code ${code ?? "unknown"}): ${detail}`;
  process.stderr.write(`${line}\n`);
  app.log.error(line);
  process.exit(1);
}

// The service log is the append file of descriptors 1 and 2, so rotation has to run inside this process.
logRotation = startLogRotation({ logPath: join(arkHome, "logs", "arkcode.log"), log: { warn: (obj, msg) => app.log.warn(obj, msg) } });
