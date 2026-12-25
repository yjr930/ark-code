// Opt-in: build agent-service first, then run node scripts/session-source-parity.mjs from app/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { internalMessageLink, pinnedPiArkLink } from '../packages/agent-service/dist/internal-links.js';
import { sessionMessageId } from '../packages/agent-service/dist/session-display.js';
import { SessionReader } from '../packages/agent-service/dist/session-reader.js';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const build = execFileSync('cargo', [
    'build', '--offline', '--locked', '--release', '--manifest-path', 'rust/session-pages/Cargo.toml',
    '--example', 'source_status', '--message-format=json'
], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const artifact = build.trim().split('\n').map(line => JSON.parse(line)).find(item =>
    item.reason === 'compiler-artifact' && item.target.name === 'source_status' &&
    item.target.kind.includes('example') && item.executable);
assert.ok(artifact, 'Cargo did not report the source_status example executable');

function rustStatus(file, sessionId, entryId, messageId, leafEntryId) {
    return execFileSync(artifact.executable, [file, sessionId, entryId, messageId, leafEntryId], {
        cwd, encoding: 'utf8', stdio: 'pipe'
    }).trim();
}

const now = new Date().toISOString();
const day = join(cwd, '..', '.onetime', now.slice(0, 10));
mkdirSync(day, { recursive: true });
const workspace = {
    id: 'source-parity', name: 'Session source parity',
    path: mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-session-source-parity-`))
};
const sessions = join(workspace.path, '.arkcode', 'agents', 'sessions');
mkdirSync(sessions, { recursive: true });
const reader = new SessionReader({ get: id => {
    assert.equal(id, workspace.id);
    return workspace;
} });

const timestamp = '2026-01-01T00:00:00.000Z';
function message(id, parentId) {
    return { type: 'message', id, parentId, timestamp, message: {
        role: 'user', content: id, timestamp: Date.parse(timestamp)
    } };
}

// The SDK counts all parsed non-header entries, including metadata and other branches.
const entries = [
    message('shared', null),
    { type: 'session_info', id: 'fork', parentId: 'shared', timestamp, name: 'Fork' },
    message('old', 'fork'),
    { type: 'custom', id: 'old-meta', parentId: 'old', timestamp, customType: 'parity' },
    message('old-tip', 'old-meta'),
    message('current', 'fork'),
    { type: 'custom', id: 'current-meta', parentId: 'current', timestamp, customType: 'parity' },
    message('current-tip', 'current-meta')
];

function writeSession(id, version, lines, separator) {
    const file = join(sessions, `${id}.jsonl`);
    const header = JSON.stringify({ type: 'session', version, id, timestamp });
    writeFileSync(file, [header, ...lines].join(separator), { flag: 'wx' });
    return file;
}

// Source entry, pinned leaf, expected status, optional different entry for the message ID.
const cases = [
    ['shared', 'shared', 'active'],
    ['shared', 'fork', 'active'],
    ['shared', 'current-tip', 'active'],
    ['current', 'current-meta', 'active'],
    ['current-tip', 'current-tip', 'active'],
    ['shared', 'old-tip', 'historical'],
    ['old', 'old', 'historical'],
    ['old', 'old-meta', 'historical'],
    ['old', 'old-tip', 'historical'],
    ['current', 'old-tip', 'missing'],
    ['old', 'current-tip', 'missing'],
    ['current-tip', 'current', 'missing'],
    ['shared', 'absent', 'missing'],
    ['absent', 'current-tip', 'missing', 'shared'],
    ['current-meta', 'current-tip', 'missing'],
    ['current', 'current-tip', 'missing', 'old']
];

let comparisons = 0;
for (const sessionId of ['parity', '会话-🚀']) {
    const lines = entries.map(entry => JSON.stringify(entry));
    const crlf = sessionId !== 'parity';
    if (crlf) lines.splice(2, 0, '', '{broken', '  '); // Leave the final message unterminated.
    else lines.push('');
    const file = writeSession(sessionId, 3, lines, crlf ? '\r\n' : '\n');
    for (const [entryId, leafEntryId, expected, idSource = entryId] of cases) {
        const ordinal = entries.findIndex(entry => entry.id === idSource);
        const messageId = sessionMessageId(sessionId, ordinal);
        const link = pinnedPiArkLink(internalMessageLink(workspace.id, sessionId, messageId), leafEntryId);
        const source = { kind: 'message', entryId, sessionId, link };
        const status = await reader.memorySourceStatus(workspace, source);
        const context = `${entryId} at ${link}`;
        assert.equal(status, expected, `SessionReader: ${context}`);
        assert.equal(rustStatus(file, sessionId, entryId, messageId, leafEntryId), status, `Rust: ${context}`);
        comparisons++;
    }
}

// Older formats require SDK migration. The example must signal unsupported input separately.
const legacy = writeSession('legacy', 2, [JSON.stringify(entries[0]), ''], '\n');
assert.throws(() => rustStatus(legacy, 'legacy', 'shared', sessionMessageId('legacy', 0), 'shared'),
    error => Number.isInteger(error.status) && error.status !== 0, 'Rust should reject v2');
console.log(`Session source parity passed: ${comparisons} comparisons and v2 rejection. Fixtures: ${workspace.path}`);
