import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { TerminalHistory as ServiceHistory } from '../packages/agent-service/dist/terminal-history.js';
import { TerminalHistory as IdeHistory } from '../packages/agents/lib/backend/terminal/terminal-history.js';

test('terminal history sources match across packages', () => {
    const source = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
    assert.equal(source('../packages/agent-service/src/terminal-history.ts'),
        source('../packages/agents/src/backend/terminal/terminal-history.ts'));
});

function expectedReplay(suffix, offset, requested) {
    const oldest = offset - suffix.length;
    if (requested >= oldest) return { data: suffix.slice(requested - oldest), offset };
    // Only truncated replays skip a leading low surrogate, even if an exact seek would split a pair.
    const data = suffix.replace(/^[\uDC00-\uDFFF]/, '');
    return { data, offset, historyStart: offset - data.length };
}

for (const [name, TerminalHistory] of [['service', ServiceHistory], ['IDE', IdeHistory]]) {
    test(`${name}: replay matches a UTF-16 suffix across growth, wrap and oversized writes`, () => {
        const capacity = 2053;
        const history = new TerminalHistory(capacity);
        let suffix = '';
        let offset = 0;
        const chunks = [
            '', 'x'.repeat(1024), '中', 'ab'.repeat(512), '界'.repeat(3),
            // Split a pair across the wrap, then evict just the high surrogate.
            '\uD83D', '\uDE80', '😀x'.repeat(684),
            '0123456789'.repeat(500), '\r\n', '', 'end'
        ];
        for (const chunk of chunks) {
            history.append(chunk);
            offset += chunk.length;
            suffix = (suffix + chunk).slice(-capacity);
            const oldest = offset - suffix.length;
            assert.equal(history.offset, offset);
            assert.ok((history.buffer?.byteLength ?? 0) <= capacity * 2);
            for (const requested of [0, oldest - 1, oldest, oldest + 1, offset - 1, offset]) {
                if (requested < 0 || requested > offset) continue;
                assert.deepEqual(history.replay(requested), expectedReplay(suffix, offset, requested),
                    `replay(${requested}) at offset ${offset}`);
            }
        }
        for (const invalid of [-1, 0.5, NaN, Infinity, offset + 1]) {
            assert.throws(() => history.replay(invalid), RangeError);
        }
        history.clear();
        assert.equal(history.buffer, undefined);
        assert.equal(history.offset, 0);
        assert.deepEqual(history.replay(0), { data: '', offset: 0 });
        history.append('new');
        assert.deepEqual(history.replay(0), { data: 'new', offset: 3 });
    });

    test(`${name}: 32 MiB of ASCII output retains only the default replay window`, () => {
        const history = new TerminalHistory();
        const capacity = 1024 * 1024;
        const total = 32 * capacity;
        const chunkSize = 8192;
        const tail = [];
        for (let pos = 0; pos < total; pos += chunkSize) {
            const chunk = String(pos).padStart(chunkSize, '.');
            history.append(chunk);
            if (pos >= total - capacity) tail.push(chunk);
        }
        assert.equal(history.buffer.byteLength, capacity * 2);
        assert.equal(history.buffer.buffer.byteLength, capacity * 2);
        const replay = history.replay(0);
        assert.equal(replay.data.length, capacity);
        assert.deepEqual(replay, expectedReplay(tail.join(''), total, 0));
    });
}
