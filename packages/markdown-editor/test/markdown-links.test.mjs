// After the build, run from app/: node --test packages/markdown-editor/test/markdown-links.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { resolveMarkdownLink } from '../lib/browser/markdown-links.js';

const require = createRequire(import.meta.url);
const URI = require('@theia/core/lib/common/uri').default;

const documentUri = new URI('file:///workspace/docs/README.md');

describe('resolveMarkdownLink', () => {
    test('expands a leading tilde with the supplied home path', () => {
        const target = resolveMarkdownLink(documentUri, '~/.arkcode/pi-agent/AGENTS.md', '/Users/someone');
        assert.equal(target.kind, 'uri');
        assert.equal(target.uri.scheme, 'file');
        assert.equal(target.uri.path.toString(), '/Users/someone/.arkcode/pi-agent/AGENTS.md');
    });

    test('keeps a tilde href document-relative without a home path', () => {
        const target = resolveMarkdownLink(documentUri, '~/.arkcode/pi-agent/AGENTS.md');
        assert.equal(target.kind, 'uri');
        assert.equal(target.uri.scheme, 'file');
        assert.equal(target.uri.path.toString(), '/workspace/docs/~/.arkcode/pi-agent/AGENTS.md');
    });

    test('keeps a tilde user href document-relative with a home path', () => {
        const target = resolveMarkdownLink(documentUri, '~user/x', '/Users/someone');
        assert.equal(target.kind, 'uri');
        assert.equal(target.uri.scheme, 'file');
        assert.equal(target.uri.path.toString(), '/workspace/docs/~user/x');
    });

    test('resolves an absolute path', () => {
        const target = resolveMarkdownLink(documentUri, '/abs/x.md');
        assert.equal(target.kind, 'uri');
        assert.equal(target.uri.scheme, 'file');
        assert.equal(target.uri.path.toString(), '/abs/x.md');
    });

    test('keeps fragment and external link behavior', () => {
        assert.deepEqual(resolveMarkdownLink(documentUri, '#section-1'), { kind: 'fragment', fragment: 'section-1' });
        assert.deepEqual(resolveMarkdownLink(documentUri, 'https://example.com/docs'), { kind: 'external' });
        assert.equal(resolveMarkdownLink(documentUri, '').kind, 'none');
    });
});
