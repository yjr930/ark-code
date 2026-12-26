import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

interface SourceRequest {
  path: string;
  sessionId: string;
  entryId: string;
  messageId: string;
  leafEntryId: string;
}

type Status = "active" | "historical" | "missing";
type Worker = Pick<ChildProcess, "on" | "kill"> & Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout">;
type Resolve<T> = (value: T | undefined) => void;
// null is a valid fallback reply; undefined indicates a protocol error.
type Parse<T> = (line: string) => T | null | undefined;

type SourceKind = "metadata" | "session_info" | "branch_summary" | "compaction" | "custom_message";
export type SourceIndexRow = [string, string | null, number, number, 0 | 1, SourceKind?];

export function validRowKind(row: unknown[]): boolean {
  if (row.length === 5) return true;
  if (row.length !== 6) return false;
  switch (row[5]) {
    case "metadata": case "session_info": return row[4] === 0;
    case "compaction": return row[4] === 1;
    case "custom_message": case "branch_summary": return true;
    default: return false;
  }
}

export interface SourceLookup {
  query(request: SourceRequest): Promise<Status | undefined>;
  index?(path: string, sessionId: string): Promise<SourceIndexRow[] | undefined>;
  close(): void;
}

const MAX_REQUEST = 64 * 1024;
const MAX_STATUS_REPLY = 1024;
const MAX_INDEX_REPLY = 1024 * 1024;
const MAX_ROWS = 8192;
const MAX_RECORD = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// Keep the long-lived pipes and idle timer out of the caller's async-local context.
const detached = AsyncLocalStorage.bind((start: () => void) => start());

export function createRustSourceLookup(): SourceLookup | undefined {
  if (process.env.ARKCODE_RUST_SESSION_SOURCE !== "1") return;
  const source = process.env.ARKCODE_SOURCE_MODE === "1";
  const base = fileURLToPath(new URL(source
    ? "../../../rust/session-pages/target/release/examples/source_status"
    : "../native/source_status", import.meta.url));
  const binary = [`${base}.exe`, base].find(candidate => {
    try { return source ? existsSync(candidate) : statSync(candidate, { throwIfNoEntry: false })?.isFile(); }
    catch { return false; }
  });
  if (!binary) return;
  const directory = process.env.ARKCODE_RUST_INDEX_DIR;
  const env: NodeJS.ProcessEnv = {};
  if (directory && isAbsolute(directory)) env.ARKCODE_RUST_INDEX_DIR = directory;
  return new RustSourceLookup(() => spawn(binary, ["--worker"], {
    shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env,
  }), !!env.ARKCODE_RUST_INDEX_DIR);
}

async function stamp(path: string): Promise<string | undefined> {
  const info = await stat(path, { bigint: true });
  if (info.isFile()) return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs, info.birthtimeNs].join(":");
}

function parseStatus(line: string): Status | undefined {
  const value = JSON.parse(line);
  if (value.cache !== "hit" && value.cache !== "miss" && value.cache !== "append") return;
  if (value.status !== "active" && value.status !== "historical" && value.status !== "missing") return;
  // The worker emits two ASCII fields. Reject extra and repeated keys as well.
  if (Object.keys(value).length === 2 && JSON.stringify(value) === line.replace(/[ \t\r]/g, "")) return value.status;
}

// JSON.parse discards duplicate keys. The wire schema has no nested objects,
// so every colon outside a string must correspond to a distinct envelope key.
function countFields(line: string): number {
  let count = 0, quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === '"') quoted = !quoted;
    else if (!quoted && line[i] === ":") count++;
  }
  return count;
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && !/[\ud800-\udfff]/u.test(id);
}

function parseIndex(line: string): SourceIndexRow[] | null | undefined {
  const value = JSON.parse(line);
  const fields = Object.keys(value).length;
  if (fields !== countFields(line)) return;
  if (fields === 1 && value.status === "fallback") return null;
  if (fields !== 2 || (value.cache !== "hit" && value.cache !== "miss" && value.cache !== "append")) return;
  const rows = value.rows;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) return;
  const ids = new Map<string, number>();
  let end = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || !validRowKind(row)) return;
    const [id, parent, offset, length, visible] = row;
    if (!validId(id) || ids.has(id) || (parent !== null && !validId(parent))) return;
    if (!Number.isSafeInteger(offset) || offset < end || !Number.isSafeInteger(length) || length < 1 || length > MAX_RECORD) return;
    end = offset + length;
    if (!Number.isSafeInteger(end) || (visible !== 0 && visible !== 1)) return;
    ids.set(id, ids.size);
  }
  // As in Rust, allow missing parents and forward references. A walk can
  // join a previous walk, but revisiting its own marker indicates a cycle.
  const visited = new Uint16Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    let current: number | undefined = i;
    while (current !== undefined && !visited[current]) {
      visited[current] = i + 1;
      current = ids.get(rows[current][1]);
    }
    if (current !== undefined && visited[current] === i + 1) return;
  }
  return rows;
}

export class RustSourceLookup implements SourceLookup {
  private worker?: Worker;
  private cached?: { path: string; stamp: string };
  private timer?: NodeJS.Timeout;
  private pending?: (value: undefined) => void;
  private reply?: { resolve: Resolve<Buffer>; limit: number; used: number; buffer?: Buffer };

  constructor(private readonly spawnWorker: () => Worker, private readonly persistent = false) {}

  query({ path, sessionId, entryId, messageId, leafEntryId }: SourceRequest): Promise<Status | undefined> {
    return this.request({ path, sessionId, entryId, messageId, leafEntryId }, MAX_STATUS_REPLY, parseStatus);
  }

  index(path: string, sessionId: string): Promise<SourceIndexRow[] | undefined> {
    return this.request({ op: "index", path, sessionId }, MAX_INDEX_REPLY, parseIndex);
  }

  private async request<T>(fields: Record<string, string>, limit: number, parse: Parse<T>): Promise<T | undefined> {
    if (this.pending) return;
    if (Object.values(fields).some(value => typeof value !== "string" || !value.length || value.length > MAX_REQUEST)) return;
    const line = JSON.stringify(fields);
    if (Buffer.byteLength(line) > MAX_REQUEST) return;

    clearTimeout(this.timer);
    return new Promise(resolve => detached(() => {
      // The resolver also identifies this operation across both asynchronous stats.
      this.pending = resolve;
      this.timer = setTimeout(() => this.close(), 5_000);
      this.lookup(resolve, fields.path, line, limit, parse).catch(() => {
        if (this.pending === resolve) this.close();
      });
    }));
  }

  private async lookup<T>(operation: Resolve<T>, path: string, line: string, limit: number, parse: Parse<T>): Promise<void> {
    const before = await stamp(path);
    if (this.pending !== operation) return;
    if (!before) return this.close();
    // Stable Rust on Windows lacks file IDs and change times. Bind persistent snapshots
    // to Node's complete stamp, and recheck it before accepting any worker reply.
    if (this.persistent) {
      line = JSON.stringify({ ...JSON.parse(line), fileStamp: before });
      if (Buffer.byteLength(line) > MAX_REQUEST) return this.close();
    }
    if (this.cached?.path === path && this.cached.stamp !== before) this.retire();
    const worker = this.worker ?? this.start();
    const response = new Promise<Buffer | undefined>(resolve => { this.reply = { resolve, limit, used: 0 }; });
    worker.stdin.write(`${line}\n`, error => {
      if (error && this.worker === worker) this.close();
    });
    const bytes = await response;
    if (this.pending !== operation || !bytes) return;
    const result = parse(utf8.decode(bytes));
    if (result === undefined) return this.close();
    const after = await stamp(path);
    if (this.pending !== operation) return;
    if (before !== after) return this.close();
    this.cached = { path, stamp: before };
    this.pending = undefined;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), 30_000).unref();
    operation(result ?? undefined);
  }

  private start(): Worker {
    const worker = this.worker = this.spawnWorker();
    const fail = () => { if (this.worker === worker) this.close(); };
    worker.on("error", fail).on("exit", fail).on("close", fail);
    worker.stdin.on("error", fail).on("close", fail);
    worker.stdout.on("error", fail).on("end", fail).on("close", fail);
    worker.stdout.on("data", (chunk: Buffer) => {
      if (this.worker !== worker) return;
      const reply = this.reply;
      if (!reply || reply.used + chunk.length > reply.limit + 1) return fail();
      const lf = chunk.indexOf(10);
      if (lf >= 0 && lf !== chunk.length - 1) return fail();
      const size = reply.used + (lf < 0 ? chunk.length : lf);
      if (size > reply.limit) return fail();
      // Keep partial UTF-8 sequences intact. Grow one bounded byte buffer only
      // for fragmented frames; complete frames can use the pipe chunk directly.
      if (lf < 0 || reply.buffer) {
        if (!reply.buffer || reply.buffer.length < size) {
          const next = Buffer.allocUnsafe(Math.min(reply.limit, Math.max(size, reply.used * 2, 1024)));
          reply.buffer?.copy(next, 0, 0, reply.used);
          reply.buffer = next;
        }
        chunk.copy(reply.buffer, reply.used, 0, size - reply.used);
        reply.used = size;
      }
      if (lf < 0) return;
      this.reply = undefined;
      reply.resolve((reply.buffer ?? chunk).subarray(0, size));
    });
    return worker;
  }

  private retire(): void {
    const worker = this.worker;
    this.worker = undefined;
    this.cached = undefined;
    if (!worker) return;
    worker.stdin.destroy();
    worker.stdout.destroy();
    try { worker.kill("SIGKILL"); } catch { /* The worker also exits on stdin EOF. */ }
  }

  close(): void {
    clearTimeout(this.timer);
    this.pending?.(undefined);
    this.pending = undefined;
    this.reply?.resolve(undefined);
    this.reply = undefined;
    this.retire();
  }
}
