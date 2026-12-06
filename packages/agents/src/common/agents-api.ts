import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from './agent-terminals';
import type { TerminalSettings as TerminalSettingsView, TerminalSettingsResponse } from './agents-types';
import type {
    AgentSnapshot,
    ExtensionsResponse,
    GlobalSettings,
    McpServersResponse,
    ModelOption,
    ModelPreferences,
    QuestionAnswer,
    QuestionGroupState,
    QueueState,
    SessionGroup,
    SessionInfo,
    SessionModelOption,
    SkillSelection,
    SkillsResponse,
    SubagentSessionState,
    SubscriptionAuthFlow,
    Workspace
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
    'openExternal',
    'listTerminals',
    'createTerminal',
    'attachTerminal',
    'writeTerminal',
    'resizeTerminal',
    'closeTerminal',
    'getTerminalSettings',
    'saveTerminalSettings'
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
}

export interface GlobalSettingsInput extends Omit<GlobalSettings, 'providers'> {
    apiKey?: string;
}

export interface AuthLoginInput {
    providerId: string;
    apiKey?: string;
}

export interface ModelRefreshInput {
    providerId?: string;
    force?: boolean;
    allowNetwork?: boolean;
}

export interface ModelRefreshResult {
    errors: Array<{ providerId: string; message: string }>;
}

export interface ModelPreferencesInput {
    enabledModels: string[];
    defaultProvider: string;
    defaultModel: string;
    thinkingLevel: GlobalSettings['thinkingLevel'];
}

export type AgentsFrame =
    | { type: 'snapshot'; sessionId: string; snapshot: AgentSnapshot }
    | { type: 'event'; sessionId: string; event: unknown }
    | { type: 'queue'; sessionId: string; queue: QueueState['queue']; queueRevision: number }
    | { type: 'subagents'; sessionId: string; state: SubagentSessionState }
    | { type: 'status'; sessions: import('./agents-types').SessionRuntimeStatus[] }
    | { type: 'notice'; sessionId?: string; message: string }
    | { type: 'warning'; message: string }
    | { type: 'sessionDeleted'; sessionId: string }
    | { type: 'auth'; flow: SubscriptionAuthFlow }
    | { type: 'questions'; sessionId: string; questions: QuestionGroupState[] }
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
    searchWorkspaceFiles(query: string): Promise<import('./agents-types').FileSearchEntry[]>;
    openExternal(url: string): Promise<void>;

    listTerminals(): Promise<TerminalInfo[]>;
    createTerminal(dimensions?: TerminalDimensions): Promise<TerminalInfo>;
    attachTerminal(id: string, offset?: number): Promise<TerminalSnapshot>;
    writeTerminal(id: string, data: string): Promise<void>;
    resizeTerminal(id: string, cols: number, rows: number): Promise<TerminalInfo>;
    closeTerminal(id: string): Promise<void>;
    getTerminalSettings(): Promise<TerminalSettingsResponse>;
    saveTerminalSettings(settings: TerminalSettingsView): Promise<TerminalSettingsResponse>;
}
