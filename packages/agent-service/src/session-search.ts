import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ensureWorkspaceState, type WorkspaceDefinition } from "./config.js";
import { createRustSessionSearch, type SearchFile, type SearchProjection } from "./rust-session-search.js";
import { buildSessionDisplayMessages } from "./session-display.js";
import { readSessionList } from "./session-list.js";
import { getSessionMetadata } from "./session-metadata.js";

export type SessionSearchCategory = "assistant" | "user" | "subagent" | "tool" | "session";

export interface SessionSearchFilters {
  includeAssistant: boolean;
  includeUser: boolean;
  includeSubagent: boolean;
  includeToolCalls: boolean;
}

export interface SessionSearchMatch {
  sessionId: string;
  messageId: string;
  category: SessionSearchCategory;
  snippet: string;
  matchStart: number;
  matchEnd: number;
  timestamp?: number;
}

export interface SessionSearchGroup {
  sessionId: string;
  title: string;
  modified: string;
  archived: boolean;
  subagent: boolean;
  matches: SessionSearchMatch[];
}

export interface SessionSearchResponse {
  query: string;
  filters: SessionSearchFilters;
  groups: SessionSearchGroup[];
  totalMatches: number;
  truncated: boolean;
  scannedSessions: number;
}

export interface SessionSearchInput {
  query: string;
  filters: SessionSearchFilters;
}

const MAX_QUERY_CHARS = 200;
const MAX_CANDIDATE_SESSIONS = 150;
const MAX_SESSIONS_WITH_RESULTS = 50;
const MAX_MATCHES_PER_SESSION = 20;
const MAX_TOTAL_MATCHES = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const TIME_BUDGET_MS = 3000;
const CONCURRENCY = 4;
const SNIPPET_CONTEXT = 60;
const MAX_SNIPPET_CHARS = 200;
const SUBAGENT_ORIGIN_TYPE = "pi-ark.subagent-origin";

interface CandidateSession {
  summary: Awaited<ReturnType<typeof readSessionList>>[number];
  filePath: string;
}

interface CandidateScanResult {
  scanned: boolean;
  timeExpired: boolean;
  sessionTruncated: boolean;
  group: SessionSearchGroup | null;
}

interface SearchableSegment {
  category: SessionSearchCategory;
  text: string;
}

function queryBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

export function parseSessionSearchFilters(query: { ai?: string; user?: string; subagent?: string; tool?: string }): SessionSearchFilters {
  return {
    includeAssistant: queryBoolean(query.ai, true),
    includeUser: queryBoolean(query.user, true),
    includeSubagent: queryBoolean(query.subagent, false),
    includeToolCalls: queryBoolean(query.tool, false),
  };
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
  }
  return parts.join("\n");
}

function summaryText(message: Record<string, unknown>): string {
  const summary = typeof message.summary === "string" ? message.summary : "";
  return summary || textFromContent(message.content);
}

function flattenArgumentValues(value: unknown, output: string[]): void {
  if (typeof value === "string") {
    if (value) output.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    output.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) flattenArgumentValues(item, output);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) flattenArgumentValues(item, output);
  }
}

function assistantToolCallText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const calls: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type !== "toolCall") continue;
    const name = typeof record.name === "string" ? record.name : "";
    if (name === "subagent") continue;
    const values: string[] = [];
    flattenArgumentValues(record.arguments, values);
    const parts = [name, ...values].filter((part) => part.length > 0);
    if (parts.length > 0) calls.push(parts.join("\n"));
  }
  return calls.join("\n");
}

function messageSegments(message: Record<string, unknown>, filters: SessionSearchFilters, isSubagent: boolean): SearchableSegment[] {
  const role = typeof message.role === "string" ? message.role : "";
  if (isSubagent) {
    let text = "";
    if (role === "user") {
      text = textFromContent(message.content);
    } else if (role === "assistant") {
      text = textFromContent(message.content);
    } else if (role === "compactionSummary" || role === "branchSummary") {
      text = summaryText(message);
    }
    return text ? [{ category: "subagent", text }] : [];
  }
  if (role === "user") {
    if (!filters.includeUser) return [];
    const text = textFromContent(message.content);
    return text ? [{ category: "user", text }] : [];
  }
  if (role === "assistant") {
    const segments: SearchableSegment[] = [];
    if (filters.includeAssistant) {
      const text = textFromContent(message.content);
      if (text) segments.push({ category: "assistant", text });
    }
    if (filters.includeToolCalls) {
      const text = assistantToolCallText(message.content);
      if (text) segments.push({ category: "tool", text });
    }
    return segments;
  }
  if (role === "toolResult") {
    if (message.toolName === "subagent") return [];
    if (!filters.includeToolCalls) return [];
    const text = textFromContent(message.content);
    return text ? [{ category: "tool", text }] : [];
  }
  if (role === "compactionSummary" || role === "branchSummary") {
    if (!filters.includeToolCalls) return [];
    const text = summaryText(message);
    return text ? [{ category: "tool", text }] : [];
  }
  return [];
}

function buildMatch(
  text: string,
  query: string,
  queryLower: string,
  sessionId: string,
  messageId: string,
  category: SessionSearchCategory,
  timestamp: number | undefined,
): SessionSearchMatch | null {
  const collapsed = collapseWhitespace(text);
  if (!collapsed) return null;
  const index = collapsed.toLowerCase().indexOf(queryLower);
  if (index < 0) return null;
  const matchLength = query.length;
  let start = Math.max(0, index - SNIPPET_CONTEXT);
  let end = Math.min(collapsed.length, index + matchLength + SNIPPET_CONTEXT);
  if (end - start > MAX_SNIPPET_CHARS) {
    const overflow = end - start - MAX_SNIPPET_CHARS;
    const leftAvailable = index - start;
    const rightAvailable = end - (index + matchLength);
    let trimLeft = Math.min(leftAvailable, Math.floor(overflow / 2));
    let trimRight = Math.min(rightAvailable, overflow - trimLeft);
    let remaining = overflow - trimLeft - trimRight;
    if (remaining > 0) {
      const extraLeft = Math.min(leftAvailable - trimLeft, remaining);
      trimLeft += extraLeft;
      remaining -= extraLeft;
    }
    if (remaining > 0) {
      trimRight += Math.min(rightAvailable - trimRight, remaining);
    }
    start += trimLeft;
    end -= trimRight;
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < collapsed.length ? "…" : "";
  const snippet = `${prefix}${collapsed.slice(start, end)}${suffix}`;
  const matchStart = prefix.length + (index - start);
  const matchEnd = matchStart + matchLength;
  return {
    sessionId,
    messageId,
    category,
    snippet,
    matchStart,
    matchEnd,
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function sessionTitle(metadataName: string | undefined, summaryName: string | undefined, firstMessage: string): string {
  const candidate = metadataName?.trim() || summaryName?.trim() || firstMessage.trim();
  if (!candidate || candidate === "(no messages)") return "New session";
  return candidate;
}

async function scanCandidate(
  candidate: CandidateSession,
  query: string,
  queryLower: string,
  filters: SessionSearchFilters,
  sessionDir: string,
  workspacePath: string,
  metadata: Record<string, { archived?: boolean; name?: string }>,
  deadline: number,
  projection?: SearchProjection,
): Promise<CandidateScanResult> {
  const empty = { scanned: false, timeExpired: false, sessionTruncated: false, group: null };
  if (Date.now() >= deadline) return { ...empty, timeExpired: true };
  let manager: SessionManager | undefined;
  if (!projection) {
    try {
      manager = SessionManager.open(candidate.filePath, sessionDir, workspacePath);
    } catch {
      return empty;
    }
  }
  const scanned = true;
  if (Date.now() >= deadline) return { ...empty, scanned, timeExpired: true };
  try {
    const isSubagent = projection?.isSubagent ?? manager!.getEntries().some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_ORIGIN_TYPE);
    if (isSubagent && !filters.includeSubagent) {
      return { scanned, timeExpired: false, sessionTruncated: false, group: null };
    }
    const messages = projection?.messages ?? buildSessionDisplayMessages(manager!);
    const meta = metadata[candidate.summary.id];
    const matches: SessionSearchMatch[] = [];
    const explicitName = meta?.name?.trim() || candidate.summary.name?.trim();
    if (explicitName) {
      const nameMatch = buildMatch(explicitName, query, queryLower, candidate.summary.id, "", "session", undefined);
      if (nameMatch) matches.push(nameMatch);
    }
    let sessionTruncated = false;
    let timeExpired = false;
    for (const message of messages) {
      if (Date.now() >= deadline) {
        timeExpired = true;
        break;
      }
      const record = message as unknown as Record<string, unknown>;
      const messageId = typeof record.messageId === "string" ? record.messageId : "";
      if (!messageId) continue;
      const segments = messageSegments(record, filters, isSubagent);
      if (segments.length === 0) continue;
      const timestamp = typeof record.timestamp === "number" && Number.isFinite(record.timestamp) ? record.timestamp : undefined;
      for (const segment of segments) {
        const match = buildMatch(segment.text, query, queryLower, candidate.summary.id, messageId, segment.category, timestamp);
        if (!match) continue;
        if (matches.length >= MAX_MATCHES_PER_SESSION) {
          sessionTruncated = true;
          break;
        }
        matches.push(match);
      }
      if (sessionTruncated) break;
    }
    if (matches.length === 0) {
      return { scanned, timeExpired, sessionTruncated, group: null };
    }
    const group: SessionSearchGroup = {
      sessionId: candidate.summary.id,
      title: sessionTitle(meta?.name, candidate.summary.name, candidate.summary.firstMessage),
      modified: candidate.summary.modified.toISOString(),
      archived: Boolean(meta?.archived),
      subagent: isSubagent,
      matches,
    };
    return { scanned, timeExpired, sessionTruncated, group };
  } catch {
    return { scanned, timeExpired: false, sessionTruncated: false, group: null };
  }
}

export async function searchSessions(workspace: WorkspaceDefinition, input: SessionSearchInput, isCurrent?: () => boolean): Promise<SessionSearchResponse> {
  const query = typeof input?.query === "string" ? input.query.trim() : "";
  const filters: SessionSearchFilters = {
    includeAssistant: Boolean(input?.filters?.includeAssistant),
    includeUser: Boolean(input?.filters?.includeUser),
    includeSubagent: Boolean(input?.filters?.includeSubagent),
    includeToolCalls: Boolean(input?.filters?.includeToolCalls),
  };
  if (query.length > MAX_QUERY_CHARS) {
    throw Object.assign(new Error(`Search query must be at most ${MAX_QUERY_CHARS} characters`), { statusCode: 400 });
  }
  const empty: SessionSearchResponse = { query, filters, groups: [], totalMatches: 0, truncated: false, scannedSessions: 0 };
  if (!query) return empty;
  const startedAt = Date.now();
  const deadline = startedAt + TIME_BUDGET_MS;
  const sessionDir = await ensureWorkspaceState(workspace);
  // Workspace removal or relocation can finish while the directory is being prepared.
  if (isCurrent && !isCurrent()) return empty;
  const [summaries, metadata, directoryNames] = await Promise.all([
    readSessionList(workspace.path, sessionDir),
    getSessionMetadata(workspace),
    readdir(sessionDir),
  ]);
  const fileNames = directoryNames.filter((name) => name.endsWith(".jsonl"));
  const sorted = [...summaries].sort((left, right) => right.modified.getTime() - left.modified.getTime());
  const candidates: CandidateSession[] = [];
  let truncated = false;
  for (const summary of sorted) {
    const fileName = fileNames.find((name) => name === `${summary.id}.jsonl` || name.endsWith(`_${summary.id}.jsonl`));
    if (!fileName) continue;
    if (candidates.length >= MAX_CANDIDATE_SESSIONS) {
      truncated = true;
      break;
    }
    candidates.push({ summary, filePath: join(sessionDir, fileName) });
  }

  const groups: SessionSearchGroup[] = [];
  let totalMatches = 0;
  let scannedSessions = 0;
  let totalBytes = 0;
  let stop = false;
  const queryLower = query.toLowerCase();
  const metadataByName = metadata as Record<string, { archived?: boolean; name?: string }>;

  const worker = candidates.length ? createRustSessionSearch(deadline) : undefined;
  try {
    for (let index = 0; index < candidates.length && !stop;) {
      if (Date.now() >= deadline) {
        truncated = true;
        break;
      }
      if (groups.length >= MAX_SESSIONS_WITH_RESULTS || totalMatches >= MAX_TOTAL_MATCHES) {
        truncated = true;
        break;
      }
      const batch: (CandidateSession & SearchFile)[] = [];
      while (batch.length < CONCURRENCY && index < candidates.length) {
        const candidate = candidates[index++];
        if (Date.now() >= deadline) {
          truncated = true;
          stop = true;
          break;
        }
        if (totalBytes >= MAX_TOTAL_BYTES) {
          truncated = true;
          stop = true;
          break;
        }
        let fileStats;
        try {
          fileStats = await stat(candidate.filePath, { bigint: true });
        } catch {
          continue;
        }
        if (!fileStats.isFile()) continue;
        const size = Number(fileStats.size);
        if (size > MAX_FILE_BYTES) {
          truncated = true;
          continue;
        }
        if (totalBytes + size > MAX_TOTAL_BYTES) {
          truncated = true;
          stop = true;
          break;
        }
        totalBytes += size;
        batch.push({ ...candidate, stamp: fileStats });
      }
      if (batch.length === 0) {
        if (stop) break;
        continue;
      }
      const projections = await worker?.scan(batch, queryLower, filters);
      const results = await Promise.all(batch.map((candidate, i) => scanCandidate(
        candidate,
        query,
        queryLower,
        filters,
        sessionDir,
        workspace.path,
        metadataByName,
        deadline,
        projections?.[i],
      )));
      for (const result of results) {
        if (result.scanned) scannedSessions++;
        if (result.timeExpired) truncated = true;
        if (result.sessionTruncated) truncated = true;
        if (!result.group) continue;
        if (groups.length >= MAX_SESSIONS_WITH_RESULTS) {
          truncated = true;
          continue;
        }
        const remaining = MAX_TOTAL_MATCHES - totalMatches;
        if (remaining <= 0) {
          truncated = true;
          continue;
        }
        let matches = result.group.matches;
        if (matches.length > remaining) {
          matches = matches.slice(0, remaining);
          truncated = true;
        }
        if (matches.length === 0) {
          truncated = true;
          continue;
        }
        const group = matches === result.group.matches ? result.group : { ...result.group, matches };
        groups.push(group);
        totalMatches += matches.length;
      }
    }
  } finally {
    worker?.close();
  }

  return {
    query,
    filters,
    groups,
    totalMatches,
    truncated,
    scannedSessions,
  };
}
