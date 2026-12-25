// Linux only, from app/: npm run build:agent-service
// cargo build --locked --release --manifest-path rust/session-pages/Cargo.toml --example source_status
// node scripts/session-source-memory.mjs [--mixed]  (default: status only; mixed: alternate last page and status)
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { on, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const temporary = fileURLToPath(new URL('../../.onetime/', import.meta.url));
const sessionId = 'large';
const queries = 25, rounds = 5, intervalMs = 5;
const mixed = process.argv.includes('--mixed');
const content = 'x'.repeat(8192);
const entry = i => i.toString(16).padStart(8, '0');

function fixture() {
    const now = new Date().toISOString();
    const day = join(temporary, now.slice(0, 10));
    mkdirSync(day, { recursive: true });
    const cwd = mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-session-source-memory-`));
    const sessions = join(cwd, '.arkcode', 'agents', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const path = join(sessions, `${sessionId}.jsonl`);
    const timestamp = '2026-01-01T00:00:00.000Z';
    const header = JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp });
    const message = { role: 'user', content, timestamp: Date.parse(timestamp) };
    const row = i => JSON.stringify({ type: 'message', id: entry(i), parentId: i ? entry(i - 1) : null, timestamp, message }) + '\n';
    const count = Math.round(16 * 1024 * 1024 / Buffer.byteLength(row(1)));
    writeFileSync(path, header + '\n' + Array.from({ length: count }, (_, i) => row(i)).join(''), { flag: 'wx' });
    return { cwd, count, bytes: statSync(path).size };
}

async function handshake(stage, expected) {
    const reply = once(process, 'message', { signal: AbortSignal.timeout(10000) });
    process.send(stage);
    assert.equal((await reply)[0], expected);
}

async function runReader(mode, count) {
    assert.match(relative(temporary, process.cwd()), /^\d{4}-\d\d-\d\d\/\d{6}-session-source-memory-\w{6}$/);
    process.env.ARKCODE_SOURCE_MODE = '1';
    process.env.ARKCODE_RUST_SESSION_SOURCE = mode === 'Rust' ? '1' : '0';
    const { internalMessageLink, internalSessionLink, pinnedPiArkLink } = await import('../packages/agent-service/dist/internal-links.js');
    const { createRustSourceLookup } = await import('../packages/agent-service/dist/rust-session-source.js');
    const { sessionMessageId } = await import('../packages/agent-service/dist/session-display.js');
    const { SessionReader } = await import('../packages/agent-service/dist/session-reader.js');
    const workspace = { id: 'source-memory', name: 'Synthetic session', path: process.cwd() };
    const middle = Math.floor(count / 2);
    const link = internalMessageLink(workspace.id, sessionId, sessionMessageId(sessionId, middle));
    const source = { kind: 'message', sessionId, entryId: entry(middle), link: pinnedPiArkLink(link, entry(count - 1)) };
    const page = { link: internalSessionLink(workspace.id, sessionId), limit: 3 };
    const lookup = createRustSourceLookup();
    assert.equal(Boolean(lookup), mode === 'Rust', 'Check the release build of source_status');
    const replies = [];
    const reader = new SessionReader({ get: () => workspace }, undefined, lookup && {
        async index(...args) {
            // Record attempts even if the reader catches an error. Never retain the projected rows.
            const reply = { rows: undefined };
            replies.push(reply);
            const rows = await lookup.index(...args);
            if (Array.isArray(rows)) reply.rows = rows.length;
            return rows;
        },
        async query(request) {
            const status = await lookup.query(request);
            replies.push(status);
            return status;
        },
        close: () => lookup.close()
    });
    let worker;
    function observe({ process: child }) {
        child.once('spawn', () => {
            if (!child.spawnargs.includes('--worker')) return;
            assert.equal(worker, undefined, 'Worker restarted');
            assert.equal(child.spawnfile, fileURLToPath(new URL('../rust/session-pages/target/release/examples/source_status', import.meta.url)));
            worker = child;
            process.send(worker.pid);
        });
    }
    subscribe('child_process', observe);
    try {
        global.gc();
        await handshake('ready', 'run');
        for (let i = 0; i < queries; i++) {
            // Check adapter replies outside SessionReader: a fallback can produce the same result.
            if (mixed && i % 2 === 0) {
                const result = await reader.read(page);
                assert.deepEqual(replies.splice(0), lookup && i === 0 ? [{ rows: count }] : []);
                assert.equal(result.session.totalDisplayMessages, count);
                assert.equal(result.session.leafEntryId, entry(count - 1));
                assert.equal(result.pagination.total, count);
                assert.equal(result.messages.length, page.limit);
                for (const [j, message] of result.messages.entries()) {
                    const ordinal = count - page.limit + j;
                    assert.equal(message.entryId, entry(ordinal));
                    assert.equal(message.position, ordinal + 1);
                    assert.equal(message.content, content);
                }
            } else {
                assert.equal(await reader.memorySourceStatus(workspace, source), 'active');
                assert.deepEqual(replies.splice(0), lookup ? ['active'] : []);
            }
            assert.equal(Boolean(worker), Boolean(lookup));
        }
        await handshake('queried', 'gc');
        global.gc();
        await handshake('warm', 'clear');
    } finally {
        unsubscribe('child_process', observe);
        const closed = worker && once(worker, 'close', { signal: AbortSignal.timeout(5000) });
        reader.clearFileIndex();
        await closed;
    }
}

function memory(pid, parent) {
    assert.ok(Number.isSafeInteger(pid) && pid > 1, 'Missing PID');
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    assert.equal(Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]), parent, `Unexpected parent for PID ${pid}`);
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const pss = Number(/^Pss:\s+(\d+) kB$/m.exec(rollup)?.[1]);
    const swapPss = Number(/^SwapPss:\s+(\d+) kB$/m.exec(rollup)?.[1]);
    assert.ok(pss > 0 && swapPss >= 0, `Incomplete smaps_rollup for PID ${pid}`);
    return { pss, swapPss };
}

async function measure(mode, { cwd, count }) {
    const args = [mode, String(count)];
    if (mixed) args.push('--mixed');
    const child = fork(fileURLToPath(import.meta.url), args, {
        cwd, execArgv: ['--expose-gc'], timeout: 60000, killSignal: 'SIGKILL'
    });
    let workerPid, poll, sampleError, baseline, peak, warm, workerWarm, started, burstMs;
    let samples = 0, workerSamples = 0, lastSample, maxGapMs = 0;
    function sample() {
        const node = memory(child.pid, process.pid);
        if (!workerPid) return { combined: node };
        const worker = memory(workerPid, child.pid);
        return { worker, combined: { pss: node.pss + worker.pss, swapPss: node.swapPss + worker.swapPss } };
    }
    function record() {
        const now = performance.now();
        maxGapMs = Math.max(maxGapMs, now - lastSample);
        lastSample = now;
        const { combined, worker } = sample();
        samples++;
        if (worker) workerSamples++;
        if (!peak || combined.pss > peak.pss) peak = combined;
    }
    try {
        for await (const [message] of on(child, 'message', { close: ['exit'] })) {
            if (message === 'ready') {
                baseline = sample().combined;
                started = lastSample = performance.now();
                child.send('run');
                poll = setInterval(() => {
                    try { record(); } catch (error) {
                        sampleError = error;
                        clearInterval(poll);
                        child.kill('SIGKILL');
                    }
                }, intervalMs);
            } else if (Number.isSafeInteger(message)) {
                assert.ok(mode === 'Rust' && !workerPid && message > 1);
                workerPid = message;
                record();
            } else if (message === 'queried') {
                burstMs = +(performance.now() - started).toFixed(2);
                clearInterval(poll);
                assert.equal(Boolean(workerPid), mode === 'Rust');
                record(); // Include the end of the query burst, before the explicit GC.
                child.send('gc');
            } else {
                assert.equal(message, 'warm');
                ({ combined: warm, worker: workerWarm } = sample());
                child.send('clear');
            }
        }
        if (sampleError) throw sampleError;
        assert.equal(child.exitCode, 0, `${mode} child failed: ${child.signalCode ?? child.exitCode}`);
        assert.ok(baseline && peak && warm);
        return { mode, burstMs, samples, workerSamples, maxGapMs: +maxGapMs.toFixed(2), baseline, peak, warm, workerWarm };
    } finally {
        clearInterval(poll);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
}

assert.equal(process.platform, 'linux', 'Requires Linux /proc/<pid>/smaps_rollup');
if (process.send) {
    await runReader(process.argv[2], Number(process.argv[3]));
} else {
    const data = fixture();
    const modes = ['Node', 'Rust'];
    const runs = [];
    const pages = mixed ? Math.ceil(queries / 2) : 0;
    console.log({ node: process.version, ...data, queries, pages, statuses: queries - pages, rounds, intervalMs });
    console.log('KiB; peak = highest sampled combined Pss with concurrent SwapPss. Worker included from PID notification.');
    for (let i = 0; i < rounds * modes.length; i++) {
        const run = await measure(modes[i % modes.length], data);
        runs.push(run);
        console.log(JSON.stringify(run));
    }
    for (const mode of modes) {
        const rows = runs.filter(run => run.mode === mode);
        const median = (field, key) => rows.map(run => key ? run[field][key] : run[field]).sort((a, b) => a - b)[Math.floor(rounds / 2)];
        console.log(`${mode} median burst incl. checks and IPC: ${median('burstMs')} ms`);
        for (const field of ['baseline', 'peak', 'warm', 'workerWarm']) {
            if (rows[0][field]) console.log(`${mode} median ${field}: Pss ${median(field, 'pss')} KiB | SwapPss ${median(field, 'swapPss')} KiB`);
        }
    }
}
