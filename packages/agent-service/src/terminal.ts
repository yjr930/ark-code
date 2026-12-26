import { randomUUID } from "node:crypto";
import type { IDisposable } from "node-pty";
import pty from "node-pty";
import type { WebSocket } from "ws";
import { canSendSocket, closeSocket, sendJson as send } from "./outbound-flow.js";
import type { WorkspaceDefinition } from "./config.js";
import { ensureNodePtySpawnHelpers } from "./node-pty-spawn-helper.js";
import { spawnServicePty, type TerminalProcess } from "./rust-pty-loader.js";
import { TerminalHistory } from "./terminal-history.js";
import { defaultTerminalSettings, resolveTerminalShell, type TerminalSettings } from "./terminal-shells.js";

export interface TerminalInfo {
  id: string;
  title: string;
  createdAt: string;
  status: "running" | "exited";
  exitCode?: number;
  shell: string;
  cols: number;
  rows: number;
}
interface TerminalHandle {
  info: TerminalInfo;
  process: TerminalProcess;
  history: TerminalHistory;
  subscriptions: Map<WebSocket, () => void>;
  listeners: IDisposable[];
  temporary: boolean;
}
const terminalExitTimeoutMs = 8000;
const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
function processHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
function dimension(value: unknown, fallback: number, minimum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw fail(`Terminal dimension must be an integer of at least ${minimum}`);
  return value as number;
}

export class TerminalService {
  private readonly handles = new Map<string, Map<string, TerminalHandle>>();
  private readonly nextTitle = new Map<string, number>();
  constructor(
    private readonly workspaces: { get(id: string): WorkspaceDefinition },
    private readonly log: (message: string) => void = () => undefined
  ) {
    const repaired = ensureNodePtySpawnHelpers({
      onError: (path, error) => this.log(`Cannot restore the execute bit on ${path}: ${error instanceof Error ? error.message : String(error)}`)
    });
    for (const helper of repaired) this.log(`Restored the execute bit on ${helper} so node-pty can start a terminal.`);
  }

  memoryStats(): { loaded: number; running: number; webSockets: number; historyBufferBytes: number } {
    let loaded = 0;
    let running = 0;
    let webSockets = 0;
    let historyBufferBytes = 0;
    for (const handles of this.handles.values()) {
      loaded += handles.size;
      for (const handle of handles.values()) {
        if (handle.info.status === "running") running++;
        webSockets += handle.subscriptions.size;
        historyBufferBytes += handle.history.allocatedBytes;
      }
    }
    return { loaded, running, webSockets, historyBufferBytes };
  }

  list(workspaceId: string): TerminalInfo[] {
    this.workspaces.get(workspaceId);
    return [...(this.handles.get(workspaceId)?.values() ?? [])].filter((handle) => !handle.temporary).map((handle) => ({ ...handle.info }));
  }

  create(workspaceId: string, settings: TerminalSettings = defaultTerminalSettings(), dimensions: { cols?: number; rows?: number } = {}): TerminalInfo {
    const workspace = this.workspaces.get(workspaceId);
    const cols = dimension(dimensions.cols, 100, 2);
    const rows = dimension(dimensions.rows, 30, 1);
    const shell = resolveTerminalShell(settings);
    let processPty: TerminalProcess;
    try {
      const options = { cwd: workspace.path, cols, rows, env: shell.env };
      processPty = spawnServicePty({ ...shell, ...options },
        () => pty.spawn(shell.executable, shell.args, { name: "xterm-256color", ...options }), this.log);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.log(`Cannot start the terminal shell ${shell.executable}: ${detail}`);
      throw fail(`Cannot start the terminal shell ${shell.executable}: ${detail}`, 500);
    }
    const number = (this.nextTitle.get(workspaceId) ?? 0) + 1;
    this.nextTitle.set(workspaceId, number);
    const info: TerminalInfo = { id: randomUUID(), title: `Terminal ${number}`, createdAt: new Date().toISOString(), status: "running", shell: shell.executable, cols, rows };
    const handle: TerminalHandle = { info, process: processPty, history: new TerminalHistory(), subscriptions: new Map(), listeners: [], temporary: false };
    let workspaceHandles = this.handles.get(workspaceId);
    if (!workspaceHandles) this.handles.set(workspaceId, workspaceHandles = new Map());
    workspaceHandles.set(info.id, handle);
    handle.listeners.push(processPty.onData((data) => {
      handle.history.append(data);
      for (const socket of handle.subscriptions.keys()) send(socket, { type: "output", data, offset: handle.history.offset });
    }));
    handle.listeners.push(processPty.onExit(({ exitCode }) => {
      info.status = "exited";
      info.exitCode = exitCode;
      for (const socket of handle.subscriptions.keys()) send(socket, { type: "exit", exitCode });
      if (handle.temporary) this.release(workspaceId, info.id, handle);
    }));
    return { ...info };
  }

  private get(workspaceId: string, terminalId: string): TerminalHandle {
    this.workspaces.get(workspaceId);
    const handle = this.handles.get(workspaceId)?.get(terminalId);
    if (!handle) throw fail("Unknown terminal", 404);
    return handle;
  }

  connect(workspaceId: string, terminalId: string, socket: WebSocket, requestedOffset: unknown = 0, supportsWindow = false): () => void {
    const handle = this.get(workspaceId, terminalId);
    const valid = typeof requestedOffset === "number" ? Number.isSafeInteger(requestedOffset) : typeof requestedOffset === "string" && /^\d+$/.test(requestedOffset) && Number.isSafeInteger(Number(requestedOffset));
    const offset = Number(requestedOffset);
    if (!valid || offset < 0 || offset > handle.history.offset) {
      send(socket, { type: "error", code: "INVALID_OFFSET", message: "Terminal offset must be a non-negative integer within the output history", offset: handle.history.offset });
      closeSocket(socket, 1008, "Invalid terminal offset");
      return () => undefined;
    }
    if (!canSendSocket(socket)) return () => undefined;
    const replay = handle.history.replay(offset);
    if (!supportsWindow && replay.historyStart !== undefined) {
      // Legacy clients retry a gap from the same expired offset.
      send(socket, { type: "error", code: "HISTORY_EXPIRED", message: "Earlier terminal output has expired. Reload the page to resume from the available history." });
      closeSocket(socket, 1008, "Terminal history expired");
      return () => undefined;
    }
    if (!send(socket, { type: "ready", terminal: { ...handle.info }, ...replay })) return () => undefined;
    if (handle.info.status === "exited" && !send(socket, { type: "exit", exitCode: handle.info.exitCode })) return () => undefined;
    const onMessage = (raw: Buffer) => {
      try {
        const message = JSON.parse(raw.toString()) as { type?: string; data?: unknown; cols?: unknown; rows?: unknown };
        if (message.type === "input" && typeof message.data === "string") {
          if (handle.info.status === "running") handle.process.write(message.data);
        } else if (message.type === "resize") {
          const cols = dimension(message.cols, handle.info.cols, 2);
          const rows = dimension(message.rows, handle.info.rows, 1);
          if (handle.info.status === "running") handle.process.resize(cols, rows);
          Object.assign(handle.info, { cols, rows });
        } else throw fail("Invalid terminal message");
      } catch (error) { send(socket, { type: "error", message: error instanceof Error ? error.message : "Invalid terminal message" }); }
    };
    const disconnect = () => {
      socket.off("message", onMessage);
      socket.off("close", disconnect);
      handle.subscriptions.delete(socket);
    };
    handle.subscriptions.get(socket)?.();
    handle.subscriptions.set(socket, disconnect);
    socket.on("message", onMessage);
    socket.on("close", disconnect);
    return disconnect;
  }

  close(workspaceId: string, terminalId: string): void {
    this.release(workspaceId, terminalId, this.get(workspaceId, terminalId));
  }

  private release(workspaceId: string, terminalId: string, handle: TerminalHandle): void {
    if (this.handles.get(workspaceId)?.get(terminalId) !== handle) return;
    this.handles.get(workspaceId)!.delete(terminalId);
    if (!this.handles.get(workspaceId)!.size) this.handles.delete(workspaceId);
    for (const listener of handle.listeners) listener.dispose();
    handle.listeners = [];
    for (const [socket, disconnect] of [...handle.subscriptions]) {
      send(socket, { type: "closed" });
      disconnect();
      closeSocket(socket);
    }
    if (handle.info.status === "running") {
      try { handle.process.kill(); } catch { /* PTY exit may already be in progress. */ }
    }
    handle.history.clear();
  }

  private async releaseAndWait(workspaceId: string, handle: TerminalHandle): Promise<void> {
    const { info, process: terminal } = handle;
    if (info.status === "exited") return this.release(workspaceId, info.id, handle);
    // The adapter learns the shell PID asynchronously. During startup only its
    // exit event can confirm cancellation, never a signal to a placeholder PID.
    const hasExited = () => terminal.pid !== undefined && terminal.pid > 0 && processHasExited(terminal.pid);
    let listener: IDisposable | undefined;
    let poll: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        // Register separately before release disposes the regular listeners and requests termination.
        listener = terminal.onExit(({ exitCode }) => {
          if (process.platform !== "win32" || exitCode !== undefined || hasExited()) resolve();
        });
        // On Windows node-pty can close the output pipe before exit or omit the exit event after kill.
        if (process.platform === "win32") {
          poll = setInterval(() => { if (hasExited()) resolve(); }, 100);
        }
        timeout = setTimeout(() => {
          if (hasExited()) resolve();
          else reject(fail(`Timed out after ${terminalExitTimeoutMs} ms waiting for ${info.title} (PID ${terminal.pid ?? "pending"}) in workspace ${workspaceId} to exit`, 500));
        }, terminalExitTimeoutMs);
        this.release(workspaceId, info.id, handle);
      });
    } finally {
      listener?.dispose();
      clearInterval(poll);
      clearTimeout(timeout);
    }
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    const handles = [...(this.handles.get(workspaceId)?.values() ?? [])];
    this.nextTitle.delete(workspaceId);
    const results = await Promise.allSettled(handles.map((handle) => this.releaseAndWait(workspaceId, handle)));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  dispose(): void {
    for (const [workspaceId, handles] of this.handles) {
      for (const [terminalId, handle] of handles) this.release(workspaceId, terminalId, handle);
    }
    this.nextTitle.clear();
  }

  openTemporary(workspaceId: string, socket: WebSocket, settings: TerminalSettings = defaultTerminalSettings()): () => void {
    const terminal = this.create(workspaceId, settings);
    const handle = this.get(workspaceId, terminal.id);
    handle.temporary = true;
    const disconnect = this.connect(workspaceId, terminal.id, socket);
    const close = () => {
      socket.off("close", close);
      disconnect();
      if (this.handles.get(workspaceId)?.has(terminal.id)) this.release(workspaceId, terminal.id, handle);
    };
    if (handle.subscriptions.has(socket)) socket.on("close", close);
    else close();
    return close;
  }
}

// Release smoke clients keep their connection-scoped PTY lifecycle.
export function openTerminal(socket: WebSocket, cwd: string): () => void {
  const service = new TerminalService({ get: () => ({ id: "temporary", name: "Temporary terminal", path: cwd }) });
  return service.openTemporary("temporary", socket);
}
