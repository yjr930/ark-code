import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const client = new URL('../packages/agents/src/ui/client/', import.meta.url);
const modules = new Map([['react', {}]]);
function load(id) {
    if (modules.has(id)) return modules.get(id);
    const filename = fileURLToPath(new URL(`${id}.ts`, client));
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    });
    const exports = {};
    compileFunction(outputText, ['exports', 'require'], { filename })(exports, load);
    modules.set(id, exports);
    return exports;
}

const { AgentsClientStore } = load('./agents-client');
const { estimateSnapshotBytes, flushSessionCache } = load('./session-cache');
const MiB = 1024 * 1024;

async function fixture(t, service = {}, workspace) {
    const store = new AgentsClientStore({ async closeSession() {}, ...service });
    t.after(() => store.dispose());
    const sessions = Array.from({ length: 80 }, (_, i) => ({ id: `s${i}` }));
    await store.loadInitialState({ sessions, runtime: { workspace } });
    return store;
}

function snapshot(id, length = 10, fields = {}) {
    return {
        id, messages: [{ role: 'user', content: 'x'.repeat(length) }], totalDisplayMessages: 1,
        isIdle: true, isStreaming: false, queue: [], queueRevision: 0, rollbackEntryId: 'latest', ...fields
    };
}

function receive(store, id, length, fields) {
    store.onFrame({ type: 'snapshot', sessionId: id, snapshot: snapshot(id, length, fields) });
}

function pressure(store) {
    for (let i = 40; i < 64; i++) receive(store, `s${i}`);
}

function assertEmptyPayload(view) {
    assert.ok(!view.snapshot && view.compactSnapshot === undefined, view.sessionId);
}

// Inspect the actual view payloads independently of the store's LRU accounting.
function checkIdle(store) {
    const idle = [...store.views.values()].filter(view => view.sessionId !== store.getState().activeSessionId
        && (view.snapshot || view.compactSnapshot !== undefined));
    assert.ok(idle.length <= 16);
    assert.equal(store.idleSnapshotBytes.size, idle.length);
    let total = 0;
    for (const view of idle) {
        assert.ok(!view.snapshot || view.compactSnapshot === undefined);
        const bytes = view.snapshot ? estimateSnapshotBytes(view.snapshot) : view.compactSnapshot.length * 2;
        assert.equal(store.idleSnapshotBytes.get(view.sessionId), bytes);
        total += bytes;
    }
    assert.ok(total <= 16 * MiB);
    return idle.length;
}

test('switching at capacity promotes the destination before evicting and preserves shell state', async t => {
    const store = await fixture(t);
    const questions = [{ status: 'answered', answers: [] }];
    store.onFrame({ type: 'status', sessions: [{ id: 's1', state: 'ready', updateRevision: 1, statusRevision: 1 }] });
    for (let i = 0; i <= 16; i++) {
        const id = `s${i}`;
        store.setActiveSession(id);
        receive(store, id, 10, { questions });
    }
    store.setReasoningHidden('s1', true);
    store.setError('s1', 'saved error');
    const before = store.getSessionView('s1');
    assert.equal(checkIdle(store), 16);
    store.setActiveSession('s0');
    assert.equal(store.getSessionView('s0').snapshot.id, 's0');
    assert.equal(checkIdle(store), 16);
    store.setActiveSession('s17');
    const cold = store.getSessionView('s1');
    assertEmptyPayload(cold);
    assert.deepEqual(cold, { ...before, snapshot: undefined, compactSnapshot: undefined });
    assert.ok(store.hiddenReasoning.has('s1'));
    assert.ok(store.getSessionView('s0').snapshot);
    assert.equal(checkIdle(store), 16);
});

test('one byte limit spans compact strings and objects; replacement, activation and oversized payloads release ownership', async t => {
    const store = await fixture(t);
    let serializations = 0;
    receive(store, 's0', 3 * MiB, { toJSON() { serializations++; return { ...this, toJSON: undefined }; } });
    receive(store, 's1', 4.75 * MiB);
    receive(store, 's2', 0.375 * MiB);
    assert.equal(checkIdle(store), 3);
    for (let i = 0; i < 10; i++) receive(store, 's2', 0.375 * MiB);
    assert.equal(serializations, 1);
    receive(store, 's3', 0.25 * MiB);
    assertEmptyPayload(store.getSessionView('s0'));
    assert.equal(checkIdle(store), 3);
    assert.ok(store.getSessionView('s1').compactSnapshot);
    store.setActiveSession('s1');
    assert.equal(store.getSessionView('s1').snapshot.messages[0].content.length, 4.75 * MiB);
    assert.ok(store.getSessionView('s1').compactSnapshot === undefined);
    assert.ok(!('compactTexts' in store));
    receive(store, 's4', 9 * MiB);
    assertEmptyPayload(store.getSessionView('s4'));
    assert.equal(checkIdle(store), 2);
    store.setActiveSession(undefined);
    receive(store, 's1', 10);
    assert.equal(checkIdle(store), 3);
});

test('switch-back uses the display cache when retained and waits for the service on a cache miss', async t => {
    const opens = new Map();
    const store = await fixture(t, { openSession: id => new Promise(resolve => opens.set(id, resolve)) }, { id: 'workspace' });
    receive(store, 's0', 10, { name: 'cached' });
    for (let i = 1; i <= 3; i++) receive(store, `s${i}`, 3 * MiB);
    await flushSessionCache();
    for (const id of ['s0', 's1']) {
        assertEmptyPayload(store.getSessionView(id));
        store.setActiveSession(id);
        const opening = store.openSession(id);
        const pending = store.getSessionView(id);
        assert.ok(pending.loading);
        if (id === 's0') {
            assert.ok(pending.cached);
            assert.equal(pending.snapshot.name, 'cached');
        } else assertEmptyPayload(pending);
        const live = snapshot(id, 10, { name: 'service' });
        opens.get(id)(live);
        await opening;
        const restored = store.getSessionView(id);
        assert.equal(restored.snapshot, live);
        assert.ok(!restored.cached && !restored.loading);
    }
});

test('a background open protects the cached view through a failure until a live snapshot replaces it', async t => {
    let rejectOpen;
    const store = await fixture(t, {
        openSession: () => new Promise((_, reject) => { rejectOpen = reject; })
    }, { id: 'offline' });
    receive(store, 's0');
    await store.closeSession('s0');
    const opening = store.openSession('s0');
    pressure(store);
    const pending = store.getSessionView('s0');
    assert.ok(pending.loading && pending.cached && pending.snapshot);
    rejectOpen(new Error('offline'));
    await assert.rejects(opening, /offline/);
    pressure(store);
    const failed = store.getSessionView('s0');
    assert.ok(!failed.loading && failed.cached && failed.snapshot);
    assert.equal(failed.error, 'offline');
    receive(store, 's0');
    pressure(store);
    assertEmptyPayload(store.getSessionView('s0'));
});

test('protected views remain intact under pressure; finished work returns to the idle limits', async t => {
    let finishCommand;
    let finishOpen;
    const store = await fixture(t, {
        abort: () => new Promise(resolve => { finishCommand = resolve; }),
        openSession: () => new Promise(resolve => { finishOpen = resolve; })
    });
    const protectedFields = [
        { isIdle: false }, { isStreaming: true }, { activity: { type: 'reload' } },
        { queue: [{ text: 'queued' }] }, { approvals: [{}] }, { backgroundQuestions: [{ status: 'pending' }] },
        { questions: [{ status: 'pending' }] }, { waitingForAnswer: true }, { waitingForApproval: true },
        { messageSliceOffset: 0 }, { leafEntryId: 'history' }, { targetMessageId: 'target' },
        { rollback: { draft: 'restore' } }, { subagents: { runs: [{ tasks: [{ state: 'running' }] }] } }
    ];
    protectedFields.forEach((fields, i) => receive(store, `s${i}`, MiB, fields));
    store.draftSessions = { workspace: 's20' };
    store.setActiveSession('s21');
    for (let i = 20; i <= 28; i++) receive(store, `s${i}`);
    const command = store.abort('s22');
    const opening = store.openSession('s23');
    receive(store, 's23'); // The stream can deliver a snapshot before the opening RPC settles.
    store.onFrame({ type: 'event', sessionId: 's24', event: { type: 'message_update', message: { role: 'assistant', content: 'delta' } } });
    store.onFrame({ type: 'event', sessionId: 's25', event: { type: 'auto_retry_start' } });
    store.onFrame({ type: 'status', sessions: [
        { id: 's26', state: 'running' }, { id: 's27', state: 'ready', waitingForAnswer: true },
        { id: 's28', state: 'ready', waitingForApproval: true }
    ] });
    const protectedIds = [...store.views.keys()];
    pressure(store);
    for (const id of protectedIds) {
        assert.ok(store.getSessionView(id).snapshot, id);
        assert.ok(!store.idleSnapshotBytes.has(id), id);
    }
    store.onFrame({ type: 'event', sessionId: 's24', event: { type: 'agent_settled' } });
    assert.equal(store.getSessionView('s24').snapshot.messages.at(-1).content, 'delta');
    store.onFrame({ type: 'status', sessions: [{ id: 's26', state: 'ready' }] });
    finishOpen(snapshot('s23'));
    finishCommand();
    await Promise.all([opening, command]);
    pressure(store);
    for (const id of ['s22', 's23', 's24', 's26']) assertEmptyPayload(store.getSessionView(id));
    assert.equal(store.idleSnapshotBytes.size, 16);
});

test('new interactions and streaming frames protect previously compacted payloads', async t => {
    const store = await fixture(t);
    for (const id of ['s0', 's1', 's2']) receive(store, id, MiB);
    store.onFrame({ type: 'queue', sessionId: 's0', queue: [{ text: 'next' }], queueRevision: 1 });
    store.onFrame({ type: 'questions', sessionId: 's1', questions: [{ status: 'pending' }] });
    store.onFrame({ type: 'event', sessionId: 's2', event: { type: 'agent_start' } });
    pressure(store);
    assert.equal(store.getSessionView('s0').snapshot.queue[0].text, 'next');
    assert.ok(store.getSessionView('s1').snapshot.waitingForAnswer);
    assert.ok(store.getSessionView('s2').snapshot.isStreaming);
    store.onFrame({ type: 'queue', sessionId: 's0', queue: [], queueRevision: 2 });
    store.onFrame({ type: 'questions', sessionId: 's1', questions: [] });
    store.onFrame({ type: 'event', sessionId: 's2', event: { type: 'agent_settled' } });
    assert.equal(checkIdle(store), 16);
});

test('close, deletion and disposal release LRU entries even with late RPC replies', async t => {
    let complete;
    const store = await fixture(t, { setModel: () => new Promise(resolve => { complete = resolve; }) });
    for (const id of ['s0', 's1', 's2']) receive(store, id, MiB);
    await store.closeSession('s0');
    store.onFrame({ type: 'sessionDeleted', sessionId: 's1' });
    assert.equal(checkIdle(store), 1);
    const pending = store.setModel('s3', 'provider', 'model');
    store.dispose();
    complete(snapshot('s3'));
    await pending;
    assert.equal(store.views.size, 0);
    assert.equal(store.idleSnapshotBytes.size, 0);
});
