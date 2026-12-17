import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseMarkdownOutline } from '../src/browser/markdown-outline.ts';

describe('parseMarkdownOutline', () => {
    test('collects heading levels and offsets in document order', () => {
        const source = '# Title\n\n## Section\n\n### Detail\n';
        assert.deepEqual(parseMarkdownOutline(source), [
            { level: 1, offset: 0, text: 'Title' },
            { level: 2, offset: 9, text: 'Section' },
            { level: 3, offset: 21, text: 'Detail' }
        ]);
    });

    test('flattens inline formatting, code spans, links and images', () => {
        const source = '## Plain *emphasis* `code` [link text](https://example.com) ![alt text](img.png)\n';
        assert.deepEqual(parseMarkdownOutline(source), [
            { level: 2, offset: 0, text: 'Plain emphasis code link text alt text' }
        ]);
    });

    test('ignores hash lines inside fenced code blocks', () => {
        const source = '# Real\n\n```\n# Not a heading\n```\n\n## After\n';
        assert.deepEqual(parseMarkdownOutline(source), [
            { level: 1, offset: 0, text: 'Real' },
            { level: 2, offset: 33, text: 'After' }
        ]);
    });

    test('collects headings nested inside block quotes', () => {
        const source = '> ## Quoted\n';
        assert.deepEqual(parseMarkdownOutline(source), [
            { level: 2, offset: 2, text: 'Quoted' }
        ]);
    });

    test('returns an empty array when the document has no headings', () => {
        assert.deepEqual(parseMarkdownOutline('Paragraph only.\n'), []);
        assert.deepEqual(parseMarkdownOutline(''), []);
    });
});
