import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AgentsClientStore } from '../lib/ui/client/agents-client.js';

const snapshot = name => ({ id: 'selected', name, messages: [], isIdle: true, isStreaming: false });

function fixture(t, options = { remote: true }) {
    const state = {
        runtime: { workspace: { id: t.name } },
        sessions: ['selected', 'other'].map(id => ({ id, modified: new Date().toISOString() })),
        groups: [{ id: 'group' }],
        settings: {}
    };
    const requests = [];
    const service = {
        getState: t.mock.fn(async () => state),
        listSessions: async () => state.sessions,
        fetchSessionSnapshot: t.mock.fn(async id => ({ ...snapshot(id), id })),
        openSession: (id, options) => {
            const request = Promise.withResolvers();
            requests.push({ id, options, ...request });
            return request.promise;
        }
    };
    const store = new AgentsClientStore(service, undefined, options);
    t.after(() => store.dispose());
    const select = options => {
        store.setActiveSession('selected');
        return store.openSession('selected', options);
    };
    return { store, service, state, requests, select, view: () => store.getSessionView('selected') };
}

test('remote workspace selection reuses the returned state and skips prefetch on every list load', async t => {
    const { store, service, state } = fixture(t);
    await store.loadInitialState(state);
    assert.equal(service.getState.mock.callCount(), 0);
    assert.equal(store.getState().workspace, state.runtime.workspace);
    assert.deepEqual(store.getState().sessions, state.sessions);
    assert.deepEqual(store.getState().groups, state.groups);
    assert.equal(store.getState().settings, state.settings);
    assert.equal(store.getState().sessionsLoaded, true);
    await store.loadSessions();
    await store.loadInitialState();
    assert.equal(service.getState.mock.callCount(), 1);
    assert.equal(service.fetchSessionSnapshot.mock.callCount(), 0);
});

test('remote selection displays the saved transcript until the new snapshot arrives', async t => {
    const first = fixture(t);
    await first.store.loadInitialState(first.state);
    const opening = first.select();
    first.requests[0].resolve(snapshot('saved'));
    await opening;

    const next = fixture(t);
    await next.store.loadInitialState(next.state);
    const reopening = next.select();
    assert.equal(next.view().snapshot.name, 'saved');
    assert.equal(next.view().cached, true);
    assert.equal(next.view().loading, true);
    next.requests[0].resolve(snapshot('fresh'));
    await reopening;
    assert.equal(next.view().snapshot.name, 'fresh');
    assert.ok(!next.view().cached);
    assert.equal(next.view().loading, false);
});

test('remote RPC timeout ends loading after 30 seconds and reselect retries immediately', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { store, state, select, requests, view } = fixture(t);
    await store.loadInitialState(state);
    const timedOut = assert.rejects(select(), /timed out after 30 seconds/);
    t.mock.timers.tick(29_999);
    await setImmediate();
    assert.equal(view().loading, true);
    t.mock.timers.tick(1);
    await timedOut;
    assert.equal(view().loading, false);
    assert.match(view().error, /select the session again to retry/i);

    const retry = select({ message: 'target' });
    assert.equal(view().loading, true);
    assert.equal(view().error, undefined);
    assert.equal(requests[1].id, 'selected');
    assert.deepEqual(requests[1].options, { message: 'target' });
    requests[1].resolve(snapshot('retry'));
    await retry;
    requests[0].resolve(snapshot('late'));
    await setImmediate();
    assert.equal(view().snapshot.name, 'retry');
    assert.equal(view().loading, false);
});

test('a pushed snapshot survives a stalled remote RPC and a delayed RPC reply', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { store, state, select, requests, view } = fixture(t);
    await store.loadInitialState(state);
    const pushed = snapshot('pushed');
    const timedOut = assert.rejects(select(), /timed out/);
    store.onFrame({ type: 'snapshot', sessionId: 'selected', snapshot: pushed });
    t.mock.timers.tick(30_000);
    await timedOut;
    assert.equal(view().snapshot, pushed);
    assert.equal(view().loading, false);
    assert.equal(view().error, undefined);

    const reopening = select();
    store.onFrame({ type: 'snapshot', sessionId: 'selected', snapshot: pushed });
    requests[1].resolve(snapshot('older'));
    await reopening;
    assert.equal(view().snapshot, pushed);
});

test('an older remote timeout leaves a newer request loading', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { store, state, select, requests, view } = fixture(t);
    await store.loadInitialState(state);
    const first = assert.rejects(select(), /timed out/);
    t.mock.timers.tick(10_000);
    const second = select();
    t.mock.timers.tick(20_000);
    await first;
    assert.equal(view().loading, true);
    assert.equal(view().error, undefined);
    requests[1].resolve(snapshot('newer'));
    await second;
    assert.equal(view().snapshot.name, 'newer');
});

test('remote completion and rejection clear their timers', async t => {
    const { store, state, select, requests, view } = fixture(t);
    await store.loadInitialState(state);
    const scheduled = t.mock.method(globalThis, 'setTimeout', () => Symbol());
    const cleared = t.mock.method(globalThis, 'clearTimeout', () => {});
    const success = select();
    requests[0].resolve(snapshot('loaded'));
    await success;
    const failure = select();
    requests[1].reject(new Error('Disconnected'));
    await assert.rejects(failure, /Disconnected/);
    assert.equal(view().error, 'Disconnected');
    assert.equal(scheduled.mock.callCount(), 2);
    assert.deepEqual(cleared.mock.calls.map(call => call.arguments[0]), scheduled.mock.calls.map(call => call.result));
});

test('the default local store prefetches and allows a slow open to finish', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { store, service, select, requests, view } = fixture(t, {});
    await store.loadInitialState();
    assert.equal(service.getState.mock.callCount(), 1);
    assert.equal(service.fetchSessionSnapshot.mock.callCount(), 2);
    const opening = select();
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(view().loading, true);
    requests[0].resolve(snapshot('local'));
    await opening;
    assert.equal(view().snapshot.name, 'local');
    assert.equal(view().error, undefined);
});
