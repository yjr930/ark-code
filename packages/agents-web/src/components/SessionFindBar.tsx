import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { applySessionFindHighlights, clearSessionFindHighlights, collectSessionFindRanges, openClosedDetailsForRange, scrollRangeToCenter, SESSION_FIND_MAX_QUERY_LENGTH } from "../session-find";
import type { SessionSearchFilters as SessionSearchFilterValues } from "../types";
import { DEFAULT_SESSION_SEARCH_FILTERS, SessionSearchFilters } from "./SessionSearchFilters";

export function SessionFindBar({ open, sessionId, conversationRef, focusRequest, onBeforeScroll, onClose }: {
  open: boolean;
  sessionId: string;
  conversationRef: RefObject<HTMLDivElement | null>;
  focusRequest: number;
  onBeforeScroll?: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<SessionSearchFilterValues>(DEFAULT_SESSION_SEARCH_FILTERS);
  const [total, setTotal] = useState(0);
  const [current, setCurrent] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const currentRef = useRef(0);
  const frameRef = useRef<number | undefined>(undefined);
  const scrollFrameRef = useRef<number | undefined>(undefined);
  const queryRef = useRef(query);
  const filtersRef = useRef(filters);
  queryRef.current = query;
  filtersRef.current = filters;

  const close = useCallback(() => {
    clearSessionFindHighlights();
    onClose();
  }, [onClose]);

  const revealRange = useCallback((range: Range, scroller: HTMLElement) => {
    onBeforeScroll?.();
    const opened = openClosedDetailsForRange(range, scroller);
    if (scrollFrameRef.current !== undefined) {
      window.cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = undefined;
    }
    const scroll = () => {
      scrollFrameRef.current = undefined;
      const latest = rangesRef.current[currentRef.current];
      const target = latest?.startContainer.isConnected ? latest : range;
      scrollRangeToCenter(target, scroller);
    };
    if (opened) {
      scrollFrameRef.current = window.requestAnimationFrame(() => {
        scrollFrameRef.current = window.requestAnimationFrame(scroll);
      });
    } else {
      scroll();
    }
  }, [onBeforeScroll]);

  const runSearch = useCallback((scroll: boolean, preserveCurrent: boolean) => {
    const scroller = conversationRef.current;
    const searchQuery = queryRef.current;
    if (!scroller || !searchQuery) {
      rangesRef.current = [];
      currentRef.current = 0;
      setTotal(0);
      setCurrent(0);
      clearSessionFindHighlights();
      return;
    }
    const ranges = collectSessionFindRanges(scroller, searchQuery, filtersRef.current);
    rangesRef.current = ranges;
    const nextCurrent = preserveCurrent && ranges.length > 0 ? Math.min(currentRef.current, ranges.length - 1) : Math.max(0, ranges.length - 1);
    currentRef.current = nextCurrent;
    setTotal(ranges.length);
    setCurrent(nextCurrent);
    applySessionFindHighlights(ranges, nextCurrent);
    if (scroll && ranges.length > 0) revealRange(ranges[nextCurrent], scroller);
  }, [conversationRef, revealRange]);

  const go = useCallback((delta: number) => {
    const ranges = rangesRef.current;
    if (ranges.length === 0) return;
    const next = (currentRef.current + delta + ranges.length) % ranges.length;
    currentRef.current = next;
    setCurrent(next);
    applySessionFindHighlights(ranges, next);
    const scroller = conversationRef.current;
    if (scroller) revealRange(ranges[next], scroller);
  }, [conversationRef, revealRange]);

  useEffect(() => {
    if (!open) return;
    runSearch(true, false);
  }, [open, query, filters, sessionId, runSearch]);

  useEffect(() => {
    if (open) return;
    rangesRef.current = [];
    currentRef.current = 0;
    setTotal(0);
    setCurrent(0);
    if (scrollFrameRef.current !== undefined) {
      window.cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = undefined;
    }
    clearSessionFindHighlights();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [open, focusRequest]);

  const scheduleMutationSearch = useCallback(() => {
    if (frameRef.current !== undefined) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = undefined;
      if (!queryRef.current) return;
      runSearch(false, true);
    });
  }, [runSearch]);

  useEffect(() => {
    if (!open) return;
    const scroller = conversationRef.current;
    if (!scroller) return;
    const observer = new MutationObserver(() => scheduleMutationSearch());
    observer.observe(scroller, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frameRef.current !== undefined) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = undefined;
      }
    };
  }, [open, conversationRef, scheduleMutationSearch]);

  useEffect(() => {
    setQuery("");
    setFilters(DEFAULT_SESSION_SEARCH_FILTERS);
    rangesRef.current = [];
    currentRef.current = 0;
    setTotal(0);
    setCurrent(0);
    clearSessionFindHighlights();
  }, [sessionId]);

  useEffect(() => () => {
    if (frameRef.current !== undefined) window.cancelAnimationFrame(frameRef.current);
    if (scrollFrameRef.current !== undefined) window.cancelAnimationFrame(scrollFrameRef.current);
    clearSessionFindHighlights();
  }, []);

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      go(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  const handleBarKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  if (!open) return null;

  return <div className="session-find-bar" role="search" aria-label="Search in session" onKeyDown={handleBarKeyDown}>
    <Search className="session-find-icon" size={14} aria-hidden="true" />
    <input
      ref={inputRef}
      className="session-find-input"
      type="text"
      placeholder="Search in session"
      aria-label="Search in session"
      maxLength={SESSION_FIND_MAX_QUERY_LENGTH}
      autoComplete="off"
      spellCheck={false}
      value={query}
      onChange={(event) => setQuery(event.target.value)}
      onKeyDown={handleInputKeyDown}
    />
    <span className="session-find-count" aria-live="polite">{query ? total === 0 ? "No results" : `${current + 1} / ${total}` : ""}</span>
    <SessionSearchFilters filters={filters} onChange={setFilters} />
    <button type="button" className="session-find-button" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={total === 0} onClick={() => go(-1)}><ChevronUp size={15} /></button>
    <button type="button" className="session-find-button" title="Next match (Enter)" aria-label="Next match" disabled={total === 0} onClick={() => go(1)}><ChevronDown size={15} /></button>
    <button type="button" className="session-find-button" title="Close search (Escape)" aria-label="Close search" onClick={close}><X size={15} /></button>
  </div>;
}
