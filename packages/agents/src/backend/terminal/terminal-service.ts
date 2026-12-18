import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { IDisposable, IPty } from 'node-pty';
import * as pty from 'node-pty';
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../../common/agent-terminals';
import { ensureNodePtySpawnHelpers } from './node-pty-spawn-helper';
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
    process: IPty;
    chunks: Array<{ start: number; data: string }>;
    offset: number;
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
        let processPty: IPty;
        try {
            processPty = pty.spawn(shell.executable, shell.args, { name: 'xterm-256color', cwd: workspace, cols, rows, env: shell.env });
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            this.log(`Cannot start the terminal shell ${shell.executable}: ${detail}`);
            throw fail(`Cannot start the terminal shell ${shell.executable}: ${detail}`, 500);
        }
        const number = (this.nextTitle.get(workspace) ?? 0) + 1;
        this.nextTitle.set(workspace, number);
        const info: TerminalInfo = { id: randomUUID(), title: `Terminal ${number}`, createdAt: new Date().toISOString(), status: 'running', shell: shell.executable, cols, rows };
        const handle: TerminalHandle = { info, process: processPty, chunks: [], offset: 0, subscriptions: new Map(), listeners: [] };
        let workspaceHandles = this.handles.get(workspace);
        if (!workspaceHandles) this.handles.set(workspace, workspaceHandles = new Map());
        workspaceHandles.set(info.id, handle);
        handle.listeners.push(processPty.onData((data) => {
            handle.chunks.push({ start: handle.offset, data });
            handle.offset += data.length;
            this.notify(handle, { type: 'data', data, offset: handle.offset });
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
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > handle.offset) throw invalidOffset();
        // Each chunk stores its UTF-16 start, so attach only joins the requested suffix.
        let low = 0;
        let high = handle.chunks.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            const chunk = handle.chunks[middle]!;
            if (chunk.start + chunk.data.length <= offset) low = middle + 1;
            else high = middle;
        }
        const data = handle.chunks.slice(low).map((chunk, index) => index === 0 ? chunk.data.slice(Math.max(0, offset - chunk.start)) : chunk.data).join('');
        const token = Symbol('terminal-subscription');
        handle.subscriptions.set(token, listener);
        return {
            snapshot: { terminal: { ...handle.info }, data, offset: handle.offset },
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
        handle.chunks = [];
    }
}
