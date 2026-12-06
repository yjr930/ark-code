import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RawData } from 'ws';
import type { AgentsFrame } from '../common/agents-api.js';

/**
 * Runtime boundary for the Web gateway.
 *
 * The gateway owns transport only. A host bridge supplies commands and agents
 * frames, which keeps the Fastify layer independent of the agent runtime.
 */
export interface RuntimePort {
    call(method: string, params: unknown): Promise<unknown>;
    subscribe(listener: (frame: AgentsFrame) => void): () => void;
}

export interface WebSocketRequest {
    type: 'request';
    id: string | number;
    method: string;
    params?: unknown;
}

export interface WebSocketError {
    code: string;
    message: string;
    details?: unknown;
}

export type WebSocketResponse =
    | { type: 'response'; id: string | number; result: unknown }
    | { type: 'response'; id: string | number; error: WebSocketError };

export interface AgentWebSocketOptions {
    runtime: RuntimePort;
    isAuthenticated(request: FastifyRequest): boolean;
    path?: string;
    heartbeatMs?: number;
}

export const AGENT_WEBSOCKET_PATH = '/ws/agent';
const WS_OPEN = 1;

export function registerAgentWebSocket(app: FastifyInstance, options: AgentWebSocketOptions): void {
    const path = options.path ?? AGENT_WEBSOCKET_PATH;
    const heartbeatMs = options.heartbeatMs ?? 30_000;

    app.get(path, { websocket: true }, (socket, request) => {
        if (!options.isAuthenticated(request)) {
            socket.close(1008, 'Authentication required');
            return;
        }

        let alive = true;
        let heartbeat: NodeJS.Timeout | undefined;
        let unsubscribe: () => void = () => undefined;
        try {
            unsubscribe = options.runtime.subscribe(frame => {
                send(socket, frame);
            });
        } catch (error) {
            app.log.error({ err: error }, 'cannot subscribe to the agent runtime');
            socket.close(1011, 'Runtime subscription failed');
            return;
        }

        if (heartbeatMs > 0) {
            heartbeat = setInterval(() => {
                if (!alive) {
                    socket.terminate();
                    return;
                }
                alive = false;
                try {
                    socket.ping();
                } catch {
                    socket.terminate();
                }
            }, heartbeatMs);
            heartbeat.unref?.();
        }

        socket.on('pong', () => {
            alive = true;
        });

        socket.on('message', data => {
            alive = true;
            void handleMessage(data);
        });

        socket.on('close', () => {
            if (heartbeat) {
                clearInterval(heartbeat);
            }
            unsubscribe();
        });

        socket.on('error', error => {
            app.log.warn({ err: error }, 'agent WebSocket error');
        });

        async function handleMessage(data: RawData): Promise<void> {
            let parsed: unknown;
            try {
                parsed = JSON.parse(rawDataToText(data));
            } catch {
                sendResponse({ type: 'response', id: '', error: { code: 'invalid_json', message: 'Message must be valid JSON' } });
                return;
            }
            if (!isRecord(parsed) || parsed.type !== 'request') {
                sendResponse({
                    type: 'response',
                    id: typeof parsed === 'object' && parsed !== null && 'id' in parsed && isValidId((parsed as { id?: unknown }).id)
                        ? (parsed as { id: string | number }).id
                        : '',
                    error: { code: 'invalid_envelope', message: 'Message must be a request envelope' }
                });
                return;
            }
            const id = parsed.id;
            const method = parsed.method;
            if (!isValidId(id) || typeof method !== 'string' || !method.trim()) {
                sendResponse({
                    type: 'response',
                    id: isValidId(id) ? id : '',
                    error: { code: 'invalid_request', message: 'Request requires a string id and a method name' }
                });
                return;
            }
            try {
                const result = await options.runtime.call(method, parsed.params);
                sendResponse({ type: 'response', id, result: result === undefined ? null : result });
            } catch (error) {
                sendResponse({
                    type: 'response',
                    id,
                    error: {
                        code: errorCode(error),
                        message: errorMessage(error)
                    }
                });
            }
        }

        function sendResponse(response: WebSocketResponse): void {
            send(socket, response);
        }
    });
}

function send(socket: { readyState: number; send(data: string): void }, payload: unknown): void {
    if (socket.readyState !== WS_OPEN) {
        return;
    }
    try {
        socket.send(JSON.stringify(payload));
    } catch {
        // The close handler releases the subscription; a failed send needs no response.
    }
}

function rawDataToText(data: RawData): string {
    if (typeof data === 'string') {
        return data;
    }
    if (Array.isArray(data)) {
        return Buffer.concat(data).toString('utf8');
    }
    if (data instanceof ArrayBuffer) {
        return Buffer.from(new Uint8Array(data)).toString('utf8');
    }
    return data.toString('utf8');
}

function isValidId(value: unknown): value is string | number {
    return (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function errorCode(error: unknown): string {
    if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
        return (error as { code: string }).code;
    }
    return 'runtime_error';
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
