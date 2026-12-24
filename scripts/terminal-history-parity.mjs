// Opt-in: build agent-service first, then run node scripts/terminal-history-parity.mjs.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { TerminalHistory } from '../packages/agent-service/dist/terminal-history.js';

const hex = data => Buffer.from(data, 'utf16le').swap16().toString('hex');
const commands = [];
const expected = [];
let traces = 0;

function trace(capacity, chunks) {
    traces++;
    const history = new TerminalHistory(capacity);
    commands.push(`new ${capacity}`);
    for (const [step, chunk] of chunks.entries()) {
        if (chunk === null) {
            history.clear();
            commands.push('clear');
        } else {
            history.append(chunk);
            commands.push(`append ${hex(chunk)}`);
        }
        const end = history.offset;
        const oldest = Math.max(0, end - capacity);
        for (const request of new Set([0, oldest - 1, oldest, oldest + 1, end - 1, end, end + 1])) {
            if (request < 0) continue;
            commands.push(`replay ${request}`);
            const context = `capacity=${capacity} step=${step} replay(${request})`;
            if (request > end) {
                assert.throws(() => history.replay(request), RangeError, context);
                expected.push([context, `future:${request}:${end}`]);
            } else {
                const { offset, historyStart, data } = history.replay(request);
                expected.push([context, `${offset}:${historyStart ?? ''}:${hex(data)}`]);
            }
        }
    }
}

trace(1, ['', '\ud83d', '\ude80', '\udfff', null, '\ud800']);
trace(3, ['\ud83d', '\ude80x', 'y', '\udc00\udfff\ud800', '', null, 'new']);
// Cross both growth boundaries, split a pair at wrap, then evict its high surrogate.
trace(2053, ['x'.repeat(1024), '中', 'ab'.repeat(512), 'xyz', '\ud83d', '\ude80',
    'z'.repeat(2052), '😀x'.repeat(2100), '', null, 'new']);
const pattern = 'a\0\r\n中\ud800b\udfff🚀'.repeat(16);
for (const capacity of [7, 16, 31, 127]) {
    trace(capacity, Array.from({ length: 64 }, (_, i) =>
        i === 32 ? null : pattern.slice(i, i + (i * 17) % (capacity + 5))));
}

const output = execFileSync('cargo', [
    'run', '--offline', '--quiet', '--manifest-path', 'rust/terminal-history/Cargo.toml', '--example', 'replay'
], {
    cwd: new URL('../', import.meta.url),
    input: commands.join('\n') + '\n',
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024
});
const actual = output.split('\n');
assert.equal(actual.pop(), '', 'expected newline after final replay');
assert.equal(actual.length, expected.length, 'replay count');
expected.forEach(([context, line], i) => assert.equal(actual[i], line, context));
console.log(`Terminal history parity passed: ${traces} traces, ${expected.length} replay requests.`);
