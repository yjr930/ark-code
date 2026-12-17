import {
    newReferenceId,
    referenceClipboardHtml,
    referenceClipboardPlainText,
    referenceLabel,
    truncateQuote,
    type ConversationReferenceSource,
    type Reference
} from '@arkcode/references';
import { collectRenderedText } from './rendered-text';

/** A quote built from the current selection together with the messages it came from. */
export interface ConversationQuoteCandidate {
    reference: Reference;
    messageIds: string[];
}

/** Clipboard flavours of one reference, shared by the chip and the message context menu. */
export function referenceClipboardContent(reference: Reference): { html: string; plain: string } {
    return {
        html: referenceClipboardHtml(reference),
        plain: referenceClipboardPlainText(reference)
    };
}

/**
 * Builds a conversation reference from the current window selection inside a transcript root. The
 * selection is split per message content element, so the quote keeps the message boundary and the
 * source lists the messages that contributed text.
 */
export function quoteFromSelection(
    root: HTMLElement,
    context: { workspaceId?: string; sessionId: string; leafEntryId?: string }
): Reference | undefined {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
    const range = selection.getRangeAt(0);
    if (range.collapsed) return undefined;
    if (!root.contains(range.commonAncestorContainer) && !range.intersectsNode(root)) return undefined;

    const articles = Array.from(root.querySelectorAll<HTMLElement>('[data-message-id]'));
    const messageIds: string[] = [];
    const slices: string[] = [];
    for (const article of articles) {
        const messageId = article.getAttribute('data-message-id') ?? '';
        if (!messageId) continue;
        if (!range.intersectsNode(article)) continue;
        const content = article.querySelector<HTMLElement>('.arkcode-agents-message-content') ?? article;
        const { segments } = collectRenderedText(content);
        let slice = '';
        for (const segment of segments) {
            const node = segment.node;
            if (!range.intersectsNode(node)) continue;
            // A text node is either fully inside the range or its own boundary container holds
            // the selection offset, because element boundary offsets fall between child nodes.
            let startOffset = 0;
            let endOffset = node.length;
            if (range.startContainer === node) startOffset = range.startOffset;
            if (range.endContainer === node) endOffset = range.endOffset;
            if (endOffset <= startOffset) continue;
            const value = node.nodeValue ?? '';
            slice += value.slice(startOffset, Math.min(endOffset, value.length));
        }
        const trimmed = slice.trim();
        if (!trimmed) continue;
        slices.push(trimmed);
        messageIds.push(messageId);
    }
    const joined = slices.join('\n\n');
    if (!joined) return undefined;
    const { quote, truncated } = truncateQuote(joined);
    const source: ConversationReferenceSource = {
        kind: 'conversation',
        ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
        sessionId: context.sessionId,
        ...(context.leafEntryId ? { leafEntryId: context.leafEntryId } : {}),
        messageIds
    };
    return {
        id: newReferenceId(),
        source,
        label: referenceLabel(source, quote),
        quote,
        truncated,
        createdAt: Date.now()
    };
}

/**
 * Writes the reference markup to the clipboard with the native copy command. The writer node sits
 * off screen and leaves the document after the command; the selection captured before the write is
 * restored, so the transcript keeps the range the menu was opened on.
 */
export async function writeReferenceClipboard(reference: Reference): Promise<boolean> {
    const { html, plain } = referenceClipboardContent(reference);
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;overflow:hidden;pointer-events:none;';
    const content = document.createElement('span');
    content.innerHTML = html;
    host.appendChild(content);
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const selection = window.getSelection();
    const savedRanges: Range[] = [];
    if (selection) {
        for (let index = 0; index < selection.rangeCount; index += 1) {
            savedRanges.push(selection.getRangeAt(index).cloneRange());
        }
    }
    document.body.appendChild(host);
    const writerRange = document.createRange();
    writerRange.selectNodeContents(content);
    selection?.removeAllRanges();
    selection?.addRange(writerRange);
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
    if (activeElement && activeElement.isConnected) {
        activeElement.focus();
    }
    if (selection) {
        selection.removeAllRanges();
        for (const saved of savedRanges) {
            selection.addRange(saved);
        }
    }
    return copied;
}
