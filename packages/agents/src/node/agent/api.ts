import type {
    AgentsFrame,
    AgentsState,
    FileLink,
    GlobalSettingsInput,
    ModelPreferencesInput,
    ModelRefreshInput,
    ModelRefreshResult,
    OpenSessionOptions,
    PromptAcceptance,
    PromptInput,
    QueueUpdate,
    RollbackView,
    SessionMetadataView,
    TakenQueuedMessage,
    WorkspaceCandidate
} from '../../common/agents-api';
import type {
    AgentSnapshot,
    ExtensionsResponse,
    GlobalSettings,
    McpServersResponse,
    ModelOption,
    ModelPreferences,
    QueueState,
    SessionGroup,
    SessionInfo,
    SessionModelOption,
    SkillSelection,
    SkillsResponse,
    SubscriptionAuthFlow
} from '../../common/agents-types';
import type { QuestionAnswer } from '../../common/questions';
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../../common/agent-terminals';
import type { TerminalSettings, TerminalSettingsResponse } from '../../common/agents-types';

/**
 * Runtime construction inputs. The workspace is authoritative: the runtime always serves it even
 * when no workspace registry exists yet. `onFrame` receives every downward frame described by
 * `AgentsFrame`; the desktop RPC bridge forwards them to the client unchanged.
 */
export interface AgentRuntimeOptions {
    workspace: string;
    home: string;
    onFrame(frame: AgentsFrame): void;
    /** Use the in-process faux provider for interface tests without network access. */
    fake?: boolean;
}

/** Commands shared by the host request dispatcher and the desktop client. */
export interface AgentRuntime {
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
    closeSession(id: string): Promise<void>;
    renameSession(id: string, name: string): Promise<SessionMetadataView>;
    deleteSession(id: string): Promise<void>;
    clearSession(id: string): Promise<void>;
    exportSession(id: string): Promise<{ filename: string; content: string }>;

    prompt(id: string, input: PromptInput): Promise<PromptAcceptance>;
    abort(id: string): Promise<void>;
    compact(id: string): Promise<void>;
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
    getModelPreferences(): Promise<ModelPreferences>;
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
    listExtensions(): Promise<ExtensionsResponse>;
    reloadExtensions(): Promise<{ reloaded: number }>;

    resolveFileLinks(paths: string[], basePath?: string): Promise<{ links: FileLink[] }>;
    openExternal(url: string): Promise<void>;

    listTerminals(): Promise<TerminalInfo[]>;
    createTerminal(dimensions?: TerminalDimensions): Promise<TerminalInfo>;
    attachTerminal(id: string, offset?: number): Promise<TerminalSnapshot>;
    writeTerminal(id: string, data: string): Promise<void>;
    resizeTerminal(id: string, cols: number, rows: number): Promise<TerminalInfo>;
    closeTerminal(id: string): Promise<void>;
    getTerminalSettings(): Promise<TerminalSettingsResponse>;
    saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettingsResponse>;

    dispose(): Promise<void>;
}
