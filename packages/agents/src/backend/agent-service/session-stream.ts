import type WebSocket from 'ws';
import type { AgentsFrame, OpenSessionOptions } from '../../common/agents-api';
import type { AgentSnapshot } from '../../common/agents-types';
import type { AgentServiceHttp } from './http';
import type { ServiceAgentFrame, ServiceSessionCommand, ServiceSnapshotSession } from './types';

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
class SnapshotTimeoutError extends Error {
    /** Transport code the session failure classifier reads. */
    readonly code = 'ETIMEDOUT';
}

/** The service closed a session socket from its side. */
class SessionStreamClosedError extends Error {
    /** Transport code the session failure classifier reads. */
    readonly code = 'ECONNRESET';
}

/**
 * One agent WebSocket of one Session.
 *
 * The stream connects without `stream=2`, so the service sends full `agent-event` objects and
 * full snapshots. Frames are translated into the IDE frame union and handed to the owning
 * RPC facade, which forwards them to its single client.
 */
export class SessionStream {

    protected socket: WebSocket | undefined;
    protected opening: { waiter: SnapshotWaiter; pushFirstSnapshot: boolean } | undefined;
    protected readonly waiters: SnapshotWaiter[] = [];
    protected snapshotValue: AgentSnapshot | undefined;
    protected optionsValue: OpenSessionOptions = {};
    protected workspaceValue: string | undefined;

    constructor(
        readonly sessionId: string,
        protected readonly httpProvider: () => AgentServiceHttp,
        protected readonly emit: (frame: AgentsFrame) => void,
        /** Receives stream failures, so the connection can report a degraded phase. */
        protected readonly reportFailure?: (error: unknown) => void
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

    /** Explicit RPCs return the first snapshot directly. Automatic opens need a pushed frame. */
    async open(workspaceId: string, options: OpenSessionOptions = {}, firstSnapshot: 'push' | 'rpc' = 'push'): Promise<AgentSnapshot> {
        if (this.opening && this.workspaceValue === workspaceId && sameOpenOptions(this.optionsValue, options)) {
            this.opening.pushFirstSnapshot ||= firstSnapshot === 'push';
            return this.opening.waiter.promise;
        }
        this.disposeSocket(new Error('The session stream was reopened.'));
        this.workspaceValue = workspaceId;
        this.optionsValue = { ...options };

        const path = sessionStreamPath(workspaceId, this.sessionId, options, false);

        let socket: WebSocket;
        try {
            socket = this.httpProvider().createWebSocket(path, SNAPSHOT_OPEN_TIMEOUT_MS);
        } catch (error) {
            throw error instanceof Error ? error : new Error(String(error));
        }
        this.socket = socket;
        const waiter = this.createWaiter(SNAPSHOT_OPEN_TIMEOUT_MS, false);
        this.opening = { waiter, pushFirstSnapshot: firstSnapshot === 'push' };
        void waiter.promise.catch(error => this.reportFailure?.(error));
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
            this.reportFailure?.(error);
        });
        socket.on('close', () => {
            if (this.socket !== socket) {
                return;
            }
            this.socket = undefined;
            this.snapshotValue = undefined;
            // The facade reports every connection loss that is not caused by a service command,
            // so a closed socket does not add a second notice to the session.
            this.rejectPending(new SessionStreamClosedError('The connection to the Ark Code agent service for this session was closed.'));
        });
        return waiter.promise;
    }

    /** Closes the socket; the recorded options stay available for a reconnect. */
    close(): void {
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
        const socket = this.socket;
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
            if (error instanceof SnapshotTimeoutError && this.socket === socket && this.isOpen && this.snapshotValue) {
                console.warn(`[agent-service] session ${this.sessionId} did not answer ${command.type}; using the cached snapshot.`);
                return this.snapshotValue;
            }
            this.reportFailure?.(error);
            throw error;
        }
    }

    protected handleMessage(raw: string): void {
        const frame = readServiceFrame(raw, this.sessionId);
        if (!frame) {
            return;
        }
        switch (frame.type) {
            case 'snapshot': {
                if (!frame.session) {
                    console.warn(`[agent-service] ignored a snapshot without a session for ${this.sessionId}.`);
                    return;
                }
                const snapshot = toAgentSnapshot(frame.session);
                this.snapshotValue = snapshot;
                const push = !this.opening || this.opening.pushFirstSnapshot || this.waiters.length > 0;
                this.resolveSnapshot(snapshot);
                if (push) {
                    this.emit({ type: 'snapshot', sessionId: this.sessionId, snapshot });
                }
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
            case 'prompt-ack':
                this.emit({
                    type: 'promptAck',
                    sessionId: this.sessionId,
                    clientId: frame.clientId,
                    status: frame.status,
                    ...(frame.itemId ? { itemId: frame.itemId } : {}),
                    ...(frame.error ? { error: frame.error } : {})
                });
                return;
            case 'subagent-state':
                this.emit({ type: 'subagents', sessionId: this.sessionId, state: frame.subagents });
                return;
            case 'model-speed':
                this.emit({ type: 'modelSpeed', sessionId: this.sessionId, modelSpeed: frame.modelSpeed });
                return;
            case 'model-presets':
                this.emit({ type: 'modelPresets', modelPresets: frame.modelPresets });
                return;
            case 'session-meta':
                this.emit({ type: 'sessionMeta', sessionId: this.sessionId, groups: frame.groups });
                return;
            case 'notice':
                this.emit({ type: 'notice', sessionId: this.sessionId, message: frame.message ?? '' });
                return;
            case 'session-deleted':
                this.disposeSocket(new Error(`Session ${this.sessionId} was deleted.`));
                this.emit({ type: 'sessionDeleted', sessionId: this.sessionId });
                return;
            case 'error': {
                const message = frame.message || 'The agent service reported an error.';
                this.emit({ type: 'notice', sessionId: this.sessionId, message });
                this.rejectPending(new Error(message));
                return;
            }
            case 'ping':
                return;
            default:
                return;
        }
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
            const error = new SnapshotTimeoutError(`The agent service did not send a snapshot for session ${this.sessionId} within ${Math.round(timeoutMs / 1000)} seconds.`);
            if (this.opening?.waiter === waiter) {
                // Retire this socket before a late snapshot can reach the client or a retry.
                this.disposeSocket(error);
                return;
            }
            this.clearWaiter(waiter);
            reject(error);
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
        const open = this.opening?.waiter;
        this.opening = undefined;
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
        const open = this.opening?.waiter;
        this.opening = undefined;
        if (open) {
            clearTimeout(open.timer);
            open.reject(error);
        }
        for (const waiter of [...this.waiters]) {
            this.clearWaiter(waiter);
            waiter.reject(error);
        }
    }

    protected disposeSocket(error: Error): void {
        const socket = this.socket;
        this.socket = undefined;
        this.snapshotValue = undefined;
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

/**
 * Reads the latest snapshot of a Session over a snapshot-only connection.
 *
 * `oneShot=1` allows a display-only result for the cache. Older services ignore it and honor
 * `snapshotsOnly=1`; close locally after the first frame in either case. The Web client uses
 * snapshotsOnly without oneShot for a continuous subscription.
 *
 * Failures reject like `SessionStream.open` rejects: an error frame rejects with its message, a
 * closed socket rejects with the connection message and a missing snapshot with a timeout.
 */
export async function readSessionSnapshot(
    httpProvider: () => AgentServiceHttp,
    workspaceId: string,
    sessionId: string,
    /** Receives stream failures, so the connection can report a degraded phase. */
    reportFailure?: (error: unknown) => void
): Promise<AgentSnapshot> {
    const socket = httpProvider().createWebSocket(sessionStreamPath(workspaceId, sessionId, {}, true), SNAPSHOT_OPEN_TIMEOUT_MS);
    return await new Promise<AgentSnapshot>((resolve, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (error?: Error, snapshot?: AgentSnapshot): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            for (const event of ['message', 'error', 'close'] as const) {
                socket.removeAllListeners(event);
            }
            // Closing during the handshake reports an error; the no-op listener keeps it from
            // becoming an unhandled WebSocket error event.
            socket.on('error', () => undefined);
            socket.close();
            if (snapshot) {
                resolve(snapshot);
                return;
            }
            const failure = error ?? new Error(`The agent service did not send a snapshot for session ${sessionId}.`);
            reportFailure?.(failure);
            reject(failure);
        };
        timer = setTimeout(() => finish(new SnapshotTimeoutError(`The agent service did not send a snapshot for session ${sessionId} within ${Math.round(SNAPSHOT_OPEN_TIMEOUT_MS / 1000)} seconds.`)), SNAPSHOT_OPEN_TIMEOUT_MS);
        timer.unref?.();
        socket.on('message', (raw: WebSocket.RawData) => {
            const frame = readServiceFrame(raw.toString(), sessionId);
            if (!frame) {
                return;
            }
            if (frame.type === 'snapshot') {
                if (!frame.session) {
                    console.warn(`[agent-service] ignored a snapshot without a session for ${sessionId}.`);
                    return;
                }
                finish(undefined, toAgentSnapshot(frame.session));
            } else if (frame.type === 'error') {
                finish(new Error(frame.message || 'The agent service reported an error.'));
            }
        });
        socket.on('error', (error: Error) => finish(error instanceof Error ? error : new Error(String(error))));
        socket.on('close', () => finish(new SessionStreamClosedError('The connection to the Ark Code agent service for this session was closed.')));
    });
}

function sessionStreamPath(workspaceId: string, sessionId: string, options: OpenSessionOptions, snapshotOnly: boolean): string {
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
    if (snapshotOnly) {
        params.set('snapshotsOnly', '1');
        params.set('oneShot', '1');
    }
    const query = params.toString();
    return `/ws/agent/${encodeURIComponent(workspaceId)}/${encodeURIComponent(sessionId)}${query ? `?${query}` : ''}`;
}

/** Parses one service frame; a malformed frame stays ignored like the regular stream ignores it. */
function readServiceFrame(raw: string, sessionId: string): ServiceAgentFrame | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        console.warn(`[agent-service] ignored a malformed frame for session ${sessionId}.`);
        return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
        return undefined;
    }
    return parsed as ServiceAgentFrame;
}

function sameOpenOptions(left: OpenSessionOptions, right: OpenSessionOptions): boolean {
    return left.start === right.start && left.message === right.message && left.leafEntryId === right.leafEntryId;
}

/**
 * Keeps every service field of the snapshot and the two question lists apart.
 * Services that predate `backgroundQuestions` sent background groups inside `questions`;
 * for those the background groups are merged back in, so their cards stay reachable.
 */
export function toAgentSnapshot(session: ServiceSnapshotSession): AgentSnapshot {
    const { backgroundQuestions, ...rest } = session;
    if (backgroundQuestions === undefined) {
        return rest;
    }
    return { ...rest, backgroundQuestions };
}
