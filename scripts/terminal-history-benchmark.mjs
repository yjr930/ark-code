// Opt-in: build agent-service first, then run node scripts/terminal-history-benchmark.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { TerminalHistory } from '../packages/agent-service/dist/terminal-history.js';

// Keep the workload in sync with rust/terminal-history/examples/benchmark.rs.
const capacity = 1 << 20;
const chunk = 4096;
const appends = 8192;
const warmup = 5;
const trials = 21;
console.log(`ASCII: ${appends} × ${chunk} units (32 MiB), history ${capacity} UTF-16 units; ${warmup} warmups, ${trials} trials each.`);
execFileSync('cargo', [
    'run', '--release', '--offline', '--quiet',
    '--manifest-path', 'rust/terminal-history/Cargo.toml', '--example', 'benchmark'
], { cwd: new URL('../', import.meta.url), stdio: 'inherit' });

const chunks = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', c => c.repeat(chunk));
const expected = Array.from({ length: capacity / chunk }, (_, i) =>
    chunks[(appends - capacity / chunk + i) % chunks.length]).join('');
const appendTimes = [];
const replayTimes = [];
for (let trial = 0; trial < warmup + trials; trial++) {
    const history = new TerminalHistory(capacity);
    const start = performance.now();
    for (let i = 0; i < appends; i++) history.append(chunks[i % chunks.length]);
    const append = performance.now() - start;

    const replayStart = performance.now();
    const result = history.replay(0);
    const replay = performance.now() - replayStart;

    assert.equal(history.buffer.byteLength, capacity * 2);
    assert.equal(result.offset, appends * chunk);
    assert.equal(result.historyStart, appends * chunk - capacity);
    assert.ok(result.data === expected, `incorrect replay in trial ${trial}`);
    if (trial >= warmup) {
        appendTimes.push(append);
        replayTimes.push(replay);
    }
}

const median = times => times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3);
console.log(`Node ${process.version} (string -> string): median append stream ${median(appendTimes)} ms, replay(0) ${median(replayTimes)} ms; raw history buffer ${capacity * 2} bytes`);
