/**
 * DOM text collection for the Agent conversation. The collector walks the rendered text nodes of a
 * transcript element and keeps a segment map from collected offsets back to the Text nodes, so a
 * rendered string can be located again as DOM ranges for highlighting and quoting.
 */

export interface RenderedTextSegment {
    node: Text;
    start: number;
    end: number;
}

export interface RenderedText {
    text: string;
    segments: RenderedTextSegment[];
}

const SKIPPED_ANCESTOR_SELECTOR = '.arkcode-agents-context-menu, [aria-hidden="true"]';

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

function isSkippedTextNode(node: Text): boolean {
    const parent = node.parentElement;
    if (!parent) {
        return true;
    }
    if (SKIPPED_PARENT_TAGS.has(parent.tagName)) {
        return true;
    }
    return parent.closest(SKIPPED_ANCESTOR_SELECTOR) !== null;
}

/**
 * Collects the visible text under root in DOM order. Different nearest block ancestors are
 * separated by a line break, so words of different paragraphs do not run together.
 */
export function collectRenderedText(root: HTMLElement): RenderedText {
    const segments: RenderedTextSegment[] = [];
    let text = '';
    let previousBlockAncestor: HTMLElement | undefined;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let walkedNode = walker.nextNode();
    while (walkedNode !== null) {
        const textNode = walkedNode as Text;
        walkedNode = walker.nextNode();
        const value = textNode.nodeValue;
        if (value === null || value.length === 0) {
            continue;
        }
        if (isSkippedTextNode(textNode)) {
            continue;
        }
        const blockAncestor = findNearestBlockAncestor(textNode, root);
        if (previousBlockAncestor !== undefined && previousBlockAncestor !== blockAncestor) {
            text += '\n';
        }
        previousBlockAncestor = blockAncestor;
        const start = text.length;
        text += value;
        segments.push({ node: textNode, start, end: start + value.length });
    }
    return { text, segments };
}

function findSegmentIndex(segments: readonly RenderedTextSegment[], offset: number): number {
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

function rangeForOffsets(
    root: HTMLElement,
    segments: readonly RenderedTextSegment[],
    start: number,
    end: number
): Range | undefined {
    if (end <= start) return undefined;
    const startSegmentIndex = findSegmentIndex(segments, start);
    const endSegmentIndex = findSegmentIndex(segments, end - 1);
    if (startSegmentIndex === -1 || endSegmentIndex === -1) return undefined;
    const startSegment = segments[startSegmentIndex];
    const endSegment = segments[endSegmentIndex];
    const ownerDocument = root.ownerDocument ?? document;
    const range = ownerDocument.createRange();
    range.setStart(startSegment.node, Math.min(Math.max(start - startSegment.start, 0), startSegment.node.length));
    range.setEnd(endSegment.node, Math.min(Math.max(end - endSegment.start, 0), endSegment.node.length));
    return range;
}

/** Maps every character of a whitespace-normalized string back to its offset in the original text. */
function normalizedWhitespace(text: string): { normalized: string; indices: number[] } {
    let normalized = '';
    const indices: number[] = [];
    let inWhitespace = false;
    for (let index = 0; index < text.length; index += 1) {
        const char = text[index];
        if (/\s/.test(char)) {
            if (!inWhitespace) {
                normalized += ' ';
                indices.push(index);
                inWhitespace = true;
            }
        } else {
            normalized += char;
            indices.push(index);
            inWhitespace = false;
        }
    }
    indices.push(text.length);
    return { normalized, indices };
}

/**
 * Finds every occurrence of the trimmed quote in the rendered text and returns one DOM Range per
 * occurrence. An exact match is tried first; when the quote came from a selection whose line breaks
 * differ from the collected block separators, whitespace-normalized matching runs as a fallback.
 */
export function rangesForQuote(root: HTMLElement, quote: string): Range[] {
    const needle = quote.replace(/\r\n?/g, '\n').trim();
    if (needle.length === 0) return [];
    const { text, segments } = collectRenderedText(root);
    if (text.length === 0 || segments.length === 0) return [];
    const ranges: Range[] = [];
    const collectExact = (source: string, target: string): Range[] => {
        const found: Range[] = [];
        let searchFrom = 0;
        while (searchFrom <= source.length - target.length) {
            const index = source.indexOf(target, searchFrom);
            if (index === -1) break;
            const range = rangeForOffsets(root, segments, index, index + target.length);
            if (range) found.push(range);
            searchFrom = index + target.length;
        }
        return found;
    };
    ranges.push(...collectExact(text, needle));
    if (ranges.length > 0) return ranges;

    const source = normalizedWhitespace(text);
    const target = normalizedWhitespace(needle);
    const trimmedTarget = target.normalized.trim();
    if (trimmedTarget.length === 0) return [];
    const targetStartInNormalized = target.normalized.indexOf(trimmedTarget);
    let searchFrom = 0;
    while (searchFrom <= source.normalized.length - trimmedTarget.length) {
        const index = source.normalized.indexOf(trimmedTarget, searchFrom);
        if (index === -1) break;
        searchFrom = index + trimmedTarget.length;
        const startMapIndex = index + targetStartInNormalized;
        const endMapIndex = startMapIndex + trimmedTarget.length;
        if (endMapIndex >= source.indices.length) continue;
        const start = source.indices[startMapIndex];
        const end = source.indices[endMapIndex];
        const range = rangeForOffsets(root, segments, start, end);
        if (range) ranges.push(range);
    }
    return ranges;
}
