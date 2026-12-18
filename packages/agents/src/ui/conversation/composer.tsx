import * as React from '@theia/core/shared/react';
import {
    decodeReferenceClipboard,
    REFERENCE_CLIPBOARD_LIMIT,
    REFERENCE_CLIP_MARKER,
    REFERENCE_CLIP_ATTRIBUTE,
    REFERENCE_MESSAGE_LIMIT,
    referenceClipboardHtml,
    referenceClipboardPlainText,
    referenceClipboardSize,
    referenceLocator,
    type Reference
} from '@arkcode/references';
import type { AgentMessage, AgentSnapshot, ExtensionsResponse, FileSearchEntry, QueuedMessage, SessionInfo, SessionModelOption, SkillsResponse } from '../../common/agents-types';
import { AgentsClientStore, useAgentsSession } from '../client/agents-client';
import { thinkingLevelLabel } from '../controls/level-labels';
import { PopoverSelect, type PopoverSelectOption } from '../controls/popover-select';
import { AgentsIcon, type AgentsIconName } from '../icons';
import { readStored, useAgentsUi, writeStored } from '../platform';
import { appendAttachments, attachmentSizeLabel, encodeAttachment, isSupportedImage, revokeAttachmentPreview, type PendingAttachment } from './attachments';
import { registerComposerEditingTarget } from './composer-editing';
import {
    createComposerHistory,
    recordComposerHistory,
    redoComposerHistory,
    resetComposerHistory,
    undoComposerHistory,
    type ComposerHistoryKind,
    type ComposerHistorySnapshot,
    type ComposerHistoryState
} from './composer-history';
import { ComposerQueue, normalizeQueuedText, queuedTextMatches, type PendingQueuedMessage } from './composer-queue';
import { errorText } from './conversation-format';
import {
    attachmentOrder,
    fileReference,
    insertSegmentsAt,
    mergeTextSegments,
    removeSegmentAt,
    removeTextRange,
    replaceTextRange,
    segmentStartOffset,
    segmentsText,
    serializeDraft,
    parseDraftEnvelope,
    referenceOrder,
    promptText,
    textSegmentPosition,
    totalTextLength,
    type AttachmentMarker,
    type ComposerSegment
} from './composer-segments';

export interface AgentsComposerProps {
    client: AgentsClientStore;
    sessionId: string;
    session?: SessionInfo;
    disabled?: boolean;
    disabledReason?: string;
    /** Called when a prompt is handed to the service, so the transcript can follow the new turn. */
    onSend?: () => void;
}

const draftKey = (sessionId: string) => `arkcode.agents.draft.${sessionId}`;

interface ComposerSuggestion {
    id: string;
    label: string;
    detail: string;
    insert: string;
    icon: AgentsIconName;
}

const builtinCommandSuggestions: ComposerSuggestion[] = [
    { id: 'command:autoname', label: 'autoname', detail: 'Generate a session title now', insert: '/autoname', icon: 'sparkles' },
    { id: 'command:compact', label: 'compact', detail: 'Compact the session context now', insert: '/compact', icon: 'archive' },
    { id: 'command:reload', label: 'reload', detail: 'Reload extensions, MCP, skills, and project context', insert: '/reload', icon: 'refresh' }
];

/**
 * The thinking menu keeps the empty `Default` entry, the current value that the model list does not
 * offer, and every level the session reports. The trigger and the menu read the same label, so the
 * capitalisation lives in the shared level label instead of in the style sheet.
 */
function thinkingSelectOptions(current: string, levels: readonly string[]): PopoverSelectOption[] {
    const options: PopoverSelectOption[] = [];
    if (!current) options.push({ value: '', label: 'Default' });
    else if (!levels.includes(current)) options.push({ value: current, label: thinkingLevelLabel(current) });
    for (const level of levels) options.push({ value: level, label: thinkingLevelLabel(level) });
    return options;
}

const compactCommandPattern = /^\/compact(?:\s+([\s\S]*))?$/;
const reloadCommandPattern = /^\/reload(?:\s+([\s\S]*))?$/;
const autonameCommandPattern = /^\/autoname(?:\s+([\s\S]*))?$/;

/** `/compact <instructions>` passes the trailing text to the service; a bare `/compact` stays valid. */
export function compactCommandInstructions(text: string): string | null {
    const match = compactCommandPattern.exec(text.trim());
    return match ? (match[1] || '').trim() : null;
}

export function reloadCommandArguments(text: string): string | null {
    const match = reloadCommandPattern.exec(text.trim());
    return match ? (match[1] || '').trim() : null;
}

export function autonameCommandArguments(text: string): string | null {
    const match = autonameCommandPattern.exec(text.trim());
    return match ? (match[1] || '').trim() : null;
}

let pendingQueueSequence = 0;

/** Placeholder identity is local to the composer; the authoritative item carries its own id. */
function nextPendingId(): string {
    pendingQueueSequence += 1;
    return `pending-${Date.now().toString(36)}-${pendingQueueSequence}`;
}

/** Text of a user message; a prompt is plain text and a content array carries text blocks. */
function userMessageText(message: AgentMessage): string {
    const content = message.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(block => (block.type === 'text' ? block.text || '' : '')).join('\n');
}

/**
 * Name of an attachment inside a prompt marker. The marker ends at the first closing bracket, and the
 * service writes one attachment per line, so brackets become parentheses and line breaks become spaces.
 */
function markerName(name: string): string {
    return name.replace(/[\r\n]+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')');
}

/** Lists the composer reads for `/` and `$` suggestions; `/reload` empties it. */
interface ComposerSuggestionCache {
    skills?: SkillsResponse;
    extensions?: ExtensionsResponse;
}

/** The chip and the actions that its menu offers. */
interface ChipMenuState {
    kind: 'file' | 'attachment' | 'reference';
    path?: string;
    attachmentId?: string;
    referenceId?: string;
    name?: string;
    segmentIndex: number;
    /** Preferred top-left corner of the menu, before it is kept inside the viewport. */
    left: number;
    top: number;
    /** Top edge of the chip, so the menu can flip above it. */
    anchorTop: number;
}

interface ChipMenuItem {
    id: 'open' | 'copy' | 'copyPath' | 'remove';
    label: string;
    icon: AgentsIconName;
}

/* ----- editable DOM ----------------------------------------------------- */

const CHIP_SELECTOR = '[data-segment]';
/** The composer input grows to this height and then scrolls. */
const COMPOSER_MAX_HEIGHT = 220;
/** Block tags that the browser creates when it splits lines on its own; every block starts a line. */
const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE']);
/** Last path component of a referenced file, which is the visible label of a file chip. */
function baseName(path: string): string {
    const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return index >= 0 ? path.slice(index + 1) : path;
}

/** The chip that holds a node, when the node sits inside one. */
function chipElement(node: EventTarget | Node | null | undefined): HTMLElement | undefined {
    if (!node || !(node instanceof Node)) return undefined;
    const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
    return element?.closest<HTMLElement>(CHIP_SELECTOR) ?? undefined;
}

function createChipBase(kind: 'file' | 'attachment' | 'reference'): HTMLElement {
    const chip = document.createElement('span');
    chip.className = `arkcode-agents-composer-chip arkcode-agents-composer-chip-${kind}`;
    chip.dataset.segment = kind;
    chip.contentEditable = 'false';
    chip.tabIndex = 0;
    chip.setAttribute('role', 'button');
    chip.setAttribute('aria-haspopup', 'menu');
    return chip;
}

function createFileChip(path: string): HTMLElement {
    const chip = createChipBase('file');
    chip.dataset.path = path;
    chip.title = path;
    chip.setAttribute('aria-label', `File reference ${baseName(path)}. Activate for actions.`);
    const at = document.createElement('span');
    at.className = 'arkcode-agents-composer-chip-at';
    at.setAttribute('aria-hidden', 'true');
    at.textContent = '@';
    const name = document.createElement('span');
    name.className = 'arkcode-agents-composer-chip-name';
    name.textContent = baseName(path);
    chip.append(at, name);
    return chip;
}

function createAttachmentChip(id: string, attachment: PendingAttachment | undefined, number: number): HTMLElement {
    const name = attachment?.name || 'attachment';
    const size = attachment ? attachmentSizeLabel(attachment.size) : '';
    const chip = createChipBase('attachment');
    chip.dataset.attachmentId = id;
    chip.dataset.name = name;
    chip.title = size ? `${name} · ${size}` : name;
    chip.setAttribute('aria-label', `Attachment ${number}: ${name}${size ? `, ${size}` : ''}. Activate for actions.`);
    const badge = document.createElement('span');
    badge.className = 'arkcode-agents-composer-chip-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = String(number);
    const label = document.createElement('span');
    label.className = 'arkcode-agents-composer-chip-name';
    label.textContent = name;
    chip.append(badge, label);
    return chip;
}

function createReferenceChip(reference: Reference, number: number): HTMLElement {
    const chip = createChipBase('reference');
    chip.dataset.referenceId = reference.id;
    chip.dataset.label = reference.label;
    chip.title = `${reference.label} · ${referenceLocator(reference)}`;
    chip.setAttribute('aria-label', `Reference ${number}: ${reference.label}. Activate for actions.`);
    const quote = document.createElement('span');
    quote.className = 'arkcode-agents-composer-chip-quote';
    quote.setAttribute('aria-hidden', 'true');
    quote.textContent = '❝';
    const name = document.createElement('span');
    name.className = 'arkcode-agents-composer-chip-name';
    name.textContent = reference.label;
    chip.append(quote, name);
    return chip;
}

/**
 * Clipboard marker of a copied chip. The menu writes the marker into the HTML flavor of the
 * clipboard, so a paste back into the composer restores a chip while any other editor receives
 * plain text.
 */
const CHIP_CLIP_ATTRIBUTE = REFERENCE_CLIP_ATTRIBUTE;

/** HTML marker of a copied file chip; the text is the reference the chip stands for. */
function fileChipClipboardHtml(path: string): string {
    const span = document.createElement('span');
    span.setAttribute(CHIP_CLIP_ATTRIBUTE, 'file');
    span.setAttribute('data-path', path);
    span.textContent = fileReference(path);
    return span.outerHTML;
}

/** HTML marker of a copied attachment chip; the text is the name the tile shows. */
function attachmentChipClipboardHtml(id: string, name: string): string {
    const span = document.createElement('span');
    span.setAttribute(CHIP_CLIP_ATTRIBUTE, 'attachment');
    span.setAttribute('data-id', id);
    span.setAttribute('data-name', name);
    span.textContent = name;
    return span.outerHTML;
}

/**
 * Writes the chip markup to the clipboard with the native copy command, which keeps the HTML and
 * the plain text of the same selection together. The writer node sits off screen and leaves the
 * document after the command, so the editor keeps its own content. The copy event carries both
 * flavors itself, because the clipboard sanitizer of the renderer drops marker attributes from the
 * HTML that it serializes on its own.
 */
function writeChipClipboard(html: string, plain: string): boolean {
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;overflow:hidden;pointer-events:none;';
    const content = document.createElement('span');
    content.innerHTML = html;
    host.appendChild(content);
    document.body.appendChild(host);
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(content);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const onCopy = (event: ClipboardEvent): void => {
        event.clipboardData?.setData('text/html', html);
        event.clipboardData?.setData('text/plain', plain);
        event.preventDefault();
    };
    document.addEventListener('copy', onCopy);
    let copied = false;
    try {
        copied = document.execCommand('copy');
    } catch {
        copied = false;
    } finally {
        document.removeEventListener('copy', onCopy);
    }
    host.remove();
    selection?.removeAllRanges();
    return copied;
}

/** Selection range of the editor, kept across a clipboard write that moves the selection away. */
function editorSelection(editor: HTMLElement): Range | undefined {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return undefined;
    const range = selection.getRangeAt(0);
    return editor.contains(range.commonAncestorContainer) ? range.cloneRange() : undefined;
}

function restoreEditorSelection(editor: HTMLElement, range: Range | undefined): void {
    editor.focus();
    if (!range) return;
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
}

interface ClipboardChipContent {
    segments: ComposerSegment[];
    /** Names of pasted attachment chips whose attachment is no longer pending. */
    missing: string[];
    /** References decoded from pasted reference chips. */
    references: Reference[];
}

/**
 * Reads the chip markers out of pasted HTML. Text around the markers stays in draft order, so a
 * selection that mixes text and chips round-trips; a marker whose attachment left the pending list
 * becomes its plain name, because the file object behind it is gone.
 */
function readChipClipboard(html: string, attachments: readonly PendingAttachment[]): ClipboardChipContent | undefined {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const segments: ComposerSegment[] = [];
    const missing: string[] = [];
    const pastedReferences: Reference[] = [];
    let marked = false;
    const appendText = (text: string): void => {
        if (!text) return;
        const last = segments[segments.length - 1];
        if (last && last.kind === 'text') last.text += text;
        else segments.push({ kind: 'text', text });
    };
    const visit = (node: Node): void => {
        if (node.nodeType === Node.TEXT_NODE) {
            appendText((node.textContent ?? '').replace(/\u200B/g, ''));
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const element = node as HTMLElement;
        const marker = element.getAttribute(CHIP_CLIP_ATTRIBUTE);
        if (marker === REFERENCE_CLIP_MARKER) {
            const payload = element.getAttribute('data-reference');
            const reference = payload ? decodeReferenceClipboard(payload) : undefined;
            if (reference) {
                marked = true;
                segments.push({ kind: 'reference', id: reference.id });
                pastedReferences.push(reference);
                return;
            }
            appendText(element.textContent ?? '');
            return;
        }
        if (marker === 'file') {
            const path = element.getAttribute('data-path');
            if (path) {
                marked = true;
                segments.push({ kind: 'file', path });
                return;
            }
        }
        if (marker === 'attachment') {
            const id = element.getAttribute('data-id');
            if (id) {
                marked = true;
                const name = element.getAttribute('data-name') || 'attachment';
                if (attachments.some(attachment => attachment.id === id)) segments.push({ kind: 'attachment', id });
                else {
                    missing.push(name);
                    appendText(name);
                }
                return;
            }
        }
        if (element.tagName === 'BR') {
            appendText('\n');
            return;
        }
        if (BLOCK_TAGS.has(element.tagName) && segments.length > 0) appendText('\n');
        for (const child of Array.from(element.childNodes)) visit(child);
    };
    // Chromium wraps copied HTML in html and body elements with whitespace and fragment comments;
    // the nodes between the comments are the selection itself, so the wrapper whitespace never
    // becomes draft text.
    const bodyChildren = Array.from(parsed.body.childNodes);
    const fragmented = bodyChildren.some(child => child.nodeType === Node.COMMENT_NODE && (child as Comment).data.includes('StartFragment'));
    const roots: Node[] = [];
    let collecting = !fragmented;
    for (const child of bodyChildren) {
        if (fragmented && child.nodeType === Node.COMMENT_NODE) {
            const value = (child as Comment).data;
            if (value.includes('StartFragment')) {
                collecting = true;
                continue;
            }
            if (value.includes('EndFragment')) {
                collecting = false;
                break;
            }
        }
        if (collecting) roots.push(child);
    }
    for (const child of roots) visit(child);
    return marked ? { segments: mergeTextSegments(segments), missing, references: pastedReferences } : undefined;
}

/**
 * Reads the editable content back into segments. Line breaks and browser-created line blocks
 * become `\n` text, chips become their reference, and zero-width spaces are dropped.
 */
function readSegmentsFromDom(editor: HTMLElement): ComposerSegment[] {
    if (editor.childNodes.length === 1 && editor.firstChild?.nodeName === 'BR') return [];
    const segments: ComposerSegment[] = [];
    const appendText = (text: string): void => {
        if (!text) return;
        const last = segments[segments.length - 1];
        if (last && last.kind === 'text') last.text += text;
        else segments.push({ kind: 'text', text });
    };
    const visit = (node: Node): void => {
        if (node.nodeType === Node.TEXT_NODE) {
            appendText((node.textContent ?? '').replace(/\u200B/g, ''));
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const element = node as HTMLElement;
        if (element.dataset.segment === 'file') {
            if (element.dataset.path) segments.push({ kind: 'file', path: element.dataset.path });
            return;
        }
        if (element.dataset.segment === 'attachment') {
            if (element.dataset.attachmentId) segments.push({ kind: 'attachment', id: element.dataset.attachmentId });
            return;
        }
        if (element.dataset.segment === 'reference') {
            if (element.dataset.referenceId) segments.push({ kind: 'reference', id: element.dataset.referenceId });
            return;
        }
        if (element.tagName === 'BR') {
            appendText('\n');
            return;
        }
        if (BLOCK_TAGS.has(element.tagName) && segments.length > 0) appendText('\n');
        for (const child of Array.from(element.childNodes)) visit(child);
    };
    for (const child of Array.from(editor.childNodes)) visit(child);
    // A lone line break is the placeholder that the browser leaves in an emptied input.
    if (segments.length === 1) {
        const only = segments[0];
        if (only.kind === 'text' && only.text === '\n') return [];
    }
    return segments;
}

/** One measurable piece of the editable content, in document order. */
interface EditorAtom {
    kind: 'text' | 'break' | 'segment';
    node: Node;
    /** Characters that the atom adds to the prompt text. */
    length: number;
}

function collectAtoms(editor: HTMLElement): EditorAtom[] {
    const atoms: EditorAtom[] = [];
    const visit = (node: Node): void => {
        if (node.nodeType === Node.TEXT_NODE) {
            atoms.push({ kind: 'text', node, length: (node.textContent ?? '').replace(/\u200B/g, '').length });
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const element = node as HTMLElement;
        if (element.dataset.segment === 'file') {
            atoms.push({ kind: 'segment', node: element, length: element.dataset.path ? fileReference(element.dataset.path).length : 0 });
            return;
        }
        if (element.dataset.segment === 'attachment') {
            atoms.push({ kind: 'segment', node: element, length: 0 });
            return;
        }
        if (element.dataset.segment === 'reference') {
            atoms.push({ kind: 'segment', node: element, length: 0 });
            return;
        }
        if (element.tagName === 'BR') {
            atoms.push({ kind: 'break', node: element, length: 1 });
            return;
        }
        if (BLOCK_TAGS.has(element.tagName) && atoms.length > 0) atoms.push({ kind: 'break', node: element, length: 1 });
        for (const child of Array.from(element.childNodes)) visit(child);
    };
    for (const child of Array.from(editor.childNodes)) visit(child);
    return atoms;
}

/** True when an atom node sits behind one of the child nodes that precede the caret. */
function atomPrecedesCaret(container: Node, atomNode: Node, before: ReadonlySet<Node>): boolean {
    if (atomNode === container) return true;
    if (!container.contains(atomNode)) {
        // The atom sits outside the container of the caret; it precedes the caret only when it also
        // precedes that container.
        return Boolean(atomNode.compareDocumentPosition(container) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    let child: Node | null = atomNode;
    while (child && child.parentNode !== container) child = child.parentNode;
    return Boolean(child && before.has(child));
}

/** Prompt-text offset of a DOM point that sits on an element boundary. */
function measurePointOffset(node: Node, offset: number, atoms: readonly EditorAtom[]): number {
    const children = Array.from(node.childNodes);
    const before = new Set(children.slice(0, Math.max(0, Math.min(offset, children.length))));
    let total = 0;
    for (const atom of atoms) {
        if (!atomPrecedesCaret(node, atom.node, before)) break;
        total += atom.length;
    }
    return total;
}

/** Prompt-text offset of the caret, or undefined while the caret sits outside the input. */
function caretPlainOffset(editor: HTMLElement): number | undefined {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return undefined;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.startContainer)) return undefined;
    const atoms = collectAtoms(editor);
    let consumed = 0;
    for (const atom of atoms) {
        if (atom.node === range.startContainer) {
            if (atom.kind === 'text') return consumed + Math.min(range.startOffset, atom.length);
            return range.startOffset > 0 ? consumed + atom.length : consumed;
        }
        consumed += atom.length;
    }
    return measurePointOffset(range.startContainer, range.startOffset, atoms);
}

/** Puts the caret at a prompt-text offset; offsets past the end land at the end of the input. */
function setCaretPlainOffset(editor: HTMLElement, offset: number): void {
    const selection = window.getSelection();
    if (!selection) return;
    const atoms = collectAtoms(editor);
    const range = document.createRange();
    let placed = false;
    let consumed = 0;
    for (const atom of atoms) {
        if (atom.kind === 'text' && atom.length > 0 && offset >= consumed && offset <= consumed + atom.length) {
            range.setStart(atom.node, offset - consumed);
            range.collapse(true);
            placed = true;
            break;
        }
        if (atom.length > 0 && offset === consumed) {
            range.setStartBefore(atom.node);
            range.collapse(true);
            placed = true;
            break;
        }
        consumed += atom.length;
    }
    if (!placed) {
        range.selectNodeContents(editor);
        range.collapse(false);
    }
    selection.removeAllRanges();
    selection.addRange(range);
}

/**
 * Puts the caret at a prompt-text offset and moves it past the attachment chips that sit there. A
 * chip holds no prompt-text character, so the plain offset lands before it and the next keystroke
 * would jump behind the chip that the user just inserted.
 */
function setCaretAfterChips(editor: HTMLElement, offset: number): void {
    setCaretPlainOffset(editor, offset);
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.startContainer)) return;
    let next: Node | null;
    if (range.startContainer.nodeType === Node.TEXT_NODE) {
        const text = range.startContainer as Text;
        if (range.startOffset !== text.data.length) return;
        next = text.nextSibling;
    } else {
        next = range.startContainer.childNodes[range.startOffset] ?? null;
    }
    let last: Node | null = null;
    while (next && next.nodeType === Node.ELEMENT_NODE) {
        const element = next as HTMLElement;
        if ((element.dataset.segment !== 'attachment' && element.dataset.segment !== 'reference') || element.parentElement !== editor) break;
        last = element;
        next = element.nextSibling;
    }
    if (!last) return;
    const moved = document.createRange();
    moved.setStartAfter(last);
    moved.collapse(true);
    selection.removeAllRanges();
    selection.addRange(moved);
}

/** Inserts plain text at the current selection; the fallback for a rejected insert command. */
function insertPlainText(text: string): void {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function resizeEditor(editor: HTMLElement): void {
    editor.style.height = 'auto';
    editor.style.height = `${Math.min(editor.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
}

/** Input types of deletions, which merge into one undo step. `deleteByCut` and `deleteByDrag` stay out. */
const DELETE_INPUT_TYPES = new Set([
    'deleteContentBackward',
    'deleteContentForward',
    'deleteWordBackward',
    'deleteWordForward',
    'deleteSoftLineBackward',
    'deleteSoftLineForward',
    'deleteHardLineBackward',
    'deleteHardLineForward'
]);

/** Input types of typed insertions, which merge into one undo step. */
const TYPE_INPUT_TYPES = new Set([
    'insertText',
    'insertCompositionText',
    'insertReplacementText'
]);

/**
 * History kind of an input event. Typing and deleting each merge into one step, because the browser
 * fires one input event per character, and every other input takes its own step.
 */
function composerHistoryKind(inputType: string): ComposerHistoryKind {
    if (DELETE_INPUT_TYPES.has(inputType)) return 'delete';
    if (TYPE_INPUT_TYPES.has(inputType)) return 'type';
    return 'other';
}

export function AgentsComposer(props: AgentsComposerProps): React.ReactElement {
    const { client, sessionId } = props;
    const { platform } = useAgentsUi();
    const view = useAgentsSession(client, sessionId);
    const snapshot: AgentSnapshot | undefined = view.snapshot;
    const key = draftKey(sessionId);
    const [segments, setSegments] = React.useState<ComposerSegment[]>([]);
    // Programmatic changes bump the revision, which is the only signal that rebuilds the editable DOM.
    const [revision, setRevision] = React.useState(0);
    const [loadedKey, setLoadedKey] = React.useState<string>();
    const [attachments, setAttachments] = React.useState<PendingAttachment[]>([]);
    const [references, setReferences] = React.useState<Record<string, Reference>>({});
    const [models, setModels] = React.useState<SessionModelOption[]>([]);
    const [busy, setBusy] = React.useState(false);
    const [queueBusy, setQueueBusy] = React.useState(false);
    const [attachmentError, setAttachmentError] = React.useState<string>();
    const [takeBack, setTakeBack] = React.useState<QueuedMessage>();
    const [pendingQueue, setPendingQueue] = React.useState<PendingQueuedMessage[]>([]);
    const [fileMatches, setFileMatches] = React.useState<FileSearchEntry[]>([]);
    const [fileIndex, setFileIndex] = React.useState(0);
    const [commandMatches, setCommandMatches] = React.useState<ComposerSuggestion[]>([]);
    const [commandIndex, setCommandIndex] = React.useState(0);
    const [modelOpen, setModelOpen] = React.useState(false);
    const [modelQuery, setModelQuery] = React.useState('');
    const [chipMenu, setChipMenu] = React.useState<ChipMenuState>();
    const [chipMenuIndex, setChipMenuIndex] = React.useState(0);
    const modelPickerRef = React.useRef<HTMLDivElement>(null);
    const chipMenuRef = React.useRef<HTMLDivElement>(null);
    /** Caret offset of the editor at the moment the chip menu opened. */
    const chipMenuCaretRef = React.useRef<number>();
    const mentionRef = React.useRef<{ start: number }>();
    const commandRef = React.useRef<{ start: number }>();
    const searchTimerRef = React.useRef<number>();
    const commandTimerRef = React.useRef<number>();
    const searchSequenceRef = React.useRef(0);
    const commandSequenceRef = React.useRef(0);
    const editorRef = React.useRef<HTMLDivElement | null>(null);
    const [editorElement, setEditorElement] = React.useState<HTMLDivElement | null>(null);
    const pendingCaretRef = React.useRef<number>();
    // Marks a pending caret that belongs behind the chips at its offset, because a chip was inserted.
    const pendingCaretAfterChipsRef = React.useRef(false);
    const composingRef = React.useRef(false);
    const fileInputRef = React.useRef<HTMLInputElement>(null);
    const submittingRef = React.useRef<string>();
    const sessionRef = React.useRef(sessionId);
    sessionRef.current = sessionId;
    const segmentsRef = React.useRef<ComposerSegment[]>(segments);
    segmentsRef.current = segments;
    // The composer keeps its own snapshot history, because the browser undo stack merges scripted
    // inserts into one step and the DOM rebuild of a programmatic change breaks it.
    const historyRef = React.useRef<ComposerHistoryState>(createComposerHistory({ segments: [], caret: 0 }));
    // True while a programmatic insert runs, so its input event records no second entry.
    const historySuppressRef = React.useRef(false);
    // Reads the undo and redo handlers of the latest render, because the editing registry outlives a render.
    const undoRef = React.useRef<() => boolean>(() => false);
    const redoRef = React.useRef<() => boolean>(() => false);
    const attachmentsRef = React.useRef<PendingAttachment[]>(attachments);
    attachmentsRef.current = attachments;
    const referencesRef = React.useRef<Record<string, Reference>>(references);
    referencesRef.current = references;
    const suggestionCacheRef = React.useRef<ComposerSuggestionCache>({});
    // Reads the attachment handler of the latest render, because the registry outlives a render.
    const addFilesRef = React.useRef<(files: FileList | readonly File[] | null) => void>(() => undefined);
    // Reads the plain-text insertion handler of the latest render, for the same reason.
    const pasteTextRef = React.useRef<(text: string) => void>(() => undefined);
    const attachEditor = React.useCallback((element: HTMLDivElement | null): void => {
        editorRef.current = element;
        setEditorElement(element);
    }, []);

    const closeFileSuggestions = (): void => {
        window.clearTimeout(searchTimerRef.current);
        searchSequenceRef.current += 1;
        mentionRef.current = undefined;
        setFileMatches([]);
    };

    /**
     * Replaces the draft and rebuilds the editable DOM. Typing bypasses this path, because the DOM
     * is the source of truth while the user edits; programmatic changes (chips, draft load, send)
     * rebuild the nodes so the chips, their numbers and the placeholder follow the new draft.
     * The optional history argument records the new draft in the composer history. A programmatic
     * replacement of the whole draft passes 'reset', because it leaves no step to undo to.
     */
    const applySegments = (next: readonly ComposerSegment[], caret?: number, caretAfterChips = false, history?: ComposerHistoryKind | 'reset'): void => {
        const merged = mergeTextSegments(next);
        segmentsRef.current = merged;
        setSegments(merged);
        pendingCaretRef.current = caret;
        pendingCaretAfterChipsRef.current = caretAfterChips;
        window.clearTimeout(searchTimerRef.current);
        window.clearTimeout(commandTimerRef.current);
        searchSequenceRef.current += 1;
        commandSequenceRef.current += 1;
        mentionRef.current = undefined;
        commandRef.current = undefined;
        setFileMatches([]);
        setCommandMatches([]);
        setRevision(value => value + 1);
        if (history === 'reset') resetComposerHistory(historyRef.current, { segments: merged, caret: caret ?? totalTextLength(merged) });
        else if (history) recordComposerHistory(historyRef.current, { segments: merged, caret: caret ?? totalTextLength(merged) }, history);
    };

    const applyAttachments = (next: PendingAttachment[]): void => {
        attachmentsRef.current = next;
        setAttachments(next);
    };

    const applyReferences = (next: Record<string, Reference>): void => {
        referencesRef.current = next;
        setReferences(next);
    };

    const referenceMap = (): Map<string, Reference> => new Map(Object.entries(referencesRef.current));

    /**
     * The attachments that the draft references, once each and in strip order: a chip that repeats an
     * earlier attachment travels once, because the payload carries the file itself. The strip order is
     * the payload order, so the markers, the strip numbers and the service note read the same way. A
     * strip tile alone stays out of the payload; it only holds the pending file.
     */
    const attachmentPayload = (content: readonly ComposerSegment[]): PendingAttachment[] => {
        const referenced = new Set(attachmentOrder(content));
        return attachmentsRef.current.filter(attachment => referenced.has(attachment.id));
    };

    /**
     * Marker of each payload attachment, keyed by id. The number is the payload position; the name
     * loses its brackets because the marker ends at the first closing bracket, and a line break
     * becomes a space because the service writes one attachment per line.
     */
    const attachmentMarkers = (payload: readonly PendingAttachment[]): Map<string, AttachmentMarker> => {
        const markers = new Map<string, AttachmentMarker>();
        payload.forEach((attachment, index) => {
            markers.set(attachment.id, { number: index + 1, name: markerName(attachment.name) });
        });
        return markers;
    };

    const renderEditorContent = (): void => {
        const editor = editorRef.current;
        if (!editor) return;
        const content = segmentsRef.current;
        if (content.length === 0) {
            editor.replaceChildren();
            return;
        }
        const fragment = document.createDocumentFragment();
        for (const segment of content) {
            if (segment.kind === 'text') {
                fragment.appendChild(document.createTextNode(segment.text));
                continue;
            }
            if (segment.kind === 'file') {
                fragment.appendChild(createFileChip(segment.path));
                continue;
            }
            if (segment.kind === 'reference') {
                const reference = referencesRef.current[segment.id];
                if (!reference) continue;
                const number = referenceOrder(content).indexOf(segment.id) + 1;
                fragment.appendChild(createReferenceChip(reference, number));
                continue;
            }
            // The number is the position of the attachment in the strip, so a chip and its tile keep
            // the same number and the numbers stay stable while chips move. An attachment that the
            // strip no longer holds has no chip to show.
            const index = attachmentsRef.current.findIndex(attachment => attachment.id === segment.id);
            if (index < 0) continue;
            fragment.appendChild(createAttachmentChip(segment.id, attachmentsRef.current[index], index + 1));
        }
        editor.replaceChildren(fragment);
    };

    React.useEffect(() => {
        let cancelled = false;
        for (const attachment of attachmentsRef.current) revokeAttachmentPreview(attachment.preview);
        applySegments([], undefined, false, 'reset');
        applyAttachments([]);
        applyReferences({});
        setTakeBack(undefined);
        setPendingQueue([]);
        setBusy(false);
        setQueueBusy(false);
        setModelOpen(false);
        setModelQuery('');
        setChipMenu(undefined);
        suggestionCacheRef.current = {};
        submittingRef.current = undefined;
        void readStored(platform, key, '').then(value => {
            if (cancelled) return;
            const envelope = parseDraftEnvelope(value);
            const loadedReferences: Record<string, Reference> = {};
            for (const reference of envelope.references) loadedReferences[reference.id] = reference;
            applyReferences(loadedReferences);
            // Stored drafts keep text, file references and references. Attachments live only in this
            // session, so a restored attachment chip stays only when its pending attachment still exists;
            // a reference chip stays only when its stored reference is present.
            const held = new Set(attachmentsRef.current.map(attachment => attachment.id));
            applySegments(envelope.segments.filter(segment => {
                if (segment.kind === 'attachment') return held.has(segment.id);
                if (segment.kind === 'reference') return Boolean(loadedReferences[segment.id]);
                return true;
            }), undefined, false, 'reset');
            setLoadedKey(key);
        });
        return () => {
            cancelled = true;
        };
    }, [key, platform]);

    React.useEffect(() => {
        if (loadedKey !== key) return;
        const timer = setTimeout(() => void writeStored(platform, key, serializeDraft(segments, Object.values(references))), 250);
        return () => clearTimeout(timer);
    }, [segments, references, key, loadedKey, platform]);

    React.useEffect(() => {
        let cancelled = false;
        void client.listModels().then(list => {
            if (!cancelled) setModels(list);
        });
        return () => {
            cancelled = true;
        };
    }, [client, sessionId]);

    React.useLayoutEffect(() => {
        const editor = editorRef.current;
        const pendingCaret = pendingCaretRef.current;
        const pendingCaretAfterChips = pendingCaretAfterChipsRef.current;
        // The pending caret belongs to the draft that was just rendered, so it leaves with that render.
        pendingCaretRef.current = undefined;
        pendingCaretAfterChipsRef.current = false;
        // Rebuilding after an attachment change keeps a caret that already sits in the input, because
        // the user did not move it.
        const liveCaret = editor && pendingCaret === undefined ? caretPlainOffset(editor) : undefined;
        const held = new Set(attachmentsRef.current.map(attachment => attachment.id));
        const content = segmentsRef.current;
        const keepSegment = (segment: ComposerSegment): boolean => {
            if (segment.kind === 'attachment') return held.has(segment.id);
            if (segment.kind === 'reference') return Boolean(referencesRef.current[segment.id]);
            return true;
        };
        if (content.some(segment => !keepSegment(segment))) {
            // A chip whose attachment left the pending list or whose reference is gone has nothing to
            // reference. The history is reset too, so no step keeps a removed id.
            applySegments(content.filter(keepSegment), liveCaret, false, 'reset');
            return;
        }
        renderEditorContent();
        if (!editor) return;
        if (pendingCaret !== undefined) {
            if (pendingCaretAfterChips) setCaretAfterChips(editor, pendingCaret);
            else setCaretPlainOffset(editor, pendingCaret);
        } else if (liveCaret !== undefined) setCaretPlainOffset(editor, liveCaret);
        resizeEditor(editor);
    }, [revision, editorElement, attachments, references]);

    React.useEffect(() => () => {
        window.clearTimeout(searchTimerRef.current);
        window.clearTimeout(commandTimerRef.current);
        for (const attachment of attachmentsRef.current) revokeAttachmentPreview(attachment.preview);
    }, []);

    React.useEffect(() => {
        if (!modelOpen) {
            return;
        }
        const close = (event: MouseEvent | KeyboardEvent): void => {
            if (event instanceof KeyboardEvent) {
                if (event.key === 'Escape') {
                    setModelOpen(false);
                }
                return;
            }
            if (modelPickerRef.current && !modelPickerRef.current.contains(event.target as Node)) {
                setModelOpen(false);
            }
        };
        window.addEventListener('mousedown', close);
        window.addEventListener('keydown', close);
        return () => {
            window.removeEventListener('mousedown', close);
            window.removeEventListener('keydown', close);
        };
    }, [modelOpen]);

    React.useEffect(() => {
        if (!chipMenu) return;
        const close = (event: MouseEvent | KeyboardEvent): void => {
            if (event instanceof KeyboardEvent) {
                if (event.key === 'Escape') {
                    setChipMenu(undefined);
                    editorRef.current?.focus();
                }
                return;
            }
            if (chipMenuRef.current && !chipMenuRef.current.contains(event.target as Node)) {
                setChipMenu(undefined);
            }
        };
        // The capture phase runs before a chip click opens the menu of the next chip.
        window.addEventListener('mousedown', close, true);
        window.addEventListener('keydown', close);
        return () => {
            window.removeEventListener('mousedown', close, true);
            window.removeEventListener('keydown', close);
        };
    }, [chipMenu]);

    // The desktop shell pastes through this registry, because the keybinding cancels the browser
    // default before the editable input sees the native paste event.
    React.useEffect(() => {
        if (!editorElement) {
            return;
        }
        return registerComposerEditingTarget({
            element: editorElement,
            focus: () => editorElement.focus(),
            addFiles: files => addFilesRef.current(files),
            pasteText: text => pasteTextRef.current(text),
            undo: () => undoRef.current(),
            redo: () => redoRef.current()
        });
    }, [editorElement]);

    /**
     * Keeps the menu inside the viewport. The menu flips above the chip when the space below is
     * too small, and the horizontal position is clamped to the window.
     */
    React.useLayoutEffect(() => {
        if (!chipMenu) return;
        const menu = chipMenuRef.current;
        if (!menu) return;
        const rect = menu.getBoundingClientRect();
        const margin = 8;
        const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
        const left = Math.max(margin, Math.min(chipMenu.left, maxLeft));
        const below = chipMenu.top;
        const top = below + rect.height > window.innerHeight - margin
            ? Math.max(margin, chipMenu.anchorTop - rect.height - 4)
            : Math.max(margin, below);
        if (Math.abs(left - chipMenu.left) > 0.5 || Math.abs(top - chipMenu.top) > 0.5) {
            setChipMenu(current => (current ? { ...current, left, top } : current));
        }
        menu.focus();
    }, [chipMenu]);

    const updateSuggestions = (content: readonly ComposerSegment[], caret: number): void => {
        // Trigger detection reads the text before the caret inside the text segment that holds it, so
        // a reference chip behind the caret does not hide an `@`, `/` or `$` trigger.
        const position = textSegmentPosition(content, caret);
        const holding = position ? content[position.index] : undefined;
        const prefix = holding && holding.kind === 'text' && position ? holding.text.slice(0, position.offset) : '';
        const mention = /(?:^|\s)@([^\s@]*)$/.exec(prefix);
        if (!mention) {
            closeFileSuggestions();
            const token = /(?:^|\s)([/$])([^\s]*)$/.exec(prefix);
            if (!token) {
                commandRef.current = undefined;
                setCommandMatches([]);
                return;
            }
            commandRef.current = { start: caret - token[2].length - 1 };
            const sequence = ++commandSequenceRef.current;
            window.clearTimeout(commandTimerRef.current);
            commandTimerRef.current = window.setTimeout(() => {
                void loadCommandSuggestions(token[1] as '/' | '$', token[2], sequence);
            }, 120);
            return;
        }
        commandRef.current = undefined;
        setCommandMatches([]);
        // A bare `@` lists workspace files, matching the Web composer.
        const query = mention[1];
        mentionRef.current = { start: caret - query.length - 1 };
        const sequence = ++searchSequenceRef.current;
        window.clearTimeout(searchTimerRef.current);
        searchTimerRef.current = window.setTimeout(() => {
            void client.searchWorkspaceFiles(query).then(entries => {
                if (searchSequenceRef.current !== sequence) return;
                setFileMatches(entries);
                setFileIndex(0);
            }).catch(() => {
                if (searchSequenceRef.current === sequence) setFileMatches([]);
            });
        }, 140);
    };

    /** Reads the editable content after an input and keeps the suggestion lists in step with it. */
    const syncFromDom = (clearEmptyPlaceholder = false, history?: ComposerHistoryKind): void => {
        const editor = editorRef.current;
        if (!editor) return;
        const next = readSegmentsFromDom(editor);
        segmentsRef.current = next;
        setSegments(next);
        // A chip that left the DOM by a native edit (a selection cut or a drop) leaves only the draft;
        // its pending attachment stays in the strip, where the tile still offers it again.
        // Deleting the last character can leave the placeholder line break of the browser behind. It
        // holds no draft text, so it leaves before the placeholder returns; a line break that the user
        // inserted with Shift+Enter stays, because it reports an insertion instead of a deletion.
        if (clearEmptyPlaceholder && next.length === 0 && editor.childNodes.length > 0) editor.replaceChildren();
        const caret = caretPlainOffset(editor);
        if (caret !== undefined) updateSuggestions(next, caret);
        else {
            // A lost caret leaves no place for a trigger, so the lists close with it.
            closeFileSuggestions();
            commandRef.current = undefined;
            setCommandMatches([]);
        }
        resizeEditor(editor);
        // A scripted insert records its own step, so the input event that it fires records none.
        if (history && !historySuppressRef.current) {
            recordComposerHistory(historyRef.current, { segments: next, caret: caret ?? totalTextLength(next) }, history);
        }
    };

    const loadCommandSuggestions = async (trigger: '/' | '$', query: string, sequence: number): Promise<void> => {
        try {
            const items: ComposerSuggestion[] = trigger === '/' ? [...builtinCommandSuggestions] : [];
            if (trigger === '/') {
                if (commandSequenceRef.current === sequence) {
                    setCommandMatches([...builtinCommandSuggestions]);
                    setCommandIndex(0);
                }
                // Skills and extensions change only when the user installs or toggles them, so the
                // lists are read once and `/reload` drops them.
                const cached = suggestionCacheRef.current;
                let skillData = cached.skills;
                let extensionData = cached.extensions;
                if (!skillData || !extensionData) {
                    [skillData, extensionData] = await Promise.all([
                        client.service.listSkills(),
                        client.service.listExtensions()
                    ]);
                    cached.skills = skillData;
                    cached.extensions = extensionData;
                }
                const disabled = (scope: 'builtin' | 'global' | 'workspace', name: string): boolean => {
                    if (scope === 'builtin') return skillData.selection.disabledBuiltin.includes(name);
                    if (scope === 'global') return skillData.selection.disabledGlobal.includes(name);
                    return (skillData.selection.disabledWorkspace[skillData.workspaceId] ?? []).includes(name);
                };
                const groups: Array<{ scope: 'builtin' | 'global' | 'workspace'; skills: typeof skillData.builtin }> = [
                    { scope: 'builtin', skills: skillData.builtin },
                    { scope: 'global', skills: skillData.global },
                    { scope: 'workspace', skills: skillData.workspace }
                ];
                for (const group of groups) {
                    for (const skill of group.skills) {
                        if (disabled(group.scope, skill.name)) continue;
                        items.push({
                            id: `skill:${group.scope}:${skill.name}`,
                            label: `skill:${skill.name}`,
                            detail: skill.description || skill.location,
                            insert: `/skill:${skill.name}`,
                            icon: 'sparkles'
                        });
                    }
                }
                for (const extension of extensionData.extensions) {
                    for (const command of extension.commands) {
                        items.push({
                            id: `command:${command.name}`,
                            label: command.name,
                            detail: command.description || `Extension command from ${extension.name}`,
                            insert: `/${command.name}`,
                            icon: 'wrench'
                        });
                    }
                }
            } else {
                // MCP servers live in the shared client state, so a Settings refresh reaches this list
                // and a failed probe leaves no empty copy behind.
                const data = client.getState().mcpServers ?? await client.refreshMcpServers();
                const servers = data.servers.filter(server => server.enabled);
                const separator = query.indexOf('/');
                if (separator > 0) {
                    const serverName = query.slice(0, separator);
                    const toolQuery = query.slice(separator + 1).toLowerCase();
                    const server = servers.find(candidate => candidate.name === serverName);
                    for (const tool of server?.tools ?? []) {
                        if (toolQuery && !tool.toLowerCase().includes(toolQuery)) continue;
                        items.push({
                            id: `mcp:${server!.name}/${tool}`,
                            label: `${server!.name}/${tool}`,
                            detail: 'MCP tool',
                            insert: `$${server!.name}/${tool}`,
                            icon: 'link'
                        });
                    }
                } else {
                    for (const server of servers) {
                        if (query && !server.name.toLowerCase().includes(query.toLowerCase())) continue;
                        items.push({
                            id: `mcp:${server.name}`,
                            label: server.name,
                            detail: `${server.transport} · ${server.exposure}`,
                            insert: `$${server.name}`,
                            icon: 'link'
                        });
                    }
                }
            }
            const term = query.toLowerCase();
            const filtered = term ? items.filter(item => item.label.toLowerCase().includes(term) || item.detail.toLowerCase().includes(term)) : items;
            if (commandSequenceRef.current === sequence) {
                setCommandMatches(filtered.slice(0, 40));
                setCommandIndex(0);
            }
        } catch {
            if (commandSequenceRef.current === sequence) {
                setCommandMatches(trigger === '/' ? [...builtinCommandSuggestions] : []);
            }
        }
    };

    /** Replaces the `@query` before the caret with a file chip and leaves one space behind it. */
    const chooseFile = (entry: FileSearchEntry): void => {
        const mention = mentionRef.current;
        const editor = editorRef.current;
        if (!mention || !editor) return;
        const caret = caretPlainOffset(editor) ?? totalTextLength(segmentsRef.current);
        const start = Math.max(0, Math.min(mention.start, caret));
        let next = insertSegmentsAt(removeTextRange(segmentsRef.current, start, caret), start, [{ kind: 'file', path: entry.path }]);
        const afterChip = start + fileReference(entry.path).length;
        const following = segmentsText(next).charAt(afterChip);
        // Typing must continue outside the chip, so the caret moves behind one separating character. A
        // following character that is not whitespace gets a space, and so does the end of the draft,
        // where a text position also keeps the caret usable. An existing whitespace already separates.
        if (!following || !/\s/.test(following)) next = replaceTextRange(next, afterChip, afterChip, ' ');
        applySegments(next, afterChip + 1, false, 'other');
        editor.focus();
    };

    /** Replaces the `/<query>` or `$<query>` before the caret with the chosen text. */
    const chooseCommand = (item: ComposerSuggestion): void => {
        const trigger = commandRef.current;
        const editor = editorRef.current;
        if (!trigger || !editor) return;
        const caret = caretPlainOffset(editor) ?? totalTextLength(segmentsRef.current);
        const start = Math.max(0, Math.min(trigger.start, caret));
        const insertion = `${item.insert} `;
        applySegments(replaceTextRange(segmentsRef.current, start, caret, insertion), start + insertion.length, false, 'other');
        editor.focus();
    };

    const active = Boolean(snapshot && !snapshot.isIdle);
    const queue = snapshot?.queue ?? [];
    const modelValue = snapshot?.model ? `${snapshot.model.provider}/${snapshot.model.id}` : '';
    const selectedModel = models.find(model => `${model.provider}/${model.id}` === modelValue);
    const thinkingLevels = snapshot?.availableThinkingLevels?.length ? snapshot.availableThinkingLevels : selectedModel?.thinkingLevels || ['off'];
    const modelGroups = React.useMemo(() => {
        const term = modelQuery.trim().toLowerCase();
        const groups = new Map<string, SessionModelOption[]>();
        for (const model of models) {
            const key = `${model.provider}/${model.id}`;
            if (term && !model.name.toLowerCase().includes(term) && !model.id.toLowerCase().includes(term) && !model.provider.toLowerCase().includes(term)) {
                continue;
            }
            const list = groups.get(model.provider);
            if (list) list.push(model);
            else groups.set(model.provider, [model]);
        }
        return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
    }, [modelQuery, models]);
    // A strip tile alone does not belong to the prompt, so only a chip makes the send action available.
    const canSend = !busy && !props.disabled && Boolean(segmentsText(segments).trim() || attachmentPayload(segments).length > 0 || referenceOrder(segments).length > 0);

    React.useEffect(() => {
        if (pendingQueue.length === 0) return;
        const authoritative = snapshot?.queue ?? [];
        // A prompt that never reached the queue appears as a user message instead; the tail of the
        // transcript is enough, because the accepted prompt lands at its end.
        const recent = (snapshot?.messages ?? []).slice(-20);
        setPendingQueue(current => {
            const kept = current.filter(item => {
                if (item.status !== 'scheduling') return true;
                const queued = authoritative.filter(queued => queued.mode === 'followUp' && queuedTextMatches(queued.text, item.matchText)).length;
                if (queued >= item.expectedMatchCount) return false;
                // The clock tolerance keeps an older message with the same text from retiring the row.
                const since = item.createdAt - 5000;
                return !recent.some(message => message.role === 'user' && !message.instructions
                    && typeof message.timestamp === 'number' && message.timestamp >= since
                    && queuedTextMatches(userMessageText(message), item.matchText));
            });
            return kept.length === current.length ? current : kept;
        });
    }, [pendingQueue.length, snapshot?.messages, snapshot?.queue]);

    if (props.disabled) {
        return <div className="arkcode-agents-composer-disabled" role="note">
            <AgentsIcon name="info" size={14} />
            <span>{props.disabledReason || 'This conversation is read only.'}</span>
        </div>;
    }

    /** A command that changes session resources needs an idle session and an empty queue. */
    const commandIsIdle = (): boolean => Boolean(snapshot?.isIdle) && !busy && !snapshot?.activity
        && queue.length === 0 && pendingQueue.length === 0;

    const keepSubmittedDraft = (submitted: string): void => {
        if (serializeDraft(segmentsRef.current, Object.values(referencesRef.current)) === submitted) {
            applySegments([], undefined, false, 'reset');
            void writeStored(platform, key, '');
        }
        editorRef.current?.focus();
    };

    /**
     * Reloads the session resources. The header action that offers the same reload is out of scope
     * for this file; the composer command is the entry point here.
     */
    const runReload = async (args: string, submitted: string): Promise<void> => {
        if (args) {
            client.notify('Usage: /reload', sessionId);
            return;
        }
        if (!commandIsIdle()) {
            client.notify('Wait for the session and queue to finish before reloading.', sessionId);
            return;
        }
        try {
            await client.reloadSession(sessionId);
            // Skills, extensions and MCP servers may have changed on disk, so the suggestion lists
            // are read again on the next `/` or `$` request.
            suggestionCacheRef.current = {};
            commandRef.current = undefined;
            setCommandMatches([]);
            client.notify('Session resources reloaded.', sessionId);
            if (sessionRef.current === sessionId) keepSubmittedDraft(submitted);
        } catch {
            // AgentsClientStore records the service error and the conversation view shows it.
        }
    };

    const runAutoname = async (args: string, submitted: string): Promise<void> => {
        if (args) {
            client.notify('Usage: /autoname', sessionId);
            return;
        }
        if (!commandIsIdle()) {
            client.notify('Wait for the session to finish before naming it.', sessionId);
            return;
        }
        try {
            await client.autonameSession(sessionId);
            const name = client.getSessionView(sessionId).snapshot?.name
                || client.getState().sessions.find(item => item.id === sessionId)?.name;
            client.notify(name ? `Session title updated to "${name}".` : 'Session title updated.', sessionId);
            if (sessionRef.current === sessionId) keepSubmittedDraft(submitted);
        } catch {
            // AgentsClientStore records the service error and the conversation view shows it.
        }
    };

    const runCompact = async (instructions: string, submitted: string): Promise<void> => {
        try {
            await client.compact(sessionId, instructions || undefined);
            client.notify(instructions ? 'Compacted the conversation context with these instructions.' : 'Compacted the conversation context.', sessionId);
            if (sessionRef.current === sessionId) keepSubmittedDraft(submitted);
        } catch {
            // AgentsClientStore records the service error and the conversation view shows it.
        }
    };

    const sendPrompt = async (text: string, submittedDraft: readonly ComposerSegment[]): Promise<void> => {
        // Only a running session queues the prompt, and a slash command never reaches this path.
        const submittedAttachments = attachmentPayload(submittedDraft);
        // The prompt carries the marker of each attachment at the position of its chip, so the note of the
        // service and the stored text keep the place where the user put the file.
        const markers = attachmentMarkers(submittedAttachments);
        const referenceMapValue = referenceMap();
        const sentText = promptText(submittedDraft, markers, referenceMapValue).trim();
        // The strip before the send keeps the positions that the error path restores.
        const pendingBeforeSend = attachmentsRef.current;
        const placeholderId = active && !text.startsWith('/') ? nextPendingId() : undefined;
        // The queue matches the stored prompt, so it sees the same text that reaches the service.
        const matchText = sentText || 'Review the attached files.';
        if (placeholderId) {
            // The queue can already hold items with the same text, so the row waits for one more
            // matching item than those.
            const authoritative = queue.filter(item => item.mode === 'followUp' && queuedTextMatches(item.text, matchText)).length;
            const local = pendingQueue.filter(item => item.status === 'scheduling'
                && normalizeQueuedText(item.matchText) === normalizeQueuedText(matchText)).length;
            setPendingQueue(current => [...current, {
                id: placeholderId,
                text: text || (submittedAttachments.length > 0
                    ? `Attachments: ${submittedAttachments.map(attachment => attachment.name).join(', ')}`
                    : sentText),
                matchText: normalizeQueuedText(matchText),
                expectedMatchCount: authoritative + local + 1,
                createdAt: Date.now(),
                status: 'scheduling'
            }]);
        }
        const submittedSerialized = serializeDraft(submittedDraft, Object.values(referencesRef.current));
        const submittedIds = submittedAttachments.map(attachment => attachment.id);
        try {
            const encoded = await Promise.all(submittedAttachments.map(encodeAttachment));
            // Clears the accepted draft in the same step that hands it to the client, because the client
            // reports completion only after the whole run finishes. The comparison reads the live draft,
            // so text typed after pressing Enter survives, and the clear does not read the session id,
            // which can change while the prompt is in flight.
            if (serializeDraft(segmentsRef.current, Object.values(referencesRef.current)) === submittedSerialized) {
                // A remount, a session switch or an app switch reads the stored draft, so the accepted
                // text leaves storage together with the field instead of waiting for the debounce.
                applySegments([], undefined, false, 'reset');
                void writeStored(platform, key, '');
            }
            // A draft that survived the send keeps its text, and its chips for the sent attachments
            // leave with the payload, because the strip no longer holds those files.
            const remaining = segmentsRef.current;
            const editor = editorRef.current;
            const stale = remaining.some(segment => segment.kind === 'attachment' && submittedIds.includes(segment.id));
            const caret = stale && editor ? caretPlainOffset(editor) : undefined;
            applyAttachments(attachmentsRef.current.filter(attachment => !submittedIds.includes(attachment.id)));
            if (stale) {
                const kept = remaining.filter(segment => segment.kind !== 'attachment' || !submittedIds.includes(segment.id));
                applySegments(kept, caret ?? totalTextLength(kept), false, 'reset');
            }
            editorRef.current?.focus();
            props.onSend?.();
            await client.prompt(sessionId, {
                text: sentText || undefined,
                ...(encoded.length > 0 ? { attachments: encoded } : {})
            });
            for (const attachment of submittedAttachments) revokeAttachmentPreview(attachment.preview);
        } catch (reason) {
            if (placeholderId) {
                const message = reason instanceof Error ? reason.message : 'Cannot send the message.';
                setPendingQueue(current => current.map(item => (item.id === placeholderId ? { ...item, status: 'failed', error: message } : item)));
            }
            // AgentsClientStore records the service error and the conversation view shows it.
            // A rejected prompt puts the text and the attachments back into the same conversation.
            if (sessionRef.current === sessionId) {
                if (segmentsRef.current.length === 0) applySegments(submittedDraft, totalTextLength(submittedDraft), false, 'reset');
                if (submittedAttachments.length > 0) {
                    // The strip regains the sent files in their former positions, so the restored chips
                    // keep the numbers they had before the send.
                    const current = attachmentsRef.current;
                    const restored = [...pendingBeforeSend, ...current.filter(item => !pendingBeforeSend.some(before => before.id === item.id))];
                    applyAttachments(restored);
                }
            }
        }
    };

    const submit = async () => {
        if (submittingRef.current === sessionId || busy) return;
        const submittedSegments = segmentsRef.current;
        const text = segmentsText(submittedSegments).trim();
        const submittedAttachments = attachmentPayload(submittedSegments);
        const submittedReferenceCount = referenceOrder(submittedSegments).length;
        if (!text && submittedAttachments.length === 0 && submittedReferenceCount === 0) return;
        setChipMenu(undefined);
        submittingRef.current = sessionId;
        setBusy(true);
        try {
            // Command handlers run before the prompt path, as in the Web composer.
            if (submittedAttachments.length === 0 && submittedReferenceCount === 0) {
                const reloadArgs = reloadCommandArguments(text);
                if (reloadArgs !== null) {
                    await runReload(reloadArgs, serializeDraft(submittedSegments, Object.values(referencesRef.current)));
                    return;
                }
                const autonameArgs = autonameCommandArguments(text);
                if (autonameArgs !== null) {
                    await runAutoname(autonameArgs, serializeDraft(submittedSegments, Object.values(referencesRef.current)));
                    return;
                }
                const compactInstructions = compactCommandInstructions(text);
                if (compactInstructions !== null) {
                    await runCompact(compactInstructions, serializeDraft(submittedSegments, Object.values(referencesRef.current)));
                    return;
                }
            }
            await sendPrompt(text, submittedSegments);
        } finally {
            if (submittingRef.current === sessionId) {
                submittingRef.current = undefined;
                setBusy(false);
            }
        }
    };

    const addFiles = (files: FileList | readonly File[] | null) => {
        if (!files || files.length === 0) return;
        const current = attachmentsRef.current;
        const result = appendAttachments(current, Array.from(files));
        applyAttachments(result.attachments);
        setAttachmentError(result.error);
        const added = result.attachments.slice(current.length);
        if (added.length === 0) return;
        const editor = editorRef.current;
        const offset = (editor ? caretPlainOffset(editor) : undefined) ?? totalTextLength(segmentsRef.current);
        applySegments(insertSegmentsAt(
            segmentsRef.current,
            offset,
            added.map(attachment => ({ kind: 'attachment' as const, id: attachment.id }))
        ), offset, true, 'other');
    };
    addFilesRef.current = addFiles;

    /** Inserts plain text at the caret, or at the end when the caret is outside the input. */
    const pasteText = (text: string): void => {
        const normalized = text.replace(/\r\n?/g, '\n');
        if (!normalized) return;
        const editor = editorRef.current;
        const offset = (editor ? caretPlainOffset(editor) : undefined) ?? totalTextLength(segmentsRef.current);
        applySegments(insertSegmentsAt(
            segmentsRef.current,
            offset,
            [{ kind: 'text', text: normalized }]
        ), offset + normalized.length, false, 'other');
        editor?.focus();
    };
    pasteTextRef.current = pasteText;

    const removeAttachment = (id: string): void => {
        const removed = attachmentsRef.current.find(attachment => attachment.id === id);
        revokeAttachmentPreview(removed?.preview);
        applyAttachments(attachmentsRef.current.filter(attachment => attachment.id !== id));
        const content = segmentsRef.current;
        const editor = editorRef.current;
        // Removing a zero-length chip keeps the plain-text caret at the same offset.
        const caret = (editor ? caretPlainOffset(editor) : undefined) ?? totalTextLength(content);
        const kept = content.filter(segment => segment.kind !== 'attachment' || segment.id !== id);
        if (kept.length !== content.length) applySegments(kept, caret);
        setChipMenu(undefined);
        editor?.focus();
    };

    /** Inserts a chip for a pending attachment at the caret and hands the focus back to the input. */
    const insertAttachmentChip = (id: string): void => {
        const editor = editorRef.current;
        const offset = (editor ? caretPlainOffset(editor) : undefined) ?? totalTextLength(segmentsRef.current);
        applySegments(insertSegmentsAt(segmentsRef.current, offset, [{ kind: 'attachment', id }]), offset, true, 'other');
        editor?.focus();
    };

    /** Index in the draft of the chip element that the DOM holds. */
    const segmentIndexForChip = (content: readonly ComposerSegment[], chip: HTMLElement): number => {
        const editor = editorRef.current;
        if (!editor) return -1;
        const order = Array.from(editor.querySelectorAll<HTMLElement>(CHIP_SELECTOR)).indexOf(chip);
        if (order < 0) return -1;
        let seen = -1;
        for (let index = 0; index < content.length; index += 1) {
            if (content[index].kind === 'text') continue;
            seen += 1;
            if (seen === order) return index;
        }
        return -1;
    };

    const dropChip = (chip: HTMLElement): void => {
        const content = segmentsRef.current;
        const index = segmentIndexForChip(content, chip);
        if (index < 0) return;
        // Dropping a chip drops the reference only; its attachment stays in the strip.
        applySegments(removeSegmentAt(content, index), segmentStartOffset(content, index), false, 'other');
        setChipMenu(undefined);
        editorRef.current?.focus();
    };

    const openChipMenu = (chip: HTMLElement): void => {
        const rect = chip.getBoundingClientRect();
        // A menu action returns the caret to the place it left, because the clipboard writer and the
        // action buttons take the selection with their own focus.
        const editor = editorRef.current;
        chipMenuCaretRef.current = editor ? caretPlainOffset(editor) : undefined;
        setChipMenu({
            kind: chip.dataset.segment === 'attachment' ? 'attachment' : chip.dataset.segment === 'reference' ? 'reference' : 'file',
            path: chip.dataset.path,
            attachmentId: chip.dataset.attachmentId,
            referenceId: chip.dataset.referenceId,
            name: chip.dataset.name,
            segmentIndex: segmentIndexForChip(segmentsRef.current, chip),
            left: rect.left,
            top: rect.bottom + 4,
            anchorTop: rect.top
        });
        setChipMenuIndex(0);
    };

    const chipMenuItems = (menu: ChipMenuState): ChipMenuItem[] => menu.kind === 'file'
        ? [
            { id: 'open', label: 'Open in editor', icon: 'external-link' },
            { id: 'copy', label: 'Copy', icon: 'copy' },
            { id: 'copyPath', label: 'Copy path', icon: 'file' },
            { id: 'remove', label: 'Remove', icon: 'trash' }
        ]
        : menu.kind === 'reference'
            ? [
                { id: 'open', label: 'Open source', icon: 'external-link' },
                { id: 'copy', label: 'Copy', icon: 'copy' },
                { id: 'remove', label: 'Remove', icon: 'trash' }
            ]
            : [
                { id: 'copy', label: 'Copy', icon: 'copy' },
                { id: 'remove', label: 'Remove from prompt', icon: 'trash' }
            ];

    const activateChipMenuItem = (menu: ChipMenuState, action: ChipMenuItem['id']): void => {
        if (action === 'open') {
            setChipMenu(undefined);
            if (menu.kind === 'reference') {
                const reference = menu.referenceId ? referencesRef.current[menu.referenceId] : undefined;
                if (!reference) {
                    client.notify('Cannot open the reference.', sessionId);
                } else if (reference.source.kind === 'conversation') {
                    const source = reference.source;
                    void platform.openSession(source.sessionId, {
                        ...(source.messageIds[0] ? { message: source.messageIds[0] } : {}),
                        ...(source.leafEntryId ? { leafEntryId: source.leafEntryId } : {}),
                        highlight: reference.quote
                    }, source.workspaceId).catch(reason => client.notify(errorText(reason, 'Cannot open the reference.'), sessionId));
                } else {
                    const source = reference.source;
                    void platform.openFile(source.path, {
                        range: source.range,
                        ...(source.blockId ? { blockId: source.blockId } : {}),
                        quote: reference.quote
                    }).catch(reason => client.notify(errorText(reason, 'Cannot open the reference.'), sessionId));
                }
                editorRef.current?.focus();
                return;
            }
            const path = menu.path;
            if (path) {
                // The chip keeps the Workspace-relative path of the file search. The Session directory
                // is the base of the resolver; a resolver build that rejects a host directory as the
                // base still resolves the path from the Workspace root.
                const state = client.getState();
                const workspaceDirectory = state.workspace?.path.replace(/[\\/]+$/, '');
                const sessionDirectory = (props.session ?? state.sessions.find(item => item.id === sessionId))?.cwd;
                const resolveLink = (basePath?: string) => platform.resolveFileLinks([path], basePath).then(result => result.links[0]);
                // A resolved link keeps the Workspace-relative path, so the Workspace directory turns it
                // into the host path that the opener needs.
                const openLink = (link: { path: string; absolutePath?: string }): Promise<void> =>
                    platform.openFile(link.absolutePath ?? (workspaceDirectory ? `${workspaceDirectory}/${link.path}` : link.path));
                void resolveLink(sessionDirectory)
                    .catch(() => undefined)
                    .then(link => link ?? resolveLink())
                    .then(link => link ? openLink(link) : client.notify(`Cannot open ${path}.`, sessionId))
                    .catch(reason => client.notify(errorText(reason, `Cannot open ${path}.`), sessionId));
            }
            editorRef.current?.focus();
            return;
        }
        if (action === 'copy') {
            setChipMenu(undefined);
            const editor = editorRef.current;
            // The native copy command moves the selection into the writer node, so the editor range
            // leaves and returns with its own content.
            const saved = editor ? editorSelection(editor) : undefined;
            const restoreSelection = (): void => {
                if (!editor) return;
                restoreEditorSelection(editor, saved);
                if (!saved && chipMenuCaretRef.current !== undefined) setCaretPlainOffset(editor, chipMenuCaretRef.current);
            };
            if (menu.kind === 'reference') {
                const reference = menu.referenceId ? referencesRef.current[menu.referenceId] : undefined;
                if (!reference) {
                    restoreSelection();
                    client.notify('Cannot copy the chip to the clipboard.', sessionId);
                    return;
                }
                const plain = referenceClipboardPlainText(reference);
                if (referenceClipboardSize(reference) <= REFERENCE_CLIPBOARD_LIMIT) {
                    const copied = writeChipClipboard(referenceClipboardHtml(reference), plain);
                    restoreSelection();
                    if (!copied) client.notify('Cannot copy the chip to the clipboard.', sessionId);
                } else {
                    // A reference past the clipboard limit is copied as its plain quote and locator.
                    restoreSelection();
                    void platform.copyText(plain).catch(() => client.notify('Cannot copy the chip to the clipboard.', sessionId));
                }
                return;
            }
            let html: string | undefined;
            let plain: string | undefined;
            if (menu.kind === 'file' && menu.path) {
                html = fileChipClipboardHtml(menu.path);
                plain = fileReference(menu.path);
            } else if (menu.kind === 'attachment' && menu.attachmentId) {
                const attachment = attachmentsRef.current.find(item => item.id === menu.attachmentId);
                const name = menu.name || attachment?.name;
                if (name) {
                    html = attachmentChipClipboardHtml(menu.attachmentId, name);
                    plain = name;
                }
            }
            const copied = html && plain ? writeChipClipboard(html, plain) : false;
            restoreSelection();
            if (!copied) client.notify('Cannot copy the chip to the clipboard.', sessionId);
            return;
        }
        if (action === 'copyPath') {
            setChipMenu(undefined);
            if (menu.path) void platform.copyText(menu.path).catch(() => undefined);
            editorRef.current?.focus();
            return;
        }
        const content = segmentsRef.current;
        if (menu.segmentIndex >= 0 && menu.segmentIndex < content.length) {
            // Dropping a chip drops the reference only; its attachment stays in the strip.
            applySegments(removeSegmentAt(content, menu.segmentIndex), segmentStartOffset(content, menu.segmentIndex), false, 'other');
        }
        setChipMenu(undefined);
        editorRef.current?.focus();
    };

    /** The chip that sits directly beside a collapsed caret. */
    const chipBesideCaret = (direction: 'backward' | 'forward'): HTMLElement | undefined => {
        const editor = editorRef.current;
        const selection = window.getSelection();
        if (!editor || !selection || selection.rangeCount === 0 || !selection.isCollapsed) return undefined;
        const range = selection.getRangeAt(0);
        if (!editor.contains(range.startContainer)) return undefined;
        const container = range.startContainer;
        if (container.nodeType === Node.ELEMENT_NODE) {
            const children = (container as Element).childNodes;
            const sibling = direction === 'backward' ? children[range.startOffset - 1] : children[range.startOffset];
            const element = sibling && sibling.nodeType === Node.ELEMENT_NODE ? sibling as HTMLElement : undefined;
            return element?.dataset.segment ? element : undefined;
        }
        const text = container.textContent ?? '';
        if (direction === 'backward' ? range.startOffset > 0 : range.startOffset < text.length) return undefined;
        let sibling = direction === 'backward' ? container.previousSibling : container.nextSibling;
        while (sibling && sibling.nodeType === Node.TEXT_NODE && !(sibling.textContent ?? '')) {
            sibling = direction === 'backward' ? sibling.previousSibling : sibling.nextSibling;
        }
        const element = sibling && sibling.nodeType === Node.ELEMENT_NODE ? sibling as HTMLElement : undefined;
        return element?.dataset.segment ? element : undefined;
    };

    const handleEditorKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        // A composition that ended without its own end event must not keep the input read path closed.
        composingRef.current = false;
        const chip = chipElement(event.target);
        if (chip) {
            // A focused chip leaves the menu on Enter or Space and drops itself on Backspace or Delete.
            if (event.key === 'Backspace' || event.key === 'Delete') {
                event.preventDefault();
                dropChip(chip);
                return;
            }
            if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                event.preventDefault();
                openChipMenu(chip);
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                editorRef.current?.focus();
            }
            return;
        }
        if (commandMatches.length > 0) {
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                setCommandIndex(index => (index + 1) % commandMatches.length);
                return;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                setCommandIndex(index => (index - 1 + commandMatches.length) % commandMatches.length);
                return;
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                chooseCommand(commandMatches[commandIndex]);
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                setCommandMatches([]);
                commandRef.current = undefined;
                return;
            }
        }
        if (fileMatches.length > 0) {
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                setFileIndex(index => (index + 1) % fileMatches.length);
                return;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                setFileIndex(index => (index - 1 + fileMatches.length) % fileMatches.length);
                return;
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                chooseFile(fileMatches[fileIndex]);
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                closeFileSuggestions();
                return;
            }
        }
        if (event.key === 'Escape' && mentionRef.current) {
            event.preventDefault();
            closeFileSuggestions();
            return;
        }
        if (event.key === 'Backspace' || event.key === 'Delete') {
            const beside = chipBesideCaret(event.key === 'Backspace' ? 'backward' : 'forward');
            if (beside) {
                event.preventDefault();
                dropChip(beside);
                return;
            }
        }
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void submit();
            return;
        }
        if (event.key === 'Enter' && event.shiftKey) {
            event.preventDefault();
            // A plain text insert keeps the draft a text run instead of a browser-created line block.
            // The input event of the scripted insert runs inside the suppression window, so the line
            // break records one step together with the caret and the suggestions.
            historySuppressRef.current = true;
            const inserted = document.execCommand('insertText', false, '\n');
            if (!inserted) insertPlainText('\n');
            historySuppressRef.current = false;
            syncFromDom(false, 'other');
        }
    };

    const handleEditorInput = (event: React.FormEvent<HTMLDivElement>): void => {
        // The DOM is the source of truth while the user types; composition writes state once at its end.
        if (composingRef.current || (event.nativeEvent as InputEvent).isComposing) return;
        const inputType = (event.nativeEvent as InputEvent).inputType || '';
        // The composer applies its own undo and redo through historyRef, so a native history step is
        // only synced and leaves the history alone.
        if (inputType === 'historyUndo' || inputType === 'historyRedo') {
            syncFromDom();
            return;
        }
        const kind = composerHistoryKind(inputType);
        syncFromDom(inputType.startsWith('delete'), historySuppressRef.current ? undefined : kind);
    };

    /** Inserts pasted chip segments at the caret and reports attachments that are gone. */
    const insertClipboardChips = (pasted: ClipboardChipContent): void => {
        if (pasted.missing.length === 1) {
            client.notify(`The attachment "${pasted.missing[0]}" is no longer in the prompt, so its name was pasted as text.`, sessionId);
        } else if (pasted.missing.length > 1) {
            client.notify(`These attachments are no longer in the prompt, so their names were pasted as text: ${pasted.missing.join(', ')}.`, sessionId);
        }
        if (pasted.references.length > 0) {
            const next = { ...referencesRef.current };
            for (const reference of pasted.references) next[reference.id] = reference;
            applyReferences(next);
        }
        const merged = mergeTextSegments(pasted.segments);
        if (merged.length === 0) return;
        // The reference table keeps every pasted reference; the inserted segments obey the per-message
        // reference limit together with the references already in the draft.
        const accepted = new Set(referenceOrder(segmentsRef.current));
        const kept: ComposerSegment[] = [];
        let dropped = false;
        for (const segment of merged) {
            if (segment.kind === 'reference' && !accepted.has(segment.id)) {
                if (accepted.size >= REFERENCE_MESSAGE_LIMIT) {
                    dropped = true;
                    continue;
                }
                accepted.add(segment.id);
            }
            kept.push(segment);
        }
        if (dropped) {
            client.notify(`A message can hold at most ${REFERENCE_MESSAGE_LIMIT} references; the extra references were not inserted.`, sessionId);
        }
        const inserted = mergeTextSegments(kept);
        if (inserted.length === 0) return;
        const editor = editorRef.current;
        const offset = (editor ? caretPlainOffset(editor) : undefined) ?? totalTextLength(segmentsRef.current);
        applySegments(insertSegmentsAt(segmentsRef.current, offset, inserted), offset + totalTextLength(inserted), true, 'other');
        editor?.focus();
    };

    const handleEditorPaste = (event: React.ClipboardEvent<HTMLDivElement>): void => {
        const data = event.clipboardData;
        if (!data) return;
        const files = Array.from(data.items)
            .filter(item => item.kind === 'file')
            .map(item => item.getAsFile())
            .filter((file): file is File => Boolean(file));
        if (files.length > 0) {
            event.preventDefault();
            addFiles(files);
            return;
        }
        // A chip that was copied from the menu carries its marker in the HTML flavor. The marker
        // becomes a chip again, and the text around it lands as plain text.
        const html = data.getData('text/html');
        if (html) {
            const pastedChips = readChipClipboard(html, attachmentsRef.current);
            if (pastedChips) {
                event.preventDefault();
                insertClipboardChips(pastedChips);
                return;
            }
        }
        // Pasted content lands as plain text, so rich HTML never reaches the draft.
        event.preventDefault();
        const text = data.getData('text/plain').replace(/\r\n?/g, '\n');
        if (!text) return;
        // Chromium merges the scripted insert into one browser undo step that the rebuild breaks, so
        // the paste records one step of its own and the input event of the insert records none.
        historySuppressRef.current = true;
        const inserted = document.execCommand('insertText', false, text);
        if (!inserted) insertPlainText(text);
        historySuppressRef.current = false;
        syncFromDom(false, 'other');
    };

    const handleEditorClick = (event: React.MouseEvent<HTMLDivElement>): void => {
        const chip = chipElement(event.target);
        if (!chip) return;
        chip.focus();
        openChipMenu(chip);
    };

    const performTake = async (item: QueuedMessage) => {
        setQueueBusy(true);
        try {
            const taken = await client.takeQueuedMessage(sessionId, item.id);
            if (sessionRef.current === sessionId) {
                applySegments([{ kind: 'text', text: taken.text }], taken.text.length, false, 'reset');
                setTakeBack(undefined);
                editorRef.current?.focus();
            }
        } catch {
            // The service error is shown by the conversation view.
        } finally {
            setQueueBusy(false);
        }
    };

    const moveQueued = (item: QueuedMessage, direction: 'up' | 'down') => {
        setQueueBusy(true);
        void client.updateQueue(sessionId, item.id, { direction }).catch(() => undefined).finally(() => setQueueBusy(false));
    };

    const toggleQueuedMode = (item: QueuedMessage) => {
        setQueueBusy(true);
        void client.updateQueue(sessionId, item.id, { mode: item.mode === 'steering' ? 'followUp' : 'steering' }).catch(() => undefined).finally(() => setQueueBusy(false));
    };

    const mergeQueued = () => {
        setQueueBusy(true);
        void client.mergeFollowUps(sessionId).catch(() => undefined).finally(() => setQueueBusy(false));
    };

    const dismissPending = (id: string): void => {
        setPendingQueue(current => current.filter(item => item.id !== id));
    };

    const takeQueued = (item: QueuedMessage) => {
        if (segmentsText(segmentsRef.current).trim() || attachmentPayload(segmentsRef.current).length > 0 || referenceOrder(segmentsRef.current).length > 0) {
            setTakeBack(item);
            return;
        }
        void performTake(item);
    };

    /**
     * Applies one recorded step. The snapshot rebuilds the editable DOM through applySegments, which
     * puts the caret back, so undo and redo never touch the native undo stack. A chip whose
     * attachment left the pending list drops out of the restored draft.
     */
    const applyHistorySnapshot = (snapshot: ComposerHistorySnapshot | undefined): boolean => {
        if (!snapshot) return false;
        const held = new Set(attachmentsRef.current.map(attachment => attachment.id));
        const restored = snapshot.segments.filter(segment => {
            if (segment.kind === 'attachment') return held.has(segment.id);
            if (segment.kind === 'reference') return Boolean(referencesRef.current[segment.id]);
            return true;
        });
        applySegments(restored, snapshot.caret);
        setChipMenu(undefined);
        editorRef.current?.focus();
        return true;
    };

    const undo = (): boolean => {
        const editor = editorRef.current;
        const liveCaret = editor ? caretPlainOffset(editor) : undefined;
        return applyHistorySnapshot(undoComposerHistory(historyRef.current, liveCaret));
    };

    const redo = (): boolean => {
        const editor = editorRef.current;
        const liveCaret = editor ? caretPlainOffset(editor) : undefined;
        return applyHistorySnapshot(redoComposerHistory(historyRef.current, liveCaret));
    };

    undoRef.current = undo;
    redoRef.current = redo;

    const menuItems = chipMenu ? chipMenuItems(chipMenu) : [];
    const menuIndex = Math.max(0, Math.min(chipMenuIndex, menuItems.length - 1));

    return <form className="arkcode-agents-composer" onSubmit={event => {
        event.preventDefault();
        void submit();
    }}>
        {attachmentError && <div className="arkcode-agents-composer-notice error" role="status">
            <span>{attachmentError}</span>
            <button type="button" title="Dismiss" aria-label="Dismiss error" onClick={() => setAttachmentError(undefined)}><AgentsIcon name="x" size={12} /></button>
        </div>}
        {view.retry && <div className="arkcode-agents-composer-notice" role="status">
            <span>Retrying ({view.retry.attempt}/{view.retry.maxAttempts}): {view.retry.errorMessage}</span>
        </div>}
        <ComposerQueue
            queue={queue}
            pending={pendingQueue}
            busy={queueBusy}
            onMove={moveQueued}
            onToggleMode={toggleQueuedMode}
            onTake={takeQueued}
            onMergeFollowUps={mergeQueued}
            onDismissPending={dismissPending}
        />
        {takeBack && <div className="arkcode-agents-composer-confirm" role="alertdialog" aria-label="Replace composer draft">
            <span>The composer already contains content. Replace it with the queued message?</span>
            <div>
                <button type="button" className="arkcode-agents-secondary-button" disabled={queueBusy} onClick={() => setTakeBack(undefined)}>Cancel</button>
                <button type="button" className="arkcode-agents-secondary-button" disabled={queueBusy} onClick={() => void performTake(takeBack)}>Replace draft</button>
            </div>
        </div>}
        {attachments.length > 0 && <div className="arkcode-agents-composer-attachments" aria-label="Attachments">
            {attachments.map((attachment, index) => {
                const addLabel = `Add ${attachment.name} to the prompt`;
                return <div
                    className={`arkcode-agents-attachment ${isSupportedImage(attachment.mimeType) ? 'image' : 'file'}`}
                    key={attachment.id}
                    role="button"
                    tabIndex={0}
                    title={addLabel}
                    aria-label={addLabel}
                    onClick={event => {
                        // The trash button keeps its own action, so a click inside it never adds a chip.
                        if ((event.target as Element | null)?.closest('button')) return;
                        insertAttachmentChip(attachment.id);
                    }}
                    onKeyDown={event => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
                        event.preventDefault();
                        insertAttachmentChip(attachment.id);
                    }}
                >
                    <span className="arkcode-agents-attachment-number" aria-hidden="true">{index + 1}</span>
                    {attachment.preview
                        ? <img className="arkcode-agents-attachment-thumbnail" src={attachment.preview} alt={attachment.name} />
                        : <AgentsIcon name="file" size={16} />}
                    <span>
                        <strong>{attachment.name}</strong>
                        <small>{attachmentSizeLabel(attachment.size)}</small>
                    </span>
                    <button type="button" title={`Remove ${attachment.name}`} aria-label={`Remove ${attachment.name}`} onClick={event => {
                        event.stopPropagation();
                        removeAttachment(attachment.id);
                    }}>
                        <AgentsIcon name="trash" size={14} />
                    </button>
                </div>;
            })}
        </div>}
        {commandMatches.length > 0 && <div className="arkcode-agents-file-suggestions" role="listbox" aria-label="Commands and MCP servers">
            {commandMatches.map((item, index) => <button
                type="button"
                role="option"
                aria-selected={index === commandIndex}
                className={index === commandIndex ? 'active' : undefined}
                key={item.id}
                onMouseDown={event => {
                    event.preventDefault();
                    chooseCommand(item);
                }}
            >
                <AgentsIcon name={item.icon} size={14} />
                <span className="arkcode-agents-suggestion-text"><strong>{item.label}</strong><small>{item.detail}</small></span>
            </button>)}
        </div>}
        {fileMatches.length > 0 && <div className="arkcode-agents-file-suggestions" role="listbox" aria-label="Files">
            {fileMatches.map((entry, index) => <button
                type="button"
                role="option"
                aria-selected={index === fileIndex}
                className={index === fileIndex ? 'active' : undefined}
                key={entry.path}
                onMouseDown={event => {
                    event.preventDefault();
                    chooseFile(entry);
                }}
            >
                <AgentsIcon name="file" size={14} />
                <span>{entry.path}</span>
            </button>)}
        </div>}
        <div
            ref={attachEditor}
            className="arkcode-agents-composer-input"
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label="Message"
            aria-placeholder="Send message here"
            data-placeholder="Send message here"
            tabIndex={0}
            onInput={handleEditorInput}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => {
                composingRef.current = false;
                syncFromDom(false, 'type');
            }}
            onKeyDown={handleEditorKeyDown}
            onPaste={handleEditorPaste}
            onClick={handleEditorClick}
        />
        {chipMenu && <div
            ref={chipMenuRef}
            className="arkcode-agents-composer-chip-menu"
            role="menu"
            aria-label={chipMenu.kind === 'file' ? 'File reference actions' : chipMenu.kind === 'reference' ? 'Reference actions' : 'Attachment actions'}
            tabIndex={-1}
            style={{ left: chipMenu.left, top: chipMenu.top }}
            onKeyDown={event => {
                // Keys reach the menu only while the menu itself holds the focus; a focused item keeps its
                // native activation, so Enter cannot run an action twice.
                if (event.target !== chipMenuRef.current) return;
                if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setChipMenuIndex((menuIndex + 1) % menuItems.length);
                    return;
                }
                if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    setChipMenuIndex((menuIndex - 1 + menuItems.length) % menuItems.length);
                    return;
                }
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    activateChipMenuItem(chipMenu, menuItems[menuIndex].id);
                    return;
                }
                if (event.key === 'Escape') {
                    event.preventDefault();
                    setChipMenu(undefined);
                    editorRef.current?.focus();
                }
            }}
        >
            {menuItems.map((item, index) => <button
                type="button"
                role="menuitem"
                key={item.id}
                className={index === menuIndex ? 'active' : undefined}
                onMouseEnter={() => setChipMenuIndex(index)}
                onClick={() => activateChipMenuItem(chipMenu, item.id)}
            >
                <AgentsIcon name={item.icon} size={12} />
                <span>{item.label}</span>
            </button>)}
        </div>}
        <div className="arkcode-agents-composer-toolbar">
            <button type="button" className="arkcode-agents-attach-button" title="Add attachments or images" aria-label="Add attachments or images" onClick={() => fileInputRef.current?.click()}>
                <AgentsIcon name="paperclip" size={16} />
            </button>
            <input ref={fileInputRef} type="file" multiple hidden onChange={event => {
                addFiles(event.currentTarget.files);
                event.currentTarget.value = '';
                editorRef.current?.focus();
            }} />
            <div className="arkcode-agents-model-picker" ref={modelPickerRef}>
                <button
                    type="button"
                    className="arkcode-agents-model-trigger"
                    aria-label="Session model"
                    aria-haspopup="listbox"
                    aria-expanded={modelOpen}
                    title={modelValue || 'Select model'}
                    onClick={() => setModelOpen(open => !open)}
                >
                    <span>{selectedModel?.name || modelValue || 'Select model'}</span>
                    <AgentsIcon name="chevron-down" size={12} />
                </button>
                {modelOpen && <div className="arkcode-agents-model-popover">
                    <input
                        autoFocus
                        type="search"
                        value={modelQuery}
                        placeholder="Search models"
                        aria-label="Search models"
                        onChange={event => setModelQuery(event.target.value)}
                        onKeyDown={event => {
                            if (event.key === 'Enter') {
                                const first = modelGroups[0]?.[1][0];
                                if (first) {
                                    setModelOpen(false);
                                    setModelQuery('');
                                    void client.setModel(sessionId, first.provider, first.id).catch(() => undefined);
                                }
                            }
                        }}
                    />
                    <div className="arkcode-agents-model-list" role="listbox" aria-label="Models">
                        {modelValue && !models.some(option => `${option.provider}/${option.id}` === modelValue) && <button type="button" role="option" aria-selected className="active" onClick={() => setModelOpen(false)}>
                            <span>{modelValue}</span><small>Current session model</small>
                        </button>}
                        {modelGroups.map(([provider, options]) => <div className="arkcode-agents-model-group" key={provider}>
                            <div className="arkcode-agents-model-group-label">{provider}</div>
                            {options.map(model => <button
                                type="button"
                                role="option"
                                aria-selected={`${model.provider}/${model.id}` === modelValue}
                                className={`${model.provider}/${model.id}` === modelValue ? 'active' : undefined}
                                key={`${model.provider}/${model.id}`}
                                onClick={() => {
                                    setModelOpen(false);
                                    setModelQuery('');
                                    void client.setModel(sessionId, model.provider, model.id).catch(() => undefined);
                                }}
                            >
                                <span>{model.name || model.id}</span>
                                <small>{Math.round(model.contextWindow / 1000)}k context{model.reasoning ? ' · reasoning' : ''}</small>
                            </button>)}
                        </div>)}
                        {modelGroups.length === 0 && <div className="arkcode-agents-model-empty">No model matches this search.</div>}
                    </div>
                </div>}
            </div>
            <PopoverSelect
                className="arkcode-agents-thinking-select"
                ariaLabel="Session thinking level"
                value={snapshot?.thinkingLevel || ''}
                options={thinkingSelectOptions(snapshot?.thinkingLevel || '', thinkingLevels)}
                direction="up"
                onChange={value => {
                    void client.setThinkingLevel(sessionId, value).catch(() => undefined);
                }}
            />
            <span className="arkcode-agents-composer-hint">Enter to send · Shift+Enter for a new line · @ files · / skills · $ MCP</span>
            <span className="arkcode-agents-composer-actions">
                <button type="submit" className="arkcode-agents-send-button" title={active ? 'Send follow-up' : 'Send'} aria-label={active ? 'Send follow-up' : 'Send'} disabled={!canSend}>
                    <AgentsIcon name="arrow-up" size={16} />
                </button>
                <button type="button" className="arkcode-agents-stop-button" title="Stop" aria-label="Stop" disabled={!active} onClick={() => {
                    void client.abort(sessionId).catch(() => undefined);
                }}>
                    <AgentsIcon name="stop" size={16} />
                </button>
            </span>
        </div>
    </form>;
}
