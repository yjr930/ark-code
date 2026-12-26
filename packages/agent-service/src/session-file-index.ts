import { AsyncLocalStorage } from "node:async_hooks";
import type { BigIntStats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { PROJECT_INSTRUCTIONS_TYPE } from "./project-instructions-message.js";
import { validRowKind, type SourceLookup } from "./rust-session-source.js";
import { MAX_SESSION_MESSAGES } from "./session-display.js";

const CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const CACHE_TTL_MS = 30_000;
const MAX_CACHED_ROWS = 8192;
const MAX_CACHED_UNITS = 512 * 1024;

export interface IndexedEntry {
  id: string;
  ordinal: number;
  isMessage: boolean;
  visible: number;
}

interface FileEntry extends IndexedEntry {
  parentId: string | null;
  offset: number;
  length: number;
}

type ProjectIndex = NonNullable<SourceLookup["index"]>;

interface IndexData {
  projected?: boolean;
  name?: string;
  leafId: string | null;
  entries: ReadonlyMap<string, FileEntry>;
}

interface Snapshot {
  stamp: BigIntStats;
  data: IndexData;
}

interface CachedIndex extends Snapshot {
  path: string;
  sessionId: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

// Each request installs a fresh slot before its first await. Only the latest slot can publish.
interface CacheSlot { saved?: CachedIndex }
const slots = new WeakMap<SessionFileIndexCache, CacheSlot>();

export class SessionFileIndexCache {
  clear(): void {
    const saved = slots.get(this)?.saved;
    if (saved) clearTimeout(saved.timer);
    slots.delete(this);
  }
}

// Create the timer in the module's context so it cannot inherit a request's async-local data.
const scheduleExpiry = AsyncLocalStorage.bind((cache: SessionFileIndexCache) => setTimeout(() => cache.clear(), CACHE_TTL_MS).unref());

function copyString(value: string): string {
  return Buffer.from(value, "utf16le").toString("utf16le");
}

function store(cache: SessionFileIndexCache, path: string, sessionId: string, { stamp, data }: Snapshot): void {
  if (data.entries.size > MAX_CACHED_ROWS) return;
  let units = sessionId.length + (data.name?.length ?? 0);
  for (const entry of data.entries.values()) units += entry.id.length + (entry.parentId?.length ?? 0);
  if (units > MAX_CACHED_UNITS) return;
  // Detach keys and the trimmed title from potentially much larger source strings.
  const saved: CachedIndex = {
    path: copyString(path), sessionId: copyString(sessionId), stamp,
    data: { ...data, name: data.name && copyString(data.name) },
    expiresAt: Date.now() + CACHE_TTL_MS, timer: scheduleExpiry(cache),
  };
  slots.set(cache, { saved });
}

export interface SessionFileIndex {
  name?: string;
  leafId: string | null;
  get(id: string): IndexedEntry | undefined;
  branch(leafId?: string): IndexedEntry[];
  read(entry: IndexedEntry): Promise<SessionEntry>;
}

export function visibleMessages(entry: SessionEntry) {
  return sessionEntryToContextMessages(entry).filter((message) => message.role !== "system" && (message.role !== "custom" || message.display || message.customType === PROJECT_INSTRUCTIONS_TYPE));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasContent(value: Record<string, unknown>): boolean {
  return typeof value.content === "string" || Array.isArray(value.content);
}

function isMessage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  switch (value.role) {
    case "user": case "system": case "assistant": case "toolResult": return hasContent(value);
    case "custom": return typeof value.customType === "string" && typeof value.display === "boolean" && hasContent(value);
    case "bashExecution": return typeof value.command === "string" && typeof value.output === "string";
    case "branchSummary": case "compactionSummary": return typeof value.summary === "string";
    default: return false;
  }
}

// Check the v3 envelope and entry payloads before relying on the SDK's projection.
function isSessionEntry(value: unknown): value is SessionEntry {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id || typeof value.timestamp !== "string") return false;
  if (value.parentId !== null && (typeof value.parentId !== "string" || !value.parentId)) return false;
  switch (value.type) {
    case "message": return isMessage(value.message);
    case "session_info": return value.name === undefined || typeof value.name === "string";
    case "custom": return typeof value.customType === "string";
    case "custom_message": return typeof value.customType === "string" && typeof value.display === "boolean" && hasContent(value);
    case "branch_summary": return typeof value.fromId === "string" && typeof value.summary === "string";
    case "compaction": return typeof value.summary === "string" && typeof value.tokensBefore === "number" && typeof value.firstKeptEntryId === "string" &&
      (value.systemMessage === undefined || (isRecord(value.systemMessage) && value.systemMessage.role === "system"));
    case "model_change": return typeof value.provider === "string" && typeof value.modelId === "string";
    case "thinking_level_change": return typeof value.thinkingLevel === "string";
    case "usage": return typeof value.kind === "string" && typeof value.provider === "string" && typeof value.model === "string" && isRecord(value.usage);
    case "label": return typeof value.targetId === "string" && (value.label === undefined || typeof value.label === "string");
    case "context_edit": return typeof value.targetId === "string" && (value.replacement === null || (isRecord(value.replacement) && hasContent(value.replacement)));
    default: return false;
  }
}

function parseLine(line: Buffer, first: boolean): unknown {
  const text = line.toString("utf8");
  if (!text.trim()) return undefined;
  try { return JSON.parse(first ? text.trimStart() : text); }
  catch { return undefined; } // parseSessionEntries skips malformed lines.
}

// Split on bytes so that a UTF-8 character spanning reads is decoded only once.
async function scanLines(file: FileHandle, size: number, signal: AbortSignal | undefined, accept: (line: Buffer, offset: number) => boolean): Promise<boolean> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const pending: Buffer[] = [];
  let lineOffset = 0;
  let position = 0;
  while (position < size) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(CHUNK_BYTES, size - position), position);
    signal?.throwIfAborted();
    if (!bytesRead) return false;
    const chunk = buffer.subarray(0, bytesRead);
    let start = 0;
    while (start < bytesRead) {
      const lf = chunk.indexOf(0x0a, start);
      const end = lf < 0 ? bytesRead : lf;
      const length = position + end - lineOffset;
      if (length > MAX_LINE_BYTES + 1) return false; // Allow a trailing CR before LF.
      const part = chunk.subarray(start, end);
      if (lf < 0 && position + bytesRead < size) {
        pending.push(Buffer.from(part));
        break;
      }
      const full = pending.length ? Buffer.concat([...pending, part], length) : part;
      pending.length = 0;
      const line = full.at(-1) === 0x0d ? full.subarray(0, -1) : full;
      if (line.length > MAX_LINE_BYTES || !accept(line, lineOffset)) return false;
      start = end + 1;
      lineOffset = position + start;
    }
    position += bytesRead;
  }
  return true;
}

class StaleIndexError extends Error {}

async function readEntry(file: FileHandle, entry: FileEntry, signal?: AbortSignal): Promise<SessionEntry> {
  signal?.throwIfAborted();
  const buffer = Buffer.allocUnsafe(entry.length);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await file.read(buffer, filled, Math.min(CHUNK_BYTES, buffer.length - filled), entry.offset + filled);
    signal?.throwIfAborted();
    if (!bytesRead) throw new StaleIndexError();
    filled += bytesRead;
  }
  const value = parseLine(buffer, false);
  if (!isSessionEntry(value) || value.id !== entry.id || value.parentId !== entry.parentId ||
      (value.type === "message") !== entry.isMessage || visibleMessages(value).length !== entry.visible) throw new StaleIndexError();
  return value;
}

function isHeader(value: unknown, sessionId: string): boolean {
  return isRecord(value) && value.type === "session" && value.version === 3 && value.id === sessionId && typeof value.timestamp === "string";
}

async function projectIndex(file: FileHandle, size: number, path: string, sessionId: string, project: ProjectIndex, signal?: AbortSignal): Promise<IndexData | undefined> {
  // Check the open descriptor independently of the worker. Long or non-leading headers use the scanner.
  const prefix = Buffer.allocUnsafe(Math.min(size, 4096));
  const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
  signal?.throwIfAborted();
  const lf = prefix.subarray(0, bytesRead).indexOf(0x0a);
  if (lf < 0 || !isHeader(parseLine(prefix.subarray(0, lf), true), sessionId)) return;

  const rows = await project(path, sessionId);
  signal?.throwIfAborted();
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_CACHED_ROWS) return;
  const entries = new Map<string, FileEntry>();
  let leafId: string | null = null;
  let end = lf;
  let name: string | undefined;
  let units = sessionId.length;
  for (const row of rows) {
    if (!Array.isArray(row) || !validRowKind(row)) return;
    const [id, parentId, offset, length, visible, kind] = row;
    if (typeof id !== "string" || !id || entries.has(id) ||
        (parentId !== null && (typeof parentId !== "string" || !entries.has(parentId))) ||
        (visible !== 0 && visible !== 1)) return;
    // Accept only consecutive records separated by LF or CRLF. Gaps could hide omitted entries.
    if (!Number.isSafeInteger(offset) || offset <= end || offset - end > (entries.size ? 2 : 1) ||
        !Number.isSafeInteger(length) || length <= 0 || length > MAX_LINE_BYTES || length > size - offset) return;
    units += id.length + (parentId?.length ?? 0);
    if (units > MAX_CACHED_UNITS) return;
    entries.set(id, Object.freeze({ id, parentId, ordinal: entries.size, isMessage: kind === undefined, visible, offset, length }));
    leafId = id;
    end = offset + length;
  }
  if (size - end > 2) return;
  // Hidden rows never pass through the display loader, so check them before publishing the projection.
  for (const entry of entries.values()) {
    if (entry.visible) continue;
    const value = await readEntry(file, entry, signal);
    if (value.type === "session_info") name = value.name?.trim() || undefined;
  }
  return { projected: true, name, leafId, entries };
}

async function buildIndex(file: FileHandle, size: number, sessionId: string, signal?: AbortSignal): Promise<IndexData | undefined> {
  const entries = new Map<string, FileEntry>();
  let hasHeader = false;
  let name: string | undefined;
  let leafId: string | null = null;
  const complete = await scanLines(file, size, signal, (line, offset) => {
    const value = parseLine(line, !hasHeader);
    if (value === undefined) return true;
    if (!hasHeader) {
      hasHeader = isHeader(value, sessionId);
      return hasHeader;
    }
    if (!isSessionEntry(value) || entries.has(value.id)) return false;
    if (entries.size >= MAX_SESSION_MESSAGES) throw Object.assign(new Error(`Session message limit is ${MAX_SESSION_MESSAGES}`), { statusCode: 409 });
    entries.set(value.id, Object.freeze({
      id: value.id, parentId: value.parentId, ordinal: entries.size, isMessage: value.type === "message",
      visible: visibleMessages(value).length, offset, length: line.length,
    }));
    leafId = value.id;
    if (value.type === "session_info") name = value.name?.trim() || undefined;
    return true;
  });
  if (!complete || !hasHeader) return undefined;
  return { name, leafId, entries };
}

function requestIndex(file: FileHandle, { name, leafId, entries }: IndexData, signal?: AbortSignal): SessionFileIndex {
  return {
    name, leafId,
    get: (id) => entries.get(id),
    branch(fromId) {
      signal?.throwIfAborted();
      const branch: IndexedEntry[] = [];
      let id: string | null = fromId ?? leafId;
      while (id !== null) {
        const entry: FileEntry | undefined = entries.get(id);
        if (!entry) break;
        if (branch.length >= entries.size) throw new Error("Cycle in Session entry parent chain");
        branch.push(entry);
        id = entry.parentId;
      }
      return branch.reverse();
    },
    async read(entry) {
      const stored = entries.get(entry.id);
      if (!stored || stored.ordinal !== entry.ordinal) throw new Error("Unknown Session index entry");
      return readEntry(file, stored, signal);
    },
  };
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function matchesPath(path: string, stamp: BigIntStats): Promise<boolean> {
  try { return sameFile(stamp, await stat(path, { bigint: true })); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

async function readStable<T>(path: string, sessionId: string, signal: AbortSignal | undefined, read: (index: SessionFileIndex) => Promise<T>, saved?: CachedIndex, project?: ProjectIndex) {
  const file = await open(path, "r");
  try {
    const stamp = await file.stat({ bigint: true });
    if (!stamp.isFile() || stamp.size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    const unchanged = async () => sameFile(stamp, await file.stat({ bigint: true })) && await matchesPath(path, stamp);
    const hit = saved && saved.path === path && saved.sessionId === sessionId && saved.expiresAt > Date.now() && sameFile(stamp, saved.stamp);
    if ((hit || project) && !(await matchesPath(path, stamp))) return undefined;
    const size = Number(stamp.size);
    if (project && (!hit || saved.data.projected)) {
      try {
        const data = hit ? saved.data : await projectIndex(file, size, path, sessionId, project, signal);
        signal?.throwIfAborted();
        if (data) {
          if (!hit && !(await unchanged())) return undefined;
          const result = await read(requestIndex(file, data, signal));
          if (!(await unchanged())) return undefined;
          return { result, stamp, data };
        }
      } catch {
        signal?.throwIfAborted();
        // Even a missing branch can be caused by bad metadata. Retry against the scanner.
        if (!(await unchanged())) return undefined;
      }
    }
    let result: T;
    let data: IndexData | undefined;
    try {
      // A declined status lookup must not rely on an earlier worker projection.
      data = hit && !saved.data.projected ? saved.data : await buildIndex(file, size, sessionId, signal);
      if (!data) return undefined;
      signal?.throwIfAborted();
      result = await read(requestIndex(file, data, signal));
    } catch (error) {
      signal?.throwIfAborted();
      // A concurrent append may invalidate even a missing branch or message error.
      if (error instanceof StaleIndexError || !(await unchanged())) return undefined;
      throw error;
    }
    if (!(await unchanged())) return undefined;
    return { result, stamp, data };
  } finally {
    await file.close();
    signal?.throwIfAborted();
  }
}

/** The index and descriptor are valid only during read. Projection failures retry read on the scanner. Undefined requests SDK fallback. */
export async function withSessionFileIndex<T>(path: string, sessionId: string, signal: AbortSignal | undefined, read: (index: SessionFileIndex) => Promise<T>, cache?: SessionFileIndexCache, project?: ProjectIndex): Promise<T | undefined> {
  signal?.throwIfAborted();
  if (!sessionId) return undefined;
  if (!cache) return (await readStable(path, sessionId, signal, read, undefined, project))?.result;

  const slot = { saved: slots.get(cache)?.saved };
  slots.set(cache, slot);
  let snapshot: Snapshot | undefined;
  try {
    const completed = await readStable(path, sessionId, signal, read, slot.saved, project);
    if (completed && completed.result !== undefined) snapshot = { stamp: completed.stamp, data: completed.data };
    return completed?.result;
  } finally {
    if (slots.get(cache) === slot && (!snapshot || snapshot.data !== slot.saved?.data)) {
      cache.clear();
      if (snapshot) store(cache, path, sessionId, snapshot);
    }
  }
}
