/**
 * Undo and redo history of one composer draft.
 *
 * The composer owns the DOM of the editable input, and the browser history over that DOM cannot
 * follow rebuilds of the chips, so the composer keeps snapshots of the draft and the plain-text
 * caret on its own. This module holds the snapshot list and the rules that join repeated edits into
 * one undo step. It reads no DOM and no browser API, so Node checks can exercise it.
 */
import { serializeDraft, type ComposerSegment } from './composer-segments';

/** How an edit joins the history. Type and delete runs merge; other edits stand alone. */
export type ComposerHistoryKind = 'type' | 'delete' | 'other';

export interface ComposerHistorySnapshot {
    segments: ComposerSegment[];
    caret: number;
}

export interface ComposerHistoryState {
    entries: ComposerHistorySnapshot[];
    index: number;
    lastKind?: ComposerHistoryKind;
    lastTime: number;
}

export const COMPOSER_HISTORY_LIMIT = 200;
export const COMPOSER_HISTORY_MERGE_MS = 1000;

/** Copies a snapshot so a later mutation of the caller arrays cannot change the history. */
function cloneSnapshot(snapshot: ComposerHistorySnapshot): ComposerHistorySnapshot {
    const segments = snapshot.segments.map((segment): ComposerSegment => {
        if (segment.kind === 'text') return { kind: 'text', text: segment.text };
        if (segment.kind === 'file') return { kind: 'file', path: segment.path };
        if (segment.kind === 'reference') return { kind: 'reference', id: segment.id };
        return { kind: 'attachment', id: segment.id };
    });
    return { segments, caret: snapshot.caret };
}

/** Creates a history that holds one state and no undo step. */
export function createComposerHistory(snapshot: ComposerHistorySnapshot): ComposerHistoryState {
    return {
        entries: [cloneSnapshot(snapshot)],
        index: 0,
        lastTime: 0
    };
}

/** Drops every entry and starts again from the given state. */
export function resetComposerHistory(state: ComposerHistoryState, snapshot: ComposerHistorySnapshot): void {
    state.entries = [cloneSnapshot(snapshot)];
    state.index = 0;
    state.lastKind = undefined;
    state.lastTime = 0;
}

/**
 * Records a new state after an edit. A type or delete edit within COMPOSER_HISTORY_MERGE_MS of the
 * previous edit of the same kind replaces the current entry instead of adding one, so a typing run
 * undoes as one step. Any other edit, and any edit after a pause or another kind, adds an entry and
 * drops the redo entries. The entry count stays within COMPOSER_HISTORY_LIMIT by dropping the oldest.
 */
export function recordComposerHistory(
    state: ComposerHistoryState,
    snapshot: ComposerHistorySnapshot,
    kind: ComposerHistoryKind,
    now: number = Date.now()
): void {
    const current = state.entries[state.index];
    if (serializeDraft(snapshot.segments) === serializeDraft(current.segments)) {
        current.caret = snapshot.caret;
        return;
    }
    const merges =
        (kind === 'type' || kind === 'delete') &&
        state.lastKind === kind &&
        now - state.lastTime <= COMPOSER_HISTORY_MERGE_MS;
    if (merges) {
        state.entries[state.index] = cloneSnapshot(snapshot);
        state.lastKind = kind;
        state.lastTime = now;
        return;
    }
    state.entries.splice(state.index + 1);
    state.entries.push(cloneSnapshot(snapshot));
    state.index = state.entries.length - 1;
    if (state.entries.length > COMPOSER_HISTORY_LIMIT) {
        const excess = state.entries.length - COMPOSER_HISTORY_LIMIT;
        state.entries.splice(0, excess);
        state.index -= excess;
    }
    state.lastKind = kind;
    state.lastTime = now;
}

/**
 * Moves one entry back and returns the state to apply. The live caret, when given, is stored on the
 * entry being left so redo restores the same caret. Returns undefined when there is no earlier entry.
 */
export function undoComposerHistory(state: ComposerHistoryState, liveCaret?: number): ComposerHistorySnapshot | undefined {
    if (state.index <= 0) return undefined;
    if (liveCaret !== undefined) {
        state.entries[state.index].caret = liveCaret;
    }
    state.index -= 1;
    state.lastKind = undefined;
    state.lastTime = 0;
    return cloneSnapshot(state.entries[state.index]);
}

/** Moves one entry forward and returns the state to apply, or undefined when none. */
export function redoComposerHistory(state: ComposerHistoryState, liveCaret?: number): ComposerHistorySnapshot | undefined {
    if (state.index >= state.entries.length - 1) return undefined;
    if (liveCaret !== undefined) {
        state.entries[state.index].caret = liveCaret;
    }
    state.index += 1;
    state.lastKind = undefined;
    state.lastTime = 0;
    return cloneSnapshot(state.entries[state.index]);
}
