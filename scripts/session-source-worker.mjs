// Opt-in: build agent-service first, then run node scripts/session-source-worker.mjs from app/.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { internalMessageLink, pinnedPiArkLink } from '../packages/agent-service/dist/internal-links.js';
import { sessionMessageId } from '../packages/agent-service/dist/session-display.js';
import { SessionReader } from '../packages/agent-service/dist/session-reader.js';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const build = execFileSync('cargo', [
    'build', '--locked', '--offline', '--release', '--manifest-path', 'rust/session-pages/Cargo.toml',
    '--example', 'source_status', '--message-format=json'
], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 300_000 });
const artifact = build.trim().split('\n').map(line => JSON.parse(line)).find(item =>
    item.reason === 'compiler-artifact' && item.target.name === 'source_status' &&
    item.target.kind.includes('example') && item.executable);
assert.ok(artifact, 'Cargo did not report the source_status example executable');

const now = new Date().toISOString();
const day = join(cwd, '..', '.onetime', now.slice(0, 10));
mkdirSync(day, { recursive: true });
const workspace = {
    id: 'source-worker', name: 'Session source worker',
    path: mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-session-source-worker-`))
};
const sessions = join(workspace.path, '.arkcode', 'agents', 'sessions');
mkdirSync(sessions, { recursive: true });
const reader = new SessionReader({ get: id => {
    assert.equal(id, workspace.id);
    return workspace;
} });

assert.equal(typeof reader.clearFileIndex, 'function', 'Rebuild agent-service to enable file index benchmarks');

const timestamp = '2026-01-01T00:00:00.000Z';
function message(id, parentId, content = id) {
    return { type: 'message', id, parentId, timestamp, message: {
        role: 'user', content, timestamp: Date.parse(timestamp)
    } };
}

function writeSession(id, entries, version = 3) {
    const path = join(sessions, `${id}.jsonl`);
    const header = { type: 'session', version, id, timestamp };
    writeFileSync(path, [header, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n', { flag: 'wx' });
    return { path, sessionId: id };
}

function query(session, entryId, ordinal, leafEntryId) {
    const { sessionId } = session;
    const messageId = sessionMessageId(sessionId, ordinal);
    const link = pinnedPiArkLink(internalMessageLink(workspace.id, sessionId, messageId), leafEntryId);
    return {
        source: { kind: 'message', sessionId, entryId, link },
        request: { ...session, entryId, messageId, leafEntryId }
    };
}

async function bounded(promise, ms, operation) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${operation} timed out`)), ms);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

function nodeStatus(source) {
    return bounded(reader.memorySourceStatus(workspace, source), 30_000, 'SessionReader query');
}

function startWorker() {
    const child = spawn(artifact.executable, ['--worker'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const replies = lines[Symbol.asyncIterator]();
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    let failure;
    function fail(error) {
        failure ??= error;
        lines.close();
    }
    child.on('error', fail);
    child.stdin.on('error', fail);
    lines.on('error', fail);

    // Exactly one request is outstanding. Time serialization, transport and decoding together.
    async function send(request) {
        if (failure) throw failure;
        const line = typeof request === 'string' ? request : JSON.stringify(request);
        child.stdin.write(`${line}\n`);
        const reply = await bounded(replies.next(), 30_000, 'response');
        if (failure) throw failure;
        assert.ok(!reply.done, 'Worker closed stdout before replying');
        return JSON.parse(reply.value);
    }
    async function clear() {
        assert.deepEqual(await send({ clear: true }), { status: 'cleared' });
    }
    async function close() {
        child.stdin.end();
        try {
            const exit = await bounded(closed, 5000, 'shutdown');
            if (failure) throw failure;
            assert.deepEqual(exit, { code: 0, signal: null });
            assert.ok((await bounded(replies.next(), 1000, 'EOF')).done, 'Unexpected extra worker response');
        } finally {
            lines.close();
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
    }
    return { send, clear, close };
}

async function checkWorker(worker) {
    async function compare({ source, request }, expected, cache) {
        const status = await nodeStatus(source);
        assert.equal(status, expected, source.link);
        assert.deepEqual(await worker.send(request), { status, cache }, source.link);
    }
    const entries = [message('shared', null), message('old', 'shared')];
    const branch = writeSession('branch', entries);
    const other = writeSession('second', entries);
    const old = query(branch, 'old', 1, 'old');
    await compare(old, 'active', 'miss');
    await compare(old, 'active', 'hit');
    assert.deepEqual(await worker.send('{broken'), { status: 'fallback' });
    await compare(old, 'active', 'hit');

    // Append a sibling: the same pinned source changes status without a clear.
    appendFileSync(branch.path, JSON.stringify(message('new', 'shared')) + '\n');
    await compare(old, 'historical', 'miss');
    await compare(query(branch, 'old', 1, 'new'), 'missing', 'hit');
    await compare(query(branch, 'new', 2, 'new'), 'active', 'hit');
    await compare(query(other, 'old', 1, 'old'), 'active', 'miss');
    await compare(old, 'historical', 'miss');
    await worker.clear();
    await compare(old, 'historical', 'miss');

    const legacy = query(writeSession('legacy', entries, 2), 'old', 1, 'old');
    assert.deepEqual(await worker.send(legacy.request), { status: 'fallback' });
    assert.equal(await nodeStatus(legacy.source), 'active');
    await compare(old, 'historical', 'miss');
}

const warmups = 3;
const trials = 21;
const body = 'x'.repeat(8192);
function linearSession(id, targetBytes) {
    const entryId = i => i.toString(16).padStart(8, '0');
    const rowBytes = Buffer.byteLength(JSON.stringify(message(entryId(1), entryId(0), body))) + 1;
    const count = Math.round(targetBytes / rowBytes);
    const entries = Array.from({ length: count }, (_, i) => message(entryId(i), i ? entryId(i - 1) : null, body));
    const session = writeSession(id, entries);
    const middle = Math.floor(count / 2);
    return query(session, entryId(middle), middle, entryId(count - 1));
}

async function benchmark(worker, { source, request }) {
    const bytes = statSync(request.path).size;
    const status = 'active';
    // Match INDEX_MIN_BYTES in session-reader.ts. The first warmup runs misses before reuse.
    const paths = bytes >= 256 * 1024 ? [
        { label: 'Node miss + discovery', node: true, cache: 'miss' },
        { label: 'Node reused + discovery', node: true, cache: 'hit' }
    ] : [{ label: 'Node SDK (no cache) + discovery', node: true }];
    paths.push({ label: 'Rust miss', cache: 'miss' }, { label: 'Rust hit', cache: 'hit' });
    const times = new Map(paths.map(({ label }) => [label, []]));
    for (let round = 0; round < warmups + trials; round++) {
        // Rotate the order. Each miss leaves a populated index for the next hit.
        for (let i = 0; i < paths.length; i++) {
            const { label, node, cache } = paths[(round + i) % paths.length];
            if (cache === 'miss') {
                if (node) reader.clearFileIndex();
                else await worker.clear();
            }
            const start = performance.now();
            const answer = node ? await nodeStatus(source) : await worker.send(request);
            const elapsed = performance.now() - start;
            if (node) assert.equal(answer, status, label);
            else assert.deepEqual(answer, { status, cache }, label);
            if (round >= warmups) times.get(label).push(elapsed);
        }
    }
    for (const [path, samples] of times) {
        samples.sort((a, b) => a - b);
        const rank = p => samples[Math.ceil(p * samples.length) - 1].toFixed(3);
        console.log(`${bytes} bytes | ${path} | P50 ${rank(0.50)} ms | P95 ${rank(0.95)} ms`);
    }
}

const worker = startWorker();
try {
    await checkWorker(worker);
    console.log(`Worker checks passed. Fixtures: ${workspace.path}`);
    console.log(`Node ${process.version} ${process.platform} ${process.arch}; ${warmups} warmups, ${trials} trials per path, nearest rank.`);
    console.log('Node includes file lookup. Rust receives the path and includes IPC; startup and clear are excluded.');
    await benchmark(worker, linearSession('small', 65 * 1024));
    await benchmark(worker, linearSession('large', 16 * 1024 * 1024));
} finally {
    await worker.close();
}
