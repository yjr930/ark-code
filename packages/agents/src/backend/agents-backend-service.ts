import { injectable, inject } from '@theia/core/shared/inversify';
import type {
    AgentsService,
    AgentsState,
    FileLink,
    GlobalSettingsInput,
    ModelRefreshInput,
    ModelRefreshResult,
    ModelPreferencesInput,
    OpenSessionOptions,
    PromptAcceptance,
    PromptInput,
    QueueUpdate,
    RollbackView,
    SessionMetadataView,
    TakenQueuedMessage,
    WorkspaceCandidate
} from '../common/agents-api';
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
} from '../common/agents-types';
import type { QuestionAnswer } from '../common/questions';
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../common/agent-terminals';
import type { TerminalSettings, TerminalSettingsResponse } from '../common/agents-types';
import { AgentsHostBridge } from './agents-host-bridge';

/**
 * RPC facade registered on the Theia backend. Every method is forwarded to the
 * host process; the facade itself holds no runtime state.
 */
@injectable()
export class AgentsBackendService implements AgentsService {

    @inject(AgentsHostBridge)
    protected readonly bridge: AgentsHostBridge;

    protected call<T>(method: string, ...args: unknown[]): Promise<T> {
        while (args.length > 0 && args[args.length - 1] === undefined) {
            args.pop();
        }
        return this.bridge.request<T>(method, args);
    }

    getState(): Promise<AgentsState> {
        return this.call('getState');
    }

    selectWorkspace(path: string): Promise<AgentsState> {
        return this.call('selectWorkspace', path);
    }

    listWorkspaceCandidates(): Promise<WorkspaceCandidate[]> {
        return this.call('listWorkspaceCandidates');
    }

    createWorkspace(path: string): Promise<AgentsState> {
        return this.call('createWorkspace', path);
    }

    listSessions(): Promise<SessionInfo[]> {
        return this.call('listSessions');
    }

    listSessionGroups(): Promise<SessionGroup[]> {
        return this.call('listSessionGroups');
    }

    createSessionGroup(name: string): Promise<SessionGroup> {
        return this.call('createSessionGroup', name);
    }

    renameSessionGroup(id: string, name: string): Promise<SessionGroup> {
        return this.call('renameSessionGroup', id, name);
    }

    deleteSessionGroup(id: string): Promise<void> {
        return this.call('deleteSessionGroup', id);
    }

    setSessionPinned(id: string, pinned: boolean): Promise<SessionMetadataView> {
        return this.call('setSessionPinned', id, pinned);
    }

    setSessionArchived(id: string, archived: boolean): Promise<SessionMetadataView> {
        return this.call('setSessionArchived', id, archived);
    }

    setSessionGroups(id: string, groups: string[]): Promise<SessionMetadataView> {
        return this.call('setSessionGroups', id, groups);
    }

    createSession(): Promise<{ id: string }> {
        return this.call('createSession');
    }

    openSession(id: string, options?: OpenSessionOptions): Promise<AgentSnapshot> {
        return this.call('openSession', id, options);
    }

    closeSession(id: string): Promise<void> {
        return this.call('closeSession', id);
    }

    renameSession(id: string, name: string): Promise<SessionMetadataView> {
        return this.call('renameSession', id, name);
    }

    deleteSession(id: string): Promise<void> {
        return this.call('deleteSession', id);
    }

    clearSession(id: string): Promise<void> {
        return this.call('clearSession', id);
    }

    exportSession(id: string): Promise<{ filename: string; content: string }> {
        return this.call('exportSession', id);
    }

    prompt(id: string, input: PromptInput): Promise<PromptAcceptance> {
        return this.call('prompt', id, input);
    }

    abort(id: string): Promise<void> {
        return this.call('abort', id);
    }

    compact(id: string): Promise<void> {
        return this.call('compact', id);
    }

    loadEarlier(id: string, start?: number): Promise<AgentSnapshot> {
        return this.call('loadEarlier', id, start);
    }

    updateQueue(id: string, itemId: string, change: QueueUpdate, operationId: string): Promise<QueueState> {
        return this.call('updateQueue', id, itemId, change, operationId);
    }

    takeQueuedMessage(id: string, itemId: string, operationId: string): Promise<TakenQueuedMessage> {
        return this.call('takeQueuedMessage', id, itemId, operationId);
    }

    mergeFollowUps(id: string, operationId: string): Promise<QueueState> {
        return this.call('mergeFollowUps', id, operationId);
    }

    forkSession(id: string, entryId: string): Promise<{ id: string }> {
        return this.call('forkSession', id, entryId);
    }

    rollbackSession(id: string, entryId: string): Promise<RollbackView> {
        return this.call('rollbackSession', id, entryId);
    }

    restoreRollback(id: string): Promise<void> {
        return this.call('restoreRollback', id);
    }

    answerQuestion(id: string, toolCallId: string, answers: QuestionAnswer[]): Promise<void> {
        return this.call('answerQuestion', id, toolCallId, answers);
    }

    dismissQuestion(id: string, toolCallId: string): Promise<void> {
        return this.call('dismissQuestion', id, toolCallId);
    }

    setModel(id: string, provider: string, model: string): Promise<AgentSnapshot> {
        return this.call('setModel', id, provider, model);
    }

    setThinkingLevel(id: string, level: string): Promise<AgentSnapshot> {
        return this.call('setThinkingLevel', id, level);
    }

    listModels(providerId?: string): Promise<{ models: ModelOption[]; sessionModels: SessionModelOption[] }> {
        return this.call('listModels', providerId);
    }

    refreshModels(input?: ModelRefreshInput): Promise<ModelRefreshResult> {
        return this.call('refreshModels', input);
    }

    getModelPreferences(): Promise<ModelPreferences> {
        return this.call('getModelPreferences');
    }

    saveModelPreferences(input: ModelPreferencesInput): Promise<ModelPreferences> {
        return this.call('saveModelPreferences', input);
    }

    saveSettings(input: GlobalSettingsInput): Promise<GlobalSettings> {
        return this.call('saveSettings', input);
    }

    loginProvider(providerId: string, apiKey?: string): Promise<GlobalSettings> {
        return this.call('loginProvider', providerId, apiKey);
    }

    respondToAuthPrompt(flowId: string, promptId: string, value: string): Promise<SubscriptionAuthFlow> {
        return this.call('respondToAuthPrompt', flowId, promptId, value);
    }

    cancelProviderLogin(flowId: string): Promise<void> {
        return this.call('cancelProviderLogin', flowId);
    }

    logoutProvider(providerId: string): Promise<GlobalSettings> {
        return this.call('logoutProvider', providerId);
    }

    listSkills(): Promise<SkillsResponse> {
        return this.call('listSkills');
    }

    saveSkillSelection(selection: SkillSelection): Promise<SkillsResponse> {
        return this.call('saveSkillSelection', selection);
    }

    reloadSkills(): Promise<{ reloaded: number }> {
        return this.call('reloadSkills');
    }

    listMcpServers(): Promise<McpServersResponse> {
        return this.call('listMcpServers');
    }

    setMcpEnabled(name: string, enabled: boolean): Promise<{ ok: true }> {
        return this.call('setMcpEnabled', name, enabled);
    }

    listExtensions(): Promise<ExtensionsResponse> {
        return this.call('listExtensions');
    }

    reloadExtensions(): Promise<{ reloaded: number }> {
        return this.call('reloadExtensions');
    }

    resolveFileLinks(paths: string[], basePath?: string): Promise<{ links: FileLink[] }> {
        return this.call('resolveFileLinks', paths, basePath);
    }

    searchWorkspaceFiles(query: string): Promise<import('../common/agents-types').FileSearchEntry[]> {
        return this.call('searchWorkspaceFiles', query);
    }

    openExternal(url: string): Promise<void> {
        return this.call('openExternal', url);
    }

    listTerminals(): Promise<TerminalInfo[]> {
        return this.call('listTerminals');
    }

    createTerminal(dimensions?: TerminalDimensions): Promise<TerminalInfo> {
        return this.call('createTerminal', dimensions);
    }

    attachTerminal(id: string, offset?: number): Promise<TerminalSnapshot> {
        return this.call('attachTerminal', id, offset);
    }

    writeTerminal(id: string, data: string): Promise<void> {
        return this.call('writeTerminal', id, data);
    }

    resizeTerminal(id: string, cols: number, rows: number): Promise<TerminalInfo> {
        return this.call('resizeTerminal', id, cols, rows);
    }

    closeTerminal(id: string): Promise<void> {
        return this.call('closeTerminal', id);
    }

    getTerminalSettings(): Promise<TerminalSettingsResponse> {
        return this.call('getTerminalSettings');
    }

    saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettingsResponse> {
        return this.call('saveTerminalSettings', settings);
    }
}
