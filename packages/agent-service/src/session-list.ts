import { createReadStream, type Stats } from "node:fs";
import { readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";

export interface SessionListInfo {
  id: string;
  cwd: string;
  name?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
}

interface CachedFile {
  size: number;
  mtimeMs: number;
  parsedAt: number;
  info: SessionListInfo | null;
}

interface DirectoryCache {
  files: Map<string, CachedFile>;
  loaded: Promise<void>;
  dirty: boolean;
}

interface PersistedFile {
  size: number;
  mtimeMs: number;
  parsedAt: number;
  info: PersistedSessionListInfo | null;
}

interface PersistedSessionListInfo {
  id: string;
  cwd: string;
  name?: string;
  created: number;
  modified: number;
  messageCount: number;
  firstMessage: string;
}

interface PersistedDirectoryCache {
  version: number;
  files: Record<string, PersistedFile>;
}

export interface SessionListTimeoutInfo {
  directory: string;
  elapsedMs: number;
}

interface SessionListOptions {
  now?: () => number;
  fileRefreshIntervalMs?: number;
  scanTimeoutMs?: number;
  onTimeout?: (info: SessionListTimeoutInfo) => void;
}

interface ScanContext {
  directory: string;
  startedAt: number;
  deadline: number;
  timeoutMs: number;
  now: () => number;
  expired: boolean;
  onTimeout: ((info: SessionListTimeoutInfo) => void) | undefined;
  /** Entries that this scan has verified so far; served when the deadline arrives without a last known list. */
  partial: SessionListInfo[];
}

interface InflightScan {
  promise: Promise<SessionListInfo[]>;
  context: ScanContext;
}

const CACHE_FILE_NAME = ".session-list-cache.json";
const CACHE_VERSION = 1;
const DEFAULT_FILE_REFRESH_INTERVAL_MS = 1000;
const DEFAULT_SCAN_TIMEOUT_MS = 10000;
const MAX_CONCURRENT_STATS = 10;
const MAX_CONCURRENT_PARSES = 4;
const MAX_FIRST_MESSAGE_CHARS = 2000;
const NO_MESSAGES = "(no messages)";

const caches = new Map<string, DirectoryCache>();
const inflight = new Map<string, InflightScan>();
const lastKnown = new Map<string, SessionListInfo[]>();
const cacheWrites = new Map<string, Promise<void>>();
let parsedFiles = 0;
let statCalls = 0;
let scanTimeouts = 0;

export function resetSessionListCache(): void {
  caches.clear();
  inflight.clear();
  lastKnown.clear();
  parsedFiles = 0;
  statCalls = 0;
  scanTimeouts = 0;
}

export function sessionListCacheStats(): { workspaces: number; files: number; parsedFiles: number; statCalls: number; scanTimeouts: number } {
  let files = 0;
  for (const directory of caches.values()) files += directory.files.size;
  return { workspaces: caches.size, files, parsedFiles, statCalls, scanTimeouts };
}

/**
 * Lists the Sessions in one session directory. Each file keeps its parsed summary until its size or
 * mtime changes, and a changed file is re-read only after the refresh interval. Parsed summaries are
 * persisted beside the Session files so that a restarted service does not re-read every transcript
 * on its first scan. Concurrent callers for one directory share a single scan, and that scan stops
 * at the scan deadline instead of holding the callers; callers then receive the last known list, or
 * the entries the scan has already verified when no complete list exists yet. Message text is never
 * accumulated beyond the preview prefix.
 */
export async function readSessionList(workspacePath: string, sessionDir: string, options: SessionListOptions = {}): Promise<SessionListInfo[]> {
  const directory = resolve(sessionDir);
  const now = options.now ?? Date.now;
  const timeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  let scan = inflight.get(directory);
  if (!scan) {
    const context: ScanContext = { directory, startedAt: now(), deadline: now() + timeoutMs, timeoutMs, now, expired: false, onTimeout: options.onTimeout, partial: [] };
    const promise = scanDirectory(workspacePath, directory, options, context)
      .then((sessions) => {
        const known = lastKnown.get(directory);
        if (!context.expired) lastKnown.set(directory, sessions);
        else if ((!known || known.length === 0) && sessions.length > 0) lastKnown.set(directory, sessions);
        return sessions;
      })
      .finally(() => {
        if (inflight.get(directory)?.context === context) inflight.delete(directory);
      });
    scan = { promise, context };
    inflight.set(directory, scan);
  }
  const pending: InflightScan = scan;
  const sessions = await raceDeadline(pending, Math.max(0, pending.context.deadline - pending.context.now()));
  if (pending.context.expired) return [...(lastKnown.get(directory) ?? sessions)];
  return [...sessions];
}

/** Resolves with the scan result, or with the best list available when the deadline comes first. */
function raceDeadline(scan: InflightScan, remainingMs: number): Promise<SessionListInfo[]> {
  return new Promise<SessionListInfo[]>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reportScanTimeout(scan.context);
      resolve(lastKnown.get(scan.context.directory) ?? sortedSnapshot(scan.context.partial));
    }, remainingMs);
    timer.unref();
    scan.promise.then(
      (sessions) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(sessions);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function sortedSnapshot(sessions: SessionListInfo[]): SessionListInfo[] {
  return sessions.slice().sort((left, right) => right.modified.getTime() - left.modified.getTime());
}

/** Raises the deadline of one scan once, so the counter, the log line and the fallback stay paired. */
function reportScanTimeout(context: ScanContext): void {
  if (context.expired) return;
  context.expired = true;
  scanTimeouts++;
  const elapsedMs = context.now() - context.startedAt;
  const known = lastKnown.get(context.directory);
  console.warn(`[session-list] scan for ${context.directory} exceeded the ${context.timeoutMs} ms deadline; serving ${known && known.length > 0 ? "the last known list" : "the partial list"}`);
  try {
    context.onTimeout?.({ directory: context.directory, elapsedMs });
  } catch {
    // The observer runs inside a Session list request and must not change its outcome.
  }
}

function deadlineReached(context: ScanContext): boolean {
  return context.expired || context.now() >= context.deadline;
}

async function scanDirectory(workspacePath: string, directory: string, options: SessionListOptions, context: ScanContext): Promise<SessionListInfo[]> {
  const now = context.now;
  const refreshInterval = options.fileRefreshIntervalMs ?? DEFAULT_FILE_REFRESH_INTERVAL_MS;
  const paths = await listSessionFiles(directory);
  if (paths.length === 0) {
    caches.delete(directory);
    await removePersistedCache(directory);
    return [];
  }
  const cache = getDirectoryCache(directory);
  await cache.loaded;
  const present = new Set(paths);
  for (const path of [...cache.files.keys()]) {
    if (!present.has(path)) {
      cache.files.delete(path);
      cache.dirty = true;
    }
  }
  const stats = await mapWithConcurrency(paths, MAX_CONCURRENT_STATS, async (path) => {
    if (deadlineReached(context)) return { path, stats: undefined, skipped: true };
    statCalls++;
    try {
      return { path, stats: await stat(path), skipped: false };
    } catch {
      return { path, stats: undefined, skipped: false };
    }
  });
  const sessions: SessionListInfo[] = [];
  const collected = new Set<SessionListInfo>();
  context.partial = sessions;
  const collect = (info: SessionListInfo | null | undefined) => {
    if (!info || collected.has(info) || !cwdMatches(info.cwd, workspacePath)) return;
    collected.add(info);
    sessions.push(info);
  };
  const pending: Array<{ path: string; stats: Stats }> = [];
  for (const { path, stats: fileStats, skipped } of stats) {
    if (skipped) continue;
    if (!fileStats) {
      if (cache.files.delete(path)) cache.dirty = true;
      continue;
    }
    const entry = cache.files.get(path);
    if (entry && entry.size === fileStats.size && entry.mtimeMs === fileStats.mtimeMs) {
      collect(entry.info);
      continue;
    }
    if (entry && now() - entry.parsedAt < refreshInterval) {
      collect(entry.info);
      continue;
    }
    pending.push({ path, stats: fileStats });
  }
  if (pending.length > 0) {
    await mapWithConcurrency(pending, MAX_CONCURRENT_PARSES, async ({ path, stats: fileStats }) => {
      if (deadlineReached(context)) return;
      const parsedAt = now();
      parsedFiles++;
      const info = await parseSessionFile(path, fileStats);
      cache.files.set(path, { size: fileStats.size, mtimeMs: fileStats.mtimeMs, parsedAt, info });
      cache.dirty = true;
      collect(info);
    });
  }
  // A scan that stops at the deadline still caches every entry it verified, and serves those entries
  // when no complete list is available yet.
  if (deadlineReached(context)) reportScanTimeout(context);
  if (cache.dirty && await persistDirectoryCache(directory, cache)) cache.dirty = false;
  return sortedSnapshot(sessions);
}

function getDirectoryCache(directory: string): DirectoryCache {
  const existing = caches.get(directory);
  if (existing) return existing;
  const files = new Map<string, CachedFile>();
  const loaded = loadPersistedFiles(directory)
    .then((entries) => {
      for (const [path, entry] of entries) files.set(path, entry);
    })
    .catch(() => undefined);
  const cache: DirectoryCache = { files, loaded, dirty: false };
  caches.set(directory, cache);
  return cache;
}

async function loadPersistedFiles(directory: string): Promise<Map<string, CachedFile>> {
  const files = new Map<string, CachedFile>();
  try {
    const parsed = JSON.parse(await readFile(join(directory, CACHE_FILE_NAME), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return files;
    const record = parsed as Partial<PersistedDirectoryCache>;
    if (record.version !== CACHE_VERSION || !record.files || typeof record.files !== "object") return files;
    for (const [name, value] of Object.entries(record.files as Record<string, unknown>)) {
      if (!name.endsWith(".jsonl") || name.includes("/") || name.includes("\\")) continue;
      const entry = parsePersistedFile(value);
      if (entry) files.set(join(directory, name), entry);
    }
  } catch {
    // A missing or unreadable cache only means the next scan parses the Session files.
  }
  return files;
}

function parsePersistedFile(value: unknown): CachedFile | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!isFiniteNumber(record.size) || record.size < 0 || !isFiniteNumber(record.mtimeMs) || !isFiniteNumber(record.parsedAt)) return null;
  const info = record.info === null ? null : parsePersistedInfo(record.info);
  if (info === undefined) return null;
  return { size: record.size, mtimeMs: record.mtimeMs, parsedAt: record.parsedAt, info };
}

/** Returns undefined for an invalid summary, null for a file that yielded no summary. */
function parsePersistedInfo(value: unknown): SessionListInfo | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.cwd !== "string" || typeof record.firstMessage !== "string") return undefined;
  if (!Number.isInteger(record.messageCount) || (record.messageCount as number) < 0) return undefined;
  if (!isFiniteNumber(record.created) || !isFiniteNumber(record.modified)) return undefined;
  if (record.name !== undefined && typeof record.name !== "string") return undefined;
  const created = new Date(record.created);
  const modified = new Date(record.modified);
  if (Number.isNaN(created.getTime()) || Number.isNaN(modified.getTime())) return undefined;
  return {
    id: record.id,
    cwd: record.cwd,
    ...(typeof record.name === "string" && record.name ? { name: record.name } : {}),
    created,
    modified,
    messageCount: record.messageCount as number,
    firstMessage: record.firstMessage,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function serializeDirectoryCache(directory: string, cache: DirectoryCache): string {
  const files: Record<string, PersistedFile> = {};
  for (const [path, entry] of cache.files) {
    files[basename(path)] = {
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      parsedAt: entry.parsedAt,
      info: entry.info
        ? {
            id: entry.info.id,
            cwd: entry.info.cwd,
            ...(entry.info.name ? { name: entry.info.name } : {}),
            created: entry.info.created.getTime(),
            modified: entry.info.modified.getTime(),
            messageCount: entry.info.messageCount,
            firstMessage: entry.info.firstMessage,
          }
        : null,
    };
  }
  const payload: PersistedDirectoryCache = { version: CACHE_VERSION, files };
  return JSON.stringify(payload);
}

async function persistDirectoryCache(directory: string, cache: DirectoryCache): Promise<boolean> {
  const snapshot = serializeDirectoryCache(directory, cache);
  let written = false;
  await enqueueCacheWrite(directory, async () => {
    const target = join(directory, CACHE_FILE_NAME);
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, snapshot, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, target);
      written = true;
    } catch {
      try {
        await unlink(temporary);
      } catch {
        // The temporary file may not exist when the write itself failed.
      }
    }
  });
  return written;
}

async function removePersistedCache(directory: string): Promise<void> {
  await enqueueCacheWrite(directory, async () => {
    try {
      await unlink(join(directory, CACHE_FILE_NAME));
    } catch {
      // An absent cache file is the desired state.
    }
  });
}

function enqueueCacheWrite(directory: string, write: () => Promise<void>): Promise<void> {
  const previous = cacheWrites.get(directory) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(write).catch(() => undefined);
  cacheWrites.set(directory, operation);
  return operation.finally(() => {
    if (cacheWrites.get(directory) === operation) cacheWrites.delete(directory);
  });
}

async function listSessionFiles(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory);
    return entries.filter((name) => name.endsWith(".jsonl")).sort((left, right) => right.localeCompare(left)).map((name) => join(directory, name));
  } catch {
    return [];
  }
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function parseLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function parseSessionFile(path: string, fileStats: Stats): Promise<SessionListInfo | null> {
  try {
    let header: Record<string, unknown> | undefined;
    let name: string | undefined;
    let messageCount = 0;
    let firstMessage = "";
    let lastActivityTime: number | undefined;
    const stream = createReadStream(path, { encoding: "utf8" });
    try {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of lines) {
        const entry = parseLine(line);
        if (!entry) continue;
        if (!header) {
          if (entry.type !== "session") return null;
          header = entry;
          continue;
        }
        if (entry.type === "session_info") {
          name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
          continue;
        }
        if (entry.type !== "message") continue;
        messageCount++;
        const activityTime = messageActivityTime(entry);
        if (activityTime !== undefined) lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
        const message = entry.message;
        if (!message || typeof message !== "object") continue;
        const record = message as Record<string, unknown>;
        if (record.role !== "user" && record.role !== "assistant") continue;
        if (record.role !== "user" || firstMessage) continue;
        const text = extractTextContent(record);
        if (!text) continue;
        firstMessage = text.slice(0, MAX_FIRST_MESSAGE_CHARS);
      }
    } finally {
      stream.destroy();
    }
    if (!header) return null;
    const timestamp = header.timestamp;
    const created = new Date(timestamp as string | number);
    const headerTime = created.getTime();
    const modified = typeof lastActivityTime === "number" && lastActivityTime > 0
      ? new Date(lastActivityTime)
      : !Number.isNaN(headerTime)
        ? new Date(headerTime)
        : fileStats.mtime;
    return {
      id: typeof header.id === "string" ? header.id : "",
      cwd: typeof header.cwd === "string" ? header.cwd : "",
      name,
      created,
      modified,
      messageCount,
      firstMessage: firstMessage || NO_MESSAGES,
    };
  } catch {
    return null;
  }
}

function messageActivityTime(entry: Record<string, unknown>): number | undefined {
  const message = entry.message;
  if (!message || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  if (typeof record.role !== "string" || !("content" in record)) return undefined;
  if (record.role !== "user" && record.role !== "assistant") return undefined;
  if (typeof record.timestamp === "number") return record.timestamp;
  const timestamp = entry.timestamp;
  const time = timestamp === undefined ? Number.NaN : new Date(timestamp as string | number).getTime();
  return Number.isNaN(time) ? undefined : time;
}

function extractTextContent(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block !== null && typeof block === "object" && (block as Record<string, unknown>).type === "text")
    .map((block) => (block as Record<string, unknown>).text)
    .join(" ");
}

function cwdMatches(cwd: string, workspacePath: string): boolean {
  if (!cwd) return false;
  return comparisonKey(cwd) === comparisonKey(workspacePath);
}

function comparisonKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
