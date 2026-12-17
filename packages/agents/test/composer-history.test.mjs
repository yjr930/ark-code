import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, test } from 'node:test';

// The source modules use extensionless relative imports that the bundler resolves. Node needs the
// .ts suffix for the same specifiers, so this hook adds it before the test imports the module.
registerHooks({
    resolve(specifier, context, nextResolve) {
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[cm]?[jt]s$/.test(specifier)) {
            return nextResolve(`${specifier}.ts`, context);
        }
        return nextResolve(specifier, context);
    }
});

const {
    COMPOSER_HISTORY_LIMIT,
    COMPOSER_HISTORY_MERGE_MS,
    createComposerHistory,
    recordComposerHistory,
    redoComposerHistory,
    resetComposerHistory,
    undoComposerHistory
} = await import('../src/ui/conversation/composer-history.ts');

const snapshot = (text, caret = text.length) => ({
    segments: text ? [{ kind: 'text', text }] : [],
    caret
});

describe('composer history', () => {
    test('initial state has no undo step', () => {
        const state = createComposerHistory(snapshot('start'));
        assert.equal(undoComposerHistory(state), undefined);
        assert.equal(redoComposerHistory(state), undefined);
    });

    test('record then undo then redo round trips', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'type', 100);
        assert.deepEqual(undoComposerHistory(state), snapshot(''));
        assert.deepEqual(redoComposerHistory(state), snapshot('a'));
    });

    test('type run merges inside the merge window', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'type', 100);
        recordComposerHistory(state, snapshot('ab'), 'type', 100 + COMPOSER_HISTORY_MERGE_MS);
        recordComposerHistory(state, snapshot('abc'), 'type', 200);
        assert.equal(state.entries.length, 2);
        assert.equal(state.index, 1);
        assert.deepEqual(undoComposerHistory(state), snapshot(''));
        assert.equal(undoComposerHistory(state), undefined);
    });

    test('delete run merges inside the merge window', () => {
        const state = createComposerHistory(snapshot('abc'));
        recordComposerHistory(state, snapshot('ab'), 'delete', 100);
        recordComposerHistory(state, snapshot('a'), 'delete', 200);
        assert.equal(state.entries.length, 2);
        assert.deepEqual(undoComposerHistory(state), snapshot('abc'));
    });

    test('type run splits after the merge window', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'type', 100);
        recordComposerHistory(state, snapshot('ab'), 'type', 100 + COMPOSER_HISTORY_MERGE_MS + 1);
        assert.equal(state.entries.length, 3);
        assert.deepEqual(undoComposerHistory(state), snapshot('a'));
        assert.deepEqual(undoComposerHistory(state), snapshot(''));
    });

    test('type run splits by another kind', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'type', 100);
        recordComposerHistory(state, snapshot('ab'), 'delete', 150);
        recordComposerHistory(state, snapshot('abc'), 'type', 200);
        assert.equal(state.entries.length, 4);
        assert.deepEqual(undoComposerHistory(state), snapshot('ab'));
        assert.deepEqual(undoComposerHistory(state), snapshot('a'));
    });

    test('other edits never merge with each other or with typing', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'other', 100);
        recordComposerHistory(state, snapshot('ab'), 'other', 110);
        recordComposerHistory(state, snapshot('abc'), 'type', 120);
        recordComposerHistory(state, snapshot('abcd'), 'other', 130);
        assert.equal(state.entries.length, 5);
        assert.deepEqual(undoComposerHistory(state), snapshot('abc'));
        assert.deepEqual(undoComposerHistory(state), snapshot('ab'));
        assert.deepEqual(undoComposerHistory(state), snapshot('a'));
        assert.deepEqual(undoComposerHistory(state), snapshot(''));
    });

    test('a new edit after undo drops redo entries', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'type', 100);
        recordComposerHistory(state, snapshot('ab'), 'type', 2000);
        assert.deepEqual(undoComposerHistory(state), snapshot('a'));
        recordComposerHistory(state, snapshot('ax'), 'type', 3000);
        assert.equal(state.entries.length, 3);
        assert.equal(state.index, 2);
        assert.equal(redoComposerHistory(state), undefined);
        assert.deepEqual(undoComposerHistory(state), snapshot('a'));
    });

    test('live caret is stored on the entry being left and restored for redo', () => {
        const state = createComposerHistory(snapshot('', 0));
        recordComposerHistory(state, snapshot('abc', 3), 'type', 100);
        assert.deepEqual(undoComposerHistory(state, 2), snapshot('', 0));
        assert.deepEqual(redoComposerHistory(state, 0), snapshot('abc', 2));
        assert.deepEqual(undoComposerHistory(state, 1), snapshot('', 0));
        assert.deepEqual(redoComposerHistory(state), snapshot('abc', 1));
    });

    test('snapshots and returned entries are cloned', () => {
        const initial = snapshot('a');
        const state = createComposerHistory(initial);
        initial.segments[0].text = 'mutated initial';
        initial.segments.push({ kind: 'file', path: 'x.ts' });
        assert.deepEqual(state.entries[0], snapshot('a'));

        const next = {
            segments: [
                { kind: 'text', text: 'ab' },
                { kind: 'file', path: 'a.ts' },
                { kind: 'attachment', id: 'att-1' }
            ],
            caret: 2
        };
        recordComposerHistory(state, next, 'type', 100);
        next.segments[0].text = 'mutated next';
        next.segments.push({ kind: 'text', text: 'extra' });

        const undone = undoComposerHistory(state);
        assert.deepEqual(undone, snapshot('a'));
        undone.segments[0].text = 'mutated undo result';
        undone.segments.push({ kind: 'text', text: 'extra' });
        assert.deepEqual(state.entries[0], snapshot('a'));

        const redone = redoComposerHistory(state);
        assert.equal(redone.segments.length, 3);
        assert.equal(redone.segments[0].text, 'ab');
        redone.segments[0].text = 'mutated redo result';
        assert.equal(state.entries[1].segments[0].text, 'ab');

        resetComposerHistory(state, next);
        next.segments[0].text = 'mutated reset';
        assert.equal(state.entries[0].segments[0].text, 'mutated next');
    });

    test('a record with equal serialized draft only updates the caret', () => {
        const state = createComposerHistory(snapshot('a', 1));
        const beforeEntries = state.entries.length;
        recordComposerHistory(state, snapshot('a', 0), 'other', 100);
        assert.equal(state.entries.length, beforeEntries);
        assert.equal(state.index, 0);
        assert.equal(state.entries[0].caret, 0);
        assert.equal(state.lastKind, undefined);
    });

    test('history trims the oldest entries beyond the limit', () => {
        const state = createComposerHistory(snapshot('0'));
        for (let index = 1; index <= COMPOSER_HISTORY_LIMIT; index += 1) {
            recordComposerHistory(state, snapshot(String(index)), 'other', index * 10);
        }
        assert.equal(state.entries.length, COMPOSER_HISTORY_LIMIT);
        assert.equal(state.index, COMPOSER_HISTORY_LIMIT - 1);
        assert.equal(state.entries[0].segments[0].text, '1');
        assert.equal(state.entries[state.index].segments[0].text, String(COMPOSER_HISTORY_LIMIT));
        let steps = 0;
        while (undoComposerHistory(state) !== undefined) steps += 1;
        assert.equal(steps, COMPOSER_HISTORY_LIMIT - 1);
        assert.equal(state.entries[state.index].segments[0].text, '1');
    });

    test('reset replaces every entry and clears merge state', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'type', 100);
        recordComposerHistory(state, snapshot('ab'), 'type', 200);
        resetComposerHistory(state, snapshot('fresh', 5));
        assert.equal(state.entries.length, 1);
        assert.equal(state.index, 0);
        assert.equal(state.lastKind, undefined);
        assert.deepEqual(state.entries[0], snapshot('fresh', 5));
        assert.equal(undoComposerHistory(state), undefined);
        recordComposerHistory(state, snapshot('fresh!', 6), 'type', 300);
        assert.equal(state.entries.length, 2);
    });

    test('undo clears merge state so the next typing starts a new step', () => {
        const state = createComposerHistory(snapshot(''));
        recordComposerHistory(state, snapshot('a'), 'type', 100);
        recordComposerHistory(state, snapshot('ab'), 'type', 200);
        undoComposerHistory(state);
        recordComposerHistory(state, snapshot('ax'), 'type', 250);
        assert.equal(state.entries.length, 2);
        assert.deepEqual(undoComposerHistory(state), snapshot(''));
    });
});
