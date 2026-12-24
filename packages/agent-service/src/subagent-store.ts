import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureWorkspaceAgentDirectory, type WorkspaceDefinition } from "./config.js";
import { internalMessageLink, internalSessionLink, parsePiArkLink, pinnedPiArkLink } from "./internal-links.js";
import { isSubagentActive, type SubagentOrigin, type SubagentRun, type SubagentSessionState, type SubagentTask } from "./subagent-types.js";

/** How many serialized run documents the store keeps in memory to skip unchanged writes. */
const SERIALIZED_LIMIT = 64;

/**
 * The serialized run that the write decision compares, without the write counter and without the
 * `updatedAt` of the tasks. The revision only grows on a write and a progress event of `subagents.ts`
 * bumps `updatedAt` while tool output streams, so a comparison that includes them would never match
 * and no write would ever be skipped. Every other field selects what the document reports; the last
 * `updatedAt` is persisted by the next write that a real change causes.
 */
function comparableContent(run: SubagentRun): string {
  return JSON.stringify({ ...run, revision: 0, tasks: run.tasks.map((task) => ({ ...task, updatedAt: undefined })) }, null, 2);
}

/** A workspace moved before it had a persistent identity can have a new registration id. */
function rebindRunLinks(run: SubagentRun, workspaceId: string): void {
  function movedLink(value: unknown, sessionId: string) {
    const target = typeof value === "string" ? parsePiArkLink(value) : undefined;
    if (!target?.sessionId || target.sessionId !== sessionId || target.workspaceId === workspaceId) return;
    const link = target.messageId
      ? internalMessageLink(workspaceId, sessionId, target.messageId)
      : internalSessionLink(workspaceId, sessionId);
    return { oldWorkspaceId: target.workspaceId, link: pinnedPiArkLink(link, target.leafEntryId) };
  }

  const parent = movedLink(run.parentLink, run.parentSessionId);
  if (parent) run.parentLink = parent.link;
  for (const task of run.tasks) {
    const session = movedLink(task.sessionLink, task.sessionId);
    if (session) task.sessionLink = session.link;
    const result = movedLink(task.resultLink, task.sessionId);
    if (result) task.resultLink = result.link;

    // References can point outside this workspace, even to a session with the same id.
    if (!parent || !Array.isArray(task.references)) continue;
    for (const reference of task.references) {
      const source = movedLink(reference?.link, run.parentSessionId);
      if (source?.oldWorkspaceId === parent.oldWorkspaceId) reference.link = source.link;
    }
  }
}

interface TaskSource { run: SubagentRun; task: SubagentTask }

// Equal timestamps keep the first run in store order and the first matching task within that run.
function isNewerRun(run: SubagentRun, current: TaskSource | undefined): boolean {
  return !current || run.createdAt.localeCompare(current.run.createdAt) > 0;
}

/** Build once per Session list request. A deleted winner still supplies live handle details. */
export function indexSubagentTasks(runs: Iterable<SubagentRun>): ReadonlyMap<string, TaskSource> {
  const latest = new Map<string, TaskSource>();
  for (const run of runs) {
    for (const task of run.tasks) {
      if (isNewerRun(run, latest.get(task.sessionId))) latest.set(task.sessionId, { run, task });
    }
  }
  return latest;
}

export function subagentOrigin(source: TaskSource | undefined): SubagentOrigin | undefined {
  if (!source || source.task.deleted) return undefined;
  const { run, task } = source;
  return { runId: run.id, parentSessionId: run.parentSessionId, parentLink: run.parentLink, parentLeafEntryId: run.parentLeafEntryId, parentDeleted: run.parentDeleted, title: task.title, state: task.state };
}

export class SubagentStore {
  private readonly loaded = new Map<string, Promise<Map<string, SubagentRun>>>();
  private readonly records = new Map<string, Map<string, SubagentRun>>();
  private readonly writes = new Map<string, Promise<void>>();
  /**
   * Comparison payload of the last write per run, oldest write first, keyed by workspace path and run
   * id. A run document is 5–24 KB while one progress event changes a few hundred bytes, so this
   * payload is the base for skipping an unchanged write.
   */
  private readonly written = new Map<string, string>();

  memoryStats(): { workspaces: number; runs: number; serializedRuns: number; pendingWrites: number } {
    let runs = 0;
    for (const records of this.records.values()) runs += records.size;
    return { workspaces: this.loaded.size, runs, serializedRuns: this.written.size, pendingWrites: this.writes.size };
  }

  async load(workspace: WorkspaceDefinition): Promise<Map<string, SubagentRun>> {
    const { path } = workspace;
    const cached = this.loaded.get(path);
    if (cached) return cached;
    const loading = this.loadWorkspace(workspace);
    this.loaded.set(path, loading);
    loading.catch(() => {
      if (this.loaded.get(path) === loading) this.clearWorkspace(path);
    });
    return loading;
  }

  /** Call after subagent work stops. A load can still be recovering interrupted tasks on disk. */
  async releaseWorkspace({ path }: WorkspaceDefinition): Promise<void> {
    const loading = this.loaded.get(path);
    if (!loading) return;
    await loading.catch(() => undefined); // The load caller receives the error and load() clears partial records.
    const prefix = `${path}\u0000`;
    while (this.loaded.get(path) === loading) {
      const pending: Promise<void>[] = [];
      for (const [key, write] of this.writes) if (key.startsWith(prefix)) pending.push(write);
      if (!pending.length) {
        this.clearWorkspace(path);
        return;
      }
      await Promise.allSettled(pending);
    }
  }

  private async loadWorkspace(workspace: WorkspaceDefinition): Promise<Map<string, SubagentRun>> {
    const directory = await ensureWorkspaceAgentDirectory(workspace, "subagent-runs");
    const records = new Map<string, SubagentRun>();
    this.records.set(workspace.path, records);
    for (const name of await readdir(directory)) {
      if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
      const path = join(directory, name);
      const content = await readFile(path, "utf8");
      const run = JSON.parse(content) as SubagentRun;
      if (run.version !== 1 || `${run.id}.json` !== name || !Array.isArray(run.tasks)) throw new Error(`Invalid subagent record: ${name}`);
      rebindRunLinks(run, workspace.id);
      records.set(run.id, run);
      let changed = false;
      for (const task of run.tasks) if (isSubagentActive(task.state)) {
        task.state = "interrupted";
        task.finishedAt = new Date().toISOString();
        task.updatedAt = task.finishedAt;
        task.error = "The service stopped before the delegated task finished. Delegate a new task to continue.";
        task.currentTool = undefined;
        changed = true;
      }
      if (changed) await this.save(workspace, run);
      // Compare future saves against the rebound run so link migration alone never triggers a write.
      else this.rememberWritten(`${workspace.path}\u0000${run.id}`, comparableContent(run));
    }
    return records;
  }

  /**
   * Persists one run. Progress events arrive several times per second while tool output streams, and
   * most of them repeat the state that is already on disk, so a run whose comparison payload equals
   * the last write is skipped. The revision counter only grows on a write, which keeps the in-memory
   * run equal to the persisted document. A written document serializes twice: once for the comparison
   * and once with the new revision. The write path is unchanged and still writes a temp file plus a
   * rename, so a reader never sees a partial document.
   */
  async save(workspace: WorkspaceDefinition, run: SubagentRun): Promise<void> {
    this.records.get(workspace.path)!.set(run.id, run);
    const target = join(workspace.path, ".arkcode", "agents", "subagent-runs", `${run.id}.json`);
    const key = `${workspace.path}\u0000${run.id}`;
    const comparable = comparableContent(run);
    if (this.written.get(key) === comparable) {
      this.rememberWritten(key, comparable);
      return;
    }
    run.revision += 1;
    const content = JSON.stringify(run, null, 2) + "\n";
    this.rememberWritten(key, comparable);
    const previous = this.writes.get(key) || Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const temporary = `${target}.${process.pid}.tmp`;
      await writeFile(temporary, content, { mode: 0o600 });
      await rename(temporary, target);
    });
    this.writes.set(key, operation);
    try { await operation; }
    finally { if (this.writes.get(key) === operation) this.writes.delete(key); }
  }

  /**
   * Drops the remembered content of one run, so the next save writes the document even when it equals
   * the last one. A caller that removes a run record calls this to keep the memory bounded.
   */
  forget(workspace: WorkspaceDefinition, runId: string): void {
    this.written.delete(`${workspace.path}\u0000${runId}`);
  }

  /** Remembers the content of the last write and evicts the least recently written entry over the cap. */
  private rememberWritten(key: string, content: string): void {
    this.written.delete(key);
    this.written.set(key, content);
    while (this.written.size > SERIALIZED_LIMIT) {
      const oldest = this.written.keys().next();
      if (oldest.done) return;
      this.written.delete(oldest.value);
    }
  }

  private clearWorkspace(workspacePath: string): void {
    this.loaded.delete(workspacePath);
    this.records.delete(workspacePath);
    const prefix = `${workspacePath}\u0000`;
    for (const key of this.written.keys()) if (key.startsWith(prefix)) this.written.delete(key);
  }

  state(workspace: WorkspaceDefinition, sessionId: string): SubagentSessionState {
    const records = [...(this.records.get(workspace.path)?.values() || [])];
    const origin = subagentOrigin(this.findTask(workspace, sessionId));
    return {
      runs: records.filter((record) => record.parentSessionId === sessionId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      ...(origin ? { parentRuns: records.filter((record) => record.parentSessionId === origin.parentSessionId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), origin } : {}),
      managed: Boolean(origin && isSubagentActive(origin.state)),
    };
  }

  findTask(workspace: WorkspaceDefinition, sessionId: string): TaskSource | undefined {
    const records = this.records.get(workspace.path);
    if (!records) return undefined;
    let latest: TaskSource | undefined;
    for (const run of records.values()) {
      for (const task of run.tasks) {
        if (task.sessionId !== sessionId) continue;
        if (isNewerRun(run, latest)) latest = { run, task };
        break;
      }
    }
    return latest;
  }
}
