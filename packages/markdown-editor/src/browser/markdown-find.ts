export interface MarkdownRenderedTextSegment {
    node: Text;
    start: number;
    end: number;
}

export interface MarkdownRenderedText {
    text: string;
    segments: MarkdownRenderedTextSegment[];
}

const SKIPPED_ANCESTOR_SELECTOR = '.arkcode-markdown-find, .arkcode-markdown-source-editor, [aria-hidden="true"]';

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

export function collectRenderedText(root: HTMLElement): MarkdownRenderedText {
    const segments: MarkdownRenderedTextSegment[] = [];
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

function findSegmentIndex(segments: MarkdownRenderedTextSegment[], offset: number): number {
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

export function computeFindRanges(root: HTMLElement, query: string): Range[] {
    if (query.length === 0) {
        return [];
    }
    const { text, segments } = collectRenderedText(root);
    if (text.length === 0 || segments.length === 0) {
        return [];
    }
    const lowerText = text.toLowerCase();
    const lowerQuery = query.toLowerCase();
    if (lowerQuery.length === 0) {
        return [];
    }
    const ownerDocument = root.ownerDocument ?? document;
    const ranges: Range[] = [];
    let searchFrom = 0;
    while (searchFrom <= lowerText.length - lowerQuery.length) {
        const index = lowerText.indexOf(lowerQuery, searchFrom);
        if (index === -1) {
            break;
        }
        const start = index;
        const end = index + lowerQuery.length;
        searchFrom = end;
        const startSegmentIndex = findSegmentIndex(segments, start);
        const endSegmentIndex = findSegmentIndex(segments, end - 1);
        if (startSegmentIndex === -1 || endSegmentIndex === -1) {
            continue;
        }
        const startSegment = segments[startSegmentIndex];
        const endSegment = segments[endSegmentIndex];
        const range = ownerDocument.createRange();
        range.setStart(startSegment.node, start - startSegment.start);
        range.setEnd(endSegment.node, end - endSegment.start);
        ranges.push(range);
    }
    return ranges;
}
