import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Disposable } from '@theia/core/lib/common/disposable';
import type {
    AgentsClient,
    AgentsFrame,
    AgentsService,
    AgentsState,
    FileLink,
    GlobalSettingsInput,
    ModelRefreshInput,
    ModelRefreshResult,
    ModelPreferencesInput,
    OpenSessionOptions,
    PromptAcceptance,
    PromptAttachment,
    PromptInput,
    QueueUpdate,
    RollbackView,
    SessionMetadataView,
    TakenQueuedMessage,
    WorkspaceCandidate
} from '../common/agents-api';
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
    TerminalSettings,
    TerminalSettingsResponse,
    Workspace,
    WorkspaceApprovalSettingsInput,
    WorkspaceBinaryFile,
    WorkspaceMemorySettingsResponse
} from '../common/agents-types';
import type { QuestionAnswer } from '../common/questions';
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../common/agent-terminals';
import type { AgentServiceConnection, AgentServiceConnectionChange } from './agent-service/connection';
import type { AgentServiceEventsState } from './agent-service/events';
import { subscribeStatusEvents } from './agent-service/shared-status-events';
import { AgentServiceHttpError, type AgentServiceHttp } from './agent-service/http';
import { withConversation } from './agent-service/preferences';
import { AgentServiceClient } from './agent-service/service-client';
import { readSessionSnapshot, SessionStream } from './agent-service/session-stream';
import { openExternalUrl } from './agent-service/external-links';
import type { ServiceSessionMetadata } from './agent-service/types';
import type { LocalTerminalHost, LocalTerminalEvent } from './terminal/terminal-service';
import { IdeTerminalSettings } from './terminal/terminal-settings';

/**
 * Fallback interval of the session status refresh.
 *
 * The service reports a status change over `GET /api/events`, so the status is read when it
 * changed instead of once per second. This interval covers the states the stream cannot report: a
 * stream that cannot be opened, a service that predates the route, and a change the service could
 * not publish while its stream was down.
 */
const STATUS_FALLBACK_INTERVAL_MS = 30_000;

/** Delay that folds a burst of status events into one read of the statuses route. */
const STATUS_EVENT_DEBOUNCE_MS = 250;

const INSTALLED_CLI_TIMEOUT_MS = 30_000;
const INSTALLED_CLI_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

interface InstalledCliResult {
    exitCode: number;
    stdout: string;
    stderr: string;
    spawnFailed?: boolean;
    errorMessage?: string;
}

interface StatusBinding {
    http: AgentServiceHttp;
    baseUrl: string;
    cookie?: string;
    workspaceId: string;
    pending?: symbol;
    headers?: Record<string, string>;
    unsubscribe?: () => void;
    polling?: boolean;
}

const AUTH_POLL_INTERVAL_MS = 1_000;
/** At most one `warning` frame for a failing statuses poll within this interval. */
const STATUS_POLL_WARNING_INTERVAL_MS = 30_000;

/**
 * RPC facade of one Theia frontend connection.
 *
 * Every instance owns the workspace binding of that window together with its agent streams
 * and terminal attachments. Frames are pushed to that RPC client only, so two windows bound
 * to different workspaces cannot see each other's output.
 */
export class AgentsBackendService implements AgentsService {

    protected workspaceValue: Workspace | undefined;
    protected readonly sessions = new Map<string, SessionStream>();
    /** Keep only the host disposer. The replay snapshot belongs to the attach RPC response. */
    protected readonly terminalSessions = new Map<string, () => void>();
    protected terminalWorkspacePath: string | undefined;
    protected readonly authFlows = new Map<string, SubscriptionAuthFlow>();
    protected readonly authPollers = new Map<string, NodeJS.Timeout>();
    protected readonly authPolling = new Set<string>();
    /** This window owns its listener and polling lifetime, while the service stream is shared. */
    protected statusBinding: StatusBinding | undefined;
    /** True between `closed` and the next `open`, so the next open resynchronises the statuses. */
    protected statusEventsReconnecting = false;
    protected statusFallbackTimer: NodeJS.Timeout | undefined;
    protected statusDebounceTimer: NodeJS.Timeout | undefined;
    /** Time of the last `warning` frame of a failing statuses poll, so the shell is not flooded. */
    protected statusWarningAt = 0;
    /** Component change pump of this window; it polls while the maintenance view is open. */
    protected componentsWatching = false;
    protected componentsUnsubscribe: (() => void) | undefined;
    protected reopenGeneration = 0;
    protected wasConnected: boolean;
    protected attachedUrl: string;
    protected disposed = false;
    protected readonly connectionListener: Disposable;

    constructor(
        protected readonly connection: AgentServiceConnection,
        protected readonly client: AgentsClient,
        protected readonly terminalHost: LocalTerminalHost,
        protected readonly terminalSettings: IdeTerminalSettings
    ) {
        const status = connection.currentStatus;
        this.wasConnected = status.phase === 'connected';
        this.attachedUrl = status.url;
        this.connectionListener = connection.onDidChange(change => this.onConnectionChange(change));
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.reopenGeneration += 1;
        this.connectionListener.dispose();
        this.stopStatusRefresh();
        this.stopComponentsWatch();
        for (const flowId of [...this.authPollers.keys()]) {
            this.stopAuthPolling(flowId);
        }
        for (const stream of this.sessions.values()) {
            stream.close();
        }
        this.sessions.clear();
        this.detachAllTerminals();
    }

    // ----- State and workspace selection -------------------------------------------------

    async getState(): Promise<AgentsState> {
        const conversation = await this.connection.preferences.get();
        const workspace = this.workspaceValue;
        const http = this.connection.http;
        if (!http) {
            const status = this.connection.currentStatus;
            return {
                runtime: { version: status.version ?? '', home: status.home ?? '', workspace: workspace ?? null },
                workspaces: [],
                settings: fallbackSettings(conversation),
                sessions: [],
                groups: []
            };
        }
        const api = this.clientFor(http);
        const [workspaces, settings] = await Promise.all([
            api.listWorkspaces(),
            api.getGlobalSettings()
        ]);
        const bound = workspace ? workspaces.find(candidate => candidate.id === workspace.id) : undefined;
        if (bound) {
            this.workspaceValue = bound;
        }
        let sessions: SessionInfo[] = [];
        let groups: SessionGroup[] = [];
        if (this.workspaceValue) {
            [sessions, groups] = await Promise.all([
                api.listSessions(this.workspaceValue.id),
                api.listSessionGroups(this.workspaceValue.id)
            ]);
        }
        const status = this.connection.currentStatus;
        return {
            runtime: { version: status.version ?? '', home: status.home ?? '', workspace: this.workspaceValue ?? null },
            workspaces,
            settings: withConversation(settings, conversation),
            sessions,
            groups
        };
    }

    async selectWorkspace(path: string): Promise<AgentsState> {
        const wanted = resolve(path);
        const api = this.api();
        const workspaces = await api.listWorkspaces();
        let workspace = workspaces.find(candidate => samePath(candidate.path, wanted));
        if (!workspace) {
            try {
                workspace = await api.addWorkspace(wanted, basename(wanted));
            } catch (error) {
                if (error instanceof AgentServiceHttpError && error.statusCode === 409) {
                    const refreshed = await api.listWorkspaces();
                    workspace = refreshed.find(candidate => samePath(candidate.path, wanted));
                }
                if (!workspace) {
                    throw error;
                }
            }
        }
        this.bindWorkspace(workspace);
        return this.getState();
    }

    async listWorkspaceCandidates(): Promise<WorkspaceCandidate[]> {
        const workspaces = await this.api().listWorkspaces();
        return workspaces.map(workspace => ({ name: workspace.name, path: workspace.path }));
    }

    async createWorkspace(path: string): Promise<AgentsState> {
        const wanted = resolve(path);
        const workspace = await this.api().addWorkspace(wanted, basename(wanted));
        this.bindWorkspace(workspace);
        return this.getState();
    }

    // ----- Sessions ----------------------------------------------------------------------

    listSessions(): Promise<SessionInfo[]> {
        return this.api().listSessions(this.boundWorkspaceId());
    }

    listSessionGroups(): Promise<SessionGroup[]> {
        return this.api().listSessionGroups(this.boundWorkspaceId());
    }

    createSessionGroup(name: string): Promise<SessionGroup> {
        return this.api().createSessionGroup(this.boundWorkspaceId(), name);
    }

    renameSessionGroup(id: string, name: string): Promise<SessionGroup> {
        return this.api().renameSessionGroup(this.boundWorkspaceId(), id, name);
    }

    async deleteSessionGroup(id: string): Promise<void> {
        await this.api().deleteSessionGroup(this.boundWorkspaceId(), id);
    }

    async setSessionPinned(id: string, pinned: boolean): Promise<SessionMetadataView> {
        return toMetadata(await this.api().updateSession(this.boundWorkspaceId(), id, { pinned }));
    }

    async setSessionArchived(id: string, archived: boolean): Promise<SessionMetadataView> {
        return toMetadata(await this.api().updateSession(this.boundWorkspaceId(), id, { archived }));
    }

    async setSessionGroups(id: string, groups: string[]): Promise<SessionMetadataView> {
        return toMetadata(await this.api().updateSession(this.boundWorkspaceId(), id, { groups }));
    }

    createSession(): Promise<{ id: string }> {
        return this.api().createSession(this.boundWorkspaceId());
    }

    async openSession(id: string, options?: OpenSessionOptions): Promise<AgentSnapshot> {
        const workspaceId = this.boundWorkspaceId();
        return this.sessionStream(id).open(workspaceId, options ?? {}, 'rpc');
    }

    /**
     * Reads the latest snapshot of one Session over a snapshot-only connection.
     *
     * The Session list prefetch calls this command for Sessions the store has not opened. The
     * connection asks for `snapshotsOnly=1`, takes the first complete snapshot and closes, so the
     * facade adds no stream to `sessions` and the client receives no frame for that Session.
     */
    fetchSessionSnapshot(id: string): Promise<AgentSnapshot> {
        const workspaceId = this.boundWorkspaceId();
        return readSessionSnapshot(
            () => this.connection.requireHttp(),
            workspaceId,
            id,
            error => this.connection.reportRequestFailure(error)
        );
    }

    async closeSession(id: string): Promise<void> {
        const stream = this.sessions.get(id);
        if (!stream) {
            return;
        }
        this.sessions.delete(id);
        stream.close();
    }

    async renameSession(id: string, name: string): Promise<SessionMetadataView> {
        return toMetadata(await this.api().updateSession(this.boundWorkspaceId(), id, { name }));
    }

    async deleteSession(id: string): Promise<void> {
        const workspaceId = this.boundWorkspaceId();
        await this.api().deleteSession(workspaceId, id);
        const stream = this.sessions.get(id);
        this.sessions.delete(id);
        stream?.close();
    }

    clearSession(_id: string): Promise<void> {
        return Promise.reject(new Error('Clearing a session is not available: the Ark Code agent service has no POST /api/workspaces/:workspaceId/sessions/:sessionId/clear route.'));
    }

    exportSession(_id: string): Promise<{ filename: string; content: string }> {
        return Promise.reject(new Error('Exporting a session is not available: the Ark Code agent service has no GET /api/workspaces/:workspaceId/sessions/:sessionId/export route.'));
    }

    async prompt(id: string, input: PromptInput, clientId?: string): Promise<PromptAcceptance> {
        const stream = await this.ensureOpenSession(id);
        const text = input.text ?? '';
        const attachments = (input.attachments ?? []).map(toServiceAttachment);
        const promptClientId = clientId ?? input.clientId;
        if (!stream.send({ type: 'prompt', text, attachments, ...(promptClientId ? { clientId: promptClientId } : {}) })) {
            throw new Error(`The session ${id} connection is closed.`);
        }
        return { accepted: true, text, attachments: attachments.length };
    }

    async abort(id: string): Promise<void> {
        const stream = this.sessions.get(id);
        if (stream?.isOpen) {
            stream.send({ type: 'abort' });
            return;
        }
        await this.api().abortSession(this.boundWorkspaceId(), id);
    }

    async compact(id: string, instructions?: string): Promise<void> {
        const stream = await this.ensureOpenSession(id);
        const text = instructions?.trim();
        stream.send(text ? { type: 'compact', instructions: text } : { type: 'compact' });
    }

    loadEarlier(id: string, _start?: number): Promise<AgentSnapshot> {
        return this.ensureOpenSession(id).then(stream => stream.requestSnapshot({ type: 'load-earlier' }));
    }

    async updateQueue(id: string, itemId: string, change: QueueUpdate, operationId: string): Promise<QueueState> {
        const response = await this.api().updateQueue(this.boundWorkspaceId(), id, itemId, change, operationId);
        return toQueueState(response);
    }

    async takeQueuedMessage(id: string, itemId: string, operationId: string): Promise<TakenQueuedMessage> {
        const response = await this.api().takeQueuedMessage(this.boundWorkspaceId(), id, itemId, operationId);
        return { ...toQueueState(response), text: response.text ?? '' };
    }

    async mergeFollowUps(id: string, operationId: string): Promise<QueueState> {
        return toQueueState(await this.api().mergeFollowUps(this.boundWorkspaceId(), id, operationId));
    }

    forkSession(id: string, entryId: string): Promise<{ id: string }> {
        return this.api().forkSession(this.boundWorkspaceId(), id, entryId);
    }

    rollbackSession(id: string, entryId: string): Promise<RollbackView> {
        return this.api().rollbackSession(this.boundWorkspaceId(), id, entryId);
    }

    async restoreRollback(id: string): Promise<void> {
        await this.api().restoreRollback(this.boundWorkspaceId(), id);
    }

    async answerQuestion(id: string, toolCallId: string, answers: QuestionAnswer[]): Promise<void> {
        await this.api().answerQuestion(this.boundWorkspaceId(), id, toolCallId, answers);
    }

    async dismissQuestion(id: string, toolCallId: string): Promise<void> {
        await this.api().dismissQuestion(this.boundWorkspaceId(), id, toolCallId);
    }

    setModel(id: string, provider: string, model: string): Promise<AgentSnapshot> {
        return this.ensureOpenSession(id).then(stream => stream.requestSnapshot({ type: 'set-model', provider, model }));
    }

    setThinkingLevel(id: string, level: string): Promise<AgentSnapshot> {
        return this.ensureOpenSession(id).then(stream => stream.requestSnapshot({ type: 'set-thinking-level', level }));
    }

    async listModels(providerId?: string): Promise<{ models: ModelOption[]; sessionModels: SessionModelOption[] }> {
        const api = this.api();
        const workspaceId = this.workspaceValue?.id;
        // The default Provider comes from the bound workspace, so its model scope answers this call.
        const provider = providerId || (await api.getGlobalSettings(workspaceId)).provider;
        const [models, sessionModels] = await Promise.all([
            provider ? api.getModels(provider) : Promise.resolve([] as ModelOption[]),
            api.getSessionModels(workspaceId)
        ]);
        return { models, sessionModels };
    }

    async refreshModels(input?: ModelRefreshInput): Promise<ModelRefreshResult> {
        const response = await this.api().refreshModels(input?.workspaceId);
        return {
            errors: (response.errors ?? []).map(error => ({ providerId: error.provider, message: error.message }))
        };
    }

    getModelPreferences(workspaceId?: string): Promise<ModelPreferences> {
        return this.api().getModelPreferences(workspaceId);
    }

    saveModelPreferences(input: ModelPreferencesInput): Promise<ModelPreferences> {
        return this.api().saveModelPreferences(input);
    }

    async saveSettings(input: GlobalSettingsInput): Promise<GlobalSettings> {
        const api = this.api();
        await api.saveGlobalSettings({
            provider: input.provider,
            model: input.model,
            thinkingLevel: input.thinkingLevel,
            steeringMode: input.steeringMode,
            followUpMode: input.followUpMode,
            compactionEnabled: input.compactionEnabled,
            retryEnabled: input.retryEnabled,
            ...(input.apiKey ? { apiKey: input.apiKey } : {})
        });
        await Promise.all([
            api.saveSystemPrompt(input.agent.systemPrompt.append),
            api.saveFilePreferences(input.files)
        ]);
        await this.connection.preferences.save(input.conversation);
        try {
            const state = await this.getState();
            return state.settings;
        } catch {
            return withConversation(await api.getGlobalSettings(), await this.connection.preferences.get());
        }
    }

    async loginProvider(providerId: string, apiKey?: string): Promise<GlobalSettings> {
        const api = this.api();
        const conversation = await this.connection.preferences.get();
        if (apiKey) {
            return withConversation(await api.loginApiKey(providerId, apiKey), conversation);
        }
        const flow = await api.startSubscriptionLogin(providerId);
        this.recordAuthFlow(flow);
        this.startAuthPolling(flow.id);
        return withConversation(await api.getGlobalSettings(), conversation);
    }

    async respondToAuthPrompt(flowId: string, promptId: string, value: string): Promise<SubscriptionAuthFlow> {
        const flow = await this.api().answerSubscriptionLogin(flowId, promptId, value);
        this.recordAuthFlow(flow);
        if (flow.status === 'pending') {
            this.startAuthPolling(flow.id);
        } else {
            this.stopAuthPolling(flow.id);
        }
        return flow;
    }

    async cancelProviderLogin(flowId: string): Promise<void> {
        let failure: unknown;
        try {
            await this.api().cancelSubscriptionLogin(flowId);
        } catch (error) {
            if (!(error instanceof AgentServiceHttpError && error.statusCode === 404)) {
                failure = error;
            }
        }
        const known = this.authFlows.get(flowId);
        if (known) {
            this.recordAuthFlow({ ...known, status: 'cancelled', prompt: undefined });
        }
        this.stopAuthPolling(flowId);
        if (failure) {
            throw failure;
        }
    }

    async logoutProvider(providerId: string): Promise<GlobalSettings> {
        const settings = await this.api().logoutProvider(providerId);
        return withConversation(settings, await this.connection.preferences.get());
    }

    // ----- Skills, MCP and extensions ----------------------------------------------------

    listSkills(): Promise<SkillsResponse> {
        return this.api().listSkills(this.boundWorkspaceId());
    }

    async saveSkillSelection(selection: SkillSelection): Promise<SkillsResponse> {
        const api = this.api();
        const workspaceId = this.boundWorkspaceId();
        const saved = await api.saveSkillSelection(selection);
        // The service answers the PUT with the list of its last scanned workspace, which can
        // belong to another IDE window. List the bound workspace again so the view is correct.
        const listed = await api.listSkills(workspaceId);
        return { ...listed, selection: saved.selection ?? listed.selection };
    }

    reloadSkills(): Promise<{ reloaded: number }> {
        return this.api().reloadSkills();
    }

    listMcpServers(): Promise<McpServersResponse> {
        return this.api().listMcpServers(this.boundWorkspaceId());
    }

    setMcpEnabled(name: string, enabled: boolean): Promise<{ ok: true }> {
        return this.api().setMcpEnabled(name, enabled, this.boundWorkspaceId());
    }

    async setMcpAdvanced(name: string, enabled: boolean): Promise<void> {
        await this.api().setMcpAdvanced(name, enabled);
    }

    getMcpBrowserStatus(): Promise<McpBrowserStatus> {
        return this.api().getMcpBrowserStatus();
    }

    installMcpBrowser(): Promise<McpBrowserStatus> {
        return this.api().installMcpBrowser();
    }

    listExtensions(): Promise<ExtensionsResponse> {
        return this.api().listExtensions(this.boundWorkspaceId());
    }

    reloadExtensions(): Promise<{ reloaded: number }> {
        return this.api().reloadExtensions();
    }

    async resolveFileLinks(paths: string[], basePath?: string): Promise<{ links: FileLink[] }> {
        const response = await this.api().resolveFileLinks(this.boundWorkspaceId(), paths, basePath);
        return { links: response.links };
    }

    searchWorkspaceFiles(query: string): Promise<FileSearchEntry[]> {
        return this.api().searchWorkspaceFiles(this.boundWorkspaceId(), query);
    }

    searchSessions(query: string, filters: SessionSearchFilters): Promise<SessionSearchResponse> {
        return this.api().searchSessions(this.boundWorkspaceId(), query, filters);
    }

    openExternal(url: string): Promise<void> {
        return openExternalUrl(url);
    }

    // ----- Terminals ---------------------------------------------------------------------

    async selectTerminalWorkspace(path: string): Promise<void> {
        const wanted = resolve(path);
        let isDirectory = false;
        try {
            isDirectory = existsSync(wanted) && statSync(wanted).isDirectory();
        } catch {
            isDirectory = false;
        }
        if (!isDirectory) {
            throw new Error('Open a workspace directory to use Terminal.');
        }
        if (this.terminalWorkspacePath !== wanted) {
            this.detachAllTerminals();
            this.terminalWorkspacePath = wanted;
        }
    }

    protected requireTerminalWorkspacePath(): string {
        if (!this.terminalWorkspacePath) {
            throw new Error('Open a workspace directory to use Terminal.');
        }
        return this.terminalWorkspacePath;
    }

    listTerminals(): Promise<TerminalInfo[]> {
        try {
            return Promise.resolve(this.terminalHost.list(this.requireTerminalWorkspacePath()));
        } catch (error) {
            return Promise.reject(error);
        }
    }

    async createTerminal(dimensions?: TerminalDimensions): Promise<TerminalInfo> {
        const workspacePath = this.requireTerminalWorkspacePath();
        const settings = await this.terminalSettings.load();
        return this.terminalHost.create(workspacePath, settings.settings, dimensions);
    }

    private detachTerminal(id: string): void {
        const dispose = this.terminalSessions.get(id);
        this.terminalSessions.delete(id);
        dispose?.();
    }

    private detachAllTerminals(): void {
        for (const id of this.terminalSessions.keys()) {
            this.detachTerminal(id);
        }
    }

    async attachTerminal(id: string, offset?: number): Promise<TerminalSnapshot> {
        const workspacePath = this.requireTerminalWorkspacePath();
        this.detachTerminal(id);
        const { snapshot, dispose } = this.terminalHost.attach(workspacePath, id, offset ?? 0, event => {
            // The host can still be dispatching to a copy of the previous listener list.
            if (this.terminalSessions.get(id) === dispose) {
                this.handleTerminalEvent(id, event);
            }
        });
        this.terminalSessions.set(id, dispose);
        return snapshot;
    }

    writeTerminal(id: string, data: string): Promise<void> {
        if (!this.terminalSessions.has(id)) {
            return Promise.reject(new Error(`Terminal ${id} is not attached to the terminal host.`));
        }
        try {
            this.terminalHost.write(this.requireTerminalWorkspacePath(), id, data);
            return Promise.resolve();
        } catch (error) {
            return Promise.reject(error);
        }
    }

    resizeTerminal(id: string, cols: number, rows: number): Promise<TerminalInfo> {
        if (!this.terminalSessions.has(id)) {
            return Promise.reject(new Error(`Terminal ${id} is not attached to the terminal host.`));
        }
        try {
            return Promise.resolve(this.terminalHost.resize(this.requireTerminalWorkspacePath(), id, cols, rows));
        } catch (error) {
            return Promise.reject(error);
        }
    }

    renameTerminal(id: string, title: string): Promise<TerminalInfo> {
        try {
            return Promise.resolve(this.terminalHost.rename(this.requireTerminalWorkspacePath(), id, title));
        } catch (error) {
            return Promise.reject(error);
        }
    }

    async closeTerminal(id: string): Promise<void> {
        const dispose = this.terminalSessions.get(id);
        try {
            this.terminalHost.close(this.requireTerminalWorkspacePath(), id);
        } catch (error) {
            if (!isUnknownTerminalError(error)) {
                throw error;
            }
        } finally {
            if (dispose && this.terminalSessions.get(id) === dispose) {
                this.detachTerminal(id);
            }
        }
    }

    getTerminalSettings(): Promise<TerminalSettingsResponse> {
        return this.terminalSettings.load();
    }

    saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettingsResponse> {
        return this.terminalSettings.save(settings);
    }

    protected handleTerminalEvent(id: string, event: LocalTerminalEvent): void {
        if (event.type === 'data') {
            this.emit({ type: 'terminal', terminalId: id, event: 'data', data: event.data, offset: event.offset });
            return;
        }
        if (event.type === 'exit') {
            this.emit({ type: 'terminal', terminalId: id, event: 'exit', exitCode: event.exitCode });
            return;
        }
        this.detachTerminal(id);
        this.emit({ type: 'terminal', terminalId: id, event: 'closed' });
    }

    // ----- Session details and approvals ------------------------------------------------

    approveTool(id: string, approvalId: string): Promise<AgentSnapshot> {
        return this.ensureOpenSession(id).then(stream => stream.requestSnapshot({ type: 'approve-tool', approvalId }));
    }

    denyTool(id: string, approvalId: string): Promise<AgentSnapshot> {
        return this.ensureOpenSession(id).then(stream => stream.requestSnapshot({ type: 'deny-tool', approvalId }));
    }

    setCacheRetention(id: string, value: CacheRetentionValue): Promise<AgentSnapshot> {
        return this.ensureOpenSession(id).then(stream => stream.requestSnapshot({ type: 'set-cache-retention', value }));
    }

    /** An empty preset id clears the Session preset and follows the global default. */
    setModelPreset(id: string, presetId: string | null): Promise<AgentSnapshot> {
        return this.ensureOpenSession(id).then(stream => stream.requestSnapshot({ type: 'set-model-preset', presetId: presetId ?? '' }));
    }

    async reloadSession(id: string): Promise<void> {
        await this.api().reloadSession(this.boundWorkspaceId(), id);
    }

    autonameSession(id: string): Promise<{ name: string }> {
        return this.api().autonameSession(this.boundWorkspaceId(), id);
    }

    listSessionSubagents(id: string): Promise<SubagentSessionState> {
        return this.api().getSessionSubagents(this.boundWorkspaceId(), id);
    }

    moveSessionGroup(id: string, direction: 'up' | 'down'): Promise<SessionGroup[]> {
        return this.api().moveSessionGroup(this.boundWorkspaceId(), id, direction);
    }

    // ----- Settings surfaces -------------------------------------------------------------

    getProjectInstructions(): Promise<ProjectInstructionsResponse> {
        return this.api().getProjectInstructions();
    }

    saveProjectInstructions(input: ProjectInstructionsSettings): Promise<ProjectInstructionsResponse> {
        return this.api().saveProjectInstructions(input);
    }

    getSessionAutomation(): Promise<SessionAutomationResponse> {
        return this.api().getSessionAutomation();
    }

    saveSessionAutomation(settings: SessionAutomationSettings): Promise<SessionAutomationResponse> {
        return this.api().saveSessionAutomation(settings);
    }

    getModelPresets(workspaceId?: string): Promise<ModelPresetsResponse> {
        return this.api().getModelPresets(workspaceId);
    }

    saveModelPresets(settings: ModelPresetSettings, workspaceId?: string): Promise<ModelPresetsResponse> {
        return this.api().saveModelPresets(settings, workspaceId);
    }

    getApprovalSettings(): Promise<DeleteCommandApprovalSettings> {
        return this.api().getApprovalSettings();
    }

    saveApprovalSettings(input: ApprovalSettingsInput): Promise<DeleteCommandApprovalSettings> {
        return this.api().saveApprovalSettings(input);
    }

    getWorkspaceApprovalSettings(): Promise<ApprovalSettingsView> {
        return this.api().getWorkspaceApprovalSettings(this.boundWorkspaceId());
    }

    saveWorkspaceApprovalSettings(input: WorkspaceApprovalSettingsInput): Promise<ApprovalSettingsView> {
        return this.api().saveWorkspaceApprovalSettings(this.boundWorkspaceId(), input);
    }

    getSystemPrompt(): Promise<SystemPromptPreview> {
        return this.api().getSystemPrompt();
    }

    /** Stores the global cache retention the settings page edits. */
    async saveCacheRetentionDefault(value: CacheRetentionValue): Promise<{ cacheRetention: CacheRetentionValue }> {
        return this.api().saveCacheRetentionDefault(value);
    }

    // ----- Provider plugins ---------------------------------------------------------------

    getProviderPlugins(): Promise<ProviderPluginsResponse> {
        return this.api().getProviderPlugins();
    }

    reloadProviderPlugins(): Promise<ProviderPluginsReloadResult> {
        return this.api().reloadProviderPlugins();
    }

    createProviderInstance(input: ProviderInstanceInput): Promise<ProviderInstanceCreateResult> {
        return this.api().createProviderInstance(input);
    }

    deleteProviderInstance(providerId: string): Promise<ProviderInstanceResult> {
        return this.api().deleteProviderInstance(providerId);
    }

    // ----- Components ------------------------------------------------------------------

    getComponents(): Promise<ComponentsResponse> {
        return this.api().getComponents();
    }

    getComponentJob(jobId: string): Promise<ComponentJob> {
        return this.api().getComponentJob(jobId);
    }

    async getComponentCandidate(refresh?: boolean, allowPrerelease?: boolean): Promise<ComponentCandidateResponse> {
        let serviceResult: ComponentCandidateResponse | undefined;
        let serviceError: unknown;
        try {
            serviceResult = await this.api().getComponentCandidate(refresh, allowPrerelease);
        } catch (error) {
            serviceError = error;
        }
        if (serviceResult && (serviceResult.installed === false || allowPrerelease === false || serviceResult.candidate)) {
            return serviceResult;
        }
        const installed = allowPrerelease !== false ? this.resolveConnectedLocalCli() : undefined;
        if (installed) {
            const result = await this.runInstalledCli(installed.prefix, ['update', 'service', '--check', '--json', '--allow-prerelease']);
            if (!result.spawnFailed) {
                if (result.exitCode !== 0) {
                    throw new Error(result.stderr.trim() || result.stdout.trim() || result.errorMessage || `arkcode update service --check exited with status ${result.exitCode}.`);
                }
                let parsed: unknown;
                try {
                    parsed = JSON.parse(result.stdout.trim());
                } catch {
                    throw new Error('arkcode update service --check returned invalid JSON.');
                }
                if (!isRecord(parsed)) {
                    throw new Error('arkcode update service --check returned an invalid answer.');
                }
                const reason = typeof parsed.reason === 'string' && parsed.reason.length > 0 ? parsed.reason : undefined;
                if (parsed.installed === false) {
                    return {
                        installed: false,
                        current: null,
                        checkedAt: new Date().toISOString(),
                        candidate: null,
                        ...(reason ? { reason } : {})
                    };
                }
                const current = typeof parsed.current === 'string' ? parsed.current : null;
                const rawCandidate = isRecord(parsed.candidate) ? parsed.candidate : undefined;
                const candidate = rawCandidate && typeof rawCandidate.version === 'string'
                    ? {
                        version: rawCandidate.version,
                        size: typeof rawCandidate.size === 'number' && Number.isFinite(rawCandidate.size) ? rawCandidate.size : null,
                        source: typeof rawCandidate.source === 'string' ? rawCandidate.source : '',
                        archive: typeof rawCandidate.archive === 'string' ? rawCandidate.archive : '',
                        compatible: rawCandidate.compatible === true
                    }
                    : null;
                return {
                    installed: parsed.installed !== false,
                    current,
                    checkedAt: new Date().toISOString(),
                    candidate,
                    ...(reason ? { reason } : {})
                };
            }
        }
        if (serviceResult) {
            return serviceResult;
        }
        throw serviceError;
    }

    async updateComponent(component: ComponentName, action: ComponentAction, version?: string, allowPrerelease?: boolean): Promise<ComponentJobStart> {
        if (component === 'agent-service') {
            const installed = this.resolveConnectedLocalCli();
            if (installed) {
                const args = action === 'rollback'
                    ? ['rollback', 'service', ...(version ? ['--to', version] : []), '--no-restart']
                    : ['update', 'service', ...(version ? ['--to', version] : []), ...(allowPrerelease !== false ? ['--allow-prerelease'] : []), '--no-restart'];
                const result = await this.runInstalledCli(installed.prefix, args);
                if (result.spawnFailed) {
                    return this.api().updateComponent(component, action, version, allowPrerelease);
                }
                if (result.exitCode !== 0) {
                    throw new Error(result.stderr.trim() || result.stdout.trim() || result.errorMessage || `arkcode ${action} service exited with status ${result.exitCode}.`);
                }
                const jobIdMatch = /^jobId\s+(\S+)/m.exec(result.stdout);
                if (!jobIdMatch) {
                    throw new Error(result.stderr.trim() || result.stdout.trim() || 'arkcode did not return a job id.');
                }
                const jobId = jobIdMatch[1];
                const logPathMatch = /^logPath\s+(.+)$/m.exec(result.stdout);
                const logPath = logPathMatch ? logPathMatch[1].trim() : join(installed.prefix, 'logs', `update-${jobId}.log`);
                return { jobId, logPath, component, action };
            }
        }
        return this.api().updateComponent(component, action, version, allowPrerelease);
    }

    restartComponent(jobId: string): Promise<ComponentRestartResult> {
        return this.api().restartComponent(jobId);
    }

    cancelComponent(jobId: string): Promise<ComponentCancelResult> {
        return this.api().cancelComponent(jobId);
    }

    /**
     * Reads the health of the service through the probe of the connection watchdog. The probe never
     * throws for a service that is between processes, so a restart poll keeps reading until the target
     * version answers.
     */
    async getServiceHealth(): Promise<ComponentServiceHealth> {
        const status = await this.connection.getStatus(true);
        return {
            phase: status.phase,
            version: status.version ?? '',
            ...(status.serviceApi !== undefined ? { serviceApi: status.serviceApi } : {})
        };
    }

    async setComponentsWatch(active: boolean): Promise<void> {
        if (active) {
            this.componentsWatching = true;
            this.startComponentsWatch();
            return;
        }
        this.componentsWatching = false;
        this.stopComponentsWatch();
    }

    // ----- Memory ----------------------------------------------------------------

    loadMemory(): Promise<MemorySnapshot> {
        return this.api().loadMemory(this.boundWorkspaceId());
    }

    getMemoryProposal(proposalId: string): Promise<MemoryProposalReview> {
        return this.api().getMemoryProposal(this.boundWorkspaceId(), proposalId);
    }

    confirmMemoryProposal(proposalId: string, input: MemoryConfirmation): Promise<MemoryProposal> {
        return this.api().confirmMemoryProposal(this.boundWorkspaceId(), proposalId, input);
    }

    dismissMemoryProposal(proposalId: string): Promise<MemoryProposal> {
        return this.api().dismissMemoryProposal(this.boundWorkspaceId(), proposalId);
    }

    createMemoryEntry(draft: MemoryDraft): Promise<MemoryEntry> {
        return this.api().createMemoryEntry(this.boundWorkspaceId(), draft);
    }

    updateMemoryEntry(entryId: string, patch: MemoryEntryPatch): Promise<MemoryEntry> {
        return this.api().updateMemoryEntry(this.boundWorkspaceId(), entryId, patch);
    }

    async deleteMemoryEntry(entryId: string, revision: number): Promise<void> {
        await this.api().deleteMemoryEntry(this.boundWorkspaceId(), entryId, revision);
    }

    exportMemory(): Promise<string> {
        return this.api().exportMemory(this.boundWorkspaceId());
    }

    getMemorySettings(): Promise<GlobalMemorySettingsResponse> {
        return this.api().getMemorySettings();
    }

    saveMemorySettings(patch: Partial<MemorySettings>): Promise<GlobalMemorySettingsResponse> {
        return this.api().saveMemorySettings(patch);
    }

    getWorkspaceMemorySettings(): Promise<WorkspaceMemorySettingsResponse> {
        return this.api().getWorkspaceMemorySettings(this.boundWorkspaceId());
    }

    saveWorkspaceMemorySettings(patch: MemoryOverridesPatch): Promise<WorkspaceMemorySettingsResponse> {
        return this.api().saveWorkspaceMemorySettings(this.boundWorkspaceId(), patch);
    }

    // ----- Workspace files -------------------------------------------------------

    listWorkspaceFiles(path: string): Promise<FileEntry[]> {
        return this.api().listWorkspaceFiles(this.boundWorkspaceId(), path);
    }

    readWorkspaceFile(path: string): Promise<FileContent> {
        return this.api().readWorkspaceFile(this.boundWorkspaceId(), path);
    }

    readWorkspaceImage(path: string): Promise<WorkspaceBinaryFile> {
        return this.api().readWorkspaceImage(this.boundWorkspaceId(), path);
    }

    downloadWorkspaceFile(path: string): Promise<WorkspaceBinaryFile> {
        return this.api().downloadWorkspaceFile(this.boundWorkspaceId(), path);
    }

    // ----- Connection changes and polling ------------------------------------------------

    protected onConnectionChange(change: AgentServiceConnectionChange): void {
        if (this.disposed) {
            return;
        }
        const status = change.status;
        const connected = status.phase === 'connected';
        const urlChanged = status.url !== this.attachedUrl;
        const wasConnected = this.wasConnected;
        if ((!connected || urlChanged) && wasConnected) {
            const intentional = change.operationPending
                || change.reason === 'disconnect'
                || change.reason === 'stop';
            // One message per change: a URL change reports the switched service in place of a lost socket.
            this.handleConnectionLoss(urlChanged
                ? 'The Ark Code agent service connection changed. Open sessions are reopened against the new service.'
                : 'The connection to the Ark Code agent service was lost. Open sessions are kept and reopen after a reconnect.', !intentional);
        }
        this.wasConnected = connected;
        this.attachedUrl = status.url;
        if (connected) {
            this.startStatusRefresh();
            this.startComponentsWatch();
            this.resumeAuthPolling();
            if (!wasConnected || urlChanged) {
                void this.reopenSessions();
            }
        } else {
            this.stopStatusRefresh();
            this.stopComponentsWatch();
            this.stopAllAuthPolling();
        }
    }

    protected handleConnectionLoss(message: string, notify = true): void {
        this.stopStatusRefresh();
        // The loss belongs to the connection, so it leaves the transcripts and reaches the shell
        // once as a connection-level warning frame.
        if (notify) {
            this.emit({ type: 'warning', message });
        }
        for (const stream of this.sessions.values()) {
            stream.close();
        }
    }

    protected async reopenSessions(): Promise<void> {
        const generation = ++this.reopenGeneration;
        const workspace = this.workspaceValue;
        if (!workspace) {
            return;
        }
        for (const [sessionId, stream] of [...this.sessions]) {
            if (generation !== this.reopenGeneration || !this.wasConnected) {
                return;
            }
            try {
                await stream.open(workspace.id, stream.lastOptions);
            } catch (error) {
                if (generation !== this.reopenGeneration || !this.wasConnected) {
                    return;
                }
                // A reopen failure concerns this Session only, so it stays a notice in its transcript.
                this.emit({
                    type: 'notice',
                    sessionId,
                    message: `Session ${sessionId} could not be reopened: ${error instanceof Error ? error.message : String(error)}`
                });
            }
        }
    }

    protected startStatusRefresh(): void {
        if (this.disposed) {
            return;
        }
        const http = this.connection.http;
        const workspace = this.workspaceValue;
        if (!http || !workspace || this.connection.currentStatus.phase !== 'connected') {
            return;
        }
        this.startStatusEvents(http, workspace.id);
        if (!this.statusFallbackTimer) {
            // The fallback stays a slow poll: it runs only while a workspace is bound, and the
            // event stream answers every change in between.
            this.statusFallbackTimer = setInterval(() => {
                const current = this.connection.http;
                if (!this.workspaceValue || !current) {
                    return;
                }
                const binding = this.statusBinding;
                if (!binding || !this.isCurrentStatusBinding(binding) || (!binding.pending && !binding.unsubscribe)) {
                    this.startStatusEvents(current, this.workspaceValue.id);
                }
                void this.refreshStatuses();
            }, STATUS_FALLBACK_INTERVAL_MS);
            this.statusFallbackTimer.unref?.();
        }
        void this.refreshStatuses();
    }

    protected stopStatusRefresh(): void {
        if (this.statusFallbackTimer) {
            clearInterval(this.statusFallbackTimer);
            this.statusFallbackTimer = undefined;
        }
        this.stopStatusEvents();
    }

    protected isCurrentStatusBinding(binding: StatusBinding): boolean {
        return !this.disposed && this.statusBinding === binding && this.workspaceValue?.id === binding.workspaceId
            && this.connection.http === binding.http && binding.http.baseUrl === binding.baseUrl && binding.http.cookie === binding.cookie;
    }

    protected startStatusEvents(http: AgentServiceHttp, workspaceId: string): void {
        if (this.disposed) {
            return;
        }
        if (!this.statusBinding || !this.isCurrentStatusBinding(this.statusBinding)) {
            this.stopStatusEvents();
            this.statusBinding = { http, workspaceId, baseUrl: http.baseUrl, cookie: http.cookie };
        }
        void this.openStatusEvents(this.statusBinding);
    }

    protected async openStatusEvents(binding: StatusBinding): Promise<void> {
        // Even an identical URL and workspace can be rebound while the identity lookup awaits.
        const attempt = Symbol();
        binding.pending = attempt;
        const { http, workspaceId } = binding;
        try {
            const headers = await statusEventHeaders(this.connection, binding.cookie);
            if (binding.pending !== attempt || !this.isCurrentStatusBinding(binding) || isDeepStrictEqual(binding.headers, headers)) {
                return;
            }
            this.detachStatusListener(binding);
            const unsubscribe = subscribeStatusEvents(http, headers, {
                onEvent: (name, data) => {
                    if (this.isCurrentStatusBinding(binding)) {
                        this.onStatusEvent(workspaceId, name, data);
                    }
                },
                onState: state => {
                    if (this.isCurrentStatusBinding(binding)) {
                        this.onStatusEventState(workspaceId, state);
                    }
                }
            });
            if (!this.isCurrentStatusBinding(binding)) {
                unsubscribe();
                return;
            }
            binding.headers = headers;
            binding.unsubscribe = unsubscribe;
        } catch {
            if (binding.pending === attempt && this.isCurrentStatusBinding(binding)) {
                this.detachStatusListener(binding);
                console.warn('[agent-service] cannot subscribe to status events; the fallback poll will retry.');
            }
        } finally {
            if (binding.pending === attempt) {
                binding.pending = undefined;
            }
        }
    }

    protected detachStatusListener(binding: StatusBinding): void {
        if (this.statusDebounceTimer) {
            clearTimeout(this.statusDebounceTimer);
            this.statusDebounceTimer = undefined;
        }
        this.statusEventsReconnecting = false;
        binding.unsubscribe?.();
        binding.unsubscribe = undefined;
        binding.headers = undefined;
    }

    protected stopStatusEvents(): void {
        const binding = this.statusBinding;
        this.statusBinding = undefined;
        if (binding) {
            this.detachStatusListener(binding);
        }
    }

    protected onStatusEvent(workspaceId: string, name: string, data: string): void {
        if (this.disposed || name !== 'session-status-changed') {
            return;
        }
        if (this.workspaceValue?.id !== workspaceId) {
            return;
        }
        const reported = eventWorkspaceId(data);
        if (reported !== undefined && reported !== workspaceId) {
            return;
        }
        this.scheduleStatusRefresh();
    }

    protected onStatusEventState(workspaceId: string, state: AgentServiceEventsState): void {
        if (this.disposed) {
            return;
        }
        if (state === 'closed') {
            this.statusEventsReconnecting = true;
            return;
        }
        if (!this.statusEventsReconnecting) {
            return;
        }
        // The service published nothing while the stream was down, so the opened stream starts
        // with one read of the statuses route instead of waiting for the next change.
        this.statusEventsReconnecting = false;
        if (this.workspaceValue?.id === workspaceId) {
            void this.refreshStatuses();
        }
    }

    /** Folds a burst of status events into one read of the statuses route. */
    protected scheduleStatusRefresh(): void {
        if (this.statusDebounceTimer) {
            clearTimeout(this.statusDebounceTimer);
        }
        this.statusDebounceTimer = setTimeout(() => {
            this.statusDebounceTimer = undefined;
            void this.refreshStatuses();
        }, STATUS_EVENT_DEBOUNCE_MS);
        this.statusDebounceTimer.unref?.();
    }

    /** Starts the component change pump; it only runs while the maintenance view asked for it. */
    protected startComponentsWatch(): void {
        if (this.disposed || this.componentsUnsubscribe || !this.componentsWatching) {
            return;
        }
        const http = this.connection.http;
        if (!http || this.connection.currentStatus.phase !== 'connected') {
            return;
        }
        this.componentsUnsubscribe = this.clientFor(http).subscribeComponents(change => {
            if (this.disposed) {
                return;
            }
            this.emit({ type: 'components', components: change.components });
            if (change.job) {
                this.emit({ type: 'componentJob', job: change.job });
            }
        });
    }

    protected stopComponentsWatch(): void {
        const unsubscribe = this.componentsUnsubscribe;
        this.componentsUnsubscribe = undefined;
        unsubscribe?.();
    }

    /**
     * Reads the session statuses of the bound workspace and pushes them to the window.
     *
     * The event stream calls this method after a debounce; the reconnect and the fallback interval
     * call it directly. The read and the emitted frame are the same as those of the former poll.
     */
    protected async refreshStatuses(): Promise<void> {
        const binding = this.statusBinding;
        if (!binding || binding.polling || !this.isCurrentStatusBinding(binding)) {
            return;
        }
        binding.polling = true;
        try {
            const sessions = await this.clientFor(binding.http).listStatuses(binding.workspaceId);
            if (this.isCurrentStatusBinding(binding)) {
                this.emit({ type: 'status', sessions });
            }
        } catch (error) {
            if (!this.isCurrentStatusBinding(binding)) {
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[agent-service] session status poll failed: ${message}`);
            // A stalled statuses feed used to stop at the log. A transport failure now degrades the
            // reported phase, so the shell leaves the connected view and shows the offline panel;
            // the next successful health probe restores the phase and closes that panel again.
            this.connection.reportRequestFailure(error);
            this.reportStatusPollFailure(message);
        } finally {
            binding.polling = false;
        }
    }

    /**
     * Emits a throttled `warning` frame for a poll failure the phase change did not report.
     *
     * The `warning` frame has no clearing counterpart, so a transport failure uses the phase
     * change above instead; only a service error that leaves the phase `connected` needs the
     * frame, and it then waits for a snapshot or for the user to dismiss the banner.
     */
    protected reportStatusPollFailure(message: string): void {
        if (this.disposed || this.connection.currentStatus.phase !== 'connected') {
            return;
        }
        const now = Date.now();
        if (now - this.statusWarningAt < STATUS_POLL_WARNING_INTERVAL_MS) {
            return;
        }
        this.statusWarningAt = now;
        this.emit({ type: 'warning', message: `The Ark Code agent service connection did not answer the session status poll: ${message}` });
    }

    protected startAuthPolling(flowId: string): void {
        if (this.disposed || this.authPollers.has(flowId)) {
            return;
        }
        if (this.connection.currentStatus.phase !== 'connected') {
            return;
        }
        const timer = setInterval(() => void this.pollAuthFlow(flowId), AUTH_POLL_INTERVAL_MS);
        timer.unref?.();
        this.authPollers.set(flowId, timer);
    }

    protected stopAuthPolling(flowId: string): void {
        const timer = this.authPollers.get(flowId);
        if (timer) {
            clearInterval(timer);
            this.authPollers.delete(flowId);
        }
    }

    protected stopAllAuthPolling(): void {
        for (const flowId of [...this.authPollers.keys()]) {
            this.stopAuthPolling(flowId);
        }
    }

    protected resumeAuthPolling(): void {
        for (const [flowId, flow] of this.authFlows) {
            if (flow.status === 'pending') {
                this.startAuthPolling(flowId);
            }
        }
    }

    protected async pollAuthFlow(flowId: string): Promise<void> {
        if (this.authPolling.has(flowId)) {
            return;
        }
        const http = this.connection.http;
        if (!http) {
            return;
        }
        this.authPolling.add(flowId);
        try {
            const flow = await this.clientFor(http).getSubscriptionLogin(flowId);
            if (this.connection.currentStatus.phase !== 'connected') {
                return;
            }
            this.recordAuthFlow(flow);
            if (flow.status !== 'pending') {
                this.stopAuthPolling(flowId);
            }
        } catch (error) {
            console.warn(`[agent-service] subscription login poll failed: ${error instanceof Error ? error.message : String(error)}`);
            if (error instanceof AgentServiceHttpError && error.statusCode === 404) {
                const flow = this.authFlows.get(flowId);
                if (flow) {
                    this.recordAuthFlow({ ...flow, status: 'cancelled', prompt: undefined });
                }
                this.stopAuthPolling(flowId);
            } else if (!this.connection.http) {
                // The connection probe found a lost login or a stopped service; resume after reconnecting.
                this.stopAuthPolling(flowId);
            }
        } finally {
            this.authPolling.delete(flowId);
        }
    }

    protected recordAuthFlow(flow: SubscriptionAuthFlow): void {
        const previous = this.authFlows.get(flow.id);
        this.authFlows.set(flow.id, flow);
        if (previous && JSON.stringify(previous) === JSON.stringify(flow)) {
            return;
        }
        this.emit({ type: 'auth', flow });
    }

    // ----- Helpers -----------------------------------------------------------------------

    /**
     * Resolves the installed agent service prefix and its CLI entry point. The update endpoints of
     * an older service ignore `allowPrerelease`, so the IDE reads the candidate and starts jobs
     * through the installed CLI directly when the prefix is available.
     */
    protected resolveInstalledCli(): { prefix: string; cli: string } | undefined {
        const prefix = this.resolveInstalledPrefix();
        if (!prefix) {
            return undefined;
        }
        const cli = join(prefix, 'bin', 'arkcode.mjs');
        return existsSync(cli) ? { prefix, cli } : undefined;
    }

    /**
     * Resolves the local installed CLI only when the connected service is the installed service on
     * this host. A remote service, a source service, or a version mismatch uses the service API.
     */
    protected resolveConnectedLocalCli(): { prefix: string; cli: string } | undefined {
        const installed = this.resolveInstalledCli();
        if (!installed) {
            return undefined;
        }
        const status = this.connection.currentStatus;
        if (status.phase !== 'connected') {
            return undefined;
        }
        const reportedHome = typeof status.home === 'string' ? status.home.trim() : '';
        if (!reportedHome || normalizeComparablePath(reportedHome) !== normalizeComparablePath(this.connection.home)) {
            return undefined;
        }
        const reportedVersion = typeof status.version === 'string' ? status.version.trim() : '';
        if (!reportedVersion) {
            return undefined;
        }
        let installedVersion: unknown;
        try {
            const parsed: unknown = JSON.parse(readFileSync(join(installed.prefix, 'components.json'), 'utf8'));
            if (!isRecord(parsed) || !isRecord(parsed.components)) {
                return undefined;
            }
            const entry = parsed.components['agent-service'];
            installedVersion = isRecord(entry) ? entry.version : undefined;
        } catch {
            return undefined;
        }
        if (typeof installedVersion !== 'string' || installedVersion !== reportedVersion) {
            return undefined;
        }
        return installed;
    }

    protected resolveInstalledPrefix(): string | undefined {
        const explicit = process.env.ARKCODE_INSTALL_PREFIX?.trim();
        if (explicit) {
            return resolve(explicit);
        }
        const configuredHome = process.env.ARKCODE_HOME?.trim();
        const home = configuredHome ? resolve(configuredHome) : join(homedir(), '.arkcode');
        try {
            const parsed: unknown = JSON.parse(readFileSync(join(home, 'install.json'), 'utf8'));
            if (isRecord(parsed)) {
                const servicePrefix = parsed.servicePrefix;
                if (typeof servicePrefix === 'string' && servicePrefix.trim()) {
                    return resolve(servicePrefix.trim());
                }
            }
        } catch {
            // A missing or unreadable install record leaves the service API as the only source.
        }
        return undefined;
    }

    protected runInstalledCli(prefix: string, args: string[]): Promise<InstalledCliResult> {
        const cli = join(prefix, 'bin', 'arkcode.mjs');
        const env: NodeJS.ProcessEnv = { ...process.env, ARKCODE_INSTALL_PREFIX: prefix };
        if (process.versions.electron) {
            env.ELECTRON_RUN_AS_NODE = '1';
        }
        return new Promise(resolvePromise => {
            execFile(process.execPath, [cli, ...args], {
                cwd: prefix,
                env,
                timeout: INSTALLED_CLI_TIMEOUT_MS,
                maxBuffer: INSTALLED_CLI_MAX_BUFFER_BYTES,
                encoding: 'utf8',
                windowsHide: true
            }, (error, stdout, stderr) => {
                const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
                const err = typeof stderr === 'string' ? stderr : String(stderr ?? '');
                if (!error) {
                    resolvePromise({ exitCode: 0, stdout: out, stderr: err });
                    return;
                }
                const rawCode = (error as NodeJS.ErrnoException & { code?: number | string }).code;
                resolvePromise({
                    exitCode: typeof rawCode === 'number' ? rawCode : 1,
                    stdout: out,
                    stderr: err,
                    spawnFailed: rawCode === 'ENOENT',
                    errorMessage: error.message
                });
            });
        });
    }

    protected api(): AgentServiceClient {
        return this.clientFor(this.connection.requireHttp());
    }

    /** Service client whose transport failures reach the connection watchdog of this IDE. */
    protected clientFor(http: AgentServiceHttp): AgentServiceClient {
        return new AgentServiceClient(
            http,
            error => this.connection.reportRequestFailure(error),
            () => this.connection.reportRequestSuccess()
        );
    }

    protected boundWorkspaceId(): string {
        if (!this.workspaceValue) {
            throw new Error('No workspace is selected. Select a workspace before using the agent session.');
        }
        return this.workspaceValue.id;
    }

    protected bindWorkspace(workspace: Workspace): void {
        const previous = this.workspaceValue;
        if (previous && previous.id !== workspace.id) {
            for (const stream of this.sessions.values()) {
                stream.close();
            }
            this.sessions.clear();
            this.stopStatusRefresh();
        }
        this.workspaceValue = workspace;
        this.startStatusRefresh();
    }

    protected sessionStream(id: string): SessionStream {
        let stream = this.sessions.get(id);
        if (!stream) {
            stream = new SessionStream(
                id,
                () => this.connection.requireHttp(),
                frame => this.emit(frame),
                error => this.connection.reportRequestFailure(error)
            );
            this.sessions.set(id, stream);
        }
        return stream;
    }

    protected async ensureOpenSession(id: string): Promise<SessionStream> {
        const workspaceId = this.boundWorkspaceId();
        const stream = this.sessionStream(id);
        if (!stream.isOpen) {
            await stream.open(workspaceId, stream.lastOptions);
        }
        return stream;
    }

    protected emit(frame: AgentsFrame): void {
        if (this.disposed) {
            return;
        }
        if (frame.type === 'sessionDeleted') {
            this.sessions.delete(frame.sessionId);
        }
        try {
            this.client.onFrame(frame);
        } catch (error) {
            console.warn(`[agent-service] frame delivery failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

function isUnknownTerminalError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /unknown terminal|no such terminal|terminal\b.*(not found|does not exist|not known)/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toServiceAttachment(attachment: PromptAttachment): { name: string; mimeType: string; data: string } {
    return { name: attachment.name, mimeType: attachment.mimeType, data: attachment.data };
}

/**
 * Headers of the event stream request: the session cookie plus the client identity of the probes.
 *
 * The image of the desktop backend identifies itself to the service on every probe, so the service
 * keeps the same client list for the event stream as for the health and session requests. The
 * identity accessor is optional, so a connection without it still opens the stream with the cookie.
 */
async function statusEventHeaders(connection: AgentServiceConnection, cookie: string | undefined): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    const probe = (connection as unknown as { probeHeaders?: () => Promise<Record<string, string>> }).probeHeaders;
    if (typeof probe === 'function') {
        Object.assign(headers, await probe.call(connection));
    }
    if (cookie) {
        headers.Cookie = cookie;
    }
    return headers;
}

/** Workspace of a `session-status-changed` payload, or `undefined` when the payload does not name one. */
function eventWorkspaceId(data: string): string | undefined {
    if (!data) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(data) as unknown;
        if (parsed && typeof parsed === 'object' && 'workspaceId' in parsed) {
            const value = (parsed as { workspaceId?: unknown }).workspaceId;
            return typeof value === 'string' && value ? value : undefined;
        }
    } catch {
        // A payload that is not JSON carries no workspace, so the event counts for the open stream.
    }
    return undefined;
}

function toMetadata(metadata: ServiceSessionMetadata): SessionMetadataView {
    return {
        ...(metadata.name ? { name: metadata.name } : {}),
        pinned: Boolean(metadata.pinned),
        archived: Boolean(metadata.archived),
        groups: Array.isArray(metadata.groups) ? metadata.groups : []
    };
}

function toQueueState(state: { queue: QueueState['queue']; queueRevision: number; confirmedOperationId?: string }): QueueState {
    return {
        queue: state.queue,
        queueRevision: state.queueRevision,
        ...(state.confirmedOperationId ? { confirmedOperationId: state.confirmedOperationId } : {})
    };
}

function samePath(left: string, right: string): boolean {
    const canonicalLeft = canonicalPath(left);
    const canonicalRight = canonicalPath(right);
    return process.platform === 'win32'
        ? canonicalLeft.toLowerCase() === canonicalRight.toLowerCase()
        : canonicalLeft === canonicalRight;
}

function normalizeComparablePath(path: string): string {
    const resolved = resolve(path);
    let canonical = resolved;
    try {
        canonical = realpathSync(resolved);
    } catch {
        canonical = resolved;
    }
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function canonicalPath(path: string): string {
    const resolved = resolve(path);
    try {
        return realpathSync.native(resolved);
    } catch {
        return resolved;
    }
}

function fallbackSettings(conversation: GlobalSettings['conversation']): GlobalSettings {
    return {
        provider: '',
        model: '',
        thinkingLevel: 'off',
        steeringMode: 'all',
        followUpMode: 'all',
        compactionEnabled: true,
        retryEnabled: true,
        providers: [],
        agent: { systemPrompt: { append: '' } },
        files: { showHiddenFiles: true, maxPreviewSizeMb: 10 },
        terminal: { shell: 'auto', executable: '', args: [], env: {} },
        conversation
    };
}
