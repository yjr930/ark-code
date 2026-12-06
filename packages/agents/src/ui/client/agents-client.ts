import * as React from 'react';
import type {
    AgentsFrame,
    AgentsService,
    OpenSessionOptions,
    PromptAcceptance,
    PromptInput,
    QueueUpdate,
    RollbackView,
    TakenQueuedMessage
} from '../../common/agents-api';
import type {
    AgentSnapshot,
    GlobalSettings,
    QueuedMessage,
    SessionGroup,
    SessionInfo,
    Workspace,
    SessionModelOption,
    SessionRuntimeStatus,
    SessionStatusView,
    SubscriptionAuthFlow
} from '../../common/agents-types';
import type { QuestionAnswer, QuestionGroupState } from '../../common/questions';
import type { AgentsUiPlatform } from '../platform';
import { applyStreamingEvent, readStreamEvent, sameVisibleMessage, type AgentsStreamEvent } from './agent-events';

/** Storage key of the draft session records, relative to the agents prefix of the platform. */
const DRAFT_SESSIONS_KEY = 'drafts';

/** Storage key of the last active session per workspace, relative to the agents prefix of the platform. */
const ACTIVE_SESSIONS_KEY = 'active-sessions';

/** Streaming frames are collected for this long before the view is rebuilt once. */
const STREAM_FLUSH_INTERVAL_MS = 60;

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
    status?: SessionRuntimeStatus;
    questions: QuestionGroupState[];
    retry?: AgentsRetryState;
    error?: string;
    loading: boolean;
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
    authFlow?: SubscriptionAuthFlow;
    settings?: GlobalSettings;
}

export type AgentsClientListener = () => void;

function describeError(reason: unknown): string {
    if (reason instanceof Error && reason.message) return reason.message;
    if (typeof reason === 'string' && reason.trim()) return reason;
    return 'The agents service rejected the request';
}

function emptySessionView(sessionId: string): AgentsSessionView {
    return { sessionId, questions: [], loading: true };
}

/**
 * Applies `AgentsFrame` messages to interface state.
 * The transport (Theia RPC bridge or Web gateway) only forwards frames and command results.
 */
export class AgentsClientStore {
    readonly service: AgentsService;
    private readonly storage?: AgentsUiPlatform['storage'];
    private state: AgentsClientState = { sessions: [], groups: [], sessionsLoaded: false, statuses: {}, notices: [] };
    private readonly views = new Map<string, AgentsSessionView>();
    private readonly idleViews = new Map<string, AgentsSessionView>();
    private readonly listeners = new Set<AgentsClientListener>();
    private noticeId = 0;
    private operationId = 0;
    private refreshScheduled = false;
    private readonly openRequests = new Map<string, number>();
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

    constructor(service: AgentsService, storage?: AgentsUiPlatform['storage']) {
        this.service = service;
        this.storage = storage;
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
        if (view) return view;
        const idle = this.idleViews.get(sessionId);
        if (idle) return idle;
        const created = emptySessionView(sessionId);
        this.idleViews.set(sessionId, created);
        return created;
    };

    dispose(): void {
        if (this.flushTimer !== undefined) {
            clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
        this.pendingEvents.clear();
        this.hiddenReasoning.clear();
        this.listeners.clear();
        this.views.clear();
        this.idleViews.clear();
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
        this.views.set(sessionId, change(this.getSessionView(sessionId)));
        this.emit();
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
            case 'subagents':
                this.applySubagents(frame.sessionId, frame.state);
                return;
            case 'status':
                this.mergeStatuses(frame.sessions);
                return;
            case 'notice':
                this.addNotice(frame.message, frame.sessionId);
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
        this.views.set(sessionId, {
            sessionId,
            snapshot: nextSnapshot,
            questions,
            status: this.state.statuses[sessionId],
            loading: false,
            error: undefined
        });
        if (!this.state.sessions.some(session => session.id === sessionId) && !this.isDraftSession(sessionId)) this.scheduleSessionRefresh();
        if (this.state.activeSessionId === sessionId) this.markViewed(sessionId);
        this.emit();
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
        if (!changed) return;
        this.views.set(sessionId, view);
        if (refreshSessions) this.scheduleSessionRefresh();
        this.emit();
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
        const view = this.getSessionView(sessionId);
        if (!view.snapshot || queueRevision < view.snapshot.queueRevision) return;
        this.views.set(sessionId, { ...view, snapshot: { ...view.snapshot, queue, queueRevision } });
        this.emit();
    }

    private applySubagents(sessionId: string, state: AgentSnapshot['subagents']): void {
        const view = this.getSessionView(sessionId);
        if (!view.snapshot) return;
        if (subagentVisibilitySignature(view.snapshot.subagents) === subagentVisibilitySignature(state)) return;
        this.views.set(sessionId, { ...view, snapshot: { ...view.snapshot, subagents: state } });
        this.emit();
    }

    private applyQuestions(sessionId: string, questions: QuestionGroupState[]): void {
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
        this.emit();
    }

    private mergeStatuses(incoming: SessionRuntimeStatus[]): void {
        const statuses = { ...this.state.statuses };
        let changed = false;
        for (const status of incoming) {
            const previous = statuses[status.id];
            if (previous && (status.statusRevision < previous.statusRevision || (status.statusRevision === previous.statusRevision && status.updateRevision < previous.updateRevision))) continue;
            const viewedUpdateRevision = status.id === this.state.activeSessionId ? status.updateRevision : previous?.viewedUpdateRevision ?? 0;
            statuses[status.id] = {
                ...status,
                viewedUpdateRevision,
                unread: status.state === 'ready' && status.updateRevision > viewedUpdateRevision
            };
            changed = true;
            if (!this.state.sessions.some(session => session.id === status.id) && !this.isDraftSession(status.id)) this.scheduleSessionRefresh();
        }
        if (!changed) return;
        this.state = { ...this.state, statuses };
        for (const [sessionId, view] of this.views) {
            const status = statuses[sessionId];
            if (status) this.views.set(sessionId, { ...view, status });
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

    /** Shows a status line in the conversation view of the given session. */
    notify(message: string, sessionId?: string): void {
        this.addNotice(message, sessionId);
    }

    private removeSession(sessionId: string): void {
        this.pendingEvents.delete(sessionId);
        this.hiddenReasoning.delete(sessionId);
        this.views.delete(sessionId);
        this.openRequests.delete(sessionId);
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
        this.update({ activeSessionId: sessionId });
        if (sessionId) this.markViewed(sessionId);
        void this.recordActiveSession(sessionId);
    }

    markViewed(sessionId: string): void {
        const status = this.state.statuses[sessionId];
        if (!status || status.viewedUpdateRevision === status.updateRevision) return;
        this.update({
            statuses: {
                ...this.state.statuses,
                [sessionId]: { ...status, viewedUpdateRevision: status.updateRevision, unread: false }
            }
        });
    }

    async loadSessions(): Promise<SessionInfo[]> {
        await this.ensureDraftSessions();
        const sessions = await this.service.listSessions();
        this.state = { ...this.state, sessions, sessionsLoaded: true };
        await this.pruneDraftSessions();
        this.emit();
        return sessions;
    }

    async loadInitialState(): Promise<void> {
        await this.ensureDraftSessions();
        const state = await this.service.getState();
        this.state = {
            ...this.state,
            sessions: state.sessions,
            groups: state.groups ?? [],
            workspace: state.runtime.workspace ?? undefined,
            settings: state.settings,
            sessionsLoaded: true
        };
        await this.pruneDraftSessions();
        this.emit();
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
        delete this.draftSessions[workspaceId];
        await this.saveDraftSessions();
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
            delete this.draftSessions[workspaceId];
            await this.saveDraftSessions();
            return undefined;
        }
        return draft;
    }

    async forgetDraftSession(workspaceId = this.state.workspace?.id): Promise<void> {
        if (!workspaceId || !this.draftSessions[workspaceId]) return;
        delete this.draftSessions[workspaceId];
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

    async openSession(sessionId: string, options?: OpenSessionOptions): Promise<AgentSnapshot> {
        const request = (this.openRequests.get(sessionId) || 0) + 1;
        this.openRequests.set(sessionId, request);
        this.setView(sessionId, current => ({ ...current, loading: true, error: undefined }));
        try {
            const snapshot = await this.service.openSession(sessionId, options);
            if (this.openRequests.get(sessionId) === request) {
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
        }
    }

    async closeSession(sessionId: string): Promise<void> {
        await this.run(sessionId, () => this.service.closeSession(sessionId));
        this.pendingEvents.delete(sessionId);
        this.hiddenReasoning.delete(sessionId);
        this.views.delete(sessionId);
        this.openRequests.delete(sessionId);
        this.emit();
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
        const view = this.views.get(sessionId);
        if (view?.snapshot && view.snapshot.name !== metadata.name) {
            this.setView(sessionId, current => ({ ...current, snapshot: current.snapshot ? { ...current.snapshot, name: metadata.name } : current.snapshot }));
        }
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

    async prompt(sessionId: string, input: PromptInput): Promise<PromptAcceptance> {
        return this.run(sessionId, () => this.service.prompt(sessionId, input));
    }

    async abort(sessionId: string): Promise<void> {
        await this.run(sessionId, () => this.service.abort(sessionId));
    }

    async compact(sessionId: string): Promise<void> {
        await this.run(sessionId, () => this.service.compact(sessionId));
    }

    /** Creates a branch that ends at the given assistant entry and returns the new session id. */
    async forkSession(sessionId: string, entryId: string): Promise<string> {
        const created = await this.run(sessionId, () => this.service.forkSession(sessionId, entryId));
        await this.loadSessions().catch(() => undefined);
        return created.id;
    }

    /** Removes the latest message and returns the draft that belonged to it. */
    async rollbackSession(sessionId: string, entryId: string): Promise<RollbackView> {
        const rollback = await this.run(sessionId, () => this.service.rollbackSession(sessionId, entryId));
        const view = this.views.get(sessionId);
        if (view?.snapshot) {
            this.setView(sessionId, current => ({
                ...current,
                snapshot: current.snapshot ? { ...current.snapshot, rollback, rollbackEntryId: undefined } : current.snapshot
            }));
        }
        return rollback;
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

    private async run<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
        try {
            return await task();
        } catch (reason) {
            this.setError(sessionId, describeError(reason));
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
