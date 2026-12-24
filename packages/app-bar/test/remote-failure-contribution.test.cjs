const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: drain } = require('node:timers/promises');
require('@theia/core/shared/reflect-metadata');
const { RemoteFailureContribution } = require('../lib/electron-browser/remote-failure-contribution');

function session(t, { local = false, connected = true, online = true, answer = () => undefined } = {}) {
    const events = new EventEmitter();
    const location = new URL(`file:///index.html?port=4000${local ? '' : '&localPort=3000'}`);
    const window = {
        location,
        addEventListener: events.on.bind(events),
        removeEventListener: events.off.bind(events)
    };
    const documentEvents = new EventEmitter();
    const document = {
        addEventListener: documentEvents.on.bind(documentEvents),
        removeEventListener: documentEvents.off.bind(documentEvents)
    };
    const globals = { window, location, navigator: { onLine: online }, document };
    const contribution = new RemoteFailureContribution();
    t.after(() => contribution.onStop());
    for (const [key, value] of Object.entries(globals)) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
    }
    contribution.source = { socket: { connected } };
    const messages = [];
    contribution.messages = {
        error(text, ...actions) {
            messages.push({ text, actions });
            return Promise.resolve(answer({ text, actions }));
        }
    };
    const executed = [];
    contribution.commands = {
        executeCommand(id, ...args) {
            executed.push({ id, args });
            return Promise.resolve();
        }
    };
    contribution.onStart();
    return {
        events, messages, executed, contribution,
        reject(reason) {
            events.emit('unhandledrejection', { reason });
        }
    };
}

test('a connection failure offers Reconnect and executes the reconnect command', async t => {
    const page = session(t, { connected: false, answer: () => 'Reconnect' });
    page.reject(new Error('Failed to create folder'));
    await drain();
    await drain();
    assert.equal(page.messages.length, 1);
    assert.match(page.messages[0].text, /^Remote connection lost\. The operation did not complete \(Failed to create folder\)\.$/);
    assert.deepEqual(page.messages[0].actions, ['Reconnect']);
    assert.deepEqual(page.executed.map(entry => entry.id), ['arkcode.remote.reconnect']);
});

test('a reconnecting channel message counts as a connection failure on a connected socket', async t => {
    const page = session(t, { connected: true });
    page.reject(new Error('reconnecting channel'));
    await drain();
    assert.equal(page.messages.length, 1);
    assert.ok(page.messages[0].text.includes('Remote connection lost'));
    assert.deepEqual(page.messages[0].actions, ['Reconnect']);
    assert.deepEqual(page.executed, []);
});

test('a non-connection failure shows the operation error without an action', async t => {
    const page = session(t, { connected: true });
    page.reject(new Error('disk full'));
    await drain();
    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0].text, 'Operation failed: disk full');
    assert.deepEqual(page.messages[0].actions, []);
    assert.deepEqual(page.executed, []);
});

test('the same failure within ten seconds is shown once', async t => {
    const page = session(t, { connected: true });
    page.reject(new Error('disk full'));
    page.reject(new Error('disk full'));
    await drain();
    assert.equal(page.messages.length, 1);
    page.reject(new Error('disk full'));
    await drain();
    assert.equal(page.messages.length, 1);
});

test('cancellation errors and empty reasons are ignored', async t => {
    const page = session(t, { connected: true });
    const cancelError = new Error('operation aborted');
    cancelError.name = 'CancelError';
    const cancellationError = new Error('stopped');
    cancellationError.name = 'CancellationError';
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    page.reject(cancelError);
    page.reject(cancellationError);
    page.reject(abortError);
    page.reject(new Error('cancelled'));
    page.reject(new Error('canceled'));
    page.reject(new Error('Canceled'));
    page.reject(undefined);
    page.reject(null);
    page.reject(new Error(''));
    page.reject('');
    await drain();
    assert.deepEqual(page.messages, []);
});

test('a local page does not register an unhandledrejection listener', async t => {
    const page = session(t, { local: true, connected: true });
    assert.equal(page.events.listenerCount('unhandledrejection'), 0);
    page.reject(new Error('disk full'));
    await drain();
    assert.deepEqual(page.messages, []);
});

test('onStop removes the unhandledrejection listener', async t => {
    const page = session(t, { connected: true });
    assert.equal(page.events.listenerCount('unhandledrejection'), 1);
    page.contribution.onStop();
    assert.equal(page.events.listenerCount('unhandledrejection'), 0);
    page.reject(new Error('disk full'));
    await drain();
    assert.deepEqual(page.messages, []);
});
