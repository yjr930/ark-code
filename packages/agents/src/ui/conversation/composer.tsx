import * as React from '@theia/core/shared/react';
import type { AgentMessage, AgentSnapshot, ExtensionsResponse, FileSearchEntry, QueuedMessage, SessionInfo, SessionModelOption, SkillsResponse } from '../../common/agents-types';
import { AgentsClientStore, useAgentsSession } from '../client/agents-client';
import { AgentsIcon, type AgentsIconName } from '../icons';
import { readStored, useAgentsUi, writeStored } from '../platform';
import { appendAttachments, attachmentSizeLabel, encodeAttachment, isSupportedImage, revokeAttachmentPreview, type PendingAttachment } from './attachments';
import { registerComposerEditingTarget } from './composer-editing';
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
    parseDraft,
    textSegmentPosition,
    totalTextLength,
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

/** Lists the composer reads for `/` and `$` suggestions; `/reload` empties it. */
interface ComposerSuggestionCache {
    skills?: SkillsResponse;
    extensions?: ExtensionsResponse;
}

/** The chip and the actions that its menu offers. */
interface ChipMenuState {
    kind: 'file' | 'attachment';
    path?: string;
    attachmentId?: string;
    name?: string;
    segmentIndex: number;
    /** Preferred top-left corner of the menu, before it is kept inside the viewport. */
    left: number;
    top: number;
    /** Top edge of the chip, so the menu can flip above it. */
    anchorTop: number;
}

interface ChipMenuItem {
    id: 'open' | 'copy' | 'remove';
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

function createChipBase(kind: 'file' | 'attachment'): HTMLElement {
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
    const mentionRef = React.useRef<{ start: number }>();
    const commandRef = React.useRef<{ start: number }>();
    const searchTimerRef = React.useRef<number>();
    const commandTimerRef = React.useRef<number>();
    const searchSequenceRef = React.useRef(0);
    const commandSequenceRef = React.useRef(0);
    const editorRef = React.useRef<HTMLDivElement | null>(null);
    const [editorElement, setEditorElement] = React.useState<HTMLDivElement | null>(null);
    const pendingCaretRef = React.useRef<number>();
    const composingRef = React.useRef(false);
    const fileInputRef = React.useRef<HTMLInputElement>(null);
    const submittingRef = React.useRef<string>();
    const sessionRef = React.useRef(sessionId);
    sessionRef.current = sessionId;
    const segmentsRef = React.useRef<ComposerSegment[]>(segments);
    segmentsRef.current = segments;
    const attachmentsRef = React.useRef<PendingAttachment[]>(attachments);
    attachmentsRef.current = attachments;
    const suggestionCacheRef = React.useRef<ComposerSuggestionCache>({});
    // Reads the attachment handler of the latest render, because the registry outlives a render.
    const addFilesRef = React.useRef<(files: FileList | readonly File[] | null) => void>(() => undefined);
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
     */
    const applySegments = (next: readonly ComposerSegment[], caret?: number): void => {
        const merged = mergeTextSegments(next);
        segmentsRef.current = merged;
        setSegments(merged);
        pendingCaretRef.current = caret;
        window.clearTimeout(searchTimerRef.current);
        window.clearTimeout(commandTimerRef.current);
        searchSequenceRef.current += 1;
        commandSequenceRef.current += 1;
        mentionRef.current = undefined;
        commandRef.current = undefined;
        setFileMatches([]);
        setCommandMatches([]);
        setRevision(value => value + 1);
    };

    const applyAttachments = (next: PendingAttachment[]): void => {
        attachmentsRef.current = next;
        setAttachments(next);
    };

    /** The attachment payload, in the order of the attachment chips that the draft holds. */
    const attachmentPayload = (content: readonly ComposerSegment[]): PendingAttachment[] => {
        const byId = new Map(attachmentsRef.current.map(attachment => [attachment.id, attachment]));
        return attachmentOrder(content)
            .map(id => byId.get(id))
            .filter((attachment): attachment is PendingAttachment => Boolean(attachment));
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
        let number = 0;
        for (const segment of content) {
            if (segment.kind === 'text') {
                fragment.appendChild(document.createTextNode(segment.text));
                continue;
            }
            if (segment.kind === 'file') {
                fragment.appendChild(createFileChip(segment.path));
                continue;
            }
            number += 1;
            fragment.appendChild(createAttachmentChip(segment.id, attachmentsRef.current.find(item => item.id === segment.id), number));
        }
        editor.replaceChildren(fragment);
    };

    React.useEffect(() => {
        let cancelled = false;
        for (const attachment of attachmentsRef.current) revokeAttachmentPreview(attachment.preview);
        applySegments([]);
        applyAttachments([]);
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
            // Stored drafts keep text and file references. Attachments live only in this session, so a
            // draft from an earlier mount has no file object behind its attachment chips.
            applySegments(parseDraft(value).filter(segment => segment.kind !== 'attachment'));
            setLoadedKey(key);
        });
        return () => {
            cancelled = true;
        };
    }, [key, platform]);

    React.useEffect(() => {
        if (loadedKey !== key) return;
        const timer = setTimeout(() => void writeStored(platform, key, serializeDraft(segments)), 250);
        return () => clearTimeout(timer);
    }, [segments, key, loadedKey, platform]);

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
        renderEditorContent();
        const editor = editorRef.current;
        // The pending caret belongs to the draft that was just rendered, so it leaves with that render.
        const pendingCaret = pendingCaretRef.current;
        pendingCaretRef.current = undefined;
        if (!editor) return;
        if (pendingCaret !== undefined) setCaretPlainOffset(editor, pendingCaret);
        resizeEditor(editor);
    }, [revision, editorElement]);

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
            addFiles: files => addFilesRef.current(files)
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
    const syncFromDom = (clearEmptyPlaceholder = false): void => {
        const editor = editorRef.current;
        if (!editor) return;
        const next = readSegmentsFromDom(editor);
        segmentsRef.current = next;
        setSegments(next);
        // A chip that left the DOM by a native edit (a selection cut or a drop) takes its attachment with
        // it, so the pending list never holds a file that the draft no longer references.
        const held = new Set(attachmentOrder(next));
        const dropped = attachmentsRef.current.filter(attachment => !held.has(attachment.id));
        if (dropped.length > 0) {
            for (const attachment of dropped) revokeAttachmentPreview(attachment.preview);
            applyAttachments(attachmentsRef.current.filter(attachment => held.has(attachment.id)));
        }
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
        applySegments(next, afterChip + 1);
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
        applySegments(replaceTextRange(segmentsRef.current, start, caret, insertion), start + insertion.length);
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
    const canSend = !busy && !props.disabled && Boolean(segmentsText(segments).trim() || attachments.length > 0);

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
        if (serializeDraft(segmentsRef.current) === submitted) {
            applySegments([]);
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
        const placeholderId = active && !text.startsWith('/') ? nextPendingId() : undefined;
        const matchText = text || 'Review the attached files.';
        if (placeholderId) {
            // The queue can already hold items with the same text, so the row waits for one more
            // matching item than those.
            const authoritative = queue.filter(item => item.mode === 'followUp' && queuedTextMatches(item.text, matchText)).length;
            const local = pendingQueue.filter(item => item.status === 'scheduling'
                && normalizeQueuedText(item.matchText) === normalizeQueuedText(matchText)).length;
            setPendingQueue(current => [...current, {
                id: placeholderId,
                text: text || `Attachments: ${submittedAttachments.map(attachment => attachment.name).join(', ')}`,
                matchText: normalizeQueuedText(matchText),
                expectedMatchCount: authoritative + local + 1,
                createdAt: Date.now(),
                status: 'scheduling'
            }]);
        }
        const submittedSerialized = serializeDraft(submittedDraft);
        const submittedIds = submittedAttachments.map(attachment => attachment.id);
        try {
            const encoded = await Promise.all(submittedAttachments.map(encodeAttachment));
            // Clears the accepted draft in the same step that hands it to the client, because the client
            // reports completion only after the whole run finishes. The comparison reads the live draft,
            // so text typed after pressing Enter survives, and the clear does not read the session id,
            // which can change while the prompt is in flight.
            if (serializeDraft(segmentsRef.current) === submittedSerialized) {
                // A remount, a session switch or an app switch reads the stored draft, so the accepted
                // text leaves storage together with the field instead of waiting for the debounce.
                applySegments([]);
                void writeStored(platform, key, '');
            }
            applyAttachments(attachmentsRef.current.filter(attachment => !submittedIds.includes(attachment.id)));
            editorRef.current?.focus();
            props.onSend?.();
            await client.prompt(sessionId, {
                text: segmentsText(submittedDraft).trim() || undefined,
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
                if (segmentsRef.current.length === 0) applySegments(submittedDraft, totalTextLength(submittedDraft));
                if (attachmentsRef.current.length === 0) applyAttachments([...submittedAttachments]);
            }
        }
    };

    const submit = async () => {
        if (submittingRef.current === sessionId || busy) return;
        const submittedSegments = segmentsRef.current;
        const text = segmentsText(submittedSegments).trim();
        const submittedAttachments = attachmentPayload(submittedSegments);
        if (!text && submittedAttachments.length === 0) return;
        setChipMenu(undefined);
        submittingRef.current = sessionId;
        setBusy(true);
        try {
            // Command handlers run before the prompt path, as in the Web composer.
            if (submittedAttachments.length === 0) {
                const reloadArgs = reloadCommandArguments(text);
                if (reloadArgs !== null) {
                    await runReload(reloadArgs, serializeDraft(submittedSegments));
                    return;
                }
                const autonameArgs = autonameCommandArguments(text);
                if (autonameArgs !== null) {
                    await runAutoname(autonameArgs, serializeDraft(submittedSegments));
                    return;
                }
                const compactInstructions = compactCommandInstructions(text);
                if (compactInstructions !== null) {
                    await runCompact(compactInstructions, serializeDraft(submittedSegments));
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
        ), offset);
    };
    addFilesRef.current = addFiles;

    const removeAttachment = (id: string): void => {
        const removed = attachmentsRef.current.find(attachment => attachment.id === id);
        revokeAttachmentPreview(removed?.preview);
        applyAttachments(attachmentsRef.current.filter(attachment => attachment.id !== id));
        const content = segmentsRef.current;
        const index = content.findIndex(segment => segment.kind === 'attachment' && segment.id === id);
        if (index >= 0) applySegments(removeSegmentAt(content, index), segmentStartOffset(content, index));
        setChipMenu(undefined);
        editorRef.current?.focus();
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
        if (chip.dataset.segment === 'attachment' && chip.dataset.attachmentId) {
            removeAttachment(chip.dataset.attachmentId);
            return;
        }
        const content = segmentsRef.current;
        const index = segmentIndexForChip(content, chip);
        if (index < 0) return;
        applySegments(removeSegmentAt(content, index), segmentStartOffset(content, index));
        setChipMenu(undefined);
        editorRef.current?.focus();
    };

    const openChipMenu = (chip: HTMLElement): void => {
        const rect = chip.getBoundingClientRect();
        setChipMenu({
            kind: chip.dataset.segment === 'attachment' ? 'attachment' : 'file',
            path: chip.dataset.path,
            attachmentId: chip.dataset.attachmentId,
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
            { id: 'copy', label: 'Copy path', icon: 'copy' },
            { id: 'remove', label: 'Remove', icon: 'trash' }
        ]
        : [
            { id: 'copy', label: 'Copy name', icon: 'copy' },
            { id: 'remove', label: 'Remove', icon: 'trash' }
        ];

    const activateChipMenuItem = (menu: ChipMenuState, action: ChipMenuItem['id']): void => {
        if (action === 'open') {
            setChipMenu(undefined);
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
            const value = menu.kind === 'file' ? menu.path : menu.name;
            if (value) void platform.copyText(value).catch(() => undefined);
            editorRef.current?.focus();
            return;
        }
        if (menu.kind === 'attachment' && menu.attachmentId) {
            removeAttachment(menu.attachmentId);
            return;
        }
        const content = segmentsRef.current;
        if (menu.segmentIndex >= 0 && menu.segmentIndex < content.length) {
            applySegments(removeSegmentAt(content, menu.segmentIndex), segmentStartOffset(content, menu.segmentIndex));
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
            const inserted = document.execCommand('insertText', false, '\n');
            if (!inserted) insertPlainText('\n');
            syncFromDom();
        }
    };

    const handleEditorInput = (event: React.FormEvent<HTMLDivElement>): void => {
        // The DOM is the source of truth while the user types; composition writes state once at its end.
        if (composingRef.current || (event.nativeEvent as InputEvent).isComposing) return;
        const inputType = (event.nativeEvent as InputEvent).inputType || '';
        syncFromDom(inputType.startsWith('delete'));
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
        // Pasted content lands as plain text, so rich HTML never reaches the draft.
        event.preventDefault();
        const text = data.getData('text/plain').replace(/\r\n?/g, '\n');
        if (!text) return;
        const inserted = document.execCommand('insertText', false, text);
        if (!inserted) insertPlainText(text);
        syncFromDom();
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
                applySegments([{ kind: 'text', text: taken.text }], taken.text.length);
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
        if (segmentsText(segmentsRef.current).trim() || attachments.length > 0) {
            setTakeBack(item);
            return;
        }
        void performTake(item);
    };

    const menuItems = chipMenu ? chipMenuItems(chipMenu) : [];
    const menuIndex = Math.max(0, Math.min(chipMenuIndex, menuItems.length - 1));
    // The strip reads the attachment order of the draft, so its numbers match the chips above.
    const stripAttachments = attachmentPayload(segments);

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
        {stripAttachments.length > 0 && <div className="arkcode-agents-composer-attachments" aria-label="Attachments">
            {stripAttachments.map((attachment, index) => <div className={`arkcode-agents-attachment ${isSupportedImage(attachment.mimeType) ? 'image' : 'file'}`} key={attachment.id}>
                <span className="arkcode-agents-attachment-number" aria-hidden="true">{index + 1}</span>
                {attachment.preview
                    ? <img className="arkcode-agents-attachment-thumbnail" src={attachment.preview} alt={attachment.name} />
                    : <AgentsIcon name="file" size={16} />}
                <span>
                    <strong>{attachment.name}</strong>
                    <small>{attachmentSizeLabel(attachment.size)}</small>
                </span>
                <button type="button" title={`Remove ${attachment.name}`} aria-label={`Remove ${attachment.name}`} onClick={() => removeAttachment(attachment.id)}>
                    <AgentsIcon name="trash" size={14} />
                </button>
            </div>)}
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
                syncFromDom();
            }}
            onKeyDown={handleEditorKeyDown}
            onPaste={handleEditorPaste}
            onClick={handleEditorClick}
        />
        {chipMenu && <div
            ref={chipMenuRef}
            className="arkcode-agents-composer-chip-menu"
            role="menu"
            aria-label={chipMenu.kind === 'file' ? 'File reference actions' : 'Attachment actions'}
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
                <AgentsIcon name={item.icon} size={14} />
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
            <label className="arkcode-agents-runtime-select arkcode-agents-thinking-select">
                <span className="arkcode-agents-sr-only">Session thinking level</span>
                <select
                    value={snapshot?.thinkingLevel || ''}
                    aria-label="Session thinking level"
                    onChange={event => {
                        void client.setThinkingLevel(sessionId, event.currentTarget.value).catch(() => undefined);
                    }}
                >
                    {!snapshot?.thinkingLevel && <option value="">Default</option>}
                    {snapshot?.thinkingLevel && !thinkingLevels.includes(snapshot.thinkingLevel) && <option value={snapshot.thinkingLevel}>{snapshot.thinkingLevel}</option>}
                    {thinkingLevels.map(level => <option value={level} key={level}>{level}</option>)}
                </select>
            </label>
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
