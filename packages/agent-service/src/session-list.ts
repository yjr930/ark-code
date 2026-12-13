import { createReadStream, type Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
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
}

interface InflightScan {
  promise: Promise<SessionListInfo[]>;
  context: ScanContext;
}

const DEFAULT_FILE_REFRESH_INTERVAL_MS = 1000;
const DEFAULT_SCAN_TIMEOUT_MS = 10000;
const MAX_CONCURRENT_STATS = 10;
const MAX_FIRST_MESSAGE_CHARS = 2000;
const NO_MESSAGES = "(no messages)";

const caches = new Map<string, DirectoryCache>();
const inflight = new Map<string, InflightScan>();
const lastKnown = new Map<string, SessionListInfo[]>();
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
 * mtime changes, and a changed file is re-read only after the refresh interval. Concurrent callers
 * for one directory share a single scan, and that scan stops at the scan deadline instead of
 * holding the callers; callers then receive the last list that a scan completed. Message text is
 * never accumulated.
 */
export async function readSessionList(workspacePath: string, sessionDir: string, options: SessionListOptions = {}): Promise<SessionListInfo[]> {
  const directory = resolve(sessionDir);
  const now = options.now ?? Date.now;
  const timeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  let scan = inflight.get(directory);
  if (!scan) {
    const context: ScanContext = { directory, startedAt: now(), deadline: now() + timeoutMs, timeoutMs, now, expired: false, onTimeout: options.onTimeout };
    const promise = scanDirectory(workspacePath, directory, options, context)
      .then((sessions) => {
        if (!context.expired) lastKnown.set(directory, sessions);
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

/** Resolves with the scan result, or with the last completed list when the deadline comes first. */
function raceDeadline(scan: InflightScan, remainingMs: number): Promise<SessionListInfo[]> {
  return new Promise<SessionListInfo[]>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reportScanTimeout(scan.context);
      resolve(lastKnown.get(scan.context.directory) ?? []);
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

/** Raises the deadline of one scan once, so the counter, the log line and the fallback stay paired. */
function reportScanTimeout(context: ScanContext): void {
  if (context.expired) return;
  context.expired = true;
  scanTimeouts++;
  const elapsedMs = context.now() - context.startedAt;
  console.warn(`[session-list] scan for ${context.directory} exceeded the ${context.timeoutMs} ms deadline; serving the last known list`);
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
    return [];
  }
  const cache = caches.get(directory) ?? { files: new Map<string, CachedFile>() };
  caches.set(directory, cache);
  const present = new Set(paths);
  for (const path of [...cache.files.keys()]) if (!present.has(path)) cache.files.delete(path);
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
  const collect = (info: SessionListInfo) => {
    if (collected.has(info)) return;
    collected.add(info);
    sessions.push(info);
  };
  for (const { path, stats: fileStats, skipped } of stats) {
    if (skipped) continue;
    if (!fileStats) {
      cache.files.delete(path);
      continue;
    }
    if (deadlineReached(context)) break;
    let entry = cache.files.get(path);
    if (!entry || entry.size !== fileStats.size || entry.mtimeMs !== fileStats.mtimeMs) {
      const parsedAt = now();
      if (!entry || parsedAt - entry.parsedAt >= refreshInterval) {
        parsedFiles++;
        entry = { size: fileStats.size, mtimeMs: fileStats.mtimeMs, parsedAt, info: await parseSessionFile(path, fileStats) };
        cache.files.set(path, entry);
      }
    }
    if (entry?.info && cwdMatches(entry.info.cwd, workspacePath)) collect(entry.info);
  }
  // A scan that stops at the deadline serves the entries that the cache still describes exactly.
  if (deadlineReached(context)) {
    reportScanTimeout(context);
    for (const { path, stats: fileStats, skipped } of stats) {
      if (skipped || !fileStats) continue;
      const entry = cache.files.get(path);
      if (!entry?.info || entry.size !== fileStats.size || entry.mtimeMs !== fileStats.mtimeMs) continue;
      if (cwdMatches(entry.info.cwd, workspacePath)) collect(entry.info);
    }
  }
  return sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime());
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
