// Linux only, after building agent-service. Set TMPDIR to an isolated scratch directory.
// node scripts/session-napi-benchmark.mjs [--check] [--reuse /path/to/build]
// The addon is an experiment, not a service component. Only load your own trusted build.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const { values: { check, reuse, lane } } = parseArgs({ options: {
    check: { type: 'boolean' }, reuse: { type: 'string' }, lane: { type: 'string' }
} });
const modes = ['ts', 'worker', 'napi'];
const trials = 21, warmups = 3;
const count = 2048;
const timestamp = '2026-01-01T00:00:00.000Z';
const entry = i => i.toString(16).padStart(8, '0');
const workspace = { id: 'session-napi', name: 'Synthetic session', path: process.cwd() };

function build(path) {
    // Use the worker's exact locked dependencies and profile. Extend only the scratch
    // manifest and a separate copy of the private worker module for the addon.
    const pages = join(import.meta.dirname, '../rust/session-pages');
    const addon = join(import.meta.dirname, '../rust/session-napi');
    for (const item of ['Cargo.toml', 'Cargo.lock', 'src', 'examples/source_status.rs', 'examples/source_status']) {
        cpSync(join(pages, item), join(path, item), { recursive: true });
    }
    appendFileSync(join(path, 'Cargo.toml'), '\n[[example]]\nname = "session_napi"\ncrate-type = ["cdylib"]\n');
    const core = join(path, 'examples/core_status.rs');
    copyFileSync(join(path, 'examples/source_status.rs'), core);
    appendFileSync(core, '\n' + readFileSync(join(addon, 'dispatch.rs'), 'utf8'));
    copyFileSync(join(addon, 'session_napi.rs'), join(path, 'examples/session_napi.rs'));
    execFileSync('cargo', ['build', '--release', '--offline', '--locked', '--target-dir', 'target',
        '--example', 'source_status', '--example', 'session_napi'], { cwd: path, stdio: 'inherit' });
    const examples = join(path, 'target/release/examples');
    copyFileSync(join(examples, 'libsession_napi.so'), join(path, 'session_napi.node'));
    copyFileSync(join(examples, 'source_status'), join(path, 'source_status'));
}

function fixtures(path) {
    const dir = join(path, '.arkcode/agents/sessions');
    mkdirSync(dir, { recursive: true });
    const content = 'x'.repeat(8192);
    function row(i, parent = i - 1) {
        return JSON.stringify({ type: 'message', id: entry(i), parentId: i ? entry(parent) : null, timestamp,
            message: { role: 'user', content, timestamp: Date.parse(timestamp) } }) + '\n';
    }
    for (const [id, version, size] of [['fork', 3, count], ['legacy', 2, 64]]) {
        const header = JSON.stringify({ type: 'session', id, version, timestamp });
        // Last row starts a sibling branch; the preceding tip is now historical.
        const branch = Array.from({ length: size }, (_, i) => row(i)).join('') + row(size, size / 4);
        writeFileSync(join(dir, `${id}.jsonl`), header + '\n' + branch, { flag: 'wx' });
    }
}

function transport(mode) {
    if (mode === 'ts') return;
    if (mode === 'napi') {
        const send = createRequire(import.meta.url)(join(reuse, 'session_napi.node'));
        assert.throws(() => send(1), /query failed/);
        assert.throws(() => send('€'.repeat(22000)), /query failed/);
        return { send, close() {} };
    }
    const child = spawn(join(reuse, 'source_status'), ['--worker'], { stdio: ['pipe', 'pipe', 'inherit'], env: {} });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const replies = lines[Symbol.asyncIterator]();
    const closed = once(child, 'close');
    return {
        pid: child.pid,
        async send(line) {
            child.stdin.write(line + '\n');
            const reply = await replies.next();
            assert.ok(!reply.done, 'Worker exited before replying');
            return reply.value;
        },
        async close() {
            child.stdin.end();
            assert.deepEqual(await closed, [0, null]);
            assert.ok((await replies.next()).done, 'Extra worker response');
        }
    };
}

function proc(pid, file, field) {
    const match = readFileSync(`/proc/${pid}/${file}`, 'utf8').match(new RegExp(`^${field}:\\s+(\\d+)`, 'm'));
    assert.ok(match, `Missing ${field} in ${file}`);
    return Number(match[1]);
}
function memory(workerPid) {
    global.gc();
    const pss = pid => proc(pid, 'smaps_rollup', 'Pss');
    const node = pss(process.pid), worker = workerPid ? pss(workerPid) : 0;
    return { node, worker, total: node + worker };
}
function ranks(values) {
    values.sort((a, b) => a - b);
    const rank = p => Number(values[Math.ceil(values.length * p) - 1].toFixed(5));
    return { p50: rank(0.50), p95: rank(0.95) };
}

async function run() {
    process.env.ARKCODE_RUST_SESSION_SOURCE = '0';
    delete process.env.ARKCODE_RUST_INDEX_DIR;
    const { SessionReader } = await import('../packages/agent-service/dist/session-reader.js');
    const { internalMessageLink, pinnedPiArkLink } = await import('../packages/agent-service/dist/internal-links.js');
    const { sessionMessageId } = await import('../packages/agent-service/dist/session-display.js');
    const before = memory();
    const channel = transport(lane);
    let response, boundary;
    // Same serialization, lookup injection and SessionReader discovery on both Rust paths.
    // No service adapter timers, persistent snapshots or additional Node stamp checks.
    const reader = new SessionReader({ get: () => workspace }, undefined, channel && {
        async query(request) {
            const start = performance.now();
            response = JSON.parse(await channel.send(JSON.stringify(request)));
            boundary = performance.now() - start;
            return response.status === 'fallback' ? undefined : response.status;
        },
        close() {} // Keep the worker alive; clear the Rust index separately.
    });
    function source(ordinal, leaf, sessionId = 'fork') {
        const link = internalMessageLink(workspace.id, sessionId, sessionMessageId(sessionId, ordinal));
        return { kind: 'message', sessionId, entryId: entry(ordinal), link: pinnedPiArkLink(link, entry(leaf)) };
    }
    const target = source(count / 2, count - 1);
    const bytes = statSync(join(workspace.path, '.arkcode/agents/sessions/fork.jsonl')).size;
    async function clear() {
        reader.clearFileIndex();
        if (channel) assert.deepEqual(JSON.parse(await channel.send('{"clear":true}')), { status: 'cleared' });
    }
    async function query(input, status, cache) {
        response = undefined;
        const start = performance.now();
        const actual = await reader.memorySourceStatus(workspace, input);
        const elapsed = performance.now() - start;
        assert.equal(actual, status, input.link);
        // SessionReader catches lookup errors and can silently retry in TS.
        if (channel) assert.deepEqual(response, cache ? { status, cache } : { status: 'fallback' }, input.link);
        return { elapsed, boundary };
    }
    try {
        await query(source(32, 63, 'legacy'), 'historical', undefined);
        await clear();
        // Check that even the TS lane reads the file on a miss and avoids a rescan on reuse.
        const chars = () => proc(channel?.pid ?? process.pid, 'io', 'rchar');
        const first = chars();
        await query(target, 'historical', 'miss');
        const second = chars();
        await query(target, 'historical', 'hit');
        assert.ok(second - first >= bytes, `${lane} cold scan`);
        assert.ok(chars() - second < bytes, `${lane} index reuse`);
        await query(source(count, count), 'active', 'hit');
        await query(source(count / 2, count), 'missing', 'hit');
        const results = { lane, bytes, parity: 'passed', baselinePssKiB: before.total };
        if (!check) {
            const samples = { cold: [], hot: [] };
            for (let round = -warmups; round < trials; round++) {
                await clear();
                const cold = await query(target, 'historical', 'miss');
                const hot = await query(target, 'historical', 'hit');
                if (round >= 0) { samples.cold.push(cold); samples.hot.push(hot); }
            }
            for (const [name, values] of Object.entries(samples)) {
                results[name] = { readerMs: ranks(values.map(v => v.elapsed)) };
                if (channel) results[name].rustRoundTripMs = ranks(values.map(v => v.boundary));
            }
        }
        results.retainedPssKiB = memory(channel?.pid);
        console.log(JSON.stringify(results));
    } finally {
        reader.clearFileIndex();
        await channel?.close();
    }
}

assert.equal(process.platform, 'linux');
if (lane) {
    assert.ok(modes.includes(lane) && isAbsolute(reuse));
    await run();
} else {
    assert.ok(isAbsolute(process.env.TMPDIR ?? ''), 'Set TMPDIR to an absolute scratch directory');
    const path = mkdtempSync(join(process.env.TMPDIR, 'session-napi-'));
    const artifacts = reuse ?? path;
    assert.ok(isAbsolute(artifacts));
    if (!reuse) build(path);
    fixtures(path);
    console.log({ node: process.version, path, artifacts, entries: count + 1, warmups: check ? 0 : warmups, trials: check ? 0 : trials });
    if (!check) console.log('Nearest rank; cold = cleared RAM index, hot = same index. Startup and clear excluded. Pss after GC, not peak.');
    // Separate Node heaps. Parent process and fixture construction are outside retained Pss.
    for (const mode of modes) {
        execFileSync(process.execPath, ['--expose-gc', import.meta.filename, '--lane', mode, '--reuse', artifacts,
            ...(check ? ['--check'] : [])], { cwd: path, stdio: 'inherit', timeout: 180_000 });
    }
}
