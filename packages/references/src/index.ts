export interface ReferencePosition {
    line: number;
    column: number;
}

export interface ReferenceRange {
    start: ReferencePosition;
    end: ReferencePosition;
}

export interface ConversationReferenceSource {
    kind: 'conversation';
    workspaceId?: string;
    sessionId: string;
    leafEntryId?: string;
    messageIds: string[];
}

export interface FileReferenceSource {
    kind: 'file';
    path: string;
    displayPath?: string;
    range: ReferenceRange;
    blockId?: string;
}

export type ReferenceSource = ConversationReferenceSource | FileReferenceSource;

export interface Reference {
    id: string;
    source: ReferenceSource;
    label: string;
    quote: string;
    truncated: boolean;
    dirty?: boolean;
    createdAt: number;
}

export interface ParsedReferenceNote {
    number: number;
    locator: string;
    quote: string;
}

export interface ParsedConversationLink {
    workspaceId?: string;
    sessionId: string;
    message?: string;
    leafEntryId?: string;
}

export type ReferenceLocator =
    | { kind: 'conversation'; link: ParsedConversationLink }
    | { kind: 'file'; path: string; range: ReferenceRange };

export const REFERENCE_QUOTE_LIMIT = 8000;
export const REFERENCE_MESSAGE_LIMIT = 20;
export const REFERENCE_CLIPBOARD_LIMIT = 128 * 1024;
export const REFERENCE_CLIP_ATTRIBUTE = 'data-arkcode-composer-clip';
export const REFERENCE_CLIP_MARKER = 'reference';
export const REFERENCES_HEADER = 'References:';

export function newReferenceId(): string {
    return `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function truncateQuote(text: string): { quote: string; truncated: boolean } {
    if (text.length <= REFERENCE_QUOTE_LIMIT) {
        return { quote: text, truncated: false };
    }
    return { quote: text.slice(0, REFERENCE_QUOTE_LIMIT), truncated: true };
}

function fileSourceLines(range: ReferenceRange): { startLine: number; endLine: number } {
    const startLine = range.start.line + 1;
    const endLine = range.end.column === 0 && range.end.line > range.start.line
        ? range.end.line
        : range.end.line + 1;
    return { startLine, endLine };
}

function baseName(value: string): string {
    const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
    return value.slice(index + 1);
}

export function referenceLabel(source: ReferenceSource, quote: string): string {
    if (source.kind === 'conversation') {
        for (const line of quote.split(/\r\n|\r|\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            return trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed;
        }
        return 'Message';
    }
    const name = baseName(source.displayPath ?? source.path);
    const { startLine, endLine } = fileSourceLines(source.range);
    return startLine === endLine ? `${name}:${startLine}` : `${name}:${startLine}-${endLine}`;
}

export function conversationLocator(source: ConversationReferenceSource): string {
    const target = source.workspaceId
        ? `agent://workspace/${encodeURIComponent(source.workspaceId)}/session/${encodeURIComponent(source.sessionId)}`
        : `agent://session/${encodeURIComponent(source.sessionId)}`;
    const query: string[] = [];
    if (source.messageIds.length > 0) {
        query.push(`message=${encodeURIComponent(source.messageIds[0])}`);
    }
    if (source.leafEntryId) {
        query.push(`leafEntryId=${encodeURIComponent(source.leafEntryId)}`);
    }
    return query.length > 0 ? `${target}?${query.join('&')}` : target;
}

function decodeLinkComponent(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function parseConversationLink(href: string): ParsedConversationLink | undefined {
    const value = href.trim();
    if (!value) return undefined;
    if (!value.includes('://')) {
        return /^[^/?#\s]+$/.test(value) ? { sessionId: decodeLinkComponent(value) } : undefined;
    }
    const [target, query = ''] = value.split('?', 2);
    const segments = target.split('://');
    if (segments.length !== 2) return undefined;
    const [scheme, path] = segments;
    if (scheme !== 'agent' && scheme !== 'arkcode' && scheme !== 'pi-ark') return undefined;
    const parts = path.split('/').filter(Boolean);
    const sessionIndex = parts.indexOf('session');
    if (sessionIndex < 0 || sessionIndex + 1 >= parts.length) return undefined;
    const sessionId = decodeLinkComponent(parts[sessionIndex + 1]);
    if (!sessionId) return undefined;
    const workspaceIndex = parts.indexOf('workspace');
    const workspaceId = workspaceIndex >= 0 && workspaceIndex + 1 < sessionIndex
        ? decodeLinkComponent(parts[workspaceIndex + 1])
        : undefined;
    const params = new Map<string, string>();
    for (const pair of query.split('&')) {
        if (!pair) continue;
        const [key, pairValue = ''] = pair.split('=', 2);
        params.set(decodeLinkComponent(key), decodeLinkComponent(pairValue));
    }
    const pathMessage = parts[sessionIndex + 2] === 'message'
        ? decodeLinkComponent(parts[sessionIndex + 3] ?? '')
        : undefined;
    const message = params.get('message') || pathMessage || undefined;
    const leafEntryId = params.get('leafEntryId') || params.get('leaf') || undefined;
    return {
        ...(workspaceId ? { workspaceId } : {}),
        sessionId,
        ...(message ? { message } : {}),
        ...(leafEntryId ? { leafEntryId } : {})
    };
}

export function formatFileLocator(source: FileReferenceSource): string {
    const { startLine, endLine } = fileSourceLines(source.range);
    return startLine === endLine
        ? `${source.path}:${startLine}`
        : `${source.path}:${startLine}-${endLine}`;
}

export function parseFileLocator(value: string): { path: string; range: ReferenceRange } | undefined {
    const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(value);
    if (!match) return undefined;
    const path = match[1];
    const first = Number(match[2]);
    const last = match[3] === undefined ? undefined : Number(match[3]);
    if (!path || !Number.isInteger(first) || first <= 0) return undefined;
    if (last !== undefined && (!Number.isInteger(last) || last <= 0 || last < first)) return undefined;
    const endLine = last === undefined || last === first ? first - 1 : last;
    return {
        path,
        range: {
            start: { line: first - 1, column: 0 },
            end: { line: endLine, column: 0 }
        }
    };
}

export function referenceLocator(reference: Reference): string {
    if (reference.source.kind === 'conversation') {
        return conversationLocator(reference.source);
    }
    return formatFileLocator(reference.source);
}

export function parseReferenceLocator(locator: string): ReferenceLocator | undefined {
    const value = locator.trim();
    if (value.includes('://')) {
        const link = parseConversationLink(value);
        return link ? { kind: 'conversation', link } : undefined;
    }
    const parsed = parseFileLocator(value);
    return parsed ? { kind: 'file', path: parsed.path, range: parsed.range } : undefined;
}

export function markerLabel(text: string): string {
    return text
        .replace(/[\r\n]+/g, ' ')
        .replace(/\[/g, '(')
        .replace(/\]/g, ')')
        .trim();
}

export function referenceMarkerText(marker: { number: number; label: string }): string {
    return `[Reference ${marker.number}: ${markerLabel(marker.label)}]`;
}

export function referenceMarkerPattern(): RegExp {
    return new RegExp('\\[Reference (\\d+): ([^\\]\\n]*)\\]', 'g');
}

export function fencedBlock(quote: string): string {
    const normalized = quote.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let longest = 0;
    for (const match of normalized.matchAll(/`+/g)) {
        if (match[0].length > longest) longest = match[0].length;
    }
    const fence = '`'.repeat(Math.max(3, longest + 1));
    const trimmed = normalized.replace(/\n+$/, '');
    return `${fence}\n${trimmed}\n${fence}`;
}

export function referenceNoteText(reference: Reference, number: number): string {
    return `[Reference ${number}] ${referenceLocator(reference)}\n${fencedBlock(reference.quote)}`;
}

export function referencesNoteText(entries: ReadonlyArray<{ number: number; reference: Reference }>): string {
    if (entries.length === 0) return '';
    let text = REFERENCES_HEADER;
    for (const entry of entries) {
        text += `\n\n${referenceNoteText(entry.reference, entry.number)}`;
    }
    return text;
}

export function stripReferencesSection(raw: string): { text: string; entries: ParsedReferenceNote[] } {
    const lines = raw.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
    let lastContent = -1;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (lines[index].trim() !== '') {
            lastContent = index;
            break;
        }
    }
    if (lastContent < 0) return { text: raw, entries: [] };
    let header = -1;
    for (let index = lastContent; index >= 0; index -= 1) {
        if (lines[index].trim() === REFERENCES_HEADER) {
            header = index;
            break;
        }
    }
    if (header < 0 || header >= lastContent) return { text: raw, entries: [] };
    const entries: ParsedReferenceNote[] = [];
    let index = header + 1;
    while (index <= lastContent) {
        if (lines[index].trim() === '') {
            index += 1;
            continue;
        }
        const headerMatch = /^\[Reference (\d+)\] (.+)$/.exec(lines[index]);
        if (!headerMatch || headerMatch[2].trim() === '') return { text: raw, entries: [] };
        const number = Number(headerMatch[1]);
        const locator = headerMatch[2];
        index += 1;
        if (index > lastContent) return { text: raw, entries: [] };
        const fenceMatch = /^(`{3,})\s*$/.exec(lines[index]);
        if (!fenceMatch) return { text: raw, entries: [] };
        const fence = fenceMatch[1];
        index += 1;
        const quoteLines: string[] = [];
        let closed = false;
        while (index <= lastContent) {
            if (lines[index].trim() === fence) {
                closed = true;
                index += 1;
                break;
            }
            quoteLines.push(lines[index]);
            index += 1;
        }
        if (!closed) return { text: raw, entries: [] };
        entries.push({ number, locator, quote: quoteLines.join('\n') });
    }
    if (entries.length === 0) return { text: raw, entries: [] };
    return { text: lines.slice(0, header).join('\n'), entries };
}

export function referenceClipboardPlainText(reference: Reference): string {
    const locator = referenceLocator(reference);
    if (reference.quote.length === 0) return locator;
    const quoted = reference.quote.split(/\r?\n/).map(line => `> ${line}`).join('\n');
    return `${quoted}\n${locator}`;
}

export function encodeReferenceClipboard(reference: Reference): string {
    const json = JSON.stringify({ v: 1, reference });
    const bytes = new TextEncoder().encode(json);
    let binary = '';
    for (let index = 0; index < bytes.length; index += 1) {
        binary += String.fromCharCode(bytes[index]);
    }
    return btoa(binary);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function parsePosition(value: unknown): ReferencePosition | undefined {
    if (!isRecord(value)) return undefined;
    const { line, column } = value;
    if (!Number.isInteger(line) || (line as number) < 0) return undefined;
    if (!Number.isInteger(column) || (column as number) < 0) return undefined;
    return { line: line as number, column: column as number };
}

function parseRange(value: unknown): ReferenceRange | undefined {
    if (!isRecord(value)) return undefined;
    const start = parsePosition(value.start);
    const end = parsePosition(value.end);
    if (!start || !end) return undefined;
    if (end.line < start.line || (end.line === start.line && end.column < start.column)) return undefined;
    return { start, end };
}

function parseReferenceSource(value: unknown): ReferenceSource | undefined {
    if (!isRecord(value)) return undefined;
    if (value.kind === 'conversation') {
        if (!isNonEmptyString(value.sessionId)) return undefined;
        if (value.workspaceId !== undefined && !isNonEmptyString(value.workspaceId)) return undefined;
        if (value.leafEntryId !== undefined && !isNonEmptyString(value.leafEntryId)) return undefined;
        if (!Array.isArray(value.messageIds) || !value.messageIds.every(isNonEmptyString)) return undefined;
        return {
            kind: 'conversation',
            ...(value.workspaceId !== undefined ? { workspaceId: value.workspaceId } : {}),
            sessionId: value.sessionId,
            ...(value.leafEntryId !== undefined ? { leafEntryId: value.leafEntryId } : {}),
            messageIds: [...value.messageIds]
        };
    }
    if (value.kind === 'file') {
        if (!isNonEmptyString(value.path)) return undefined;
        if (value.displayPath !== undefined && !isNonEmptyString(value.displayPath)) return undefined;
        if (value.blockId !== undefined && !isNonEmptyString(value.blockId)) return undefined;
        const range = parseRange(value.range);
        if (!range) return undefined;
        return {
            kind: 'file',
            path: value.path,
            ...(value.displayPath !== undefined ? { displayPath: value.displayPath } : {}),
            range,
            ...(value.blockId !== undefined ? { blockId: value.blockId } : {})
        };
    }
    return undefined;
}

function parseReference(value: unknown): Reference | undefined {
    if (!isRecord(value)) return undefined;
    if (!isNonEmptyString(value.id)) return undefined;
    const source = parseReferenceSource(value.source);
    if (!source) return undefined;
    if (typeof value.label !== 'string') return undefined;
    if (typeof value.quote !== 'string' || value.quote.length > REFERENCE_QUOTE_LIMIT) return undefined;
    if (typeof value.truncated !== 'boolean') return undefined;
    if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return undefined;
    if (value.dirty !== undefined && typeof value.dirty !== 'boolean') return undefined;
    return {
        id: value.id,
        source,
        label: value.label,
        quote: value.quote,
        truncated: value.truncated,
        ...(value.dirty !== undefined ? { dirty: value.dirty } : {}),
        createdAt: value.createdAt
    };
}

export function decodeReferenceClipboard(payload: string): Reference | undefined {
    try {
        const binary = atob(payload);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        const json = new TextDecoder().decode(bytes);
        const parsed: unknown = JSON.parse(json);
        if (!isRecord(parsed)) return undefined;
        if (parsed.v !== 1) return undefined;
        return parseReference(parsed.reference);
    } catch {
        return undefined;
    }
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function referenceClipboardHtml(reference: Reference): string {
    const payload = encodeReferenceClipboard(reference);
    const plain = escapeHtml(referenceClipboardPlainText(reference));
    return `<span ${REFERENCE_CLIP_ATTRIBUTE}="${REFERENCE_CLIP_MARKER}" data-reference="${payload}">${plain}</span>`;
}

export function referenceClipboardSize(reference: Reference): number {
    return encodeReferenceClipboard(reference).length;
}
