import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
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
    ExtensionsResponse,
    FileSearchEntry,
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
    SubscriptionAuthFlow,
    TerminalSettings,
    TerminalSettingsResponse,
    Workspace
} from '../common/agents-types';
import type { QuestionAnswer } from '../common/questions';
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../common/agent-terminals';
import type { AgentServiceConnection, AgentServiceConnectionChange } from './agent-service/connection';
import { AgentServiceHttpError } from './agent-service/http';
import { withConversation } from './agent-service/preferences';
import { AgentServiceClient } from './agent-service/service-client';
import { SessionStream } from './agent-service/session-stream';
import { TerminalStream } from './agent-service/terminal-stream';
import { openExternalUrl } from './agent-service/external-links';
import type { ServiceSessionMetadata } from './agent-service/types';

const STATUS_POLL_INTERVAL_MS = 1_000;
const AUTH_POLL_INTERVAL_MS = 1_000;

/**
 * RPC facade of one Theia frontend connection.
 *
 * Every instance owns the workspace binding of that window together with its agent and
 * terminal WebSockets. Frames are pushed to that RPC client only, so two windows bound to
 * different workspaces cannot see each other's output.
 */
export class AgentsBackendService implements AgentsService {

    protected workspaceValue: Workspace | undefined;
    protected readonly sessions = new Map<string, SessionStream>();
    protected readonly terminals = new Map<string, TerminalStream>();
    protected readonly authFlows = new Map<string, SubscriptionAuthFlow>();
    protected readonly authPollers = new Map<string, NodeJS.Timeout>();
    protected readonly authPolling = new Set<string>();
    protected statusTimer: NodeJS.Timeout | undefined;
    protected statusPolling = false;
    protected reopenGeneration = 0;
    protected wasConnected: boolean;
    protected attachedUrl: string;
    protected disposed = false;
    protected readonly connectionListener: Disposable;

    constructor(
        protected readonly connection: AgentServiceConnection,
        protected readonly client: AgentsClient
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
        this.stopStatusPolling();
        for (const flowId of [...this.authPollers.keys()]) {
            this.stopAuthPolling(flowId);
        }
        for (const stream of this.sessions.values()) {
            stream.close();
        }
        this.sessions.clear();
        for (const stream of this.terminals.values()) {
            stream.close();
        }
        this.terminals.clear();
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
        const api = new AgentServiceClient(http);
        const [workspaces, settings] = await Promise.all([
            api.listWorkspaces(),
            api.getGlobalSettings()
        ]);
        const bound = workspace ? workspaces.find(candidate => candidate.id === workspace.id) : undefined;
        if (bound) {
            this.workspaceValue = bound;
            this.connection.setWorkspace?.(bound);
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
        return this.sessionStream(id).open(workspaceId, options ?? {});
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

    async prompt(id: string, input: PromptInput): Promise<PromptAcceptance> {
        const stream = await this.ensureOpenSession(id);
        const text = input.text ?? '';
        const attachments = (input.attachments ?? []).map(toServiceAttachment);
        if (!stream.send({ type: 'prompt', text, attachments })) {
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

    async compact(id: string): Promise<void> {
        const stream = await this.ensureOpenSession(id);
        stream.send({ type: 'compact' });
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
        const provider = providerId || (await api.getGlobalSettings()).provider;
        const [models, sessionModels] = await Promise.all([
            provider ? api.getModels(provider) : Promise.resolve([] as ModelOption[]),
            api.getSessionModels()
        ]);
        return { models, sessionModels };
    }

    async refreshModels(_input?: ModelRefreshInput): Promise<ModelRefreshResult> {
        const response = await this.api().refreshModels();
        return {
            errors: (response.errors ?? []).map(error => ({ providerId: error.provider, message: error.message }))
        };
    }

    getModelPreferences(): Promise<ModelPreferences> {
        return this.api().getModelPreferences();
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

    openExternal(url: string): Promise<void> {
        return openExternalUrl(url);
    }

    // ----- Terminals ---------------------------------------------------------------------

    listTerminals(): Promise<TerminalInfo[]> {
        return this.api().listTerminals(this.boundWorkspaceId());
    }

    createTerminal(dimensions?: TerminalDimensions): Promise<TerminalInfo> {
        return this.api().createTerminal(this.boundWorkspaceId(), dimensions);
    }

    attachTerminal(id: string, offset?: number): Promise<TerminalSnapshot> {
        return this.terminalStream(id).attach(this.boundWorkspaceId(), offset ?? 0);
    }

    writeTerminal(id: string, data: string): Promise<void> {
        const stream = this.terminals.get(id);
        if (!stream) {
            return Promise.reject(new Error(`Terminal ${id} is not attached to the agent service.`));
        }
        try {
            stream.write(data);
            return Promise.resolve();
        } catch (error) {
            return Promise.reject(error);
        }
    }

    resizeTerminal(id: string, cols: number, rows: number): Promise<TerminalInfo> {
        const stream = this.terminals.get(id);
        if (!stream) {
            return Promise.reject(new Error(`Terminal ${id} is not attached to the agent service.`));
        }
        try {
            return Promise.resolve(stream.resize(cols, rows));
        } catch (error) {
            return Promise.reject(error);
        }
    }

    async closeTerminal(id: string): Promise<void> {
        const workspaceId = this.boundWorkspaceId();
        try {
            await this.api().deleteTerminal(workspaceId, id);
        } finally {
            const stream = this.terminals.get(id);
            this.terminals.delete(id);
            stream?.close();
        }
    }

    getTerminalSettings(): Promise<TerminalSettingsResponse> {
        return this.api().getTerminalSettings();
    }

    saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettingsResponse> {
        return this.api().saveTerminalSettings(settings);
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
            this.handleConnectionLoss(urlChanged
                ? 'The Ark Code agent service connection changed. Open sessions are reopened against the new service.'
                : 'The connection to the Ark Code agent service was lost. Open sessions are kept and reopen after a reconnect.', !intentional);
        }
        this.wasConnected = connected;
        this.attachedUrl = status.url;
        if (connected) {
            this.startStatusPolling();
            this.resumeAuthPolling();
            if (!wasConnected || urlChanged) {
                void this.reopenSessions();
            }
        } else {
            this.stopStatusPolling();
            this.stopAllAuthPolling();
        }
    }

    protected handleConnectionLoss(message: string, notify = true): void {
        this.stopStatusPolling();
        for (const [sessionId, stream] of this.sessions) {
            if (notify) {
                this.emit({ type: 'notice', sessionId, message });
            }
            stream.close();
        }
        for (const [terminalId, stream] of this.terminals) {
            stream.close();
            this.emit({ type: 'terminal', terminalId, event: 'closed' });
        }
        this.terminals.clear();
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
                this.emit({
                    type: 'notice',
                    sessionId,
                    message: `Session ${sessionId} could not be reopened: ${error instanceof Error ? error.message : String(error)}`
                });
            }
        }
    }

    protected startStatusPolling(): void {
        if (this.disposed || this.statusTimer) {
            return;
        }
        if (!this.workspaceValue || this.connection.currentStatus.phase !== 'connected') {
            return;
        }
        this.statusTimer = setInterval(() => void this.pollStatuses(), STATUS_POLL_INTERVAL_MS);
        this.statusTimer.unref?.();
        void this.pollStatuses();
    }

    protected stopStatusPolling(): void {
        if (this.statusTimer) {
            clearInterval(this.statusTimer);
            this.statusTimer = undefined;
        }
    }

    protected async pollStatuses(): Promise<void> {
        if (this.statusPolling || this.disposed) {
            return;
        }
        const workspace = this.workspaceValue;
        const http = this.connection.http;
        if (!workspace || !http) {
            return;
        }
        this.statusPolling = true;
        try {
            const sessions = await new AgentServiceClient(http).listStatuses(workspace.id);
            if (!this.disposed && this.workspaceValue?.id === workspace.id && this.connection.currentStatus.phase === 'connected') {
                this.emit({ type: 'status', sessions });
            }
        } catch (error) {
            console.warn(`[agent-service] session status poll failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.statusPolling = false;
        }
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
            const flow = await new AgentServiceClient(http).getSubscriptionLogin(flowId);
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

    protected api(): AgentServiceClient {
        return new AgentServiceClient(this.connection.requireHttp());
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
            for (const stream of this.terminals.values()) {
                stream.close();
            }
            this.terminals.clear();
            this.stopStatusPolling();
        }
        this.workspaceValue = workspace;
        this.connection.setWorkspace?.(workspace);
        this.startStatusPolling();
    }

    protected sessionStream(id: string): SessionStream {
        let stream = this.sessions.get(id);
        if (!stream) {
            stream = new SessionStream(id, () => this.connection.requireHttp(), frame => this.emit(frame));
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

    protected terminalStream(id: string): TerminalStream {
        let stream = this.terminals.get(id);
        if (!stream) {
            stream = new TerminalStream(id, () => this.connection.requireHttp(), frame => this.emit(frame));
            this.terminals.set(id, stream);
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

function toServiceAttachment(attachment: PromptAttachment): { name: string; mimeType: string; data: string } {
    return { name: attachment.name, mimeType: attachment.mimeType, data: attachment.data };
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
