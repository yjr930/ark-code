/**
 * Transient hand-off for a reference opened from another view. The target conversation view reads
 * the pending quote after its messages rendered, applies a CSS Custom Highlight and clears the
 * entry, so the highlight survives a session switch without touching persisted state.
 */

export interface PendingReferenceHighlight {
    messageId?: string;
    quote: string;
}

const pendingHighlights = new Map<string, PendingReferenceHighlight>();

export function setPendingReferenceHighlight(sessionId: string, highlight: PendingReferenceHighlight): void {
    pendingHighlights.set(sessionId, highlight);
}

export function peekPendingReferenceHighlight(sessionId: string): PendingReferenceHighlight | undefined {
    return pendingHighlights.get(sessionId);
}

export function clearPendingReferenceHighlight(sessionId: string): void {
    pendingHighlights.delete(sessionId);
}
