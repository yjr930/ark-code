import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { IDisposable } from 'node-pty';
import * as pty from 'node-pty';
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../../common/agent-terminals';
import { ensureNodePtySpawnHelpers } from './node-pty-spawn-helper';
import { spawnIdePty, type TerminalProcess } from './rust-pty';
import { TerminalHistory } from './terminal-history';
import { defaultTerminalSettings, resolveTerminalShell, type TerminalSettings } from './terminal-shells';

export type LocalTerminalEvent =
    | { type: 'data'; data: string; offset: number }
    | { type: 'exit'; exitCode: number }
    | { type: 'closed' };

export interface LocalTerminalSession {
    readonly snapshot: TerminalSnapshot;
    dispose(): void;
}

interface TerminalHandle {
    info: TerminalInfo;
    process: TerminalProcess;
    history: TerminalHistory;
    subscriptions: Map<symbol, (event: LocalTerminalEvent) => void>;
    listeners: IDisposable[];
}

const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function dimension(value: unknown, fallback: number, minimum: number): number {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || (value as number) < minimum) throw fail(`Terminal dimension must be an integer of at least ${minimum}`);
    return value as number;
}

function invalidOffset(): Error {
    return Object.assign(new Error('Terminal offset must be a non-negative integer within the output history'), { statusCode: 400, code: 'INVALID_OFFSET' });
}

/**
 * Local terminal host of the IDE Theia backend.
 *
 * One instance lives for the whole backend process. Terminals are keyed by the resolved
 * workspace directory path and the terminal id, and subscribers receive events directly
 * instead of through a WebSocket.
 */
export class LocalTerminalHost {
    private readonly handles = new Map<string, Map<string, TerminalHandle>>();
    private readonly nextTitle = new Map<string, number>();
    private readonly log: (message: string) => void;

    constructor(log?: (message: string) => void) {
        this.log = log ?? (() => undefined);
        const repaired = ensureNodePtySpawnHelpers({
            onError: (path, error) => this.log(`Cannot restore the execute bit on ${path}: ${error instanceof Error ? error.message : String(error)}`)
        });
        for (const helper of repaired) this.log(`Restored the execute bit on ${helper} so node-pty can start a terminal.`);
    }

    list(workspacePath: string): TerminalInfo[] {
        return [...(this.handles.get(resolve(workspacePath))?.values() ?? [])].map((handle) => ({ ...handle.info }));
    }

    create(workspacePath: string, settings: TerminalSettings = defaultTerminalSettings(), dimensions: TerminalDimensions = {}): TerminalInfo {
        const workspace = resolve(workspacePath);
        const cols = dimension(dimensions.cols, 100, 2);
        const rows = dimension(dimensions.rows, 30, 1);
        const shell = resolveTerminalShell(settings);
        let processPty: TerminalProcess;
        try {
            const options = { cwd: workspace, cols, rows, env: shell.env };
            processPty = spawnIdePty({ ...shell, ...options },
                () => pty.spawn(shell.executable, shell.args, { name: 'xterm-256color', ...options }), this.log);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            this.log(`Cannot start the terminal shell ${shell.executable}: ${detail}`);
            throw fail(`Cannot start the terminal shell ${shell.executable}: ${detail}`, 500);
        }
        const number = (this.nextTitle.get(workspace) ?? 0) + 1;
        this.nextTitle.set(workspace, number);
        const info: TerminalInfo = { id: randomUUID(), title: `Terminal ${number}`, createdAt: new Date().toISOString(), status: 'running', shell: shell.executable, cols, rows };
        const handle: TerminalHandle = { info, process: processPty, history: new TerminalHistory(), subscriptions: new Map(), listeners: [] };
        let workspaceHandles = this.handles.get(workspace);
        if (!workspaceHandles) this.handles.set(workspace, workspaceHandles = new Map());
        workspaceHandles.set(info.id, handle);
        handle.listeners.push(processPty.onData((data) => {
            handle.history.append(data);
            this.notify(handle, { type: 'data', data, offset: handle.history.offset });
        }));
        handle.listeners.push(processPty.onExit(({ exitCode }) => {
            info.status = 'exited';
            info.exitCode = exitCode;
            this.notify(handle, { type: 'exit', exitCode });
        }));
        return { ...info };
    }

    attach(workspacePath: string, terminalId: string, offset: number, listener: (event: LocalTerminalEvent) => void): LocalTerminalSession {
        const handle = this.get(workspacePath, terminalId);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > handle.history.offset) throw invalidOffset();
        const snapshot = { terminal: { ...handle.info }, ...handle.history.replay(offset) };
        const token = Symbol('terminal-subscription');
        handle.subscriptions.set(token, listener);
        return {
            snapshot,
            dispose: () => {
                handle.subscriptions.delete(token);
            }
        };
    }

    write(workspacePath: string, terminalId: string, data: string): void {
        const handle = this.get(workspacePath, terminalId);
        if (handle.info.status === 'running') handle.process.write(data);
    }

    resize(workspacePath: string, terminalId: string, cols: number, rows: number): TerminalInfo {
        const handle = this.get(workspacePath, terminalId);
        const nextCols = dimension(cols, handle.info.cols, 2);
        const nextRows = dimension(rows, handle.info.rows, 1);
        if (handle.info.status === 'running') handle.process.resize(nextCols, nextRows);
        Object.assign(handle.info, { cols: nextCols, rows: nextRows });
        return { ...handle.info };
    }

    rename(workspacePath: string, terminalId: string, title: string): TerminalInfo {
        if (typeof title !== 'string') throw fail('Terminal title is required', 400);
        const trimmed = title.trim();
        if (!trimmed) throw fail('Terminal title is required', 400);
        if (trimmed.length > 80) throw fail('Terminal title must be 80 characters or fewer', 400);
        const handle = this.get(workspacePath, terminalId);
        handle.info.title = trimmed;
        return { ...handle.info };
    }

    close(workspacePath: string, terminalId: string): void {
        const workspace = resolve(workspacePath);
        this.release(workspace, terminalId, this.get(workspacePath, terminalId));
    }

    dispose(): void {
        for (const [workspace, handles] of [...this.handles]) {
            for (const [terminalId, handle] of [...handles]) {
                try {
                    this.release(workspace, terminalId, handle);
                } catch {
                    /* Dispose releases the remaining terminals when one release fails. */
                }
            }
        }
        this.nextTitle.clear();
    }

    private get(workspacePath: string, terminalId: string): TerminalHandle {
        const handle = this.handles.get(resolve(workspacePath))?.get(terminalId);
        if (!handle) throw fail('Unknown terminal', 404);
        return handle;
    }

    private notify(handle: TerminalHandle, event: LocalTerminalEvent): void {
        for (const listener of [...handle.subscriptions.values()]) {
            try {
                listener(event);
            } catch {
                /* Subscriber failures do not stop delivery to other subscribers. */
            }
        }
    }

    private release(workspacePath: string, terminalId: string, handle: TerminalHandle): void {
        if (this.handles.get(workspacePath)?.get(terminalId) !== handle) return;
        this.handles.get(workspacePath)!.delete(terminalId);
        if (!this.handles.get(workspacePath)!.size) this.handles.delete(workspacePath);
        for (const listener of handle.listeners) listener.dispose();
        handle.listeners = [];
        this.notify(handle, { type: 'closed' });
        handle.subscriptions.clear();
        if (handle.info.status === 'running') {
            try {
                handle.process.kill();
            } catch {
                /* PTY exit may already be in progress. */
            }
        }
        handle.history.clear();
    }
}
