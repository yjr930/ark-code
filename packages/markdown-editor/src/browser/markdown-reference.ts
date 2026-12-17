export interface MarkdownSourceRange {
    from: number;
    to: number;
}

export interface NormalizedText {
    /** Normalized text without Markdown markup or redundant whitespace. */
    text: string;
    /** map[i] is the index in the original source of text[i]. */
    map: number[];
}

const PREFIX_MATCH_LENGTH = 40;

function isWhitespace(char: string): boolean {
    return /\s/.test(char);
}

/**
 * Normalizes Markdown source into plain text and keeps a source index for every
 * emitted character.
 *
 * Rules:
 * - `*`, `_`, `` ` `` and `~` are dropped wherever they appear (inline markup).
 * - `#` and `>` are dropped when they appear at the start of a line, ignoring
 *   leading spaces and tabs on that line; they stay in the text elsewhere.
 * - A backslash escape keeps the escaped character and drops the backslash.
 * - Every run of whitespace collapses to one space. Leading and trailing
 *   whitespace is not emitted. The collapsed space maps to the first whitespace
 *   character of its run.
 */
export function normalizeMarkdownText(source: string): NormalizedText {
    const chars: string[] = [];
    const map: number[] = [];
    let lineStart = true;
    let pendingSpace = -1;
    let index = 0;

    const emit = (char: string, sourceIndex: number): void => {
        if (pendingSpace >= 0 && chars.length > 0) {
            chars.push(' ');
            map.push(pendingSpace);
        }
        pendingSpace = -1;
        chars.push(char);
        map.push(sourceIndex);
    };

    while (index < source.length) {
        const char = source[index];

        if (char === '\\' && index + 1 < source.length) {
            const escaped = source[index + 1];
            lineStart = false;
            if (isWhitespace(escaped)) {
                if (pendingSpace < 0) {
                    pendingSpace = index + 1;
                }
            } else {
                emit(escaped, index + 1);
            }
            index += 2;
            continue;
        }

        if (char === '\n') {
            if (pendingSpace < 0) {
                pendingSpace = index;
            }
            lineStart = true;
            index += 1;
            continue;
        }

        if (char === ' ' || char === '\t' || char === '\r' || isWhitespace(char)) {
            if (pendingSpace < 0) {
                pendingSpace = index;
            }
            if (char === '\r') {
                // Keep lineStart for CRLF sequences; a following newline resets it.
            }
            index += 1;
            continue;
        }

        if (char === '*' || char === '_' || char === '`' || char === '~') {
            lineStart = false;
            index += 1;
            continue;
        }

        if (lineStart && (char === '#' || char === '>')) {
            index += 1;
            continue;
        }

        lineStart = false;
        emit(char, index);
        index += 1;
    }

    return { text: chars.join(''), map };
}

export function findQuoteRange(source: string, block: MarkdownSourceRange, quote: string): MarkdownSourceRange | undefined {
    const from = Math.max(0, Math.min(block.from, source.length));
    const to = Math.max(from, Math.min(block.to, source.length));
    const normalizedBlock = normalizeMarkdownText(source.slice(from, to));
    const normalizedQuote = normalizeMarkdownText(quote);
    if (normalizedQuote.text.length === 0 || normalizedBlock.text.length === 0) {
        return undefined;
    }

    let start = normalizedBlock.text.indexOf(normalizedQuote.text);
    let length = normalizedQuote.text.length;
    if (start < 0 && normalizedQuote.text.length > PREFIX_MATCH_LENGTH) {
        const prefix = normalizedQuote.text.slice(0, PREFIX_MATCH_LENGTH);
        start = normalizedBlock.text.indexOf(prefix);
        length = prefix.length;
    }
    if (start < 0 || length <= 0) {
        return undefined;
    }
    const end = start + length;
    const startOffset = normalizedBlock.map[start];
    const endOffset = normalizedBlock.map[end - 1];
    if (startOffset === undefined || endOffset === undefined) {
        return undefined;
    }
    return { from: from + startOffset, to: from + endOffset + 1 };
}

export function positionAtOffset(source: string, offset: number): { line: number; column: number } {
    const clamped = Math.max(0, Math.min(offset, source.length));
    let line = 0;
    let column = 0;
    for (let index = 0; index < clamped; index += 1) {
        if (source[index] === '\n') {
            line += 1;
            column = 0;
        } else {
            column += 1;
        }
    }
    return { line, column };
}

export function offsetAtPosition(source: string, line: number, column: number): number {
    const targetLine = Math.max(0, Math.floor(line));
    const targetColumn = Math.max(0, Math.floor(column));
    let currentLine = 0;
    let lineStart = 0;
    for (let index = 0; index < source.length && currentLine < targetLine; index += 1) {
        if (source[index] === '\n') {
            currentLine += 1;
            lineStart = index + 1;
        }
    }
    if (currentLine < targetLine) {
        return source.length;
    }
    return Math.min(lineStart + targetColumn, source.length);
}

export function blockAtOffset(
    blocks: ReadonlyArray<{ id: string; from: number; to: number }>,
    source: string,
    offset: number
): { id: string; from: number; to: number } | undefined {
    if (blocks.length === 0) {
        return undefined;
    }
    const clamped = Math.max(0, Math.min(offset, source.length));
    for (const block of blocks) {
        if (block.from <= clamped && clamped <= block.to) {
            return block;
        }
    }
    let lastBefore: { id: string; from: number; to: number } | undefined;
    for (const block of blocks) {
        if (block.from <= clamped) {
            lastBefore = block;
        }
    }
    return lastBefore ?? blocks[0];
}
