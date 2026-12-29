import type { SubagentOrigin, SubagentSessionState } from './subagent-types';
export type { SubagentSessionState, SubagentRun, SubagentOrigin } from './subagent-types';
export type { QuestionAnswer, QuestionGroupState, QuestionItem, QuestionOption } from './questions';

export interface Workspace {
  id: string;
  name: string;
  path: string;
}

export interface SessionInfo {
  id: string;
  cwd: string;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  pinned: boolean;
  archived: boolean;
  groups: string[];
  subagentOrigin?: SubagentOrigin;
}

export interface SessionGroup {
  id: string;
  name: string;
}

export interface SessionSearchFilters {
  includeAssistant: boolean;
  includeUser: boolean;
  includeSubagent: boolean;
  includeToolCalls: boolean;
}

export interface SessionSearchMatch {
  sessionId: string;
  messageId: string;
  category: "assistant" | "user" | "subagent" | "tool" | "session";
  snippet: string;
  matchStart: number;
  matchEnd: number;
  timestamp?: number;
}

export interface SessionSearchGroup {
  sessionId: string;
  title: string;
  modified: string;
  archived: boolean;
  subagent: boolean;
  matches: SessionSearchMatch[];
}

export interface SessionSearchResponse {
  query: string;
  filters: SessionSearchFilters;
  groups: SessionSearchGroup[];
  totalMatches: number;
  truncated: boolean;
  scannedSessions: number;
}

export interface SessionRuntimeStatus {
  id: string;
  state: "ready" | "running" | "error";
  waitingForAnswer?: boolean;
  /** A delete command of this Session or of one of its subagents waits for an approval. */
  waitingForApproval?: boolean;
  /** Runtime that reported the status; a service restart starts a new one. */
  runtimeId?: string;
  statusRevision: number;
  updateRevision: number;
  errorMessage?: string;
}

export interface SessionStatusView extends SessionRuntimeStatus {
  viewedUpdateRevision: number;
  unread: boolean;
}

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  name?: string;
  id?: string;
  arguments?: Record<string, unknown>;
}

export interface AgentMessage {
  role: string;
  content?: string | ContentBlock[];
  timestamp?: number;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
  entryId?: string;
  messageId?: string;
  provider?: string;
  model?: string;
  responseModel?: string;
  contextWindow?: number;
  summary?: string;
  tokensBefore?: number;
  compaction?: {
    tokensAfter: number;
    systemPromptTokens?: number;
    summaryTokens: number;
    retainedTokens: number;
    durationMs?: number;
    reason?: "manual" | "threshold" | "overflow";
    summarizerInputTokens?: number;
    summarizerOutputTokens?: number;
  };
  fromId?: string | null;
  customType?: string;
  display?: boolean;
  /** Synthetic project instruction message; the conversation shows it as a collapsible card. */
  instructions?: boolean;
  /** User message that steered a running turn instead of starting a new one. */
  steering?: boolean;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost?: { total: number } };
}

export interface QueuedMessage {
  id: string;
  mode: "steering" | "followUp";
  text: string;
  /** Client generated id of the prompt that produced this queued item. */
  clientId?: string;
}

export type PromptAckStatus = 'queued' | 'delivered' | 'rejected';

export interface QueueState {
  queue: QueuedMessage[];
  queueRevision: number;
  confirmedOperationId?: string;
}

export interface AgentSnapshot {
  id: string;
  name?: string;
  messages: AgentMessage[];
  messageNumberOffset: number;
  /** Start of the appended message slice; set only by an incremental snapshot of the Web stream. */
  messageSliceOffset?: number;
  totalDisplayMessages: number;
  targetMessageId?: string;
  hasEarlierMessages: boolean;
  isStreaming: boolean;
  isIdle: boolean;
  leafEntryId?: string;
  subagents?: SubagentSessionState;
  model: { provider: string; id: string } | null;
  thinkingLevel: string;
  availableThinkingLevels: string[];
  /** Prompt cache retention applied to this Session's model requests. */
  cacheRetention?: CacheRetentionStatus;
  /** Model preset this Session delegates with; null follows the global default preset. */
  modelPresetId?: string | null;
  queue: QueuedMessage[];
  queueRevision: number;
  /** Compaction or resource reload that currently holds the Session. */
  activity?: SessionActivity;
  /** Response speed of this Session's recent model requests. */
  modelSpeed?: ModelSpeed;
  /** Blocking questions; they pause the turn until the user answers. */
  questions?: import("./questions").QuestionGroupState[];
  /** Background questions; the user answers them whenever they get to them. */
  backgroundQuestions?: import("./questions").QuestionGroupState[];
  /** Delete commands waiting for a decision. */
  approvals?: ToolApprovalRequest[];
  waitingForAnswer?: boolean;
  waitingForApproval?: boolean;
  rollbackEntryId?: string;
  rollback?: { id: string; targetId: string; restoreEntryId: string; draft: string };
  stats: {
    /** One-shot previews measure the displayed page. Live snapshots report session totals. */
    scope?: "displayPage";
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    totalMessages: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
    contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  };
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory" | "symlink";
  size: number;
}

export type FileContent = { name: string; path: string; size: number } & ({ kind: "text"; content: string; markdown: boolean } | { kind: "image"; mimeType: string });

export interface ProviderOption {
  id: string;
  name: string;
  configured: boolean;
  authSource?: string;
  authLabel?: string;
  canDisconnect: boolean;
  supportsSubscription: boolean;
  subscriptionName?: string;
  subscriptionLoginLabel?: string;
  usingSubscription: boolean;
}

export interface SubscriptionAuthEvent {
  id: number;
  type: "info" | "auth_url" | "device_code" | "progress";
  message?: string;
  url?: string;
  instructions?: string;
  links?: Array<{ url: string; label?: string }>;
  userCode?: string;
  verificationUri?: string;
  expiresInSeconds?: number;
}

export interface SubscriptionAuthFlow {
  id: string;
  providerId: string;
  status: "pending" | "success" | "error" | "cancelled";
  events: SubscriptionAuthEvent[];
  prompt?: { id: string; type: "text" | "secret" | "manual_code" | "select"; message: string; placeholder?: string; options?: Array<{ id: string; label: string; description?: string }> };
  error?: string;
}

export interface ModelOption {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  input: string[];
  thinkingLevels: GlobalSettings["thinkingLevel"][];
}

export interface SessionModelOption extends Omit<ModelOption, "input"> {
  provider: string;
}

export interface ModelPreferenceOption extends SessionModelOption {
  providerName: string;
  enabled: boolean;
}

export interface ModelPreferences {
  models: ModelPreferenceOption[];
  defaultProvider: string;
  defaultModel: string;
  thinkingLevel: GlobalSettings["thinkingLevel"];
  /** "workspace" when the workspace file holds the value, "global" when the installation default applies. */
  source: "workspace" | "global";
}

export interface ReleaseInfo {
  version: string;
  coreVersion: string;
  corePath: string;
  agentDir: string;
  dataDir: string;
  installPath: string;
  installedRelease: boolean;
  channel: string;
  latestVersion?: string;
  latestUrl?: string;
  updateAvailable: boolean;
  updating: boolean;
  previousVersion?: string;
  rollbackAvailable: boolean;
  restartScheduled?: boolean;
  restartDelaySeconds?: number;
  commands: { update: string; rollback: string; status: string; logs: string; restart: string };
}

export interface GlobalSettings extends GlobalPreferences {
  provider: string;
  model: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  steeringMode: "all" | "one-at-a-time";
  followUpMode: "all" | "one-at-a-time";
  compactionEnabled: boolean;
  retryEnabled: boolean;
  providers: ProviderOption[];
}

export type TerminalShell = "auto" | "bash" | "zsh" | "fish" | "pwsh" | "powershell" | "git-bash" | "wsl" | "custom";

export interface TerminalSettings {
  shell: TerminalShell;
  executable: string;
  args: string[];
  env: Record<string, string>;
}

export interface TerminalProfile {
  id: TerminalShell;
  label: string;
  executable: string;
  args: string[];
  available: boolean;
}

export interface TerminalSettingsResponse {
  settings: TerminalSettings;
  profiles: TerminalProfile[];
  platform: string;
}

export interface TerminalInfo {
  id: string;
  title: string;
  createdAt: string;
  status: "running" | "exited";
  exitCode?: number;
  shell: string;
  cols: number;
  rows: number;
}

export type FileListSource = "rg" | "git" | "walk";

export interface FileSearchEntry {
  path: string;
  score: number;
}

export interface FileSearchResponse {
  query: string;
  entries: FileSearchEntry[];
  matches: number;
  total: number;
  truncated: boolean;
  source: FileListSource;
  builtAt: number;
  cached: boolean;
}

export type SkillScope = "builtin" | "global" | "workspace";

export type SkillSource = "built-in" | "managed";

export type SkillOrigin = "built-in" | "pi-ark" | "pi" | "agents";

export interface SkillView {
  name: string;
  description: string;
  scope: SkillScope;
  source: SkillSource;
  origin: SkillOrigin;
  location: string;
  enabled: boolean;
  explicitOnly: boolean;
}

export interface SkillDiagnostic {
  path: string;
  message: string;
}

export interface SkillsResponse {
  builtin: SkillView[];
  global: SkillView[];
  workspace: SkillView[];
  diagnostics: SkillDiagnostic[];
  selection: SkillSelection;
  workspaceId: string;
}

export interface SkillSelection {
  disabledBuiltin: string[];
  disabledGlobal: string[];
  disabledWorkspace: Record<string, string[]>;
}

export type ExtensionStatus = "loaded" | "failed";

export interface ExtensionToolView {
  name: string;
  active: boolean;
}

export interface ExtensionCommandView {
  name: string;
  description?: string;
}

export interface ExtensionView {
  name: string;
  path: string;
  entry: string;
  status: ExtensionStatus;
  tools: ExtensionToolView[];
  commands: ExtensionCommandView[];
  diagnostics: string[];
}

export interface ExtensionDiagnostic {
  path: string;
  message: string;
}

export interface ExtensionsResponse {
  directory: string;
  extensions: ExtensionView[];
  diagnostics: ExtensionDiagnostic[];
}

export type McpServerSource = "built-in" | "user" | "project";

export type McpServerState = "connected" | "disabled" | "failed" | "needs-sign-in" | "starting";

export interface McpServerView {
  name: string;
  source: McpServerSource;
  advanced: boolean;
  enabled: boolean;
  exposure: string;
  transport: string;
  state: McpServerState;
  tools: string[];
  diagnostics: string[];
}

export interface McpConfiguredServer {
  name: string;
  source: McpServerSource;
  enabled: boolean;
  exposure: string;
  description: string;
  transport: string;
}

export interface McpServersResponse {
  servers: McpServerView[];
  errors: string[];
}

export type McpBrowserState = "not-installed" | "installing" | "installed" | "failed";

export interface McpBrowserStatus {
  state: McpBrowserState;
  version?: string;
  directory: string;
  log?: string;
}

export interface GlobalPreferences {
  agent: { systemPrompt: { append: string } };
  files: { showHiddenFiles: boolean; maxPreviewSizeMb: number };
  terminal: TerminalSettings;
  conversation: { hideReasoning: boolean; markdownLineBreaks: boolean };
}

export type CacheRetentionValue = "short" | "long";

/** Prompt cache retention one Session uses. */
export interface CacheRetentionStatus {
  value: CacheRetentionValue;
  /** "session" for a Session override, "default" when the global default applies. */
  source: "session" | "default";
}

export type SessionActivityKind = "compact" | "reload";

export type SessionActivityStatus = "running" | "done" | "error";

/** A Session wide operation long enough to need its own row in the conversation. */
export interface SessionActivity {
  id: string;
  kind: SessionActivityKind;
  status: SessionActivityStatus;
  detail?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}

/** Response speed of one Session, measured per model request over the last few requests. */
export interface ModelSpeed {
  /** Median milliseconds from request start to the first output token. */
  ttftMs?: number;
  /** Output tokens per second across the measured requests. */
  tokensPerSecond?: number;
  /** Completed model requests in the measurement window. */
  requests: number;
  /** The newest request still streams, so its token count is estimated. */
  live: boolean;
  /** Milliseconds spent before the first output token, excluding tools, waiting and idle time. */
  inputMs: number;
  /** Milliseconds spent from the first output token to the end of the model request. */
  outputMs: number;
}

/** Delete command of a bash call that waits for an approval decision. */
export interface ToolApprovalRequest {
  approvalId: string;
  toolCallId: string;
  /** Tool call that shows the card; a subagent call anchors to the parent `subagent` call. */
  anchorToolCallId: string;
  toolName: string;
  command: string;
  /** The detected delete command, for example `rm` or `find -delete`. */
  matched: string;
  /** Session that issued the command. */
  sessionId: string;
  sessionLink?: string;
  sessionTitle?: string;
  requestedAt: number;
}

export type DeleteCommandApprovalMode = "on" | "off" | "deny";

export interface DeleteCommandApprovalSettings {
  deleteCommands: DeleteCommandApprovalMode;
  deleteCommandsDenyMessage: string;
}

/** Global approval settings with the optional workspace override. */
export interface ApprovalSettingsView {
  global: DeleteCommandApprovalSettings;
  override: DeleteCommandApprovalSettings | null;
  effective: DeleteCommandApprovalSettings;
}

export interface ApprovalSettingsInput {
  deleteCommands?: DeleteCommandApprovalMode;
  deleteCommandsDenyMessage?: string;
}

export interface WorkspaceApprovalSettingsInput {
  useGlobal: boolean;
  deleteCommands?: DeleteCommandApprovalMode;
  deleteCommandsDenyMessage?: string;
}

export type PresetThinkingLevel = GlobalSettings["thinkingLevel"];

export interface ModelPresetModelReference {
  provider: string;
  id: string;
}

export interface ModelPresetTier {
  id: string;
  /** Tier name the agent passes to the subagent tool. */
  name: string;
  /** Text shown to the agent so it can choose a tier for a delegation. */
  description: string;
  /** null uses the main Session model and thinking level. */
  model: ModelPresetModelReference | null;
  /** Required when the tier names a model. */
  thinkingLevel?: PresetThinkingLevel;
}

export interface ModelPreset {
  id: string;
  name: string;
  tiers: ModelPresetTier[];
}

export interface ModelPresetSettings {
  defaultPresetId: string;
  presets: ModelPreset[];
}

export interface ModelPresetsResponse extends ModelPresetSettings {
  /** "workspace" when the workspace file holds the presets, "global" when the installation default applies. */
  source: "workspace" | "global";
}

export interface SessionAutomationModelReference {
  provider: string;
  id: string;
}

export interface SessionAutomationSettings {
  autoName: { enabled: boolean; prompt: string };
  autoGroup: { enabled: boolean };
  /** Automated context compaction of Sessions whose inactivity is inside the configured window. */
  idleCompact: { enabled: boolean; minutes: number; maxMinutes: number };
  /** Model for naming and grouping requests; null follows the Session model. */
  utilityModel: SessionAutomationModelReference | null;
}

export interface SessionAutomationResponse {
  settings: SessionAutomationSettings;
  defaultPrompt: string;
}

export type ProjectInstructionsMode = "system" | "message";

export interface ProjectInstructionsSettings {
  /** Delivery of the project instruction files: inside the system prompt or as one hidden Session message. */
  mode: ProjectInstructionsMode;
  /** User text placed after the generated instruction text in message mode. */
  append: string;
}

export interface ProjectInstructionFile {
  path: string;
  characters: number;
  empty: boolean;
}

export interface ProjectInstructionsResponse {
  settings: ProjectInstructionsSettings;
  files: ProjectInstructionFile[];
  /** Exact text injected into new Sessions in message mode; empty in system mode. */
  preview: string;
}

/** Full system prompt the service composes for a new Session, including every injected file. */
export interface SystemPromptPreview {
  content: string;
  systemPromptPath: string;
  appendSystemPromptPath: string;
}

export interface ProviderPluginView {
  id: string;
  name: string;
  description?: string;
  baseUrl: string;
  path: string;
}

export interface ProviderPluginDiagnostic {
  path: string;
  message: string;
}

export interface ProviderPluginsResponse {
  directory: string;
  plugins: ProviderPluginView[];
  errors: ProviderPluginDiagnostic[];
}

export interface ProviderInstanceInput {
  pluginId: string;
  name: string;
  apiKey?: string;
}

export interface ProviderInstanceResult {
  global: GlobalSettings;
  preferences: ModelPreferences;
}

export interface ProviderInstanceCreateResult extends ProviderInstanceResult {
  providerId: string;
}

export interface ProviderPluginsReloadResult extends ProviderInstanceResult {
  plugins: ProviderPluginsResponse;
}

export type ComponentOrigin = "installed" | "source";

export interface ComponentServiceState {
  version: string;
  serviceApi: number;
  current: string | null;
  previous: string | null;
  channel: string;
  installedRelease: boolean;
  origin: ComponentOrigin;
}

export interface ComponentClient {
  id: string;
  version: string;
  requiresServiceApi: number[];
  lastSeen: string;
}

/** `ready` means the release is installed and waits for the confirmed restart. */
export type ComponentJobStatus = "queued" | "running" | "ready" | "succeeded" | "rolled-back" | "failed" | "cancelled";

export type ComponentJobPhase = "resolving" | "downloading" | "verifying" | "staging" | "validating" | "switching" | "health-check" | "committed" | "ready" | "failed" | "rolled-back" | "cancelled";

/** Download progress of a running job; `totalBytes` is 0 while the size is unknown. */
export interface ComponentJobProgress {
  receivedBytes: number;
  totalBytes: number;
}

/** One phase the updater recorded, with the times the phase started and finished. */
export interface ComponentJobStep {
  phase: ComponentJobPhase;
  startedAt: string;
  finishedAt?: string;
  message?: string;
}

export interface ComponentJob {
  jobId: string;
  component: ComponentName;
  action: ComponentAction;
  status: ComponentJobStatus;
  phase: ComponentJobPhase;
  targetVersion?: string;
  message?: string;
  error?: string;
  logPath?: string;
  progress?: ComponentJobProgress;
  steps?: ComponentJobStep[];
  restartRequired?: boolean;
  startedAt: string;
  finishedAt?: string;
}

export interface ComponentJobStart {
  jobId: string;
  logPath: string;
  component: ComponentName;
  action: ComponentAction;
}

export type ComponentName = "agent-service";

export type ComponentAction = "update" | "rollback";

/** One release feed candidate of the agent service, independent of any job. */
export interface ComponentCandidateRelease {
  version: string;
  size: number | null;
  source: string;
  archive: string;
  compatible: boolean;
}

/**
 * Answer of the candidate route. `candidate` is null when the installed version is the newest one or
 * the feed has no usable release; `reason` carries the explanation of that case.
 */
export interface ComponentCandidateResponse {
  installed: boolean;
  current: string | null;
  checkedAt: string;
  candidate: ComponentCandidateRelease | null;
  reason?: string;
  allowPrerelease?: boolean;
}

/** Answer of the restart route; the service ends once the helper owns the takeover. */
export interface ComponentRestartResult {
  restarting: boolean;
}

/** Answer of the cancel route. */
export interface ComponentCancelResult {
  cancelled: boolean;
}

/**
 * Health of the agent service as the IDE backend observes it through `/api/health`. The restart poll
 * reads it until the new version answers; `phase` is the connection phase of the IDE backend.
 */
export interface ComponentServiceHealth {
  phase: string;
  /** Version reported by `/api/health`; empty while the service does not answer. */
  version: string;
  serviceApi?: number;
}

export interface ComponentsFeed {
  configured: boolean;
  source: "local" | "github";
}

export interface ComponentsResponse {
  installed: boolean;
  origin: ComponentOrigin;
  service: ComponentServiceState;
  clients: ComponentClient[];
  pending: Record<string, unknown> | null;
  jobs: ComponentJob[];
  feed: ComponentsFeed;
}

export type MemoryType = "user" | "feedback" | "project" | "reference";

export type MemoryStatus = "active" | "review" | "archived";

export type MemorySource =
  | { kind: "message"; link: string; entryId: string; sessionId: string }
  | { kind: "manual" }
  | { kind: "external"; url: string };

export interface MemoryDraft {
  type: MemoryType;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  pinned: boolean;
  reviewAfter?: string | null;
  sourceUrl?: string | null;
}

export interface MemoryEntry extends Pick<MemoryDraft, "type" | "title" | "summary" | "body" | "tags" | "pinned"> {
  id: string;
  revision: number;
  source: MemorySource;
  status: MemoryStatus;
  createdAt: string;
  updatedAt: string;
  verifiedAt?: string;
  reviewAfter?: string | null;
  changeReason?: string;
}

export interface MemoryProposal {
  id: string;
  draft: MemoryDraft;
  source: MemorySource;
  status: "pending" | "confirmed" | "dismissed";
  createdAt: string;
  entryId?: string;
}

export interface MemorySettings {
  enabled: boolean;
  autoIndex: boolean;
  proactive: boolean;
  reviewEntries: boolean;
}

export interface GlobalMemorySettingsResponse {
  defaults: MemorySettings;
  prompt: string;
}

export interface WorkspaceMemorySettingsResponse {
  defaults: MemorySettings;
  overrides: Partial<MemorySettings>;
  effective: MemorySettings;
}

export type MemoryOverridesPatch = Partial<Record<keyof MemorySettings, boolean | null>>;

export interface MemorySnapshot extends Pick<MemorySettings, "enabled" | "autoIndex"> {
  entries: MemoryEntry[];
  proposals: MemoryProposal[];
}

export interface MemoryProposalReview {
  proposal: MemoryProposal;
  historical: boolean;
  sourceAvailable: boolean;
  matches: MemoryEntry[];
}

export interface MemoryEntryPatch extends MemoryDraft {
  revision: number;
  status?: MemoryStatus;
  reverify?: boolean;
  changeReason?: string;
}

export interface MemoryConfirmation {
  draft: MemoryDraft;
  target?: Pick<MemoryEntry, "id" | "revision">;
  reviewHistorical?: boolean;
  reason?: string;
}

/** Binary workspace file the IDE writes through its own save dialog. */
export interface WorkspaceBinaryFile {
  name: string;
  size: number;
  mimeType: string;
  /** Base64 payload of the file bytes. */
  data: string;
}
