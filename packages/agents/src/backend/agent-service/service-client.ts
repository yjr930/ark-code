import { basename } from 'node:path';
import type {
    ExtensionsResponse,
    FileSearchEntry,
    GlobalSettings,
    McpServersResponse,
    ModelOption,
    ModelPreferences,
    SessionGroup,
    SessionInfo,
    SessionModelOption,
    SessionRuntimeStatus,
    SkillSelection,
    SkillsResponse,
    SubscriptionAuthFlow,
    TerminalInfo,
    TerminalSettings,
    TerminalSettingsResponse
} from '../../common/agents-types';
import type { TerminalDimensions } from '../../common/agent-terminals';
import type { QuestionAnswer } from '../../common/questions';
import type { AgentServiceHttp } from './http';
import type {
    ServiceCreateSessionResponse,
    ServiceFileLinksResponse,
    ServiceFileSearchResponse,
    ServiceForkResponse,
    ServiceGlobalSettings,
    ServiceGlobalSettingsInput,
    ServiceGroupsResponse,
    ServiceHealth,
    ServiceMcpResponse,
    ServiceModelListResponse,
    ServiceModelRefreshResponse,
    ServicePreferencesResponse,
    ServiceQueueResponse,
    ServiceRollbackView,
    ServiceSessionAuth,
    ServiceSessionMetadata,
    ServiceSessionModelListResponse,
    ServiceSessionsResponse,
    ServiceSkillsResponse,
    ServiceSkillsSaveResponse,
    ServiceStatusesResponse,
    ServiceTerminalsResponse,
    ServiceWorkspace
} from './types';

/** Typed REST client of the Ark Code agent service. */
export class AgentServiceClient {

    constructor(readonly http: AgentServiceHttp) {}

    health(): Promise<ServiceHealth> {
        return this.http.request<ServiceHealth>('GET', '/api/health', undefined, { timeoutMs: 5000 });
    }

    session(): Promise<ServiceSessionAuth> {
        return this.http.request<ServiceSessionAuth>('GET', '/api/auth/session', undefined, { timeoutMs: 5000 });
    }

    login(username: string, password: string): Promise<ServiceSessionAuth> {
        return this.http.request<ServiceSessionAuth>('POST', '/api/auth/login', { username, password }, { timeoutMs: 15_000 });
    }

    async listWorkspaces(): Promise<ServiceWorkspace[]> {
        const response = await this.http.request<{ workspaces: ServiceWorkspace[] }>('GET', '/api/workspaces');
        return Array.isArray(response.workspaces) ? response.workspaces : [];
    }

    addWorkspace(path: string, name = basename(path)): Promise<ServiceWorkspace> {
        return this.http.request<ServiceWorkspace>('POST', '/api/workspaces', { name, path });
    }

    async listSessions(workspaceId: string): Promise<SessionInfo[]> {
        const response = await this.http.request<ServiceSessionsResponse>('GET', this.workspacePath(workspaceId, '/sessions'));
        return Array.isArray(response.sessions) ? response.sessions : [];
    }

    async listStatuses(workspaceId: string): Promise<SessionRuntimeStatus[]> {
        const response = await this.http.request<ServiceStatusesResponse>('GET', this.workspacePath(workspaceId, '/session-statuses'));
        return (Array.isArray(response.statuses) ? response.statuses : []).map(status => ({
            id: status.id,
            state: status.state,
            ...(status.waitingForAnswer !== undefined ? { waitingForAnswer: status.waitingForAnswer } : {}),
            statusRevision: status.statusRevision,
            updateRevision: status.updateRevision,
            ...(status.errorMessage ? { errorMessage: status.errorMessage } : {})
        }));
    }

    async listSessionGroups(workspaceId: string): Promise<SessionGroup[]> {
        const response = await this.http.request<ServiceGroupsResponse>('GET', this.workspacePath(workspaceId, '/session-groups'));
        return Array.isArray(response.groups) ? response.groups : [];
    }

    createSessionGroup(workspaceId: string, name: string): Promise<SessionGroup> {
        return this.http.request<SessionGroup>('POST', this.workspacePath(workspaceId, '/session-groups'), { name });
    }

    renameSessionGroup(workspaceId: string, groupId: string, name: string): Promise<SessionGroup> {
        return this.http.request<SessionGroup>('PATCH', this.workspacePath(workspaceId, `/session-groups/${encodeURIComponent(groupId)}`), { name });
    }

    deleteSessionGroup(workspaceId: string, groupId: string): Promise<void> {
        return this.http.request<void>('DELETE', this.workspacePath(workspaceId, `/session-groups/${encodeURIComponent(groupId)}`));
    }

    async updateSession(workspaceId: string, sessionId: string, patch: { name?: string; pinned?: boolean; archived?: boolean; groups?: string[] }): Promise<ServiceSessionMetadata> {
        return this.http.request<ServiceSessionMetadata>('PATCH', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}`), patch);
    }

    createSession(workspaceId: string): Promise<ServiceCreateSessionResponse> {
        return this.http.request<ServiceCreateSessionResponse>('POST', this.workspacePath(workspaceId, '/sessions'));
    }

    deleteSession(workspaceId: string, sessionId: string): Promise<void> {
        return this.http.request<void>('DELETE', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}`));
    }

    abortSession(workspaceId: string, sessionId: string): Promise<void> {
        return this.http.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/abort`));
    }

    forkSession(workspaceId: string, sessionId: string, entryId: string): Promise<ServiceForkResponse> {
        return this.http.request<ServiceForkResponse>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/fork`), { entryId });
    }

    rollbackSession(workspaceId: string, sessionId: string, entryId: string): Promise<ServiceRollbackView> {
        return this.http.request<ServiceRollbackView>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/rollback`), { entryId });
    }

    restoreRollback(workspaceId: string, sessionId: string): Promise<void> {
        return this.http.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/rollback/restore`));
    }

    updateQueue(workspaceId: string, sessionId: string, itemId: string, change: { direction?: 'up' | 'down'; mode?: 'steering' | 'followUp' }, operationId: string): Promise<ServiceQueueResponse> {
        return this.http.request<ServiceQueueResponse>('PATCH', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`), {
            ...change,
            operationId
        });
    }

    takeQueuedMessage(workspaceId: string, sessionId: string, itemId: string, operationId: string): Promise<ServiceQueueResponse> {
        return this.http.request<ServiceQueueResponse>('DELETE', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}?operationId=${encodeURIComponent(operationId)}`));
    }

    mergeFollowUps(workspaceId: string, sessionId: string, operationId: string): Promise<ServiceQueueResponse> {
        return this.http.request<ServiceQueueResponse>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/queue/merge-follow-ups`), { operationId });
    }

    answerQuestion(workspaceId: string, sessionId: string, toolCallId: string, answers: QuestionAnswer[]): Promise<void> {
        return this.http.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(toolCallId)}/answer`), { answers });
    }

    dismissQuestion(workspaceId: string, sessionId: string, toolCallId: string): Promise<void> {
        return this.http.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(toolCallId)}/dismiss`));
    }

    getGlobalSettings(): Promise<ServiceGlobalSettings> {
        return this.http.request<ServiceGlobalSettings>('GET', '/api/settings/global');
    }

    saveGlobalSettings(input: ServiceGlobalSettingsInput): Promise<ServiceGlobalSettings> {
        return this.http.request<ServiceGlobalSettings>('PUT', '/api/settings/global', input);
    }

    saveSystemPrompt(append: string): Promise<void> {
        return this.http.request<void>('PUT', '/api/settings/system-prompt', { append });
    }

    saveFilePreferences(files: GlobalSettings['files']): Promise<void> {
        return this.http.request<void>('PUT', '/api/settings/preferences', { files });
    }

    async getModels(providerId: string): Promise<ModelOption[]> {
        const response = await this.http.request<ServiceModelListResponse>('GET', `/api/settings/models?provider=${encodeURIComponent(providerId)}`);
        return Array.isArray(response.models) ? response.models : [];
    }

    async getSessionModels(): Promise<SessionModelOption[]> {
        const response = await this.http.request<ServiceSessionModelListResponse>('GET', '/api/settings/session-models');
        return Array.isArray(response.models) ? response.models : [];
    }

    refreshModels(): Promise<ServiceModelRefreshResponse> {
        return this.http.request<ServiceModelRefreshResponse>('POST', '/api/settings/models/refresh');
    }

    getModelPreferences(): Promise<ModelPreferences> {
        return this.http.request<ModelPreferences>('GET', '/api/settings/model-preferences');
    }

    saveModelPreferences(input: { enabledModels: string[]; defaultProvider: string; defaultModel: string; thinkingLevel: GlobalSettings['thinkingLevel'] }): Promise<ModelPreferences> {
        return this.http.request<ModelPreferences>('PUT', '/api/settings/model-preferences', input);
    }

    loginApiKey(providerId: string, apiKey: string): Promise<ServiceGlobalSettings> {
        return this.http.request<ServiceGlobalSettings>('POST', `/api/settings/providers/${encodeURIComponent(providerId)}/api-key`, { apiKey });
    }

    logoutProvider(providerId: string): Promise<ServiceGlobalSettings> {
        return this.http.request<ServiceGlobalSettings>('DELETE', `/api/settings/providers/${encodeURIComponent(providerId)}/credential`);
    }

    startSubscriptionLogin(providerId: string): Promise<SubscriptionAuthFlow> {
        return this.http.request<SubscriptionAuthFlow>('POST', '/api/settings/subscription-logins', { providerId });
    }

    getSubscriptionLogin(flowId: string): Promise<SubscriptionAuthFlow> {
        return this.http.request<SubscriptionAuthFlow>('GET', `/api/settings/subscription-logins/${encodeURIComponent(flowId)}`);
    }

    answerSubscriptionLogin(flowId: string, promptId: string, value: string): Promise<SubscriptionAuthFlow> {
        return this.http.request<SubscriptionAuthFlow>('POST', `/api/settings/subscription-logins/${encodeURIComponent(flowId)}/answer`, { promptId, value });
    }

    cancelSubscriptionLogin(flowId: string): Promise<void> {
        return this.http.request<void>('DELETE', `/api/settings/subscription-logins/${encodeURIComponent(flowId)}`);
    }

    async listSkills(workspaceId: string): Promise<SkillsResponse> {
        const [response, preferences] = await Promise.all([
            this.http.request<ServiceSkillsResponse>('GET', `/api/skills?workspaceId=${encodeURIComponent(workspaceId)}`),
            this.http.request<ServicePreferencesResponse>('GET', '/api/settings/preferences')
        ]);
        return {
            builtin: response.builtin ?? [],
            global: response.global ?? [],
            workspace: response.workspace ?? [],
            diagnostics: response.diagnostics ?? [],
            selection: preferences.skills ?? emptySkillSelection(),
            workspaceId
        };
    }

    saveSkillSelection(selection: SkillSelection): Promise<ServiceSkillsSaveResponse> {
        return this.http.request<ServiceSkillsSaveResponse>('PUT', '/api/skills/selection', selection);
    }

    reloadSkills(): Promise<{ reloaded: number }> {
        return this.http.request<{ reloaded: number }>('POST', '/api/skills/reload');
    }

    listMcpServers(workspaceId: string): Promise<McpServersResponse> {
        return this.http.request<McpServersResponse>('GET', `/api/mcp?workspaceId=${encodeURIComponent(workspaceId)}`);
    }

    setMcpEnabled(name: string, enabled: boolean, workspaceId: string): Promise<{ ok: true }> {
        return this.http.request<{ ok: true }>('PUT', `/api/mcp/servers/${encodeURIComponent(name)}/state`, { enabled, workspaceId });
    }

    listExtensions(workspaceId: string): Promise<ExtensionsResponse> {
        return this.http.request<ExtensionsResponse>('GET', `/api/extensions?workspaceId=${encodeURIComponent(workspaceId)}`);
    }

    reloadExtensions(): Promise<{ reloaded: number }> {
        return this.http.request<{ reloaded: number }>('POST', '/api/extensions/reload');
    }

    async resolveFileLinks(workspaceId: string, paths: string[], basePath?: string): Promise<ServiceFileLinksResponse> {
        return this.http.request<ServiceFileLinksResponse>('POST', this.workspacePath(workspaceId, '/file-links/resolve'), {
            paths,
            ...(basePath !== undefined ? { basePath } : {})
        });
    }

    async searchWorkspaceFiles(workspaceId: string, query: string): Promise<FileSearchEntry[]> {
        const response = await this.http.request<ServiceFileSearchResponse>('GET', this.workspacePath(workspaceId, `/file-search?q=${encodeURIComponent(query)}`));
        return Array.isArray(response.entries) ? response.entries : [];
    }

    async listTerminals(workspaceId: string): Promise<TerminalInfo[]> {
        const response = await this.http.request<ServiceTerminalsResponse>('GET', this.workspacePath(workspaceId, '/terminals'));
        return Array.isArray(response.terminals) ? response.terminals : [];
    }

    createTerminal(workspaceId: string, dimensions?: TerminalDimensions): Promise<TerminalInfo> {
        return this.http.request<TerminalInfo>('POST', this.workspacePath(workspaceId, '/terminals'), dimensions ?? {});
    }

    deleteTerminal(workspaceId: string, terminalId: string): Promise<void> {
        return this.http.request<void>('DELETE', this.workspacePath(workspaceId, `/terminals/${encodeURIComponent(terminalId)}`));
    }

    getTerminalSettings(): Promise<TerminalSettingsResponse> {
        return this.http.request<TerminalSettingsResponse>('GET', '/api/settings/terminal');
    }

    saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettingsResponse> {
        return this.http.request<TerminalSettingsResponse>('PUT', '/api/settings/terminal', settings);
    }

    protected workspacePath(workspaceId: string, suffix: string): string {
        return `/api/workspaces/${encodeURIComponent(workspaceId)}${suffix}`;
    }
}

export function emptySkillSelection(): SkillSelection {
    return { disabledBuiltin: [], disabledGlobal: [], disabledWorkspace: {} };
}
