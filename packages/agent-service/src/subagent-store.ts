import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureWorkspaceAgentDirectory, type WorkspaceDefinition } from "./config.js";
import { internalMessageLink, internalSessionLink, parsePiArkLink, pinnedPiArkLink } from "./internal-links.js";
import { recordStamp, SubagentSummaryIndex } from "./subagent-summary-index.js";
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

type TaskSummary = Pick<SubagentTask, "sessionId" | "title" | "state" | "deleted" | "startedAt" | "updatedAt" | "finishedAt">;
export interface RunSummary extends Pick<SubagentRun, "id" | "createdAt" | "parentSessionId" | "parentLink" | "parentLeafEntryId" | "parentDeleted"> {
  tasks: TaskSummary[];
}

function summarize({ id, createdAt, parentSessionId, parentLink, parentLeafEntryId, parentDeleted, tasks }: RunSummary): RunSummary {
  return {
    id, createdAt, parentSessionId, parentLink, parentLeafEntryId, parentDeleted,
    tasks: tasks.map(({ sessionId, title, state, deleted, startedAt, updatedAt, finishedAt }) =>
      ({ sessionId, title, state, deleted, startedAt, updatedAt, finishedAt })),
  };
}

interface TaskSource<R extends RunSummary = SubagentRun> { run: R; task: R["tasks"][number] }

// Equal timestamps keep the first run in store order and the first matching task within that run.
function isNewerRun(run: RunSummary, current: TaskSource<RunSummary> | undefined): boolean {
  return !current || run.createdAt.localeCompare(current.run.createdAt) > 0;
}

/** Build once per Session list request. A deleted winner still supplies live handle details. */
export function indexSubagentTasks<R extends RunSummary>(runs: Iterable<R>): ReadonlyMap<string, TaskSource<R>> {
  const latest = new Map<string, TaskSource<R>>();
  for (const run of runs) {
    for (const task of run.tasks) {
      if (isNewerRun(run, latest.get(task.sessionId))) latest.set(task.sessionId, { run, task });
    }
  }
  return latest;
}

export function subagentOrigin(source: TaskSource<RunSummary> | undefined): SubagentOrigin | undefined {
  if (!source || source.task.deleted) return undefined;
  const { run, task } = source;
  return { runId: run.id, parentSessionId: run.parentSessionId, parentLink: run.parentLink, parentLeafEntryId: run.parentLeafEntryId, parentDeleted: run.parentDeleted, title: task.title, state: task.state };
}

interface WorkspaceRuns {
  scan: Promise<string>;
  summaries: Map<string, RunSummary>;
  records: Map<string, SubagentRun>;
  full: boolean;
  hydration?: Promise<Map<string, SubagentRun>>;
}

async function readRun(directory: string, name: string, workspaceId: string): Promise<SubagentRun> {
  const run = JSON.parse(await readFile(join(directory, name), "utf8")) as SubagentRun;
  if (run.version !== 1 || `${run.id}.json` !== name || !Array.isArray(run.tasks)) throw new Error(`Invalid subagent record: ${name}`);
  rebindRunLinks(run, workspaceId);
  return run;
}

export class SubagentStore {
  private readonly loaded = new Map<string, WorkspaceRuns>();
  private readonly records = new Map<string, Map<string, SubagentRun>>();
  private readonly writes = new Map<string, Promise<void>>();
  /**
   * Comparison payload of the last write per run, oldest write first, keyed by workspace path and run
   * id. A run document is 5–24 KB while one progress event changes a few hundred bytes, so this
   * payload is the base for skipping an unchanged write.
   */
  private readonly written = new Map<string, string>();
  private summaryIndexHome?: string;

  /** Service startup opts in with its private Ark home, never a workspace setting. */
  enableSummaryIndex(arkHome: string): void {
    this.summaryIndexHome = arkHome;
  }

  memoryStats(): { workspaces: number; runs: number; serializedRuns: number; pendingWrites: number } {
    let runs = 0;
    for (const records of this.records.values()) runs += records.size;
    return { workspaces: this.loaded.size, runs, serializedRuns: this.written.size, pendingWrites: this.writes.size };
  }

  private workspace(workspace: WorkspaceDefinition, full: boolean): WorkspaceRuns {
    const { path } = workspace;
    const cached = this.loaded.get(path);
    if (cached) return cached;
    const records = new Map<string, SubagentRun>();
    const summaries = new Map<string, RunSummary>();
    const scan = this.scanWorkspace(workspace, records, summaries, full);
    const entry = { scan, summaries, records, full };
    this.records.set(path, records);
    this.loaded.set(path, entry);
    scan.catch(() => {
      if (this.loaded.get(path) === entry) this.clearWorkspace(path);
    });
    return entry;
  }

  private refreshSummaries(entry: WorkspaceRuns): ReadonlyMap<string, RunSummary> {
    // Full-load callers can add, remove or mutate entries on the returned Map directly.
    if (entry.full) entry.summaries.clear();
    for (const [id, run] of entry.records) entry.summaries.set(id, summarize(run));
    return entry.summaries;
  }

  async summaries(workspace: WorkspaceDefinition): Promise<ReadonlyMap<string, RunSummary>> {
    const entry = this.workspace(workspace, false);
    await entry.scan;
    return this.refreshSummaries(entry);
  }

  /** Return the shared full records, expanding the Session's families or all history if omitted. */
  async load(workspace: WorkspaceDefinition, sessionId?: string): Promise<Map<string, SubagentRun>> {
    const entry = this.workspace(workspace, sessionId === undefined);
    // Serialize expansions so overlapping families share reads and keep the same live run objects.
    const previous = entry.hydration;
    const loading = entry.scan.then(async (directory) => {
      if (previous) await previous.catch(() => undefined);
      if (!entry.full) await this.hydrate(workspace, entry, directory, sessionId);
      return entry.records;
    });
    entry.hydration = loading;
    try { return await loading; }
    finally { if (entry.hydration === loading) entry.hydration = undefined; }
  }

  private async hydrate(workspace: WorkspaceDefinition, entry: WorkspaceRuns, directory: string, sessionId?: string): Promise<void> {
    const summaries = this.refreshSummaries(entry);
    const parents = new Set<string>();
    if (sessionId !== undefined) {
      parents.add(sessionId);
      for (const run of summaries.values()) {
        if (run.tasks.some((task) => task.sessionId === sessionId)) parents.add(run.parentSessionId);
      }
    }

    const { records } = entry;
    const additions = new Map<string, SubagentRun>();
    for (const [id, run] of summaries) {
      if (records.has(id) || (sessionId !== undefined && !parents.has(run.parentSessionId))) continue;
      additions.set(id, await readRun(directory, `${id}.json`, workspace.id));
    }

    // Publish only after all reads succeed. A concurrent save wins over an older disk snapshot.
    for (const [id, run] of additions) {
      if (records.has(id)) continue;
      records.set(id, run);
      this.rememberWritten(`${workspace.path}\u0000${id}`, comparableContent(run));
    }
    if (additions.size) this.restoreOrder(entry);
    if (sessionId === undefined) entry.full = true;
  }

  /** Preserve file order for timestamp ties, keeping the same Map and its already ordered prefix. */
  private restoreOrder({ records, summaries }: WorkspaceRuns): void {
    const current = records.keys();
    let reordering = false;
    for (const id of summaries.keys()) {
      const run = records.get(id);
      if (!run || (!reordering && current.next().value === id)) continue;
      reordering = true;
      records.delete(id);
      records.set(id, run);
    }
  }

  /** Call after subagent work stops. A load can still be recovering interrupted tasks on disk. */
  async releaseWorkspace({ path }: WorkspaceDefinition): Promise<void> {
    const entry = this.loaded.get(path);
    if (!entry) return;
    await entry.scan.catch(() => undefined);
    const prefix = `${path}\u0000`;
    while (this.loaded.get(path) === entry) {
      const pending: Promise<unknown>[] = [];
      if (entry.hydration) pending.push(entry.hydration);
      for (const [key, write] of this.writes) if (key.startsWith(prefix)) pending.push(write);
      if (!pending.length) {
        this.clearWorkspace(path);
        return;
      }
      await Promise.allSettled(pending);
    }
  }

  private async scanWorkspace(workspace: WorkspaceDefinition, records: Map<string, SubagentRun>, summaries: Map<string, RunSummary>, full: boolean): Promise<string> {
    const directory = await ensureWorkspaceAgentDirectory(workspace, "subagent-runs");
    const names = (await readdir(directory)).filter((name) => /^[0-9a-f-]{36}\.json$/.test(name));
    const index = !full && this.summaryIndexHome ? await SubagentSummaryIndex.open(this.summaryIndexHome, workspace, names.length) : undefined;
    for (const name of names) {
      const id = name.slice(0, -5);
      const path = join(directory, name);
      let stamp = index && await recordStamp(path);
      if (records.has(id)) continue;
      if (index && stamp) {
        const cached = index.lookup(id, stamp);
        if (cached) {
          // Restore absent optionals and project only the same fields as a fresh read.
          const summary = summarize(cached);
          summaries.set(id, summary);
          index.remember(stamp, summary);
          continue;
        }
      }
      let run = await readRun(directory, name, workspace.id);
      if (stamp && stamp !== await recordStamp(path)) {
        // A concurrent replacement cannot supply the stamp for an earlier read.
        stamp = undefined;
        run = await readRun(directory, name, workspace.id);
      }
      if (records.has(run.id)) continue;
      let changed = false;
      for (const task of run.tasks) if (isSubagentActive(task.state)) {
        task.state = "interrupted";
        task.finishedAt = new Date().toISOString();
        task.updatedAt = task.finishedAt;
        task.error = "The service stopped before the delegated task finished. Delegate a new task to continue.";
        task.currentTool = undefined;
        changed = true;
      }
      const key = `${workspace.path}\u0000${run.id}`;
      if (changed) await this.write(workspace, run, key);
      if (records.has(run.id)) continue;
      if (full) {
        records.set(run.id, run);
        // Compare against the rebound run so link migration alone never triggers a write.
        this.rememberWritten(key, comparableContent(run));
      } else {
        const summary = summarize(run);
        summaries.set(run.id, summary);
        if (!changed && stamp) index?.remember(stamp, summary);
      }
    }
    await index?.persist();
    return directory;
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
    const entry = this.loaded.get(workspace.path)!;
    const cold = !entry.full && !entry.records.has(run.id) && entry.summaries.has(run.id);
    entry.records.set(run.id, run);
    entry.summaries.set(run.id, summarize(run));
    if (cold) this.restoreOrder(entry);
    const key = `${workspace.path}\u0000${run.id}`;
    const comparable = comparableContent(run);
    if (this.written.get(key) === comparable) {
      this.rememberWritten(key, comparable);
      return this.writes.get(key);
    }
    this.rememberWritten(key, comparable);
    return this.write(workspace, run, key);
  }

  private async write(workspace: WorkspaceDefinition, run: SubagentRun, key: string): Promise<void> {
    const target = join(workspace.path, ".arkcode", "agents", "subagent-runs", `${run.id}.json`);
    run.revision += 1;
    const content = JSON.stringify(run, null, 2) + "\n";
    const previous = this.writes.get(key) || Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const temporary = `${target}.${process.pid}.tmp`;
      await writeFile(temporary, content, { mode: 0o600 });
      await rename(temporary, target);
    });
    this.writes.set(key, operation);
    try { await operation; }
    catch (error) {
      if (this.writes.get(key) === operation) this.written.delete(key);
      throw error;
    }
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
