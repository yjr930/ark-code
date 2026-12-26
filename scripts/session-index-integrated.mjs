// Opt-in from app/: npm run build:agent-service
// cargo build --locked --release --manifest-path rust/session-pages/Cargo.toml --example source_status
// node scripts/session-index-integrated.mjs
import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { internalMessageLink, internalSessionLink, pinnedPiArkLink } from '../packages/agent-service/dist/internal-links.js';
import { createRustSourceLookup } from '../packages/agent-service/dist/rust-session-source.js';
import { sessionMessageId } from '../packages/agent-service/dist/session-display.js';
import { SessionReader } from '../packages/agent-service/dist/session-reader.js';

const now = new Date().toISOString();
const day = join(fileURLToPath(new URL('../../.onetime/', import.meta.url)), now.slice(0, 10));
mkdirSync(day, { recursive: true });
const workspace = {
    id: 'index-integrated', name: 'Integrated session index',
    path: mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-session-index-integrated-`))
};
const sessions = join(workspace.path, '.arkcode', 'agents', 'sessions');
mkdirSync(sessions, { recursive: true });
const workspaces = { get: id => { assert.equal(id, workspace.id); return workspace; } };
const sessionId = 'large';
const path = join(sessions, `${sessionId}.jsonl`);
const link = internalSessionLink(workspace.id, sessionId);
const timestamp = '2026-01-01T00:00:00.000Z';
const image = {
    type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
};
const unicode = 'Résumé — 数据📚';
const filler = 'x'.repeat(8192);
const entry = i => i.toString(16).padStart(8, '0');
const line = object => JSON.stringify(object) + '\r\n';
function message(i, content, parent = i - 1, role = 'user') {
    return { type: 'message', id: entry(i), parentId: i ? entry(parent) : null, timestamp,
        message: { role, content, timestamp: Date.parse(timestamp) } };
}
const count = Math.round(16 * 1024 * 1024 / Buffer.byteLength(line(message(1, filler))));
const photo = count - 2;
const tip = count - 1;
const expectedRows = [];
function fixture(edited = false) {
    const lines = [line({ type: 'session', version: 3, id: sessionId, timestamp })];
    let offset = Buffer.byteLength(lines[0]);
    expectedRows.length = 0;
    function add(row) {
        const text = line(row);
        const bytes = Buffer.byteLength(text);
        expectedRows.push([row.id, row.parentId, offset, bytes - 2, row.message.role === 'system' ? 0 : 1]);
        lines.push(text);
        offset += bytes;
    }
    add(message(0, 'Hidden', -1, 'system'));
    add(message(1, unicode));
    for (let i = 2; i < photo; i++) add(message(i, filler));
    add(message(photo, [{ type: 'text', text: 'Photo 📷' }, image]));
    // An equal-length parent change brings the historical photo into the active branch.
    add(message(tip, edited ? 'Tip B' : 'Tip A', edited ? photo : photo - 1));
    writeFileSync(path, lines.join(''), { flag: edited ? 'w' : 'wx' });
}

process.env.ARKCODE_SOURCE_MODE = process.env.ARKCODE_RUST_SESSION_SOURCE = '0';
assert.equal(createRustSourceLookup(), undefined);
const node = new SessionReader(workspaces);
process.env.ARKCODE_SOURCE_MODE = process.env.ARKCODE_RUST_SESSION_SOURCE = '1';
const lookup = createRustSourceLookup();
assert.ok(lookup?.index, 'Build the service and release source_status example with index support');
const calls = [];
const adapter = {
    async index(...args) {
        const rows = await lookup.index(...args);
        calls.push({ op: 'index', rows });
        return rows;
    },
    async query(request) {
        const status = await lookup.query(request);
        calls.push({ op: 'query', status });
        return status;
    },
    close: () => lookup.close()
};
const rust = new SessionReader(workspaces, undefined, adapter);
// A second consumer can clear its own TS metadata without closing the owner's worker.
const borrower = new SessionReader(workspaces, undefined, { ...adapter, close() {} });

const workers = new Set();
const chunks = [];
let starts = 0;
function observe({ process: child }) {
    child.once('spawn', () => {
        if (!child.spawnargs.includes('--worker')) return;
        starts++;
        workers.add(child);
        child.stdout.on('data', chunk => chunks.push(chunk));
        child.once('close', () => workers.delete(child));
    });
}
async function clearReaders() {
    node.clearFileIndex();
    borrower.clearFileIndex();
    rust.clearFileIndex();
    await Promise.all([...workers].map(child => once(child, 'close', { signal: AbortSignal.timeout(5000) })));
    assert.equal(workers.size, 0, 'Worker remained after clearFileIndex');
}
// Parse diagnostics after timing. A matching page alone could hide a failed adapter call.
function checkReply(cache, status) {
    const events = calls.splice(0);
    const bytes = Buffer.concat(chunks.splice(0));
    if (!cache) {
        assert.deepEqual(events, [], 'TS metadata hit should bypass the adapter');
        assert.equal(bytes.length, 0);
        return;
    }
    assert.equal(events.length, 1, 'Expected a single worker call');
    const reply = JSON.parse(bytes.toString('utf8'));
    if (status) {
        assert.deepEqual(events[0], { op: 'query', status });
        assert.deepEqual(reply, { cache, status });
    } else if (cache === 'fallback') {
        assert.deepEqual(events[0], { op: 'index', rows: undefined });
        assert.deepEqual(reply, { status: 'fallback' });
    } else {
        assert.equal(events[0].op, 'index');
        assert.equal(reply.cache, cache);
        assert.equal(reply.rows.length, expectedRows.length);
        assert.deepEqual(events[0].rows, expectedRows, 'Adapter should return the fixture byte ranges');
    }
}

const page = { link, start: Math.floor(count / 2), limit: 3 };
async function pair(input, cache, reader = rust, rustFirst = false) {
    const ms = {};
    const results = {};
    for (const current of rustFirst ? [reader, node] : [node, reader]) {
        const name = current === node ? 'TS' : 'Rust';
        const start = performance.now();
        results[name] = await current.read(input);
        ms[name] = performance.now() - start;
    }
    checkReply(cache);
    assert.deepEqual(results.Rust, results.TS);
    return { ms, result: results.TS };
}
function report(label, samples) {
    const times = ['TS', 'Rust'].map(name => {
        const sorted = samples.map(sample => sample[name]).sort((a, b) => a - b);
        return `${name} ${sorted[Math.floor(sorted.length / 2)].toFixed(3)} ms`;
    });
    console.log(`${label} | n=${samples.length} | ${times.join(' | ')}`);
}
async function benchmark() {
    report('First page', [(await pair(page, 'miss')).ms]);
    assert.equal(starts, 1);
    const warm = [], hits = [], fresh = [];
    for (let i = 0; i < 21; i++) warm.push((await pair(page, undefined, rust, i % 2 === 0)).ms);
    report('Warm TS metadata on both readers; no IPC', warm);
    for (let i = 0; i < 9; i++) {
        node.clearFileIndex();
        borrower.clearFileIndex();
        hits.push((await pair(page, 'hit', borrower, i % 2 === 0)).ms);
    }
    assert.equal(starts, 1, 'Expected the same worker for every index hit');
    report('Fresh TS metadata; TS scan vs worker hit incl. IPC', hits);
    for (let i = 0; i < 5; i++) {
        await clearReaders();
        const before = starts;
        fresh.push((await pair(page, 'miss', rust, i % 2 === 0)).ms);
        assert.equal(starts, before + 1);
    }
    report('Fresh TS metadata; TS scan vs worker miss incl. launch and IPC', fresh);
}

// Outside timing, count FileHandle reads during one sequential cold page per reader.
// If SessionReader discards valid Rust rows, the TS scanner will read the entire file.
async function verifyAcceptance(size) {
    await clearReaders();
    const file = await open(path, 'r');
    const prototype = Object.getPrototypeOf(file);
    await file.close();
    const read = prototype.read;
    let bytes = 0;
    prototype.read = async function (...args) {
        const result = await read.apply(this, args);
        bytes += result.bytesRead;
        return result;
    };
    try {
        const expected = await node.read(page);
        const scanned = bytes;
        bytes = 0;
        const actual = await rust.read(page);
        checkReply('miss');
        assert.deepEqual(actual, expected);
        assert.ok(scanned >= size, `Expected a TS full scan, got ${scanned} bytes`);
        const selected = actual.messages.reduce((sum, item) => sum + expectedRows[parseInt(item.entryId, 16)][3], 0);
        assert.ok(bytes >= selected && bytes < size / 10, `Expected projected page reads, got ${bytes} bytes`);
        console.log(`Cold page FileHandle bytes | TS ${scanned} | Rust-backed reader ${bytes}`);
    } finally {
        prototype.read = read;
    }
}

const photoLink = pinnedPiArkLink(internalMessageLink(workspace.id, sessionId, sessionMessageId(sessionId, photo)), entry(photo));
async function checkSource(expected, cache = 'hit') {
    const source = { kind: 'message', sessionId, entryId: entry(photo), link: photoLink };
    for (const reader of [node, rust]) assert.equal(await reader.memorySourceStatus(workspace, source), expected);
    checkReply(cache, expected);
}
async function verifyChanges(size) {
    const before = starts;
    await checkSource('historical');
    const pinned = (await pair({ link: photoLink, context: 1 }, 'hit', borrower)).result;
    assert.equal(pinned.target.entryId, entry(photo));
    assert.equal(pinned.session.leafEntryId, entry(photo));
    assert.equal(pinned.messages.at(-1).content, 'Photo 📷\n\n[Image: image/png]');
    assert.deepEqual(await node.images({ link: photoLink }), [image]);
    assert.deepEqual(await rust.images({ link: photoLink }), [image]);
    checkReply();
    const head = (await pair({ link, start: 1, limit: 1 })).result;
    assert.equal(head.messages[0].content, unicode);
    assert.equal(head.messages[0].messageId, sessionMessageId(sessionId, 1));
    assert.equal(head.pagination.total, count - 2);
    await checkSource('historical');
    assert.equal(starts, before, 'Status and index requests should share one worker');

    fixture(true);
    const changed = new Date(statSync(path).mtimeMs + 10000);
    utimesSync(path, changed, changed);
    assert.equal(statSync(path).size, size);
    const tail = { link, limit: 2 };
    const edited = (await pair(tail, 'miss')).result;
    assert.deepEqual(edited.messages.map(item => item.entryId), [entry(photo), entry(tip)]);
    assert.equal(edited.messages.at(-1).content, 'Tip B');
    await checkSource('active');

    const next = message(count, 'Appended', photo - 1);
    const text = line(next);
    appendFileSync(path, text);
    expectedRows.push([next.id, next.parentId, size, Buffer.byteLength(text) - 2, 1]);
    await checkSource('historical', 'miss');
    const appended = (await pair(tail, 'hit')).result;
    assert.equal(appended.session.leafEntryId, next.id);
    assert.equal(appended.messages.at(-1).content, 'Appended');

    const titleText = line({ type: 'session_info', id: entry(count + 1), parentId: next.id, timestamp, name: '  Title 名称  ' });
    appendFileSync(path, titleText);
    expectedRows.push([entry(count + 1), next.id, size + Buffer.byteLength(text), Buffer.byteLength(titleText) - 2, 0, 'session_info']);
    const titled = (await pair(tail, 'miss')).result;
    assert.equal(titled.session.name, 'Title 名称');
    assert.deepEqual(titled.messages, appended.messages);
}

fixture();
const size = statSync(path).size;
console.log(`Node ${process.version} ${process.platform} ${process.arch}; ${size} bytes; fixtures: ${workspace.path}`);
console.log('SessionReader.read incl. discovery; first request and medians; clears and parity checks excluded.');
subscribe('child_process', observe);
try {
    await benchmark();
    await verifyAcceptance(size);
    await verifyChanges(size);
} finally {
    unsubscribe('child_process', observe);
    await clearReaders();
}
console.log('Index acceptance, page parity, branch, images, source reuse, edits, title metadata and worker shutdown passed.');
