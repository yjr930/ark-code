import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { crc32 } from "node:zlib";
import type { WorkspaceDefinition } from "./config.js";
import type { RunSummary } from "./subagent-store.js";

// Fixed slots bound service-wide storage. A collision evicts the other workspace's cache;
// only an exact match of BOTH the registered id and canonical path can reuse summaries.
const SLOTS = 64;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_RUNS = 8192;
const VERSION = 1;

interface CachedRun { stamp: string; summary: RunSummary }

function stamp(stats: BigIntStats): string | undefined {
  if (!stats.isFile() || stats.nlink !== 1n) return undefined;
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

export async function recordStamp(path: string): Promise<string | undefined> {
  try { return stamp(await lstat(path, { bigint: true })); }
  catch { return undefined; }
}

// Reject active tasks, malformed legacy fields and nested data even on the write path.
function cacheable(run: RunSummary): boolean {
  const text = (value: unknown) => typeof value === "string" && value.length <= 4096;
  const optional = (value: unknown) => value === undefined || text(value);
  const flag = (value: unknown) => value === undefined || typeof value === "boolean";
  return text(run.id) && text(run.createdAt) && text(run.parentSessionId) && optional(run.parentLink)
    && optional(run.parentLeafEntryId) && flag(run.parentDeleted) && Array.isArray(run.tasks) && run.tasks.length <= 256
    && run.tasks.every((task) => text(task.sessionId) && optional(task.title) && flag(task.deleted)
      && optional(task.startedAt) && optional(task.updatedAt) && optional(task.finishedAt)
      && (task.state === "completed" || task.state === "failed" || task.state === "cancelled" || task.state === "interrupted"));
}

async function readSnapshot(path: string, identity: string): Promise<Map<string, CachedRun>> {
  const before = await lstat(path, { bigint: true });
  const expected = stamp(before);
  if (!expected || before.size > MAX_BYTES) return new Map();
  const file = await open(path, "r");
  try {
    if (stamp(await file.stat({ bigint: true })) !== expected) return new Map();
    // A growing file must never turn a bounded cache read into an unbounded readFile.
    const data = Buffer.alloc(Number(before.size));
    const { bytesRead } = await file.read(data);
    if (bytesRead !== data.length || await recordStamp(path) !== expected) return new Map();
    const snapshot = JSON.parse(data.toString("utf8"));
    if (snapshot.version !== VERSION || snapshot.identity !== identity || !Array.isArray(snapshot.runs) || snapshot.runs.length > MAX_RUNS) return new Map();
    const entries = new Map<string, CachedRun>();
    for (const row of snapshot.runs) {
      if (typeof row.stamp !== "string" || !cacheable(row.summary) || entries.has(row.summary.id)) return new Map();
      entries.set(row.summary.id, row);
    }
    return entries;
  } finally { await file.close(); }
}

/** One lazy scan owns this snapshot. It retains no run bodies or state between scans. */
export class SubagentSummaryIndex {
  private readonly next: CachedRun[] = [];
  private dirty = false;

  private constructor(private readonly path: string, private readonly identity: string, private readonly previous: Map<string, CachedRun>) {}

  static async open(home: string, workspace: WorkspaceDefinition, count: number): Promise<SubagentSummaryIndex | undefined> {
    if (!isAbsolute(home) || count === 0 || count > MAX_RUNS) return undefined;
    try {
      const [base, canonical] = await Promise.all([realpath(home), realpath(workspace.path)]);
      const directory = join(base, "subagent-summary-index");
      const fromWorkspace = relative(canonical, directory);
      if (!isAbsolute(fromWorkspace) && fromWorkspace !== ".." && !fromWorkspace.startsWith(`..${sep}`)) return undefined;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) return undefined;
      const identity = JSON.stringify([workspace.id, canonical]);
      const path = join(directory, `${crc32(identity) % SLOTS}.json`);
      const previous = await readSnapshot(path, identity).catch(() => new Map<string, CachedRun>());
      return new SubagentSummaryIndex(path, identity, previous);
    } catch { return undefined; }
  }

  lookup(id: string, stamp: string): RunSummary | undefined {
    const cached = this.previous.get(id);
    return cached?.stamp === stamp ? cached.summary : undefined;
  }

  remember(stamp: string, summary: RunSummary): void {
    if (this.previous.get(summary.id)?.stamp !== stamp) {
      if (!cacheable(summary)) return;
      this.dirty = true;
    }
    this.next.push({ stamp, summary });
  }

  async persist(): Promise<void> {
    if (!this.dirty && this.previous.size === this.next.length) return;
    try {
      const header = `{"version":${VERSION},"identity":${JSON.stringify(this.identity)},"runs":[`;
      let size = Buffer.byteLength(header) + 2;
      const rows: string[] = [];
      for (const entry of this.next) {
        const row = JSON.stringify(entry);
        size += Buffer.byteLength(row) + 1;
        if (size > MAX_BYTES) return;
        rows.push(row);
      }
      const content = `${header}${rows.join(",")}]}`;
      const temporary = `${this.path}.${process.pid}.tmp`;
      await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path);
    } catch {
      // A concurrent writer or unavailable cache does not affect the authoritative scan.
    }
  }
}
