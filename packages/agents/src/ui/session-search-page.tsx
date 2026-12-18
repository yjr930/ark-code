import * as React from '@theia/core/shared/react';
import type {
    SessionSearchFilters,
    SessionSearchGroup,
    SessionSearchMatch,
    SessionSearchResponse
} from '../common/agents-types';
import type { AgentsClientStore } from './client/agents-client';
import { formatMessageTime } from './conversation/conversation-format';
import { AgentsIcon } from './icons';
import { useAgentsUi } from './platform';
import {
    deleteSessionSearchCache,
    readSessionSearchCache,
    sessionSearchCacheKey,
    writeSessionSearchCache
} from './session-search-cache';

export interface SessionSearchPageProps {
    client: AgentsClientStore;
    query: string;
    filters: SessionSearchFilters;
    onOpenResult(sessionId: string, messageId: string): void;
    /** False while the page is kept mounted behind the conversation of a search result. */
    visible?: boolean;
}

interface SearchState {
    key: string;
    response?: SessionSearchResponse;
    error?: string;
}

const SEARCH_DEBOUNCE_MS = 300;

function categoryLabel(category: SessionSearchMatch['category']): string {
    if (category === 'assistant') return 'AI';
    if (category === 'user') return 'User';
    if (category === 'tool') return 'Tool calls';
    if (category === 'session') return 'Session';
    return 'Sub-agent';
}

function HighlightedSnippet(props: { match: SessionSearchMatch }): React.ReactElement {
    const { snippet, matchStart, matchEnd } = props.match;
    const start = Math.max(0, Math.min(matchStart, snippet.length));
    const end = Math.max(start, Math.min(matchEnd, snippet.length));
    if (end <= start) {
        return <>{snippet}</>;
    }
    return <>
        {snippet.slice(0, start)}
        <mark>{snippet.slice(start, end)}</mark>
        {snippet.slice(end)}
    </>;
}

function SessionSearchGroupSection(props: {
    group: SessionSearchGroup;
    onOpenResult(sessionId: string, messageId: string): void;
}): React.ReactElement {
    const { group } = props;
    const matchCount = group.matches.length;
    return <section className="arkcode-agents-session-search-group">
        <header className="arkcode-agents-session-search-group-head">
            <h3 title={group.title}>{group.title || 'New session'}</h3>
            <span className="arkcode-agents-session-search-group-count">{matchCount === 1 ? '1 match' : `${matchCount} matches`}</span>
            {group.subagent && <span className="arkcode-agents-session-search-badge subagent">Sub-agent</span>}
            {group.archived && <span className="arkcode-agents-session-search-badge archived">Archived</span>}
        </header>
        <div className="arkcode-agents-session-search-matches">
            {group.matches.map((match, index) => {
                const time = formatMessageTime(match.timestamp);
                return <button
                    type="button"
                    className="arkcode-agents-session-search-match"
                    title={match.category === 'session' ? 'Open session' : 'Open message'}
                    key={`${match.messageId}-${index}`}
                    onClick={() => props.onOpenResult(group.sessionId, match.messageId)}
                >
                    <span className="arkcode-agents-session-search-match-meta">
                        <span className={`arkcode-agents-session-search-category ${match.category}`}>{categoryLabel(match.category)}</span>
                        {time && <time dateTime={time.dateTime}>{time.label}</time>}
                    </span>
                    <span className="arkcode-agents-session-search-snippet"><HighlightedSnippet match={match} /></span>
                </button>;
            })}
        </div>
    </section>;
}

/**
 * Unified session search results of the Agent shell.
 * The page keeps the document order of the service response, debounces typing by 300 ms, reruns
 * immediately when the filters change, and ignores responses of superseded requests.
 */
export function SessionSearchPage(props: SessionSearchPageProps): React.ReactElement {
    const { platform } = useAgentsUi();
    const trimmedQuery = props.query.trim();
    const workspaceId = props.client.getState().workspace?.id;
    const filtersKey = `${props.filters.includeAssistant}:${props.filters.includeUser}:${props.filters.includeToolCalls}:${props.filters.includeSubagent}`;
    const currentKey = sessionSearchCacheKey(workspaceId, trimmedQuery, props.filters);
    const [initialResponse] = React.useState(() => trimmedQuery.length > 0
        ? readSessionSearchCache(workspaceId, trimmedQuery, props.filters)
        : undefined);
    const [debouncedQuery, setDebouncedQuery] = React.useState(() => initialResponse ? trimmedQuery : '');
    const [state, setState] = React.useState<SearchState | undefined>(() => initialResponse
        ? { key: currentKey, response: initialResponse }
        : undefined);
    const [revision, setRevision] = React.useState(0);
    const filtersRef = React.useRef(props.filters);
    filtersRef.current = props.filters;
    const requestIdRef = React.useRef(0);
    const filtersKeyRef = React.useRef(filtersKey);
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const scrollTopRef = React.useRef(0);

    React.useEffect(() => {
        if (trimmedQuery.length === 0) {
            setDebouncedQuery('');
            return undefined;
        }
        const timer = window.setTimeout(() => setDebouncedQuery(trimmedQuery), SEARCH_DEBOUNCE_MS);
        return () => window.clearTimeout(timer);
    }, [trimmedQuery]);

    React.useEffect(() => {
        if (filtersKeyRef.current === filtersKey) {
            return;
        }
        filtersKeyRef.current = filtersKey;
        if (trimmedQuery.length === 0) {
            return;
        }
        setDebouncedQuery(trimmedQuery);
        setRevision(value => value + 1);
    }, [filtersKey, trimmedQuery]);

    React.useEffect(() => {
        const queryToSearch = debouncedQuery.trim();
        if (queryToSearch.length === 0) {
            requestIdRef.current += 1;
            setState(undefined);
            return undefined;
        }
        const requestKey = sessionSearchCacheKey(workspaceId, queryToSearch, filtersRef.current);
        const cached = readSessionSearchCache(workspaceId, queryToSearch, filtersRef.current);
        const requestId = requestIdRef.current + 1;
        requestIdRef.current = requestId;
        if (cached) {
            setState(current => current?.key === requestKey && current.response === cached
                ? current
                : { key: requestKey, response: cached });
            return undefined;
        }
        let cancelled = false;
        setState(undefined);
        void props.client.searchSessions(queryToSearch, filtersRef.current)
            .then(result => {
                if (cancelled || requestId !== requestIdRef.current) {
                    return;
                }
                writeSessionSearchCache(workspaceId, queryToSearch, filtersRef.current, result);
                setState({ key: requestKey, response: result });
            })
            .catch(reason => {
                if (cancelled || requestId !== requestIdRef.current) {
                    return;
                }
                setState({
                    key: requestKey,
                    error: reason instanceof Error && reason.message ? reason.message : 'Cannot search sessions.'
                });
            });
        return () => {
            cancelled = true;
        };
    }, [props.client, workspaceId, debouncedQuery, filtersKey, revision]);

    React.useLayoutEffect(() => {
        if (props.visible === false) {
            return;
        }
        const scroll = scrollRef.current;
        if (scroll) {
            scroll.scrollTop = scrollTopRef.current;
        }
    }, [props.visible]);

    const pending = trimmedQuery.length > 0 && trimmedQuery !== debouncedQuery;
    const resultReady = state?.key === currentKey;
    const busy = trimmedQuery.length > 0 && (pending || !resultReady);
    const response = resultReady ? state?.response : undefined;
    const error = resultReady ? state?.error : undefined;
    const groups = response?.groups ?? [];
    const displayedMatches = groups.reduce((total, group) => total + group.matches.length, 0);
    const subtitleCount = response
        ? ` · ${displayedMatches} ${displayedMatches === 1 ? 'match' : 'matches'}`
        : '';
    const retry = (): void => {
        deleteSessionSearchCache(workspaceId, trimmedQuery, filtersRef.current);
        setState(undefined);
        setRevision(value => value + 1);
    };

    let content: React.ReactNode;
    if (busy) {
        content = <div className="arkcode-agents-session-search-state loading" role="status" aria-live="polite">
            <span className="arkcode-agents-session-search-state-icon"><AgentsIcon name="loader" size={20} /></span>
            <strong>Searching sessions</strong>
            <span>Looking for matches of “{trimmedQuery}”.</span>
        </div>;
    } else if (error) {
        content = <div className="arkcode-agents-session-search-state error" role="alert">
            <span className="arkcode-agents-session-search-state-icon"><AgentsIcon name="warning" size={20} /></span>
            <strong>Search failed</strong>
            <span>{error}</span>
            <button type="button" className="arkcode-agents-secondary-button" onClick={retry}>Retry</button>
        </div>;
    } else if (!response || displayedMatches === 0) {
        content = <div className="arkcode-agents-session-search-state empty" role="status">
            <span className="arkcode-agents-session-search-state-icon"><AgentsIcon name="search" size={20} /></span>
            <strong>No matches</strong>
            <span>No message in this workspace matches “{trimmedQuery}”. Try another query or enable more categories in the filter.</span>
        </div>;
    } else {
        content = <>
            {response.truncated && <div className="arkcode-agents-session-search-truncated" role="status">
                <AgentsIcon name="info" size={14} />
                <span>Showing the first {displayedMatches} {displayedMatches === 1 ? 'match' : 'matches'}. Refine the query to see fewer results.</span>
            </div>}
            {groups.map(group => <SessionSearchGroupSection
                key={group.sessionId}
                group={group}
                onOpenResult={props.onOpenResult}
            />)}
        </>;
    }

    return <section
        className="arkcode-agents-session-search-page"
        data-arkcode-agents-theme={platform.getTheme()}
        aria-label="Session search"
    >
        <header className="arkcode-agents-session-search-head">
            <div className="arkcode-agents-session-search-head-title">
                <h2>Session search</h2>
                <p title={trimmedQuery}>Results for “{trimmedQuery}”{subtitleCount}</p>
            </div>
        </header>
        <div
            ref={scrollRef}
            className="arkcode-agents-session-search-scroll"
            onScroll={event => { scrollTopRef.current = event.currentTarget.scrollTop; }}
        >
            <div className="arkcode-agents-session-search-content">
                {content}
            </div>
        </div>
    </section>;
}
