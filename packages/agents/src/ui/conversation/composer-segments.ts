import { REFERENCE_QUOTE_LIMIT, referenceMarkerText, referencesNoteText } from '@arkcode/references';
import type { Reference, ReferencePosition, ReferenceRange, ReferenceSource } from '@arkcode/references';

/**
 * Reference segments of one composer draft.
 *
 * A draft is a list of text runs, `@`-referenced files, attached files and reference chips. The
 * composer keeps the same list in React state, in the editable DOM and in storage, so every rule
 * that maps between them lives here: the plain prompt text, the attachment numbering, the caret
 * offsets and the stored envelope. The module reads no DOM and no browser API, so Node checks can
 * exercise it.
 */

export type ComposerSegment =
    | { kind: 'text'; text: string }
    | { kind: 'file'; path: string }
    | { kind: 'attachment'; id: string }
    | { kind: 'reference'; id: string };

/** Storage format of a segmented draft; the former textarea stored the plain text alone. */
export const DRAFT_FORMAT_VERSION = 3;

/** Stored form of one draft. */
export interface ComposerDraftEnvelope {
    version: typeof DRAFT_FORMAT_VERSION;
    segments: ComposerSegment[];
    references?: Reference[];
}

/** Position of a segment in the prompt text. */
export interface SegmentPosition {
    /** Index of the segment that holds the offset. */
    index: number;
    /** Character offset inside that segment. */
    offset: number;
    /** Plain-text offset of the segment start. */
    start: number;
}

/** Which side of a zero-length attachment or reference a plain-text offset belongs to. */
export type SegmentBias = 'before' | 'after';

/** One attachment marker of the prompt text: the number and the name that the note line uses. */
export interface AttachmentMarker {
    /** Position of the attachment in the payload, counted from one. */
    number: number;
    /** Name of the saved file, kept on one line by the caller. */
    name: string;
}

/** One reference marker of the prompt text: the number and the label. */
export interface ReferenceMarker {
    number: number;
    label: string;
}

/** The `@` reference that a file segment contributes to the prompt text. */
export function fileReference(path: string): string {
    return `@${path}`;
}

/** Characters one segment adds to the prompt text; an attachment or reference adds nothing. */
export function segmentTextLength(segment: ComposerSegment): number {
    if (segment.kind === 'text') return segment.text.length;
    if (segment.kind === 'file') return fileReference(segment.path).length;
    return 0;
}

/** Total prompt-text length of a draft. */
export function totalTextLength(segments: readonly ComposerSegment[]): number {
    let total = 0;
    for (const segment of segments) total += segmentTextLength(segment);
    return total;
}

/**
 * Prompt text of a draft: text passes through, a file segment becomes `@<path>` and an attachment
 * or reference contributes nothing, because it travels beside the text.
 */
export function segmentsText(segments: readonly ComposerSegment[]): string {
    let text = '';
    for (const segment of segments) {
        if (segment.kind === 'text') text += segment.text;
        else if (segment.kind === 'file') text += fileReference(segment.path);
    }
    return text;
}

/** Marker that stands at the position of one attachment chip in the prompt text. */
export function attachmentMarkerText(marker: AttachmentMarker): string {
    return `[Attachment ${marker.number}: ${marker.name}]`;
}

/**
 * Prompt text of a draft for the service: text passes through, a file segment becomes `@<path>` and
 * an attachment segment becomes its marker. A reference segment becomes its inline marker, and the
 * draft appends the References section when at least one reference was emitted. The caret never
 * reads this form, so a marker may carry any length. An attachment or reference without stored data
 * contributes nothing.
 *
 * @param markers Number and name of each attachment, keyed by attachment id.
 * @param references Reference objects, keyed by reference id.
 */
export function promptText(
    segments: readonly ComposerSegment[],
    markers: ReadonlyMap<string, AttachmentMarker>,
    references?: ReadonlyMap<string, Reference>
): string {
    const order = referenceOrder(segments);
    let text = '';
    let emittedReference = false;
    for (const segment of segments) {
        if (segment.kind === 'text') text += segment.text;
        else if (segment.kind === 'file') text += fileReference(segment.path);
        else if (segment.kind === 'attachment') {
            const marker = markers.get(segment.id);
            if (marker) text += attachmentMarkerText(marker);
        } else {
            const reference = references?.get(segment.id);
            if (!reference) continue;
            const number = order.indexOf(segment.id) + 1;
            const marker: ReferenceMarker = { number, label: reference.label };
            text += referenceMarkerText(marker);
            emittedReference = true;
        }
    }
    if (emittedReference && references) {
        const entries: Array<{ number: number; reference: Reference }> = [];
        order.forEach((id, index) => {
            const reference = references.get(id);
            if (reference) entries.push({ number: index + 1, reference });
        });
        if (entries.length > 0) text += `\n\n${referencesNoteText(entries)}`;
    }
    return text;
}

/**
 * Drops empty text runs and joins adjacent text runs. Every producer of segments calls this before
 * it hands a draft back, so a text run always stands alone between two references.
 */
export function mergeTextSegments(segments: readonly ComposerSegment[]): ComposerSegment[] {
    const merged: ComposerSegment[] = [];
    for (const segment of segments) {
        if (segment.kind === 'text') {
            if (!segment.text) continue;
            const last = merged[merged.length - 1];
            if (last && last.kind === 'text') {
                merged[merged.length - 1] = { kind: 'text', text: last.text + segment.text };
            } else {
                merged.push({ kind: 'text', text: segment.text });
            }
            continue;
        }
        if (segment.kind === 'file') merged.push({ kind: 'file', path: segment.path });
        else if (segment.kind === 'attachment') merged.push({ kind: 'attachment', id: segment.id });
        else merged.push({ kind: 'reference', id: segment.id });
    }
    return merged;
}

/** Prompt-text offset of a segment start. */
export function segmentStartOffset(segments: readonly ComposerSegment[], index: number): number {
    let start = 0;
    for (let position = 0; position < index && position < segments.length; position += 1) {
        start += segmentTextLength(segments[position]);
    }
    return start;
}

/**
 * The text segment that holds a prompt-text offset. A caret at the end of a text run belongs to
 * that run, so `@` detection right before a reference keeps working.
 */
export function textSegmentPosition(segments: readonly ComposerSegment[], offset: number): SegmentPosition | undefined {
    let start = 0;
    let found: SegmentPosition | undefined;
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        const length = segmentTextLength(segment);
        if (segment.kind === 'text' && length > 0 && offset >= start && offset <= start + length) {
            found = { index, offset: offset - start, start };
        }
        start += length;
    }
    return found;
}

/** Splits a draft at a prompt-text offset into the part before and the part after it. */
export function splitSegmentsAt(segments: readonly ComposerSegment[], offset: number, bias: SegmentBias = 'after'): {
    head: ComposerSegment[];
    tail: ComposerSegment[];
} {
    const head: ComposerSegment[] = [];
    const tail: ComposerSegment[] = [];
    let consumed = 0;
    for (const segment of segments) {
        const length = segmentTextLength(segment);
        if (length === 0) {
            if (offset > consumed || (offset === consumed && bias === 'after')) head.push(segment);
            else tail.push(segment);
            continue;
        }
        if (offset >= consumed + length) {
            head.push(segment);
            consumed += length;
            continue;
        }
        if (offset <= consumed) {
            tail.push(segment);
            consumed += length;
            continue;
        }
        if (segment.kind === 'text') {
            const cut = offset - consumed;
            head.push({ kind: 'text', text: segment.text.slice(0, cut) });
            tail.push({ kind: 'text', text: segment.text.slice(cut) });
            consumed += length;
            continue;
        }
        // A file reference is one object, so a cut inside it keeps the whole reference before the cut.
        head.push(segment);
        consumed += length;
    }
    return { head, tail };
}

/** Drops the first `length` prompt-text characters of a draft. */
function cutTextPrefix(segments: readonly ComposerSegment[], length: number): ComposerSegment[] {
    let remaining = length;
    let index = 0;
    while (index < segments.length && remaining > 0) {
        const segment = segments[index];
        const segmentLength = segmentTextLength(segment);
        if (segmentLength === 0) {
            // The attachment or reference sits inside the removed range, so it leaves the draft with the text.
            index += 1;
            continue;
        }
        if (segmentLength <= remaining) {
            remaining -= segmentLength;
            index += 1;
            continue;
        }
        if (segment.kind === 'text') {
            return [{ kind: 'text', text: segment.text.slice(remaining) }, ...segments.slice(index + 1)];
        }
        // A cut inside a file reference drops the whole reference.
        index += 1;
        remaining = 0;
    }
    return segments.slice(index);
}

/** Removes the prompt-text range `[start, end)` and keeps the segments around it. */
export function removeTextRange(segments: readonly ComposerSegment[], start: number, end: number): ComposerSegment[] {
    if (end <= start) return mergeTextSegments(segments);
    const { head, tail } = splitSegmentsAt(segments, start, 'after');
    return mergeTextSegments([...head, ...cutTextPrefix(tail, end - start)]);
}

/**
 * Inserts segments at a prompt-text offset.
 *
 * Attachment and reference segments hold no character, so an offset alone cannot tell which side
 * of them it belongs to; `bias` resolves that and defaults to `'after'`, which keeps a new chip
 * behind the attachments and references that already sit at the offset.
 */
export function insertSegmentsAt(
    segments: readonly ComposerSegment[],
    offset: number,
    inserted: readonly ComposerSegment[],
    bias: SegmentBias = 'after'
): ComposerSegment[] {
    if (inserted.length === 0) return mergeTextSegments(segments);
    const { head, tail } = splitSegmentsAt(segments, offset, bias);
    return mergeTextSegments([...head, ...inserted, ...tail]);
}

/** Inserts text at a prompt-text offset. */
export function insertTextAt(segments: readonly ComposerSegment[], offset: number, text: string): ComposerSegment[] {
    return insertSegmentsAt(segments, offset, [{ kind: 'text', text }]);
}

/** Inserts a file reference at a prompt-text offset. */
export function insertFileAt(segments: readonly ComposerSegment[], offset: number, path: string): ComposerSegment[] {
    return insertSegmentsAt(segments, offset, [{ kind: 'file', path }]);
}

/** Replaces the prompt-text range `[start, end)` with plain text. */
export function replaceTextRange(segments: readonly ComposerSegment[], start: number, end: number, text: string): ComposerSegment[] {
    return insertTextAt(removeTextRange(segments, start, end), start, text);
}

/** Drops one segment by index; the attachments after it keep their order. */
export function removeSegmentAt(segments: readonly ComposerSegment[], index: number): ComposerSegment[] {
    if (index < 0 || index >= segments.length) return mergeTextSegments(segments);
    return mergeTextSegments([...segments.slice(0, index), ...segments.slice(index + 1)]);
}

/** Attachment ids in draft order; the order drives the sent images and the strip numbers. */
export function attachmentOrder(segments: readonly ComposerSegment[]): string[] {
    const ids: string[] = [];
    for (const segment of segments) {
        if (segment.kind === 'attachment') ids.push(segment.id);
    }
    return ids;
}

/** Distinct reference ids in draft order; the order drives the inline marker and note numbers. */
export function referenceOrder(segments: readonly ComposerSegment[]): string[] {
    const ids: string[] = [];
    for (const segment of segments) {
        if (segment.kind === 'reference' && !ids.includes(segment.id)) ids.push(segment.id);
    }
    return ids;
}

/**
 * Stored form of a draft; an empty draft stores the empty string, which parses back to no segment.
 * Reference objects follow the draft order of their segments, and unreferenced objects are left out.
 */
export function serializeDraft(segments: readonly ComposerSegment[], references?: readonly Reference[]): string {
    const cleaned = mergeTextSegments(segments);
    if (cleaned.length === 0) return '';
    const stored: Reference[] = [];
    if (references) {
        const byId = new Map<string, Reference>();
        for (const reference of references) {
            if (!byId.has(reference.id)) byId.set(reference.id, reference);
        }
        for (const id of referenceOrder(cleaned)) {
            const reference = byId.get(id);
            if (reference) stored.push(reference);
        }
    }
    const envelope: ComposerDraftEnvelope = { version: DRAFT_FORMAT_VERSION, segments: cleaned };
    if (stored.length > 0) envelope.references = stored;
    return JSON.stringify(envelope);
}

function readSegment(value: unknown): ComposerSegment | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as Record<string, unknown>;
    if (record.kind === 'text' && typeof record.text === 'string') return { kind: 'text', text: record.text };
    if (record.kind === 'file' && typeof record.path === 'string' && record.path) return { kind: 'file', path: record.path };
    if (record.kind === 'attachment' && typeof record.id === 'string' && record.id) return { kind: 'attachment', id: record.id };
    if (record.kind === 'reference' && typeof record.id === 'string' && record.id) return { kind: 'reference', id: record.id };
    return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function readPosition(value: unknown): ReferencePosition | undefined {
    if (!isRecord(value)) return undefined;
    const { line, column } = value;
    if (!Number.isInteger(line) || (line as number) < 0) return undefined;
    if (!Number.isInteger(column) || (column as number) < 0) return undefined;
    return { line: line as number, column: column as number };
}

function readRange(value: unknown): ReferenceRange | undefined {
    if (!isRecord(value)) return undefined;
    const start = readPosition(value.start);
    const end = readPosition(value.end);
    if (!start || !end) return undefined;
    if (end.line < start.line || (end.line === start.line && end.column < start.column)) return undefined;
    return { start, end };
}

function readReferenceSource(value: unknown): ReferenceSource | undefined {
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
        const range = readRange(value.range);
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

function readReference(value: unknown): Reference | undefined {
    if (!isRecord(value)) return undefined;
    if (!isNonEmptyString(value.id)) return undefined;
    const source = readReferenceSource(value.source);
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

/**
 * Reads a stored draft envelope. Version 3 carries reference objects, version 2 only carries
 * segments, and every other value is the plain text of the former textarea and becomes one text
 * segment. Reference segments whose reference object is missing are dropped.
 */
export function parseDraftEnvelope(raw: string | null | undefined): { segments: ComposerSegment[]; references: Reference[] } {
    if (!raw) return { segments: [], references: [] };
    try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
            const version = parsed.version;
            if (version === DRAFT_FORMAT_VERSION || version === 2) {
                const stored = parsed.segments;
                if (Array.isArray(stored)) {
                    const readSegments = stored.map(readSegment);
                    if (readSegments.every((segment): segment is ComposerSegment => segment !== undefined)) {
                        let references: Reference[] = [];
                        if (version === DRAFT_FORMAT_VERSION && parsed.references !== undefined) {
                            if (!Array.isArray(parsed.references)) {
                                return { segments: [{ kind: 'text', text: raw }], references: [] };
                            }
                            const readReferences = parsed.references.map(readReference);
                            if (!readReferences.every((reference): reference is Reference => reference !== undefined)) {
                                return { segments: [{ kind: 'text', text: raw }], references: [] };
                            }
                            references = readReferences;
                        }
                        const ids = new Set(references.map(reference => reference.id));
                        const kept = readSegments.filter(segment => segment.kind !== 'reference' || ids.has(segment.id));
                        return { segments: mergeTextSegments(kept), references };
                    }
                }
            }
        }
    } catch {
        // Plain text is not JSON, so it takes the legacy path below.
    }
    return { segments: [{ kind: 'text', text: raw }], references: [] };
}

/**
 * Reads a stored draft and returns its segments. The envelope of the segmented format becomes its
 * segments; every other value is the plain text of the former textarea and becomes one text segment.
 */
export function parseDraft(raw: string | null | undefined): ComposerSegment[] {
    return parseDraftEnvelope(raw).segments;
}

/** True when two drafts hold the same segments in the same order. */
export function segmentsEqual(left: readonly ComposerSegment[], right: readonly ComposerSegment[]): boolean {
    if (left === right) return true;
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        const first = left[index];
        const second = right[index];
        if (first.kind !== second.kind) return false;
        if (first.kind === 'text' && second.kind === 'text' && first.text !== second.text) return false;
        if (first.kind === 'file' && second.kind === 'file' && first.path !== second.path) return false;
        if (first.kind === 'attachment' && second.kind === 'attachment' && first.id !== second.id) return false;
        if (first.kind === 'reference' && second.kind === 'reference' && first.id !== second.id) return false;
    }
    return true;
}
