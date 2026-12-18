import { basename } from 'node:path';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type {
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
    DeleteCommandApprovalSettings,
    ExtensionsResponse,
    FileContent,
    FileEntry,
    FileSearchEntry,
    GlobalMemorySettingsResponse,
    GlobalSettings,
    McpBrowserStatus,
    McpServersResponse,
    MemoryConfirmation,
    MemoryDraft,
    MemoryEntry,
    MemoryEntryPatch,
    MemoryOverridesPatch,
    MemoryProposal,
    MemoryProposalReview,
    MemorySettings,
    MemorySnapshot,
    ModelOption,
    ModelPreferences,
    ModelPresetSettings,
    ModelPresetsResponse,
    ProjectInstructionsResponse,
    ProjectInstructionsSettings,
    ProviderInstanceCreateResult,
    ProviderInstanceInput,
    ProviderInstanceResult,
    ProviderPluginsReloadResult,
    ProviderPluginsResponse,
    SessionAutomationResponse,
    SessionAutomationSettings,
    SessionGroup,
    SessionInfo,
    SessionModelOption,
    SessionRuntimeStatus,
    SessionSearchFilters,
    SessionSearchResponse,
    SkillSelection,
    SkillsResponse,
    SubagentSessionState,
    SubscriptionAuthFlow,
    SystemPromptPreview,
    TerminalInfo,
    TerminalSettings,
    TerminalSettingsResponse,
    WorkspaceApprovalSettingsInput,
    WorkspaceBinaryFile,
    WorkspaceMemorySettingsResponse
} from '../../common/agents-types';
import type { TerminalDimensions } from '../../common/agent-terminals';
import type { QuestionAnswer } from '../../common/questions';
import type { ModelPreferencesInput } from '../../common/agents-api';
import type { AgentServiceHttp, AgentServiceRequestOptions } from './http';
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

/** The service may build its file index on the first request, which takes longer than a plain read. */
const FILE_SEARCH_TIMEOUT_MS = 45_000;

/** Typed REST client of the Ark Code agent service. */
export class AgentServiceClient {

    constructor(
        readonly http: AgentServiceHttp,
        /** Receives transport failures, so the connection can report a degraded phase. */
        protected readonly reportFailure?: (error: unknown) => void,
        /** Runs after a request answered, so a degraded phase can recover without a probe. */
        protected readonly reportSuccess?: () => void
    ) {}

    /**
     * Runs one request and reports its outcome to the connection watchdog.
     *
     * The failure is rethrown unchanged, so every method keeps its own error handling.
     */
    protected async request<T>(method: string, path: string, body?: unknown, options?: AgentServiceRequestOptions): Promise<T> {
        try {
            const result = await this.http.request<T>(method, path, body, options);
            this.reportSuccess?.();
            return result;
        } catch (error) {
            this.reportFailure?.(error);
            throw error;
        }
    }

    health(): Promise<ServiceHealth> {
        return this.request<ServiceHealth>('GET', '/api/health', undefined, { timeoutMs: 5000 });
    }

    session(): Promise<ServiceSessionAuth> {
        return this.request<ServiceSessionAuth>('GET', '/api/auth/session', undefined, { timeoutMs: 5000 });
    }

    login(username: string, password: string): Promise<ServiceSessionAuth> {
        return this.request<ServiceSessionAuth>('POST', '/api/auth/login', { username, password }, { timeoutMs: 15_000 });
    }

    async listWorkspaces(): Promise<ServiceWorkspace[]> {
        const response = await this.request<{ workspaces: ServiceWorkspace[] }>('GET', '/api/workspaces');
        return Array.isArray(response.workspaces) ? response.workspaces : [];
    }

    addWorkspace(path: string, name = basename(path)): Promise<ServiceWorkspace> {
        return this.request<ServiceWorkspace>('POST', '/api/workspaces', { name, path });
    }

    async listSessions(workspaceId: string): Promise<SessionInfo[]> {
        const response = await this.request<ServiceSessionsResponse>('GET', this.workspacePath(workspaceId, '/sessions'));
        return Array.isArray(response.sessions) ? response.sessions : [];
    }

    async listStatuses(workspaceId: string): Promise<SessionRuntimeStatus[]> {
        const response = await this.request<ServiceStatusesResponse>('GET', this.workspacePath(workspaceId, '/session-statuses'));
        return (Array.isArray(response.statuses) ? response.statuses : []).map(status => ({
            id: status.id,
            state: status.state,
            ...(status.waitingForAnswer !== undefined ? { waitingForAnswer: status.waitingForAnswer } : {}),
            ...(status.waitingForApproval !== undefined ? { waitingForApproval: status.waitingForApproval } : {}),
            ...(status.runtimeId ? { runtimeId: status.runtimeId } : {}),
            statusRevision: status.statusRevision,
            updateRevision: status.updateRevision,
            ...(status.errorMessage ? { errorMessage: status.errorMessage } : {})
        }));
    }

    async listSessionGroups(workspaceId: string): Promise<SessionGroup[]> {
        const response = await this.request<ServiceGroupsResponse>('GET', this.workspacePath(workspaceId, '/session-groups'));
        return Array.isArray(response.groups) ? response.groups : [];
    }

    createSessionGroup(workspaceId: string, name: string): Promise<SessionGroup> {
        return this.request<SessionGroup>('POST', this.workspacePath(workspaceId, '/session-groups'), { name });
    }

    renameSessionGroup(workspaceId: string, groupId: string, name: string): Promise<SessionGroup> {
        return this.request<SessionGroup>('PATCH', this.workspacePath(workspaceId, `/session-groups/${encodeURIComponent(groupId)}`), { name });
    }

    async deleteSessionGroup(workspaceId: string, groupId: string): Promise<void> {
        await this.request<void>('DELETE', this.workspacePath(workspaceId, `/session-groups/${encodeURIComponent(groupId)}`));
    }

    async moveSessionGroup(workspaceId: string, groupId: string, direction: 'up' | 'down'): Promise<SessionGroup[]> {
        const response = await this.request<ServiceGroupsResponse>('POST', this.workspacePath(workspaceId, `/session-groups/${encodeURIComponent(groupId)}/move`), { direction });
        return Array.isArray(response.groups) ? response.groups : [];
    }

    async updateSession(workspaceId: string, sessionId: string, patch: { name?: string; pinned?: boolean; archived?: boolean; groups?: string[] }): Promise<ServiceSessionMetadata> {
        return this.request<ServiceSessionMetadata>('PATCH', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}`), patch);
    }

    createSession(workspaceId: string): Promise<ServiceCreateSessionResponse> {
        return this.request<ServiceCreateSessionResponse>('POST', this.workspacePath(workspaceId, '/sessions'));
    }

    deleteSession(workspaceId: string, sessionId: string): Promise<void> {
        return this.request<void>('DELETE', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}`));
    }

    abortSession(workspaceId: string, sessionId: string): Promise<void> {
        return this.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/abort`));
    }

    forkSession(workspaceId: string, sessionId: string, entryId: string): Promise<ServiceForkResponse> {
        return this.request<ServiceForkResponse>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/fork`), { entryId });
    }

    rollbackSession(workspaceId: string, sessionId: string, entryId: string): Promise<ServiceRollbackView> {
        return this.request<ServiceRollbackView>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/rollback`), { entryId });
    }

    restoreRollback(workspaceId: string, sessionId: string): Promise<void> {
        return this.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/rollback/restore`));
    }

    reloadSession(workspaceId: string, sessionId: string): Promise<void> {
        return this.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/reload`));
    }

    autonameSession(workspaceId: string, sessionId: string): Promise<{ name: string }> {
        return this.request<{ name: string }>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/autoname`));
    }

    getSessionSubagents(workspaceId: string, sessionId: string): Promise<SubagentSessionState> {
        return this.request<SubagentSessionState>('GET', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/subagents`));
    }

    approveTool(workspaceId: string, sessionId: string, approvalId: string): Promise<void> {
        return this.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}/approve`));
    }

    denyTool(workspaceId: string, sessionId: string, approvalId: string): Promise<void> {
        return this.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}/deny`));
    }

    updateQueue(workspaceId: string, sessionId: string, itemId: string, change: { direction?: 'up' | 'down'; mode?: 'steering' | 'followUp' }, operationId: string): Promise<ServiceQueueResponse> {
        return this.request<ServiceQueueResponse>('PATCH', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`), {
            ...change,
            operationId
        });
    }

    takeQueuedMessage(workspaceId: string, sessionId: string, itemId: string, operationId: string): Promise<ServiceQueueResponse> {
        return this.request<ServiceQueueResponse>('DELETE', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}?operationId=${encodeURIComponent(operationId)}`));
    }

    mergeFollowUps(workspaceId: string, sessionId: string, operationId: string): Promise<ServiceQueueResponse> {
        return this.request<ServiceQueueResponse>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/queue/merge-follow-ups`), { operationId });
    }

    answerQuestion(workspaceId: string, sessionId: string, toolCallId: string, answers: QuestionAnswer[]): Promise<void> {
        return this.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(toolCallId)}/answer`), { answers });
    }

    dismissQuestion(workspaceId: string, sessionId: string, toolCallId: string): Promise<void> {
        return this.request<void>('POST', this.workspacePath(workspaceId, `/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(toolCallId)}/dismiss`));
    }

    getGlobalSettings(workspaceId?: string): Promise<ServiceGlobalSettings> {
        return this.request<ServiceGlobalSettings>('GET', withWorkspaceQuery('/api/settings/global', workspaceId));
    }

    saveGlobalSettings(input: ServiceGlobalSettingsInput): Promise<ServiceGlobalSettings> {
        return this.request<ServiceGlobalSettings>('PUT', '/api/settings/global', input);
    }

    saveSystemPrompt(append: string): Promise<void> {
        return this.request<void>('PUT', '/api/settings/system-prompt', { append });
    }

    saveFilePreferences(files: GlobalSettings['files']): Promise<void> {
        return this.request<void>('PUT', '/api/settings/preferences', { files });
    }

    async getModels(providerId: string): Promise<ModelOption[]> {
        const response = await this.request<ServiceModelListResponse>('GET', `/api/settings/models?provider=${encodeURIComponent(providerId)}`);
        return Array.isArray(response.models) ? response.models : [];
    }

    /** Model presets live in their own settings file; the route answers with the stored or the inherited list. */
    async getModelPresets(workspaceId?: string): Promise<ModelPresetsResponse> {
        const response = await this.request<Partial<ModelPresetsResponse>>('GET', withWorkspaceQuery('/api/settings/model-presets', workspaceId));
        const source = response?.source === 'workspace' ? 'workspace' : 'global';
        if (!response || !Array.isArray(response.presets)) {
            return { ...emptyModelPresets(), source };
        }
        return { defaultPresetId: response.defaultPresetId ?? 'inherit', presets: response.presets, source };
    }

    async saveModelPresets(settings: ModelPresetSettings, workspaceId?: string): Promise<ModelPresetsResponse> {
        const response = await this.request<Partial<ModelPresetsResponse>>('PUT', '/api/settings/model-presets', {
            ...(workspaceId ? { workspaceId } : {}),
            ...settings
        });
        const source = response?.source ?? (workspaceId ? 'workspace' : 'global');
        if (!response || !Array.isArray(response.presets)) {
            return { ...settings, source };
        }
        return { defaultPresetId: response.defaultPresetId ?? settings.defaultPresetId, presets: response.presets, source };
    }

    async getProjectInstructions(): Promise<ProjectInstructionsResponse> {
        return this.request<ProjectInstructionsResponse>('GET', '/api/settings/project-instructions');
    }

    saveProjectInstructions(input: ProjectInstructionsSettings): Promise<ProjectInstructionsResponse> {
        return this.request<ProjectInstructionsResponse>('PUT', '/api/settings/project-instructions', input);
    }

    getSessionAutomation(): Promise<SessionAutomationResponse> {
        return this.request<SessionAutomationResponse>('GET', '/api/settings/session-automation');
    }

    saveSessionAutomation(settings: SessionAutomationSettings): Promise<SessionAutomationResponse> {
        return this.request<SessionAutomationResponse>('PUT', '/api/settings/session-automation', settings);
    }

    /** Approval settings have no read route of their own; the preferences carry the global values. */
    async getApprovalSettings(): Promise<DeleteCommandApprovalSettings> {
        const preferences = await this.getPreferences();
        return preferences.approvals ?? emptyApprovalSettings();
    }

    saveApprovalSettings(input: ApprovalSettingsInput): Promise<DeleteCommandApprovalSettings> {
        return this.request<DeleteCommandApprovalSettings>('PUT', '/api/settings/approvals', input);
    }

    getWorkspaceApprovalSettings(workspaceId: string): Promise<ApprovalSettingsView> {
        return this.request<ApprovalSettingsView>('GET', this.workspacePath(workspaceId, '/approvals'));
    }

    saveWorkspaceApprovalSettings(workspaceId: string, input: WorkspaceApprovalSettingsInput): Promise<ApprovalSettingsView> {
        return this.request<ApprovalSettingsView>('PUT', this.workspacePath(workspaceId, '/approvals'), input);
    }

    getSystemPrompt(): Promise<SystemPromptPreview> {
        return this.request<SystemPromptPreview>('GET', '/api/settings/system-prompt', undefined, { timeoutMs: 60_000 });
    }

    saveCacheRetentionDefault(value: CacheRetentionValue): Promise<{ cacheRetention: CacheRetentionValue }> {
        return this.request<{ cacheRetention: CacheRetentionValue }>('PUT', '/api/settings/cache-retention', { value });
    }

    async getPreferences(workspaceId?: string): Promise<ServicePreferencesResponse> {
        return this.request<ServicePreferencesResponse>('GET', withWorkspaceQuery('/api/settings/preferences', workspaceId));
    }

    async getSessionModels(workspaceId?: string): Promise<SessionModelOption[]> {
        const response = await this.request<ServiceSessionModelListResponse>('GET', withWorkspaceQuery('/api/settings/session-models', workspaceId));
        return Array.isArray(response.models) ? response.models : [];
    }

    refreshModels(workspaceId?: string): Promise<ServiceModelRefreshResponse> {
        return this.request<ServiceModelRefreshResponse>('POST', withWorkspaceQuery('/api/settings/models/refresh', workspaceId));
    }

    getModelPreferences(workspaceId?: string): Promise<ModelPreferences> {
        return this.request<ModelPreferences>('GET', withWorkspaceQuery('/api/settings/model-preferences', workspaceId));
    }

    saveModelPreferences(input: ModelPreferencesInput): Promise<ModelPreferences> {
        return this.request<ModelPreferences>('PUT', '/api/settings/model-preferences', input);
    }

    loginApiKey(providerId: string, apiKey: string): Promise<ServiceGlobalSettings> {
        return this.request<ServiceGlobalSettings>('POST', `/api/settings/providers/${encodeURIComponent(providerId)}/api-key`, { apiKey });
    }

    logoutProvider(providerId: string): Promise<ServiceGlobalSettings> {
        return this.request<ServiceGlobalSettings>('DELETE', `/api/settings/providers/${encodeURIComponent(providerId)}/credential`);
    }

    startSubscriptionLogin(providerId: string): Promise<SubscriptionAuthFlow> {
        return this.request<SubscriptionAuthFlow>('POST', '/api/settings/subscription-logins', { providerId });
    }

    getSubscriptionLogin(flowId: string): Promise<SubscriptionAuthFlow> {
        return this.request<SubscriptionAuthFlow>('GET', `/api/settings/subscription-logins/${encodeURIComponent(flowId)}`);
    }

    answerSubscriptionLogin(flowId: string, promptId: string, value: string): Promise<SubscriptionAuthFlow> {
        return this.request<SubscriptionAuthFlow>('POST', `/api/settings/subscription-logins/${encodeURIComponent(flowId)}/answer`, { promptId, value });
    }

    cancelSubscriptionLogin(flowId: string): Promise<void> {
        return this.request<void>('DELETE', `/api/settings/subscription-logins/${encodeURIComponent(flowId)}`);
    }

    async listSkills(workspaceId: string): Promise<SkillsResponse> {
        const [response, preferences] = await Promise.all([
            this.request<ServiceSkillsResponse>('GET', `/api/skills?workspaceId=${encodeURIComponent(workspaceId)}`),
            this.request<ServicePreferencesResponse>('GET', '/api/settings/preferences')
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
        return this.request<ServiceSkillsSaveResponse>('PUT', '/api/skills/selection', selection);
    }

    reloadSkills(): Promise<{ reloaded: number }> {
        return this.request<{ reloaded: number }>('POST', '/api/skills/reload');
    }

    listMcpServers(workspaceId: string): Promise<McpServersResponse> {
        return this.request<McpServersResponse>('GET', `/api/mcp?workspaceId=${encodeURIComponent(workspaceId)}`);
    }

    setMcpEnabled(name: string, enabled: boolean, workspaceId: string): Promise<{ ok: true }> {
        return this.request<{ ok: true }>('PUT', `/api/mcp/servers/${encodeURIComponent(name)}/state`, { enabled, workspaceId });
    }

    listExtensions(workspaceId: string): Promise<ExtensionsResponse> {
        return this.request<ExtensionsResponse>('GET', `/api/extensions?workspaceId=${encodeURIComponent(workspaceId)}`);
    }

    reloadExtensions(): Promise<{ reloaded: number }> {
        return this.request<{ reloaded: number }>('POST', '/api/extensions/reload');
    }

    async resolveFileLinks(workspaceId: string, paths: string[], basePath?: string): Promise<ServiceFileLinksResponse> {
        return this.request<ServiceFileLinksResponse>('POST', this.workspacePath(workspaceId, '/file-links/resolve'), {
            paths,
            ...(basePath !== undefined ? { basePath } : {})
        });
    }

    async searchWorkspaceFiles(workspaceId: string, query: string): Promise<FileSearchEntry[]> {
        const response = await this.request<ServiceFileSearchResponse>('GET', this.workspacePath(workspaceId, `/file-search?q=${encodeURIComponent(query)}`), undefined, { timeoutMs: FILE_SEARCH_TIMEOUT_MS });
        return Array.isArray(response.entries) ? response.entries : [];
    }

    searchSessions(workspaceId: string, query: string, filters: SessionSearchFilters): Promise<SessionSearchResponse> {
        const params = new URLSearchParams();
        params.set('q', query);
        params.set('ai', filters.includeAssistant ? '1' : '0');
        params.set('user', filters.includeUser ? '1' : '0');
        params.set('subagent', filters.includeSubagent ? '1' : '0');
        params.set('tool', filters.includeToolCalls ? '1' : '0');
        return this.request<SessionSearchResponse>('GET', this.workspacePath(workspaceId, `/session-search?${params.toString()}`), undefined, { timeoutMs: FILE_SEARCH_TIMEOUT_MS });
    }

    async listTerminals(workspaceId: string): Promise<TerminalInfo[]> {
        const response = await this.request<ServiceTerminalsResponse>('GET', this.workspacePath(workspaceId, '/terminals'));
        return Array.isArray(response.terminals) ? response.terminals : [];
    }

    createTerminal(workspaceId: string, dimensions?: TerminalDimensions): Promise<TerminalInfo> {
        return this.request<TerminalInfo>('POST', this.workspacePath(workspaceId, '/terminals'), dimensions ?? {});
    }

    deleteTerminal(workspaceId: string, terminalId: string): Promise<void> {
        return this.request<void>('DELETE', this.workspacePath(workspaceId, `/terminals/${encodeURIComponent(terminalId)}`));
    }

    getTerminalSettings(): Promise<TerminalSettingsResponse> {
        return this.request<TerminalSettingsResponse>('GET', '/api/settings/terminal');
    }

    saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettingsResponse> {
        return this.request<TerminalSettingsResponse>('PUT', '/api/settings/terminal', settings);
    }

    // ----- MCP advanced capabilities -------------------------------------

    async setMcpAdvanced(name: string, enabled: boolean): Promise<void> {
        await this.request<{ ok: true }>('PUT', `/api/mcp/servers/${encodeURIComponent(name)}/advanced`, { enabled });
    }

    getMcpBrowserStatus(): Promise<McpBrowserStatus> {
        return this.request<McpBrowserStatus>('GET', '/api/mcp/browser');
    }

    installMcpBrowser(): Promise<McpBrowserStatus> {
        return this.request<McpBrowserStatus>('POST', '/api/mcp/install-browser');
    }

    // ----- Provider plugins and instances -------------------------------

    getProviderPlugins(): Promise<ProviderPluginsResponse> {
        return this.request<ProviderPluginsResponse>('GET', '/api/settings/provider-plugins');
    }

    reloadProviderPlugins(): Promise<ProviderPluginsReloadResult> {
        return this.request<ProviderPluginsReloadResult>('POST', '/api/settings/provider-plugins/reload', undefined, { timeoutMs: 60_000 });
    }

    createProviderInstance(input: ProviderInstanceInput): Promise<ProviderInstanceCreateResult> {
        return this.request<ProviderInstanceCreateResult>('POST', '/api/settings/provider-instances', input, { timeoutMs: 60_000 });
    }

    deleteProviderInstance(providerId: string): Promise<ProviderInstanceResult> {
        return this.request<ProviderInstanceResult>('DELETE', `/api/settings/provider-instances/${encodeURIComponent(providerId)}`, undefined, { timeoutMs: 60_000 });
    }

    // ----- Components ----------------------------------------------------

    getComponents(): Promise<ComponentsResponse> {
        return this.request<ComponentsResponse>('GET', '/api/components', undefined, { timeoutMs: 30_000 });
    }

    getComponentJob(jobId: string): Promise<ComponentJob> {
        return this.request<ComponentJob>('GET', `/api/components/jobs/${encodeURIComponent(jobId)}`);
    }

    /** The release feed candidate; `refresh` bypasses the cache of the service. */
    getComponentCandidate(refresh = false, allowPrerelease?: boolean): Promise<ComponentCandidateResponse> {
        const params = new URLSearchParams();
        if (refresh) params.set('refresh', 'true');
        if (allowPrerelease !== undefined) params.set('allowPrerelease', allowPrerelease ? 'true' : 'false');
        const query = params.toString();
        return this.request<ComponentCandidateResponse>('GET', `/api/components/agent-service/candidate${query ? `?${query}` : ''}`, undefined, { timeoutMs: 30_000 });
    }

    /** Starts an install job. Only the agent service has an install route; its Web bundle ships with the release. */
    updateComponent(component: ComponentName, action: ComponentAction, version?: string, allowPrerelease?: boolean): Promise<ComponentJobStart> {
        if (component !== 'agent-service') {
            return Promise.reject(new Error(`The component ${component} has no install route; it ships with the agent service release.`));
        }
        const body: { version?: string; allowPrerelease?: boolean } = {};
        if (version) body.version = version;
        if (allowPrerelease !== undefined) body.allowPrerelease = allowPrerelease;
        return this.request<ComponentJobStart>('POST', `/api/components/${component}/${action}`, body, { timeoutMs: 30_000 });
    }

    /**
     * Starts the confirmed restart of a `ready` job. The service answers once the restart helper owns
     * the takeover and ends afterwards, so the answer can arrive just before the connection drops.
     */
    restartComponent(jobId: string): Promise<ComponentRestartResult> {
        return this.request<ComponentRestartResult>('POST', '/api/components/agent-service/restart', { jobId }, { timeoutMs: 30_000 });
    }

    /** Cancels a job through the service; the installed version stays in service. */
    cancelComponent(jobId: string): Promise<ComponentCancelResult> {
        return this.request<ComponentCancelResult>('POST', '/api/components/agent-service/cancel', { jobId }, { timeoutMs: 30_000 });
    }

    /**
     * Component changes of the machine.
     *
     * The service pushes them over SSE (`GET /api/components/events`), which the request helper cannot
     * read incrementally, so the caller polls this client instead. The callback receives the new view
     * and every job whose status or phase changed since the previous poll.
     */
    subscribeComponents(listener: (change: ServiceComponentsChange) => void, intervalMs = 2000): () => void {
        let stopped = false;
        let polling = false;
        let viewSignature = '';
        const jobSignatures = new Map<string, string>();
        const poll = async (): Promise<void> => {
            if (polling || stopped) {
                return;
            }
            polling = true;
            try {
                const components = await this.getComponents();
                if (stopped) {
                    return;
                }
                const nextSignature = JSON.stringify(components);
                const viewChanged = nextSignature !== viewSignature;
                viewSignature = nextSignature;
                const changedJobs: ComponentJob[] = [];
                for (const job of components.jobs ?? []) {
                    const signature = `${job.status}/${job.phase}/${job.message ?? ''}/${job.error ?? ''}/${job.finishedAt ?? ''}`;
                    if (jobSignatures.get(job.jobId) !== signature) {
                        jobSignatures.set(job.jobId, signature);
                        changedJobs.push(job);
                    }
                }
                if (viewChanged) {
                    listener({ components });
                }
                for (const job of changedJobs) {
                    listener({ components, job });
                }
            } catch {
                // A stopped or restarting service is polled again on the next tick.
            } finally {
                polling = false;
            }
        };
        const timer = setInterval(() => void poll(), Math.max(500, intervalMs));
        timer.unref?.();
        void poll();
        return () => {
            stopped = true;
            clearInterval(timer);
        };
    }

    // ----- Memory --------------------------------------------------------

    loadMemory(workspaceId: string): Promise<MemorySnapshot> {
        return this.request<MemorySnapshot>('GET', this.memoryPath(workspaceId));
    }

    createMemoryEntry(workspaceId: string, draft: MemoryDraft): Promise<MemoryEntry> {
        return this.request<MemoryEntry>('POST', `${this.memoryPath(workspaceId)}/entries`, draft);
    }

    updateMemoryEntry(workspaceId: string, entryId: string, patch: MemoryEntryPatch): Promise<MemoryEntry> {
        return this.request<MemoryEntry>('PATCH', `${this.memoryPath(workspaceId)}/entries/${encodeURIComponent(entryId)}`, patch);
    }

    async deleteMemoryEntry(workspaceId: string, entryId: string, revision: number): Promise<void> {
        await this.request<void>('DELETE', `${this.memoryPath(workspaceId)}/entries/${encodeURIComponent(entryId)}?revision=${encodeURIComponent(String(revision))}`);
    }

    getMemoryProposal(workspaceId: string, proposalId: string): Promise<MemoryProposalReview> {
        return this.request<MemoryProposalReview>('GET', `${this.memoryPath(workspaceId)}/proposals/${encodeURIComponent(proposalId)}`);
    }

    confirmMemoryProposal(workspaceId: string, proposalId: string, input: MemoryConfirmation): Promise<MemoryProposal> {
        return this.request<MemoryProposal>('POST', `${this.memoryPath(workspaceId)}/proposals/${encodeURIComponent(proposalId)}/confirm`, input);
    }

    dismissMemoryProposal(workspaceId: string, proposalId: string): Promise<MemoryProposal> {
        return this.request<MemoryProposal>('POST', `${this.memoryPath(workspaceId)}/proposals/${encodeURIComponent(proposalId)}/dismiss`);
    }

    /** The export route answers Markdown instead of JSON, so it cannot use the JSON request helper. */
    async exportMemory(workspaceId: string): Promise<string> {
        const response = await this.http.requestRaw('GET', `${this.memoryPath(workspaceId)}/export`);
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new Error(`The Ark Code agent service returned status ${response.statusCode} for the Memory export.`);
        }
        return response.text;
    }

    getMemorySettings(): Promise<GlobalMemorySettingsResponse> {
        return this.request<GlobalMemorySettingsResponse>('GET', '/api/settings/memory');
    }

    saveMemorySettings(patch: Partial<MemorySettings>): Promise<GlobalMemorySettingsResponse> {
        return this.request<GlobalMemorySettingsResponse>('PATCH', '/api/settings/memory', patch);
    }

    getWorkspaceMemorySettings(workspaceId: string): Promise<WorkspaceMemorySettingsResponse> {
        return this.request<WorkspaceMemorySettingsResponse>('GET', `${this.memoryPath(workspaceId)}/settings`);
    }

    saveWorkspaceMemorySettings(workspaceId: string, patch: MemoryOverridesPatch): Promise<WorkspaceMemorySettingsResponse> {
        return this.request<WorkspaceMemorySettingsResponse>('PATCH', `${this.memoryPath(workspaceId)}/settings`, patch);
    }

    // ----- Workspace files -----------------------------------------------

    async listWorkspaceFiles(workspaceId: string, path: string): Promise<FileEntry[]> {
        const response = await this.request<{ entries: FileEntry[] }>('GET', this.workspacePath(workspaceId, `/files?path=${encodeURIComponent(path)}`));
        return Array.isArray(response.entries) ? response.entries : [];
    }

    readWorkspaceFile(workspaceId: string, path: string): Promise<FileContent> {
        return this.request<FileContent>('GET', this.workspacePath(workspaceId, `/file?path=${encodeURIComponent(path)}`));
    }

    async readWorkspaceImage(workspaceId: string, path: string): Promise<WorkspaceBinaryFile> {
        const response = await this.requestBinary(this.workspacePath(workspaceId, `/image?path=${encodeURIComponent(path)}`));
        return binaryFile(path, response.headers, response.data);
    }

    async downloadWorkspaceFile(workspaceId: string, path: string): Promise<WorkspaceBinaryFile> {
        const response = await this.requestBinary(this.workspacePath(workspaceId, `/download?path=${encodeURIComponent(path)}`));
        const header = response.headers['content-disposition'];
        const name = downloadFilename(typeof header === 'string' ? header : undefined) ?? basename(path);
        return { ...binaryFile(path, response.headers, response.data), name };
    }

    protected memoryPath(workspaceId: string): string {
        return this.workspacePath(workspaceId, '/memory');
    }

    /**
     * Image and download routes answer bytes, which the JSON request helper decodes as UTF-8 text.
     * This request repeats the transport settings of `AgentServiceHttp` for that one case.
     */
    protected requestBinary(path: string): Promise<{ headers: IncomingHttpHeaders; data: Buffer }> {
        const target = new URL(`${this.http.baseUrl}${path}`);
        const options: RequestOptions = {
            method: 'GET',
            headers: {
                Accept: '*/*',
                ...(this.http.cookie ? { Cookie: this.http.cookie } : {})
            },
            timeout: 30_000
        };
        if (target.protocol === 'https:') {
            options.rejectUnauthorized = !this.http.trustSelfSigned;
        }
        return new Promise((resolve, reject) => {
            const request = target.protocol === 'http:'
                ? httpRequest(target, options, response => collectBinary(response, resolve, reject))
                : httpsRequest(target, options, response => collectBinary(response, resolve, reject));
            request.on('timeout', () => request.destroy(new Error(`The Ark Code agent service did not answer ${path} within the request timeout.`)));
            request.on('error', reject);
            request.end();
        });
    }

    protected workspacePath(workspaceId: string, suffix: string): string {
        return `/api/workspaces/${encodeURIComponent(workspaceId)}${suffix}`;
    }
}

export function emptySkillSelection(): SkillSelection {
    return { disabledBuiltin: [], disabledGlobal: [], disabledWorkspace: {} };
}

/** Appends the optional workspace selector to a settings route. */
function withWorkspaceQuery(path: string, workspaceId?: string): string {
    return workspaceId ? `${path}?workspaceId=${encodeURIComponent(workspaceId)}` : path;
}

/** Preset list used when the service did not store one yet. */
export function emptyModelPresets(): ModelPresetSettings {
    return { defaultPresetId: 'inherit', presets: [] };
}

/** Delete command approval defaults of a fresh installation. */
export function emptyApprovalSettings(): DeleteCommandApprovalSettings {
    return { deleteCommands: 'on', deleteCommandsDenyMessage: '' };
}

/** A poll result of `subscribeComponents`. */
export interface ServiceComponentsChange {
    components: ComponentsResponse;
    /** Set when one job changed without changing the rest of the view. */
    job?: ComponentJob;
}

function collectBinary(
    response: import('node:http').IncomingMessage,
    resolve: (value: { headers: IncomingHttpHeaders; data: Buffer }) => void,
    reject: (error: Error) => void
): void {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
            reject(new Error(`The Ark Code agent service returned status ${status} for the file request.`));
            return;
        }
        resolve({ headers: response.headers, data: Buffer.concat(chunks) });
    });
}

function binaryFile(path: string, headers: IncomingHttpHeaders, data: Buffer): WorkspaceBinaryFile {
    const header = headers['content-type'];
    const mimeType = typeof header === 'string' && header ? header.split(';')[0].trim() : 'application/octet-stream';
    return { name: basename(path), size: data.byteLength, mimeType, data: data.toString('base64') };
}

/** Reads the UTF-8 name of a `filename*=UTF-8''...` content disposition. */
function downloadFilename(header: string | undefined): string | undefined {
    if (!header) {
        return undefined;
    }
    const extended = /filename\*=UTF-8''([^;]+)/i.exec(header);
    if (extended) {
        try {
            return decodeURIComponent(extended[1]);
        } catch {
            return undefined;
        }
    }
    const plain = /filename="([^"]+)"/i.exec(header);
    return plain ? plain[1] : undefined;
}
