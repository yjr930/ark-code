import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
    REFERENCE_CLIPBOARD_LIMIT,
    REFERENCE_CLIP_ATTRIBUTE,
    REFERENCE_CLIP_MARKER,
    REFERENCE_MESSAGE_LIMIT,
    REFERENCE_QUOTE_LIMIT,
    REFERENCES_HEADER,
    conversationLocator,
    decodeReferenceClipboard,
    encodeReferenceClipboard,
    fencedBlock,
    formatFileLocator,
    markerLabel,
    newReferenceId,
    parseConversationLink,
    parseFileLocator,
    parseReferenceLocator,
    referenceClipboardHtml,
    referenceClipboardPlainText,
    referenceClipboardSize,
    referenceLabel,
    referenceLocator,
    referenceMarkerPattern,
    referenceMarkerText,
    referenceNoteText,
    referencesNoteText,
    stripReferencesSection,
    truncateQuote
} from '../src/index.ts';

function conversationReference(overrides = {}) {
    return {
        id: 'ref-test',
        source: {
            kind: 'conversation',
            workspaceId: 'ws 1',
            sessionId: 'session/1',
            leafEntryId: 'leaf-1',
            messageIds: ['msg-1', 'msg-2']
        },
        label: 'Message',
        quote: 'hello',
        truncated: false,
        createdAt: 1700000000000,
        ...overrides
    };
}

function fileReference(overrides = {}) {
    return {
        id: 'ref-file',
        source: {
            kind: 'file',
            path: '/repo/src/app.ts',
            range: { start: { line: 2, column: 0 }, end: { line: 2, column: 4 } }
        },
        label: 'app.ts:3',
        quote: 'const value = 1;',
        truncated: false,
        createdAt: 1700000000001,
        ...overrides
    };
}

function encodeJson(value) {
    return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

describe('constants and ids', () => {
    test('exports the contract constants', () => {
        assert.equal(REFERENCE_QUOTE_LIMIT, 8000);
        assert.equal(REFERENCE_MESSAGE_LIMIT, 20);
        assert.equal(REFERENCE_CLIPBOARD_LIMIT, 128 * 1024);
        assert.equal(REFERENCE_CLIP_ATTRIBUTE, 'data-arkcode-composer-clip');
        assert.equal(REFERENCE_CLIP_MARKER, 'reference');
        assert.equal(REFERENCES_HEADER, 'References:');
    });

    test('newReferenceId has the ref prefix shape', () => {
        const id = newReferenceId();
        assert.match(id, /^ref-[a-z0-9]+-[a-z0-9]{0,6}$/);
    });
});

describe('truncateQuote', () => {
    test('keeps short text without trimming whitespace', () => {
        assert.deepEqual(truncateQuote('  hello  '), { quote: '  hello  ', truncated: false });
        const exact = 'a'.repeat(REFERENCE_QUOTE_LIMIT);
        assert.deepEqual(truncateQuote(exact), { quote: exact, truncated: false });
    });

    test('cuts long text to the limit and marks truncated', () => {
        const long = 'x'.repeat(REFERENCE_QUOTE_LIMIT + 10);
        const result = truncateQuote(long);
        assert.equal(result.quote.length, REFERENCE_QUOTE_LIMIT);
        assert.equal(result.truncated, true);
        assert.equal(result.quote, long.slice(0, REFERENCE_QUOTE_LIMIT));
    });
});

describe('referenceLabel', () => {
    test('uses the first non-empty trimmed conversation line', () => {
        assert.equal(referenceLabel(conversationReference().source, '\n   \n  First line  \nsecond'), 'First line');
    });

    test('truncates conversation labels longer than 24 characters', () => {
        const line = '123456789012345678901234567890';
        assert.equal(referenceLabel(conversationReference().source, line), `${line.slice(0, 24)}…`);
        assert.equal(referenceLabel(conversationReference().source, '123456789012345678901234'), '123456789012345678901234');
        assert.equal(referenceLabel(conversationReference().source, '1234567890123456789012345'), '123456789012345678901234…');
    });

    test('returns Message when the conversation quote is empty', () => {
        assert.equal(referenceLabel(conversationReference().source, ''), 'Message');
        assert.equal(referenceLabel(conversationReference().source, '\n  \n\t'), 'Message');
    });

    test('formats single and multi line file labels', () => {
        const source = fileReference().source;
        assert.equal(referenceLabel(source, ''), 'app.ts:3');
        assert.equal(referenceLabel({ ...source, displayPath: 'src\\nested\\app.ts' }, ''), 'app.ts:3');
        const multi = {
            ...source,
            range: { start: { line: 2, column: 0 }, end: { line: 5, column: 4 } }
        };
        assert.equal(referenceLabel(multi, ''), 'app.ts:3-6');
        const endAtColumnZero = {
            ...source,
            range: { start: { line: 2, column: 0 }, end: { line: 5, column: 0 } }
        };
        assert.equal(referenceLabel(endAtColumnZero, ''), 'app.ts:3-5');
    });
});

describe('conversation locators', () => {
    test('conversationLocator encodes workspace, session, message and leaf', () => {
        assert.equal(
            conversationLocator(conversationReference().source),
            'agent://workspace/ws%201/session/session%2F1?message=msg-1&leafEntryId=leaf-1'
        );
    });

    test('conversationLocator omits workspace, message and leaf when absent', () => {
        assert.equal(
            conversationLocator({ kind: 'conversation', sessionId: 's 1', messageIds: [] }),
            'agent://session/s%201'
        );
        assert.equal(
            conversationLocator({ kind: 'conversation', sessionId: 's', messageIds: ['m'] }),
            'agent://session/s?message=m'
        );
    });

    test('parseConversationLink accepts agent, arkcode and pi-ark links', () => {
        assert.deepEqual(parseConversationLink('agent://session/abc'), { sessionId: 'abc' });
        assert.deepEqual(
            parseConversationLink('arkcode://workspace/ws/session/s?message=m&leaf=leaf-id'),
            { workspaceId: 'ws', sessionId: 's', message: 'm', leafEntryId: 'leaf-id' }
        );
        assert.deepEqual(
            parseConversationLink('pi-ark://workspace/w/session/s/message/mid?leafEntryId=leaf'),
            { workspaceId: 'w', sessionId: 's', message: 'mid', leafEntryId: 'leaf' }
        );
        assert.deepEqual(
            parseConversationLink('agent://workspace/ws/session/s?leafEntryId=leaf'),
            { workspaceId: 'ws', sessionId: 's', leafEntryId: 'leaf' }
        );
    });

    test('parseConversationLink decodes malformed escapes safely', () => {
        assert.deepEqual(parseConversationLink('agent://session/%E0%A4%A'), { sessionId: '%E0%A4%A' });
    });

    test('parseConversationLink rejects other schemes and missing session ids', () => {
        assert.equal(parseConversationLink('https://example.com/session/x'), undefined);
        assert.equal(parseConversationLink('agent://workspace/ws'), undefined);
        assert.equal(parseConversationLink('agent://'), undefined);
        assert.equal(parseConversationLink(''), undefined);
    });
});

describe('file locators', () => {
    test('formatFileLocator and parseFileLocator round trip absolute and Windows paths', () => {
        const single = {
            kind: 'file',
            path: '/a/b/file.ts',
            range: { start: { line: 2, column: 0 }, end: { line: 2, column: 4 } }
        };
        assert.equal(formatFileLocator(single), '/a/b/file.ts:3');
        assert.deepEqual(parseFileLocator('/a/b/file.ts:3'), {
            path: '/a/b/file.ts',
            range: { start: { line: 2, column: 0 }, end: { line: 2, column: 0 } }
        });

        const windows = {
            kind: 'file',
            path: 'C:\\dir\\file.ts',
            range: { start: { line: 2, column: 0 }, end: { line: 9, column: 0 } }
        };
        assert.equal(formatFileLocator(windows), 'C:\\dir\\file.ts:3-9');
        const parsed = parseFileLocator('C:\\dir\\file.ts:3-9');
        assert.deepEqual(parsed, {
            path: 'C:\\dir\\file.ts',
            range: { start: { line: 2, column: 0 }, end: { line: 9, column: 0 } }
        });
        assert.equal(formatFileLocator({ ...windows, range: parsed.range }), 'C:\\dir\\file.ts:3-9');
    });

    test('parseFileLocator rejects malformed values', () => {
        assert.equal(parseFileLocator(':3'), undefined);
        assert.equal(parseFileLocator('/a.ts:0'), undefined);
        assert.equal(parseFileLocator('/a.ts:9-3'), undefined);
        assert.equal(parseFileLocator('/a.ts:0-3'), undefined);
        assert.equal(parseFileLocator('/a.ts'), undefined);
        assert.equal(parseFileLocator('/a.ts:-1'), undefined);
    });
});

describe('reference locators', () => {
    test('referenceLocator uses conversation or file formatting', () => {
        assert.equal(referenceLocator(conversationReference()), conversationLocator(conversationReference().source));
        assert.equal(
            referenceLocator(fileReference()),
            formatFileLocator(fileReference().source)
        );
    });

    test('parseReferenceLocator dispatches by scheme', () => {
        assert.deepEqual(parseReferenceLocator('agent://workspace/ws/session/s?message=m'), {
            kind: 'conversation',
            link: { workspaceId: 'ws', sessionId: 's', message: 'm' }
        });
        assert.deepEqual(parseReferenceLocator('/a/b.ts:3-4'), {
            kind: 'file',
            path: '/a/b.ts',
            range: { start: { line: 2, column: 0 }, end: { line: 4, column: 0 } }
        });
        assert.equal(parseReferenceLocator('https://example.com/x'), undefined);
        assert.equal(parseReferenceLocator('not a locator'), undefined);
    });
});

describe('markers', () => {
    test('markerLabel sanitises newlines and brackets and trims', () => {
        assert.equal(markerLabel('  a\nb\r\nc[d]  '), 'a b c(d)');
    });

    test('referenceMarkerText wraps the label', () => {
        assert.equal(referenceMarkerText({ number: 2, label: 'line[1]\nnext' }), '[Reference 2: line(1) next]');
    });

    test('referenceMarkerPattern matches markers', () => {
        const pattern = referenceMarkerPattern();
        assert.deepEqual([...'see [Reference 12: demo] here'.matchAll(pattern)].map(match => [match[1], match[2]]), [
            ['12', 'demo']
        ]);
    });
});

describe('fenced blocks and notes', () => {
    test('fencedBlock grows the fence beyond backtick runs and normalises newlines', () => {
        assert.equal(fencedBlock('plain\r\nline\rnext\n\n'), '```\nplain\nline\nnext\n```');
        assert.equal(fencedBlock('has ``` fence\n```'), '````\nhas ``` fence\n```\n````');
        assert.equal(fencedBlock(''), '```\n\n```');
    });

    test('referencesNoteText and stripReferencesSection round trip complex quotes', () => {
        const quotes = [
            'first quote',
            'contains ``` triple fence\n```\nstill quoted',
            'line one\n\nline three **bold**',
            '````four backticks```',
            '> quoted\n> more'
        ];
        const entries = quotes.map((quote, index) => ({
            number: index + 1,
            reference: conversationReference({ id: `ref-${index}`, quote, label: `label ${index}` })
        }));
        const note = referencesNoteText(entries);
        assert.ok(note.startsWith(REFERENCES_HEADER));
        const raw = `Answer body.\n\nMore text.\n\n${note}`;
        const stripped = stripReferencesSection(raw);
        assert.equal(stripped.text, 'Answer body.\n\nMore text.\n');
        assert.deepEqual(stripped.entries, entries.map(entry => ({
            number: entry.number,
            locator: referenceLocator(entry.reference),
            quote: entry.reference.quote
        })));
    });

    test('stripReferencesSection handles entries without a body and empty entries', () => {
        assert.equal(referencesNoteText([]), '');
        const note = referencesNoteText([{ number: 1, reference: fileReference() }]);
        const stripped = stripReferencesSection(note);
        assert.equal(stripped.text, '');
        assert.deepEqual(stripped.entries, [{
            number: 1,
            locator: formatFileLocator(fileReference().source),
            quote: fileReference().quote
        }]);
    });

    test('stripReferencesSection leaves text unchanged on missing or malformed sections', () => {
        assert.deepEqual(stripReferencesSection('plain answer'), { text: 'plain answer', entries: [] });
        assert.deepEqual(stripReferencesSection('answer\n\r\n'), { text: 'answer\n\r\n', entries: [] });
        const headerOnly = 'answer\nReferences:';
        assert.deepEqual(stripReferencesSection(headerOnly), { text: headerOnly, entries: [] });

        const malformed = 'answer\nReferences:\n\n[Reference x] locator\n```\nquote\n```';
        assert.deepEqual(stripReferencesSection(malformed), { text: malformed, entries: [] });

        const missingFence = 'answer\nReferences:\n\n[Reference 1] locator\nnot a fence';
        assert.deepEqual(stripReferencesSection(missingFence), { text: missingFence, entries: [] });

        const unclosed = 'answer\nReferences:\n\n[Reference 1] locator\n```\nquote';
        assert.deepEqual(stripReferencesSection(unclosed), { text: unclosed, entries: [] });
    });

    test('referenceNoteText formats note header and fenced quote', () => {
        const reference = fileReference();
        assert.equal(
            referenceNoteText(reference, 3),
            `[Reference 3] ${formatFileLocator(reference.source)}\n\`\`\`\n${reference.quote}\n\`\`\``
        );
    });
});

describe('clipboard', () => {
    test('referenceClipboardPlainText quotes lines above the locator', () => {
        const reference = conversationReference({ quote: 'one\ntwo' });
        assert.equal(
            referenceClipboardPlainText(reference),
            `> one\n> two\n${conversationLocator(reference.source)}`
        );
        const empty = conversationReference({ quote: '' });
        assert.equal(referenceClipboardPlainText(empty), conversationLocator(empty.source));
    });

    test('encodeReferenceClipboard and decodeReferenceClipboard round trip non-ASCII quotes', () => {
        const conversation = conversationReference({
            quote: '中文 “引用” <tag> & "ampersand"\nline two',
            dirty: true
        });
        const decodedConversation = decodeReferenceClipboard(encodeReferenceClipboard(conversation));
        assert.deepEqual(decodedConversation, conversation);

        const file = fileReference({
            source: {
                kind: 'file',
                path: 'C:\\dir\\file.ts',
                displayPath: 'dir/file.ts',
                range: { start: { line: 0, column: 0 }, end: { line: 3, column: 4 } },
                blockId: 'block-1'
            },
            quote: 'naïve café'
        });
        assert.deepEqual(decodeReferenceClipboard(encodeReferenceClipboard(file)), file);
    });

    test('decodeReferenceClipboard returns fresh objects only', () => {
        const reference = conversationReference();
        const decoded = decodeReferenceClipboard(encodeReferenceClipboard(reference));
        assert.notEqual(decoded, reference);
        assert.notEqual(decoded.source, reference.source);
        assert.notEqual(decoded.source.messageIds, reference.source.messageIds);
        assert.equal(decoded.dirty, undefined);
        assert.equal('dirty' in decoded, false);
    });

    test('decodeReferenceClipboard rejects invalid payloads', () => {
        const reference = conversationReference();
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 2, reference })), undefined);
        assert.equal(decodeReferenceClipboard(encodeJson({ reference })), undefined);
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1 })), undefined);
        assert.equal(decodeReferenceClipboard('%%% not base64 %%%'), undefined);
        assert.equal(decodeReferenceClipboard('not json'), undefined);

        const missingId = { ...reference };
        delete missingId.id;
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1, reference: missingId })), undefined);

        const badSource = conversationReference({ source: { kind: 'conversation', sessionId: '', messageIds: [] } });
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1, reference: badSource })), undefined);

        const badMessages = conversationReference({
            source: { kind: 'conversation', sessionId: 's', messageIds: ['ok', ''] }
        });
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1, reference: badMessages })), undefined);

        const oversized = conversationReference({ quote: 'x'.repeat(REFERENCE_QUOTE_LIMIT + 1) });
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1, reference: oversized })), undefined);

        const badRange = fileReference({
            source: {
                kind: 'file',
                path: '/a.ts',
                range: { start: { line: 3, column: 0 }, end: { line: 1, column: 0 } }
            }
        });
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1, reference: badRange })), undefined);

        const fractional = fileReference({
            source: {
                kind: 'file',
                path: '/a.ts',
                range: { start: { line: 1.5, column: 0 }, end: { line: 2, column: 0 } }
            }
        });
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1, reference: fractional })), undefined);

        const badDirty = conversationReference({ dirty: 'yes' });
        assert.equal(decodeReferenceClipboard(encodeJson({ v: 1, reference: badDirty })), undefined);
    });

    test('referenceClipboardHtml builds the span markup with escaped plain text', () => {
        const reference = conversationReference({ quote: 'a & <b>\n"c"' });
        const payload = encodeReferenceClipboard(reference);
        const html = referenceClipboardHtml(reference);
        assert.equal(
            html,
            `<span data-arkcode-composer-clip="reference" data-reference="${payload}">` +
                `&gt; a &amp; &lt;b&gt;\n&gt; &quot;c&quot;\n` +
                `agent://workspace/ws%201/session/session%2F1?message=msg-1&amp;leafEntryId=leaf-1</span>`
        );
        assert.equal(referenceClipboardSize(reference), payload.length);
    });
});
