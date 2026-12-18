import type { SessionSearchFilters } from '../../common/agents-types';

/** CSS Custom Highlight names of the in-session find bar. */
export const CONVERSATION_FIND_HIGHLIGHT = 'arkcode-agents-find';
export const CONVERSATION_FIND_CURRENT_HIGHLIGHT = 'arkcode-agents-find-current';

/** A long transcript can hold many matches; the first fixed number is highlighted and navigated. */
export const MAX_CONVERSATION_FIND_RANGES = 1000;

/** Upper bound of the find query, shared with the service search limit. */
export const MAX_CONVERSATION_FIND_QUERY_LENGTH = 200;

export interface ConversationFindTarget {
    /** Opens the find bar, or focuses and selects its input when it is already open. */
    revealFind(): void;
}

export interface ConversationFindResult {
    ranges: Range[];
    total: number;
    truncated: boolean;
}

const targets: ConversationFindTarget[] = [];

/** Registers the controller of the mounted conversation view; the latest mounted view wins. */
export function registerConversationFindTarget(target: ConversationFindTarget): () => void {
    targets.push(target);
    let disposed = false;
    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        const index = targets.lastIndexOf(target);
        if (index >= 0) {
            targets.splice(index, 1);
        }
    };
}

export function activeConversationFindTarget(): ConversationFindTarget | undefined {
    return targets[targets.length - 1];
}

interface HighlightRegistryAccess {
    set(name: string, value: Highlight): void;
    delete(name: string): void;
}

function getHighlightRegistry(): HighlightRegistryAccess | undefined {
    return (globalThis.CSS as unknown as { highlights?: HighlightRegistryAccess } | undefined)?.highlights;
}

export function clearConversationFindHighlights(): void {
    const registry = getHighlightRegistry();
    if (!registry) {
        return;
    }
    registry.delete(CONVERSATION_FIND_HIGHLIGHT);
    registry.delete(CONVERSATION_FIND_CURRENT_HIGHLIGHT);
}

export function applyConversationFindHighlights(ranges: Range[], currentIndex: number): void {
    const registry = getHighlightRegistry();
    if (!registry) {
        return;
    }
    if (ranges.length === 0 || typeof Highlight === 'undefined') {
        clearConversationFindHighlights();
        return;
    }
    const current = ranges[currentIndex] ?? ranges[0];
    if (!current) {
        clearConversationFindHighlights();
        return;
    }
    registry.set(CONVERSATION_FIND_HIGHLIGHT, new Highlight(...ranges));
    registry.set(CONVERSATION_FIND_CURRENT_HIGHLIGHT, new Highlight(current));
}

type FindCategory = 'user' | 'assistant' | 'subagent' | 'tool';

const ROOT_SELECTOR = [
    '[data-message-role="user"] .arkcode-agents-message-markdown.arkcode-agents-text-block',
    '[data-message-role="assistant"] .arkcode-agents-message-markdown.arkcode-agents-text-block',
    '.arkcode-agents-subagent-call .arkcode-agents-subagent-task'
].join(', ');

const TOOL_ROOT_SELECTOR = '.arkcode-agents-tool-item:not(.arkcode-agents-subagent-call) .arkcode-agents-tool-details';

const COMMON_SKIP_SELECTOR = '.arkcode-agents-find-bar, [aria-hidden="true"], [hidden]';

/** Tool details stay searchable inside collapsed tool sequences whose slots use the hidden attribute. */
const TOOL_SKIP_SELECTOR = '.arkcode-agents-find-bar, [aria-hidden="true"], script, style';

const CATEGORY_SKIP_SELECTOR: Record<FindCategory, string> = {
    user: `${COMMON_SKIP_SELECTOR}, .arkcode-agents-thinking, details.thinking, .arkcode-agents-tool-item, .arkcode-agents-subagent-call`,
    assistant: `${COMMON_SKIP_SELECTOR}, .arkcode-agents-thinking, details.thinking, .arkcode-agents-tool-item, .arkcode-agents-subagent-call`,
    subagent: `${COMMON_SKIP_SELECTOR}, script, style`,
    tool: TOOL_SKIP_SELECTOR
};

const SKIPPED_PARENT_TAGS = new Set(['SCRIPT', 'STYLE']);

const BLOCK_TAGS = new Set([
    'P',
    'LI',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'PRE',
    'TD',
    'TH',
    'BLOCKQUOTE',
    'TR',
    'TABLE',
    'UL',
    'OL',
    'HR',
    'SECTION',
    'DIV',
    'ARTICLE'
]);

/** Separates the text of two roots so no match spans two messages or two subagent tasks. */
const ROOT_SENTINEL = '\u0000';

interface FindRoot {
    element: HTMLElement;
    category: FindCategory;
    skipSelector: string;
}

interface FindTextSegment {
    node: Text;
    start: number;
    end: number;
    rootIndex: number;
}

function categoryEnabled(category: FindCategory, filters: SessionSearchFilters): boolean {
    if (category === 'user') return filters.includeUser;
    if (category === 'assistant') return filters.includeAssistant;
    if (category === 'tool') return filters.includeToolCalls;
    return filters.includeSubagent;
}

function categoryOf(element: HTMLElement): FindCategory | undefined {
    if (element.classList.contains('arkcode-agents-tool-details')) {
        return element.closest('.arkcode-agents-subagent-call') ? undefined : 'tool';
    }
    if (element.classList.contains('arkcode-agents-subagent-task')) {
        return 'subagent';
    }
    if (element.closest('[data-message-role="user"]')) {
        return 'user';
    }
    if (element.closest('[data-message-role="assistant"]')) {
        return 'assistant';
    }
    return undefined;
}

function collectFindRoots(transcript: HTMLElement, filters: SessionSearchFilters): FindRoot[] {
    const roots: FindRoot[] = [];
    const rootSelector = filters.includeToolCalls ? `${ROOT_SELECTOR}, ${TOOL_ROOT_SELECTOR}` : ROOT_SELECTOR;
    for (const element of Array.from(transcript.querySelectorAll<HTMLElement>(rootSelector))) {
        const category = categoryOf(element);
        if (!category || !categoryEnabled(category, filters)) {
            continue;
        }
        const skipSelector = CATEGORY_SKIP_SELECTOR[category];
        if (element.closest(skipSelector)) {
            continue;
        }
        roots.push({ element, category, skipSelector });
    }
    return roots;
}

function findNearestBlockAncestor(node: Text, root: HTMLElement): HTMLElement {
    let element = node.parentElement;
    while (element && element !== root) {
        if (BLOCK_TAGS.has(element.tagName)) {
            return element;
        }
        element = element.parentElement;
    }
    return root;
}

function collectFindText(roots: readonly FindRoot[], ownerDocument: Document): { text: string; segments: FindTextSegment[] } {
    const segments: FindTextSegment[] = [];
    let text = '';
    roots.forEach((root, rootIndex) => {
        if (text.length > 0) {
            text += ROOT_SENTINEL;
        }
        const walker = ownerDocument.createTreeWalker(root.element, NodeFilter.SHOW_TEXT);
        let previousBlockAncestor: HTMLElement | undefined;
        let walked = walker.nextNode();
        while (walked !== null) {
            const textNode = walked as Text;
            walked = walker.nextNode();
            const value = textNode.nodeValue;
            if (value === null || value.length === 0) {
                continue;
            }
            const parent = textNode.parentElement;
            if (!parent) {
                continue;
            }
            if (SKIPPED_PARENT_TAGS.has(parent.tagName)) {
                continue;
            }
            if (parent.closest(root.skipSelector)) {
                continue;
            }
            const blockAncestor = findNearestBlockAncestor(textNode, root.element);
            if (previousBlockAncestor !== undefined && previousBlockAncestor !== blockAncestor) {
                text += '\n';
            }
            previousBlockAncestor = blockAncestor;
            const start = text.length;
            text += value;
            segments.push({ node: textNode, start, end: text.length, rootIndex });
        }
    });
    return { text, segments };
}

function findSegmentIndex(segments: readonly FindTextSegment[], offset: number): number {
    let low = 0;
    let high = segments.length - 1;
    while (low <= high) {
        const middle = (low + high) >> 1;
        const segment = segments[middle];
        if (offset < segment.start) {
            high = middle - 1;
        } else if (offset >= segment.end) {
            low = middle + 1;
        } else {
            return middle;
        }
    }
    return -1;
}

/**
 * Collects the text of the visible user messages, AI messages, subagent task rows and, while its
 * filter is active, non-subagent tool detail rows of the transcript and builds one Range per
 * case-insensitive match of the trimmed query. Matching never crosses the boundary of one root,
 * and the highlighted ranges are capped at `MAX_CONVERSATION_FIND_RANGES` while `total` still
 * counts the matches beyond the cap.
 */
export function computeConversationFindRanges(
    transcript: HTMLElement,
    query: string,
    filters: SessionSearchFilters
): ConversationFindResult {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) {
        return { ranges: [], total: 0, truncated: false };
    }
    const roots = collectFindRoots(transcript, filters);
    if (roots.length === 0) {
        return { ranges: [], total: 0, truncated: false };
    }
    const ownerDocument = transcript.ownerDocument ?? document;
    const { text, segments } = collectFindText(roots, ownerDocument);
    if (text.length === 0 || segments.length === 0) {
        return { ranges: [], total: 0, truncated: false };
    }
    const lowerText = text.toLowerCase();
    const ranges: Range[] = [];
    let total = 0;
    let searchFrom = 0;
    while (searchFrom <= lowerText.length - needle.length) {
        const index = lowerText.indexOf(needle, searchFrom);
        if (index === -1) {
            break;
        }
        const end = index + needle.length;
        searchFrom = end;
        if (text.slice(index, end).includes(ROOT_SENTINEL)) {
            continue;
        }
        const startSegmentIndex = findSegmentIndex(segments, index);
        const endSegmentIndex = findSegmentIndex(segments, end - 1);
        if (startSegmentIndex === -1 || endSegmentIndex === -1) {
            continue;
        }
        const startSegment = segments[startSegmentIndex];
        const endSegment = segments[endSegmentIndex];
        if (startSegment.rootIndex !== endSegment.rootIndex) {
            continue;
        }
        total += 1;
        if (ranges.length >= MAX_CONVERSATION_FIND_RANGES) {
            continue;
        }
        const range = ownerDocument.createRange();
        range.setStart(startSegment.node, index - startSegment.start);
        range.setEnd(endSegment.node, end - endSegment.start);
        ranges.push(range);
    }
    return { ranges, total, truncated: total > ranges.length };
}

/**
 * Expands the collapsed tool sequence and opens every closed `<details>` ancestor of the range
 * start; returns whether a sequence expanded or a details opened.
 */
export function openClosedDetailsForRange(range: Range): boolean {
    const container = range.startContainer;
    let element = container instanceof Element ? container : container.parentElement;
    let opened = false;
    const hiddenAncestor = element?.closest<HTMLElement>('[hidden]');
    const sequence = element?.closest<HTMLElement>('.arkcode-agents-tool-sequence');
    if (sequence && hiddenAncestor && sequence.contains(hiddenAncestor)) {
        const toggle = sequence.querySelector<HTMLElement>(':scope > .arkcode-agents-tool-sequence-toggle')
            ?? sequence.querySelector<HTMLElement>('.arkcode-agents-tool-sequence-toggle');
        if (toggle && toggle.getAttribute('aria-expanded') === 'false') {
            toggle.click();
            opened = true;
        }
    }
    while (element) {
        const details = element.closest('details');
        if (!details) {
            break;
        }
        if (!details.open) {
            details.open = true;
            opened = true;
        }
        element = details.parentElement;
    }
    return opened;
}

const MAX_FIND_SCROLL_REFINE_FRAMES = 4;

const pendingFindScrollFrames = new WeakMap<HTMLElement, number>();

function cancelPendingFindScroll(transcript: HTMLElement): void {
    const frame = pendingFindScrollFrames.get(transcript);
    if (frame !== undefined) {
        cancelAnimationFrame(frame);
        pendingFindScrollFrames.delete(transcript);
    }
}

function rangeIsConnected(transcript: HTMLElement, range: Range): boolean {
    const container = range.startContainer;
    return container.isConnected && transcript.contains(container);
}

function rangeScrollAnchor(range: Range): HTMLElement | null {
    const container = range.startContainer;
    const element = container instanceof Element ? container : container.parentElement;
    if (!element) return null;
    return element.closest<HTMLElement>('.arkcode-agents-source-message')
        ?? element.closest<HTMLElement>('.arkcode-agents-subagent-call')
        ?? (element instanceof HTMLElement ? element : null);
}

function isMeasurableRect(rect: DOMRect): boolean {
    return rect.width > 0 || rect.height > 0;
}

/** Vertically centres a range inside the transcript scroller when it sits outside the view margin. */
export function scrollConversationRangeIntoView(transcript: HTMLElement, range: Range, margin = 56): void {
    cancelPendingFindScroll(transcript);
    if (!rangeIsConnected(transcript, range)) {
        return;
    }
    const insideMargin = (rect: DOMRect): boolean => {
        const bounds = transcript.getBoundingClientRect();
        return rect.top >= bounds.top + margin && rect.bottom <= bounds.bottom - margin;
    };
    const centerRect = (rect: DOMRect): void => {
        const bounds = transcript.getBoundingClientRect();
        const delta = rect.top - bounds.top - (bounds.height - rect.height) / 2;
        const maxTop = Math.max(0, transcript.scrollHeight - transcript.clientHeight);
        const nextTop = Math.min(maxTop, Math.max(0, transcript.scrollTop + delta));
        if (Math.abs(nextTop - transcript.scrollTop) > 0.5) {
            transcript.scrollTop = nextTop;
        }
    };
    const reveal = (): void => {
        const rect = range.getBoundingClientRect();
        if (isMeasurableRect(rect)) {
            if (!insideMargin(rect)) {
                centerRect(rect);
            }
            return;
        }
        // A message with `content-visibility: auto` does not lay out while offscreen; scroll by its
        // placeholder block first so the range rect of the match becomes measurable.
        const anchor = rangeScrollAnchor(range);
        const anchorRect = anchor?.getBoundingClientRect();
        if (anchorRect && isMeasurableRect(anchorRect) && !insideMargin(anchorRect)) {
            centerRect(anchorRect);
        }
    };
    reveal();
    let remaining = MAX_FIND_SCROLL_REFINE_FRAMES;
    const refine = (): void => {
        pendingFindScrollFrames.delete(transcript);
        if (!rangeIsConnected(transcript, range)) {
            return;
        }
        const rect = range.getBoundingClientRect();
        if (isMeasurableRect(rect) && insideMargin(rect)) {
            return;
        }
        reveal();
        remaining -= 1;
        if (remaining <= 0) {
            return;
        }
        const frame = requestAnimationFrame(refine);
        pendingFindScrollFrames.set(transcript, frame);
    };
    const frame = requestAnimationFrame(refine);
    pendingFindScrollFrames.set(transcript, frame);
}
