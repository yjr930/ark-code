import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { expandHomePath } from '../src/browser/home-path.ts';

describe('expandHomePath', () => {
    test('expands POSIX home paths', () => {
        assert.equal(expandHomePath('~', '/Users/someone', false), '/Users/someone');
        assert.equal(expandHomePath('~/a/b', '/Users/someone', false), '/Users/someone/a/b');
        assert.equal(expandHomePath('~/', '/Users/someone', false), '/Users/someone/');
        assert.equal(expandHomePath('~', '/Users/someone/', false), '/Users/someone');
        assert.equal(expandHomePath('~', '/', false), '/');
        assert.equal(expandHomePath('~/', '/', false), '/');
        assert.equal(expandHomePath('~/a/b', '/', false), '/a/b');
    });

    test('expands Windows home paths and normalizes separators', () => {
        assert.equal(expandHomePath('~', 'C:\\Users\\user', true), 'C:\\Users\\user');
        assert.equal(expandHomePath('~\\a\\b', 'C:\\Users\\user', true), 'C:\\Users\\user\\a\\b');
        assert.equal(expandHomePath('~/a/b', 'C:\\Users\\user', true), 'C:\\Users\\user\\a\\b');
        assert.equal(expandHomePath('~/', 'C:\\Users\\user', true), 'C:\\Users\\user\\');
        assert.equal(expandHomePath('~', 'C:\\Users\\user\\', true), 'C:\\Users\\user');
    });

    test('leaves non-home values unchanged', () => {
        assert.equal(expandHomePath('~user/x', '/Users/someone', false), '~user/x');
        assert.equal(expandHomePath('~file.txt', '/Users/someone', false), '~file.txt');
        assert.equal(expandHomePath('~~', '/Users/someone', false), '~~');
        assert.equal(expandHomePath('~\\a', '/Users/someone', false), '~\\a');
        assert.equal(expandHomePath('~/a', '', false), '~/a');
        assert.equal(expandHomePath('~/a', undefined, false), '~/a');
        assert.equal(expandHomePath('', '/Users/someone', false), '');
        assert.equal(expandHomePath('/a/b', '/Users/someone', false), '/a/b');
    });
});
