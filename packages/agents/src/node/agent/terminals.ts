import { randomUUID } from 'node:crypto';
import type { IDisposable, IPty } from 'node-pty';
import pty from 'node-pty';
import type { TerminalDimensions, TerminalInfo, TerminalSnapshot } from '../../common/agent-terminals';
import { defaultTerminalSettings, resolveTerminalShell, type TerminalSettings } from './terminal-shells';

interface TerminalHandle {
    info: TerminalInfo;
    process: IPty;
    chunks: Array<{ start: number; data: string }>;
    offset: number;
    listeners: IDisposable[];
}

export interface TerminalManagerOptions {
    /** Terminal working directory for a workspace id; the active workspace when omitted. */
    resolveWorkspace(workspaceId?: string): string;
    /** Shell profile; defaults to `auto`, which picks pwsh or powershell on Windows. */
    getSettings?(): TerminalSettings;
    onData(terminalId: string, data: string, offset: number): void;
    onExit(terminalId: string, exitCode: number): void;
    onClosed(terminalId: string): void;
}

const MIN_COLS = 2;
const MIN_ROWS = 1;

function fail(message: string): Error {
    return Object.assign(new Error(message), { statusCode: 400 });
}

function dimension(value: unknown, fallback: number, minimum: number): number {
    if (value === undefined) {
        return fallback;
    }
    if (!Number.isSafeInteger(value) || (value as number) < minimum) {
        throw fail(`Terminal dimension must be an integer of at least ${minimum}`);
    }
    return value as number;
}

/**
 * Pseudo terminals owned by one agents host.
 *
 * Handles are grouped by workspace so switching folders keeps the terminals of the
 * previous workspace alive. Each handle keeps the output chunks it produced, which lets
 * a client attach with an offset and receive only the missing suffix.
 */
export class TerminalManager {
    private readonly handles = new Map<string, Map<string, TerminalHandle>>();
    private readonly nextTitle = new Map<string, number>();
    private disposed = false;

    constructor(private readonly options: TerminalManagerOptions) {
    }

    list(workspaceId: string): TerminalInfo[] {
        return [...(this.handles.get(workspaceId)?.values() ?? [])].map(handle => ({ ...handle.info }));
    }

    create(workspaceId: string, dimensions: TerminalDimensions = {}): TerminalInfo {
        if (this.disposed) {
            throw fail('The agents host is shutting down');
        }
        const cols = dimension(dimensions.cols, 100, MIN_COLS);
        const rows = dimension(dimensions.rows, 30, MIN_ROWS);
        const shell = resolveTerminalShell(this.options.getSettings?.() ?? defaultTerminalSettings());
        const processPty = pty.spawn(shell.executable, shell.args, {
            name: 'xterm-256color',
            cwd: this.options.resolveWorkspace(workspaceId),
            cols,
            rows,
            env: shell.env
        });
        const number = (this.nextTitle.get(workspaceId) ?? 0) + 1;
        this.nextTitle.set(workspaceId, number);
        const info: TerminalInfo = {
            id: randomUUID(),
            title: `Terminal ${number}`,
            createdAt: new Date().toISOString(),
            status: 'running',
            shell: shell.executable,
            cols,
            rows
        };
        const handle: TerminalHandle = { info, process: processPty, chunks: [], offset: 0, listeners: [] };
        let workspaceHandles = this.handles.get(workspaceId);
        if (!workspaceHandles) {
            this.handles.set(workspaceId, workspaceHandles = new Map());
        }
        workspaceHandles.set(info.id, handle);
        handle.listeners.push(processPty.onData(data => {
            handle.chunks.push({ start: handle.offset, data });
            handle.offset += data.length;
            this.options.onData(info.id, data, handle.offset);
        }));
        handle.listeners.push(processPty.onExit(({ exitCode }) => {
            info.status = 'exited';
            info.exitCode = exitCode;
            this.options.onExit(info.id, exitCode);
        }));
        return { ...info };
    }

    /** Replays the buffered output after `offset` so a late client catches up. */
    attach(workspaceId: string, terminalId: string, requestedOffset = 0): TerminalSnapshot {
        const handle = this.get(workspaceId, terminalId);
        if (!Number.isSafeInteger(requestedOffset) || requestedOffset < 0 || requestedOffset > handle.offset) {
            throw fail('Terminal offset must be a non-negative integer within the output history');
        }
        const offset = requestedOffset;
        let low = 0;
        let high = handle.chunks.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            const chunk = handle.chunks[middle]!;
            if (chunk.start + chunk.data.length <= offset) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        // Offset arithmetic uses UTF-16 lengths, the same unit xterm counts internally.
        const data = handle.chunks
            .slice(low)
            .map((chunk, index) => index === 0 ? chunk.data.slice(Math.max(0, offset - chunk.start)) : chunk.data)
            .join('');
        return { terminal: { ...handle.info }, data, offset: handle.offset };
    }

    write(workspaceId: string, terminalId: string, data: string): void {
        const handle = this.get(workspaceId, terminalId);
        if (handle.info.status === 'running') {
            handle.process.write(data);
        }
    }

    resize(workspaceId: string, terminalId: string, cols: unknown, rows: unknown): TerminalInfo {
        const handle = this.get(workspaceId, terminalId);
        const nextCols = dimension(cols, handle.info.cols, MIN_COLS);
        const nextRows = dimension(rows, handle.info.rows, MIN_ROWS);
        if (handle.info.status === 'running') {
            handle.process.resize(nextCols, nextRows);
        }
        handle.info.cols = nextCols;
        handle.info.rows = nextRows;
        return { ...handle.info };
    }

    close(workspaceId: string, terminalId: string): void {
        const handle = this.get(workspaceId, terminalId);
        this.release(workspaceId, terminalId, handle);
        this.options.onClosed(terminalId);
    }

    closeWorkspace(workspaceId: string): void {
        for (const [terminalId, handle] of [...(this.handles.get(workspaceId) ?? [])]) {
            this.release(workspaceId, terminalId, handle);
            this.options.onClosed(handle.info.id);
        }
        this.nextTitle.delete(workspaceId);
    }

    dispose(): void {
        this.disposed = true;
        for (const workspaceId of [...this.handles.keys()]) {
            this.closeWorkspace(workspaceId);
        }
        this.handles.clear();
        this.nextTitle.clear();
    }

    private get(workspaceId: string, terminalId: string): TerminalHandle {
        const handle = this.handles.get(workspaceId)?.get(terminalId);
        if (!handle) {
            throw fail('Unknown terminal');
        }
        return handle;
    }

    private release(workspaceId: string, terminalId: string, handle: TerminalHandle): void {
        const workspaceHandles = this.handles.get(workspaceId);
        if (workspaceHandles?.get(terminalId) !== handle) {
            return;
        }
        workspaceHandles.delete(terminalId);
        if (!workspaceHandles.size) {
            this.handles.delete(workspaceId);
        }
        for (const listener of handle.listeners) {
            listener.dispose();
        }
        handle.listeners = [];
        if (handle.info.status === 'running') {
            try {
                handle.process.kill();
            } catch {
                // The PTY may already be exiting.
            }
        }
        handle.chunks = [];
    }
}
