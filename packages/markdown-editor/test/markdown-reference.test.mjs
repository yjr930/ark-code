import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
    blockAtOffset,
    findQuoteRange,
    normalizeMarkdownText,
    offsetAtPosition,
    positionAtOffset
} from '../src/browser/markdown-reference.ts';

function assertMapConsistent(source, normalized) {
    assert.equal(normalized.map.length, normalized.text.length);
    let previous = -1;
    for (let index = 0; index < normalized.text.length; index += 1) {
        const mapped = normalized.map[index];
        assert.equal(Number.isInteger(mapped), true);
        assert.ok(mapped > previous, `map must increase at index ${index}`);
        assert.ok(mapped < source.length, `map must stay inside source at index ${index}`);
        const char = normalized.text[index];
        if (char === ' ') {
            assert.match(source[mapped], /\s/);
        } else {
            assert.equal(source[mapped], char, `source char mismatch at index ${index}`);
        }
        previous = mapped;
    }
}

describe('normalizeMarkdownText', () => {
    test('keeps plain text and maps collapsed whitespace', () => {
        const source = '  Hello   world  \n';
        const normalized = normalizeMarkdownText(source);
        assert.equal(normalized.text, 'Hello world');
        assert.deepEqual(normalized.map, [2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14]);
        assertMapConsistent(source, normalized);
    });

    test('drops bold and emphasis markers', () => {
        const source = '**bold** text';
        const normalized = normalizeMarkdownText(source);
        assert.equal(normalized.text, 'bold text');
        assert.deepEqual(normalized.map, [2, 3, 4, 5, 8, 9, 10, 11, 12]);
        assertMapConsistent(source, normalized);
    });

    test('drops code span backticks', () => {
        const source = 'Use `code` here';
        const normalized = normalizeMarkdownText(source);
        assert.equal(normalized.text, 'Use code here');
        assert.deepEqual(normalized.map, [0, 1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 14]);
        assertMapConsistent(source, normalized);
    });

    test('keeps link text and maps every character to the source', () => {
        const source = '[link *text*](https://example.com) here';
        const normalized = normalizeMarkdownText(source);
        assert.equal(normalized.text, '[link text](https://example.com) here');
        assertMapConsistent(source, normalized);
    });

    test('drops # and > only at line starts', () => {
        const source = '# Heading\n> quoted line\nnot # here';
        const normalized = normalizeMarkdownText(source);
        assert.equal(normalized.text, 'Heading quoted line not # here');
        assertMapConsistent(source, normalized);
        const hashIndex = normalized.text.indexOf('#');
        assert.equal(source[normalized.map[hashIndex]], '#');
        assert.equal(normalized.map[hashIndex], source.indexOf('#', source.indexOf('not')));
    });

    test('collapses mixed whitespace runs to one space', () => {
        const source = 'alpha \t\n  beta\n\n gamma';
        const normalized = normalizeMarkdownText(source);
        assert.equal(normalized.text, 'alpha beta gamma');
        assertMapConsistent(source, normalized);
    });

    test('drops backslash escapes and keeps the escaped character', () => {
        const source = '\\*not italic\\*';
        const normalized = normalizeMarkdownText(source);
        assert.equal(normalized.text, '*not italic*');
        assert.deepEqual(normalized.map, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13]);
        assertMapConsistent(source, normalized);
    });
});

describe('findQuoteRange', () => {
    test('finds a quote inside a heading with emphasis markers', () => {
        const source = '# Hello *world*\n';
        const block = { from: 0, to: source.length };
        const range = findQuoteRange(source, block, 'Hello world');
        assert.deepEqual(range, { from: 2, to: 14 });
        assert.equal(source.slice(range.from, range.to), 'Hello *world');
    });

    test('finds a quote inside a paragraph with a link', () => {
        const source = 'See [the *docs*](https://example.com) now.\n';
        const block = { from: 0, to: source.length };
        const range = findQuoteRange(source, block, 'the docs');
        assert.ok(range);
        assert.equal(range.from, 5);
        assert.equal(source.slice(range.from, range.to), 'the *docs');
    });

    test('falls back to the first 40 normalized characters', () => {
        const source = 'The quick brown fox jumps over the lazy dog and keeps running.';
        const block = { from: 0, to: source.length };
        const quote = source.slice(0, 40) + ' tail that does not exist';
        const range = findQuoteRange(source, block, quote);
        assert.ok(range);
        assert.equal(source.slice(range.from, range.to), source.slice(0, 40));
    });

    test('returns undefined when the quote does not match', () => {
        const source = 'Some paragraph text.';
        const block = { from: 0, to: source.length };
        assert.equal(findQuoteRange(source, block, 'missing text'), undefined);
        assert.equal(findQuoteRange(source, block, '   '), undefined);
    });
});

describe('positionAtOffset and offsetAtPosition', () => {
    test('round trips positions across multiple lines', () => {
        const source = 'first line\nsecond line\nthird\n';
        const offsets = [0, 5, 10, 11, 20, 22, 23, source.length];
        for (const offset of offsets) {
            const position = positionAtOffset(source, offset);
            assert.equal(offsetAtPosition(source, position.line, position.column), offset);
        }
    });

    test('computes line and column from newlines', () => {
        assert.deepEqual(positionAtOffset('a\nb', 2), { line: 1, column: 0 });
        assert.deepEqual(positionAtOffset('a\nb', 3), { line: 1, column: 1 });
        assert.deepEqual(positionAtOffset('a\nb', 10), { line: 1, column: 1 });
        assert.equal(offsetAtPosition('a\nb', 1, 0), 2);
        assert.equal(offsetAtPosition('a\nb', 1, 1), 3);
        assert.equal(offsetAtPosition('a\nb', 5, 0), 3);
        assert.equal(offsetAtPosition('a\nb', 0, 10), 3);
    });
});

describe('blockAtOffset', () => {
    test('selects the block containing the offset', () => {
        const blocks = [
            { id: 'a', from: 0, to: 5 },
            { id: 'b', from: 6, to: 10 }
        ];
        const source = '0123456789x';
        assert.equal(blockAtOffset(blocks, source, 0)?.id, 'a');
        assert.equal(blockAtOffset(blocks, source, 5)?.id, 'a');
        assert.equal(blockAtOffset(blocks, source, 6)?.id, 'b');
        assert.equal(blockAtOffset(blocks, source, 10)?.id, 'b');
    });

    test('falls back to the last block before the offset or the first block', () => {
        const blocks = [
            { id: 'a', from: 2, to: 4 },
            { id: 'b', from: 6, to: 8 }
        ];
        const source = '0123456789';
        assert.equal(blockAtOffset(blocks, source, 5)?.id, 'a');
        assert.equal(blockAtOffset(blocks, source, 9)?.id, 'b');
        assert.equal(blockAtOffset(blocks, source, 0)?.id, 'a');
        assert.equal(blockAtOffset([], source, 3), undefined);
    });
});
