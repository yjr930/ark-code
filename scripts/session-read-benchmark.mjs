// Opt-in: build agent-service first, then run node scripts/session-read-benchmark.mjs from app/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { internalSessionLink } from '../packages/agent-service/dist/internal-links.js';
import { sessionMessageId } from '../packages/agent-service/dist/session-display.js';
import { SessionReader } from '../packages/agent-service/dist/session-reader.js';

const sessionId = '00000000-0000-4000-8000-000000000001';
const count = 4000;
const sessions = path => join(path, '.arkcode', 'agents', 'sessions');
const entryId = i => i.toString(16).padStart(8, '0');
const content = i => `User message ${i}: `.padEnd(8192, 'x');

function* lines() {
    const start = Date.UTC(2026, 0, 1);
    yield JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date(start).toISOString() }) + '\n';
    for (let i = 0; i < count; i++) {
        const timestamp = start + i;
        yield JSON.stringify({
            type: 'message', id: entryId(i), parentId: i ? entryId(i - 1) : null,
            timestamp: new Date(timestamp).toISOString(), message: { role: 'user', content: content(i), timestamp }
        }) + '\n';
    }
}

async function fixture() {
    const now = new Date().toISOString();
    const day = fileURLToPath(new URL(`../../.onetime/${now.slice(0, 10)}/`, import.meta.url));
    await mkdir(day, { recursive: true });
    const path = await mkdtemp(join(day, `${now.slice(11, 19).replaceAll(':', '')}-session-read-`));
    await mkdir(sessions(path), { recursive: true });
    const file = join(sessions(path), `${sessionId}.jsonl`);
    await pipeline(lines(), createWriteStream(file, { flags: 'wx' }));
    console.log(`Fixture: ${file} (${count} user messages, ${((await stat(file)).size / 2 ** 20).toFixed(2)} MiB)`);
    return path;
}

// Reproduce the original closed-session load, then reuse the reader's SDK projection.
async function wholeFileManager(path) {
    const file = SessionManager.findById(path, sessionId, sessions(path));
    assert.ok(file);
    const entries = parseSessionEntries(await readFile(file, 'utf8'));
    assert.ok(entries.some(entry => entry.type === 'session' && entry.id === sessionId));
    return SessionManager.inMemory(path, undefined, entries);
}

async function trial(mode, path) {
    const workspace = { id: 'w0000000000000001', name: 'Synthetic session', path };
    const workspaces = { get: () => workspace };
    const input = { link: internalSessionLink(workspace.id, sessionId), limit: 1 };
    globalThis.gc();
    const base = process.resourceUsage().maxRSS / 1024;
    const start = performance.now();
    const manager = mode === 'whole-file' ? await wholeFileManager(path) : undefined;
    const reader = manager ? new SessionReader(workspaces, () => manager) : new SessionReader(workspaces);
    const result = await reader.read(input);
    const elapsed = performance.now() - start;
    const peak = process.resourceUsage().maxRSS / 1024;

    // Both modes must return the same complete active tail before a sample counts.
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].messageId, sessionMessageId(sessionId, count - 1));
    assert.equal(result.messages[0].content, content(count - 1));
    assert.equal(result.pagination.total, count);
    assert.equal(result.session.totalDisplayMessages, count);
    return { base, peak, growth: peak - base, elapsed };
}

const [, script, mode, path] = process.argv;
const modes = ['whole-file', 'closed-reader'];
if (mode) {
    assert.ok(modes.includes(mode) && path, 'Usage: node scripts/session-read-benchmark.mjs');
    console.log(JSON.stringify(await trial(mode, path)));
} else {
    const directory = await fixture();
    const trials = 3;
    const samples = new Map(modes.map(name => [name, []]));
    for (let round = 0; round < trials; round++) {
        for (const name of round % 2 ? [...modes].reverse() : modes) {
            const output = execFileSync(process.execPath, ['--expose-gc', script, name, directory], { encoding: 'utf8' });
            samples.get(name).push(JSON.parse(output));
        }
    }
    console.log(`Node ${process.version} ${process.platform} ${process.arch}; active tail (limit 1) verified; medians over ${trials} fresh processes per mode.`);
    console.log('maxRSS is the process high-water mark (KiB converted to MiB). Growth is the per-trial increase over the pre-read high-water mark.');
    for (const [name, rows] of samples) {
        const median = key => rows.map(row => row[key]).sort((a, b) => a - b)[Math.floor(trials / 2)].toFixed(2);
        console.log(`${name}: base ${median('base')} MiB | peak ${median('peak')} MiB | growth ${median('growth')} MiB | elapsed ${median('elapsed')} ms`);
    }
}
