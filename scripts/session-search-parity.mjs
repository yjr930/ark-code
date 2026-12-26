// From app/: npm run build --workspace @arkcode/agent-service
// cargo build --release --locked --offline --manifest-path rust/session-pages/Cargo.toml --example session_search
// node scripts/session-search-parity.mjs [--measure]
import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createRustSessionSearch } from '../packages/agent-service/dist/rust-session-search.js';
import { sessionMessageId } from '../packages/agent-service/dist/session-display.js';
import { searchSessions } from '../packages/agent-service/dist/session-search.js';

const now = new Date().toISOString();
const day = join(fileURLToPath(new URL('../../.onetime/', import.meta.url)), now.slice(0, 10));
mkdirSync(day, { recursive: true });
const directory = mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-session-search-`));
const timestamp = '2026-03-01T12:30:00.000Z';
const all = { includeAssistant: true, includeUser: true, includeSubagent: true, includeToolCalls: true };
const text = value => ({ type: 'text', text: value });
const message = (role, content, extra) => ({ type: 'message', message: { role, content, ...extra } });
const user = content => message('user', content);
const assistant = content => message('assistant', content);
const compaction = summary => ({ type: 'compaction', summary, firstKeptEntryId: 'e0', tokensBefore: 999,
    systemMessage: { role: 'system', content: 'invisible', timestamp: 100 } });
let sessionCount = 0;
function workspace(id) {
    const path = join(directory, id);
    const sessions = join(path, '.arkcode', 'agents', 'sessions');
    mkdirSync(sessions, { recursive: true });
    return { id, name: id, path, sessions };
}
function fixture(ws, id, entries, { crlf = false, prefix = '', tail = '' } = {}) {
    const path = join(ws.sessions, `${prefix}${id}.jsonl`);
    const newline = crlf ? '\r\n' : '\n';
    const start = Date.parse(timestamp) + (++sessionCount * 100000);
    const rows = entries.map((entry, i) => JSON.stringify({
        id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, ...entry,
        ...(entry.message ? { message: { timestamp: start + i, ...entry.message } } : {}),
    }));
    const header = JSON.stringify({ type: 'session', version: 3, id, timestamp });
    writeFileSync(path, [header, '', ...rows, tail].join(newline), { flag: 'wx' });
    return path;
}

// Count both child processes and SDK opens. A passing comparison must have actually
// projected the valid files through Rust, even when every match is a title or absent.
let opens = 0, comparisons = 0;
const original = SessionManager.open;
SessionManager.open = function (...args) { opens++; return original.apply(this, args); };
const children = [];
function observe({ process: child }) {
    children.push(once(child, 'close', { signal: AbortSignal.timeout(5000) }));
}
async function pair(ws, query, filters = all, fallback = 0, times) {
    const input = { query, filters };
    process.env.ARKCODE_RUST_SESSION_SEARCH = '0';
    opens = 0;
    const before = performance.now();
    const expected = await searchSessions(ws, input);
    const middle = performance.now();
    assert.equal(opens, expected.scannedSessions);
    assert.equal(children.length, 0);
    process.env.ARKCODE_RUST_SESSION_SEARCH = '1';
    opens = 0;
    const actual = await searchSessions(ws, input);
    const end = performance.now();
    assert.deepEqual(actual, expected, `Parity: ${ws.id} ${JSON.stringify(input)}`);
    assert.equal(opens, fallback, `Unexpected SDK fallback: ${ws.id} ${JSON.stringify(input)}`);
    assert.equal(children.length, query.trim() ? 1 : 0);
    await Promise.all(children.splice(0));
    comparisons++;
    times?.push({ sdk: middle - before, rust: end - middle });
    return actual;
}

async function verify() {
    const ws = workspace('测试 workspace');
    const filePath = fixture(ws, 'main', [
        user([text('needle\nFIRST'), { type: 'image', data: 'invisible' }, text('Second\tBlock')]),
        assistant([text('abandoned needle')]),
        { type: 'model_change', provider: 'test', modelId: 'model', parentId: 'e0' },
        assistant([text('needle'), { type: 'thinking', thinking: 'invisible' }, text('Assistant'),
            { type: 'toolCall', name: 'search', arguments: { z: 'zeta', a: [true, 1e-7, { key: 'needle' }], 9: 'nine', 2: 'two' } },
            { type: 'toolCall', name: 'subagent', arguments: { task: 'invisible' } }]),
        message('toolResult', [text('tool needle')], { toolName: 'search' }),
        message('toolResult', [text('invisible')], { toolName: 'subagent' }),
        { type: 'branch_summary', summary: 'needle on branch', fromId: 'e1' },
        compaction('needle in compaction'),
        { type: 'custom_message', customType: 'project', content: 'invisible', display: true },
        { type: 'context_edit', targetId: 'e0', replacement: { content: 'invisible' } },
        { type: 'session_info', name: '  Needle Title  ' },
        { type: 'label', targetId: 'e0', label: 'invisible' },
    ], { crlf: true, prefix: 'dated_' });
    writeFileSync(join(ws.sessions, '..', 'sessions-meta.json'), JSON.stringify({ sessions: { main: { archived: true } } }));
    fixture(ws, 'child', [
        user('needle child'),
        { type: 'custom', customType: 'pi-ark.subagent-origin', data: {} },
        { ...assistant([text('needle child assistant'), { type: 'toolCall', name: 'invisible', arguments: {} }]), parentId: 'e0' },
        message('toolResult', 'invisible', { toolName: 'search' }),
        compaction('needle child summary'),
    ]);
    fixture(ws, 'unicode', [user('İ\u00a0KELVIN Σ ΟΣ 😀 𠜎'), user('中文 搜索对象'), user('deseret 𐐀'), user('only \ufeff spaces')]);
    fixture(ws, 'clips', [user('a'.repeat(300) + 'B'.repeat(200) + 'a'.repeat(300)), user('left\\quote"\nnext')]);
    fixture(ws, 'title', [{ type: 'session_info', name: 'needle named only' }]);
    fixture(ws, 'summary-content', [message('branchSummary', 'content after empty summary', { summary: '' })]);
    fixture(ws, 'blank', []);
    const full = await pair(ws, ' needle ');
    assert.equal(full.scannedSessions, 7);
    const main = full.groups.find(g => g.sessionId === 'main');
    assert.equal(main.archived, true);
    assert.equal(main.title, 'Needle Title');
    assert.deepEqual(main.matches.map(m => m.messageId), ['', ...[0, 3, 3, 4, 6, 7].map(i => sessionMessageId('main', i))]);
    assert.deepEqual(full.groups.find(g => g.sessionId === 'child').matches.map(m => m.category), Array(3).fill('subagent'));
    for (let mask = 0; mask < 16; mask++) {
        await pair(ws, 'NEEDLE', Object.fromEntries(Object.keys(all).map((key, i) => [key, Boolean(mask & (1 << i))])));
    }
    for (const query of ['FIRST Second Block', 'search two nine zeta true 1e-7 needle', 'needle assistant', '中文 搜索',
        'i\u0307 kelvin', 'ος', '😀 𠜎', '𐐨', 'only spaces', 'b'.repeat(200), 'left\\quote" next', 'content after empty summary']) {
        assert.equal((await pair(ws, query)).totalMatches, 1, query);
    }
    for (const query of ['abandoned', 'invisible', 'first  second', 'first\nsecond', '  ']) {
        assert.equal((await pair(ws, query)).totalMatches, 0, query);
    }
    await assert.rejects(searchSessions(ws, { query: 'a'.repeat(201), filters: all }), { statusCode: 400 });
    assert.equal(createRustSessionSearch(Date.now() - 1), undefined);
    // An unpaired UTF-16 surrogate in the request is outside serde_json's string domain.
    assert.equal((await pair(ws, '\ud83d', all, 7)).totalMatches, 1);

    const mixed = workspace('mixed');
    fixture(mixed, 'bad', [user('needle')], { tail: '{oops\n' });
    fixture(mixed, 'unknown', [user('needle'), { type: 'future' }]);
    fixture(mixed, 'lone', [user('needle \ud800')]);
    fixture(mixed, 'ok', [user('needle')]);
    assert.equal((await pair(mixed, 'needle', all, 3)).totalMatches, 4);

    const limits = workspace('limits');
    fixture(limits, 'dense', Array.from({ length: 6000 }, () => user('many')));
    const result = await pair(limits, 'many');
    assert.equal(result.totalMatches, 20);
    assert.equal(result.truncated, true);

    const total = workspace('total');
    for (let i = 0; i < 14; i++) fixture(total, `bulk${i}`, Array.from({ length: 18 }, () => user('popular')));
    const capped = await pair(total, 'popular');
    assert.equal(capped.totalMatches, 200);
    assert.equal(capped.truncated, true);
    assert.equal(capped.scannedSessions, 12);

    const stamp = statSync(filePath, { bigint: true });
    const worker = createRustSessionSearch(Date.now() + 3000);
    assert.ok(worker);
    try {
        const file = { filePath, summary: { id: 'main' }, stamp };
        const [scan] = await worker.scan([file], 'needle', all);
        assert.ok(scan.messages.length);
        const stale = { ...file, stamp: { ...stamp, mtimeNs: stamp.mtimeNs - 1n } };
        for (const query of ['needle', 'no-match']) {
            assert.deepEqual(await worker.scan([stale], query, { ...all, includeToolCalls: false }), [undefined]);
        }
    } finally {
        worker.close();
        await Promise.all(children.splice(0));
    }
}

async function measure() {
    const ws = workspace('measure');
    const entries = Array.from({ length: 1500 }, (_, i) => user('x'.repeat(1024) + (i === 750 ? ' sparse' : '')));
    let bytes = 0;
    for (let i = 0; i < 8; i++) bytes += statSync(fixture(ws, `perf${i}`, entries)).size;
    await pair(ws, 'sparse'); // warm the shared Session list cache
    const samples = [];
    for (let i = 0; i < 5; i++) assert.equal((await pair(ws, 'sparse', all, 0, samples)).totalMatches, 8);
    const median = key => samples.map(s => s[key]).sort((a, b) => a - b)[2].toFixed(1);
    console.log(`Sparse query, ${(bytes / 2 ** 20).toFixed(1)} MiB, 12000 rows, warm list, n=5: SDK ${median('sdk')} ms, Rust ${median('rust')} ms (median including worker startup)`);
}

process.env.ARKCODE_SOURCE_MODE = '1';
subscribe('child_process', observe);
try {
    await verify();
    if (process.argv.includes('--measure')) await measure();
    console.log(`Session search parity passed: ${comparisons} comparisons. Fixtures: ${directory}`);
} finally {
    unsubscribe('child_process', observe);
    SessionManager.open = original;
}
