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

const { userMessageParts, userMessageText } = await import('../src/ui/conversation/user-message-text.ts');
const { referencesNoteText } = await import('@arkcode/references');

function fileReference(overrides = {}) {
    return {
        id: 'ref-file',
        source: {
            kind: 'file',
            path: '/repo/src/foo.ts',
            displayPath: 'src/foo.ts',
            range: { start: { line: 9, column: 0 }, end: { line: 19, column: 4 } }
        },
        label: 'foo.ts:10-20',
        quote: 'const a = 1;\nconst b = 2;',
        truncated: false,
        createdAt: 1700000000001,
        ...overrides
    };
}

describe('user message reference parts', () => {
    test('strips notes and returns text, attachments and parts in order', () => {
        const reference = fileReference();
        const body = 'Compare [Reference 1: foo.ts:10-20] with the diff.';
        const raw =
            `${body}\n\n${referencesNoteText([{ number: 1, reference }])}\n\n` +
            'Attached files:\n- screenshot.png: /repo/attachments/screenshot.png\n' +
            '[Image: original 100x100, displayed at 50x50]';
        const parsed = userMessageParts(raw);
        assert.equal(parsed.text, 'Compare with the diff.');
        assert.deepEqual(parsed.attachments, [
            { name: 'screenshot.png', path: '/repo/attachments/screenshot.png' }
        ]);
        assert.deepEqual(parsed.parts, [
            { kind: 'text', text: 'Compare' },
            {
                kind: 'reference',
                number: 1,
                label: 'foo.ts:10-20',
                locator: '/repo/src/foo.ts:10-20',
                quote: 'const a = 1;\nconst b = 2;'
            },
            { kind: 'text', text: 'with the diff.' }
        ]);
        assert.deepEqual(userMessageText(raw), {
            text: 'Compare with the diff.',
            attachments: [{ name: 'screenshot.png', path: '/repo/attachments/screenshot.png' }]
        });
    });

    test('keeps a reference marker without a matching note as text', () => {
        const raw = 'Keep [Reference 1: missing] marker.';
        const parsed = userMessageParts(raw);
        assert.equal(parsed.text, raw);
        assert.deepEqual(parsed.parts, [{ kind: 'text', text: raw }]);
        assert.deepEqual(parsed.attachments, []);
    });

    test('keeps a malformed references section as text', () => {
        const raw = 'Answer [Reference 1: demo]\n\nReferences:\n\n[Reference 1] /repo/a.ts:1\nnot a fence';
        const parsed = userMessageParts(raw);
        assert.equal(parsed.text, raw);
        assert.deepEqual(parsed.parts, [{ kind: 'text', text: raw }]);
    });

    test('keeps existing attachment-only prompt parsing', () => {
        const raw = 'Look [Attachment 1: shot.png] here\n\nAttached files:\n- shot.png: /tmp/shot.png';
        const parsed = userMessageParts(raw);
        assert.equal(parsed.text, 'Look here');
        assert.deepEqual(parsed.attachments, [{ name: 'shot.png', path: '/tmp/shot.png' }]);
        assert.deepEqual(parsed.parts, [
            { kind: 'text', text: 'Look' },
            { kind: 'attachment', number: 1, name: 'shot.png' },
            { kind: 'text', text: 'here' }
        ]);

        const missing = userMessageParts('A [Attachment 2: gone.png] B');
        assert.equal(missing.text, 'A B');
        assert.deepEqual(missing.parts, [{ kind: 'text', text: 'A B' }]);
        assert.deepEqual(missing.attachments, []);
    });

    test('splits attachment and reference markers in one left-to-right pass', () => {
        const reference = fileReference();
        const body = 'First [Attachment 1: shot.png] then [Reference 1: foo.ts:10-20] done.';
        const raw =
            `${body}\n\n${referencesNoteText([{ number: 1, reference }])}\n\n` +
            'Attached files:\n- shot.png: /tmp/shot.png';
        const parsed = userMessageParts(raw);
        assert.equal(parsed.text, 'First then done.');
        assert.deepEqual(parsed.attachments, [{ name: 'shot.png', path: '/tmp/shot.png' }]);
        assert.deepEqual(parsed.parts, [
            { kind: 'text', text: 'First' },
            { kind: 'attachment', number: 1, name: 'shot.png' },
            { kind: 'text', text: 'then' },
            {
                kind: 'reference',
                number: 1,
                label: 'foo.ts:10-20',
                locator: '/repo/src/foo.ts:10-20',
                quote: 'const a = 1;\nconst b = 2;'
            },
            { kind: 'text', text: 'done.' }
        ]);
    });
});
