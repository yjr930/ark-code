// Opt-in: build agent-service first, then run node scripts/session-display-benchmark.mjs from app/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { AgentService, SESSION_IDLE_TIMEOUT_MS } from '../packages/agent-service/dist/agents.js';

const sessions = 8;
const count = 2000;
const workspace = { id: 'synthetic', path: 'synthetic' };
const cursor = { stream: 2, start: count - 20, delivered: count };

function message(session, index) {
    const timestamp = Date.UTC(2026, 0, 1) + index * 1000;
    const file = `src/module-${session}/request-${Math.floor(index / 2)}.ts`;
    if (index % 2 === 0) {
        return { role: 'user', timestamp, content: `Review ${file} for cancellation during a retry. Which cases should the tests cover?` };
    }
    const text = `In ${file}, check the signal before scheduling a retry and cancel the timer on abort. Test cancellation during backoff with a fake clock. Advance past the retry deadline and assert that the transport received only the initial request.`;
    return {
        role: 'assistant', timestamp, content: [{ type: 'text', text }], api: 'openai-responses',
        provider: 'synthetic', model: 'review', stopReason: 'stop',
        usage: { input: 32, output: 60, cacheRead: 0, cacheWrite: 0, totalTokens: 92,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    };
}

function addSession(service, index) {
    const manager = SessionManager.inMemory(workspace.path);
    for (let i = 0; i < count; i++) manager.appendMessage(message(index, i));
    const sessionId = manager.getSessionId();
    // Seed an already connected client: connect() itself would project before the baseline.
    const socket = { send() {} };
    const client = { ...cursor };
    const handle = {
        workspace, runtimeState: 'ready', lastUsedAt: Date.now(), clients: new Map([[socket, client]]), unsubscribe() {},
        activeOperations: 0, pendingQuestions: new Map(), pendingApprovals: new Map(), queue: [], rebuildingQueue: false,
        session: {
            sessionId, sessionManager: manager, isIdle: true, pendingMessageCount: 0, clearQueue() {}, dispose() {},
            extensionRunner: { getAllRegisteredTools: () => [], async emit() {} }
        }
    };
    const key = `${workspace.id}:${sessionId}`;
    service.handles.set(key, handle);
    const entries = manager.getEntries();
    return () => {
        assert.equal(service.handles.get(key), handle);
        assert.equal(handle.clients.get(socket), client);
        assert.deepEqual(client, cursor);
        assert.equal(handle.session.sessionManager, manager);
        assert.equal(manager.getLeafEntry(), entries.at(-1));
        const current = manager.getEntries();
        assert.equal(current.length, count);
        assert.ok(current.every((entry, i) => entry === entries[i]));
    };
}

// Projection references stay local to this call and the service cache.
function project(service) {
    for (const handle of service.handles.values()) {
        const messages = service.snapshotMessages(handle);
        assert.equal(messages.length, count);
        assert.equal(messages.at(-1).entryId, handle.session.sessionManager.getLeafId());
        assert.equal(service.snapshotQuestions(handle, messages), handle.displayQuestions);
        assert.equal(handle.displayQuestions.length, 0);
    }
}

function verify(service, checks, cached) {
    const stats = service.memoryStats().sessions;
    assert.equal(stats.loaded, sessions);
    assert.equal(stats.connected, sessions);
    assert.equal(stats.cachedDisplayMessages, cached);
    for (const check of checks) check();
    if (!cached) for (const handle of service.handles.values()) {
        assert.equal(handle.displayMessages, undefined);
        assert.equal(handle.displayQuestions, undefined);
    }
}

function heapUsed() {
    globalThis.gc();
    return process.memoryUsage().heapUsed;
}

async function trial() {
    const service = new AgentService({ getModelContextWindow: () => 128000 }, {});
    try {
        const checks = Array.from({ length: sessions }, (_, index) => addSession(service, index));
        verify(service, checks, 0);
        const baseline = heapUsed();
        project(service);
        verify(service, checks, sessions * count);
        const projected = heapUsed();
        const old = Date.now() - Math.max(60000, SESSION_IDLE_TIMEOUT_MS + 1);
        for (const handle of service.handles.values()) handle.lastUsedAt = old;
        assert.equal(await service.sweepIdleSessions(), 0);
        verify(service, checks, 0);
        const swept = heapUsed();
        project(service);
        verify(service, checks, sessions * count);
        return { baseline, projected, swept, reduction: projected - swept };
    } finally {
        await service.dispose();
    }
}

const [, script, mode] = process.argv;
if (mode === '--trial') {
    console.log(JSON.stringify(await trial()));
} else {
    assert.equal(mode, undefined, 'Usage: node scripts/session-display-benchmark.mjs');
    const rows = Array.from({ length: 3 }, () => JSON.parse(execFileSync(process.execPath,
        ['--expose-gc', script, '--trial'], { encoding: 'utf8' })));
    const median = key => (rows.map(row => row[key]).sort((a, b) => a - b)[1] / 2 ** 20).toFixed(2);
    console.log(`Node ${process.version} ${process.platform} ${process.arch}; ${sessions} connected idle sessions × ${count} messages; SDK entries, cursors and rebuild verified.`);
    console.log(`Post-GC heapUsed (MiB), medians over ${rows.length} fresh processes: baseline ${median('baseline')} | projected ${median('projected')} | swept ${median('swept')} | paired projected minus swept ${median('reduction')}`);
}
