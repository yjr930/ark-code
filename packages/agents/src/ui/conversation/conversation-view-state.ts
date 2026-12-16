export interface ConversationViewState {
    disclosures: Record<string, boolean>;
    scrollTop: number;
    follow: boolean;
    subagentOpen: boolean;
}

/** Maximum number of sessions kept in the in-memory view state store. */
export const conversationViewStateCapacity = 100;

const viewStates = new Map<string, ConversationViewState>();

function defaults(): ConversationViewState {
    return { disclosures: {}, scrollTop: 0, follow: true, subagentOpen: false };
}

function clone(state: ConversationViewState): ConversationViewState {
    return {
        disclosures: { ...state.disclosures },
        scrollTop: state.scrollTop,
        follow: state.follow,
        subagentOpen: state.subagentOpen
    };
}

function touch(sessionId: string, state: ConversationViewState): void {
    viewStates.delete(sessionId);
    viewStates.set(sessionId, state);
    while (viewStates.size > conversationViewStateCapacity) {
        const oldest = viewStates.keys().next().value;
        if (oldest === undefined) break;
        viewStates.delete(oldest);
    }
}

/** Reads the saved view state of a session and marks it as most recently used. */
export function readConversationViewState(sessionId: string): ConversationViewState | undefined {
    const state = viewStates.get(sessionId);
    if (!state) return undefined;
    touch(sessionId, state);
    return clone(state);
}

/** Merges a partial view state into the saved state of a session and marks it as most recently used. */
export function writeConversationViewState(sessionId: string, patch: Partial<ConversationViewState>): void {
    const current = viewStates.get(sessionId) ?? defaults();
    const next: ConversationViewState = {
        disclosures: patch.disclosures !== undefined ? { ...patch.disclosures } : { ...current.disclosures },
        scrollTop: patch.scrollTop !== undefined ? patch.scrollTop : current.scrollTop,
        follow: patch.follow !== undefined ? patch.follow : current.follow,
        subagentOpen: patch.subagentOpen !== undefined ? patch.subagentOpen : current.subagentOpen
    };
    touch(sessionId, next);
}
