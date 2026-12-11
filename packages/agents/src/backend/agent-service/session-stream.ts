import type WebSocket from 'ws';
import type { AgentsFrame, OpenSessionOptions } from '../../common/agents-api';
import type { AgentSnapshot } from '../../common/agents-types';
import type { AgentServiceHttp } from './http';
import type { ServiceAgentFrame, ServiceApprovalRequest, ServiceSessionCommand, ServiceSnapshotSession } from './types';

const SNAPSHOT_OPEN_TIMEOUT_MS = 20_000;
const SNAPSHOT_COMMAND_TIMEOUT_MS = 10_000;
const OPEN_STATE = 1;

interface SnapshotWaiter {
    promise: Promise<AgentSnapshot>;
    resolve: (snapshot: AgentSnapshot) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

/** The service did not answer a snapshot request in time. */
class SnapshotTimeoutError extends Error { }

/**
 * One agent WebSocket of one Session.
 *
 * The stream connects without `stream=2`, so the service sends full `agent-event` objects and
 * full snapshots. Frames are translated into the IDE frame union and handed to the owning
 * RPC facade, which forwards them to its single client.
 */
export class SessionStream {

    protected socket: WebSocket | undefined;
    protected openWaiter: SnapshotWaiter | undefined;
    protected readonly waiters: SnapshotWaiter[] = [];
    protected snapshotValue: AgentSnapshot | undefined;
    protected optionsValue: OpenSessionOptions = {};
    protected opening: { options: OpenSessionOptions; promise: Promise<AgentSnapshot> } | undefined;
    protected workspaceValue: string | undefined;
    protected baseUrl = '';
    protected closing = false;
    protected deleted = false;
    protected readonly emittedApprovals = new Set<string>();

    constructor(
        readonly sessionId: string,
        protected readonly httpProvider: () => AgentServiceHttp,
        protected readonly emit: (frame: AgentsFrame) => void
    ) { }

    get workspaceId(): string | undefined {
        return this.workspaceValue;
    }

    get lastOptions(): OpenSessionOptions {
        return this.optionsValue;
    }

    get lastSnapshot(): AgentSnapshot | undefined {
        return this.snapshotValue;
    }

    get isOpen(): boolean {
        return this.socket !== undefined && this.socket.readyState === OPEN_STATE;
    }

    /** Opens the stream and resolves with the first snapshot of the requested window. */
    async open(workspaceId: string, options: OpenSessionOptions = {}): Promise<AgentSnapshot> {
        if (this.opening && sameOpenOptions(this.opening.options, options)) {
            return this.opening.promise;
        }
        this.disposeSocket(new Error('The session stream was reopened.'));
        this.workspaceValue = workspaceId;
        this.optionsValue = { ...options };
        this.snapshotValue = undefined;
        this.emittedApprovals.clear();
        this.closing = false;
        this.deleted = false;

        const params = new URLSearchParams();
        if (options.start !== undefined) {
            params.set('start', String(options.start));
        }
        if (options.message) {
            params.set('message', options.message);
        }
        if (options.leafEntryId) {
            params.set('leafEntryId', options.leafEntryId);
        }
        const query = params.toString();
        const path = `/ws/agent/${encodeURIComponent(workspaceId)}/${encodeURIComponent(this.sessionId)}${query ? `?${query}` : ''}`;

        const waiter = this.createWaiter(SNAPSHOT_OPEN_TIMEOUT_MS, false);
        this.openWaiter = waiter;
        let socket: WebSocket;
        try {
            const http = this.httpProvider();
            this.baseUrl = http.baseUrl;
            socket = http.createWebSocket(path, SNAPSHOT_OPEN_TIMEOUT_MS);
        } catch (error) {
            this.clearWaiter(waiter);
            this.openWaiter = undefined;
            throw error instanceof Error ? error : new Error(String(error));
        }
        this.socket = socket;
        this.opening = { options: { ...options }, promise: waiter.promise };
        void waiter.promise.then(
            () => this.clearOpening(waiter.promise),
            () => this.clearOpening(waiter.promise)
        );
        socket.on('message', (raw: WebSocket.RawData) => {
            if (this.socket === socket) {
                this.handleMessage(raw.toString());
            }
        });
        socket.on('error', (error: Error) => {
            if (this.socket !== socket) {
                return;
            }
            console.warn(`[agent-service] session ${this.sessionId} WebSocket error: ${error.message}`);
        });
        socket.on('close', () => {
            if (this.socket !== socket) {
                return;
            }
            this.socket = undefined;
            if (this.closing || this.deleted) {
                return;
            }
            // The facade reports every connection loss that is not caused by a service command,
            // so a closed socket does not add a second notice to the session.
            this.rejectPending(new Error('The connection to the Ark Code agent service for this session was closed.'));
        });
        return waiter.promise;
    }

    /** Closes the socket; the recorded options stay available for a reconnect. */
    close(): void {
        this.closing = true;
        this.opening = undefined;
        this.disposeSocket(new Error('The session stream was closed.'));
    }

    send(command: ServiceSessionCommand): boolean {
        const socket = this.socket;
        if (!socket || socket.readyState !== OPEN_STATE) {
            return false;
        }
        socket.send(JSON.stringify(command));
        return true;
    }

    /** Sends a command and resolves with the next snapshot, falling back to the cached one. */
    async requestSnapshot(command: ServiceSessionCommand): Promise<AgentSnapshot> {
        if (!this.isOpen) {
            if (!this.workspaceValue) {
                throw new Error(`Session ${this.sessionId} is not open. Call openSession first.`);
            }
            await this.open(this.workspaceValue, this.optionsValue);
        }
        const waiter = this.createWaiter(SNAPSHOT_COMMAND_TIMEOUT_MS);
        try {
            if (!this.send(command)) {
                throw new Error(`The session ${this.sessionId} connection is closed.`);
            }
        } catch (error) {
            this.clearWaiter(waiter);
            throw error;
        }
        try {
            return await waiter.promise;
        } catch (error) {
            if (error instanceof SnapshotTimeoutError && this.snapshotValue) {
                console.warn(`[agent-service] session ${this.sessionId} did not answer ${command.type}; using the cached snapshot.`);
                return this.snapshotValue;
            }
            throw error;
        }
    }

    protected handleMessage(raw: string): void {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            console.warn(`[agent-service] ignored a malformed frame for session ${this.sessionId}.`);
            return;
        }
        if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
            return;
        }
        const frame = parsed as ServiceAgentFrame;
        switch (frame.type) {
            case 'snapshot': {
                if (!frame.session) {
                    console.warn(`[agent-service] ignored a snapshot without a session for ${this.sessionId}.`);
                    return;
                }
                const snapshot = toAgentSnapshot(frame.session);
                this.snapshotValue = snapshot;
                this.emit({ type: 'snapshot', sessionId: this.sessionId, snapshot });
                for (const notice of this.approvalNotices(frame.session.approvals ?? [])) {
                    this.emit(notice);
                }
                this.resolveSnapshot(snapshot);
                return;
            }
            case 'agent-event':
                this.emit({ type: 'event', sessionId: this.sessionId, event: frame.event });
                return;
            case 'queue-state':
                this.emit({
                    type: 'queue',
                    sessionId: this.sessionId,
                    queue: frame.queue,
                    queueRevision: frame.queueRevision
                });
                return;
            case 'subagent-state':
                this.emit({ type: 'subagents', sessionId: this.sessionId, state: frame.subagents });
                return;
            case 'notice':
                this.emit({ type: 'notice', sessionId: this.sessionId, message: frame.message ?? '' });
                return;
            case 'session-deleted':
                this.deleted = true;
                this.emit({ type: 'sessionDeleted', sessionId: this.sessionId });
                return;
            case 'error': {
                const message = frame.message || 'The agent service reported an error.';
                this.emit({ type: 'notice', sessionId: this.sessionId, message });
                this.rejectPending(new Error(message));
                return;
            }
            case 'ping':
            case 'model-presets':
            case 'model-speed':
            case 'session-meta':
                return;
            default:
                return;
        }
    }

    protected approvalNotices(approvals: ServiceApprovalRequest[]): AgentsFrame[] {
        const pending = new Set(approvals.map(approval => approval.approvalId));
        for (const id of [...this.emittedApprovals]) {
            if (!pending.has(id)) {
                this.emittedApprovals.delete(id);
            }
        }
        const frames: AgentsFrame[] = [];
        for (const approval of approvals) {
            if (this.emittedApprovals.has(approval.approvalId)) {
                continue;
            }
            this.emittedApprovals.add(approval.approvalId);
            const command = approval.command.trim();
            frames.push({
                type: 'notice',
                sessionId: this.sessionId,
                message: `Approval required for ${approval.toolName}${command ? `: ${command}` : ''}\nApprove it in the Ark Code Web UI${this.baseUrl ? ` at ${this.baseUrl}` : ''} to continue.`
            });
        }
        return frames;
    }

    protected createWaiter(timeoutMs: number, register = true): SnapshotWaiter {
        let resolve!: (snapshot: AgentSnapshot) => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<AgentSnapshot>((resolvePromise, rejectPromise) => {
            resolve = resolvePromise;
            reject = rejectPromise;
        });
        let waiter: SnapshotWaiter;
        const timer = setTimeout(() => {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            reject(new SnapshotTimeoutError(`The agent service did not send a snapshot for session ${this.sessionId} within ${Math.round(timeoutMs / 1000)} seconds.`));
        }, timeoutMs);
        timer.unref?.();
        waiter = { promise, resolve, reject, timer };
        if (register) {
            this.waiters.push(waiter);
        }
        return waiter;
    }

    protected clearWaiter(waiter: SnapshotWaiter): void {
        clearTimeout(waiter.timer);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
            this.waiters.splice(index, 1);
        }
    }

    protected resolveSnapshot(snapshot: AgentSnapshot): void {
        const open = this.openWaiter;
        this.openWaiter = undefined;
        if (open) {
            clearTimeout(open.timer);
            open.resolve(snapshot);
        }
        for (const waiter of [...this.waiters]) {
            this.clearWaiter(waiter);
            waiter.resolve(snapshot);
        }
    }

    protected rejectPending(error: Error): void {
        const open = this.openWaiter;
        this.openWaiter = undefined;
        if (open) {
            clearTimeout(open.timer);
            open.reject(error);
        }
        for (const waiter of [...this.waiters]) {
            this.clearWaiter(waiter);
            waiter.reject(error);
        }
    }

    protected clearOpening(promise: Promise<AgentSnapshot>): void {
        if (this.opening?.promise === promise) {
            this.opening = undefined;
        }
    }

    protected disposeSocket(error: Error): void {
        const socket = this.socket;
        this.socket = undefined;
        this.rejectPending(error);
        if (!socket) {
            return;
        }
        for (const event of ['message', 'error', 'close'] as const) {
            socket.removeAllListeners(event);
        }
        // Closing during the handshake reports an error; the no-op listener keeps it from
        // becoming an unhandled WebSocket error event.
        socket.on('error', () => undefined);
        socket.close();
    }
}

function sameOpenOptions(left: OpenSessionOptions, right: OpenSessionOptions): boolean {
    return left.start === right.start && left.message === right.message && left.leafEntryId === right.leafEntryId;
}

/** Drops the service-only snapshot fields and merges blocking and background questions. */
export function toAgentSnapshot(session: ServiceSnapshotSession): AgentSnapshot {
    const {
        backgroundQuestions,
        approvals: _approvals,
        cacheRetention: _cacheRetention,
        modelPresetId: _modelPresetId,
        activity: _activity,
        modelSpeed: _modelSpeed,
        ...rest
    } = session;
    const questions = [...(rest.questions ?? []), ...(backgroundQuestions ?? [])];
    return { ...rest, questions };
}
