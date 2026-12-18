import * as React from '@theia/core/shared/react';
import type { SessionSearchFilters } from '../../common/agents-types';
import { AgentsIcon } from '../icons';
import {
    DEFAULT_SESSION_SEARCH_FILTERS,
    SessionSearchFiltersPopover,
    sessionSearchFiltersAreDefault
} from '../session-search-controls';
import {
    applyConversationFindHighlights,
    clearConversationFindHighlights,
    computeConversationFindRanges,
    MAX_CONVERSATION_FIND_QUERY_LENGTH,
    MAX_CONVERSATION_FIND_RANGES,
    openClosedDetailsForRange,
    scrollConversationRangeIntoView
} from './conversation-find';

export interface SessionFindBarProps {
    open: boolean;
    /** Incremented when the find command reveals an already open bar, so the input focuses again. */
    requestKey: number;
    sessionId: string;
    scrollRef: React.RefObject<HTMLDivElement>;
    /** Called before a find navigation opens details or scrolls the transcript. */
    onBeforeScroll(): void;
    /** Reports whether the find bar is open with the Tool calls filter active. */
    onToolCallsFilterChange?(active: boolean): void;
    onClose(): void;
}

export function SessionFindBar(props: SessionFindBarProps): React.ReactElement | null {
    const { open, requestKey, sessionId, scrollRef, onBeforeScroll, onToolCallsFilterChange, onClose } = props;
    const [query, setQuery] = React.useState('');
    const [filters, setFilters] = React.useState<SessionSearchFilters>({ ...DEFAULT_SESSION_SEARCH_FILTERS });
    const [total, setTotal] = React.useState(0);
    const [current, setCurrent] = React.useState(0);
    const [truncated, setTruncated] = React.useState(false);
    const inputRef = React.useRef<HTMLInputElement>(null);
    const rangesRef = React.useRef<Range[]>([]);
    const currentRef = React.useRef(0);
    const frameRef = React.useRef<number | undefined>(undefined);
    const runSearchRef = React.useRef<(scroll: boolean, preserveCurrent: boolean) => void>(() => undefined);
    const queryRef = React.useRef('');
    const filtersRef = React.useRef<SessionSearchFilters>(filters);
    const openRef = React.useRef(open);
    openRef.current = open;

    const findRoot = React.useCallback((): HTMLElement | null => {
        const ref = scrollRef.current;
        if (!ref) {
            return null;
        }
        return ref.classList.contains('arkcode-agents-transcript')
            ? ref
            : ref.querySelector<HTMLElement>('.arkcode-agents-transcript');
    }, [scrollRef]);

    const scheduleSearch = React.useCallback((scroll: boolean, preserveCurrent: boolean): void => {
        if (frameRef.current !== undefined) {
            cancelAnimationFrame(frameRef.current);
        }
        frameRef.current = requestAnimationFrame(() => {
            frameRef.current = undefined;
            runSearchRef.current(scroll, preserveCurrent);
        });
    }, []);

    const scrollToCurrentRange = React.useCallback((root: HTMLElement, range: Range): void => {
        onBeforeScroll();
        const openedDetails = openClosedDetailsForRange(range);
        scrollConversationRangeIntoView(root, range);
        if (openedDetails) {
            // The disclosure renders its body after React applies the toggle, so re-measure the match.
            requestAnimationFrame(() => requestAnimationFrame(() => scheduleSearch(true, true)));
        }
    }, [onBeforeScroll, scheduleSearch]);

    const runSearch = React.useCallback((scroll: boolean, preserveCurrent: boolean): void => {
        if (!openRef.current) {
            return;
        }
        const root = findRoot();
        const result = root
            ? computeConversationFindRanges(root, queryRef.current, filtersRef.current)
            : { ranges: [], total: 0, truncated: false };
        rangesRef.current = result.ranges;
        const nextCurrent = result.ranges.length > 0
            ? (preserveCurrent ? Math.min(currentRef.current, result.ranges.length - 1) : result.ranges.length - 1)
            : 0;
        currentRef.current = nextCurrent;
        setTotal(result.total);
        setCurrent(nextCurrent);
        setTruncated(result.truncated);
        applyConversationFindHighlights(result.ranges, nextCurrent);
        if (scroll && root && result.ranges.length > 0) {
            scrollToCurrentRange(root, result.ranges[nextCurrent]);
        }
    }, [findRoot, scrollToCurrentRange]);

    runSearchRef.current = runSearch;

    const go = (delta: number): void => {
        const ranges = rangesRef.current;
        if (ranges.length === 0) {
            return;
        }
        const next = (currentRef.current + delta + ranges.length) % ranges.length;
        currentRef.current = next;
        setCurrent(next);
        applyConversationFindHighlights(ranges, next);
        const root = findRoot();
        if (root) {
            scrollToCurrentRange(root, ranges[next]);
        }
    };

    const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            go(event.shiftKey ? -1 : 1);
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
        }
    };

    const toolCallsFilterActive = open && filters.includeToolCalls;

    React.useEffect(() => {
        if (!onToolCallsFilterChange) {
            return undefined;
        }
        onToolCallsFilterChange(toolCallsFilterActive);
        return () => {
            if (toolCallsFilterActive) {
                onToolCallsFilterChange(false);
            }
        };
    }, [onToolCallsFilterChange, toolCallsFilterActive]);

    React.useEffect(() => {
        queryRef.current = query;
        filtersRef.current = filters;
        if (!open) {
            return;
        }
        runSearch(true, false);
    }, [query, filters, open, sessionId, runSearch]);

    React.useEffect(() => {
        if (open) {
            return;
        }
        if (frameRef.current !== undefined) {
            cancelAnimationFrame(frameRef.current);
            frameRef.current = undefined;
        }
        clearConversationFindHighlights();
    }, [open]);

    React.useEffect(() => {
        if (frameRef.current !== undefined) {
            cancelAnimationFrame(frameRef.current);
            frameRef.current = undefined;
        }
        rangesRef.current = [];
        currentRef.current = 0;
        setTotal(0);
        setCurrent(0);
        setTruncated(false);
        setQuery('');
        setFilters(currentFilters => sessionSearchFiltersAreDefault(currentFilters) ? currentFilters : { ...DEFAULT_SESSION_SEARCH_FILTERS });
        clearConversationFindHighlights();
    }, [sessionId]);

    React.useEffect(() => {
        if (!open) {
            return;
        }
        const input = inputRef.current;
        if (input) {
            input.focus();
            input.select();
        }
    }, [open, requestKey]);

    React.useEffect(() => {
        if (!open) {
            return undefined;
        }
        const root = findRoot();
        if (!root) {
            return undefined;
        }
        const observer = new MutationObserver(records => {
            if (!openRef.current || queryRef.current.trim().length === 0) {
                return;
            }
            const hasExternalMutation = records.some(record => {
                const target = record.target;
                const element = target instanceof Element ? target : target.parentElement;
                return !element?.closest('.arkcode-agents-find-bar, .arkcode-agents-search-filters-popover');
            });
            if (hasExternalMutation) {
                scheduleSearch(false, true);
            }
        });
        observer.observe(root, { subtree: true, childList: true, characterData: true });
        return () => observer.disconnect();
    }, [open, findRoot, scheduleSearch, sessionId]);

    React.useEffect(() => () => {
        if (frameRef.current !== undefined) {
            cancelAnimationFrame(frameRef.current);
            frameRef.current = undefined;
        }
        clearConversationFindHighlights();
    }, []);

    if (!open) {
        return null;
    }

    const trimmed = query.trim();
    const countLabel = trimmed.length === 0
        ? ''
        : total === 0
            ? 'No results'
            : truncated
                ? `${current + 1} / ${MAX_CONVERSATION_FIND_RANGES}+`
                : `${current + 1} / ${total}`;

    return <div
        className="arkcode-agents-find-bar"
        role="search"
        aria-label="Search in session"
        onKeyDown={event => {
            if (event.key === 'Escape' && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        }}
    >
        <span className="arkcode-agents-find-bar-icon" aria-hidden="true"><AgentsIcon name="search" size={14} /></span>
        <input
            ref={inputRef}
            className="arkcode-agents-find-bar-input"
            type="text"
            placeholder="Search in session"
            aria-label="Search in session"
            maxLength={MAX_CONVERSATION_FIND_QUERY_LENGTH}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
        />
        <span className="arkcode-agents-find-bar-count" aria-live="polite">{countLabel}</span>
        <SessionSearchFiltersPopover
            filters={filters}
            onChange={setFilters}
            className="arkcode-agents-find-bar-filters"
        />
        <button
            type="button"
            className="arkcode-agents-find-bar-button"
            title="Previous match (Shift+Enter)"
            aria-label="Previous match"
            disabled={total === 0}
            onClick={() => go(-1)}
        >
            <AgentsIcon name="chevron-up" size={14} />
        </button>
        <button
            type="button"
            className="arkcode-agents-find-bar-button"
            title="Next match (Enter)"
            aria-label="Next match"
            disabled={total === 0}
            onClick={() => go(1)}
        >
            <AgentsIcon name="chevron-down" size={14} />
        </button>
        <button
            type="button"
            className="arkcode-agents-find-bar-button"
            title="Close find (Escape)"
            aria-label="Close find"
            onClick={onClose}
        >
            <AgentsIcon name="x" size={14} />
        </button>
    </div>;
}
