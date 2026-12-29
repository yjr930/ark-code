import * as React from 'react';
import { isSubagentActive } from '../../common/subagent-types';
import type {
    AgentsFrame,
    AgentsService,
    AgentsState,
    OpenSessionOptions,
    PromptAcceptance,
    PromptInput,
    QueueUpdate,
    RollbackView,
    TakenQueuedMessage
} from '../../common/agents-api';
import type {
    AgentSnapshot,
    ApprovalSettingsInput,
    ApprovalSettingsView,
    CacheRetentionValue,
    ComponentAction,
    ComponentCancelResult,
    ComponentCandidateResponse,
    ComponentJob,
    ComponentName,
    ComponentRestartResult,
    ComponentsResponse,
    ComponentServiceHealth,
    DeleteCommandApprovalSettings,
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
    ModelPresetSettings,
    ModelPresetsResponse,
    ProjectInstructionsResponse,
    ProjectInstructionsSettings,
    ProviderInstanceCreateResult,
    ProviderInstanceInput,
    ProviderPluginsResponse,
    QueuedMessage,
    SessionAutomationResponse,
    SessionAutomationSettings,
    SessionGroup,
    SessionInfo,
    Workspace,
    WorkspaceApprovalSettingsInput,
    WorkspaceMemorySettingsResponse,
    SessionModelOption,
    SessionRuntimeStatus,
    SessionStatusView,
    SubagentSessionState,
    SubscriptionAuthFlow,
    SystemPromptPreview
} from '../../common/agents-types';
import type { QuestionAnswer, QuestionGroupState } from '../../common/questions';
import type { AgentsUiPlatform } from '../platform';
import { applyStreamingEvent, readStreamEvent, sameVisibleMessage, type AgentsStreamEvent } from './agent-events';
import {
    cachedSnapshotForDisplay,
    dropCachedSession,
    estimateSnapshotBytes,
    flushSessionCache,
    openSessionCache,
    pruneCachedSessions,
    readCachedSession,
    writeCachedSession
} from './session-cache';
import {
    bindOutboxTransport,
    handleOutboxConnectionLost,
    handleOutboxPromptAck,
    resendOutboxAfterReconnect,
    retireOutboxFromQueue,
    setPromptAckSupported
} from '../conversation/outbox-store';

/** Storage key of the draft session records, relative to the agents prefix of the platform. */
const DRAFT_SESSIONS_KEY = 'drafts';

/**
 * Text that identifies the throttled `warning` frame of a failing session status poll. That frame
 * names a failed poll of the connected service, so the session streams stay open and the outbox
 * records must keep waiting for their acknowledgement.
 */
const STATUS_POLL_WARNING = 'did not answer the session status poll';

/** Storage key of the last active session per workspace, relative to the agents prefix of the platform. */
const ACTIVE_SESSIONS_KEY = 'active-sessions';

/** Storage key of the read position per workspace and session, relative to the agents prefix of the platform. */
const VIEWED_SESSIONS_KEY = 'viewed-sessions';

/** Read position of one session, tied to the runtime that reported the update revisions. */
interface ViewedSessionRecord {
    runtimeId: string;
    viewedUpdateRevision: number;
}

function readViewedRecord(value: unknown): ViewedSessionRecord | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as { runtimeId?: unknown; viewedUpdateRevision?: unknown };
    if (typeof record.runtimeId !== 'string' || !record.runtimeId) return undefined;
    if (typeof record.viewedUpdateRevision !== 'number' || !Number.isSafeInteger(record.viewedUpdateRevision) || record.viewedUpdateRevision <= 0) return undefined;
    return { runtimeId: record.runtimeId, viewedUpdateRevision: record.viewedUpdateRevision };
}

/** Streaming frames are collected for this long before the view is rebuilt once. */
const STREAM_FLUSH_INTERVAL_MS = 60;

/** Covers both the remote RPC round trip and the backend's wait for the first snapshot. */
const REMOTE_OPEN_SESSION_TIMEOUT_MS = 30_000;

/** Sessions one prefetch pass keeps warm; running and unread Sessions rank before recently modified ones. */
const PREFETCH_SESSION_LIMIT = 6;

/** Cache writes of a prefetch pass that run at the same time. */
const PREFETCH_CONCURRENCY = 2;

/** A Session the list reports as modified inside this window counts as recently modified. */
const PREFETCH_RECENT_SESSION_MS = 24 * 60 * 60 * 1000;

/** Idle placeholder views kept for Session rows whose Session is not open. */
export const MAX_IDLE_SESSION_VIEWS = 300;

/**
 * Snapshots at or above this estimated size are stored as a serialized string while their Session
 * is not active, so an idle Session keeps its transcript in a string instead of the object graph.
 */
const COMPACT_SNAPSHOT_MIN_BYTES = 512 * 1024;

/** Combined limits for idle view payloads, independent of the persistent display cache. */
const MAX_IDLE_SNAPSHOTS = 16;
const MAX_IDLE_SNAPSHOT_BYTES = 16 * 1024 * 1024;

function isImmediateStreamEvent(event: AgentsStreamEvent): boolean {
    switch (event.type) {
        case 'message_end':
        case 'agent_start':
        case 'agent_end':
        case 'agent_settled':
        case 'auto_retry_start':
        case 'auto_retry_end':
        case 'compaction_start':
        case 'compaction_end':
        case 'session_info_changed':
        case 'thinking_level_changed':
            return true;
        default:
            return false;
    }
}

function isMessageDeltaEvent(event: AgentsStreamEvent): boolean {
    return (event.type === 'message_start' || event.type === 'message_update') && Boolean(event.message);
}

/** Question payloads change rarely, so equivalent snapshot arrays keep their identity. */
function sameQuestions(left: readonly QuestionGroupState[], right: readonly QuestionGroupState[]): boolean {
    if (left === right) return true;
    if (left.length !== right.length) return false;
    return JSON.stringify(left) === JSON.stringify(right);
}

/** Fields of the subagent state that the parent and child transcripts actually show. */
function subagentVisibilitySignature(state: AgentSnapshot['subagents']): string {
    if (!state) return '';
    const runSignature = (run: NonNullable<AgentSnapshot['subagents']>['runs'][number]): string => [
        run.id,
        run.toolCallId,
        run.parentSessionId,
        run.parentDeleted ? '1' : '0',
        run.tasks.map(task => [
            task.sessionId,
            task.title,
            task.state,
            task.deleted ? '1' : '0',
            task.error || '',
            task.resultLink || ''
        ].join(':')).join(',')
    ].join('~');
    return [
        state.managed ? '1' : '0',
        state.origin ? [state.origin.runId, state.origin.title, state.origin.state, state.origin.parentDeleted ? '1' : '0'].join(':') : '',
        (state.runs || []).map(runSignature).join('|'),
        (state.parentRuns || []).map(runSignature).join('|')
    ].join('#');
}

export interface AgentsNotice {
    id: number;
    sessionId?: string;
    message: string;
}

export interface AgentsRetryState {
    attempt: number;
    maxAttempts: number;
    errorMessage: string;
}

/** Everything the conversation view needs for one session. */
export interface AgentsSessionView {
    sessionId: string;
    snapshot?: AgentSnapshot;
    /**
     * Serialized `snapshot` of a Session outside the active slot: the string costs a fraction of the
     * memory of the object graph, and the activation path parses it back synchronously.
     */
    compactSnapshot?: string;
    status?: SessionRuntimeStatus;
    questions: QuestionGroupState[];
    retry?: AgentsRetryState;
    error?: string;
    loading: boolean;
    /**
     * `snapshot` is the cached display copy and the service snapshot is on the way.
     * The copy only fills the transcript; every command reads the service state.
     */
    cached?: boolean;
}

/** Store state shared by the session list, the conversation header and the composer. */
export interface AgentsClientState {
    sessions: SessionInfo[];
    groups: SessionGroup[];
    workspace?: Workspace;
    sessionsLoaded: boolean;
    statuses: Record<string, SessionStatusView>;
    activeSessionId?: string;
    notices: AgentsNotice[];
    /**
     * Connection-level message of the latest `warning` frame; the shell shows it in the banner
     * above every page, and a reconnect or the dismiss button clears it.
     */
    connectionError?: string;
    authFlow?: SubscriptionAuthFlow;
    settings?: GlobalSettings;
    /** Memory entries and pending proposals of the bound workspace. */
    memory?: MemorySnapshot;
    memorySettings?: GlobalMemorySettingsResponse;
    workspaceMemorySettings?: WorkspaceMemorySettingsResponse;
    components?: ComponentsResponse;
    /** Job the maintenance view follows; every `componentJob` frame replaces it. */
    componentJob?: ComponentJob;
    projectInstructions?: ProjectInstructionsResponse;
    sessionAutomation?: SessionAutomationResponse;
    modelPresets?: ModelPresetSettings;
    approvalSettings?: ApprovalSettingsView;
    providerPlugins?: ProviderPluginsResponse;
    mcpBrowser?: McpBrowserStatus;
    /** MCP servers of the bound workspace; every reader shares this list. */
    mcpServers?: McpServersResponse;
    systemPrompt?: SystemPromptPreview;
    /** Global cache retention the settings page edits; a Session may override it. */
    cacheRetentionDefault?: CacheRetentionValue;
}

export type AgentsClientListener = () => void;

function describeError(reason: unknown): string {
    if (reason instanceof Error && reason.message) return reason.message;
    if (typeof reason === 'string' && reason.trim()) return reason;
    return 'The agents service rejected the request';
}

function waitForRemoteSession(opening: Promise<AgentSnapshot>): Promise<AgentSnapshot> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(
            'Loading the remote conversation timed out after 30 seconds. Select the session again to retry.'
        )), REMOTE_OPEN_SESSION_TIMEOUT_MS);
    });
    return Promise.race([opening, timeout]).finally(() => clearTimeout(timer));
}

function emptySessionView(sessionId: string): AgentsSessionView {
    return { sessionId, questions: [], loading: true };
}

/**
 * A snapshot the cache can keep: a full window of the latest conversation. An incremental slice, a
 * historical branch and a window around a targeted message describe something else.
 */
function isCacheableSnapshot(snapshot: AgentSnapshot): boolean {
    return snapshot.messageSliceOffset === undefined && !snapshot.leafEntryId && !snapshot.targetMessageId;
}

function hasLiveStatus(status?: SessionRuntimeStatus): boolean {
    return Boolean(status && (status.state === 'running' || status.waitingForAnswer || status.waitingForApproval));
}

/** A historical window or a snapshot carrying live work or a rollback draft must stay intact. */
function canReleaseSnapshot(snapshot: AgentSnapshot): boolean {
    if (!isCacheableSnapshot(snapshot) || snapshot.activity || snapshot.rollback) return false;
    if (snapshot.waitingForAnswer || snapshot.waitingForApproval || snapshot.queue?.length
        || snapshot.approvals?.length || snapshot.backgroundQuestions?.length) return false;
    const subagents = snapshot.subagents;
    if (subagents?.origin && isSubagentActive(subagents.origin.state)) return false;
    return !subagents?.runs.some(run => run.tasks.some(task => isSubagentActive(task.state)));
}

/** Runs the tasks with at most `limit` of them in flight; a later task starts when one finishes. */
async function runLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
    const pending = [...items];
    const count = Math.max(1, Math.min(limit, pending.length));
    const workers: Promise<void>[] = [];
    for (let index = 0; index < count; index++) {
        workers.push((async () => {
            while (pending.length > 0) {
                const item = pending.shift()!;
                await task(item);
            }
        })());
    }
    await Promise.all(workers);
}

/**
 * Applies `AgentsFrame` messages to interface state.
 * The transport (Theia RPC bridge or Web gateway) only forwards frames and command results.
 */
export class AgentsClientStore {
    readonly service: AgentsService;
    private readonly storage?: AgentsUiPlatform['storage'];
    private readonly remote: boolean;
    private state: AgentsClientState = { sessions: [], groups: [], sessionsLoaded: false, statuses: {}, notices: [] };
    private readonly views = new Map<string, AgentsSessionView>();
    private readonly idleViews = new Map<string, AgentsSessionView>();
    /** Oldest first. Only the view owns its payload; the index never retains a replaced snapshot. */
    private readonly idleSnapshotBytes = new Map<string, number>();
    private readonly listeners = new Set<AgentsClientListener>();
    private disposed = false;
    private noticeId = 0;
    private operationId = 0;
    private refreshScheduled = false;
    private readonly openRequests = new Map<string, symbol>();
    /** Open requests in flight per Session, so a switch away leaves a Session whose stream is still opening. */
    private readonly openingSessions = new Map<string, number>();
    /** Session commands in flight per Session, so a Session with a pending operation keeps its stream. */
    private readonly pendingOperations = new Map<string, number>();
    /** Streaming events buffered until the next store flush. */
    private readonly pendingEvents = new Map<string, AgentsStreamEvent[]>();
    /** Sessions whose transcript hides reasoning, so reasoning-only updates can be dropped. */
    private readonly hiddenReasoning = new Set<string>();
    private flushTimer: ReturnType<typeof setTimeout> | undefined;
    /** Draft sessions per workspace: created, still without a prompt, therefore absent from the list. */
    private draftSessions: Record<string, string> = {};
    private draftSessionsRead?: Promise<void>;
    /** Last active session per workspace, so a restart reopens the session the user left. */
    private activeSessions: Record<string, string> = {};
    private activeSessionsRead?: Promise<void>;
    /** Read position per workspace and session, so a restart keeps read sessions read. */
    private viewedSessions: Record<string, Record<string, ViewedSessionRecord>> = {};
    private viewedSessionsRead?: Promise<void>;
    /** Workspace the snapshot cache is bound to; the first load of the initial state binds it. */
    private sessionCacheWorkspace?: string;
    private sessionCacheReady?: Promise<void>;
    /** Cancels the remaining work of a prefetch pass when the workspace or the store changes. */
    private prefetchGeneration = 0;
    private prefetching = false;
    /** Probe every caller shares while it runs; the settings section and the composer read it once. */
    private mcpServersRequest?: Promise<McpServersResponse>;
    /** Releases the outbox transport bound to this store. */
    private readonly releaseOutboxTransport: () => void;

    constructor(service: AgentsService, storage?: AgentsUiPlatform['storage'], options: { remote?: boolean } = {}) {
        this.service = service;
        this.storage = storage;
        this.remote = options.remote ?? false;
        this.releaseOutboxTransport = bindOutboxTransport({
            send: (sessionId, message) => this.service.prompt(sessionId, {
                text: message.text || undefined,
                ...(message.attachments && message.attachments.length > 0 ? { attachments: message.attachments } : {}),
                clientId: message.clientId
            }, message.clientId).then(() => undefined)
        });
    }

    subscribe = (listener: AgentsClientListener): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    getState = (): AgentsClientState => this.state;

    getSessionView = (sessionId: string): AgentsSessionView => {
        const view = this.views.get(sessionId);
        if (view) {
            this.idleViews.delete(sessionId);
            return view;
        }
        const idle = this.idleViews.get(sessionId);
        if (idle) return idle;
        const created = emptySessionView(sessionId);
        this.idleViews.set(sessionId, created);
        this.trimIdleSessionViews();
        return created;
    };

    dispose(): void {
        this.disposed = true;
        if (this.flushTimer !== undefined) {
            clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
        this.prefetchGeneration += 1;
        this.prefetching = false;
        this.sessionCacheReady = undefined;
        this.sessionCacheWorkspace = undefined;
        void flushSessionCache();
        this.pendingEvents.clear();
        this.hiddenReasoning.clear();
        this.listeners.clear();
        this.views.clear();
        this.idleViews.clear();
        this.idleSnapshotBytes.clear();
        this.openRequests.clear();
        this.openingSessions.clear();
        this.pendingOperations.clear();
        this.releaseOutboxTransport();
    }

    /**
     * Updates the outbox protocol from the connected service's `serviceApi`. Service versions from
     * 2 support prompt acknowledgements; version 1 and an unknown version use the legacy outbox.
     */
    setServiceApi(serviceApi: number | undefined): void {
        setPromptAckSupported(typeof serviceApi === 'number' && serviceApi >= 2);
    }

    /** The conversation view reports whether reasoning is displayed for this session. */
    setReasoningHidden(sessionId: string, hidden: boolean): void {
        if (hidden) this.hiddenReasoning.add(sessionId);
        else this.hiddenReasoning.delete(sessionId);
    }

    private emit(): void {
        for (const listener of [...this.listeners]) listener();
    }

    private update(patch: Partial<AgentsClientState>): void {
        this.state = { ...this.state, ...patch };
        this.emit();
    }

    private setView(sessionId: string, change: (current: AgentsSessionView) => AgentsSessionView): void {
        if (this.disposed) return;
        this.views.set(sessionId, change(this.getSessionView(sessionId)));
        this.idleViews.delete(sessionId);
        this.emit();
    }

    /** A Session whose stream carries no work: no request, command, buffered event or running state. */
    private canDetachSessionStream(sessionId: string): boolean {
        if (this.state.activeSessionId === sessionId) return false;
        if ((this.openingSessions.get(sessionId) ?? 0) > 0) return false;
        if ((this.pendingOperations.get(sessionId) ?? 0) > 0) return false;
        if (this.pendingEvents.has(sessionId)) return false;
        const view = this.views.get(sessionId);
        if (view && (view.loading || view.cached || view.retry)) return false;
        if (view?.snapshot && (view.snapshot.isStreaming || !view.snapshot.isIdle)) return false;
        return !hasLiveStatus(this.state.statuses[sessionId] ?? view?.status);
    }

    /** Releases the service runtime independently of the renderer's idle snapshot limits. */
    closeSessionStream(sessionId: string): void {
        if (!this.canDetachSessionStream(sessionId)) return;
        void this.service.closeSession(sessionId).catch(() => undefined);
    }

    private canRetainIdleSnapshot(view: AgentsSessionView): boolean {
        if (!this.canDetachSessionStream(view.sessionId) || this.isDraftSession(view.sessionId)
            || view.questions.some(group => group.status === 'pending')) return false;
        // Only snapshots that passed canReleaseSnapshot are ever serialized.
        return view.snapshot ? canReleaseSnapshot(view.snapshot) : view.compactSnapshot !== undefined;
    }

    /**
     * Only idle, replaceable snapshots enter this index. Large ones live as a single UTF-16
     * string until activation. Size checks on other Sessions never parse or serialize their data.
     */
    private retainIdleSnapshot(sessionId: string): void {
        this.idleSnapshotBytes.delete(sessionId);
        const view = this.views.get(sessionId);
        if (!view || !this.canRetainIdleSnapshot(view)) return;

        let bytes = (view.compactSnapshot?.length ?? 0) * 2;
        if (view.snapshot) {
            bytes = estimateSnapshotBytes(view.snapshot);
            if (bytes >= COMPACT_SNAPSHOT_MIN_BYTES) {
                // A single oversized transcript cannot fit, even after evicting every other Session.
                const compactSnapshot = bytes * 2 > MAX_IDLE_SNAPSHOT_BYTES ? undefined : JSON.stringify(view.snapshot);
                if (!compactSnapshot || compactSnapshot.length * 2 > MAX_IDLE_SNAPSHOT_BYTES) {
                    this.views.set(sessionId, { ...view, snapshot: undefined, compactSnapshot: undefined });
                    return;
                }
                bytes = compactSnapshot.length * 2;
                this.views.set(sessionId, { ...view, snapshot: undefined, compactSnapshot });
            }
        }

        this.idleSnapshotBytes.set(sessionId, bytes);
        let total = 0;
        for (const size of this.idleSnapshotBytes.values()) total += size;
        for (const [id, size] of this.idleSnapshotBytes) {
            if (this.idleSnapshotBytes.size <= MAX_IDLE_SNAPSHOTS && total <= MAX_IDLE_SNAPSHOT_BYTES) break;
            this.idleSnapshotBytes.delete(id);
            total -= size;
            const cold = this.views.get(id);
            if (!cold || !this.canRetainIdleSnapshot(cold)) continue;
            // The shell survives. openSession can fill it from the display cache or the service.
            this.views.set(id, { ...cold, snapshot: undefined, compactSnapshot: undefined });
        }
    }

    /**
     * Restores the snapshot of a Session that became active from its serialized string, so every
     * consumer reads the conversation before the switch renders and no loading gap appears. The parse
     * result stays in the view, so repeated reads see the same object.
     */
    private hydrateSessionView(sessionId: string): void {
        this.idleSnapshotBytes.delete(sessionId);
        const view = this.views.get(sessionId);
        if (!view || view.snapshot || view.compactSnapshot === undefined) return;
        const text = view.compactSnapshot;
        try {
            const snapshot = JSON.parse(text) as AgentSnapshot;
            this.views.set(sessionId, { ...view, snapshot, compactSnapshot: undefined });
        } catch {
            // A string that does not parse leaves the view waiting for the service snapshot.
            this.views.set(sessionId, { ...view, compactSnapshot: undefined });
        }
    }

    /** Metadata changes can also introduce work or a draft, so recheck eligibility after each change. */
    private changeViewSnapshot(sessionId: string, change: (snapshot: AgentSnapshot) => AgentSnapshot | undefined): void {
        const view = this.views.get(sessionId);
        if (!view) return;
        let current = view.snapshot;
        if (!current && view.compactSnapshot !== undefined) {
            try {
                current = JSON.parse(view.compactSnapshot) as AgentSnapshot;
            } catch {
                return;
            }
        }
        if (!current) return;
        const next = change(current);
        if (!next || next === current) return;
        this.views.set(sessionId, { ...view, snapshot: next, compactSnapshot: undefined });
        this.retainIdleSnapshot(sessionId);
        this.emit();
    }

    private dropSessionView(sessionId: string): void {
        this.idleSnapshotBytes.delete(sessionId);
        this.pendingEvents.delete(sessionId);
        this.hiddenReasoning.delete(sessionId);
        this.views.delete(sessionId);
        this.openRequests.delete(sessionId);
        this.openingSessions.delete(sessionId);
    }

    /** Drops idle views of Sessions the list no longer holds and caps the map size. */
    private trimIdleSessionViews(keep?: ReadonlySet<string>): void {
        if (keep) {
            for (const sessionId of [...this.idleViews.keys()]) {
                if (!keep.has(sessionId)) this.idleViews.delete(sessionId);
            }
        }
        while (this.idleViews.size > MAX_IDLE_SESSION_VIEWS) {
            const oldest = this.idleViews.keys().next().value;
            if (oldest === undefined) break;
            this.idleViews.delete(oldest);
        }
    }

    private knownSessionIds(): Set<string> {
        const known = new Set(this.state.sessions.map(session => session.id));
        if (this.state.activeSessionId) known.add(this.state.activeSessionId);
        for (const sessionId of Object.values(this.draftSessions)) known.add(sessionId);
        return known;
    }

    private setError(sessionId: string | undefined, message: string): void {
        if (!sessionId) return;
        this.setView(sessionId, current => ({ ...current, error: message, loading: false }));
    }

    private nextOperationId(): string {
        this.operationId += 1;
        return `ui-${Date.now().toString(36)}-${this.operationId}`;
    }

    private scheduleSessionRefresh(): void {
        if (this.refreshScheduled) return;
        this.refreshScheduled = true;
        void Promise.resolve().then(async () => {
            try {
                await this.loadSessions();
            } catch {
                // The next status frame retries the refresh.
            } finally {
                this.refreshScheduled = false;
            }
        });
    }

    // ----- frames -------------------------------------------------------

    onFrame(frame: AgentsFrame): void {
        if (this.disposed) return;
        switch (frame.type) {
            case 'snapshot':
                // A snapshot already contains every buffered event; replaying them would regress the view.
                this.pendingEvents.delete(frame.sessionId);
                this.applySnapshot(frame.sessionId, frame.snapshot);
                return;
            case 'event':
                this.applyEvent(frame.sessionId, frame.event);
                return;
            case 'queue':
                this.applyQueue(frame.sessionId, frame.queue, frame.queueRevision);
                return;
            case 'promptAck':
                handleOutboxPromptAck(frame.sessionId, frame.clientId, frame.status, frame.error);
                return;
            case 'subagents':
                this.applySubagents(frame.sessionId, frame.state);
                return;
            case 'modelSpeed':
                this.applyModelSpeed(frame.sessionId, frame.modelSpeed);
                return;
            case 'modelPresets':
                this.update({ modelPresets: frame.modelPresets });
                return;
            case 'sessionMeta':
                this.patchSession(frame.sessionId, { groups: frame.groups });
                return;
            case 'components':
                this.update({ components: frame.components });
                return;
            case 'componentJob':
                this.applyComponentJob(frame.job);
                return;
            case 'status':
                this.mergeStatuses(frame.sessions);
                return;
            case 'notice':
                this.addNotice(frame.message, frame.sessionId);
                return;
            case 'warning':
                this.showConnectionError(frame.message);
                return;
            case 'sessionDeleted':
                this.removeSession(frame.sessionId);
                return;
            case 'auth':
                this.update({ authFlow: frame.flow });
                return;
            case 'questions':
                this.applyQuestions(frame.sessionId, frame.questions);
                return;
            default:
                return;
        }
    }

    applySnapshot(sessionId: string, snapshot: AgentSnapshot): void {
        if (this.disposed) return;
        // A snapshot proves the connection works, so the connection banner cannot survive a reconnect.
        if (this.state.connectionError !== undefined) {
            this.state = { ...this.state, connectionError: undefined };
        }
        const previous = this.getSessionView(sessionId);
        const previousQuestions = previous.questions;
        const incomingQuestions = snapshot.questions ?? previousQuestions;
        const questions = sameQuestions(previousQuestions, incomingQuestions) ? previousQuestions : incomingQuestions;
        // Assistant and tool snapshots repeat the whole subagent state; keep the old identity when only progress counters changed.
        const previousSubagents = previous.snapshot?.subagents;
        const subagents = snapshot.subagents && previousSubagents
            && subagentVisibilitySignature(previousSubagents) === subagentVisibilitySignature(snapshot.subagents)
            ? previousSubagents
            : snapshot.subagents;
        const nextSnapshot = subagents === snapshot.subagents ? snapshot : { ...snapshot, subagents };
        // The remote stream can push a fresh snapshot before the RPC replies. A late reply or
        // timeout must leave that snapshot and its subsequent streaming updates intact.
        if (this.remote) this.openRequests.delete(sessionId);
        this.views.set(sessionId, {
            sessionId,
            snapshot: nextSnapshot,
            compactSnapshot: undefined,
            questions,
            status: this.state.statuses[sessionId],
            loading: false,
            error: undefined
        });
        this.idleViews.delete(sessionId);
        if (!this.state.sessions.some(session => session.id === sessionId) && !this.isDraftSession(sessionId)) this.scheduleSessionRefresh();
        if (this.state.activeSessionId === sessionId) this.markViewed(sessionId);
        this.rememberSessionSnapshot(sessionId, nextSnapshot);
        this.retainIdleSnapshot(sessionId);
        // A queued item already carries the client id of its prompt, so its outbox row retires even
        // when the prompt acknowledgement was lost. A snapshot after a disconnect also resends the
        // records that still wait for confirmation.
        retireOutboxFromQueue(sessionId, nextSnapshot.queue ?? []);
        resendOutboxAfterReconnect(sessionId);
        this.emit();
    }

    /**
     * Writes a full snapshot of a Session to the snapshot cache, so the next open of that Session
     * renders the conversation before the service answers. A branch window and a window around a
     * targeted message cannot stand in for the latest conversation, so they drop the entry instead.
     */
    private rememberSessionSnapshot(sessionId: string, snapshot: AgentSnapshot): void {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId) return;
        if (!isCacheableSnapshot(snapshot)) {
            dropCachedSession(workspaceId, sessionId);
            return;
        }
        const session = this.state.sessions.find(item => item.id === sessionId);
        void writeCachedSession(workspaceId, sessionId, snapshot, session?.modified);
    }

    /** Rebinds the in-memory cache while IndexedDB retains snapshots across workspaces. */
    private ensureSessionCache(): Promise<void> {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId) return Promise.resolve();
        if (this.sessionCacheWorkspace !== workspaceId) {
            this.sessionCacheWorkspace = workspaceId;
            this.prefetchGeneration += 1;
            this.sessionCacheReady = openSessionCache(workspaceId);
        }
        return this.sessionCacheReady ?? Promise.resolve();
    }

    /** Drops cached snapshots of Sessions the workspace list no longer contains. */
    private pruneSessionCache(sessions: readonly SessionInfo[]): void {
        const workspaceId = this.state.workspace?.id;
        // An empty list leaves the cache alone, so a failing list request cannot empty it.
        if (!workspaceId || sessions.length === 0) return;
        const known = new Set(sessions.map(session => session.id));
        const draft = this.draftSessions[workspaceId];
        if (draft) known.add(draft);
        if (this.state.activeSessionId) known.add(this.state.activeSessionId);
        pruneCachedSessions(workspaceId, known);
    }

    /**
     * Sessions one prefetch pass keeps warm: running Sessions first, then unread ones, then the most
     * recently modified ones. Archived Sessions and subagent Sessions stay out, because they own no
     * conversation the list can open.
     */
    private prefetchTargets(): SessionInfo[] {
        const now = Date.now();
        const ranked: Array<{ session: SessionInfo; rank: number; modified: number }> = [];
        for (const session of this.state.sessions) {
            if (session.archived || session.subagentOrigin) continue;
            const status = this.state.statuses[session.id];
            const modified = Date.parse(session.modified);
            const running = status?.state === 'running';
            const unread = Boolean(status?.unread);
            const recent = Number.isFinite(modified) && now - modified <= PREFETCH_RECENT_SESSION_MS;
            if (!running && !unread && !recent) continue;
            ranked.push({ session, rank: running ? 0 : unread ? 1 : 2, modified: Number.isFinite(modified) ? modified : 0 });
        }
        ranked.sort((left, right) => left.rank - right.rank || right.modified - left.modified);
        return ranked.slice(0, PREFETCH_SESSION_LIMIT).map(entry => entry.session);
    }

    /**
     * Refreshes the cached snapshots of the Sessions a prefetch pass selects, after a list load.
     *
     * Opening a Session is not read-only in this app: `AgentsService.openSession` creates a live
     * `SessionStream` whose frames the store applies to the Session view, and closing that stream
     * later drops the view. A prefetch that opened Sessions would add running streams the user did
     * not ask for, so an open Session contributes the snapshot the store already holds and an
     * unopened Session is read through the snapshot-only command, which closes its socket after the
     * first snapshot and writes no view.
     */
    private scheduleSnapshotPrefetch(): void {
        // Reserve remote bandwidth for the selected Session, which still reads and writes its cache.
        if (this.remote) return;
        // The pass runs in the background; a cache failure must not surface as a Session error.
        void this.runSnapshotPrefetch().catch(() => undefined);
    }

    private async runSnapshotPrefetch(): Promise<void> {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId || !this.state.sessionsLoaded || this.prefetching) return;
        this.prefetching = true;
        const generation = this.prefetchGeneration;
        try {
            const targets = this.prefetchTargets();
            await runLimited(targets, PREFETCH_CONCURRENCY, async session => {
                if (generation !== this.prefetchGeneration) return;
                const view = this.views.get(session.id);
                if (view) {
                    const snapshot = view.snapshot;
                    // A display copy already cleared its live fields and a compacted view already wrote
                    // the cache entry when its snapshot arrived, so neither has an entry to add here.
                    if (!snapshot || view.cached || !isCacheableSnapshot(snapshot)) return;
                    await writeCachedSession(workspaceId, session.id, snapshot, session.modified);
                    return;
                }
                const snapshot = await this.readUnopenedSnapshot(session.id);
                if (!snapshot || generation !== this.prefetchGeneration) return;
                // The user may have opened the Session during the fetch; its live snapshot owns the entry.
                if (this.views.has(session.id)) return;
                if (!isCacheableSnapshot(snapshot)) return;
                await writeCachedSession(workspaceId, session.id, snapshot, session.modified);
            });
        } finally {
            this.prefetching = false;
        }
    }

    /**
     * Snapshot of a Session the store has not opened, or `undefined` when the service rejects the
     * snapshot-only connection (a service that predates the option keeps the Session uncached).
     */
    private async readUnopenedSnapshot(sessionId: string): Promise<AgentSnapshot | undefined> {
        try {
            const snapshot = await this.service.fetchSessionSnapshot(sessionId);
            return snapshot.id === sessionId ? snapshot : undefined;
        } catch {
            // A service that predates the snapshot-only option rejects the request; that Session stays
            // uncached and its next open fetches the snapshot as before.
            return undefined;
        }
    }

    private applyEvent(sessionId: string, payload: unknown): void {
        const event = readStreamEvent(payload);
        if (!event) return;
        if (isImmediateStreamEvent(event)) {
            const pending = this.pendingEvents.get(sessionId) ?? [];
            this.pendingEvents.delete(sessionId);
            this.applyEventBatch(sessionId, [...pending, event]);
            return;
        }
        this.enqueueStreamEvent(sessionId, event);
    }

    /** Replaces the previous delta for the same message so one flush applies the newest text only. */
    private enqueueStreamEvent(sessionId: string, event: AgentsStreamEvent): void {
        let pending = this.pendingEvents.get(sessionId);
        if (!pending) {
            pending = [];
            this.pendingEvents.set(sessionId, pending);
            this.idleSnapshotBytes.delete(sessionId);
        }
        const last = pending[pending.length - 1];
        if (isMessageDeltaEvent(event) && last && isMessageDeltaEvent(last) && last.message && event.message
            && last.message.role === event.message.role && last.message.timestamp === event.message.timestamp) {
            pending[pending.length - 1] = event;
        } else {
            pending.push(event);
        }
        this.scheduleStreamFlush();
    }

    private scheduleStreamFlush(): void {
        if (this.flushTimer !== undefined) return;
        this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined;
            this.flushStreamingEvents();
        }, STREAM_FLUSH_INTERVAL_MS);
    }

    private flushStreamingEvents(): void {
        const sessions = [...this.pendingEvents.keys()];
        for (const sessionId of sessions) {
            const events = this.pendingEvents.get(sessionId);
            if (!events) continue;
            this.pendingEvents.delete(sessionId);
            this.applyEventBatch(sessionId, events);
        }
    }

    /** Applies buffered events to one view and emits a single change notification. */
    private applyEventBatch(sessionId: string, events: readonly AgentsStreamEvent[]): void {
        // A new turn may begin while the previous idle transcript is compact.
        if (this.views.get(sessionId)?.compactSnapshot !== undefined
            && events.some(event => isMessageDeltaEvent(event) || event.type === 'message_end'
                || event.type === 'agent_start' || event.type === 'tool_execution_start' || event.type === 'auto_retry_start')) {
            this.hydrateSessionView(sessionId);
        }
        let view = this.getSessionView(sessionId);
        let changed = false;
        let refreshSessions = false;
        const hideReasoning = this.hiddenReasoning.has(sessionId);
        for (const event of events) {
            if (hideReasoning && isMessageDeltaEvent(event) && event.message) {
                const visibleTail = view.snapshot?.messages.at(-1);
                if (visibleTail && sameVisibleMessage(visibleTail, event.message)) continue;
            }
            const next = this.applyStreamEvent(view, event);
            if (!next) continue;
            view = next;
            changed = true;
            if (event.type === 'message_end' && event.message?.role === 'user') refreshSessions = true;
        }
        if (changed) this.views.set(sessionId, view);
        this.retainIdleSnapshot(sessionId);
        if (refreshSessions) this.scheduleSessionRefresh();
        if (changed) this.emit();
    }

    private applyStreamEvent(view: AgentsSessionView, event: AgentsStreamEvent): AgentsSessionView | undefined {
        let viewPatch: Partial<AgentsSessionView> | undefined;
        if (event.type === 'auto_retry_start') {
            viewPatch = {
                retry: {
                    attempt: event.attempt ?? 0,
                    maxAttempts: event.maxAttempts ?? 0,
                    errorMessage: event.errorMessage || 'Unknown error'
                },
                error: undefined
            };
        } else if (event.type === 'auto_retry_end') {
            viewPatch = { retry: undefined, ...(event.success === false ? { error: event.finalError || 'Retry failed' } : {}) };
        } else if (event.type === 'agent_settled') {
            viewPatch = { retry: undefined, error: undefined };
        }
        const nextSnapshot = view.snapshot ? applyStreamingEvent(view.snapshot, event) : view.snapshot;
        if (!viewPatch && nextSnapshot === view.snapshot) return undefined;
        return {
            ...view,
            ...(nextSnapshot !== view.snapshot ? { snapshot: nextSnapshot } : {}),
            ...viewPatch
        };
    }

    private applyQueue(sessionId: string, queue: QueuedMessage[], queueRevision: number): void {
        retireOutboxFromQueue(sessionId, queue);
        this.changeViewSnapshot(sessionId, snapshot => queueRevision < snapshot.queueRevision
            ? undefined : { ...snapshot, queue, queueRevision });
    }

    private applySubagents(sessionId: string, state: AgentSnapshot['subagents']): void {
        this.changeViewSnapshot(sessionId, snapshot =>
            subagentVisibilitySignature(snapshot.subagents) === subagentVisibilitySignature(state)
                ? undefined : { ...snapshot, subagents: state });
    }

    private applyModelSpeed(sessionId: string, modelSpeed: AgentSnapshot['modelSpeed']): void {
        const view = this.getSessionView(sessionId);
        if (!view.snapshot) return;
        this.views.set(sessionId, { ...view, snapshot: { ...view.snapshot, modelSpeed } });
        this.emit();
    }

    private applyComponentJob(job: ComponentJob): void {
        const components = this.state.components;
        if (!components) {
            this.update({ componentJob: job });
            return;
        }
        const jobs = components.jobs.some(item => item.jobId === job.jobId)
            ? components.jobs.map(item => item.jobId === job.jobId ? job : item)
            : [job, ...components.jobs];
        this.update({ components: { ...components, jobs }, componentJob: job });
    }

    private applyQuestions(sessionId: string, questions: QuestionGroupState[]): void {
        this.hydrateSessionView(sessionId);
        const view = this.getSessionView(sessionId);
        const waitingForAnswer = questions.some(group => group.status === 'pending' && group.mode !== 'background');
        const status = view.status && view.status.waitingForAnswer !== waitingForAnswer ? { ...view.status, waitingForAnswer } : view.status;
        if (this.state.statuses[sessionId]) {
            this.state = {
                ...this.state,
                statuses: { ...this.state.statuses, [sessionId]: { ...this.state.statuses[sessionId], waitingForAnswer } }
            };
        }
        this.views.set(sessionId, {
            ...view,
            questions,
            status,
            ...(view.snapshot ? { snapshot: { ...view.snapshot, questions, waitingForAnswer } } : {})
        });
        this.retainIdleSnapshot(sessionId);
        this.emit();
    }

    private mergeStatuses(incoming: SessionRuntimeStatus[]): void {
        const statuses = { ...this.state.statuses };
        let changed = false;
        for (const status of incoming) {
            const previous = statuses[status.id];
            // A recreated session runtime reports a new runtimeId and restarts its revisions, so the revisions of the
            // previous runtime only decide the order of frames of that same runtime.
            const sameRuntime = previous && (!status.runtimeId || previous.runtimeId === status.runtimeId) ? previous : undefined;
            if (sameRuntime && (status.statusRevision < sameRuntime.statusRevision || (status.statusRevision === sameRuntime.statusRevision && status.updateRevision < sameRuntime.updateRevision))) continue;
            const storedViewedRevision = this.viewedRevision(status.id, status.runtimeId);
            const viewedUpdateRevision = status.id === this.state.activeSessionId
                ? status.updateRevision
                : Math.max(sameRuntime?.viewedUpdateRevision ?? 0, storedViewedRevision);
            statuses[status.id] = {
                ...status,
                viewedUpdateRevision,
                unread: status.state === 'ready' && status.updateRevision > viewedUpdateRevision
            };
            changed = true;
            void this.recordViewedRevision(statuses[status.id]);
            if (!this.state.sessions.some(session => session.id === status.id) && !this.isDraftSession(status.id)) this.scheduleSessionRefresh();
        }
        if (!changed) return;
        this.state = { ...this.state, statuses };
        for (const [sessionId, view] of this.views) {
            const status = statuses[sessionId];
            if (!status || status === view.status) continue;
            this.views.set(sessionId, { ...view, status });
            if (hasLiveStatus(status) !== hasLiveStatus(view.status)) this.retainIdleSnapshot(sessionId);
        }
        this.emit();
    }

    private addNotice(message: string, sessionId?: string): void {
        if (!message.trim()) return;
        const last = this.state.notices[this.state.notices.length - 1];
        if (last && last.message === message && last.sessionId === sessionId) return;
        this.noticeId += 1;
        this.update({ notices: [...this.state.notices, { id: this.noticeId, sessionId, message }].slice(-8) });
    }

    dismissNotice(id: number): void {
        this.update({ notices: this.state.notices.filter(notice => notice.id !== id) });
    }

    /** Shows a connection-level frame in the shell banner; a repeated identical message is ignored. */
    private showConnectionError(message: string): void {
        const next = message.trim();
        if (!next) return;
        // Only a lost or switched connection closes the session streams, so only that warning fails
        // outbox records still scheduling with `Connection lost` and waits for a snapshot that proves
        // the reconnect. A status poll failure leaves the live records in place.
        if (!next.includes(STATUS_POLL_WARNING)) handleOutboxConnectionLost();
        if (next === this.state.connectionError) return;
        this.update({ connectionError: next });
    }

    /** Drops the connection banner, either by its dismiss button or after a successful reconnect. */
    dismissConnectionError(): void {
        if (this.state.connectionError === undefined) return;
        this.update({ connectionError: undefined });
    }

    /** Shows a status line in the conversation view of the given session. */
    notify(message: string, sessionId?: string): void {
        this.addNotice(message, sessionId);
    }

    private removeSession(sessionId: string): void {
        this.dropSessionView(sessionId);
        this.idleViews.delete(sessionId);
        dropCachedSession(this.state.workspace?.id, sessionId);
        void this.forgetViewedRevision(sessionId);
        const statuses = { ...this.state.statuses };
        delete statuses[sessionId];
        for (const [workspaceId, draft] of Object.entries(this.draftSessions)) {
            if (draft === sessionId) delete this.draftSessions[workspaceId];
        }
        void this.saveDraftSessions();
        const wasActive = this.state.activeSessionId === sessionId;
        this.state = {
            ...this.state,
            sessions: this.state.sessions.filter(session => session.id !== sessionId),
            statuses,
            activeSessionId: wasActive ? undefined : this.state.activeSessionId
        };
        if (wasActive) {
            void this.recordActiveSession(undefined);
        }
        this.emit();
    }

    // ----- session list -------------------------------------------------

    setActiveSession(sessionId: string | undefined): void {
        const previous = this.state.activeSessionId;
        // The new id enters the state first, so the release of the previous Session and the restore
        // of the new one both read the current selection.
        this.state = { ...this.state, activeSessionId: sessionId };
        // Remove the destination from the idle totals before adding the departing Session.
        if (sessionId) this.hydrateSessionView(sessionId);
        if (previous && previous !== sessionId) {
            this.closeSessionStream(previous);
            this.retainIdleSnapshot(previous);
        }
        this.emit();
        if (sessionId) this.markViewed(sessionId);
        void this.recordActiveSession(sessionId);
    }

    markViewed(sessionId: string): void {
        const status = this.state.statuses[sessionId];
        if (!status || status.viewedUpdateRevision === status.updateRevision) return;
        const viewed: SessionStatusView = { ...status, viewedUpdateRevision: status.updateRevision, unread: false };
        this.update({
            statuses: {
                ...this.state.statuses,
                [sessionId]: viewed
            }
        });
        void this.recordViewedRevision(viewed);
    }

    async loadSessions(): Promise<SessionInfo[]> {
        await this.ensureDraftSessions();
        await this.ensureViewedSessions();
        await this.ensureSessionCache();
        const sessions = await this.service.listSessions();
        this.state = { ...this.state, sessions, sessionsLoaded: true };
        await this.pruneDraftSessions();
        await this.pruneViewedSessions();
        this.pruneSessionCache(sessions);
        this.trimIdleSessionViews(this.knownSessionIds());
        this.emit();
        this.scheduleSnapshotPrefetch();
        return sessions;
    }

    async loadInitialState(initialState?: AgentsState): Promise<void> {
        await this.ensureDraftSessions();
        await this.ensureViewedSessions();
        const state = initialState ?? await this.service.getState();
        const workspace = state.runtime.workspace ?? undefined;
        // Server definitions come from the workspace configuration, so another workspace reads them again.
        const workspaceChanged = workspace?.id !== this.state.workspace?.id;
        this.state = {
            ...this.state,
            sessions: state.sessions,
            groups: state.groups ?? [],
            workspace,
            settings: state.settings,
            sessionsLoaded: true,
            // Model presets and MCP servers belong to one workspace, so another workspace reads them again.
            modelPresets: workspaceChanged ? undefined : this.state.modelPresets,
            mcpServers: workspaceChanged ? undefined : this.state.mcpServers
        };
        // The cached snapshots of the workspace are read before the shell reopens a Session, so the
        // reopen renders the cached conversation and the service snapshot replaces it.
        await this.ensureSessionCache();
        await this.pruneDraftSessions();
        await this.pruneViewedSessions();
        this.pruneSessionCache(state.sessions);
        this.trimIdleSessionViews(this.knownSessionIds());
        this.emit();
        this.scheduleSnapshotPrefetch();
    }

    // ----- draft sessions -----------------------------------------------

    private async ensureDraftSessions(): Promise<void> {
        this.draftSessionsRead ??= (async () => {
            if (!this.storage) return;
            try {
                const stored = await this.storage.get<Record<string, unknown>>(DRAFT_SESSIONS_KEY);
                if (!stored || typeof stored !== 'object') return;
                const restored: Record<string, string> = {};
                for (const [workspaceId, sessionId] of Object.entries(stored)) {
                    if (typeof sessionId === 'string' && sessionId) restored[workspaceId] = sessionId;
                }
                // Records written before the stored copy arrived stay in place.
                this.draftSessions = { ...restored, ...this.draftSessions };
            } catch {
                // The record only keeps a draft reachable; a failing store loses that shortcut.
            }
        })();
        await this.draftSessionsRead;
    }

    private async saveDraftSessions(): Promise<void> {
        if (!this.storage) return;
        try {
            await this.storage.set(DRAFT_SESSIONS_KEY, { ...this.draftSessions });
        } catch {
            // Writing the record is best effort, like every other interface preference.
        }
    }

    /** Drops the record once the session has messages and the list shows it. */
    private async pruneDraftSessions(): Promise<void> {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId) return;
        const draft = this.draftSessions[workspaceId];
        if (!draft || !this.state.sessions.some(session => session.id === draft)) return;
        await this.forgetDraftSession(workspaceId);
    }

    isDraftSession(sessionId: string): boolean {
        return Object.values(this.draftSessions).includes(sessionId);
    }

    /**
     * Draft session of a workspace. The session exists in the host and on disk, but the session
     * list hides it until the first prompt, so the id is kept here to reopen it.
     */
    async getDraftSession(workspaceId = this.state.workspace?.id): Promise<string | undefined> {
        if (!workspaceId) return undefined;
        await this.ensureDraftSessions();
        const draft = this.draftSessions[workspaceId];
        if (!draft) return undefined;
        if (this.state.sessions.some(session => session.id === draft)) {
            await this.forgetDraftSession(workspaceId);
            return undefined;
        }
        return draft;
    }

    async forgetDraftSession(workspaceId = this.state.workspace?.id): Promise<void> {
        if (!workspaceId || !this.draftSessions[workspaceId]) return;
        const draft = this.draftSessions[workspaceId];
        delete this.draftSessions[workspaceId];
        this.retainIdleSnapshot(draft);
        await this.saveDraftSessions();
    }

    // ----- active session record -----------------------------------------

    private async ensureActiveSessions(): Promise<void> {
        this.activeSessionsRead ??= (async () => {
            if (!this.storage) return;
            try {
                const stored = await this.storage.get<Record<string, unknown>>(ACTIVE_SESSIONS_KEY);
                if (!stored || typeof stored !== 'object') return;
                const restored: Record<string, string> = {};
                for (const [workspaceId, sessionId] of Object.entries(stored)) {
                    if (typeof sessionId === 'string' && sessionId) restored[workspaceId] = sessionId;
                }
                // Records written before the stored copy arrived stay in place.
                this.activeSessions = { ...restored, ...this.activeSessions };
            } catch {
                // The record only reopens a session after a restart; a failing store loses that shortcut.
            }
        })();
        await this.activeSessionsRead;
    }

    private async saveActiveSessions(): Promise<void> {
        if (!this.storage) return;
        try {
            await this.storage.set(ACTIVE_SESSIONS_KEY, { ...this.activeSessions });
        } catch {
            // Writing the record is best effort, like every other interface preference.
        }
    }

    private async recordActiveSession(sessionId: string | undefined): Promise<void> {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId) return;
        await this.ensureActiveSessions();
        if (sessionId) {
            if (this.activeSessions[workspaceId] === sessionId) return;
            this.activeSessions[workspaceId] = sessionId;
        } else {
            if (!Object.prototype.hasOwnProperty.call(this.activeSessions, workspaceId)) return;
            delete this.activeSessions[workspaceId];
        }
        await this.saveActiveSessions();
    }

    /**
     * Session the user had open in a workspace when the previous run of the application ended.
     * The record is dropped when the session is neither in the workspace list nor a draft session,
     * so a deleted session leaves the view on the new session page.
     */
    async getLastActiveSession(workspaceId = this.state.workspace?.id): Promise<string | undefined> {
        if (!workspaceId) return undefined;
        await this.ensureActiveSessions();
        await this.ensureDraftSessions();
        const stored = this.activeSessions[workspaceId];
        if (!stored) return undefined;
        if (this.state.sessions.some(session => session.id === stored)) return stored;
        if (this.isDraftSession(stored)) return stored;
        delete this.activeSessions[workspaceId];
        await this.saveActiveSessions();
        return undefined;
    }

    updateSettings(settings: GlobalSettings): void {
        this.update({ settings });
    }

    // ----- read positions --------------------------------------------------

    private async ensureViewedSessions(): Promise<void> {
        this.viewedSessionsRead ??= (async () => {
            if (!this.storage) return;
            try {
                const stored = await this.storage.get<Record<string, unknown>>(VIEWED_SESSIONS_KEY);
                if (!stored || typeof stored !== 'object') return;
                const restored: Record<string, Record<string, ViewedSessionRecord>> = {};
                for (const [workspaceId, value] of Object.entries(stored)) {
                    if (!value || typeof value !== 'object') continue;
                    const sessions: Record<string, ViewedSessionRecord> = {};
                    for (const [sessionId, entry] of Object.entries(value as Record<string, unknown>)) {
                        const record = readViewedRecord(entry);
                        if (record) sessions[sessionId] = record;
                    }
                    restored[workspaceId] = sessions;
                }
                // Records written before the stored copy arrived stay in place.
                const merged: Record<string, Record<string, ViewedSessionRecord>> = { ...restored };
                for (const [workspaceId, sessions] of Object.entries(this.viewedSessions)) {
                    merged[workspaceId] = { ...(merged[workspaceId] ?? {}), ...sessions };
                }
                this.viewedSessions = merged;
            } catch {
                // The record only skips re-reading seen sessions; a failing store starts the list unread.
            }
        })();
        await this.viewedSessionsRead;
    }

    private async saveViewedSessions(): Promise<void> {
        if (!this.storage) return;
        try {
            await this.storage.set(VIEWED_SESSIONS_KEY, { ...this.viewedSessions });
        } catch {
            // Writing the record is best effort, like every other interface preference.
        }
    }

    /** Stored read position of a session while the runtime that reported it is still the same. */
    private viewedRevision(sessionId: string, runtimeId: string | undefined): number {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId || !runtimeId) return 0;
        const record = this.viewedSessions[workspaceId]?.[sessionId];
        return record && record.runtimeId === runtimeId ? record.viewedUpdateRevision : 0;
    }

    private async recordViewedRevision(status: SessionStatusView): Promise<void> {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId || !status.runtimeId || status.viewedUpdateRevision <= 0) return;
        await this.ensureViewedSessions();
        const sessions = this.viewedSessions[workspaceId] ?? {};
        const previous = sessions[status.id];
        if (previous && previous.runtimeId === status.runtimeId && previous.viewedUpdateRevision >= status.viewedUpdateRevision) return;
        this.viewedSessions[workspaceId] = { ...sessions, [status.id]: { runtimeId: status.runtimeId, viewedUpdateRevision: status.viewedUpdateRevision } };
        await this.saveViewedSessions();
    }

    private async forgetViewedRevision(sessionId: string): Promise<void> {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId) return;
        await this.ensureViewedSessions();
        const sessions = this.viewedSessions[workspaceId];
        if (!sessions || !sessions[sessionId]) return;
        delete sessions[sessionId];
        await this.saveViewedSessions();
    }

    /** Reapplies stored read positions after they were loaded or pruned. */
    private applyViewedRevisions(): void {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId) return;
        const statuses = { ...this.state.statuses };
        let changed = false;
        for (const [sessionId, status] of Object.entries(statuses)) {
            const stored = this.viewedRevision(sessionId, status.runtimeId);
            if (stored <= status.viewedUpdateRevision) continue;
            statuses[sessionId] = {
                ...status,
                viewedUpdateRevision: stored,
                unread: status.state === 'ready' && status.updateRevision > stored
            };
            changed = true;
        }
        if (!changed) return;
        this.state = { ...this.state, statuses };
        for (const [sessionId, view] of this.views) {
            const status = statuses[sessionId];
            if (status) this.views.set(sessionId, { ...view, status });
        }
        this.emit();
    }

    /** Drops stored read positions of sessions the workspace no longer lists. */
    private async pruneViewedSessions(): Promise<void> {
        const workspaceId = this.state.workspace?.id;
        if (!workspaceId || !this.state.sessionsLoaded) return;
        await this.ensureViewedSessions();
        const sessions = this.viewedSessions[workspaceId];
        if (!sessions) return;
        const known = new Set(this.state.sessions.map(session => session.id));
        if (this.state.activeSessionId) known.add(this.state.activeSessionId);
        for (const sessionId of Object.values(this.draftSessions)) known.add(sessionId);
        let changed = false;
        for (const sessionId of Object.keys(sessions)) {
            if (known.has(sessionId)) continue;
            delete sessions[sessionId];
            changed = true;
        }
        if (changed) await this.saveViewedSessions();
        this.applyViewedRevisions();
    }

    async openSession(sessionId: string, options?: OpenSessionOptions): Promise<AgentSnapshot> {
        const request = Symbol(sessionId);
        this.openRequests.set(sessionId, request);
        this.openingSessions.set(sessionId, (this.openingSessions.get(sessionId) ?? 0) + 1);
        // Activation already restored the snapshot of the new active Session; restoring here covers
        // an open that arrives while the snapshot is still serialized.
        this.hydrateSessionView(sessionId);
        // The cached snapshot fills the conversation while the service answers, so a restart, a
        // reconnect or a Session switch renders content before the request completes.
        const cached = this.cachedDisplaySnapshot(sessionId, options);
        this.setView(sessionId, current => ({
            ...current,
            ...(cached && !current.snapshot ? { snapshot: cached, cached: true, compactSnapshot: undefined } : {}),
            status: this.state.statuses[sessionId] ?? current.status,
            loading: true,
            error: undefined
        }));
        try {
            const opening = this.service.openSession(sessionId, options);
            const snapshot = await (this.remote ? waitForRemoteSession(opening) : opening);
            if (this.openRequests.get(sessionId) === request) {
                // The service snapshot replaces the cached copy as a whole, so no cached message stays
                // next to a fresh one and the cached idle state never outlives the request.
                this.applySnapshot(sessionId, snapshot);
                this.markViewed(sessionId);
            }
            return snapshot;
        } catch (reason) {
            if (this.openRequests.get(sessionId) === request) {
                const message = describeError(reason);
                this.setError(sessionId, message);
                if (this.isDraftSession(sessionId) && message.includes('Unknown agent session')) {
                    await this.forgetDraftSession();
                    if (this.state.activeSessionId === sessionId) {
                        this.setActiveSession(undefined);
                    }
                }
            }
            throw reason;
        } finally {
            const remaining = (this.openingSessions.get(sessionId) ?? 1) - 1;
            if (remaining > 0) this.openingSessions.set(sessionId, remaining);
            else {
                this.openingSessions.delete(sessionId);
                this.retainIdleSnapshot(sessionId);
            }
        }
    }

    /**
     * Cached snapshot of one Session for the conversation view, or `undefined` when the cache has no
     * entry for it. A targeted open (start, message or historical branch) expects a specific window,
     * so the latest cached window would show the wrong messages and the view waits for the service.
     */
    private cachedDisplaySnapshot(sessionId: string, options?: OpenSessionOptions): AgentSnapshot | undefined {
        if (options && (options.start !== undefined || options.message || options.leafEntryId)) return undefined;
        const record = readCachedSession(this.state.workspace?.id, sessionId);
        if (!record) return undefined;
        const display = cachedSnapshotForDisplay(record.snapshot);
        // The status poller is fresher than the cached copy, so the composer follows the live state
        // instead of the idle flag the snapshot had when it was stored.
        const status = this.state.statuses[sessionId];
        return status ? { ...display, isIdle: status.state !== 'running' } : display;
    }

    async closeSession(sessionId: string): Promise<void> {
        // The view leaves before the service call, so a released Session keeps no snapshot while closing.
        this.dropSessionView(sessionId);
        try {
            await this.run(sessionId, () => this.service.closeSession(sessionId));
        } finally {
            this.dropSessionView(sessionId);
            this.emit();
        }
    }

    async createSession(): Promise<string> {
        await this.ensureDraftSessions();
        const workspaceId = this.state.workspace?.id;
        // Reopening the draft keeps the composer text and avoids an abandoned session file.
        const existing = await this.getDraftSession(workspaceId);
        if (existing) {
            return existing;
        }
        const created = await this.service.createSession();
        if (workspaceId) {
            this.draftSessions[workspaceId] = created.id;
            this.idleSnapshotBytes.delete(created.id);
            await this.saveDraftSessions();
        }
        await this.loadSessions();
        return created.id;
    }

    async deleteSession(sessionId: string): Promise<void> {
        await this.run(sessionId, () => this.service.deleteSession(sessionId));
        this.removeSession(sessionId);
        await this.loadSessions();
    }

    async renameSession(sessionId: string, name: string): Promise<void> {
        const metadata = await this.run(sessionId, () => this.service.renameSession(sessionId, name));
        this.patchSession(sessionId, { name: metadata.name });
        this.changeViewSnapshot(sessionId, snapshot => (
            snapshot.name === metadata.name ? undefined : { ...snapshot, name: metadata.name }
        ));
    }

    async setSessionPinned(sessionId: string, pinned: boolean): Promise<void> {
        const metadata = await this.run(sessionId, () => this.service.setSessionPinned(sessionId, pinned));
        this.patchSession(sessionId, { pinned: metadata.pinned, archived: metadata.archived });
    }

    async setSessionArchived(sessionId: string, archived: boolean): Promise<void> {
        const metadata = await this.run(sessionId, () => this.service.setSessionArchived(sessionId, archived));
        this.patchSession(sessionId, { archived: metadata.archived, pinned: metadata.pinned });
    }

    async setSessionGroups(sessionId: string, groups: string[]): Promise<void> {
        const metadata = await this.run(sessionId, () => this.service.setSessionGroups(sessionId, groups));
        this.patchSession(sessionId, { groups: metadata.groups });
    }

    async createSessionGroup(name: string): Promise<SessionGroup> {
        const group = await this.service.createSessionGroup(name);
        this.state = { ...this.state, groups: [...this.state.groups, group] };
        this.emit();
        return group;
    }

    async renameSessionGroup(id: string, name: string): Promise<void> {
        const group = await this.service.renameSessionGroup(id, name);
        this.state = { ...this.state, groups: this.state.groups.map(item => item.id === id ? group : item) };
        this.emit();
    }

    async deleteSessionGroup(id: string): Promise<void> {
        await this.service.deleteSessionGroup(id);
        this.state = {
            ...this.state,
            groups: this.state.groups.filter(group => group.id !== id),
            sessions: this.state.sessions.map(session => session.groups.includes(id) ? { ...session, groups: session.groups.filter(group => group !== id) } : session)
        };
        this.emit();
    }

    private patchSession(sessionId: string, patch: Partial<SessionInfo>): void {
        this.state = {
            ...this.state,
            sessions: this.state.sessions.map(session => session.id === sessionId ? { ...session, ...patch } : session)
        };
        this.emit();
    }

    // ----- conversation commands ---------------------------------------

    async prompt(sessionId: string, input: PromptInput, clientId?: string): Promise<PromptAcceptance> {
        return this.run(sessionId, () => this.service.prompt(sessionId, input, clientId));
    }

    async abort(sessionId: string): Promise<void> {
        await this.run(sessionId, () => this.service.abort(sessionId));
    }

    async compact(sessionId: string, instructions?: string): Promise<void> {
        await this.run(sessionId, () => this.service.compact(sessionId, instructions));
    }

    async approveTool(sessionId: string, approvalId: string): Promise<void> {
        const snapshot = await this.run(sessionId, () => this.service.approveTool(sessionId, approvalId));
        this.applySnapshot(sessionId, snapshot);
    }

    async denyTool(sessionId: string, approvalId: string): Promise<void> {
        const snapshot = await this.run(sessionId, () => this.service.denyTool(sessionId, approvalId));
        this.applySnapshot(sessionId, snapshot);
    }

    async setCacheRetention(sessionId: string, value: CacheRetentionValue): Promise<void> {
        const snapshot = await this.run(sessionId, () => this.service.setCacheRetention(sessionId, value));
        this.applySnapshot(sessionId, snapshot);
    }

    /** `null` follows the global default preset. */
    async setModelPreset(sessionId: string, presetId: string | null): Promise<void> {
        const snapshot = await this.run(sessionId, () => this.service.setModelPreset(sessionId, presetId));
        this.applySnapshot(sessionId, snapshot);
    }

    /** Reloads skills, extensions and MCP servers of an idle session. */
    async reloadSession(sessionId: string): Promise<void> {
        await this.run(sessionId, () => this.service.reloadSession(sessionId));
        // The reload reads the MCP configuration again, so the shared list is fetched on the next read.
        this.update({ mcpServers: undefined });
    }

    async autonameSession(sessionId: string): Promise<void> {
        const result = await this.run(sessionId, () => this.service.autonameSession(sessionId));
        if (!result.name) return;
        this.patchSession(sessionId, { name: result.name });
        this.changeViewSnapshot(sessionId, snapshot => (
            snapshot.name === result.name ? undefined : { ...snapshot, name: result.name }
        ));
    }

    async listSessionSubagents(sessionId: string): Promise<SubagentSessionState> {
        const state = await this.run(sessionId, () => this.service.listSessionSubagents(sessionId));
        this.applySubagents(sessionId, state);
        return state;
    }

    async moveSessionGroup(id: string, direction: 'up' | 'down'): Promise<void> {
        const groups = await this.runGlobal(() => this.service.moveSessionGroup(id, direction));
        this.update({ groups });
    }

    /** Creates a branch that ends at the given assistant entry and returns the new session id. */
    async forkSession(sessionId: string, entryId: string): Promise<string> {
        const created = await this.run(sessionId, () => this.service.forkSession(sessionId, entryId));
        await this.loadSessions().catch(() => undefined);
        return created.id;
    }

    /** Removes the latest message and returns the draft that belonged to it. */
    async rollbackSession(sessionId: string, entryId: string): Promise<RollbackView> {
        return this.run(sessionId, async () => {
            const rollback = await this.service.rollbackSession(sessionId, entryId);
            this.changeViewSnapshot(sessionId, snapshot => ({ ...snapshot, rollback, rollbackEntryId: undefined }));
            return rollback;
        });
    }

    async restoreRollback(sessionId: string): Promise<void> {
        await this.run(sessionId, () => this.service.restoreRollback(sessionId));
    }

    async loadEarlier(sessionId: string): Promise<AgentSnapshot> {
        const snapshot = await this.run(sessionId, () => this.service.loadEarlier(sessionId));
        this.applySnapshot(sessionId, snapshot);
        return snapshot;
    }

    async answerQuestion(sessionId: string, toolCallId: string, answers: QuestionAnswer[]): Promise<void> {
        await this.run(sessionId, () => this.service.answerQuestion(sessionId, toolCallId, answers));
    }

    async dismissQuestion(sessionId: string, toolCallId: string): Promise<void> {
        await this.run(sessionId, () => this.service.dismissQuestion(sessionId, toolCallId));
    }

    async setModel(sessionId: string, provider: string, model: string): Promise<void> {
        const snapshot = await this.run(sessionId, () => this.service.setModel(sessionId, provider, model));
        this.applySnapshot(sessionId, snapshot);
    }

    async setThinkingLevel(sessionId: string, level: string): Promise<void> {
        const snapshot = await this.run(sessionId, () => this.service.setThinkingLevel(sessionId, level));
        this.applySnapshot(sessionId, snapshot);
    }

    async listModels(): Promise<SessionModelOption[]> {
        try {
            const result = await this.service.listModels();
            return result.sessionModels;
        } catch {
            return [];
        }
    }

    async searchWorkspaceFiles(query: string): Promise<import('../../common/agents-types').FileSearchEntry[]> {
        return this.service.searchWorkspaceFiles(query);
    }

    async searchSessions(query: string, filters: import('../../common/agents-types').SessionSearchFilters): Promise<import('../../common/agents-types').SessionSearchResponse> {
        return this.service.searchSessions(query, filters);
    }

    async updateQueue(sessionId: string, itemId: string, change: QueueUpdate): Promise<void> {
        const state = await this.run(sessionId, () => this.service.updateQueue(sessionId, itemId, change, this.nextOperationId()));
        this.applyQueue(sessionId, state.queue, state.queueRevision);
    }

    async takeQueuedMessage(sessionId: string, itemId: string): Promise<TakenQueuedMessage> {
        const taken = await this.run(sessionId, () => this.service.takeQueuedMessage(sessionId, itemId, this.nextOperationId()));
        this.applyQueue(sessionId, taken.queue, taken.queueRevision);
        return taken;
    }

    async mergeFollowUps(sessionId: string): Promise<void> {
        const state = await this.run(sessionId, () => this.service.mergeFollowUps(sessionId, this.nextOperationId()));
        this.applyQueue(sessionId, state.queue, state.queueRevision);
    }

    clearError(sessionId: string): void {
        if (!this.getSessionView(sessionId).error) return;
        this.setView(sessionId, current => ({ ...current, error: undefined }));
    }

    // ----- Memory -------------------------------------------------------

    async loadMemory(): Promise<void> {
        const memory = await this.runGlobal(() => this.service.loadMemory());
        this.update({ memory });
    }

    async loadMemoryProposal(proposalId: string): Promise<MemoryProposalReview> {
        return this.service.getMemoryProposal(proposalId);
    }

    async createMemoryEntry(draft: MemoryDraft): Promise<MemoryEntry> {
        const entry = await this.runGlobal(() => this.service.createMemoryEntry(draft));
        await this.refreshMemory();
        return entry;
    }

    async updateMemoryEntry(entryId: string, patch: MemoryEntryPatch): Promise<MemoryEntry> {
        const entry = await this.runGlobal(() => this.service.updateMemoryEntry(entryId, patch));
        await this.refreshMemory();
        return entry;
    }

    async deleteMemoryEntry(entryId: string, revision: number): Promise<void> {
        await this.runGlobal(() => this.service.deleteMemoryEntry(entryId, revision));
        await this.refreshMemory();
    }

    async confirmMemoryProposal(proposalId: string, input: MemoryConfirmation): Promise<MemoryProposal> {
        const proposal = await this.runGlobal(() => this.service.confirmMemoryProposal(proposalId, input));
        await this.refreshMemory();
        return proposal;
    }

    async dismissMemoryProposal(proposalId: string): Promise<MemoryProposal> {
        const proposal = await this.runGlobal(() => this.service.dismissMemoryProposal(proposalId));
        await this.refreshMemory();
        return proposal;
    }

    async exportMemory(): Promise<string> {
        return this.runGlobal(() => this.service.exportMemory());
    }

    async loadMemorySettings(): Promise<void> {
        const [memorySettings, workspaceMemorySettings] = await this.runGlobal(() => Promise.all([
            this.service.getMemorySettings(),
            this.service.getWorkspaceMemorySettings()
        ]));
        this.update({ memorySettings, workspaceMemorySettings });
    }

    async saveMemorySettings(patch: Partial<MemorySettings>): Promise<void> {
        const memorySettings = await this.runGlobal(() => this.service.saveMemorySettings(patch));
        this.update({ memorySettings });
    }

    async saveWorkspaceMemorySettings(patch: MemoryOverridesPatch): Promise<void> {
        const workspaceMemorySettings = await this.runGlobal(() => this.service.saveWorkspaceMemorySettings(patch));
        this.update({ workspaceMemorySettings });
    }

    private async refreshMemory(): Promise<void> {
        const memory = await this.runGlobal(() => this.service.loadMemory());
        this.update({ memory });
    }

    // ----- Components ---------------------------------------------------

    async loadComponents(): Promise<void> {
        const components = await this.runGlobal(() => this.service.getComponents());
        this.update({ components });
    }

    /** Keeps the component view current; the backend pumps the service frames while active. */
    async watchComponents(active: boolean): Promise<void> {
        await this.runGlobal(() => this.service.setComponentsWatch(active));
    }

    /** `refresh` bypasses the candidate cache of the service, so a user check reads the feed. */
    async loadComponentCandidate(refresh = false, allowPrerelease?: boolean): Promise<ComponentCandidateResponse> {
        return this.runGlobal(() => this.service.getComponentCandidate(refresh, allowPrerelease));
    }

    /** Submits the confirmed restart of a `ready` job; the service ends once the helper took over. */
    async restartComponent(jobId: string): Promise<ComponentRestartResult> {
        return this.service.restartComponent(jobId);
    }

    /** Cancels a job through the service and re-reads the component view afterwards. */
    async cancelComponent(jobId: string): Promise<ComponentCancelResult> {
        const result = await this.runGlobal(() => this.service.cancelComponent(jobId));
        await this.loadComponents().catch(() => undefined);
        return result;
    }

    /** Reads the health of the service; the restart poll keeps reading until the target version answers. */
    async readServiceHealth(): Promise<ComponentServiceHealth> {
        return this.service.getServiceHealth();
    }

    async updateComponent(component: ComponentName, action: ComponentAction, version?: string, allowPrerelease?: boolean): Promise<ComponentJob> {
        const started = await this.runGlobal(() => this.service.updateComponent(component, action, version, allowPrerelease));
        await this.loadComponents();
        const tracked = this.state.components?.jobs.find(job => job.jobId === started.jobId);
        // The job list of the service is authoritative; the start payload covers the first moment.
        const job: ComponentJob = tracked ?? { ...started, status: 'queued', phase: 'resolving', startedAt: new Date().toISOString() };
        this.update({ componentJob: job });
        return job;
    }

    // ----- Settings surfaces --------------------------------------------

    async loadProjectInstructions(): Promise<void> {
        const projectInstructions = await this.runGlobal(() => this.service.getProjectInstructions());
        this.update({ projectInstructions });
    }

    async saveProjectInstructions(input: ProjectInstructionsSettings): Promise<void> {
        const projectInstructions = await this.runGlobal(() => this.service.saveProjectInstructions(input));
        this.update({ projectInstructions });
    }

    async loadSessionAutomation(): Promise<void> {
        const sessionAutomation = await this.runGlobal(() => this.service.getSessionAutomation());
        this.update({ sessionAutomation });
    }

    async saveSessionAutomation(settings: SessionAutomationSettings): Promise<void> {
        const sessionAutomation = await this.runGlobal(() => this.service.saveSessionAutomation(settings));
        this.update({ sessionAutomation });
    }

    /** Loads the presets of the bound workspace; without a workspace id the installation default is read. */
    async loadModelPresets(workspaceId?: string): Promise<ModelPresetsResponse> {
        const modelPresets = await this.runGlobal(() => this.service.getModelPresets(workspaceId));
        this.update({ modelPresets });
        return modelPresets;
    }

    /** Stores the presets of the bound workspace; the response names the file that holds them. */
    async saveModelPresets(settings: ModelPresetSettings, workspaceId?: string): Promise<ModelPresetsResponse> {
        const modelPresets = await this.runGlobal(() => this.service.saveModelPresets(settings, workspaceId));
        this.update({ modelPresets });
        return modelPresets;
    }

    async loadApprovalSettings(): Promise<void> {
        const approvalSettings = await this.runGlobal(() => this.service.getWorkspaceApprovalSettings());
        this.update({ approvalSettings });
    }

    async saveApprovalSettings(input: ApprovalSettingsInput): Promise<DeleteCommandApprovalSettings> {
        const saved = await this.runGlobal(() => this.service.saveApprovalSettings(input));
        await this.loadApprovalSettings();
        return saved;
    }

    async saveWorkspaceApprovalSettings(input: WorkspaceApprovalSettingsInput): Promise<void> {
        const approvalSettings = await this.runGlobal(() => this.service.saveWorkspaceApprovalSettings(input));
        this.update({ approvalSettings });
    }

    async loadSystemPrompt(): Promise<void> {
        const systemPrompt = await this.runGlobal(() => this.service.getSystemPrompt());
        this.update({ systemPrompt });
    }

    async saveCacheRetentionDefault(value: CacheRetentionValue): Promise<void> {
        const saved = await this.runGlobal(() => this.service.saveCacheRetentionDefault(value));
        this.update({ cacheRetentionDefault: saved.cacheRetention });
    }

    async loadProviderPlugins(): Promise<void> {
        const providerPlugins = await this.runGlobal(() => this.service.getProviderPlugins());
        this.update({ providerPlugins });
    }

    async reloadProviderPlugins(): Promise<void> {
        const result = await this.runGlobal(() => this.service.reloadProviderPlugins());
        this.update({ providerPlugins: result.plugins, settings: result.global });
    }

    async createProviderInstance(input: ProviderInstanceInput): Promise<ProviderInstanceCreateResult> {
        const created = await this.runGlobal(() => this.service.createProviderInstance(input));
        this.update({ settings: created.global });
        await this.loadProviderPlugins();
        return created;
    }

    async deleteProviderInstance(providerId: string): Promise<void> {
        const result = await this.runGlobal(() => this.service.deleteProviderInstance(providerId));
        this.update({ settings: result.global });
        await this.loadProviderPlugins();
    }

    // ----- MCP servers --------------------------------------------------

    /**
     * Reads the MCP servers of the bound workspace once per caller wave.
     * A caller that arrives while the probe runs shares it, so the settings section and the
     * composer never start a second probe; a failed probe keeps the previous list and rethrows.
     */
    async refreshMcpServers(): Promise<McpServersResponse> {
        const pending = this.mcpServersRequest;
        if (pending) return pending;
        const request = (async (): Promise<McpServersResponse> => {
            try {
                const mcpServers = await this.runGlobal(() => this.service.listMcpServers());
                this.update({ mcpServers });
                return mcpServers;
            } finally {
                this.mcpServersRequest = undefined;
            }
        })();
        this.mcpServersRequest = request;
        return request;
    }

    // ----- MCP browser --------------------------------------------------

    async setMcpAdvanced(name: string, enabled: boolean): Promise<void> {
        await this.runGlobal(() => this.service.setMcpAdvanced(name, enabled));
    }

    async loadMcpBrowserStatus(): Promise<void> {
        const mcpBrowser = await this.runGlobal(() => this.service.getMcpBrowserStatus());
        this.update({ mcpBrowser });
    }

    async installMcpBrowser(): Promise<void> {
        const mcpBrowser = await this.runGlobal(() => this.service.installMcpBrowser());
        this.update({ mcpBrowser });
    }

    private async run<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
        this.idleSnapshotBytes.delete(sessionId);
        this.pendingOperations.set(sessionId, (this.pendingOperations.get(sessionId) ?? 0) + 1);
        try {
            return await task();
        } catch (reason) {
            this.setError(sessionId, describeError(reason));
            throw reason;
        } finally {
            const remaining = (this.pendingOperations.get(sessionId) ?? 1) - 1;
            if (remaining > 0) this.pendingOperations.set(sessionId, remaining);
            else {
                this.pendingOperations.delete(sessionId);
                this.retainIdleSnapshot(sessionId);
            }
        }
    }

    /** Workspace-wide actions report into the notice list instead of a session error bar. */
    private async runGlobal<T>(task: () => Promise<T>): Promise<T> {
        try {
            return await task();
        } catch (reason) {
            this.addNotice(describeError(reason));
            throw reason;
        }
    }
}

export function useAgentsClientState(client: AgentsClientStore): AgentsClientState {
    return React.useSyncExternalStore(client.subscribe, client.getState, client.getState);
}

export function useAgentsSession(client: AgentsClientStore, sessionId: string): AgentsSessionView {
    const getView = React.useCallback(() => client.getSessionView(sessionId), [client, sessionId]);
    return React.useSyncExternalStore(client.subscribe, getView, getView);
}
