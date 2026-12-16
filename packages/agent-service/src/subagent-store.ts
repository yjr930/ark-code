import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureWorkspaceAgentDirectory, type WorkspaceDefinition } from "./config.js";
import { internalMessageLink, internalSessionLink, parsePiArkLink, pinnedPiArkLink } from "./internal-links.js";
import { isSubagentActive, type SubagentRun, type SubagentSessionState } from "./subagent-types.js";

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

  async load(workspace: WorkspaceDefinition): Promise<Map<string, SubagentRun>> {
    let loading = this.loaded.get(workspace.path);
    if (!loading) {
      loading = this.loadWorkspace(workspace);
      this.loaded.set(workspace.path, loading);
      loading.catch(() => { this.loaded.delete(workspace.path); });
    }
    return loading;
  }

  private async loadWorkspace(workspace: WorkspaceDefinition): Promise<Map<string, SubagentRun>> {
    // A retried load reads the records again, so the remembered content of this workspace is stale.
    this.forgetWorkspace(workspace.path);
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
    const previous = this.writes.get(target) || Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const temporary = `${target}.${process.pid}.tmp`;
      await writeFile(temporary, content, { mode: 0o600 });
      await rename(temporary, target);
    });
    this.writes.set(target, operation);
    try { await operation; }
    finally { if (this.writes.get(target) === operation) this.writes.delete(target); }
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

  /** Drops remembered content of every run of one workspace, used when the records are loaded again. */
  private forgetWorkspace(workspacePath: string): void {
    const prefix = `${workspacePath}\u0000`;
    for (const key of [...this.written.keys()]) if (key.startsWith(prefix)) this.written.delete(key);
  }

  state(workspace: WorkspaceDefinition, sessionId: string): SubagentSessionState {
    const records = [...(this.records.get(workspace.path)?.values() || [])];
    const source = this.findTask(workspace, sessionId);
    const run = source?.task.deleted ? undefined : source?.run;
    const task = run ? source?.task : undefined;
    return {
      runs: records.filter((record) => record.parentSessionId === sessionId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      ...(run ? { parentRuns: records.filter((record) => record.parentSessionId === run.parentSessionId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) } : {}),
      ...(run && task ? { origin: { runId: run.id, parentSessionId: run.parentSessionId, parentLink: run.parentLink, parentLeafEntryId: run.parentLeafEntryId, parentDeleted: run.parentDeleted, title: task.title, state: task.state } } : {}),
      managed: Boolean(task && isSubagentActive(task.state)),
    };
  }

  findTask(workspace: WorkspaceDefinition, sessionId: string) {
    const records = [...(this.records.get(workspace.path)?.values() || [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const run of records) {
      const task = run.tasks.find((item) => item.sessionId === sessionId);
      if (task) return { run, task };
    }
    return undefined;
  }
}
