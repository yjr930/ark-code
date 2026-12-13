/**
 * Reference segments of one composer draft.
 *
 * A draft is a list of text runs, `@`-referenced files and attached files. The composer keeps the
 * same list in React state, in the editable DOM and in storage, so every rule that maps between
 * them lives here: the plain prompt text, the attachment numbering, the caret offsets and the
 * stored envelope. The module reads no DOM and no browser API, so Node checks can exercise it.
 */

export type ComposerSegment =
    | { kind: 'text'; text: string }
    | { kind: 'file'; path: string }
    | { kind: 'attachment'; id: string };

/** Storage format of a segmented draft; the former textarea stored the plain text alone. */
export const DRAFT_FORMAT_VERSION = 2;

/** Stored form of one draft. */
export interface ComposerDraftEnvelope {
    version: typeof DRAFT_FORMAT_VERSION;
    segments: ComposerSegment[];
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

/** Which side of a zero-length attachment a plain-text offset belongs to. */
export type SegmentBias = 'before' | 'after';

/** One attachment marker of the prompt text: the number and the name that the note line uses. */
export interface AttachmentMarker {
    /** Position of the attachment in the payload, counted from one. */
    number: number;
    /** Name of the saved file, kept on one line by the caller. */
    name: string;
}

/** The `@` reference that a file segment contributes to the prompt text. */
export function fileReference(path: string): string {
    return `@${path}`;
}

/** Characters one segment adds to the prompt text; an attachment adds nothing. */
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
 * contributes nothing, because the attachment travels beside the text.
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
 * an attachment segment becomes its marker. The caret never reads this form, so a marker may carry
 * any length. An attachment without a marker contributes nothing, because the payload does not hold
 * it either.
 *
 * @param markers Number and name of each attachment, keyed by attachment id.
 */
export function promptText(segments: readonly ComposerSegment[], markers: ReadonlyMap<string, AttachmentMarker>): string {
    let text = '';
    for (const segment of segments) {
        if (segment.kind === 'text') text += segment.text;
        else if (segment.kind === 'file') text += fileReference(segment.path);
        else {
            const marker = markers.get(segment.id);
            if (marker) text += attachmentMarkerText(marker);
        }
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
        merged.push(segment.kind === 'file' ? { kind: 'file', path: segment.path } : { kind: 'attachment', id: segment.id });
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
            continue;
        }
        if (segment.kind === 'text') {
            const cut = offset - consumed;
            head.push({ kind: 'text', text: segment.text.slice(0, cut) });
            tail.push({ kind: 'text', text: segment.text.slice(cut) });
            continue;
        }
        // A file reference is one object, so a cut inside it keeps the whole reference before the cut.
        head.push(segment);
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
            // The attachment sits inside the removed range, so it leaves the draft with the text.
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
 * Attachment segments hold no character, so an offset alone cannot tell which side of them it
 * belongs to; `bias` resolves that and defaults to `'after'`, which keeps a new chip behind the
 * attachments that already sit at the offset.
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

/** Stored form of a draft; an empty draft stores the empty string, which parses back to no segment. */
export function serializeDraft(segments: readonly ComposerSegment[]): string {
    const cleaned = mergeTextSegments(segments);
    if (cleaned.length === 0) return '';
    const envelope: ComposerDraftEnvelope = { version: DRAFT_FORMAT_VERSION, segments: cleaned };
    return JSON.stringify(envelope);
}

function readSegment(value: unknown): ComposerSegment | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as Record<string, unknown>;
    if (record.kind === 'text' && typeof record.text === 'string') return { kind: 'text', text: record.text };
    if (record.kind === 'file' && typeof record.path === 'string' && record.path) return { kind: 'file', path: record.path };
    if (record.kind === 'attachment' && typeof record.id === 'string' && record.id) return { kind: 'attachment', id: record.id };
    return undefined;
}

/**
 * Reads a stored draft. The envelope of the segmented format becomes its segments; every other
 * value is the plain text of the former textarea and becomes one text segment.
 */
export function parseDraft(raw: string | null | undefined): ComposerSegment[] {
    if (!raw) return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && (parsed as { version?: unknown }).version === DRAFT_FORMAT_VERSION) {
            const stored = (parsed as { segments?: unknown }).segments;
            if (Array.isArray(stored)) {
                const segments = stored.map(readSegment);
                if (segments.every((segment): segment is ComposerSegment => segment !== undefined)) {
                    return mergeTextSegments(segments);
                }
            }
        }
    } catch {
        // Plain text is not JSON, so it takes the legacy path below.
    }
    return [{ kind: 'text', text: raw }];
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
    }
    return true;
}
