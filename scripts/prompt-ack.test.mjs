// Run from app/: node --test scripts/prompt-ack.test.mjs
// The agent service compiles to dist/ and the agents workspace to lib/.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { AgentService } from '../packages/agent-service/dist/agents.js';

const require = createRequire(import.meta.url);
const { SessionStream } = require('../packages/agents/lib/backend/agent-service/session-stream.js');

const workspace = { id: 'workspace', path: 'synthetic-workspace' };
const sessionId = 'session-1';

function fixture(t) {
    const service = new AgentService({ getModelContextWindow: () => 128000 }, {});
    t.after(() => service.dispose());
    const manager = SessionManager.inMemory(workspace.path);
    const frames = [];
    const followed = [];
    const delivered = [];
    const socket = { readyState: 1, OPEN: 1, bufferedAmount: 0, send(raw) { frames.push(JSON.parse(raw)); } };
    const session = {
        sessionId,
        sessionManager: manager,
        sessionName: 'test',
        sessionFile: undefined,
        isStreaming: true,
        isIdle: true,
        isCompacting: false,
        pendingMessageCount: 0,
        model: null,
        thinkingLevel: 'off',
        getSteeringMessages: () => [],
        getFollowUpMessages: () => [],
        getAvailableThinkingLevels: () => ['off'],
        getSessionStats: () => ({
            userMessages: 0, assistantMessages: 0, toolCalls: 0, totalMessages: 0,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0
        }),
        followUp: async (text) => { followed.push(text); return 'queued'; },
        prompt: async (text) => { delivered.push(text); },
        clearQueue() {},
        dispose() {},
        extensionRunner: { getAllRegisteredTools: () => [], getCommand: () => undefined, emit: async () => undefined }
    };
    const handle = {
        workspace,
        systemPromptAppend: '',
        session,
        pendingQuestions: new Map(),
        pendingApprovals: new Map(),
        clients: new Map([[socket, { start: 0 }]]),
        unsubscribe: () => undefined,
        queue: [],
        promptReceipts: new Map(),
        pendingPrompts: new Map(),
        rebuildingQueue: false,
        queueVersion: 0,
        queueRevision: 0,
        activeOperations: 0,
        lastUsedAt: Date.now(),
        runtimeState: 'ready',
        runtimeId: 'runtime-1',
        statusRevision: 0,
        updateRevision: 0,
        modelSpeed: { view: () => ({ requests: 0, live: false, inputMs: 0, outputMs: 0 }) },
        steeringDeliveries: [],
        projectInstructions: { mode: 'system', append: '' }
    };
    service.handles.set(`${workspace.id}:${sessionId}`, handle);
    return { service, handle, session, frames, followed, delivered };
}

test('a prompt with a clientId is queued and the queue items carry the clientId', async (t) => {
    const { service, handle, frames, followed } = fixture(t);
    const result = await service.prompt(workspace, sessionId, 'hello', [], 'client-1');
    assert.equal(result.disposition, 'queued');
    assert.ok(result.itemId);
    assert.equal(followed.length, 1);

    const queueFrame = frames.find((frame) => frame.type === 'queue-state' && frame.queue.length === 1);
    assert.deepEqual(queueFrame.queue, [{ id: result.itemId, mode: 'followUp', text: 'hello', clientId: 'client-1' }]);

    service.sendSnapshot(handle);
    const snapshot = frames.find((frame) => frame.type === 'snapshot');
    assert.deepEqual(snapshot.session.queue, [{ id: result.itemId, mode: 'followUp', text: 'hello', clientId: 'client-1' }]);
});

test('repeating a clientId returns the same item without queueing again', async (t) => {
    const { service, handle, frames, followed } = fixture(t);
    const first = await service.prompt(workspace, sessionId, 'hello', [], 'client-1');
    const broadcasts = frames.filter((frame) => frame.type === 'queue-state').length;

    const retry = await service.prompt(workspace, sessionId, 'hello', [], 'client-1');
    assert.deepEqual(retry, first);
    assert.equal(followed.length, 1);
    assert.equal(handle.queue.length, 1);
    assert.equal(frames.filter((frame) => frame.type === 'queue-state').length, broadcasts);

    const other = await service.prompt(workspace, sessionId, 'hello', [], 'client-2');
    assert.equal(other.disposition, 'queued');
    assert.notEqual(other.itemId, first.itemId);
    assert.equal(followed.length, 2);
    assert.deepEqual(service.queueState(handle).queue.map((item) => item.clientId), ['client-1', 'client-2']);
});

test('a prompt without a clientId still queues and has no clientId field', async (t) => {
    const { service, frames } = fixture(t);
    const result = await service.prompt(workspace, sessionId, 'plain', []);
    assert.equal(result.disposition, 'queued');
    assert.ok(result.itemId);

    const queueFrame = frames.find((frame) => frame.type === 'queue-state' && frame.queue.length === 1);
    assert.deepEqual(queueFrame.queue, [{ id: result.itemId, mode: 'followUp', text: 'plain' }]);
    assert.equal('clientId' in queueFrame.queue[0], false);
});

test('concurrent prompts with the same clientId submit once and share the itemId', async (t) => {
    const { service, handle, followed } = fixture(t);
    const results = await Promise.all([
        service.prompt(workspace, sessionId, 'hello', [], 'client-1'),
        service.prompt(workspace, sessionId, 'hello', [], 'client-1')
    ]);

    assert.equal(followed.length, 1);
    assert.equal(results[0].disposition, 'queued');
    assert.equal(results[1].disposition, 'queued');
    assert.ok(results[0].itemId);
    assert.equal(results[1].itemId, results[0].itemId);
    assert.deepEqual(handle.queue.filter((item) => item.clientId === 'client-1').map((item) => item.id), [results[0].itemId]);
    assert.equal(handle.pendingPrompts.size, 0);
});

test('an idle prompt is acknowledged when preflight accepts it, before the run settles', async (t) => {
    const { service, handle, session, delivered } = fixture(t);
    session.isStreaming = false;
    let releaseRun;
    const run = new Promise((resolve) => { releaseRun = resolve; });
    t.after(() => releaseRun());
    let calls = 0;
    session.prompt = (text, options) => {
        calls += 1;
        delivered.push(text);
        options.preflightResult?.('started');
        return run;
    };

    const result = await service.prompt(workspace, sessionId, 'hello', [], 'client-idle');
    assert.deepEqual(result, { disposition: 'delivered' });
    assert.equal(calls, 1);
    assert.equal(handle.promptReceipts.get('client-idle')?.status, 'delivered');
    assert.equal(handle.activeOperations, 1);

    const retry = await service.prompt(workspace, sessionId, 'hello', [], 'client-idle');
    assert.deepEqual(retry, { disposition: 'delivered' });
    assert.equal(calls, 1);
    assert.equal(delivered.length, 1);

    releaseRun();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(handle.activeOperations, 0);
});

test('a busy rejection before preflight falls back to the follow-up queue', async (t) => {
    const { service, handle, session, followed } = fixture(t);
    session.isStreaming = false;
    let calls = 0;
    session.prompt = async () => {
        calls += 1;
        throw new Error('Agent is already processing. Specify streamingBehavior (\'steer\' or \'followUp\') to queue the message.');
    };

    const result = await service.prompt(workspace, sessionId, 'hello', [], 'client-busy');
    assert.equal(calls, 1);
    assert.equal(result.disposition, 'queued');
    assert.ok(result.itemId);
    assert.deepEqual(followed, ['hello']);
    assert.equal(handle.runtimeState, 'ready');
    const receipt = handle.promptReceipts.get('client-busy');
    assert.equal(receipt?.status, 'queued');
    assert.equal(receipt?.itemId, result.itemId);
    assert.equal(handle.activeOperations, 0);
});

test('a run that rejects after acceptance marks the handle as error without an unhandled rejection', async (t) => {
    const { service, handle, session } = fixture(t);
    session.isStreaming = false;
    let rejectRun;
    session.prompt = (text, options) => {
        options.preflightResult?.('started');
        return new Promise((resolve, reject) => { rejectRun = reject; });
    };
    const rejections = [];
    const onRejection = (error) => rejections.push(error);
    process.on('unhandledRejection', onRejection);
    t.after(() => process.off('unhandledRejection', onRejection));

    const result = await service.prompt(workspace, sessionId, 'hello', [], 'client-run-error');
    assert.deepEqual(result, { disposition: 'delivered' });
    assert.equal(handle.runtimeState, 'ready');

    rejectRun(new Error('provider failed'));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(handle.runtimeState, 'error');
    assert.equal(handle.errorMessage, 'provider failed');
    assert.equal(handle.activeOperations, 0);
    assert.equal(handle.promptReceipts.get('client-run-error')?.status, 'delivered');
    assert.deepEqual(rejections, []);
});

test('a rejected prompt stores no receipt', async (t) => {
    const { service, handle, session } = fixture(t);
    session.isStreaming = false;
    session.prompt = async () => { throw new Error('The service rejected this prompt'); };

    await assert.rejects(service.prompt(workspace, sessionId, 'bad', [], 'client-bad'), /The service rejected this prompt/);
    assert.equal(handle.promptReceipts.has('client-bad'), false);
});

test('the IDE backend maps prompt-ack frames and keeps the queue clientId', () => {
    const emitted = [];
    const stream = new SessionStream(sessionId, () => { throw new Error('unused'); }, (frame) => emitted.push(frame));

    stream.handleMessage(JSON.stringify({ type: 'prompt-ack', clientId: 'client-1', status: 'queued', itemId: 'item-1' }));
    stream.handleMessage(JSON.stringify({ type: 'prompt-ack', clientId: 'client-2', status: 'delivered' }));
    stream.handleMessage(JSON.stringify({ type: 'prompt-ack', clientId: 'client-3', status: 'rejected', error: 'nope' }));
    stream.handleMessage(JSON.stringify({
        type: 'queue-state',
        queue: [{ id: 'item-1', mode: 'followUp', text: 'hello', clientId: 'client-1' }],
        queueRevision: 3
    }));

    assert.deepEqual(emitted, [
        { type: 'promptAck', sessionId, clientId: 'client-1', status: 'queued', itemId: 'item-1' },
        { type: 'promptAck', sessionId, clientId: 'client-2', status: 'delivered' },
        { type: 'promptAck', sessionId, clientId: 'client-3', status: 'rejected', error: 'nope' },
        { type: 'queue', sessionId, queue: [{ id: 'item-1', mode: 'followUp', text: 'hello', clientId: 'client-1' }], queueRevision: 3 }
    ]);
});
