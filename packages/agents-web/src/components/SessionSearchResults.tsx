import { LoaderCircle, RotateCw, Search, TriangleAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../api";
import { formatMessageTime } from "../message-time";
import type { SessionSearchFilters as SessionSearchFilterValues, SessionSearchMatch, SessionSearchResponse } from "../types";

const CATEGORY_LABELS: Record<SessionSearchMatch["category"], string> = {
  assistant: "AI",
  user: "User",
  subagent: "Sub-agent",
  tool: "Tool calls",
  session: "Session",
};

/** Number of cached result pages kept in memory across results page mounts. */
const SEARCH_CACHE_LIMIT = 8;
const searchCache = new Map<string, SessionSearchResponse>();

function normalizeSearchQuery(value: string): string {
  return value.trim().toLowerCase();
}

function searchCacheKey(workspaceId: string, query: string, filters: SessionSearchFilterValues): string {
  return `${workspaceId}\u0000${normalizeSearchQuery(query)}\u0000${filters.includeAssistant ? "a" : ""}${filters.includeUser ? "u" : ""}${filters.includeSubagent ? "s" : ""}${filters.includeToolCalls ? "t" : ""}`;
}

/** Reads one cached response and refreshes its recency; absent entries return undefined. */
function readSearchCache(key: string): SessionSearchResponse | undefined {
  const cached = searchCache.get(key);
  if (!cached) return undefined;
  searchCache.delete(key);
  searchCache.set(key, cached);
  return cached;
}

function writeSearchCache(key: string, response: SessionSearchResponse): void {
  searchCache.delete(key);
  searchCache.set(key, response);
  while (searchCache.size > SEARCH_CACHE_LIMIT) {
    const oldest = searchCache.keys().next().value;
    if (oldest === undefined) break;
    searchCache.delete(oldest);
  }
}

function deleteSearchCache(key: string): void {
  searchCache.delete(key);
}

export function SessionSearchResults({ workspaceId, query, requestQuery, filters, hidden = false, onOpenMatch }: {
  workspaceId: string;
  query: string;
  requestQuery: string;
  filters: SessionSearchFilterValues;
  hidden?: boolean;
  onOpenMatch: (match: SessionSearchMatch) => void;
}) {
  const [response, setResponse] = useState<SessionSearchResponse | null>(() => readSearchCache(searchCacheKey(workspaceId, requestQuery, filters)) ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [retryToken, setRetryToken] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  /** Last visible scroll offset; keeps the reading position when the host is hidden and shown again. */
  const savedScrollTop = useRef(0);

  useEffect(() => {
    const searchQuery = requestQuery.trim();
    if (!searchQuery) {
      setResponse(null);
      setLoading(false);
      setError("");
      return;
    }
    const cacheKey = searchCacheKey(workspaceId, searchQuery, filters);
    const cached = readSearchCache(cacheKey);
    if (cached) {
      setResponse(cached);
      setLoading(false);
      setError("");
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    api.searchSessions(workspaceId, searchQuery, filters, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      writeSearchCache(cacheKey, result);
      setResponse(result);
      setLoading(false);
    }).catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      setResponse(null);
      setError(reason instanceof Error ? reason.message : "Cannot search sessions");
      setLoading(false);
    });
    return () => { controller.abort(); };
  }, [workspaceId, requestQuery, filters, retryToken]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || hidden) return;
    body.scrollTop = savedScrollTop.current;
  }, [hidden]);

  const trimmedQuery = query.trim();
  const trimmedRequest = requestQuery.trim();
  const matchingResponse = response
    && normalizeSearchQuery(response.query) === normalizeSearchQuery(trimmedRequest)
    && response.filters.includeAssistant === filters.includeAssistant
    && response.filters.includeUser === filters.includeUser
    && response.filters.includeSubagent === filters.includeSubagent
    && response.filters.includeToolCalls === filters.includeToolCalls
    ? response
    : null;
  const pending = loading || trimmedQuery !== trimmedRequest || (!matchingResponse && !error);
  const displayQuery = trimmedQuery || query;
  const totalMatches = matchingResponse?.totalMatches ?? 0;
  const sessionCount = matchingResponse?.groups.length ?? 0;
  const subtitle = pending
    ? `Searching for “${displayQuery}”`
    : error
      ? `“${displayQuery}”`
      : matchingResponse
        ? `“${displayQuery}” · ${totalMatches} ${totalMatches === 1 ? "match" : "matches"} in ${sessionCount} ${sessionCount === 1 ? "session" : "sessions"}`
        : `“${displayQuery}”`;

  const retry = () => {
    const searchQuery = requestQuery.trim();
    if (searchQuery) deleteSearchCache(searchCacheKey(workspaceId, searchQuery, filters));
    setError("");
    setLoading(true);
    setRetryToken((token) => token + 1);
  };

  return <div className="session-search-page">
    <header className="page-header session-search-header">
      <div className="session-search-heading">
        <h2>Session search</h2>
        <p title={subtitle}>{subtitle}</p>
      </div>
    </header>
    <div className="session-search-body" ref={bodyRef} onScroll={(event) => { savedScrollTop.current = event.currentTarget.scrollTop; }}>
      <div className="session-search-content">
        {matchingResponse?.truncated && <div className="session-search-truncated" role="status"><TriangleAlert size={14} /><span>More matches exist than this search returned. Refine the query or filters to see other results.</span></div>}
        {pending ? <div className="session-search-state" role="status" aria-live="polite">
          <div className="session-search-state-icon"><LoaderCircle size={20} className="session-search-spinner" /></div>
          <strong>Searching sessions</strong>
          <p>Looking for “{displayQuery}” across this workspace.</p>
        </div> : error ? <div className="session-search-state error" role="alert">
          <div className="session-search-state-icon"><TriangleAlert size={20} /></div>
          <strong>Session search failed</strong>
          <p>{error}</p>
          <button type="button" className="secondary-button session-search-retry" onClick={retry}><RotateCw size={14} />Retry</button>
        </div> : matchingResponse && matchingResponse.groups.length > 0 ? <div className="session-search-groups">
          {matchingResponse.groups.map((group) => {
            const title = group.title || "New session";
            return <section className="session-search-group" key={group.sessionId} aria-label={`Search matches in ${title}`}>
              <div className="session-search-group-header">
                <strong className="session-search-group-title" title={title}>{title}</strong>
                <span className="session-search-group-count">{group.matches.length} {group.matches.length === 1 ? "match" : "matches"}</span>
                {group.subagent && <span className="session-search-badge subagent">Sub-agent</span>}
                {group.archived && <span className="session-search-badge archived">Archived</span>}
              </div>
              {group.matches.map((match, index) => {
                const label = CATEGORY_LABELS[match.category] || "AI";
                const time = formatMessageTime(match.timestamp);
                const start = Math.max(0, Math.min(match.snippet.length, match.matchStart));
                const end = Math.max(start, Math.min(match.snippet.length, match.matchEnd));
                const titleText = match.category === "session" ? `Open session ${title}` : `Open ${label} match in ${title}`;
                return <button type="button" className="session-search-match" onClick={() => onOpenMatch(match)} key={`${match.sessionId}:${match.messageId}:${match.category}:${index}`} title={titleText}>
                  <span className="session-search-match-meta">
                    <span className={`session-search-match-category ${match.category}`}>{label}</span>
                    {time && <time dateTime={time.dateTime}>{time.label}</time>}
                  </span>
                  <p className="session-search-match-snippet">
                    {match.snippet.slice(0, start)}
                    {end > start && <mark>{match.snippet.slice(start, end)}</mark>}
                    {match.snippet.slice(end)}
                  </p>
                </button>;
              })}
            </section>;
          })}
        </div> : <div className="session-search-state">
          <div className="session-search-state-icon"><Search size={20} /></div>
          <strong>No matches found</strong>
          <p>Try another query or enable more message filters.</p>
        </div>}
      </div>
    </div>
  </div>;
}
