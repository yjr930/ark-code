// Opt-in from app/: npm run build:agent-service
// cargo build --locked --release --manifest-path rust/session-pages/Cargo.toml --example source_status
// node scripts/session-source-integrated.mjs
import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { internalMessageLink, pinnedPiArkLink } from '../packages/agent-service/dist/internal-links.js';
import { createRustSourceLookup } from '../packages/agent-service/dist/rust-session-source.js';
import { sessionMessageId } from '../packages/agent-service/dist/session-display.js';
import { SessionReader } from '../packages/agent-service/dist/session-reader.js';

const now = new Date().toISOString();
const day = join(fileURLToPath(new URL('../../.onetime/', import.meta.url)), now.slice(0, 10));
mkdirSync(day, { recursive: true });
const workspace = {
    id: 'source-integrated', name: 'Integrated source lookup',
    path: mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-session-source-integrated-`))
};
const sessions = join(workspace.path, '.arkcode', 'agents', 'sessions');
mkdirSync(sessions, { recursive: true });
const workspaces = { get: id => { assert.equal(id, workspace.id); return workspace; } };

process.env.ARKCODE_SOURCE_MODE = process.env.ARKCODE_RUST_SESSION_SOURCE = '0';
assert.equal(createRustSourceLookup(), undefined);
const node = new SessionReader(workspaces);
process.env.ARKCODE_SOURCE_MODE = process.env.ARKCODE_RUST_SESSION_SOURCE = '1';
const lookup = createRustSourceLookup();
assert.ok(lookup, 'Build the release source_status example in rust/session-pages/target');
const replies = [];
const rust = new SessionReader(workspaces, undefined, {
    async query(request) {
        const status = await lookup.query(request);
        replies.push(status);
        return status;
    },
    close: () => lookup.close()
});

// Observe actual worker launches and exits without replacing the factory's spawn function.
let starts = 0;
const workers = new Set();
function observe({ process: child }) {
    child.once('spawn', () => {
        if (!child.spawnargs.includes('--worker')) return;
        starts++;
        workers.add(child);
        child.once('close', () => workers.delete(child));
    });
}
async function clearReaders() {
    node.clearFileIndex();
    rust.clearFileIndex();
    await Promise.all([...workers].map(child => once(child, 'close', { signal: AbortSignal.timeout(5000) })));
    assert.equal(workers.size, 0, 'Worker remained after clearFileIndex');
}

const timestamp = '2026-01-01T00:00:00.000Z';
const content = 'x'.repeat(8192);
const entry = i => i.toString(16).padStart(8, '0');
function row(i, parent = i - 1) {
    return JSON.stringify({ type: 'message', id: entry(i), parentId: i ? entry(parent) : null, timestamp,
        message: { role: 'user', content, timestamp: Date.parse(timestamp) } }) + '\n';
}
const count = Math.round(16 * 1024 * 1024 / Buffer.byteLength(row(1)));
const middle = Math.floor(count / 2);
function fixture(id, version) {
    const path = join(sessions, `${id}.jsonl`);
    const header = JSON.stringify({ type: 'session', version, id, timestamp });
    writeFileSync(path, header + '\n' + Array.from({ length: count }, (_, i) => row(i)).join(''), { flag: 'wx' });
    return path;
}
function source(sessionId, ordinal = middle, leaf = count - 1) {
    const link = internalMessageLink(workspace.id, sessionId, sessionMessageId(sessionId, ordinal));
    return { kind: 'message', sessionId, entryId: entry(ordinal), link: pinnedPiArkLink(link, entry(leaf)) };
}

async function pair(target, expected, { rustFirst = false, fallback = false } = {}) {
    const ms = {};
    for (const reader of rustFirst ? [rust, node] : [node, rust]) {
        const name = reader === rust ? 'Rust' : 'Node';
        const start = performance.now();
        const status = await reader.memorySourceStatus(workspace, target);
        ms[name] = performance.now() - start;
        assert.equal(status, expected, `${name}: ${target.link}`);
        // SessionReader catches lookup errors. Check the raw result outside the adapter.
        assert.deepEqual(replies.splice(0), reader === rust ? [fallback ? undefined : expected] : [], `Lookup: ${target.link}`);
    }
    return ms;
}
function report(label, samples, ranks) {
    for (const name of ['Node', 'Rust']) {
        const sorted = samples.map(sample => sample[name]).sort((a, b) => a - b);
        const values = ranks.map(p => `P${p} ${sorted[Math.ceil(p * sorted.length / 100) - 1].toFixed(3)} ms`);
        console.log(`${label} | ${name} | n=${sorted.length} | ${values.join(' | ')}`);
    }
}

const path = fixture('large', 3);
const pinned = source('large');
console.log(`Node ${process.version} ${process.platform} ${process.arch}; ${statSync(path).size} bytes; fixtures: ${workspace.path}`);
console.log('Both Readers include discovery. Rust includes IPC and starts on first and fresh queries. Clears excluded; nearest rank.');
subscribe('child_process', observe);
try {
    const first = await pair(pinned, 'active');
    assert.equal(starts, 1);
    console.log(`First request | Node ${first.Node.toFixed(3)} ms | Rust ${first.Rust.toFixed(3)} ms`);
    const reused = [];
    for (let i = 0; i < 24; i++) {
        const sample = await pair(pinned, 'active', { rustFirst: i % 2 === 0 });
        if (i >= 3) reused.push(sample);
    }
    assert.equal(starts, 1, 'Expected the same worker throughout reuse');
    report('Reused index (3 warmups)', reused, [50, 95]);

    const fresh = [];
    for (let i = 0; i < 5; i++) {
        await clearReaders();
        const before = starts;
        fresh.push(await pair(pinned, 'active', { rustFirst: i % 2 === 0 }));
        assert.equal(starts, before + 1, 'Expected a fresh worker');
    }
    report('Cold index / fresh worker', fresh, [50]);

    appendFileSync(path, row(count, count - 2));
    await pair(pinned, 'historical');
    await pair(source('large', count - 1, count), 'missing');
    await pair(source('large', count, count), 'active');
    fixture('legacy', 2);
    await pair(source('legacy'), 'active', { fallback: true });
    await pair(pinned, 'historical');
} finally {
    unsubscribe('child_process', observe);
    await clearReaders();
}
console.log('Reader parity, append, branch, v2 fallback and worker shutdown checks passed.');
