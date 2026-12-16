interface FenceState {
    char: string;
    length: number;
}

interface LineInfo {
    text: string;
    start: number;
    end: number;
    hasNewline: boolean;
}

function scanLines(source: string): LineInfo[] {
    const lines: LineInfo[] = [];
    let start = 0;
    while (start < source.length || lines.length === 0) {
        const newline = source.indexOf('\n', start);
        if (newline === -1) {
            lines.push({ text: source.slice(start), start, end: source.length, hasNewline: false });
            break;
        }
        lines.push({ text: source.slice(start, newline), start, end: newline, hasNewline: true });
        start = newline + 1;
    }
    return lines;
}

function openingFence(text: string): FenceState | null {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(text);
    const run = match ? match[1] : undefined;
    if (!run) return null;
    return { char: run[0], length: run.length };
}

function isClosingFence(text: string, fence: FenceState): boolean {
    let index = 0;
    while (index < 3 && text[index] === ' ') index += 1;
    let runLength = 0;
    while (text[index + runLength] === fence.char) runLength += 1;
    if (runLength < fence.length) return false;
    return text.slice(index + runLength).trim() === '';
}

function advanceFence(fence: FenceState | null, text: string): FenceState | null {
    if (fence) return isClosingFence(text, fence) ? null : fence;
    return openingFence(text);
}

function isPartialClosingFence(text: string, fence: FenceState): boolean {
    const match = /^ {0,3}(`+|~+)$/.exec(text);
    const run = match ? match[1] : undefined;
    if (!run) return false;
    return run[0] === fence.char && run.length < fence.length;
}

function isIncompleteMarkerLine(text: string): boolean {
    // A half-typed fence opener is incomplete, while three markers already open a valid fence.
    if (/^ {0,3}(`{1,2}|~{1,2})$/.test(text)) return true;
    // Marker-only lines (setext underlines, headings, quotes, list prefixes, task boxes) parse as blocks.
    if (/^ {0,3}(?:[-=*_+]{1,}|#{1,6}|>{1,}|\d{1,9}[.)]|[-*+]\s+\[[ xX]?\]?)\s*$/.test(text)) return true;
    // A table delimiter row needs at least one dash or colon before it becomes content.
    if (/^ {0,3}\|?[\s|:-]+$/.test(text) && /[-:]/.test(text)) return true;
    return false;
}

function trimIncompleteTail(source: string): string {
    // Only an unterminated final line can still be an incomplete block marker while streaming.
    if (source.endsWith('\n')) return source;
    const lines = scanLines(source);
    const last = lines[lines.length - 1];
    if (!last) return source;
    let fence: FenceState | null = null;
    for (let index = 0; index < lines.length - 1; index += 1) {
        fence = advanceFence(fence, lines[index].text);
    }
    const shouldDrop = fence
        ? isPartialClosingFence(last.text, fence)
        : isIncompleteMarkerLine(last.text);
    if (!shouldDrop) return source;
    // Drop the incomplete line together with the newline that joined it to the previous line.
    return last.start > 0 ? source.slice(0, last.start - 1) : '';
}

function scanTailStart(source: string): { fence: FenceState | null; tailStart: number } {
    let fence: FenceState | null = null;
    let tailStart = 0;
    for (const line of scanLines(source)) {
        if (fence) {
            if (isClosingFence(line.text, fence)) {
                fence = null;
                // Inline completion restarts after the closing fence line.
                tailStart = line.hasNewline ? line.end + 1 : line.end;
            }
            continue;
        }
        if (/^\s*$/.test(line.text)) {
            // A blank line starts a new block, so earlier inline text needs no completion.
            tailStart = line.hasNewline ? line.end + 1 : line.end;
            continue;
        }
        fence = openingFence(line.text);
    }
    return { fence, tailStart };
}

function unmatchedBacktickRun(tail: string): number {
    let pending = 0;
    let index = 0;
    while (index < tail.length) {
        const char = tail[index];
        if (char === '\\') {
            // A backslash escapes the next character, so escaped backticks never form a run.
            index += 2;
            continue;
        }
        if (char !== '`') {
            index += 1;
            continue;
        }
        let runLength = 0;
        while (tail[index + runLength] === '`') runLength += 1;
        if (pending === 0) {
            pending = runLength;
        } else if (runLength === pending) {
            pending = 0;
        }
        index += runLength;
    }
    return pending;
}

function maskInlineSyntax(text: string): string {
    const chars = text.split('');
    const mask = (start: number, end: number) => {
        for (let index = start; index < end; index += 1) chars[index] = '\u0000';
    };
    let index = 0;
    let pendingLength = 0;
    let spanStart = 0;
    while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
            mask(index, Math.min(index + 2, text.length));
            index += 2;
            continue;
        }
        if (char === '`') {
            let runLength = 0;
            while (text[index + runLength] === '`') runLength += 1;
            if (pendingLength === 0) {
                pendingLength = runLength;
                spanStart = index;
            } else if (runLength === pendingLength) {
                mask(spanStart, index + runLength);
                pendingLength = 0;
            }
            index += runLength;
            continue;
        }
        index += 1;
    }
    return chars.join('');
}

function lastUnmatchedDelimiter(masked: string, delimiter: string): number {
    const positions: number[] = [];
    let index = 0;
    while (index <= masked.length - delimiter.length) {
        if (masked.startsWith(delimiter, index)) {
            positions.push(index);
            index += delimiter.length;
            continue;
        }
        index += 1;
    }
    if (positions.length % 2 === 0) return -1;
    return positions[positions.length - 1] ?? -1;
}

function canCloseDelimiter(tail: string, source: string, openerIndex: number, delimiter: string): boolean {
    // The opener sits at a word boundary and must be followed by visible content.
    const previous = tail[openerIndex - 1];
    if (previous !== undefined && !/\s/.test(previous)) return false;
    const afterIndex = openerIndex + delimiter.length;
    const after = tail[afterIndex];
    if (after === undefined || /\s/.test(after)) return false;
    // Recursive glob prefixes such as **/*.ts must stay literal.
    if (delimiter === '**' && after === '/') return false;
    const last = source[source.length - 1];
    return last !== undefined && !/\s/.test(last);
}

export function stabilizeStreamingMarkdown(source: string): string {
    // Step 1: hold back an unterminated trailing line that only contains block markers.
    let result = trimIncompleteTail(source);

    // Step 2: code content is literal, and an open fence needs no inline completion.
    const scan = scanTailStart(result);
    if (scan.fence) return result;

    let tail = result.slice(scan.tailStart);

    // An unpaired inline code opener consumes everything after it, so close it and stop.
    const codeRunLength = unmatchedBacktickRun(tail);
    if (codeRunLength > 0) return result + '`'.repeat(codeRunLength);

    // Complete a trailing inline link destination while leaving image syntax alone.
    const linkMasked = maskInlineSyntax(tail);
    const linkMatch = /\[[^\]]*\]\([^()\s]*$/.exec(linkMasked);
    if (linkMatch) {
        const bracketIndex = linkMatch.index;
        const isImage = bracketIndex > 0 && linkMasked[bracketIndex - 1] === '!';
        if (!isImage) {
            result += ')';
            tail += ')';
        }
    }

    // Close an unmatched strong marker so partial bold text keeps rendering as bold.
    const boldOpener = lastUnmatchedDelimiter(maskInlineSyntax(tail), '**');
    if (boldOpener !== -1 && canCloseDelimiter(tail, result, boldOpener, '**')) {
        result += '**';
        tail += '**';
    }

    // Close an unmatched strike marker with the same pairing rules.
    const strikeOpener = lastUnmatchedDelimiter(maskInlineSyntax(tail), '~~');
    if (strikeOpener !== -1 && canCloseDelimiter(tail, result, strikeOpener, '~~')) {
        result += '~~';
    }

    return result;
}
