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
    DRAFT_FORMAT_VERSION,
    attachmentMarkerText,
    insertSegmentsAt,
    mergeTextSegments,
    parseDraft,
    parseDraftEnvelope,
    promptText,
    referenceOrder,
    removeTextRange,
    segmentStartOffset,
    segmentsEqual,
    segmentsText,
    serializeDraft,
    splitSegmentsAt,
    totalTextLength
} = await import('../src/ui/conversation/composer-segments.ts');

const { createComposerHistory, recordComposerHistory, redoComposerHistory, undoComposerHistory } =
    await import('../src/ui/conversation/composer-history.ts');

const { referenceLocator, referenceMarkerText, referencesNoteText, stripReferencesSection } =
    await import('@arkcode/references');

function fileReference(overrides = {}) {
    return {
        id: 'ref-file',
        source: {
            kind: 'file',
            path: '/repo/src/foo.ts',
            displayPath: 'src/foo.ts',
            range: { start: { line: 9, column: 0 }, end: { line: 19, column: 4 } },
            blockId: 'block-1'
        },
        label: 'foo.ts:10-20',
        quote: 'const a = 1;\nconst b = 2;',
        truncated: false,
        createdAt: 1700000000001,
        ...overrides
    };
}

function conversationReference(overrides = {}) {
    return {
        id: 'ref-conversation',
        source: {
            kind: 'conversation',
            workspaceId: 'ws-1',
            sessionId: 'session-1',
            leafEntryId: 'leaf-1',
            messageIds: ['msg-1']
        },
        label: 'Message',
        quote: 'selected text',
        truncated: false,
        dirty: false,
        createdAt: 1700000000002,
        ...overrides
    };
}

describe('composer draft v3 with references', () => {
    test('round trips a reference segment with its Reference object', () => {
        assert.equal(DRAFT_FORMAT_VERSION, 3);
        const reference = fileReference();
        const segments = [
            { kind: 'text', text: 'Explain ' },
            { kind: 'reference', id: reference.id },
            { kind: 'text', text: ' please' }
        ];
        const raw = serializeDraft(segments, [reference]);
        const envelope = JSON.parse(raw);
        assert.equal(envelope.version, 3);
        assert.deepEqual(envelope.segments, segments);
        assert.deepEqual(envelope.references, [reference]);

        const parsed = parseDraftEnvelope(raw);
        assert.deepEqual(parsed.segments, segments);
        assert.deepEqual(parsed.references, [reference]);
        assert.deepEqual(parseDraft(raw), segments);
    });

    test('round trips conversation references with every source field', () => {
        const reference = conversationReference();
        const raw = serializeDraft([{ kind: 'reference', id: reference.id }], [reference]);
        assert.deepEqual(parseDraftEnvelope(raw), {
            segments: [{ kind: 'reference', id: reference.id }],
            references: [reference]
        });
    });

    test('serializeDraft omits unreferenced reference objects and follows draft order', () => {
        const used = fileReference({ id: 'used' });
        const second = conversationReference({ id: 'second' });
        const unused = conversationReference({ id: 'unused' });
        const raw = serializeDraft(
            [
                { kind: 'reference', id: second.id },
                { kind: 'text', text: ' ' },
                { kind: 'reference', id: used.id },
                { kind: 'reference', id: second.id }
            ],
            [used, unused, second]
        );
        const envelope = JSON.parse(raw);
        assert.deepEqual(envelope.references, [second, used]);
    });

    test('serializeDraft leaves out the references field when none is stored', () => {
        const unused = conversationReference({ id: 'unused' });
        const raw = serializeDraft([{ kind: 'text', text: 'plain' }], [unused]);
        assert.equal('references' in JSON.parse(raw), false);
        assert.equal(serializeDraft([]), '');
    });

    test('parseDraft still reads version 2 envelopes and legacy plain text', () => {
        const segments = [
            { kind: 'text', text: 'legacy ' },
            { kind: 'file', path: 'src/a.ts' },
            { kind: 'attachment', id: 'att-1' }
        ];
        const v2 = JSON.stringify({ version: 2, segments });
        assert.deepEqual(parseDraft(v2), segments);
        assert.deepEqual(parseDraftEnvelope(v2), { segments, references: [] });
        assert.deepEqual(parseDraft('plain text'), [{ kind: 'text', text: 'plain text' }]);
        assert.deepEqual(parseDraftEnvelope('plain text'), {
            segments: [{ kind: 'text', text: 'plain text' }],
            references: []
        });
        assert.deepEqual(parseDraft(''), []);
        assert.deepEqual(parseDraftEnvelope(null), { segments: [], references: [] });
    });

    test('parseDraftEnvelope drops reference segments whose reference is missing', () => {
        const present = fileReference({ id: 'present' });
        const raw = JSON.stringify({
            version: 3,
            segments: [
                { kind: 'text', text: 'a' },
                { kind: 'reference', id: 'missing' },
                { kind: 'text', text: 'b' },
                { kind: 'reference', id: present.id }
            ],
            references: [present]
        });
        assert.deepEqual(parseDraftEnvelope(raw), {
            segments: [
                { kind: 'text', text: 'ab' },
                { kind: 'reference', id: present.id }
            ],
            references: [present]
        });

        const empty = JSON.stringify({
            version: 3,
            segments: [
                { kind: 'text', text: 'a' },
                { kind: 'reference', id: 'missing' },
                { kind: 'text', text: 'b' }
            ]
        });
        assert.deepEqual(parseDraftEnvelope(empty), {
            segments: [{ kind: 'text', text: 'ab' }],
            references: []
        });
    });

    test('malformed envelopes fall back to plain text', () => {
        const malformedSegments = JSON.stringify({ version: 3, segments: [{ kind: 'bogus' }] });
        assert.deepEqual(parseDraftEnvelope(malformedSegments), {
            segments: [{ kind: 'text', text: malformedSegments }],
            references: []
        });
        const malformedReferences = JSON.stringify({
            version: 3,
            segments: [{ kind: 'text', text: 'x' }],
            references: [{ id: 'broken' }]
        });
        assert.deepEqual(parseDraftEnvelope(malformedReferences), {
            segments: [{ kind: 'text', text: malformedReferences }],
            references: []
        });
    });
});

describe('reference prompt text', () => {
    test('promptText emits inline markers in draft order and a trailing References section', () => {
        const first = fileReference({ id: 'ref-first' });
        const second = conversationReference({ id: 'ref-second' });
        const references = new Map([
            [first.id, first],
            [second.id, second]
        ]);
        const segments = [
            { kind: 'text', text: 'Check ' },
            { kind: 'reference', id: second.id },
            { kind: 'text', text: ' and ' },
            { kind: 'reference', id: first.id },
            { kind: 'text', text: ' and again ' },
            { kind: 'reference', id: second.id }
        ];
        const body =
            `Check ${referenceMarkerText({ number: 1, label: second.label })} and ` +
            `${referenceMarkerText({ number: 2, label: first.label })} and again ` +
            `${referenceMarkerText({ number: 1, label: second.label })}`;
        const note = referencesNoteText([
            { number: 1, reference: second },
            { number: 2, reference: first }
        ]);
        const prompt = promptText(segments, new Map(), references);
        assert.equal(prompt, `${body}\n\n${note}`);

        const stripped = stripReferencesSection(prompt);
        assert.equal(stripped.text.trim(), body);
        assert.deepEqual(stripped.entries, [
            { number: 1, locator: referenceLocator(second), quote: second.quote },
            { number: 2, locator: referenceLocator(first), quote: first.quote }
        ]);
    });

    test('promptText emits nothing for reference segments without a references map', () => {
        const segments = [
            { kind: 'text', text: 'a' },
            { kind: 'reference', id: 'ref-1' },
            { kind: 'text', text: 'b' }
        ];
        assert.equal(promptText(segments, new Map()), 'ab');
        assert.equal(promptText(segments, new Map(), new Map()), 'ab');
    });

    test('promptText keeps attachment markers and skips a missing reference in the note entries', () => {
        const reference = fileReference({ id: 'ref-1' });
        const markers = new Map([['att-1', { number: 1, name: 'shot.png' }]]);
        const references = new Map([[reference.id, reference]]);
        const segments = [
            { kind: 'text', text: 'see ' },
            { kind: 'attachment', id: 'att-1' },
            { kind: 'text', text: ' then ' },
            { kind: 'reference', id: 'missing' },
            { kind: 'reference', id: reference.id }
        ];
        const expected =
            `see ${attachmentMarkerText({ number: 1, name: 'shot.png' })} then ` +
            `${referenceMarkerText({ number: 2, label: reference.label })}\n\n` +
            referencesNoteText([{ number: 2, reference }]);
        assert.equal(promptText(segments, markers, references), expected);
    });
});

describe('reference segments in text offsets and edits', () => {
    test('segmentStartOffset and totalTextLength treat references as zero length', () => {
        const segments = [
            { kind: 'text', text: 'abc' },
            { kind: 'reference', id: 'r1' },
            { kind: 'text', text: 'de' },
            { kind: 'file', path: 'x.ts' },
            { kind: 'attachment', id: 'a1' },
            { kind: 'reference', id: 'r2' }
        ];
        assert.equal(totalTextLength(segments), 10);
        assert.deepEqual(
            [0, 1, 2, 3, 4, 5, 6].map(index => segmentStartOffset(segments, index)),
            [0, 3, 3, 5, 10, 10, 10]
        );
        assert.equal(segmentsText(segments), 'abcde@x.ts');
    });

    test('splitSegmentsAt resolves the side of a zero-length reference with bias', () => {
        const segments = [
            { kind: 'text', text: 'ab' },
            { kind: 'reference', id: 'r1' },
            { kind: 'text', text: 'cd' }
        ];
        assert.deepEqual(splitSegmentsAt(segments, 2, 'before'), {
            head: [{ kind: 'text', text: 'ab' }],
            tail: [{ kind: 'reference', id: 'r1' }, { kind: 'text', text: 'cd' }]
        });
        assert.deepEqual(splitSegmentsAt(segments, 2, 'after'), {
            head: [{ kind: 'text', text: 'ab' }, { kind: 'reference', id: 'r1' }],
            tail: [{ kind: 'text', text: 'cd' }]
        });
    });

    test('insertSegmentsAt places inserted segments according to the default after bias', () => {
        const segments = [
            { kind: 'text', text: 'ab' },
            { kind: 'reference', id: 'r1' },
            { kind: 'text', text: 'cd' }
        ];
        assert.deepEqual(insertSegmentsAt(segments, 2, [{ kind: 'file', path: 'new.ts' }]), [
            { kind: 'text', text: 'ab' },
            { kind: 'reference', id: 'r1' },
            { kind: 'file', path: 'new.ts' },
            { kind: 'text', text: 'cd' }
        ]);
        assert.deepEqual(insertSegmentsAt(segments, 2, [{ kind: 'file', path: 'new.ts' }], 'before'), [
            { kind: 'text', text: 'ab' },
            { kind: 'file', path: 'new.ts' },
            { kind: 'reference', id: 'r1' },
            { kind: 'text', text: 'cd' }
        ]);
    });

    test('removeTextRange drops a reference segment covered by the removed range', () => {
        const segments = [
            { kind: 'text', text: 'ab' },
            { kind: 'reference', id: 'r1' },
            { kind: 'text', text: 'cd' },
            { kind: 'reference', id: 'r2' },
            { kind: 'text', text: 'ef' }
        ];
        assert.deepEqual(removeTextRange(segments, 0, 3), [
            { kind: 'text', text: 'd' },
            { kind: 'reference', id: 'r2' },
            { kind: 'text', text: 'ef' }
        ]);
        assert.deepEqual(removeTextRange(segments, 3, 5), [
            { kind: 'text', text: 'ab' },
            { kind: 'reference', id: 'r1' },
            { kind: 'text', text: 'cf' }
        ]);
        assert.deepEqual(mergeTextSegments(segments), segments);
    });

    test('segmentsEqual distinguishes reference ids and referenceOrder returns distinct ids in order', () => {
        assert.equal(segmentsEqual([{ kind: 'reference', id: 'a' }], [{ kind: 'reference', id: 'b' }]), false);
        assert.equal(segmentsEqual([{ kind: 'reference', id: 'a' }], [{ kind: 'reference', id: 'a' }]), true);
        assert.equal(segmentsEqual([{ kind: 'attachment', id: 'a' }], [{ kind: 'reference', id: 'a' }]), false);
        assert.deepEqual(
            referenceOrder([
                { kind: 'reference', id: 'b' },
                { kind: 'text', text: 'x' },
                { kind: 'reference', id: 'a' },
                { kind: 'reference', id: 'b' },
                { kind: 'attachment', id: 'b' }
            ]),
            ['b', 'a']
        );
    });
});

describe('composer history clones reference segments', () => {
    test('create, record, undo and redo keep reference segments independent of caller arrays', () => {
        const initial = { segments: [{ kind: 'reference', id: 'r0' }], caret: 0 };
        const state = createComposerHistory(initial);
        initial.segments[0].id = 'mutated-initial';
        assert.deepEqual(state.entries[0].segments, [{ kind: 'reference', id: 'r0' }]);

        const next = {
            segments: [
                { kind: 'text', text: 'a' },
                { kind: 'reference', id: 'r1' }
            ],
            caret: 1
        };
        recordComposerHistory(state, next, 'other', 10);
        next.segments[1].id = 'mutated-next';
        assert.deepEqual(undoComposerHistory(state), {
            segments: [{ kind: 'reference', id: 'r0' }],
            caret: 0
        });
        const redone = redoComposerHistory(state);
        assert.deepEqual(redone.segments, [
            { kind: 'text', text: 'a' },
            { kind: 'reference', id: 'r1' }
        ]);
        redone.segments[1].id = 'mutated-redo';
        assert.equal(state.entries[1].segments[1].id, 'r1');
    });
});
