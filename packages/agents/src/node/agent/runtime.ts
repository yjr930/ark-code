import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { fauxAssistantMessage, fauxProvider, type Api, type ImageContent, type Model as PiModel } from '@earendil-works/pi-ai';
import {
    createAgentSession,
    SessionManager,
    type AgentSession,
    type AgentSessionEvent
} from '@earendil-works/pi-coding-agent';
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
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../../common/agent-terminals';
import type { TerminalSettings, TerminalSettingsResponse } from '../../common/agents-types';
import type {
    AgentMessage,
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
    SessionRuntimeStatus,
    SkillSelection,
    SkillsResponse,
    SubscriptionAuthFlow
} from '../../common/agents-types';
import {
    answeredOutcome,
    deriveQuestionGroups,
    formatOutcomeMessage,
    normalizeQuestions,
    QUESTION_ANSWER_TYPE,
    QUESTION_TOOLS,
    questionToken,
    unansweredOutcome,
    type QuestionAnswer,
    type QuestionGroupState,
    type QuestionItem,
    type QuestionMode,
    type QuestionOutcome,
    type QuestionReason
} from '../../common/questions';
import type { SubagentRun } from '../../common/subagent-types';
import type { AgentRuntime, AgentRuntimeOptions } from './api';
import { saveAttachments } from './attachments';
import { AuthFlowService } from './auth-flows';
import { COMPACTION_TIMING_TYPE, type CompactionTiming } from './compaction-stats';
import { ExtensionService, extensionToolNames, type ExtensionsSource } from './extensions';
import { resolveFileLinks } from './file-links';
import { openExternalUrl } from './external-links';
import { listMcpServers, setMcpEnabled } from './mcp';
import { AgentPaths, safeFileName, workspaceIdFor, workspaceNameFor } from './paths';
import { createResourceLoader, type RuntimeWorkspace } from './resource-loader';
import {
    buildSessionDisplayMessages,
    isDisplayPageBoundary,
    MAX_SESSION_MESSAGES,
    previousDisplayPageStart,
    resolveDisplayMessageIndex,
    type DisplayMessage,
    type DisplayMessages
} from './session-display';
import {
    adoptBranchedSession,
    createSessionManager,
    openSessionManager
} from './session-files';
import {
    createSessionGroup,
    deleteSessionGroup,
    getSessionMetadata,
    listSessionGroups,
    removeSessionMetadata,
    renameSessionGroup,
    setSessionMetadata,
    type SessionMetadata
} from './session-metadata';
import { SessionReader } from './session-reader';
import { TerminalManager } from './terminals';
import { defaultTerminalSettings, discoverTerminalProfiles } from './terminal-shells';
import { AgentSettings, EMPTY_SKILL_SELECTION } from './settings';
import { SkillService } from './skills';
import { SubagentService, SUBAGENT_ROLE_PROMPT, type SubagentConfiguration } from './subagents';
import { createQuestionTools } from './tools/question';
import { createReadLinkTool, READ_LINK } from './tools/read-link';
import { createSubagentTool, SUBAGENT } from './tools/subagent';
import { createWebfetchTool, WEBFETCH } from './tools/webfetch';

const FILE_TOOLS = ['read', 'bash', 'edit', 'write'] as const;
const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** The bundled host cannot read the SDK package.json, so the pinned version is reported here. */
const PI_CODING_AGENT_VERSION = '1.5.0';

type SessionRuntimeState = 'ready' | 'running' | 'error';
type QueueItemMode = 'steering' | 'followUp';

interface QueueItem {
    id: string;
    mode: QueueItemMode;
    text: string;
    images: ImageContent[];
}

interface RollbackMarkerData {
    targetId: string;
    restoreEntryId: string;
    draft: string;
}

interface SessionConfiguration {
    model?: SubagentConfiguration['model'];
    thinkingLevel?: ThinkingLevel;
    tools?: string[];
    systemPromptAppend?: string;
}

interface PendingQuestion {
    toolCallId: string;
    mode: QuestionMode;
    token?: string;
    questions: QuestionItem[];
    resolve?: (outcome: QuestionOutcome) => void;
    cleanup?: () => void;
}

interface AgentHandle {
    workspace: RuntimeWorkspace;
    systemPromptAppend: string;
    session: AgentSession;
    pendingQuestions: Map<string, PendingQuestion>;
    unsubscribe: () => void;
    queue: QueueItem[];
    rebuildingQueue: boolean;
    queueVersion: number;
    queueRevision: number;
    queueRebuildPromise?: Promise<void>;
    displayMessages?: DisplayMessages;
    runtimeState: SessionRuntimeState;
    statusRevision: number;
    updateRevision: number;
    pendingError?: string;
    errorMessage?: string;
    compactionStartedAt?: number;
    windowStart: number;
    windowLeafEntryId?: string;
    targetMessageId?: string;
}

function toAgentMessage(message: DisplayMessage): AgentMessage {
    return message as unknown as AgentMessage;
}

/** A session without a configured model reports the SDK placeholder provider; hide it. */
function modelForSnapshot(model: AgentSession['model']): { provider: string; id: string } | null {
    if (!model || model.provider === 'unknown' || model.id === 'unknown') {
        return null;
    }
    return { provider: model.provider, id: model.id };
}

function isCompletedAssistantOutput(message: { role: string; content?: unknown; stopReason?: string }): boolean {
    if (message.role !== 'assistant' || message.stopReason === 'pending') {
        return false;
    }
    if (typeof message.content === 'string') {
        return Boolean(message.content.trim());
    }
    return (
        Array.isArray(message.content) &&
        message.content.some(
            (block) =>
                block &&
                typeof block === 'object' &&
                'type' in block &&
                block.type === 'text' &&
                'text' in block &&
                typeof block.text === 'string' &&
                Boolean(block.text.trim())
        )
    );
}

function rollbackTargetEntryId(branch: ReturnType<SessionManager['getBranch']>, latestUserIndex: number): string | undefined {
    let latestMessageId: string | undefined;
    for (let index = branch.length - 1; index > latestUserIndex; index -= 1) {
        const entry = branch[index];
        if (entry.type !== 'message') {
            continue;
        }
        latestMessageId ??= entry.id;
        if (isCompletedAssistantOutput(entry.message)) {
            return entry.id;
        }
    }
    return latestMessageId;
}

function userMessageText(message: unknown): string {
    const content = typeof message === 'object' && message !== null && 'content' in message ? (message as { content?: unknown }).content : undefined;
    const text =
        typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content
                    .flatMap((block) =>
                        block && typeof block === 'object' && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
                            ? [block.text]
                            : []
                    )
                    .join('\n\n')
              : '';
    return text.split('\n\nAttached files:\n', 1)[0].trim();
}

function isRollbackMarkerData(data: unknown): data is RollbackMarkerData {
    return (
        typeof data === 'object' &&
        data !== null &&
        'targetId' in data &&
        typeof (data as { targetId?: unknown }).targetId === 'string' &&
        'restoreEntryId' in data &&
        typeof (data as { restoreEntryId?: unknown }).restoreEntryId === 'string' &&
        'draft' in data &&
        typeof (data as { draft?: unknown }).draft === 'string'
    );
}

/** The Ark Code agent runtime: sessions, models, resources, questions, and subagents. */
class AgentRuntimeImpl implements AgentRuntime {
    private readonly paths: AgentPaths;
    private readonly workspaceRegistry = new Map<string, RuntimeWorkspace>();
    private current: RuntimeWorkspace;
    private settings!: AgentSettings;
    private subagents!: SubagentService;
    private sessionReader!: SessionReader;
    private terminals: TerminalManager | undefined;
    private terminalSettings: TerminalSettings = defaultTerminalSettings();
    private authFlows!: AuthFlowService;
    private skillService!: SkillService;
    private extensionService!: ExtensionService;
    private skillSelection: SkillSelection = EMPTY_SKILL_SELECTION;
    private readonly handles = new Map<string, AgentHandle>();
    private readonly opening = new Map<string, Promise<AgentHandle>>();
    private readonly scheduledSnapshots = new Set<AgentHandle>();
    private lastStatusFrame = '';
    private disposed = false;
    private fakeModel: PiModel<Api> | undefined;

    constructor(private readonly options: AgentRuntimeOptions) {
        this.paths = new AgentPaths(options.workspace, options.home);
        this.current = this.registerWorkspace(options.workspace);
    }

    async initialize(): Promise<void> {
        await mkdir(this.paths.home, { recursive: true, mode: 0o700 });
        process.env.PI_CODING_AGENT_DIR = this.paths.agentDir;
        await this.paths.ensure();
        this.settings = await AgentSettings.create(this.paths);
        if (this.options.fake) {
            const faux = fauxProvider({
                provider: 'faux',
                models: [{ id: 'faux-model', name: 'Faux Model', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096 }]
            });
            faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage('Faux provider response. This session runs without a network provider.')));
            this.settings.models.registerNativeProvider(faux.provider);
            await this.settings.credentials.modify('faux', async () => ({ type: 'api_key', key: 'faux' }));
            this.fakeModel = faux.getModel();
        }
        this.skillSelection = (await this.settings.store.read()).skills;
        this.sessionReader = new SessionReader({
            resolveWorkspace: (workspaceId) => (workspaceId ? this.workspaceRegistry.get(workspaceId) : this.current),
            getOpenManager: (workspaceId, sessionId) => this.handles.get(this.keyById(workspaceId, sessionId))?.session.sessionManager,
            getContextWindow: (provider, model) => this.settings.getModelContextWindow(provider, model)
        });
        this.subagents = this.createSubagentService(this.paths);
        this.authFlows = new AuthFlowService(
            (providerId, interaction) => this.settings.loginSubscription(providerId, interaction),
            (flow) => this.emit({ type: 'auth', flow })
        );
        this.skillService = new SkillService(
            this.paths,
            async () => (await this.settings.store.read()).skills,
            (selection) => this.settings.store.saveSkillSelection(selection),
            () => this.reloadIdleSessions(),
            this.current.id
        );
        this.extensionService = new ExtensionService(
            this.paths,
            () => this.createExtensionsSource(),
            () => this.reloadIdleSessions()
        );
        await this.subagents.store.load();
        this.terminalSettings = await this.settings.getTerminalSettings().catch(() => defaultTerminalSettings());
        this.terminals = new TerminalManager({
            getSettings: () => this.terminalSettings,
            resolveWorkspace: workspaceId => (workspaceId ? this.workspaceRegistry.get(workspaceId)?.path : this.current.path) ?? this.current.path,
            onData: (terminalId, data, offset) => this.emit({ type: 'terminal', terminalId, event: 'data', data, offset }),
            onExit: (terminalId, exitCode) => this.emit({ type: 'terminal', terminalId, event: 'exit', exitCode }),
            onClosed: terminalId => this.emit({ type: 'terminal', terminalId, event: 'closed' })
        });
    }

    private registerWorkspace(path: string): RuntimeWorkspace {
        const resolved = path;
        const id = workspaceIdFor(resolved);
        const workspace: RuntimeWorkspace = { id, name: workspaceNameFor(resolved), path: resolved };
        this.workspaceRegistry.set(id, workspace);
        return workspace;
    }

    private key(workspace: RuntimeWorkspace, sessionId: string): string {
        return `${workspace.id}:${sessionId}`;
    }

    private keyById(workspaceId: string, sessionId: string): string {
        return `${workspaceId}:${sessionId}`;
    }

    private emit(frame: AgentsFrame): void {
        try {
            this.options.onFrame(frame);
        } catch {
            // A failing frame consumer must not break agent event handling.
        }
    }

    private pathsFor(workspace: RuntimeWorkspace): AgentPaths {
        return workspace.path === this.paths.workspacePath ? this.paths : new AgentPaths(workspace.path, this.paths.home);
    }

    async getState(): Promise<AgentsState> {
        return {
            runtime: {
                version: PI_CODING_AGENT_VERSION,
                home: this.paths.home,
                workspace: { ...this.current }
            },
            workspaces: [...this.workspaceRegistry.values()].map((workspace) => ({ ...workspace })),
            settings: await this.settings.getGlobal(),
            sessions: await this.listSessions(),
            groups: await listSessionGroups(this.pathsFor(this.current))
        };
    }

    async selectWorkspace(path: string): Promise<AgentsState> {
        const info = await stat(path).catch(() => undefined);
        if (!info?.isDirectory()) {
            throw new Error('Workspace path is not a directory');
        }
        this.current = this.registerWorkspace(path);
        await this.rebindWorkspaceServices();
        return this.getState();
    }

    /** Services that cache a workspace path are recreated when the active workspace changes. */
    private async rebindWorkspaceServices(): Promise<void> {
        if (this.subagents?.isBusy()) {
            throw new Error('Wait for subagent tasks to finish before switching workspace');
        }
        await this.closeHandlesOutside(this.current.id);
        this.lastStatusFrame = '';
        const paths = this.pathsFor(this.current);
        this.skillService = new SkillService(
            paths,
            async () => (await this.settings.store.read()).skills,
            (selection) => this.settings.store.saveSkillSelection(selection),
            () => this.reloadIdleSessions(),
            this.current.id
        );
        this.extensionService = new ExtensionService(
            paths,
            () => this.createExtensionsSource(),
            () => this.reloadIdleSessions()
        );
        if (this.subagents) {
            await this.subagents.dispose();
        }
        this.subagents = this.createSubagentService(paths);
        await this.subagents.store.load();
    }

    /** Sessions opened in another workspace are released; their files stay on disk. */
    private async closeHandlesOutside(workspaceId: string): Promise<void> {
        for (const [key, handle] of [...this.handles]) {
            if (handle.workspace.id === workspaceId) {
                continue;
            }
            if (!handle.session.isIdle) {
                await handle.session.abort().catch(() => undefined);
            }
            handle.unsubscribe();
            await this.shutdownSession(handle.session);
            handle.session.dispose();
            this.handles.delete(key);
        }
    }

    async listWorkspaceCandidates(): Promise<WorkspaceCandidate[]> {
        return [...this.workspaceRegistry.values()].map((workspace) => ({ name: workspace.name, path: workspace.path }));
    }

    async createWorkspace(path: string): Promise<AgentsState> {
        await mkdir(path, { recursive: true });
        this.current = this.registerWorkspace(path);
        await this.rebindWorkspaceServices();
        return this.getState();
    }

    async listSessions(): Promise<SessionInfo[]> {
        const paths = this.pathsFor(this.current);
        await paths.ensure();
        const listed = await SessionManager.list(paths.workspacePath, paths.sessionsDir);
        const metadata = await getSessionMetadata(paths);
        await this.subagents.store.load();
        // A session file is written before the first prompt, so the session can be reopened from
        // disk. Sessions without messages stay out of the list until the first prompt arrives.
        const started = listed.filter((info) => info.messageCount > 0);
        const sessions: SessionInfo[] = started.map((info) => ({
            id: info.id,
            cwd: info.cwd,
            ...(info.name ? { name: info.name } : {}),
            created: info.created.toISOString(),
            modified: info.modified.toISOString(),
            messageCount: info.messageCount,
            firstMessage: info.firstMessage,
            pinned: metadata[info.id]?.pinned ?? false,
            archived: metadata[info.id]?.archived ?? false,
            groups: metadata[info.id]?.groups ?? [],
            ...(this.subagents.store.state(info.id).origin ? { subagentOrigin: this.subagents.store.state(info.id).origin } : {})
        }));
        const known = new Set(sessions.map((session) => session.id));
        for (const handle of this.handles.values()) {
            if (handle.workspace.id !== this.current.id || known.has(handle.session.sessionId)) {
                continue;
            }
            const messages = this.snapshotMessages(handle);
            if (messages.length === 0) {
                continue;
            }
            const source = this.subagents.store.findTask(handle.session.sessionId);
            const firstUser = messages.find((message) => message.role === 'user');
            const header = handle.session.sessionManager.getHeader();
            sessions.push({
                id: handle.session.sessionId,
                cwd: handle.workspace.path,
                ...(handle.session.sessionName ? { name: handle.session.sessionName } : {}),
                created: header?.timestamp ?? new Date().toISOString(),
                modified: new Date().toISOString(),
                messageCount: messages.length,
                firstMessage: firstUser ? userMessageText(firstUser) : '',
                pinned: metadata[handle.session.sessionId]?.pinned ?? false,
                archived: metadata[handle.session.sessionId]?.archived ?? false,
                groups: metadata[handle.session.sessionId]?.groups ?? [],
                ...(source ? { subagentOrigin: this.subagents.store.state(handle.session.sessionId).origin } : {})
            });
        }
        return sessions.sort((left, right) => Number(right.pinned) - Number(left.pinned) || Date.parse(right.modified) - Date.parse(left.modified));
    }

    async listSessionGroups(): Promise<SessionGroup[]> {
        return listSessionGroups(this.pathsFor(this.current));
    }

    async createSessionGroup(name: string): Promise<SessionGroup> {
        return createSessionGroup(this.pathsFor(this.current), name);
    }

    async renameSessionGroup(id: string, name: string): Promise<SessionGroup> {
        return renameSessionGroup(this.pathsFor(this.current), id, name);
    }

    async deleteSessionGroup(id: string): Promise<void> {
        await deleteSessionGroup(this.pathsFor(this.current), id);
    }

    async setSessionPinned(id: string, pinned: boolean): Promise<SessionMetadataView> {
        return this.updateSessionMetadata(id, { pinned });
    }

    async setSessionArchived(id: string, archived: boolean): Promise<SessionMetadataView> {
        return this.updateSessionMetadata(id, { archived });
    }

    async setSessionGroups(id: string, groups: string[]): Promise<SessionMetadataView> {
        if (!Array.isArray(groups) || groups.some((group) => typeof group !== 'string')) {
            throw new Error('Session groups must be a list of group ids');
        }
        const known = new Set((await this.listSessionGroups()).map(group => group.id));
        const ids = [...new Set(groups.filter(group => group.trim()))];
        if (ids.some(group => !known.has(group))) {
            throw new Error('Unknown session group');
        }
        return this.updateSessionMetadata(id, { groups: ids });
    }

    private async updateSessionMetadata(
        id: string,
        patch: Partial<Pick<SessionMetadata, 'pinned' | 'archived' | 'groups'>>
    ): Promise<SessionMetadataView> {
        const paths = this.pathsFor(this.current);
        const handle = this.handles.get(this.key(this.current, id));
        await this.subagents.store.load();
        const known = handle ?? (await openSessionManager(paths, id)) ?? this.subagents.store.findTask(id);
        if (!known) {
            throw new Error('Unknown agent session');
        }
        const metadata = await setSessionMetadata(paths, id, patch);
        return {
            ...(handle?.session.sessionName ? { name: handle.session.sessionName } : {}),
            pinned: metadata.pinned,
            archived: metadata.archived,
            groups: [...metadata.groups]
        };
    }

    async createSession(): Promise<{ id: string }> {
        const paths = this.pathsFor(this.current);
        const id = randomUUID();
        const manager = await createSessionManager(paths, id);
        const handle = await this.instantiateSession(this.current, manager);
        this.sendSnapshot(handle);
        return { id };
    }

    async openSession(id: string, options: OpenSessionOptions | null = {}): Promise<AgentSnapshot> {
        options ??= {};
        const handle = await this.getOrOpen(id);
        if (options.leafEntryId !== undefined && !handle.session.sessionManager.getEntry(options.leafEntryId)) {
            throw new Error('Unknown session branch entry');
        }
        const messages = this.messagesForWindow(handle, options.leafEntryId);
        handle.windowLeafEntryId = options.leafEntryId;
        const targetIndex = resolveDisplayMessageIndex(messages, options.message);
        const defaultStart = previousDisplayPageStart(messages);
        const targetStart = targetIndex >= 0 ? previousDisplayPageStart(messages, targetIndex + 1) : defaultStart;
        const requestedStart = Number.isInteger(options.start) ? Math.max(0, Math.min(options.start!, messages.length)) : undefined;
        handle.windowStart = requestedStart ?? Math.min(defaultStart, targetStart);
        handle.targetMessageId = targetIndex >= 0 ? messages[targetIndex].messageId : undefined;
        const snapshot = this.snapshot(handle, messages);
        this.emit({ type: 'snapshot', sessionId: id, snapshot });
        return snapshot;
    }

    async closeSession(id: string): Promise<void> {
        const handle = this.handles.get(this.key(this.current, id));
        if (!handle) {
            return;
        }
        if (!handle.session.isIdle) {
            await handle.session.abort().catch(() => undefined);
        }
        this.handles.delete(this.key(this.current, id));
        handle.unsubscribe();
        await this.shutdownSession(handle.session);
        handle.session.dispose();
    }

    async renameSession(id: string, name: string): Promise<SessionMetadataView> {
        const trimmed = name.trim();
        if (!trimmed) {
            throw new Error('Session title is required');
        }
        const handle = await this.getOrOpen(id);
        handle.session.setSessionName(trimmed);
        const metadata = await getSessionMetadata(this.pathsFor(this.current));
        const current = metadata[id] ?? { pinned: false, archived: false, groups: [], updatedAt: new Date(0).toISOString() };
        return { name: trimmed, pinned: current.pinned, archived: current.archived, groups: [...current.groups] };
    }

    async deleteSession(id: string): Promise<void> {
        const paths = this.pathsFor(this.current);
        const handle = this.handles.get(this.key(this.current, id));
        handle?.session.clearQueue();
        await Promise.all([
            this.subagents.stop(this.current, id),
            handle && !handle.session.isIdle ? handle.session.abort().catch(() => undefined) : Promise.resolve()
        ]);
        await this.opening.get(this.key(this.current, id))?.catch(() => undefined);
        const file = SessionManager.findById(paths.workspacePath, id, paths.sessionsDir);
        if (!file && !handle && !this.subagents.store.findTask(id)) {
            throw new Error('Unknown agent session');
        }
        if (handle) {
            await this.settleQuestions(handle, 'deleted');
            this.handles.delete(this.key(this.current, id));
            handle.unsubscribe();
            await this.shutdownSession(handle.session);
            handle.session.dispose();
        }
        if (file) {
            await unlink(file).catch(() => undefined);
        }
        await rm(paths.attachmentDir(id), { recursive: true, force: true });
        await removeSessionMetadata(paths, id);
        await this.subagents.deleted(this.current, id);
        this.emit({ type: 'sessionDeleted', sessionId: id });
        this.emitStatus();
    }

    async clearSession(id: string): Promise<void> {
        const paths = this.pathsFor(this.current);
        const handle = await this.getOrOpen(id);
        const name = handle.session.sessionName;
        handle.session.clearQueue();
        await this.settleQuestions(handle, 'aborted');
        if (!handle.session.isIdle) {
            await handle.session.abort();
            await handle.session.waitForIdle();
        }
        const file = handle.session.sessionFile ?? SessionManager.findById(paths.workspacePath, id, paths.sessionsDir);
        this.handles.delete(this.key(this.current, id));
        handle.unsubscribe();
        await this.shutdownSession(handle.session);
        handle.session.dispose();
        if (file) {
            await unlink(file).catch(() => undefined);
        }
        const manager = await createSessionManager(paths, id);
        if (name) {
            manager.appendSessionInfo(name);
        }
        const fresh = await this.instantiateSession(this.current, manager);
        this.sendSnapshot(fresh);
    }

    async exportSession(id: string): Promise<{ filename: string; content: string }> {
        const handle = await this.getOrOpen(id);
        const manager = handle.session.sessionManager;
        const header = manager.getHeader();
        const entries = manager.getBranch();
        const content = [...(header ? [header] : []), ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
        return { filename: `${safeFileName(handle.session.sessionName ?? id, id)}.jsonl`, content };
    }

    async prompt(id: string, input: PromptInput): Promise<PromptAcceptance> {
        const handle = await this.getOrOpen(id);
        if (this.subagents.store.state(id).origin) {
            throw new Error('This subagent is managed by its parent. Send further tasks from the parent Session.');
        }
        this.assertInteractive(id);
        if (handle.session.sessionManager.getEntries().length >= MAX_SESSION_MESSAGES) {
            throw new Error(`Session message limit is ${MAX_SESSION_MESSAGES}`);
        }
        await this.settleQuestions(handle, 'user_prompt');
        const attachments = input.attachments ?? [];
        const saved = attachments.length ? await saveAttachments(this.pathsFor(handle.workspace), id, attachments) : [];
        const attachmentNote = saved.length ? `\n\nAttached files:\n${saved.map((attachment) => `- ${attachment.name}: ${attachment.path}`).join('\n')}` : '';
        const promptText = `${(input.text ?? '').trim() || (saved.length ? 'Review the attached files.' : '')}${attachmentNote}`;
        if (!promptText.trim()) {
            throw new Error('Prompt text is required');
        }
        const images = saved.flatMap((attachment) => (attachment.image ? [attachment.image] : []));
        let queued: PromptAcceptance['queued'];
        if (handle.session.isStreaming && !this.isExtensionCommand(handle, promptText)) {
            const item: QueueItem = { id: randomUUID(), mode: 'followUp', text: promptText, images };
            handle.queue.push(item);
            this.publishQueueState(handle);
            try {
                await handle.session.followUp(promptText, images);
                queued = 'followUp';
            } catch (error) {
                handle.queue = handle.queue.filter((candidate) => candidate.id !== item.id);
                this.publishQueueState(handle);
                throw error;
            }
        } else {
            try {
                await handle.session.prompt(promptText, { images });
            } catch (error) {
                if (handle.runtimeState !== 'error') {
                    this.setRuntimeStatus(handle, 'error', error instanceof Error ? error.message : 'Agent prompt failed');
                    handle.updateRevision += 1;
                    this.emitStatus();
                }
                throw error;
            }
        }
        return { accepted: true, ...(queued ? { queued } : {}), text: promptText, attachments: saved.length };
    }

    private isExtensionCommand(handle: AgentHandle, text: string): boolean {
        if (!text.startsWith('/')) {
            return false;
        }
        const spaceIndex = text.indexOf(' ');
        const name = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
        return Boolean(name && handle.session.extensionRunner.getCommand(name));
    }

    async abort(id: string): Promise<void> {
        const stopping = this.subagents.stop(this.current, id);
        if (this.subagents.store.findTask(id) && !this.handles.has(this.key(this.current, id))) {
            await stopping;
            return;
        }
        try {
            const handle = await this.getOrOpen(id);
            handle.session.clearQueue();
            await this.settleQuestions(handle, 'aborted');
            await Promise.all([stopping, handle.session.isIdle ? Promise.resolve() : handle.session.abort()]);
        } finally {
            await stopping;
        }
    }

    async compact(id: string): Promise<void> {
        const handle = await this.getOrOpen(id);
        this.assertInteractive(id);
        if (!handle.session.isIdle) {
            throw new Error('Stop the running task before compacting the context.');
        }
        if (handle.session.isCompacting) {
            throw new Error('This Session is already compacting.');
        }
        await handle.session.compact();
        handle.updateRevision += 1;
        this.scheduleSnapshot(handle);
        this.emitStatus();
    }

    async loadEarlier(id: string, start?: number): Promise<AgentSnapshot> {
        const handle = await this.getOrOpen(id);
        const messages = this.messagesForWindow(handle, handle.windowLeafEntryId);
        const currentStart = Math.max(0, Math.min(handle.windowStart, messages.length));
        handle.windowStart = Number.isInteger(start)
            ? Math.max(0, Math.min(start!, messages.length))
            : previousDisplayPageStart(messages, currentStart);
        const snapshot = this.snapshot(handle, messages);
        this.emit({ type: 'snapshot', sessionId: id, snapshot });
        return snapshot;
    }

    async updateQueue(id: string, itemId: string, change: QueueUpdate, operationId: string): Promise<QueueState> {
        if (change.direction && change.direction !== 'up' && change.direction !== 'down') {
            throw new Error('Unknown queue direction');
        }
        if (change.mode && change.mode !== 'steering' && change.mode !== 'followUp') {
            throw new Error('Unknown queue mode');
        }
        const handle = await this.getOrOpen(id);
        const index = handle.queue.findIndex((item) => item.id === itemId);
        if (index < 0) {
            throw new Error('Queued message is no longer available');
        }
        const item = handle.queue[index];
        if (change.mode && change.mode !== item.mode) {
            handle.queue.splice(index, 1);
            item.mode = change.mode;
            let insertAt = handle.queue.length;
            if (change.mode === 'steering') {
                insertAt = 0;
                for (let queuedIndex = handle.queue.length - 1; queuedIndex >= 0; queuedIndex -= 1) {
                    if (handle.queue[queuedIndex].mode === 'steering') {
                        insertAt = queuedIndex + 1;
                        break;
                    }
                }
            }
            handle.queue.splice(insertAt, 0, item);
        } else if (change.direction) {
            const siblings = handle.queue
                .map((queued, queuedIndex) => (queued.mode === item.mode ? queuedIndex : -1))
                .filter((queuedIndex) => queuedIndex >= 0);
            const siblingIndex = siblings.indexOf(index);
            const targetSibling = change.direction === 'up' ? siblingIndex - 1 : siblingIndex + 1;
            if (targetSibling < 0 || targetSibling >= siblings.length) {
                return this.queueState(handle, operationId);
            }
            const targetIndex = siblings[targetSibling];
            [handle.queue[index], handle.queue[targetIndex]] = [handle.queue[targetIndex], handle.queue[index]];
        } else {
            throw new Error('Provide a queue update');
        }
        this.queueMutation(handle, operationId);
        await this.rebuildQueue(handle);
        return this.queueState(handle, operationId);
    }

    async takeQueuedMessage(id: string, itemId: string, operationId: string): Promise<TakenQueuedMessage> {
        const handle = await this.getOrOpen(id);
        const index = handle.queue.findIndex((item) => item.id === itemId);
        if (index < 0) {
            throw new Error('Queued message is no longer available');
        }
        const [item] = handle.queue.splice(index, 1);
        this.queueMutation(handle, operationId);
        await this.rebuildQueue(handle);
        return { text: item.text, ...this.queueState(handle, operationId) };
    }

    async mergeFollowUps(id: string, operationId: string): Promise<QueueState> {
        const handle = await this.getOrOpen(id);
        const followUps = handle.queue.filter((item) => item.mode === 'followUp');
        if (followUps.length < 2) {
            return this.queueState(handle, operationId);
        }
        const firstFollowUpIndex = handle.queue.findIndex((item) => item.mode === 'followUp');
        const merged: QueueItem = {
            id: followUps[0].id,
            mode: 'followUp',
            text: followUps.map((item) => item.text).join('\n\n'),
            images: followUps.flatMap((item) => item.images)
        };
        handle.queue = handle.queue.filter((item) => item.mode !== 'followUp');
        handle.queue.splice(firstFollowUpIndex, 0, merged);
        this.queueMutation(handle, operationId);
        await this.rebuildQueue(handle);
        return this.queueState(handle, operationId);
    }

    async forkSession(id: string, entryId: string): Promise<{ id: string }> {
        const handle = await this.getOrOpen(id);
        const entry = handle.session.sessionManager.getEntry(entryId);
        if (entry?.type !== 'message' || entry.message.role !== 'assistant') {
            throw new Error('Fork target must be an assistant output');
        }
        if (!handle.session.sessionManager.getBranch().some((item) => item.id === entryId)) {
            throw new Error('Fork target is not on the active conversation');
        }
        const sourcePath = handle.session.sessionFile;
        if (!sourcePath) {
            throw new Error('Session storage is unavailable');
        }
        const paths = this.pathsFor(handle.workspace);
        const forkManager = SessionManager.open(sourcePath, paths.sessionsDir);
        const branchPath = forkManager.createBranchedSession(entryId);
        if (!branchPath) {
            throw new Error('Session storage is unavailable');
        }
        const branched = await adoptBranchedSession(paths, branchPath);
        const forked = await this.instantiateSession(handle.workspace, branched.manager);
        if (handle.session.sessionName) {
            forked.session.setSessionName(`${handle.session.sessionName} (fork)`);
        }
        return { id: forked.session.sessionId };
    }

    async rollbackSession(id: string, entryId: string): Promise<RollbackView> {
        const handle = await this.getOrOpen(id);
        this.assertInteractive(id);
        if (handle.pendingQuestions.size > 0) {
            await this.settleQuestions(handle, 'rollback');
            if (!handle.session.isIdle) {
                await handle.session.abort();
            }
            await handle.session.waitForIdle();
        }
        if (!handle.session.isIdle || handle.session.pendingMessageCount > 0) {
            throw new Error('Wait for the session and queue to finish before rolling back');
        }
        const manager = handle.session.sessionManager;
        if (this.rollbackState(handle)) {
            throw new Error('Restore the rolled back message or send a new message before another rollback');
        }
        const branch = manager.getBranch();
        let latestUserIndex = -1;
        for (let index = branch.length - 1; index >= 0; index -= 1) {
            const entry = branch[index];
            if (entry.type === 'message' && entry.message.role === 'user') {
                latestUserIndex = index;
                break;
            }
        }
        const latestAssistantId = rollbackTargetEntryId(branch, latestUserIndex);
        if (!latestAssistantId || (entryId && latestAssistantId !== entryId)) {
            throw new Error('Only the latest conversation message can be rolled back');
        }
        const latestUserEntry = branch[latestUserIndex];
        if (latestUserEntry.type !== 'message') {
            throw new Error('Latest user message is unavailable');
        }
        const restoreEntryId = manager.getLeafId();
        if (!restoreEntryId) {
            throw new Error('Rollback source is unavailable');
        }
        if (latestUserEntry.parentId) {
            const result = await handle.session.navigateTree(latestUserEntry.parentId, { summarize: false });
            if (result.cancelled) {
                throw new Error('Rollback was cancelled');
            }
        } else {
            manager.resetLeaf();
        }
        manager.appendCustomEntry('arkcode.rollback', {
            targetId: latestAssistantId,
            restoreEntryId,
            draft: userMessageText(latestUserEntry.message)
        } satisfies RollbackMarkerData);
        handle.session.refreshContext();
        handle.displayMessages = undefined;
        const rollback = this.rollbackState(handle)!;
        this.sendSnapshot(handle);
        return rollback;
    }

    async restoreRollback(id: string): Promise<void> {
        const handle = await this.getOrOpen(id);
        this.assertInteractive(id);
        if (!handle.session.isIdle || handle.session.pendingMessageCount > 0) {
            throw new Error('Wait for the session and queue to finish before restoring');
        }
        const rollback = this.rollbackState(handle);
        if (!rollback) {
            throw new Error('Rolled back message is no longer available to restore');
        }
        const result = await handle.session.navigateTree(rollback.restoreEntryId, { summarize: false });
        if (result.cancelled) {
            throw new Error('Restore was cancelled');
        }
        handle.session.sessionManager.appendCustomEntry('arkcode.rollback-restored', { rollbackId: rollback.id });
        handle.session.refreshContext();
        handle.displayMessages = undefined;
        this.sendSnapshot(handle);
    }

    async answerQuestion(id: string, toolCallId: string, answers: QuestionAnswer[]): Promise<void> {
        const handle = await this.getOrOpen(id);
        this.assertInteractive(id);
        const pending = handle.pendingQuestions.get(toolCallId);
        if (!pending) {
            throw new Error('This question is no longer open');
        }
        await this.closeQuestion(handle, pending, answeredOutcome(pending.questions, answers), true);
    }

    async dismissQuestion(id: string, toolCallId: string): Promise<void> {
        const handle = await this.getOrOpen(id);
        this.assertInteractive(id);
        const pending = handle.pendingQuestions.get(toolCallId);
        if (!pending) {
            throw new Error('This question is no longer open');
        }
        await this.closeQuestion(handle, pending, unansweredOutcome('dismissed'), true);
    }

    async setModel(id: string, provider: string, model: string): Promise<AgentSnapshot> {
        const handle = await this.getOrOpen(id);
        this.assertInteractive(id);
        await handle.session.setModel(await this.settings.resolveModel(provider, model));
        return this.snapshotView(handle);
    }

    async setThinkingLevel(id: string, level: string): Promise<AgentSnapshot> {
        if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
            throw new Error('Invalid thinking level');
        }
        const handle = await this.getOrOpen(id);
        this.assertInteractive(id);
        handle.session.setThinkingLevel(level as ThinkingLevel);
        return this.snapshotView(handle);
    }

    async listModels(providerId?: string): Promise<{ models: ModelOption[]; sessionModels: SessionModelOption[] }> {
        const settings = await this.settings.store.read();
        const provider = providerId?.trim() || settings.provider;
        const models = provider && this.settings.models.getProvider(provider) ? this.settings.getModels(provider) : [];
        return { models, sessionModels: await this.settings.getSessionModels() };
    }

    async refreshModels(input: ModelRefreshInput = {}): Promise<ModelRefreshResult> {
        const providerId = input.providerId?.trim();
        const errors = new Map<string, Error>();
        // Reload models.json without filtering: the filtered refresh only recomposes the listed
        // providers, so it cannot add a provider that was just written to models.json or drop one
        // that was removed. Read the local catalog first, then refresh the selected remote catalog.
        const local = await this.settings.models.refresh({ allowNetwork: false });
        for (const [id, error] of local.errors) {
            if (!providerId || id === providerId) {
                errors.set(id, error);
            }
        }
        if (input.allowNetwork !== false) {
            const remote = await this.settings.models.refresh({
                allowNetwork: true,
                force: input.force,
                ...(providerId ? { providers: [providerId] } : {})
            });
            for (const [id, error] of remote.errors) {
                if (!providerId || id === providerId) {
                    errors.set(id, error);
                }
            }
        }
        return {
            errors: [...errors].map(([id, error]) => ({ providerId: id, message: error.message }))
        };
    }

    async getModelPreferences(): Promise<ModelPreferences> {
        return this.settings.getModelPreferences();
    }

    async saveModelPreferences(input: ModelPreferencesInput): Promise<ModelPreferences> {
        return this.settings.saveModelPreferences(input);
    }

    async saveSettings(input: GlobalSettingsInput): Promise<GlobalSettings> {
        return this.settings.saveGlobal(input);
    }

    async loginProvider(providerId: string, apiKey?: string): Promise<GlobalSettings> {
        if (apiKey?.trim()) {
            await this.settings.loginApiKey(providerId, apiKey);
            return this.settings.getGlobal();
        }
        const provider = this.settings.models.getProvider(providerId);
        if (!provider?.auth.oauth?.isSubscription) {
            throw new Error('Provider does not support subscription login');
        }
        this.authFlows.start(providerId);
        return this.settings.getGlobal();
    }

    async respondToAuthPrompt(flowId: string, promptId: string, value: string): Promise<SubscriptionAuthFlow> {
        return this.authFlows.answer(flowId, promptId, value);
    }

    async cancelProviderLogin(flowId: string): Promise<void> {
        this.authFlows.cancel(flowId);
    }

    async logoutProvider(providerId: string): Promise<GlobalSettings> {
        await this.settings.logout(providerId);
        return this.settings.getGlobal();
    }

    async listSkills(): Promise<SkillsResponse> {
        return this.skillService.list();
    }

    async saveSkillSelection(selection: SkillSelection): Promise<SkillsResponse> {
        const saved = await this.skillService.save(selection);
        this.skillSelection = saved.selection;
        return this.skillService.list(saved.selection);
    }

    async reloadSkills(): Promise<{ reloaded: number }> {
        return { reloaded: await this.skillService.reloadIdleSessions() };
    }

    async listMcpServers(): Promise<McpServersResponse> {
        return listMcpServers(this.pathsFor(this.current));
    }

    async setMcpEnabled(name: string, enabled: boolean): Promise<{ ok: true }> {
        await setMcpEnabled(this.pathsFor(this.current), name, enabled);
        await this.reloadIdleSessions();
        return { ok: true };
    }

    async listExtensions(): Promise<ExtensionsResponse> {
        return this.extensionService.list();
    }

    async reloadExtensions(): Promise<{ reloaded: number }> {
        return { reloaded: await this.extensionService.reloadIdleSessions() };
    }

    async resolveFileLinks(paths: string[], basePath?: string): Promise<{ links: FileLink[] }> {
        return resolveFileLinks(this.current.path, paths, basePath ?? '');
    }

    async searchWorkspaceFiles(query: string): Promise<FileSearchEntry[]> {
        const term = query.trim().toLowerCase();
        if (!term) {
            return [];
        }
        const root = this.current.path;
        const ignored = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.arkcode', '.pi']);
        const matches: FileSearchEntry[] = [];
        let scanned = 0;
        const walk = async (directory: string, relativeDirectory: string, depth: number): Promise<void> => {
            if (depth > 8 || matches.length >= 100 || scanned >= 20000) {
                return;
            }
            let entries;
            try {
                entries = await readdir(directory, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                if (matches.length >= 100 || scanned >= 20000) {
                    return;
                }
                if (entry.isSymbolicLink()) {
                    continue;
                }
                const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    if (!ignored.has(entry.name)) {
                        await walk(join(directory, entry.name), relativePath, depth + 1);
                    }
                    continue;
                }
                scanned += 1;
                const lower = relativePath.toLowerCase();
                const name = entry.name.toLowerCase();
                if (!lower.includes(term)) {
                    continue;
                }
                const score = name === term ? 100 : name.startsWith(term) ? 80 : name.includes(term) ? 60 : 40;
                matches.push({ path: relativePath, score });
            }
        };
        await walk(root, '', 0);
        return matches.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
    }

    async openExternal(url: string): Promise<void> {
        await openExternalUrl(url);
    }

    private terminalsOf(): TerminalManager {
        if (!this.terminals) {
            throw new Error('The agents host is not ready for terminals.');
        }
        return this.terminals;
    }

    async listTerminals(): Promise<TerminalInfo[]> {
        return this.terminalsOf().list(this.current.id);
    }

    async createTerminal(dimensions?: TerminalDimensions): Promise<TerminalInfo> {
        return this.terminalsOf().create(this.current.id, dimensions ?? {});
    }

    async attachTerminal(id: string, offset?: number): Promise<TerminalSnapshot> {
        return this.terminalsOf().attach(this.current.id, id, offset ?? 0);
    }

    async writeTerminal(id: string, data: string): Promise<void> {
        if (typeof data !== 'string') {
            throw new Error('Terminal input must be a string.');
        }
        this.terminalsOf().write(this.current.id, id, data);
    }

    async resizeTerminal(id: string, cols: number, rows: number): Promise<TerminalInfo> {
        return this.terminalsOf().resize(this.current.id, id, cols, rows);
    }

    async closeTerminal(id: string): Promise<void> {
        this.terminalsOf().close(this.current.id, id);
    }

    async getTerminalSettings(): Promise<TerminalSettingsResponse> {
        return { settings: this.terminalSettings, profiles: discoverTerminalProfiles(), platform: process.platform };
    }

    async saveTerminalSettings(settings: TerminalSettings): Promise<TerminalSettingsResponse> {
        this.terminalSettings = await this.settings.saveTerminalSettings(settings);
        return this.getTerminalSettings();
    }

    async dispose(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.terminals?.dispose();
        this.authFlows?.cancelAll();
        await this.subagents?.dispose().catch(() => undefined);
        await Promise.allSettled([...this.opening.values()]);
        await Promise.all(
            [...this.handles.values()].map(async (handle) => {
                handle.unsubscribe();
                if (!handle.session.isIdle) {
                    await handle.session.abort().catch(() => undefined);
                }
                await this.shutdownSession(handle.session);
                handle.session.dispose();
            })
        );
        this.handles.clear();
    }

    private createSubagentService(paths: AgentPaths): SubagentService {
        return new SubagentService(
            paths,
            this.sessionReader,
            (workspace, manager, configuration) => this.createSessionForWorkspace(workspace, manager, configuration),
            (_workspace, run) => this.publishSubagentState(run),
            (workspace, sessionId) => this.openHandleForWorkspace(workspace, sessionId).then((handle) => handle.session)
        );
    }

    private async createExtensionsSource(): Promise<ExtensionsSource> {
        const settings = await this.settings.store.read();
        return createResourceLoader({
            paths: this.pathsFor(this.current),
            settings: this.settings,
            workspace: this.current,
            systemPromptAppend: settings.agent.systemPrompt.append,
            skillSelection: () => this.skillSelection
        });
    }

    private async openHandleForWorkspace(workspace: RuntimeWorkspace, sessionId: string): Promise<AgentHandle> {
        const key = this.key(workspace, sessionId);
        const cached = this.handles.get(key);
        if (cached) {
            return cached;
        }
        const opening = this.opening.get(key);
        if (opening) {
            return opening;
        }
        const operation = this.openHandleOnce(workspace, sessionId);
        this.opening.set(key, operation);
        try {
            return await operation;
        } finally {
            if (this.opening.get(key) === operation) {
                this.opening.delete(key);
            }
        }
    }

    private async openHandleOnce(workspace: RuntimeWorkspace, sessionId: string): Promise<AgentHandle> {
        const paths = this.pathsFor(workspace);
        const manager = await openSessionManager(paths, sessionId);
        if (manager) {
            return this.instantiateSession(workspace, manager);
        }
        await this.subagents.store.load();
        const source = this.subagents.store.findTask(sessionId);
        if (!source || source.task.deleted) {
            throw new Error('Unknown agent session');
        }
        const created = await createSessionManager(paths, sessionId);
        created.appendCustomEntry('arkcode.subagent-origin', { runId: source.run.id, parentSessionId: source.run.parentSessionId });
        created.appendSessionInfo(source.task.title);
        const saved = source.task.configuration ?? source.run;
        let model: SubagentConfiguration['model'] | undefined;
        try {
            model = await this.settings.resolveModel(saved.model.provider, saved.model.id);
        } catch {
            model = undefined;
        }
        return this.instantiateSession(workspace, created, {
            ...(model ? { model } : {}),
            thinkingLevel: saved.thinkingLevel as ThinkingLevel,
            tools: saved.tools,
            systemPromptAppend: saved.systemPromptAppend
        });
    }

    private async createSessionForWorkspace(
        workspace: RuntimeWorkspace,
        manager: SessionManager,
        configuration?: SubagentConfiguration
    ): Promise<AgentSession> {
        const handle = await this.instantiateSession(workspace, manager, configuration);
        return handle.session;
    }

    private getOrOpen(sessionId: string): Promise<AgentHandle> {
        return this.openHandleForWorkspace(this.current, sessionId);
    }

    private async instantiateSession(
        workspace: RuntimeWorkspace,
        manager: SessionManager,
        configuration?: SessionConfiguration
    ): Promise<AgentHandle> {
        await this.subagents.store.load();
        const paths = this.pathsFor(workspace);
        const origin = this.subagents.store.findTask(manager.getSessionId());
        const settings = await this.settings.store.read();
        const childConfiguration = origin?.task.configuration ?? origin?.run;
        const systemPromptAppend = configuration?.systemPromptAppend ?? childConfiguration?.systemPromptAppend ?? settings.agent.systemPrompt.append;
        const resourceLoader = await createResourceLoader({
            paths,
            settings: this.settings,
            workspace,
            systemPromptAppend: origin ? `${systemPromptAppend}\n\n${SUBAGENT_ROLE_PROMPT}` : systemPromptAppend,
            skillSelection: () => this.skillSelection
        });
        const settingsManager = await this.settings.applyBehaviorSettings(workspace.path);
        const modelConfiguration = await this.settings.getSessionModelConfiguration();
        const hasExistingSession = manager.buildSessionContext().messages.length > 0;
        this.healDanglingQuestions(manager);
        const askQuestion = (toolCallId: string, questions: QuestionItem[], signal?: AbortSignal) => {
            const handle = this.handles.get(this.key(workspace, manager.getSessionId()));
            if (!handle) {
                throw new Error('The Session is not available for questions');
            }
            return this.askQuestion(handle, toolCallId, questions, signal);
        };
        const askBackgroundQuestion = (toolCallId: string, questions: QuestionItem[]) => {
            const handle = this.handles.get(this.key(workspace, manager.getSessionId()));
            if (!handle) {
                throw new Error('The Session is not available for questions');
            }
            return this.askBackgroundQuestion(handle, toolCallId, questions);
        };
        const questionTools = origin ? [] : createQuestionTools(askQuestion, askBackgroundQuestion);
        const extensionTools = extensionToolNames(resourceLoader);
        const activeTools = [
            ...new Set([
                ...FILE_TOOLS,
                READ_LINK,
                WEBFETCH,
                ...(!origin ? [SUBAGENT, ...QUESTION_TOOLS] : []),
                ...extensionTools
            ])
        ];
        const tools = [...activeTools, 'codemode'];
        const customTools = [
            createReadLinkTool(this.sessionReader),
            createWebfetchTool(),
            ...(!origin ? [this.subagentTool(workspace, manager.getSessionId())] : []),
            ...questionTools
        ];
        const { session, modelFallbackMessage } = await createAgentSession({
            cwd: workspace.path,
            agentDir: paths.agentDir,
            modelRuntime: this.settings.models,
            ...(this.fakeModel ? { model: this.fakeModel, thinkingLevel: 'off' as const } : configuration?.model ? { model: configuration.model } : {}),
            ...(configuration?.thinkingLevel ? { thinkingLevel: configuration.thinkingLevel } : {}),
            ...(!this.fakeModel && !configuration?.model && !hasExistingSession && modelConfiguration.model ? { model: modelConfiguration.model } : {}),
            tools,
            customTools,
            resourceLoader,
            sessionManager: manager,
            settingsManager,
            scopedModels: this.fakeModel ? [] : modelConfiguration.scopedModels
        });
        session.setActiveToolsByName(activeTools);
        await session.bindExtensions({});
        const handle: AgentHandle = {
            workspace,
            systemPromptAppend,
            session,
            pendingQuestions: new Map(),
            unsubscribe: () => undefined,
            queue: [
                ...session.getSteeringMessages().map((text) => ({ id: randomUUID(), mode: 'steering' as const, text, images: [] })),
                ...session.getFollowUpMessages().map((text) => ({ id: randomUUID(), mode: 'followUp' as const, text, images: [] }))
            ],
            rebuildingQueue: false,
            queueVersion: 0,
            queueRevision: 0,
            runtimeState: 'ready',
            statusRevision: 0,
            updateRevision: 0,
            windowStart: 0
        };
        handle.unsubscribe = session.subscribe((event) => this.onEvent(handle, event));
        this.handles.set(this.key(workspace, session.sessionId), handle);
        if (modelFallbackMessage) {
            this.emit({ type: 'notice', sessionId: session.sessionId, message: modelFallbackMessage });
        }
        this.emitStatus();
        return handle;
    }

    private subagentTool(workspace: RuntimeWorkspace, sessionId: string) {
        return createSubagentTool(async (toolCallId, tasks, signal, onUpdate) => {
            const handle = this.handles.get(this.key(workspace, sessionId));
            if (!handle?.session.model) {
                throw new Error('A parent Session model is required for delegation');
            }
            if (this.subagents.store.state(sessionId).origin) {
                throw new Error('Delegate tasks from the parent Session');
            }
            const configuration: SubagentConfiguration = {
                model: handle.session.model,
                thinkingLevel: handle.session.thinkingLevel,
                tools: handle.session
                    .getActiveToolNames()
                    .filter((name) => name !== SUBAGENT && !QUESTION_TOOLS.includes(name as (typeof QUESTION_TOOLS)[number])),
                systemPromptAppend: handle.systemPromptAppend
            };
            return this.subagents.run(workspace, handle.session, configuration, toolCallId, tasks, signal, onUpdate);
        });
    }

    private publishSubagentState(run: SubagentRun): void {
        const sessionIds = new Set<string>([run.parentSessionId, ...run.tasks.map((task) => task.sessionId)]);
        for (const sessionId of sessionIds) {
            const handle = this.handles.get(this.key(this.current, sessionId));
            if (!handle) {
                continue;
            }
            this.emit({ type: 'subagents', sessionId, state: this.subagents.store.state(sessionId) });
        }
    }

    private onEvent(handle: AgentHandle, event: AgentSessionEvent): void {
        if (event.type === 'queue_update') {
            if (handle.rebuildingQueue) {
                return;
            }
            this.syncQueue(handle, event.steering, event.followUp);
            this.publishQueueState(handle);
            return;
        }
        if (event.type === 'compaction_start') {
            handle.compactionStartedAt = performance.now();
        } else if (event.type === 'compaction_end') {
            const startedAt = handle.compactionStartedAt;
            handle.compactionStartedAt = undefined;
            if (event.result && !event.aborted && startedAt !== undefined) {
                const entry = [...handle.session.sessionManager.getBranch()].reverse().find((item) => item.type === 'compaction');
                if (entry?.type === 'compaction' && entry.summary === event.result.summary) {
                    handle.session.sessionManager.appendCustomEntry(COMPACTION_TIMING_TYPE, {
                        compactionEntryId: entry.id,
                        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
                        reason: event.reason
                    } satisfies CompactionTiming);
                }
            }
        }
        if (event.type === 'agent_start') {
            handle.pendingError = undefined;
            this.setRuntimeStatus(handle, 'running');
        } else if (event.type === 'agent_end' && !event.willRetry) {
            const assistant = [...event.messages].reverse().find((message) => message.role === 'assistant') as
                | (typeof event.messages)[number] & { stopReason?: string; errorMessage?: string }
                | undefined;
            handle.pendingError = assistant?.stopReason === 'error' ? assistant.errorMessage || 'Agent response failed' : undefined;
        } else if (event.type === 'auto_retry_end' && !event.success) {
            handle.pendingError = event.finalError || 'Agent retry failed';
        } else if (event.type === 'agent_settled') {
            const errorMessage = event.aborted ? undefined : handle.pendingError;
            if (!event.aborted) {
                handle.updateRevision += 1;
            }
            this.setRuntimeStatus(handle, errorMessage ? 'error' : 'ready', errorMessage);
            handle.pendingError = undefined;
        }
        handle.displayMessages = undefined;
        this.emit({ type: 'event', sessionId: handle.session.sessionId, event });
        if (
            event.type === 'message_end' ||
            event.type === 'agent_settled' ||
            event.type === 'compaction_end' ||
            event.type === 'session_info_changed' ||
            event.type === 'thinking_level_changed'
        ) {
            this.scheduleSnapshot(handle);
        }
        this.emitStatus();
    }

    private setRuntimeStatus(handle: AgentHandle, state: SessionRuntimeState, errorMessage?: string): void {
        if (handle.runtimeState === state && handle.errorMessage === errorMessage) {
            return;
        }
        handle.runtimeState = state;
        handle.errorMessage = errorMessage;
        handle.statusRevision += 1;
    }

    private scheduleSnapshot(handle: AgentHandle): void {
        if (this.scheduledSnapshots.has(handle)) {
            return;
        }
        this.scheduledSnapshots.add(handle);
        setTimeout(() => {
            this.scheduledSnapshots.delete(handle);
            if (!this.disposed && this.handles.get(this.key(handle.workspace, handle.session.sessionId)) === handle) {
                this.sendSnapshot(handle);
            }
        }, 0);
    }

    private syncQueue(handle: AgentHandle, steering: readonly string[], followUp: readonly string[]): void {
        const remaining = [...handle.queue];
        const take = (mode: QueueItemMode, text: string): QueueItem => {
            const index = remaining.findIndex((item) => item.mode === mode && item.text === text);
            if (index >= 0) {
                return remaining.splice(index, 1)[0];
            }
            return { id: randomUUID(), mode, text, images: [] };
        };
        handle.queue = [...steering.map((text) => take('steering', text)), ...followUp.map((text) => take('followUp', text))];
    }

    private queueState(handle: AgentHandle, confirmedOperationId?: string): QueueState {
        return {
            queue: handle.queue.map(({ id, mode, text }) => ({ id, mode, text })),
            queueRevision: handle.queueRevision,
            ...(confirmedOperationId ? { confirmedOperationId } : {})
        };
    }

    private publishQueueState(handle: AgentHandle, confirmedOperationId?: string): void {
        handle.queueRevision += 1;
        const state = this.queueState(handle, confirmedOperationId);
        this.emit({ type: 'queue', sessionId: handle.session.sessionId, queue: state.queue, queueRevision: state.queueRevision });
    }

    private queueMutation(handle: AgentHandle, operationId?: string): void {
        handle.queueVersion += 1;
        this.publishQueueState(handle, operationId);
    }

    private rebuildQueue(handle: AgentHandle): Promise<void> {
        if (!handle.queueRebuildPromise) {
            handle.queueRebuildPromise = this.runQueueRebuild(handle).finally(() => {
                handle.queueRebuildPromise = undefined;
            });
        }
        return handle.queueRebuildPromise;
    }

    private async runQueueRebuild(handle: AgentHandle): Promise<void> {
        handle.rebuildingQueue = true;
        try {
            while (true) {
                const version = handle.queueVersion;
                const queue = [...handle.queue];
                try {
                    handle.session.clearQueue();
                    for (const item of queue.filter((queued) => queued.mode === 'steering')) {
                        await handle.session.steer(item.text, item.images);
                    }
                    for (const item of queue.filter((queued) => queued.mode === 'followUp')) {
                        await handle.session.followUp(item.text, item.images);
                    }
                } catch (error) {
                    this.syncQueue(handle, handle.session.getSteeringMessages(), handle.session.getFollowUpMessages());
                    this.publishQueueState(handle);
                    throw error;
                }
                if (version !== handle.queueVersion) {
                    continue;
                }
                this.syncQueue(handle, handle.session.getSteeringMessages(), handle.session.getFollowUpMessages());
                this.publishQueueState(handle);
                return;
            }
        } finally {
            handle.rebuildingQueue = false;
        }
    }

    private rollbackState(handle: AgentHandle): (RollbackMarkerData & { id: string }) | undefined {
        const leaf = handle.session.sessionManager.getLeafEntry();
        return leaf?.type === 'custom' && leaf.customType === 'arkcode.rollback' && isRollbackMarkerData(leaf.data)
            ? { id: leaf.id, ...leaf.data }
            : undefined;
    }

    private rollbackEntryId(handle: AgentHandle): string | undefined {
        if (!handle.session.isIdle || handle.session.pendingMessageCount > 0 || this.rollbackState(handle)) {
            return undefined;
        }
        const manager = handle.session.sessionManager;
        const branch = manager.getBranch();
        let latestUserIndex = -1;
        for (let index = branch.length - 1; index >= 0; index -= 1) {
            const entry = branch[index];
            if (entry.type === 'message' && entry.message.role === 'user') {
                latestUserIndex = index;
                break;
            }
        }
        if (latestUserIndex < 0) {
            return undefined;
        }
        return rollbackTargetEntryId(branch, latestUserIndex);
    }

    private snapshotMessages(handle: AgentHandle): DisplayMessages {
        handle.displayMessages ??= buildSessionDisplayMessages(handle.session.sessionManager, (provider, model) =>
            this.settings.getModelContextWindow(provider, model)
        );
        return handle.displayMessages;
    }

    private messagesForWindow(handle: AgentHandle, leafEntryId?: string): DisplayMessages {
        return leafEntryId ? buildSessionDisplayMessages(handle.session.sessionManager, (provider, model) => this.settings.getModelContextWindow(provider, model), leafEntryId) : this.snapshotMessages(handle);
    }

    private snapshot(handle: AgentHandle, providedMessages?: DisplayMessages): AgentSnapshot {
        const messages = providedMessages ?? this.messagesForWindow(handle, handle.windowLeafEntryId);
        const viewingBranch = Boolean(handle.windowLeafEntryId);
        let start = Math.max(0, handle.windowStart);
        if (start >= messages.length && messages.length > 0) {
            start = previousDisplayPageStart(messages);
        }
        if (start > 0 && !isDisplayPageBoundary(messages[start])) {
            start = previousDisplayPageStart(messages, start);
        }
        const stats = handle.session.getSessionStats();
        return {
            id: handle.session.sessionId,
            ...(handle.session.sessionName ? { name: handle.session.sessionName } : {}),
            messages: messages.slice(start).map(toAgentMessage),
            messageNumberOffset: start,
            totalDisplayMessages: messages.length,
            ...(handle.targetMessageId ? { targetMessageId: handle.targetMessageId } : {}),
            hasEarlierMessages: start > 0,
            isStreaming: viewingBranch ? false : handle.session.isStreaming,
            isIdle: viewingBranch ? true : handle.session.isIdle,
            ...(handle.windowLeafEntryId ? { leafEntryId: handle.windowLeafEntryId } : {}),
            subagents: this.subagents.store.state(handle.session.sessionId),
            model: modelForSnapshot(handle.session.model),
            thinkingLevel: handle.session.thinkingLevel,
            availableThinkingLevels: handle.session.getAvailableThinkingLevels(),
            queue: handle.queue.map(({ id, mode, text }) => ({ id, mode, text })),
            questions: deriveQuestionGroups(messages),
            waitingForAnswer: viewingBranch ? false : handle.pendingQuestions.size > 0,
            queueRevision: handle.queueRevision,
            ...(viewingBranch || this.subagents.store.state(handle.session.sessionId).managed
                ? {}
                : { rollbackEntryId: this.rollbackEntryId(handle) }),
            ...(viewingBranch ? {} : { rollback: this.rollbackState(handle) }),
            stats: {
                userMessages: stats.userMessages,
                assistantMessages: stats.assistantMessages,
                toolCalls: stats.toolCalls,
                totalMessages: stats.totalMessages,
                tokens: { ...stats.tokens },
                cost: stats.cost,
                ...(stats.contextUsage ? { contextUsage: { ...stats.contextUsage } } : {})
            }
        };
    }

    private snapshotView(handle: AgentHandle, messages?: DisplayMessages): AgentSnapshot {
        const snapshot = this.snapshot(handle, messages);
        this.emit({ type: 'snapshot', sessionId: handle.session.sessionId, snapshot });
        return snapshot;
    }

    private sendSnapshot(handle: AgentHandle, messages?: DisplayMessages): void {
        this.emit({ type: 'snapshot', sessionId: handle.session.sessionId, snapshot: this.snapshot(handle, messages) });
    }

    private emitStatus(): void {
        const sessions: SessionRuntimeStatus[] = [];
        for (const handle of this.handles.values()) {
            if (handle.workspace.id !== this.current.id) {
                continue;
            }
            sessions.push({
                id: handle.session.sessionId,
                state: handle.runtimeState,
                ...(handle.pendingQuestions.size > 0 ? { waitingForAnswer: true } : {}),
                statusRevision: handle.statusRevision,
                updateRevision: handle.updateRevision,
                ...(handle.errorMessage ? { errorMessage: handle.errorMessage } : {})
            });
        }
        const signature = `${this.current.id}|${sessions
            .map((session) => `${session.id}:${session.state}:${session.statusRevision}:${session.updateRevision}:${session.waitingForAnswer ? 1 : 0}:${session.errorMessage ?? ''}`)
            .join('|')}`;
        if (signature === this.lastStatusFrame) {
            return;
        }
        this.lastStatusFrame = signature;
        this.emit({ type: 'status', sessions });
    }

    private assertInteractive(sessionId: string): void {
        if (this.subagents.store.state(sessionId).managed) {
            throw new Error('This subagent is managed by its parent. Stop it or wait for completion before continuing the Session.');
        }
    }

    private async reloadIdleSessions(): Promise<number> {
        const idle = [...this.handles.values()].filter((handle) => handle.runtimeState !== 'running');
        const results = await Promise.allSettled(idle.map((handle) => handle.session.reload()));
        let reloaded = 0;
        results.forEach((result, index) => {
            const handle = idle[index];
            if (result.status === 'fulfilled') {
                reloaded += 1;
                handle.displayMessages = undefined;
                this.sendSnapshot(handle);
            } else {
                this.setRuntimeStatus(handle, 'error', result.reason instanceof Error ? result.reason.message : 'Session reload failed');
            }
        });
        this.emitStatus();
        return reloaded;
    }

    private healDanglingQuestions(manager: SessionManager): void {
        const calls = new Map<string, string>();
        const results = new Set<string>();
        for (const entry of manager.getBranch()) {
            if (entry.type !== 'message') {
                continue;
            }
            const message = entry.message as { role?: string; content?: unknown; toolCallId?: string };
            if (message.role === 'assistant' && Array.isArray(message.content)) {
                for (const block of message.content as Array<{ type?: string; id?: string; name?: string }>) {
                    if (block?.type !== 'toolCall' || typeof block.id !== 'string' || typeof block.name !== 'string') {
                        continue;
                    }
                    if (QUESTION_TOOLS.includes(block.name as (typeof QUESTION_TOOLS)[number])) {
                        calls.set(block.id, block.name);
                    }
                }
            }
            if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
                results.add(message.toolCallId);
            }
        }
        for (const [toolCallId, toolName] of calls) {
            if (results.has(toolCallId)) {
                continue;
            }
            manager.appendMessage({
                role: 'toolResult',
                toolCallId,
                toolName,
                content: [{ type: 'text' as const, text: JSON.stringify({ status: 'unanswered', reason: 'aborted', answers: [] }) }],
                isError: false,
                timestamp: Date.now()
            });
        }
    }

    private async closeQuestion(handle: AgentHandle, pending: PendingQuestion, outcome: QuestionOutcome, triggerTurn: boolean): Promise<void> {
        if (pending.mode === 'blocking') {
            this.finishQuestion(handle, pending, outcome);
            return;
        }
        handle.pendingQuestions.delete(pending.toolCallId);
        pending.cleanup?.();
        this.emitStatus();
        await this.sendQuestionOutcomeMessage(handle, pending, outcome, triggerTurn);
    }

    private async askQuestion(handle: AgentHandle, toolCallId: string, questions: QuestionItem[], signal?: AbortSignal): Promise<QuestionOutcome> {
        const normalized = normalizeQuestions({ questions });
        if (normalized.length === 0) {
            throw new Error('A question group needs at least one question with options');
        }
        await this.settleQuestions(handle, 'superseded', (pending) => pending.mode === 'background');
        return await new Promise<QuestionOutcome>((resolve) => {
            const pending: PendingQuestion = { toolCallId, mode: 'blocking', questions: normalized, resolve };
            handle.pendingQuestions.set(toolCallId, pending);
            this.emit({ type: 'questions', sessionId: handle.session.sessionId, questions: this.questionGroups(handle) });
            this.emitStatus();
            if (!signal) {
                return;
            }
            const abort = () => this.finishQuestion(handle, pending, unansweredOutcome('aborted'));
            if (signal.aborted) {
                abort();
                return;
            }
            signal.addEventListener('abort', abort, { once: true });
            pending.cleanup = () => signal.removeEventListener('abort', abort);
        });
    }

    private async askBackgroundQuestion(handle: AgentHandle, toolCallId: string, questions: QuestionItem[]): Promise<{ token: string }> {
        const normalized = normalizeQuestions({ questions });
        if (normalized.length === 0) {
            throw new Error('A question group needs at least one question with options');
        }
        await this.settleQuestions(handle, 'superseded', (pending) => pending.mode === 'background');
        const token = questionToken(this.questionGroups(handle).length);
        handle.pendingQuestions.set(toolCallId, { toolCallId, mode: 'background', token, questions: normalized });
        this.emit({ type: 'questions', sessionId: handle.session.sessionId, questions: this.questionGroups(handle) });
        this.emitStatus();
        return { token };
    }

    private finishQuestion(handle: AgentHandle, pending: PendingQuestion, outcome: QuestionOutcome): void {
        if (handle.pendingQuestions.get(pending.toolCallId) !== pending) {
            return;
        }
        handle.pendingQuestions.delete(pending.toolCallId);
        pending.cleanup?.();
        pending.resolve?.(outcome);
        this.emitStatus();
    }

    private async settleQuestions(
        handle: AgentHandle,
        reason: QuestionReason,
        filter: (pending: PendingQuestion) => boolean = () => true
    ): Promise<void> {
        for (const pending of [...handle.pendingQuestions.values()]) {
            if (!filter(pending)) {
                continue;
            }
            await this.closeQuestion(handle, pending, unansweredOutcome(reason), false);
        }
    }

    private async sendQuestionOutcomeMessage(
        handle: AgentHandle,
        pending: PendingQuestion,
        outcome: QuestionOutcome,
        triggerTurn: boolean
    ): Promise<void> {
        const details = {
            token: pending.token,
            status: outcome.status,
            ...(outcome.reason ? { reason: outcome.reason } : {}),
            answers: outcome.answers
        };
        await handle.session.sendCustomMessage(
            {
                customType: QUESTION_ANSWER_TYPE,
                content: [{ type: 'text', text: formatOutcomeMessage(pending.token, pending.questions, outcome) }],
                display: true,
                details
            },
            { triggerTurn, deliverAs: 'followUp' }
        );
    }

    private questionGroups(handle: AgentHandle): QuestionGroupState[] {
        return deriveQuestionGroups(this.snapshotMessages(handle));
    }

    private async shutdownSession(session: AgentSession): Promise<void> {
        try {
            await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        } catch {
            // Extension cleanup is best effort.
        }
    }
}

export async function createAgentRuntime(options: AgentRuntimeOptions): Promise<AgentRuntime> {
    const runtime = new AgentRuntimeImpl(options);
    await runtime.initialize();
    return runtime;
}
