import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { stabilizeStreamingMarkdown } from '../src/ui/conversation/markdown-streaming.ts';

describe('streaming markdown stabilization', () => {
    test('completed inputs stay unchanged', () => {
        assert.equal(stabilizeStreamingMarkdown(''), '');
        assert.equal(stabilizeStreamingMarkdown('Completed paragraph.'), 'Completed paragraph.');
        assert.equal(
            stabilizeStreamingMarkdown('# Title\n\nParagraph with **bold** and `code`.\n'),
            '# Title\n\nParagraph with **bold** and `code`.\n'
        );
        assert.equal(
            stabilizeStreamingMarkdown('| a | b |\n| - | - |\n'),
            '| a | b |\n| - | - |\n'
        );
    });

    test('setext underline, heading, quote, list, bullet, and task markers are held back', () => {
        assert.equal(stabilizeStreamingMarkdown('text\n-'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n==='), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n---'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n#'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n##'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n######'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n>'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n>>'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n1.'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n2)'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n* '), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n+ '), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n- [ '), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n- [x'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n- [x]'), 'text');
    });

    test('a partial table delimiter row is held back', () => {
        assert.equal(stabilizeStreamingMarkdown('header\n| ---'), 'header');
        assert.equal(stabilizeStreamingMarkdown('header\n| --- | --- |'), 'header');
        assert.equal(stabilizeStreamingMarkdown('header\n:-'), 'header');
        assert.equal(stabilizeStreamingMarkdown('header\n|'), 'header\n|');
    });

    test('a half-typed fence opener is held back', () => {
        assert.equal(stabilizeStreamingMarkdown('text\n`'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n``'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n~'), 'text');
        assert.equal(stabilizeStreamingMarkdown('text\n~~'), 'text');
        assert.equal(stabilizeStreamingMarkdown('`'), '');
    });

    test('a valid three-marker fence opener stays untouched', () => {
        assert.equal(stabilizeStreamingMarkdown('text\n```'), 'text\n```');
        assert.equal(stabilizeStreamingMarkdown('text\n~~~'), 'text\n~~~');
        assert.equal(stabilizeStreamingMarkdown('```js\nconst value = 1;'), '```js\nconst value = 1;');
    });

    test('a partial closing fence inside a fence is trimmed only when shorter than the opener', () => {
        assert.equal(stabilizeStreamingMarkdown('```\ncode\n`'), '```\ncode');
        assert.equal(stabilizeStreamingMarkdown('```\ncode\n``'), '```\ncode');
        assert.equal(stabilizeStreamingMarkdown('````\ncode\n```'), '````\ncode');
        assert.equal(stabilizeStreamingMarkdown('~~~\ncode\n~~'), '~~~\ncode');
        assert.equal(stabilizeStreamingMarkdown('```\ncode\n```'), '```\ncode\n```');
        assert.equal(stabilizeStreamingMarkdown('```\ncode\n~~~'), '```\ncode\n~~~');
    });

    test('balanced inline code stays unchanged', () => {
        assert.equal(stabilizeStreamingMarkdown('see `code` here'), 'see `code` here');
        assert.equal(stabilizeStreamingMarkdown('see ``a`b`` here'), 'see ``a`b`` here');
    });

    test('an unpaired inline code span is completed', () => {
        assert.equal(stabilizeStreamingMarkdown('see `src/fo'), 'see `src/fo`');
        assert.equal(stabilizeStreamingMarkdown('see ``src/fo'), 'see ``src/fo``');
        assert.equal(stabilizeStreamingMarkdown('a `b` c `d'), 'a `b` c `d`');
        assert.equal(stabilizeStreamingMarkdown('see `**bold'), 'see `**bold`');
    });

    test('an unterminated inline link destination is completed', () => {
        assert.equal(stabilizeStreamingMarkdown('see [doc](http://ex'), 'see [doc](http://ex)');
        assert.equal(stabilizeStreamingMarkdown('see [doc]('), 'see [doc]()');
    });

    test('an image destination is not completed', () => {
        assert.equal(
            stabilizeStreamingMarkdown('see ![alt](http://ex/a.pn'),
            'see ![alt](http://ex/a.pn'
        );
    });

    test('an escaped backtick is left unchanged', () => {
        const input = 'see \\`not code';
        assert.equal(stabilizeStreamingMarkdown(input), input);
    });

    test('unpaired strong markers are completed and balanced markers stay unchanged', () => {
        assert.equal(stabilizeStreamingMarkdown('see **bold'), 'see **bold**');
        assert.equal(stabilizeStreamingMarkdown('**bold'), '**bold**');
        assert.equal(stabilizeStreamingMarkdown('a **b** c **d'), 'a **b** c **d**');
        assert.equal(stabilizeStreamingMarkdown('a **b** c'), 'a **b** c');
    });

    test('bold markers with trailing whitespace stay unchanged', () => {
        assert.equal(stabilizeStreamingMarkdown('see **bold **'), 'see **bold **');
        assert.equal(stabilizeStreamingMarkdown('see **bold '), 'see **bold ');
    });

    test('glob patterns and single emphasis markers stay unchanged', () => {
        assert.equal(stabilizeStreamingMarkdown('run **/*.ts'), 'run **/*.ts');
        assert.equal(stabilizeStreamingMarkdown('**/*.ts'), '**/*.ts');
        assert.equal(stabilizeStreamingMarkdown('src/*.ts'), 'src/*.ts');
        assert.equal(stabilizeStreamingMarkdown('snake_case'), 'snake_case');
    });

    test('unpaired strike markers are completed', () => {
        assert.equal(stabilizeStreamingMarkdown('~~gone'), '~~gone~~');
        assert.equal(stabilizeStreamingMarkdown('~~gone~~'), '~~gone~~');
    });

    test('inline completion restarts after a blank line', () => {
        assert.equal(stabilizeStreamingMarkdown('**old**\n\nsee **bold'), '**old**\n\nsee **bold**');
    });

    test('inline completion restarts after a closing fence line', () => {
        assert.equal(
            stabilizeStreamingMarkdown('```\n**literal\n```\nsee **bold'),
            '```\n**literal\n```\nsee **bold**'
        );
    });

    test('stabilized output is stable on a second application', () => {
        const inputs = [
            'text\n-',
            'text\n``',
            '```\ncode\n``',
            'see `src/fo',
            'see [doc](http://ex',
            'see ![alt](http://ex/a.pn',
            'see **bold',
            'a **b** c **d',
            'run **/*.ts',
            '~~gone',
            '**old**\n\nsee **bold'
        ];
        for (const input of inputs) {
            const once = stabilizeStreamingMarkdown(input);
            assert.equal(stabilizeStreamingMarkdown(once), once, `unstable output for ${JSON.stringify(input)}`);
        }
    });
});
