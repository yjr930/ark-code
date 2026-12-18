import { withBasePath } from "./base-path";
import type { GlobalMemorySettingsResponse, MemoryConfirmation, MemoryDraft, MemoryEntry, MemoryEntryPatch, MemoryOverridesPatch, MemoryProposal, MemoryProposalReview, MemorySettings, MemorySnapshot, WorkspaceMemorySettingsResponse } from "./types";

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const defaultRequestTimeoutMs = 15_000;
/** Update, rollback, candidate check and job reads wait for downloads, installations and the update CLI, so they get a longer timeout. */
const longRequestTimeoutMs = 120_000;

/** The timeout abort uses status 0, which no HTTP response carries, so callers can tell it apart from an HTTP error. */
const requestTimeoutStatus = 0;

type RequestOptions = RequestInit & { timeoutMs?: number };

function timeoutMessage(timeoutMs: number): string {
  return `The Ark Code service did not respond within ${timeoutMs / 1000} seconds.`;
}

/**
 * Composes the caller signal with the timeout signal. `AbortSignal.any` handles this natively; the listener wiring keeps a caller abort working where it is unavailable.
 */
function composeSignals(timeoutSignal: AbortSignal, callerSignal: AbortSignal | null | undefined): { signal: AbortSignal; release: () => void } {
  if (!callerSignal) return { signal: timeoutSignal, release: () => undefined };
  if (typeof AbortSignal.any === "function") return { signal: AbortSignal.any([timeoutSignal, callerSignal]), release: () => undefined };
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (timeoutSignal.aborted || callerSignal.aborted) controller.abort();
  else {
    timeoutSignal.addEventListener("abort", abort);
    callerSignal.addEventListener("abort", abort);
  }
  return { signal: controller.signal, release: () => { timeoutSignal.removeEventListener("abort", abort); callerSignal.removeEventListener("abort", abort); } };
}

async function request<T>(path: string, init?: RequestOptions): Promise<T> {
  const { timeoutMs = defaultRequestTimeoutMs, ...fetchInit } = init ?? {};
  const headers = new Headers(fetchInit.headers);
  if (fetchInit.body != null && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const composed = composeSignals(controller.signal, fetchInit.signal);
  try {
    const response = await fetch(withBasePath(path), {
      credentials: "same-origin",
      ...fetchInit,
      headers,
      signal: composed.signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => undefined);
      throw new ApiError(body?.error || response.statusText || `Request failed (${response.status})`, response.status);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  } catch (reason) {
    if (timedOut) throw new ApiError(timeoutMessage(timeoutMs), requestTimeoutStatus);
    throw reason;
  } finally {
    window.clearTimeout(timer);
    composed.release();
  }
}

function memoryPath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/memory`;
}

function memoryEntryPath(workspaceId: string, entryId: string): string {
  return `${memoryPath(workspaceId)}/entries/${encodeURIComponent(entryId)}`;
}

function memoryProposalPath(workspaceId: string, proposalId: string): string {
  return `${memoryPath(workspaceId)}/proposals/${encodeURIComponent(proposalId)}`;
}

/**
 * Query parameter of the workspace-scoped model settings endpoints. Without an id the call reads or writes the
 * installation default, which is what a workspace without its own model configuration inherits.
 */
function workspaceParam(workspaceId?: string): string {
  return workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
}

/** A PUT body names the edited workspace as a field, so the service stores the value in that workspace settings file. */
function withWorkspaceId<T extends object>(body: T, workspaceId?: string): T & { workspaceId?: string } {
  return workspaceId ? { ...body, workspaceId } : body;
}

export const api = {
  session: () => request<{ authenticated: boolean; username: string }>("/api/auth/session"),
  login: (username: string, password: string) => request<{ authenticated: boolean }>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  logout: () => request<{ authenticated: boolean }>("/api/auth/logout", { method: "POST" }),
  workspaces: () => request<{ workspaces: import("./types").Workspace[] }>("/api/workspaces"),
  addWorkspace: (workspace: { name?: string; path: string }) => request<import("./types").Workspace>("/api/workspaces", { method: "POST", body: JSON.stringify(workspace) }),
  renameWorkspace: (workspaceId: string, name: string) => request<import("./types").Workspace>(`/api/workspaces/${encodeURIComponent(workspaceId)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  closeWorkspace: (workspaceId: string, deleteMemory = false) => request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}${deleteMemory ? "?deleteMemory=true" : ""}`, { method: "DELETE" }),
  moveWorkspace: (workspaceId: string, direction: "up" | "down") => request<{ workspaces: import("./types").Workspace[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/move`, { method: "POST", body: JSON.stringify({ direction }) }),
  resolveFileLinks: (workspaceId: string, paths: string[], basePath = "") => request<{ links: Array<{ input: string; path: string; type: "file" | "directory" }> }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/file-links/resolve`, { method: "POST", body: JSON.stringify({ paths, basePath }) }),
  directories: (path: string) => request<{ basePath: string; directories: Array<{ name: string; path: string }> }>(`/api/directories?path=${encodeURIComponent(path)}`),
  globalSettings: (workspaceId?: string) => request<import("./types").GlobalSettings>(`/api/settings/global${workspaceParam(workspaceId)}`),
  providerPlugins: () => request<import("./types").ProviderPluginsResponse>("/api/settings/provider-plugins"),
  reloadProviderPlugins: (workspaceId?: string) => request<import("./types").ProviderPluginsReloadResult>(`/api/settings/provider-plugins/reload${workspaceParam(workspaceId)}`, { method: "POST" }),
  createProviderInstance: (input: { pluginId: string; name: string; apiKey: string }, workspaceId?: string) => request<import("./types").ProviderInstanceCreateResult>(`/api/settings/provider-instances${workspaceParam(workspaceId)}`, { method: "POST", body: JSON.stringify(input) }),
  deleteProviderInstance: (providerId: string, workspaceId?: string) => request<import("./types").ProviderInstanceResult>(`/api/settings/provider-instances/${encodeURIComponent(providerId)}${workspaceParam(workspaceId)}`, { method: "DELETE" }),
  releaseInfo: (checkLatest = false) => request<import("./types").ReleaseInfo>(`/api/settings/release${checkLatest ? "?latest=true" : ""}`),
  health: () => request<import("./types").HealthInfo>("/api/health"),
  components: () => request<import("./types").ComponentsResponse>("/api/components"),
  /** The release feed lookup of the agent service; the web bundle ships inside the same release. */
  componentCandidate: (refresh = false) => request<import("./types").ComponentCandidateResponse>(`/api/components/agent-service/candidate${refresh ? "?refresh=true" : ""}`, { timeoutMs: longRequestTimeoutMs }),
  componentAction: (action: "update" | "rollback", body?: { version?: string; allowPrerelease?: boolean }) => request<import("./types").ComponentJobStart>(`/api/components/agent-service/${action}`, { method: "POST", body: JSON.stringify(body ?? {}) }),
  componentJob: (jobId: string) => request<import("./types").ComponentJob>(`/api/components/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: longRequestTimeoutMs }),
  componentRestart: (jobId: string) => request<{ restarting: boolean }>("/api/components/agent-service/restart", { method: "POST", body: JSON.stringify({ jobId }) }),
  componentCancel: (jobId: string) => request<{ cancelled: boolean }>("/api/components/agent-service/cancel", { method: "POST", body: JSON.stringify({ jobId }) }),
  saveGlobalSettings: (settings: Omit<import("./types").GlobalSettings, "providers"> & { apiKey?: string }) => request<import("./types").GlobalSettings>("/api/settings/global", { method: "PUT", body: JSON.stringify(settings) }),
  saveGlobalAgentDefaults: (settings: Pick<import("./types").GlobalSettings, "steeringMode" | "followUpMode" | "compactionEnabled" | "retryEnabled">) => request<typeof settings>("/api/settings/agent-defaults", { method: "PUT", body: JSON.stringify(settings) }),
  providerModels: (provider: string) => request<{ models: import("./types").ModelOption[] }>(`/api/settings/models?provider=${encodeURIComponent(provider)}`),
  modelPreferences: (workspaceId?: string) => request<import("./types").ModelPreferences>(`/api/settings/model-preferences${workspaceParam(workspaceId)}`),
  refreshModels: (workspaceId?: string) => request<import("./types").ModelRefreshResult>(`/api/settings/models/refresh${workspaceParam(workspaceId)}`, { method: "POST" }),
  saveModelPreferences: (preferences: Omit<import("./types").ModelPreferences, "models" | "source"> & { enabledModels: string[] }, workspaceId?: string) => request<import("./types").ModelPreferences>("/api/settings/model-preferences", { method: "PUT", body: JSON.stringify(withWorkspaceId(preferences, workspaceId)) }),
  saveProviderApiKey: (providerId: string, apiKey: string) => request<import("./types").GlobalSettings>(`/api/settings/providers/${encodeURIComponent(providerId)}/api-key`, { method: "POST", body: JSON.stringify({ apiKey }) }),
  disconnectProvider: (providerId: string) => request<import("./types").GlobalSettings>(`/api/settings/providers/${encodeURIComponent(providerId)}/credential`, { method: "DELETE" }),
  sessionModels: (workspaceId?: string) => request<{ models: import("./types").SessionModelOption[] }>(`/api/settings/session-models${workspaceParam(workspaceId)}`),
  startSubscriptionLogin: (providerId: string) => request<import("./types").SubscriptionAuthFlow>("/api/settings/subscription-logins", { method: "POST", body: JSON.stringify({ providerId }) }),
  subscriptionLogin: (flowId: string) => request<import("./types").SubscriptionAuthFlow>(`/api/settings/subscription-logins/${encodeURIComponent(flowId)}`),
  answerSubscriptionLogin: (flowId: string, promptId: string, value: string) => request<import("./types").SubscriptionAuthFlow>(`/api/settings/subscription-logins/${encodeURIComponent(flowId)}/answer`, { method: "POST", body: JSON.stringify({ promptId, value }) }),
  cancelSubscriptionLogin: (flowId: string) => request<void>(`/api/settings/subscription-logins/${encodeURIComponent(flowId)}`, { method: "DELETE" }),
  terminalSettings: () => request<import("./types").TerminalSettingsResponse>("/api/settings/terminal"),
  saveTerminalSettings: (settings: import("./types").TerminalSettings) => request<import("./types").TerminalSettingsResponse>("/api/settings/terminal", { method: "PUT", body: JSON.stringify(settings) }),
  terminals: (workspaceId: string) => request<{ terminals: import("./types").TerminalInfo[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/terminals`),
  createTerminal: (workspaceId: string, dimensions: { cols?: number; rows?: number } = {}) => request<import("./types").TerminalInfo>(`/api/workspaces/${encodeURIComponent(workspaceId)}/terminals`, { method: "POST", body: JSON.stringify(dimensions) }),
  closeTerminal: (workspaceId: string, terminalId: string) => request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}/terminals/${encodeURIComponent(terminalId)}`, { method: "DELETE" }),
  globalPreferences: () => request<import("./types").GlobalPreferences>("/api/settings/preferences"),
  saveGlobalPreferences: (settings: { files: import("./types").GlobalPreferences["files"] }) => request<import("./types").GlobalPreferences>("/api/settings/preferences", { method: "PUT", body: JSON.stringify(settings) }),
  saveCacheRetention: (value: import("./types").CacheRetentionValue) => request<{ cacheRetention: import("./types").CacheRetentionValue }>("/api/settings/cache-retention", { method: "PUT", body: JSON.stringify({ value }) }),
  sessionAutomation: () => request<import("./types").SessionAutomationResponse>("/api/settings/session-automation"),
  saveSessionAutomation: (settings: import("./types").SessionAutomationSettings) => request<import("./types").SessionAutomationResponse>("/api/settings/session-automation", { method: "PUT", body: JSON.stringify(settings) }),
  modelPresets: (workspaceId?: string) => request<import("./types").ModelPresetsResponse>(`/api/settings/model-presets${workspaceParam(workspaceId)}`),
  saveModelPresets: (presets: import("./types").ModelPresetSettings, workspaceId?: string) => request<import("./types").ModelPresetSettings>("/api/settings/model-presets", { method: "PUT", body: JSON.stringify(withWorkspaceId(presets, workspaceId)) }),
  saveApprovalSettings: (settings: import("./types").DeleteCommandApprovalSettings) => request<import("./types").DeleteCommandApprovalSettings>("/api/settings/approvals", { method: "PUT", body: JSON.stringify(settings) }),
  workspaceApprovals: (workspaceId: string) => request<import("./types").ApprovalSettingsView>(`/api/workspaces/${encodeURIComponent(workspaceId)}/approvals`),
  saveWorkspaceApprovals: (workspaceId: string, settings: { useGlobal: boolean; deleteCommands?: import("./types").DeleteCommandApprovalMode; deleteCommandsDenyMessage?: string }) => request<import("./types").ApprovalSettingsView>(`/api/workspaces/${encodeURIComponent(workspaceId)}/approvals`, { method: "PUT", body: JSON.stringify(settings) }),
  globalSystemPrompt: () => request<{ content: string; systemPromptPath: string; appendSystemPromptPath: string }>("/api/settings/system-prompt"),
  saveGlobalSystemPrompt: (setting: import("./types").GlobalPreferences["agent"]["systemPrompt"]) => request<import("./types").GlobalPreferences>("/api/settings/system-prompt", { method: "PUT", body: JSON.stringify(setting) }),
  projectInstructions: () => request<import("./types").ProjectInstructionsResponse>("/api/settings/project-instructions"),
  saveProjectInstructions: (input: import("./types").ProjectInstructionsSettings) => request<import("./types").ProjectInstructionsResponse>("/api/settings/project-instructions", { method: "PUT", body: JSON.stringify(input) }),
  skills: (workspaceId: string) => request<import("./types").SkillsResponse>(`/api/skills?workspaceId=${encodeURIComponent(workspaceId)}`),
  saveSkillSelection: (selection: import("./types").SkillSelection) => request<import("./types").SkillsResponse>("/api/skills/selection", { method: "PUT", body: JSON.stringify(selection) }),
  reloadSkills: () => request<{ reloaded: number }>("/api/skills/reload", { method: "POST" }),
  extensions: (workspaceId: string) => request<import("./types").ExtensionsResponse>(`/api/extensions?workspaceId=${encodeURIComponent(workspaceId)}`),
  reloadExtensions: () => request<{ reloaded: number }>("/api/extensions/reload", { method: "POST" }),
  mcpConfigured: () => request<{ servers: import("./types").McpConfiguredServer[] }>("/api/mcp/configured"),
  mcpServers: (workspaceId: string) => request<import("./types").McpServersResponse>(`/api/mcp?workspaceId=${encodeURIComponent(workspaceId)}`),
  setMcpServerState: (name: string, enabled: boolean, workspaceId: string) => request<{ ok: true }>(`/api/mcp/servers/${encodeURIComponent(name)}/state`, { method: "PUT", body: JSON.stringify({ enabled, workspaceId }) }),
  setMcpAdvanced: (name: string, enabled: boolean) => request<{ ok: true }>(`/api/mcp/servers/${encodeURIComponent(name)}/advanced`, { method: "PUT", body: JSON.stringify({ enabled }) }),
  mcpBrowser: () => request<import("./types").McpBrowserStatus>("/api/mcp/browser"),
  installMcpBrowser: () => request<import("./types").McpBrowserStatus>("/api/mcp/install-browser", { method: "POST" }),
  globalMemorySettings: (signal?: AbortSignal) => request<GlobalMemorySettingsResponse>("/api/settings/memory", { signal }),
  saveGlobalMemorySettings: (settings: Partial<MemorySettings>) => request<GlobalMemorySettingsResponse>("/api/settings/memory", { method: "PATCH", body: JSON.stringify(settings) }),
  workspaceMemorySettings: (workspaceId: string, signal?: AbortSignal) => request<WorkspaceMemorySettingsResponse>(`${memoryPath(workspaceId)}/settings`, { signal }),
  saveWorkspaceMemorySettings: (workspaceId: string, settings: MemoryOverridesPatch) => request<WorkspaceMemorySettingsResponse>(`${memoryPath(workspaceId)}/settings`, { method: "PATCH", body: JSON.stringify(settings) }),
  memory: (workspaceId: string, signal?: AbortSignal) => request<MemorySnapshot>(memoryPath(workspaceId), { signal }),
  createMemoryEntry: (workspaceId: string, draft: MemoryDraft) => request<MemoryEntry>(`${memoryPath(workspaceId)}/entries`, { method: "POST", body: JSON.stringify(draft) }),
  updateMemoryEntry: (workspaceId: string, entryId: string, patch: MemoryEntryPatch) => request<MemoryEntry>(memoryEntryPath(workspaceId, entryId), { method: "PATCH", body: JSON.stringify(patch) }),
  deleteMemoryEntry: (workspaceId: string, entryId: string, revision: number) => request<void>(`${memoryEntryPath(workspaceId, entryId)}?revision=${encodeURIComponent(revision)}`, { method: "DELETE" }),
  checkMemorySource: (workspaceId: string, entryId: string) => request<{ entry: MemoryEntry; sourceAvailable: boolean }>(`${memoryEntryPath(workspaceId, entryId)}/check-source`, { method: "POST" }),
  memoryProposal: (workspaceId: string, proposalId: string, signal?: AbortSignal) => request<MemoryProposalReview>(memoryProposalPath(workspaceId, proposalId), { signal }),
  confirmMemoryProposal: (workspaceId: string, proposalId: string, confirmation: MemoryConfirmation) => request<MemoryProposal>(`${memoryProposalPath(workspaceId, proposalId)}/confirm`, { method: "POST", body: JSON.stringify(confirmation) }),
  dismissMemoryProposal: (workspaceId: string, proposalId: string) => request<MemoryProposal>(`${memoryProposalPath(workspaceId, proposalId)}/dismiss`, { method: "POST" }),
  memoryExportUrl: (workspaceId: string) => withBasePath(`${memoryPath(workspaceId)}/export`),
  sessions: (workspaceId: string) => request<{ sessions: import("./types").SessionInfo[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`),
  sessionStatuses: (workspaceId: string) => request<{ statuses: import("./types").SessionRuntimeStatus[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-statuses`),
  createSession: (workspaceId: string) => request<{ id: string }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`, { method: "POST" }),
  updateSession: (workspaceId: string, sessionId: string, patch: { name?: string; pinned?: boolean; archived?: boolean; groups?: string[] }) => request<{ name?: string; pinned: boolean; archived: boolean; groups: string[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteSession: (workspaceId: string, sessionId: string) => request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  stopSession: (workspaceId: string, sessionId: string) => request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/abort`, { method: "POST" }),
  reloadSession: (workspaceId: string, sessionId: string) => request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/reload`, { method: "POST" }),
  autonameSession: (workspaceId: string, sessionId: string) => request<{ name: string }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/autoname`, { method: "POST" }),
  subagents: (workspaceId: string, sessionId: string) => request<import("./types").SubagentSessionState>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/subagents`),
  forkSession: (workspaceId: string, sessionId: string, entryId: string) => request<{ id: string }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/fork`, { method: "POST", body: JSON.stringify({ entryId }) }),
  rollbackSession: (workspaceId: string, sessionId: string, entryId: string) => request<NonNullable<import("./types").AgentSnapshot["rollback"]>>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/rollback`, { method: "POST", body: JSON.stringify({ entryId }) }),
  restoreRollback: (workspaceId: string, sessionId: string) => request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/rollback/restore`, { method: "POST" }),
  updateQueuedMessage: (workspaceId: string, sessionId: string, itemId: string, update: { direction?: "up" | "down"; mode?: "steering" | "followUp" }, operationId: string) => request<import("./types").QueueState>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`, { method: "PATCH", body: JSON.stringify({ ...update, operationId }) }),
  takeQueuedMessage: (workspaceId: string, sessionId: string, itemId: string, operationId: string) => request<{ text: string } & import("./types").QueueState>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}?operationId=${encodeURIComponent(operationId)}`, { method: "DELETE" }),
  mergeQueuedFollowUps: (workspaceId: string, sessionId: string, operationId: string) => request<import("./types").QueueState>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/queue/merge-follow-ups`, { method: "POST", body: JSON.stringify({ operationId }) }),
  sessionGroups: (workspaceId: string) => request<{ groups: import("./types").SessionGroup[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-groups`),
  createSessionGroup: (workspaceId: string, name: string) => request<import("./types").SessionGroup>(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-groups`, { method: "POST", body: JSON.stringify({ name }) }),
  renameSessionGroup: (workspaceId: string, groupId: string, name: string) => request<import("./types").SessionGroup>(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-groups/${encodeURIComponent(groupId)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  moveSessionGroup: (workspaceId: string, groupId: string, direction: "up" | "down") => request<{ groups: import("./types").SessionGroup[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-groups/${encodeURIComponent(groupId)}/move`, { method: "POST", body: JSON.stringify({ direction }) }),
  deleteSessionGroup: (workspaceId: string, groupId: string) => request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-groups/${encodeURIComponent(groupId)}`, { method: "DELETE" }),
  searchWorkspaceFiles: (workspaceId: string, query: string, limit = 20) => request<import("./types").FileSearchResponse>(`/api/workspaces/${encodeURIComponent(workspaceId)}/file-search?q=${encodeURIComponent(query)}&limit=${limit}`),
  searchSessions: (workspaceId: string, query: string, filters: import("./types").SessionSearchFilters, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    params.set("q", query);
    params.set("ai", filters.includeAssistant ? "1" : "0");
    params.set("user", filters.includeUser ? "1" : "0");
    params.set("subagent", filters.includeSubagent ? "1" : "0");
    params.set("tool", filters.includeToolCalls ? "1" : "0");
    return request<import("./types").SessionSearchResponse>(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-search?${params.toString()}`, { signal });
  },
  files: (workspaceId: string, path: string) => request<{ entries: import("./types").FileEntry[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/files?path=${encodeURIComponent(path)}`),
  file: (workspaceId: string, path: string) => request<import("./types").FileContent>(`/api/workspaces/${encodeURIComponent(workspaceId)}/file?path=${encodeURIComponent(path)}`),
  fileImageUrl: (workspaceId: string, path: string) => withBasePath(`/api/workspaces/${encodeURIComponent(workspaceId)}/image?path=${encodeURIComponent(path)}`),
  fileDownloadUrl: (workspaceId: string, path: string) => withBasePath(`/api/workspaces/${encodeURIComponent(workspaceId)}/download?path=${encodeURIComponent(path)}`),
};

/** The one event stream the web client subscribes to; the same-origin session cookie authenticates it like other `/api` routes. */
export function eventsUrl(): string {
  return withBasePath("/api/events");
}

/** Opens the shared event stream. Every caller closes it when its effect ends. */
export function openEvents(): EventSource {
  return new EventSource(eventsUrl());
}

/** The component-only stream the service keeps next to the shared stream. */
export function componentEventsUrl(): string {
  return withBasePath("/api/components/events");
}

export function websocketUrl(path: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${withBasePath(path)}`;
}
