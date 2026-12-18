import type { SessionSearchFilters, SessionSearchResponse } from '../common/agents-types';

/** Number of recent search responses kept across page mounts. */
export const SESSION_SEARCH_CACHE_LIMIT = 8;

interface SessionSearchCacheEntry {
    response: SessionSearchResponse;
}

const cache = new Map<string, SessionSearchCacheEntry>();

/** Case-insensitive query normalization matching the service search comparison. */
export function normalizeSessionSearchQuery(query: string): string {
    return query.trim().toLowerCase();
}

/** Stable key of the four category filters. */
export function sessionSearchFiltersKey(filters: SessionSearchFilters): string {
    return `${filters.includeAssistant ? 1 : 0}:${filters.includeUser ? 1 : 0}:${filters.includeToolCalls ? 1 : 0}:${filters.includeSubagent ? 1 : 0}`;
}

/** Cache identity of one workspace, query and filter combination. */
export function sessionSearchCacheKey(workspaceId: string | undefined, query: string, filters: SessionSearchFilters): string {
    return `${workspaceId ?? ''}\u0000${normalizeSessionSearchQuery(query)}\u0000${sessionSearchFiltersKey(filters)}`;
}

export function readSessionSearchCache(
    workspaceId: string | undefined,
    query: string,
    filters: SessionSearchFilters
): SessionSearchResponse | undefined {
    const key = sessionSearchCacheKey(workspaceId, query, filters);
    const entry = cache.get(key);
    if (!entry) {
        return undefined;
    }
    return entry.response;
}

export function writeSessionSearchCache(
    workspaceId: string | undefined,
    query: string,
    filters: SessionSearchFilters,
    response: SessionSearchResponse
): void {
    const key = sessionSearchCacheKey(workspaceId, query, filters);
    if (cache.has(key)) {
        cache.delete(key);
    }
    cache.set(key, { response });
    while (cache.size > SESSION_SEARCH_CACHE_LIMIT) {
        const oldest = cache.keys().next();
        if (oldest.done) {
            break;
        }
        cache.delete(oldest.value);
    }
}

export function deleteSessionSearchCache(
    workspaceId: string | undefined,
    query: string,
    filters: SessionSearchFilters
): void {
    cache.delete(sessionSearchCacheKey(workspaceId, query, filters));
}
