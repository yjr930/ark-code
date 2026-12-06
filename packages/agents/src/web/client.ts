import type { AgentsClient, AgentsFrame, AgentsService } from '../common/agents-api';

export interface WebClientRuntime {
    service: AgentsService;
    connection: AgentsClient;
    connect(): Promise<void>;
    close(): void;
    /**
     * Called when a connection that dropped (or never opened) is restored, so
     * the shell can recover session and workspace state once per reconnect.
     */
    onReconnect?: () => void;
}

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 10000;

/**
 * Browser transport for the agent host.
 *
 * Commands use the same names and argument order as the desktop RPC service.
 * The gateway forwards `params` as an argument array, responses carry the same
 * request id, and runtime frames arrive as plain AgentsFrame objects.
 *
 * A dropped socket is retried with 1s, 2s, 4s, … capped at 10s. A hidden page
 * starts a reconnect attempt immediately when it becomes visible again.
 */
export function createWebClient(): WebClientRuntime {
    const listeners = new Set<(frame: AgentsFrame) => void>();
    const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    let socket: WebSocket | undefined;
    let connecting: Promise<void> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectAttempt = 0;
    let closedByUser = false;
    let recoveryPending = false;
    let sequence = 0;
    let reconnectHandler: (() => void) | undefined;

    const connection: AgentsClient = {
        onFrame(frame: AgentsFrame): void {
            for (const listener of [...listeners]) {
                try {
                    listener(frame);
                } catch {
                    // One broken subscriber must not stop the other views.
                }
            }
        }
    };

    const request = (method: string, args: unknown[]): Promise<unknown> => {
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('The agent connection is not open.'));
        }
        // JSON converts undefined array entries to null. Optional trailing arguments
        // must be omitted so the host applies its own defaults.
        const params = [...args];
        while (params.length > 0 && params[params.length - 1] === undefined) {
            params.pop();
        }
        sequence += 1;
        const id = `web-${sequence}`;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            try {
                socket!.send(JSON.stringify({ type: 'request', id, method, params }));
            } catch (error) {
                pending.delete(id);
                reject(error instanceof Error ? error : new Error('The agent request could not be sent.'));
            }
        });
    };

    const service = new Proxy({}, {
        get: (_target, property) => {
            if (typeof property !== 'string') {
                return undefined;
            }
            return (...args: unknown[]) => request(property, args);
        }
    }) as AgentsService;

    const rejectPending = (message: string): void => {
        const entries = [...pending.values()];
        pending.clear();
        for (const entry of entries) {
            entry.reject(new Error(message));
        }
    };

    const clearReconnect = (): void => {
        if (reconnectTimer !== undefined) {
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
        }
    };

    const scheduleReconnect = (): void => {
        if (closedByUser || reconnectTimer !== undefined) {
            return;
        }
        const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            if (closedByUser) {
                return;
            }
            void openSocket().catch(() => scheduleReconnect());
        }, delay);
    };

    const handleMessage = (event: MessageEvent): void => {
        let payload: unknown;
        try {
            payload = JSON.parse(String(event.data));
        } catch {
            return;
        }
        if (!payload || typeof payload !== 'object') {
            return;
        }
        const record = payload as Record<string, unknown>;
        if (record.type === 'response') {
            const id = String(record.id ?? '');
            const entry = pending.get(id);
            if (!entry) {
                return;
            }
            pending.delete(id);
            const error = record.error as { message?: string } | undefined;
            if (error) {
                entry.reject(new Error(error.message || 'The agent host rejected the request.'));
            } else {
                entry.resolve(record.result);
            }
            return;
        }
        connection.onFrame(payload as AgentsFrame);
    };

    const openSocket = (): Promise<void> => {
        if (socket && socket.readyState === WebSocket.OPEN) {
            return Promise.resolve();
        }
        if (connecting) {
            return connecting;
        }
        const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const next = new WebSocket(`${protocol}//${location.host}/ws/agent`);
        socket = next;
        let resolveConnect: () => void = () => undefined;
        let rejectConnect: (error: Error) => void = () => undefined;
        const promise = new Promise<void>((resolve, reject) => {
            resolveConnect = resolve;
            rejectConnect = reject;
        });
        connecting = promise;
        next.addEventListener('open', () => {
            if (connecting === promise) {
                connecting = undefined;
            }
            reconnectAttempt = 0;
            resolveConnect();
            if (recoveryPending && !closedByUser) {
                recoveryPending = false;
                try {
                    reconnectHandler?.();
                } catch {
                    // Recovery failures surface through the shell's own error state.
                }
            }
        }, { once: true });
        next.addEventListener('error', () => {
            if (connecting === promise) {
                connecting = undefined;
            }
            rejectConnect(new Error('Cannot connect to the agent host.'));
        }, { once: true });
        next.addEventListener('message', handleMessage);
        next.addEventListener('close', () => {
            const wasCurrent = socket === next;
            if (wasCurrent) {
                socket = undefined;
            }
            if (connecting === promise) {
                connecting = undefined;
            }
            if (!wasCurrent) {
                return;
            }
            rejectPending('The agent connection closed. Pending requests were cancelled.');
            if (!closedByUser) {
                recoveryPending = true;
                scheduleReconnect();
            }
        });
        return promise;
    };

    const resumeWhenVisible = (): void => {
        if (document.visibilityState !== 'visible' || closedByUser) {
            return;
        }
        if (socket && socket.readyState === WebSocket.OPEN) {
            return;
        }
        if (connecting) {
            return;
        }
        clearReconnect();
        reconnectAttempt = 0;
        void openSocket().catch(() => scheduleReconnect());
    };

    document.addEventListener('visibilitychange', resumeWhenVisible);

    const runtime: WebClientRuntime = {
        service,
        connection,
        get onReconnect(): (() => void) | undefined {
            return reconnectHandler;
        },
        set onReconnect(handler: (() => void) | undefined) {
            reconnectHandler = handler;
        },
        connect(): Promise<void> {
            closedByUser = false;
            clearReconnect();
            return openSocket();
        },
        close(): void {
            closedByUser = true;
            clearReconnect();
            reconnectAttempt = 0;
            const current = socket;
            socket = undefined;
            connecting = undefined;
            rejectPending('The agent connection was closed.');
            current?.close();
        }
    };
    return runtime;
}
