import * as React from '@theia/core/shared/react';
import { computeFindRanges } from './markdown-find';

export interface MarkdownFindBarProps {
    open: boolean;
    pageRef: React.RefObject<HTMLDivElement>;
    requestKey: number;
    onClose(): void;
}

const ALL_HIGHLIGHT_NAME = 'arkcode-markdown-find';
const CURRENT_HIGHLIGHT_NAME = 'arkcode-markdown-find-current';
const SCROLL_MARGIN = 48;

interface HighlightRegistryAccess {
    set(name: string, value: Highlight): void;
    delete(name: string): void;
}

function getHighlightRegistry(): HighlightRegistryAccess | undefined {
    return (globalThis.CSS as unknown as { highlights?: HighlightRegistryAccess } | undefined)?.highlights;
}

function clearHighlights(): void {
    const registry = getHighlightRegistry();
    if (!registry) {
        return;
    }
    registry.delete(ALL_HIGHLIGHT_NAME);
    registry.delete(CURRENT_HIGHLIGHT_NAME);
}

function applyHighlights(ranges: Range[], currentIndex: number): void {
    const registry = getHighlightRegistry();
    if (!registry) {
        return;
    }
    if (ranges.length === 0 || typeof Highlight === 'undefined') {
        registry.delete(ALL_HIGHLIGHT_NAME);
        registry.delete(CURRENT_HIGHLIGHT_NAME);
        return;
    }
    const currentRange = ranges[currentIndex] ?? ranges[0];
    if (!currentRange) {
        registry.delete(ALL_HIGHLIGHT_NAME);
        registry.delete(CURRENT_HIGHLIGHT_NAME);
        return;
    }
    registry.set(ALL_HIGHLIGHT_NAME, new Highlight(...ranges));
    registry.set(CURRENT_HIGHLIGHT_NAME, new Highlight(currentRange));
}

function isInsideFindBar(target: Node): boolean {
    const element = target instanceof Element ? target : target.parentElement;
    return Boolean(element?.closest('.arkcode-markdown-find'));
}

export function MarkdownFindBar(props: MarkdownFindBarProps): React.ReactElement | null {
    const { open, pageRef, requestKey, onClose } = props;
    const [query, setQuery] = React.useState('');
    const [total, setTotal] = React.useState(0);
    const [current, setCurrent] = React.useState(0);
    const inputRef = React.useRef<HTMLInputElement>(null);
    const rangesRef = React.useRef<Range[]>([]);
    const currentRef = React.useRef(0);
    const frameRef = React.useRef<number | undefined>(undefined);
    const queryRef = React.useRef('');

    const findRoot = (): HTMLElement | null => pageRef.current?.querySelector<HTMLElement>('.arkcode-markdown-content') ?? null;

    const findScroller = (root: HTMLElement | null): HTMLElement | null => root?.closest<HTMLElement>('.arkcode-markdown-document') ?? null;

    const scrollToRange = (range: Range, scroller: HTMLElement | null): void => {
        if (!scroller) {
            return;
        }
        const rect = range.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        const insideVertically = rect.top >= scrollerRect.top + SCROLL_MARGIN && rect.bottom <= scrollerRect.bottom - SCROLL_MARGIN;
        if (insideVertically) {
            return;
        }
        scroller.scrollTop += rect.top - scrollerRect.top - (scrollerRect.height - rect.height) / 2;
    };

    const runSearch = (scroll: boolean, preserveCurrent: boolean): void => {
        const root = findRoot();
        const ranges = root ? computeFindRanges(root, queryRef.current) : [];
        rangesRef.current = ranges;
        let nextCurrent = 0;
        if (ranges.length > 0) {
            nextCurrent = preserveCurrent ? Math.min(currentRef.current, ranges.length - 1) : 0;
        }
        currentRef.current = nextCurrent;
        setTotal(ranges.length);
        setCurrent(nextCurrent);
        applyHighlights(ranges, nextCurrent);
        if (scroll && ranges.length > 0) {
            scrollToRange(ranges[nextCurrent], findScroller(root));
        }
    };

    const scheduleRenderedSearch = (): void => {
        if (frameRef.current !== undefined) {
            cancelAnimationFrame(frameRef.current);
        }
        frameRef.current = requestAnimationFrame(() => {
            frameRef.current = undefined;
            runSearch(false, true);
        });
    };

    const go = (delta: number): void => {
        const ranges = rangesRef.current;
        if (ranges.length === 0) {
            return;
        }
        const next = (currentRef.current + delta + ranges.length) % ranges.length;
        currentRef.current = next;
        setCurrent(next);
        applyHighlights(ranges, next);
        scrollToRange(ranges[next], findScroller(findRoot()));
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

    React.useEffect(() => {
        queryRef.current = query;
        if (!open) {
            return;
        }
        runSearch(true, false);
    }, [query, open, pageRef]);

    React.useEffect(() => {
        if (open) {
            return;
        }
        clearHighlights();
    }, [open]);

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
            return;
        }
        const documentRoot = pageRef.current?.querySelector<HTMLElement>('.arkcode-markdown-document');
        if (!documentRoot) {
            return;
        }
        const observer = new MutationObserver(records => {
            const hasExternalMutation = records.some(record => !isInsideFindBar(record.target));
            if (hasExternalMutation) {
                scheduleRenderedSearch();
            }
        });
        observer.observe(documentRoot, { subtree: true, childList: true, characterData: true });
        return () => observer.disconnect();
    }, [open, pageRef]);

    React.useEffect(() => () => {
        if (frameRef.current !== undefined) {
            cancelAnimationFrame(frameRef.current);
            frameRef.current = undefined;
        }
        clearHighlights();
    }, []);

    if (!open) {
        return null;
    }

    return (
        <div className='arkcode-markdown-find' role='search' aria-label='Find in rendered Markdown'>
            <span className='codicon codicon-search arkcode-markdown-find-icon' aria-hidden='true' />
            <input
                ref={inputRef}
                className='arkcode-markdown-find-input'
                type='text'
                placeholder='Find'
                aria-label='Find in document'
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={handleInputKeyDown}
            />
            <span className='arkcode-markdown-find-count' aria-live='polite'>
                {query ? (total === 0 ? 'No results' : `${current + 1} / ${total}`) : ''}
            </span>
            <button
                type='button'
                className='arkcode-markdown-find-button'
                title='Previous match (Shift+Enter)'
                aria-label='Previous match'
                disabled={total === 0}
                onClick={() => go(-1)}
            >
                <span className='codicon codicon-chevron-up' />
            </button>
            <button
                type='button'
                className='arkcode-markdown-find-button'
                title='Next match (Enter)'
                aria-label='Next match'
                disabled={total === 0}
                onClick={() => go(1)}
            >
                <span className='codicon codicon-chevron-down' />
            </button>
            <button
                type='button'
                className='arkcode-markdown-find-button'
                title='Close find (Escape)'
                aria-label='Close find'
                onClick={onClose}
            >
                <span className='codicon codicon-close' />
            </button>
        </div>
    );
}
