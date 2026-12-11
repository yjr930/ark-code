import type WebSocket from 'ws';
import type { AgentsFrame } from '../../common/agents-api';
import type { TerminalInfo, TerminalSnapshot } from '../../common/agent-terminals';
import type { AgentServiceHttp } from './http';
import type { ServiceTerminalFrame } from './types';

const TERMINAL_READY_TIMEOUT_MS = 15_000;
const OPEN_STATE = 1;

interface ReadyWaiter {
    resolve: (snapshot: TerminalSnapshot) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

/**
 * One terminal WebSocket of one workspace.
 *
 * `attach` waits for the `ready` frame, which carries the replayed output and the offset.
 * Later output frames carry the service offset, so the IDE view can reconnect without
 * duplicating text.
 */
export class TerminalStream {

    protected socket: WebSocket | undefined;
    protected readyWaiter: ReadyWaiter | undefined;
    protected terminalValue: TerminalInfo | undefined;
    protected workspaceValue: string | undefined;

    constructor(
        readonly terminalId: string,
        protected readonly httpProvider: () => AgentServiceHttp,
        protected readonly emit: (frame: AgentsFrame) => void
    ) { }

    get terminal(): TerminalInfo | undefined {
        return this.terminalValue;
    }

    get workspaceId(): string | undefined {
        return this.workspaceValue;
    }

    get isOpen(): boolean {
        return this.socket !== undefined && this.socket.readyState === OPEN_STATE;
    }

    /** Connects to the terminal and resolves with the replayed output and offset. */
    async attach(workspaceId: string, offset = 0): Promise<TerminalSnapshot> {
        this.rejectReady(new Error(`Terminal ${this.terminalId} was reattached.`));
        this.closeSocket();
        this.workspaceValue = workspaceId;
        const path = `/ws/terminal/${encodeURIComponent(workspaceId)}/${encodeURIComponent(this.terminalId)}?offset=${Math.max(0, Math.trunc(offset))}`;

        let resolveReady!: (snapshot: TerminalSnapshot) => void;
        let rejectReady!: (error: Error) => void;
        const promise = new Promise<TerminalSnapshot>((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
        });
        const timer = setTimeout(() => {
            this.readyWaiter = undefined;
            rejectReady(new Error(`The agent service did not attach terminal ${this.terminalId} within ${Math.round(TERMINAL_READY_TIMEOUT_MS / 1000)} seconds.`));
        }, TERMINAL_READY_TIMEOUT_MS);
        timer.unref?.();
        this.readyWaiter = { resolve: resolveReady, reject: rejectReady, timer };

        let socket: WebSocket;
        try {
            socket = this.httpProvider().createWebSocket(path, TERMINAL_READY_TIMEOUT_MS);
        } catch (error) {
            this.clearReadyWaiter();
            throw error instanceof Error ? error : new Error(String(error));
        }
        this.socket = socket;
        socket.on('message', (raw: WebSocket.RawData) => {
            if (this.socket === socket) {
                this.handleMessage(raw.toString());
            }
        });
        socket.on('error', (error: Error) => {
            if (this.socket !== socket) {
                return;
            }
            console.warn(`[agent-service] terminal ${this.terminalId} WebSocket error: ${error.message}`);
        });
        socket.on('close', () => {
            if (this.socket !== socket) {
                return;
            }
            this.socket = undefined;
            this.terminalValue = undefined;
            this.rejectReady(new Error(`The agent service closed terminal ${this.terminalId}.`));
            this.emit({ type: 'terminal', terminalId: this.terminalId, event: 'closed' });
        });
        return promise;
    }

    write(data: string): void {
        if (!this.send({ type: 'input', data })) {
            throw new Error(`Terminal ${this.terminalId} is not attached to the agent service.`);
        }
    }

    /** Sends the new dimensions and returns the terminal info with the updated size. */
    resize(cols: number, rows: number): TerminalInfo {
        const terminal = this.terminalValue;
        if (!terminal) {
            throw new Error(`Terminal ${this.terminalId} is not attached to the agent service.`);
        }
        this.send({ type: 'resize', cols, rows });
        this.terminalValue = { ...terminal, cols, rows };
        return { ...this.terminalValue };
    }

    close(): void {
        this.rejectReady(new Error(`Terminal ${this.terminalId} was detached.`));
        this.closeSocket();
    }

    protected send(message: { type: string; data?: string; cols?: number; rows?: number }): boolean {
        const socket = this.socket;
        if (!socket || socket.readyState !== OPEN_STATE) {
            return false;
        }
        socket.send(JSON.stringify(message));
        return true;
    }

    protected handleMessage(raw: string): void {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            console.warn(`[agent-service] ignored a malformed terminal frame for ${this.terminalId}.`);
            return;
        }
        if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
            return;
        }
        const frame = parsed as ServiceTerminalFrame;
        switch (frame.type) {
            case 'ready': {
                this.terminalValue = frame.terminal;
                const waiter = this.readyWaiter;
                this.readyWaiter = undefined;
                if (waiter) {
                    clearTimeout(waiter.timer);
                    waiter.resolve({ terminal: frame.terminal, data: frame.data ?? '', offset: frame.offset ?? 0 });
                }
                return;
            }
            case 'output':
                this.emit({
                    type: 'terminal',
                    terminalId: this.terminalId,
                    event: 'data',
                    data: frame.data,
                    offset: frame.offset
                });
                return;
            case 'exit':
                if (this.terminalValue) {
                    this.terminalValue = { ...this.terminalValue, status: 'exited', exitCode: frame.exitCode };
                }
                this.emit({ type: 'terminal', terminalId: this.terminalId, event: 'exit', exitCode: frame.exitCode });
                return;
            case 'closed':
                this.terminalValue = undefined;
                this.rejectReady(new Error(`The agent service closed terminal ${this.terminalId}.`));
                this.emit({ type: 'terminal', terminalId: this.terminalId, event: 'closed' });
                this.closeSocket();
                return;
            case 'error': {
                const message = frame.message || `The agent service reported a terminal error for ${this.terminalId}.`;
                this.emit({ type: 'notice', message });
                this.rejectReady(new Error(message));
                this.terminalValue = undefined;
                this.emit({ type: 'terminal', terminalId: this.terminalId, event: 'closed' });
                this.closeSocket();
                return;
            }
            default:
                return;
        }
    }

    protected clearReadyWaiter(): void {
        const waiter = this.readyWaiter;
        this.readyWaiter = undefined;
        if (waiter) {
            clearTimeout(waiter.timer);
        }
    }

    protected rejectReady(error: Error): void {
        const waiter = this.readyWaiter;
        this.readyWaiter = undefined;
        if (!waiter) {
            return;
        }
        clearTimeout(waiter.timer);
        waiter.reject(error);
    }

    protected closeSocket(): void {
        const socket = this.socket;
        this.socket = undefined;
        if (!socket) {
            return;
        }
        for (const event of ['message', 'error', 'close'] as const) {
            socket.removeAllListeners(event);
        }
        socket.on('error', () => undefined);
        socket.close();
    }
}
