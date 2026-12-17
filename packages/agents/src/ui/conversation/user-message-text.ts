/**
 * The service and the provider add internal notes to the text of a user prompt: the attachment list
 * with absolute paths, the composer attachment markers, the references section with quoted text and
 * the image resize note. The stored message keeps those notes, because the prompt needs them, and
 * the conversation shows the text without them.
 *
 * The rewrite is a pure string transform, so the stored message stays untouched and the rules can be
 * tested without a renderer. Every character that does not belong to a removed note is preserved.
 */
import { stripReferencesSection, type ParsedReferenceNote } from '@arkcode/references';

/** One file of the internal attachment list; the path is the absolute saved path. */
export interface UserMessageAttachment {
    name: string;
    path: string;
}

export interface UserMessageText {
    /** The text the user wrote, without the internal notes. */
    text: string;
    /** The attachments that the removed list named, in the order of the list. */
    attachments: UserMessageAttachment[];
}

/** File extensions that the conversation shows as an image block instead of a file reference. */
export const IMAGE_ATTACHMENT_EXTENSIONS: readonly string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'];

/** A file reference row skips images, because the image block of the message already shows them. */
export function isImageAttachmentName(name: string): boolean {
    const dot = name.lastIndexOf('.');
    if (dot < 0 || dot === name.length - 1) return false;
    return IMAGE_ATTACHMENT_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase());
}

/** Header line of the internal list that the service appends to a prompt with attachments. */
const ATTACHED_FILES_HEADER = 'Attached files:';

/**
 * One list entry: `- <name>: <path>`. The path starts with a drive letter, a slash or a dot, so a
 * user sentence that merely contains a colon stays untouched.
 */
const ATTACHMENT_ENTRY = /^-\s+(.+?):\s+((?:[A-Za-z]:[\\/]|[\\/]|\.).*)$/;

/** Whole line of the provider image note: `[Image: original WxH, displayed at ...]`. */
const IMAGE_NOTE_LINE = /^\[Image: original .*\]\s*$/;

/** Inline markers that the composer leaves at the positions of attachment and reference chips. */
const INLINE_MARKER = /\[(Attachment|Reference) (\d+): ([^\]\n]*)\]/;

/** One run of a user message in the order the user wrote it. */
export type UserMessagePart =
    | { kind: 'text'; text: string }
    | { kind: 'attachment'; number: number; name: string }
    | { kind: 'reference'; number: number; label: string; locator: string; quote: string };

export interface UserMessageParts extends UserMessageText {
    /** The text, attachment positions and reference positions in the order of the stored prompt. */
    parts: UserMessagePart[];
}

function pushTextPart(parts: UserMessagePart[], text: string): void {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.kind === 'text') last.text += text;
    else parts.push({ kind: 'text', text });
}

/**
 * Drops invisible text runs and the outer whitespace of the message, so a rendered part starts and
 * ends on the characters the user wrote. Whitespace inside the message stays with its text run.
 */
function trimParts(parts: UserMessagePart[]): UserMessagePart[] {
    const kept = parts.filter(part => part.kind !== 'text' || part.text.trim() !== '');
    const first = kept.find(part => part.kind === 'text');
    if (first && first.kind === 'text') first.text = first.text.trimStart();
    const last = [...kept].reverse().find(part => part.kind === 'text');
    if (last && last.kind === 'text') last.text = last.text.trimEnd();
    return kept.filter(part => part.kind !== 'text' || part.text !== '');
}

/**
 * Splits the text at the attachment and reference markers in one left-to-right pass and removes the
 * single space that separated each marker from the words around it: a marker that touches both sides
 * leaves nothing, and a marker with a space on either side leaves one space for the plain text.
 * Spacing farther from a marker, line breaks and trailing spaces of markdown stay as they are. An
 * attachment marker without a matching attachment is removed and contributes no attachment part, as
 * before. A reference marker without a matching note entry stays in the plain text unchanged.
 */
function splitInlineMarkers(
    text: string,
    attachments: readonly UserMessageAttachment[],
    references: ReadonlyMap<number, ParsedReferenceNote>
): { text: string; parts: UserMessagePart[] } {
    const pattern = new RegExp(INLINE_MARKER.source, 'g');
    const parts: UserMessagePart[] = [];
    let result = '';
    let cursor = 0;
    let match = pattern.exec(text);
    while (match) {
        const start = match.index;
        const end = start + match[0].length;
        const isAttachment = match[1] === 'Attachment';
        const number = Number(match[2]);
        const note = !isAttachment && Number.isInteger(number) ? references.get(number) : undefined;
        if (!isAttachment && !note) {
            const unchanged = text.slice(cursor, end);
            result += unchanged;
            pushTextPart(parts, unchanged);
            cursor = end;
            match = pattern.exec(text);
            continue;
        }
        // A space already taken by the marker before this one never counts twice.
        const spaceBefore = start > cursor && text[start - 1] === ' ';
        const spaceAfter = text[end] === ' ';
        const segment = text.slice(cursor, spaceBefore ? start - 1 : start);
        result += segment;
        pushTextPart(parts, segment);
        let markerPart: UserMessagePart | undefined;
        if (isAttachment) {
            const attachment = Number.isInteger(number) ? attachments[number - 1] : undefined;
            if (attachment) markerPart = { kind: 'attachment', number, name: attachment.name };
        } else if (note) {
            markerPart = { kind: 'reference', number, label: match[3], locator: note.locator, quote: note.quote };
        }
        if (markerPart) parts.push(markerPart);
        if ((spaceBefore || spaceAfter) && !result.endsWith(' ')) {
            result += ' ';
            /* A removed attachment marker without an attachment leaves its one space in the text, so
             * the words around it stay separated in the rendered part. */
            if (!markerPart) pushTextPart(parts, ' ');
        }
        cursor = spaceAfter ? end + 1 : end;
        match = pattern.exec(text);
    }
    const tail = text.slice(cursor);
    result += tail;
    pushTextPart(parts, tail);
    return { text: result, parts: trimParts(parts) };
}

function trimLineEnd(line: string): string {
    return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function parseAttachmentEntry(line: string): UserMessageAttachment | undefined {
    const match = ATTACHMENT_ENTRY.exec(trimLineEnd(line));
    if (!match) return undefined;
    const name = match[1].trim();
    const path = match[2].trim();
    if (!name || !path) return undefined;
    return { name, path };
}

/**
 * Splits off the trailing `Attached files:` list. The list is internal only when the header is
 * followed by entries up to the end of the text, so a user sentence that mentions the header and
 * continues afterwards stays intact.
 */
function stripAttachmentList(lines: string[]): { lines: string[]; attachments: UserMessageAttachment[] } {
    let lastContent = -1;
    for (let index = lines.length - 1; index >= 0; index--) {
        if (trimLineEnd(lines[index]).trim() !== '') {
            lastContent = index;
            break;
        }
    }
    if (lastContent < 0) return { lines, attachments: [] };
    let header = -1;
    for (let index = lastContent; index >= 0; index--) {
        if (trimLineEnd(lines[index]).trim() === ATTACHED_FILES_HEADER) {
            header = index;
            break;
        }
    }
    if (header < 0) return { lines, attachments: [] };
    const attachments: UserMessageAttachment[] = [];
    for (let index = header + 1; index <= lastContent; index++) {
        const line = trimLineEnd(lines[index]);
        if (line.trim() === '') continue;
        const attachment = parseAttachmentEntry(line);
        if (!attachment) return { lines, attachments: [] };
        attachments.push(attachment);
    }
    if (attachments.length === 0) return { lines, attachments: [] };
    return { lines: lines.slice(0, header), attachments };
}

/**
 * Maps a stored user text block to the text the user wrote plus the attachment positions the composer
 * left in it. The caller decides what to show; this function only separates the internal notes from
 * the text.
 */
export function userMessageParts(raw: string): UserMessageParts {
    /* The image note follows the attachment list in the prompt, so the note leaves first and the list
     * stays trailing for the list pass. The references section follows the attachment list in the
     * prompt text, so it leaves after the list has been removed. */
    const kept = raw.split('\n').filter(line => !IMAGE_NOTE_LINE.test(trimLineEnd(line)));
    const { lines, attachments } = stripAttachmentList(kept);
    const stripped = stripReferencesSection(lines.join('\n'));
    const references = new Map<number, ParsedReferenceNote>();
    for (const entry of stripped.entries) {
        if (!references.has(entry.number)) references.set(entry.number, entry);
    }
    const split = splitInlineMarkers(stripped.text, attachments, references);
    return {
        text: split.text.replace(/\n{3,}/g, '\n\n').trim(),
        parts: split.parts,
        attachments
    };
}

/**
 * Maps a stored user text block to the text the user wrote plus the attachments the prompt named.
 * Existing callers that only need the plain text keep using this form.
 */
export function userMessageText(raw: string): UserMessageText {
    const { text, attachments } = userMessageParts(raw);
    return { text, attachments };
}
