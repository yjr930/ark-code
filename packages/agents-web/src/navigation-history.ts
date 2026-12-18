import type { PermalinkTarget } from "./permalinks";
import type { SessionSearchFilters } from "./types";

export interface AgentReturnPosition {
  workspaceId: string;
  sessionId: string;
  messageId?: string;
  leafEntryId?: string;
  scrollTop: number;
  followOutput: boolean;
}

export function withAgentReturnPosition(state: unknown, position: AgentReturnPosition): Record<string, unknown> {
  return { ...(state && typeof state === "object" && !Array.isArray(state) ? state : {}), piArkAgentReturn: position };
}

export function readAgentReturnPosition(state: unknown, target: PermalinkTarget): AgentReturnPosition | undefined {
  if (target.page !== "agent" || !state || typeof state !== "object" || !("piArkAgentReturn" in state)) return;
  const position = state.piArkAgentReturn as AgentReturnPosition | undefined;
  if (!position || typeof position !== "object" || position.workspaceId !== target.workspaceId || position.sessionId !== target.sessionId || position.messageId !== target.messageId || position.leafEntryId !== target.leafEntryId) return;
  if (typeof position.scrollTop !== "number" || !Number.isFinite(position.scrollTop) || position.scrollTop < 0 || typeof position.followOutput !== "boolean") return;
  return position;
}

export type SessionSearchHistoryView = "results" | "session";

export interface SessionSearchHistoryState {
  workspaceId: string;
  query: string;
  filters: SessionSearchFilters;
  view: SessionSearchHistoryView;
}

/** Writes the session search payload into a history entry while keeping every other state key. */
export function withSessionSearch(state: unknown, search: SessionSearchHistoryState | undefined): Record<string, unknown> {
  const base = state && typeof state === "object" && !Array.isArray(state) ? { ...(state as Record<string, unknown>) } : {};
  if (search) {
    base.piArkSessionSearch = {
      workspaceId: search.workspaceId,
      query: search.query,
      filters: {
        includeAssistant: search.filters.includeAssistant,
        includeUser: search.filters.includeUser,
        includeSubagent: search.filters.includeSubagent,
        includeToolCalls: search.filters.includeToolCalls,
      },
      view: search.view,
    };
  } else {
    delete base.piArkSessionSearch;
  }
  return base;
}

/** Reads and validates the session search payload stored in a history entry. */
export function readSessionSearch(state: unknown): SessionSearchHistoryState | undefined {
  if (!state || typeof state !== "object" || Array.isArray(state) || !("piArkSessionSearch" in state)) return;
  const raw = (state as { piArkSessionSearch?: unknown }).piArkSessionSearch;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const payload = raw as Record<string, unknown>;
  if (typeof payload.workspaceId !== "string" || !payload.workspaceId) return;
  if (typeof payload.query !== "string" || !payload.query.trim()) return;
  if (payload.view !== "results" && payload.view !== "session") return;
  const filters = payload.filters;
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return;
  const record = filters as Record<string, unknown>;
  if (typeof record.includeAssistant !== "boolean" || typeof record.includeUser !== "boolean" || typeof record.includeSubagent !== "boolean") return;
  return {
    workspaceId: payload.workspaceId,
    query: payload.query,
    filters: {
      includeAssistant: record.includeAssistant,
      includeUser: record.includeUser,
      includeSubagent: record.includeSubagent,
      includeToolCalls: typeof record.includeToolCalls === "boolean" ? record.includeToolCalls : false,
    },
    view: payload.view,
  };
}
