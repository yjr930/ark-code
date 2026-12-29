import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from './agent-terminals';
import type { TerminalSettings as TerminalSettingsView, TerminalSettingsResponse } from './agents-types';
import type {
    AgentSnapshot,
    ApprovalSettingsInput,
    ApprovalSettingsView,
    CacheRetentionValue,
    ComponentAction,
    ComponentCancelResult,
    ComponentCandidateResponse,
    ComponentJob,
    ComponentJobStart,
    ComponentName,
    ComponentRestartResult,
    ComponentsResponse,
    ComponentServiceHealth,
    DeleteCommandApprovalSettings,
    ExtensionsResponse,
    FileContent,
    FileEntry,
    GlobalMemorySettingsResponse,
    GlobalSettings,
    McpBrowserStatus,
    McpServersResponse,
    MemoryConfirmation,
    MemoryDraft,
    MemoryEntry,
    MemoryEntryPatch,
    MemoryProposal,
    MemoryProposalReview,
    MemorySnapshot,
    MemorySettings,
    MemoryOverridesPatch,
    ModelOption,
    ModelPreferences,
    ModelPresetSettings,
    ModelPresetsResponse,
    ModelSpeed,
    ProjectInstructionsResponse,
    ProjectInstructionsSettings,
    ProviderInstanceCreateResult,
    ProviderInstanceInput,
    ProviderInstanceResult,
    ProviderPluginsReloadResult,
    ProviderPluginsResponse,
    PromptAckStatus,
    QuestionAnswer,
    QuestionGroupState,
    QueueState,
    SessionAutomationResponse,
    SessionAutomationSettings,
    SessionGroup,
    SessionInfo,
    SessionModelOption,
    SessionSearchFilters,
    SessionSearchResponse,
    SkillSelection,
    SkillsResponse,
    SubagentSessionState,
    SubscriptionAuthFlow,
    SystemPromptPreview,
    WorkspaceApprovalSettingsInput,
    Workspace,
    WorkspaceBinaryFile,
    WorkspaceMemorySettingsResponse
} from './agents-types';

export const agentsServicePath = '/services/arkcode-agents';

/**
 * Commands shared by the desktop RPC bridge and the Web gateway.
 * Keep this list in sync with AgentsService and the host request dispatcher.
 */
export const AGENT_COMMANDS = [
    'getState',
    'selectWorkspace',
    'listWorkspaceCandidates',
    'createWorkspace',
    'listSessions',
    'listSessionGroups',
    'createSessionGroup',
    'renameSessionGroup',
    'deleteSessionGroup',
    'setSessionPinned',
    'setSessionArchived',
    'setSessionGroups',
    'createSession',
    'openSession',
    'fetchSessionSnapshot',
    'closeSession',
    'renameSession',
    'deleteSession',
    'clearSession',
    'exportSession',
    'prompt',
    'abort',
    'compact',
    'loadEarlier',
    'updateQueue',
    'takeQueuedMessage',
    'mergeFollowUps',
    'forkSession',
    'rollbackSession',
    'restoreRollback',
    'answerQuestion',
    'dismissQuestion',
    'setModel',
    'setThinkingLevel',
    'listModels',
    'refreshModels',
    'getModelPreferences',
    'saveModelPreferences',
    'saveSettings',
    'loginProvider',
    'respondToAuthPrompt',
    'cancelProviderLogin',
    'logoutProvider',
    'listSkills',
    'saveSkillSelection',
    'reloadSkills',
    'listMcpServers',
    'setMcpEnabled',
    'listExtensions',
    'reloadExtensions',
    'resolveFileLinks',
    'searchWorkspaceFiles',
    'searchSessions',
    'openExternal',
    'selectTerminalWorkspace',
    'listTerminals',
    'createTerminal',
    'attachTerminal',
    'writeTerminal',
    'resizeTerminal',
    'renameTerminal',
    'closeTerminal',
    'getTerminalSettings',
    'saveTerminalSettings',
    'approveTool',
    'denyTool',
    'setCacheRetention',
    'setModelPreset',
    'reloadSession',
    'autonameSession',
    'listSessionSubagents',
    'moveSessionGroup',
    'getProjectInstructions',
    'saveProjectInstructions',
    'getSessionAutomation',
    'saveSessionAutomation',
    'getModelPresets',
    'saveModelPresets',
    'getApprovalSettings',
    'saveApprovalSettings',
    'getWorkspaceApprovalSettings',
    'saveWorkspaceApprovalSettings',
    'saveCacheRetentionDefault',
    'getProviderPlugins',
    'reloadProviderPlugins',
    'createProviderInstance',
    'deleteProviderInstance',
    'getSystemPrompt',
    'getComponents',
    'getComponentJob',
    'getComponentCandidate',
    'updateComponent',
    'restartComponent',
    'cancelComponent',
    'getServiceHealth',
    'setComponentsWatch',
    'setMcpAdvanced',
    'getMcpBrowserStatus',
    'installMcpBrowser',
    'loadMemory',
    'getMemoryProposal',
    'confirmMemoryProposal',
    'dismissMemoryProposal',
    'createMemoryEntry',
    'updateMemoryEntry',
    'deleteMemoryEntry',
    'exportMemory',
    'getMemorySettings',
    'saveMemorySettings',
    'getWorkspaceMemorySettings',
    'saveWorkspaceMemorySettings',
    'listWorkspaceFiles',
    'readWorkspaceFile',
    'readWorkspaceImage',
    'downloadWorkspaceFile'
] as const;

export type AgentCommandName = typeof AGENT_COMMANDS[number];

export interface AgentsRuntimeInfo {
    version: string;
    home: string;
    workspace: Workspace | null;
}

export interface AgentsState {
    runtime: AgentsRuntimeInfo;
    workspaces: Workspace[];
    settings: GlobalSettings;
    sessions: SessionInfo[];
    groups: SessionGroup[];
}

export interface WorkspaceCandidate {
    name: string;
    path: string;
}

export interface SessionMetadataView {
    name?: string;
    pinned: boolean;
    archived: boolean;
    groups: string[];
}

export interface OpenSessionOptions {
    start?: number;
    message?: string;
    leafEntryId?: string;
}

export interface PromptAttachment {
    name: string;
    mimeType: string;
    data: string;
}

export interface PromptInput {
    text?: string;
    attachments?: PromptAttachment[];
    /** Client generated prompt id the service acknowledges and deduplicates retries with. */
    clientId?: string;
}

export interface PromptAcceptance {
    accepted: boolean;
    queued?: 'steering' | 'followUp';
    text: string;
    attachments: number;
}

export interface QueueUpdate {
    direction?: 'up' | 'down';
    mode?: 'steering' | 'followUp';
}

export interface TakenQueuedMessage extends QueueState {
    text: string;
}

export interface RollbackView {
    id: string;
    targetId: string;
    restoreEntryId: string;
    draft: string;
}

export interface FileLink {
    input: string;
    path: string;
    type: 'file' | 'directory';
    absolutePath?: string;
}

export interface GlobalSettingsInput extends Omit<GlobalSettings, 'providers'> {
    apiKey?: string;
}

export interface AuthLoginInput {
    providerId: string;
    apiKey?: string;
}

export interface ModelRefreshInput {
    /** Target workspace of the refresh; omitted refreshes the installation wide catalog. */
    workspaceId?: string;
    providerId?: string;
    force?: boolean;
    allowNetwork?: boolean;
}

export interface ModelRefreshResult {
    errors: Array<{ providerId: string; message: string }>;
}

export interface ModelPreferencesInput {
    /** Target workspace of the save; omitted saves the installation default. */
    workspaceId?: string;
    enabledModels: string[];
    defaultProvider: string;
    defaultModel: string;
    thinkingLevel: GlobalSettings['thinkingLevel'];
}

export type AgentsFrame =
    | { type: 'snapshot'; sessionId: string; snapshot: AgentSnapshot }
    | { type: 'event'; sessionId: string; event: unknown }
    | { type: 'queue'; sessionId: string; queue: QueueState['queue']; queueRevision: number }
    /** Acknowledgement of one prompt of this Session. */
    | { type: 'promptAck'; sessionId: string; clientId: string; status: PromptAckStatus; itemId?: string; error?: string }
    | { type: 'subagents'; sessionId: string; state: SubagentSessionState }
    | { type: 'modelSpeed'; sessionId: string; modelSpeed: ModelSpeed }
    /** Saved preset list; every open Session uses the same catalog. */
    | { type: 'modelPresets'; modelPresets: ModelPresetSettings }
    /** Group ids the service assigned to a Session after automatic grouping. */
    | { type: 'sessionMeta'; sessionId: string; groups: string[] }
    | { type: 'status'; sessions: import('./agents-types').SessionRuntimeStatus[] }
    | { type: 'notice'; sessionId?: string; message: string }
    | { type: 'warning'; message: string }
    | { type: 'sessionDeleted'; sessionId: string }
    | { type: 'auth'; flow: SubscriptionAuthFlow }
    | { type: 'questions'; sessionId: string; questions: QuestionGroupState[] }
    /** IDE frame: the component maintenance view changed. */
    | { type: 'components'; components: ComponentsResponse }
    /** IDE frame: one component job changed. */
    | { type: 'componentJob'; job: ComponentJob }
    | { type: 'terminal'; terminalId: string; event: 'data'; data: string; offset: number }
    | { type: 'terminal'; terminalId: string; event: 'exit'; exitCode: number }
    | { type: 'terminal'; terminalId: string; event: 'closed' };

export interface AgentsClient {
    onFrame(frame: AgentsFrame): void;
}

export interface AgentsService {
    getState(): Promise<AgentsState>;

    selectWorkspace(path: string): Promise<AgentsState>;
    listWorkspaceCandidates(): Promise<WorkspaceCandidate[]>;
    createWorkspace(path: string): Promise<AgentsState>;

    listSessions(): Promise<SessionInfo[]>;
    listSessionGroups(): Promise<SessionGroup[]>;
    createSessionGroup(name: string): Promise<SessionGroup>;
    renameSessionGroup(id: string, name: string): Promise<SessionGroup>;
    deleteSessionGroup(id: string): Promise<void>;
    setSessionPinned(id: string, pinned: boolean): Promise<SessionMetadataView>;
    setSessionArchived(id: string, archived: boolean): Promise<SessionMetadataView>;
    setSessionGroups(id: string, groups: string[]): Promise<SessionMetadataView>;

    createSession(): Promise<{ id: string }>;
    openSession(id: string, options?: OpenSessionOptions): Promise<AgentSnapshot>;
    /** Reads one snapshot over a snapshot-only connection; the list prefetch uses it for unopened Sessions. */
    fetchSessionSnapshot(id: string): Promise<AgentSnapshot>;
    closeSession(id: string): Promise<void>;
    renameSession(id: string, name: string): Promise<SessionMetadataView>;
    deleteSession(id: string): Promise<void>;
    clearSession(id: string): Promise<void>;
    exportSession(id: string): Promise<{ filename: string; content: string }>;

    prompt(id: string, input: PromptInput, clientId?: string): Promise<PromptAcceptance>;
    abort(id: string): Promise<void>;
    /** `instructions` are appended to the compaction request of a manual `/compact`. */
    compact(id: string, instructions?: string): Promise<void>;
    loadEarlier(id: string, start?: number): Promise<AgentSnapshot>;

    updateQueue(id: string, itemId: string, change: QueueUpdate, operationId: string): Promise<QueueState>;
    takeQueuedMessage(id: string, itemId: string, operationId: string): Promise<TakenQueuedMessage>;
    mergeFollowUps(id: string, operationId: string): Promise<QueueState>;

    forkSession(id: string, entryId: string): Promise<{ id: string }>;
    rollbackSession(id: string, entryId: string): Promise<RollbackView>;
    restoreRollback(id: string): Promise<void>;

    answerQuestion(id: string, toolCallId: string, answers: QuestionAnswer[]): Promise<void>;
    dismissQuestion(id: string, toolCallId: string): Promise<void>;

    setModel(id: string, provider: string, model: string): Promise<AgentSnapshot>;
    setThinkingLevel(id: string, level: string): Promise<AgentSnapshot>;
    listModels(providerId?: string): Promise<{ models: ModelOption[]; sessionModels: SessionModelOption[] }>;
    refreshModels(input?: ModelRefreshInput): Promise<ModelRefreshResult>;
    /** Reads the preferences of one workspace, or the installation default when no workspace is named. */
    getModelPreferences(workspaceId?: string): Promise<ModelPreferences>;
    saveModelPreferences(input: ModelPreferencesInput): Promise<ModelPreferences>;

    saveSettings(input: GlobalSettingsInput): Promise<GlobalSettings>;
    loginProvider(providerId: string, apiKey?: string): Promise<GlobalSettings>;
    respondToAuthPrompt(flowId: string, promptId: string, value: string): Promise<SubscriptionAuthFlow>;
    cancelProviderLogin(flowId: string): Promise<void>;
    logoutProvider(providerId: string): Promise<GlobalSettings>;

    listSkills(): Promise<SkillsResponse>;
    saveSkillSelection(selection: SkillSelection): Promise<SkillsResponse>;
    reloadSkills(): Promise<{ reloaded: number }>;
    listMcpServers(): Promise<McpServersResponse>;
    setMcpEnabled(name: string, enabled: boolean): Promise<{ ok: true }>;
    /** Toggles the advanced capabilities of one MCP server. */
    setMcpAdvanced(name: string, enabled: boolean): Promise<void>;
    getMcpBrowserStatus(): Promise<McpBrowserStatus>;
    installMcpBrowser(): Promise<McpBrowserStatus>;
    listExtensions(): Promise<ExtensionsResponse>;
    reloadExtensions(): Promise<{ reloaded: number }>;

    resolveFileLinks(paths: string[], basePath?: string): Promise<{ links: FileLink[] }>;
    searchWorkspaceFiles(query: string): Promise<import('./agents-types').FileSearchEntry[]>;
    searchSessions(query: string, filters: SessionSearchFilters): Promise<SessionSearchResponse>;
    openExternal(url: string): Promise<void>;

    selectTerminalWorkspace(path: string): Promise<void>;
    listTerminals(): Promise<TerminalInfo[]>;
    createTerminal(dimensions?: TerminalDimensions): Promise<TerminalInfo>;
    attachTerminal(id: string, offset?: number): Promise<TerminalSnapshot>;
    writeTerminal(id: string, data: string): Promise<void>;
    resizeTerminal(id: string, cols: number, rows: number): Promise<TerminalInfo>;
    renameTerminal(id: string, title: string): Promise<TerminalInfo>;
    closeTerminal(id: string): Promise<void>;
    getTerminalSettings(): Promise<TerminalSettingsResponse>;
    saveTerminalSettings(settings: TerminalSettingsView): Promise<TerminalSettingsResponse>;

    // ----- Session details and approvals -----------------------------------

    /** Approves one pending delete command and returns the snapshot that follows the decision. */
    approveTool(id: string, approvalId: string): Promise<AgentSnapshot>;
    denyTool(id: string, approvalId: string): Promise<AgentSnapshot>;
    setCacheRetention(id: string, value: CacheRetentionValue): Promise<AgentSnapshot>;
    /** `null` follows the global default preset. */
    setModelPreset(id: string, presetId: string | null): Promise<AgentSnapshot>;
    /** Reloads skills, extensions and MCP servers of an idle Session. */
    reloadSession(id: string): Promise<void>;
    autonameSession(id: string): Promise<{ name: string }>;
    listSessionSubagents(id: string): Promise<SubagentSessionState>;
    moveSessionGroup(id: string, direction: 'up' | 'down'): Promise<SessionGroup[]>;

    // ----- Settings surfaces ----------------------------------------------

    getProjectInstructions(): Promise<ProjectInstructionsResponse>;
    saveProjectInstructions(input: ProjectInstructionsSettings): Promise<ProjectInstructionsResponse>;
    getSessionAutomation(): Promise<SessionAutomationResponse>;
    saveSessionAutomation(settings: SessionAutomationSettings): Promise<SessionAutomationResponse>;
    /** Reads the presets of one workspace, or the installation default when no workspace is named. */
    getModelPresets(workspaceId?: string): Promise<ModelPresetsResponse>;
    saveModelPresets(settings: ModelPresetSettings, workspaceId?: string): Promise<ModelPresetsResponse>;
    getApprovalSettings(): Promise<DeleteCommandApprovalSettings>;
    saveApprovalSettings(input: ApprovalSettingsInput): Promise<DeleteCommandApprovalSettings>;
    /** Approval settings of the bound workspace together with the inherited global values. */
    getWorkspaceApprovalSettings(): Promise<ApprovalSettingsView>;
    saveWorkspaceApprovalSettings(input: WorkspaceApprovalSettingsInput): Promise<ApprovalSettingsView>;
    /** Stores the global cache retention; a Session override still takes precedence. */
    saveCacheRetentionDefault(value: CacheRetentionValue): Promise<{ cacheRetention: CacheRetentionValue }>;
    getSystemPrompt(): Promise<SystemPromptPreview>;

    // ----- Provider plugins and components ------------------------------

    getProviderPlugins(): Promise<ProviderPluginsResponse>;
    reloadProviderPlugins(): Promise<ProviderPluginsReloadResult>;
    createProviderInstance(input: ProviderInstanceInput): Promise<ProviderInstanceCreateResult>;
    deleteProviderInstance(providerId: string): Promise<ProviderInstanceResult>;
    getComponents(): Promise<ComponentsResponse>;
    getComponentJob(jobId: string): Promise<ComponentJob>;
    /** Reads the release feed candidate; `refresh` bypasses the cache of the service. */
    getComponentCandidate(refresh?: boolean, allowPrerelease?: boolean): Promise<ComponentCandidateResponse>;
    updateComponent(component: ComponentName, action: ComponentAction, version?: string, allowPrerelease?: boolean): Promise<ComponentJobStart>;
    /** Asks the service to restart into the installed release of a job whose status is `ready`. */
    restartComponent(jobId: string): Promise<ComponentRestartResult>;
    /** Cancels a queued, running or ready job through the service; the installed version stays in service. */
    cancelComponent(jobId: string): Promise<ComponentCancelResult>;
    /** Reads `/api/health` through the connection probe of the IDE backend. */
    getServiceHealth(): Promise<ComponentServiceHealth>;
    /** Starts or stops the component change pump that feeds the `components` and `componentJob` frames. */
    setComponentsWatch(active: boolean): Promise<void>;

    // ----- Memory ---------------------------------------------------------

    loadMemory(): Promise<MemorySnapshot>;
    getMemoryProposal(proposalId: string): Promise<MemoryProposalReview>;
    confirmMemoryProposal(proposalId: string, input: MemoryConfirmation): Promise<MemoryProposal>;
    dismissMemoryProposal(proposalId: string): Promise<MemoryProposal>;
    createMemoryEntry(draft: MemoryDraft): Promise<MemoryEntry>;
    updateMemoryEntry(entryId: string, patch: MemoryEntryPatch): Promise<MemoryEntry>;
    deleteMemoryEntry(entryId: string, revision: number): Promise<void>;
    /** Returns the workspace MEMORY.md content; the IDE writes it through its own save dialog. */
    exportMemory(): Promise<string>;
    getMemorySettings(): Promise<GlobalMemorySettingsResponse>;
    saveMemorySettings(patch: Partial<MemorySettings>): Promise<GlobalMemorySettingsResponse>;
    getWorkspaceMemorySettings(): Promise<WorkspaceMemorySettingsResponse>;
    saveWorkspaceMemorySettings(patch: MemoryOverridesPatch): Promise<WorkspaceMemorySettingsResponse>;

    // ----- Workspaces and files ------------------------------------------

    listWorkspaceFiles(path: string): Promise<FileEntry[]>;
    readWorkspaceFile(path: string): Promise<FileContent>;
    readWorkspaceImage(path: string): Promise<WorkspaceBinaryFile>;
    downloadWorkspaceFile(path: string): Promise<WorkspaceBinaryFile>;
}
