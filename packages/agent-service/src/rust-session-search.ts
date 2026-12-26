import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync, type BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { sessionMessageId } from "./session-display.js";
import type { SessionSearchFilters } from "./session-search.js";

export interface SearchFile {
  filePath: string;
  summary: { id: string };
  stamp: BigIntStats;
}

export interface SearchProjection {
  isSubagent: boolean;
  messages: Record<string, unknown>[];
}

type Worker = ChildProcessByStdio<Writable, Readable, null>;
type Row = [ordinal: number, offset: number, length: number];
type FileReply = [isSubagent: boolean, rows: Row[]] | null;
const MAX_REQUEST = 64 * 1024;
const MAX_REPLY = 1024 * 1024;
const MAX_ROWS = 8192;
const MAX_ENTRIES = 65_536;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function createRustSessionSearch(deadline: number): RustSessionSearch | undefined {
  if (process.env.ARKCODE_RUST_SESSION_SEARCH !== "1" || Date.now() >= deadline) return;
  const relative = process.env.ARKCODE_SOURCE_MODE === "1"
    ? "../../../rust/session-pages/target/release/examples/session_search"
    : "../native/session_search";
  const base = fileURLToPath(new URL(relative, import.meta.url));
  const binary = [`${base}.exe`, base].find(existsSync);
  if (!binary) return;
  try {
    return new RustSessionSearch(spawn(binary, [], {
      shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: {},
    }), deadline);
  } catch {
    return;
  }
}

function parseReply(line: string, seq: number, files: SearchFile[]): FileReply[] | undefined {
  const reply = JSON.parse(line);
  if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== seq) return;
  const results = reply[1];
  if (!Array.isArray(results) || results.length !== files.length) return;
  for (const [i, result] of results.entries()) {
    if (result === null) continue;
    if (!Array.isArray(result) || result.length !== 2 || typeof result[0] !== "boolean") return;
    const rows = result[1];
    if (!Array.isArray(rows) || rows.length > MAX_ROWS) return;
    const size = Number(files[i].stamp.size);
    let previous = -1, end = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 3 || !row.every(Number.isSafeInteger)) return;
      const [ordinal, offset, length] = row;
      if (ordinal <= previous || ordinal >= MAX_ENTRIES || offset <= end || length < 1 || offset + length >= size) return;
      previous = ordinal;
      end = offset + length;
    }
  }
  return results;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function project(file: SearchFile, reply: FileReply, deadline: number): Promise<SearchProjection | undefined> {
  if (!reply) return;
  const [isSubagent, rows] = reply;
  const { filePath, stamp, summary } = file;
  const messages: Record<string, unknown>[] = [];
  if (rows.length) {
    const handle = await open(filePath, "r");
    try {
      if (!sameFile(stamp, await handle.stat({ bigint: true }))) return;
      for (let i = 0; i < rows.length;) {
        if (Date.now() >= deadline) return;
        const start = rows[i][1];
        let end = start + rows[i][2], next = i + 1;
        // Coalesce nearby candidates without loading the entire transcript for a sparse query.
        while (next < rows.length) {
          const [, offset, length] = rows[next];
          if (offset - end > 8192 || offset + length - start > 256 * 1024) break;
          end = offset + length;
          next++;
        }
        const bytes = Buffer.allocUnsafe(end - start);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
        if (bytesRead !== bytes.length) return;
        while (i < next) {
          const [ordinal, offset, length] = rows[i++];
          const entry: SessionEntry = JSON.parse(utf8.decode(bytes.subarray(offset - start, offset - start + length)));
          if (entry.type !== "message" && entry.type !== "compaction" && entry.type !== "branch_summary") return;
          const messageId = sessionMessageId(summary.id, ordinal);
          for (const message of sessionEntryToContextMessages(entry)) {
            // Search never uses display-only decorations, system or custom messages.
            if (message.role !== "system" && message.role !== "custom") messages.push({ ...message, messageId });
          }
        }
      }
      if (!sameFile(stamp, await handle.stat({ bigint: true }))) return;
    } finally {
      await handle.close();
    }
  }
  // Validate even an empty candidate set against the pre-scan identity and timestamps.
  if (sameFile(stamp, await stat(filePath, { bigint: true }))) return { isSubagent, messages };
}

// The caller awaits each batch before sending another. An unsupported file falls back
// individually; process, framing or timing failures retire this worker for the search.
class RustSessionSearch {
  private seq = 0;
  private closed = false;
  private pending?: (line?: string) => void;
  private timer?: NodeJS.Timeout;

  constructor(private readonly worker: Worker, private readonly deadline: number) {
    const fail = () => this.close();
    worker.on("error", fail).on("exit", fail).on("close", fail);
    worker.stdin.on("error", fail).on("close", fail);
    worker.stdout.on("error", fail).on("end", fail).on("close", fail);
    let line = "";
    // Replies contain only ASCII numbers, booleans, nulls and array punctuation.
    worker.stdout.on("data", (chunk: Buffer) => {
      if (!this.pending || line.length + chunk.length > MAX_REPLY) return fail();
      const newline = chunk.indexOf(10);
      if (newline >= 0 && newline !== chunk.length - 1) return fail();
      line += chunk.toString("latin1");
      if (newline < 0) return;
      const resolve = this.pending;
      this.pending = undefined;
      clearTimeout(this.timer);
      resolve(line);
      line = "";
    });
  }

  async scan(files: SearchFile[], query: string, filters: SessionSearchFilters): Promise<(SearchProjection | undefined)[] | undefined> {
    const remaining = this.deadline - Date.now();
    if (this.closed || remaining <= 0) return;
    const seq = ++this.seq;
    const request = JSON.stringify({
      seq, query, filters,
      files: files.map(({ filePath, summary, stamp }) => ({ path: filePath, id: summary.id, size: Number(stamp.size) })),
    }) + "\n";
    if (Buffer.byteLength(request) > MAX_REQUEST) return;
    try {
      const line = await new Promise<string | undefined>(resolve => {
        this.pending = resolve;
        this.timer = setTimeout(() => this.close(), Math.min(1000, remaining));
        this.worker.stdin.write(request, error => { if (error) this.close(); });
      });
      const replies = line && parseReply(line, seq, files);
      if (!replies) return this.close();
      return await Promise.all(files.map((file, i) => project(file, replies[i], this.deadline).catch(() => undefined)));
    } catch {
      this.close();
      return;
    }
  }

  close(): undefined {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.pending?.();
    this.pending = undefined;
    this.worker.stdin.destroy();
    this.worker.stdout.destroy();
    try { this.worker.kill("SIGKILL"); } catch { /* stdin EOF also stops the worker. */ }
  }
}
