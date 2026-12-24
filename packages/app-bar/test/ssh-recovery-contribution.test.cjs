const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: drain } = require('node:timers/promises');
require('@theia/core/shared/reflect-metadata');

// Leave the real port readers and disposables in place; Node has no CSS loader.
const css = require.resolve('../src/electron-browser/ssh-recovery.css');
const previous = require.cache[css];
require.cache[css] = { loaded: true, exports: {} };
after(() => previous ? require.cache[css] = previous : delete require.cache[css]);
const { SshRecoveryContribution } = require('../lib/electron-browser/ssh-recovery-contribution');

function createElement(tag) {
    return {
        tag, dataset: {}, children: [], setAttribute() {},
        append(...nodes) {
            for (const node of nodes) {
                this.children.push(node);
                node.remove = () => { this.children = this.children.filter(child => child !== node); };
            }
        },
        click() {
            assert.ok(!this.hidden && !this.disabled);
            this.onclick();
        }
    };
}

const state = (phase, attempt = 0) => ({ phase, name: 'test.invalid', attempt });

function session(t, { local = false, connected = false, online = true, pendingRequests = 0, oldestMs = 0, reply = () => state('waiting') } = {}) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
    const body = createElement('body');
    const socket = Object.assign(new EventEmitter(), { connected, active: true, connect: t.mock.fn() });
    const events = new EventEmitter();
    const reload = t.mock.fn();
    const location = new URL(`file:///index.html?port=4000${local ? '' : '&localPort=3000'}`);
    const window = {
        location, setInterval, clearInterval, setTimeout, clearTimeout,
        addEventListener: events.on.bind(events), removeEventListener: events.off.bind(events),
        arkWorkspacePages: { onUpdate(listener) {
            events.on('page', listener);
            return () => events.off('page', listener);
        } },
        electronTheiaCore: { requestReload: reload }
    };
    const documentEvents = new EventEmitter();
    const document = {
        body, createElement, visibilityState: 'visible',
        addEventListener: documentEvents.on.bind(documentEvents),
        removeEventListener: documentEvents.off.bind(documentEvents)
    };
    const globals = { window, location, navigator: { onLine: online }, document };
    const contribution = new SshRecoveryContribution();
    let stopped = false;
    function stop() {
        if (!stopped) contribution.onStop();
        stopped = true;
    }
    t.after(stop);
    for (const [key, value] of Object.entries(globals)) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
    }

    const listen = event => listener => {
        socket.on(event, listener);
        return { dispose: () => socket.off(event, listener) };
    };
    const enable = t.mock.fn();
    const checkLiveness = t.mock.fn(() => false);
    contribution.source = {
        socket, checkLiveness, enableSshRecovery: enable, onReloadRequired: listen('expired'),
        onSocketDidOpen: listen('connect'), onSocketDidClose: listen('disconnect')
    };
    const actions = [];
    const ports = new Set();
    contribution.recovery = { async recover(port, action) {
        ports.add(port);
        actions.push(action);
        return reply(action);
    } };
    t.after(() => assert.deepEqual([...ports], local ? [] : [4000]));
    const commands = new Map();
    contribution.commands = { registerCommand({ id }, handler) {
        commands.set(id, handler);
        return { dispose: () => commands.delete(id) };
    } };
    const monitorEvents = new EventEmitter();
    const activity = { pending: pendingRequests, oldestMs };
    contribution.requests = {
        get activity() { return { ...activity }; },
        onDidChange: listener => {
            monitorEvents.on('change', listener);
            return { dispose: () => monitorEvents.off('change', listener) };
        }
    };
    contribution.init();
    contribution.onStart();
    return {
        socket, events, enable, checkLiveness, document, documentEvents, reload, actions, stop,
        monitorEvents, pendingRequests(next) {
            Object.assign(activity, next);
            monitorEvents.emit('change');
        },
        get command() { return commands.get('arkcode.remote.reconnect'); },
        get phase() { return body.children[0]?.dataset.phase; },
        get status() { return body.children[0]?.children[0]?.textContent; },
        get buttons() { return body.children[0].children.filter(node => node.tag === 'button'); },
        get detail() { return body.children[0]?.children[1]?.textContent; },
        connect(value) {
            socket.connected = value;
            socket.emit(value ? 'connect' : 'disconnect');
        },
        network(value) {
            navigator.onLine = value;
            events.emit(value ? 'online' : 'offline');
        },
        async advance(ms) { t.mock.timers.tick(ms); await drain(); }
    };
}

test('the first socket open preserves the pending SSH identification request', async t => {
    const status = Promise.withResolvers();
    const page = session(t, { reply: () => status.promise });
    assert.deepEqual(page.actions, ['status']);
    assert.equal(page.enable.mock.callCount(), 0);
    assert.equal(page.phase, undefined);
    page.connect(true);
    status.resolve(state('connected', 1));
    await drain();
    assert.equal(page.enable.mock.callCount(), 1);
    assert.ok(page.actions.includes('restored'));
    assert.equal(page.command.isVisible(), true);
    assert.equal(page.command.isEnabled(), true);
    assert.equal(page.phase, undefined);
});

test('offline SSH waits for the network and resumes automatically when online', async t => {
    const page = session(t, { online: false, reply: action => state(action === 'online' ? 'connecting' : 'waiting') });
    await drain();
    await page.advance(3000);
    assert.equal(page.phase, 'offline');
    assert.ok(page.actions.every(action => action === 'status'));
    assert.equal(page.socket.connect.mock.callCount(), 0);
    page.network(true);
    await drain();
    assert.ok(page.actions.includes('online'));
    assert.equal(page.phase, 'connecting');
    assert.equal(page.command.isVisible(), true);
    assert.equal(page.command.isEnabled(), true);
});

test('pause supersedes an automatic attempt and survives network changes until manual retry', async t => {
    const stale = Promise.withResolvers();
    let phase = 'waiting';
    const page = session(t, { reply(action) {
        if (action === 'auto') return stale.promise;
        if (action === 'pause') phase = 'paused';
        if (action === 'retry') phase = 'connecting';
        return state(phase);
    } });
    await drain();
    assert.ok(page.actions.includes('auto'));
    const [, pause] = page.buttons;
    pause.click();
    await drain();
    stale.resolve(state('connecting'));
    await drain();
    assert.equal(page.phase, 'paused');
    const pausedAt = page.actions.length;
    page.network(false);
    page.network(true);
    await page.advance(3000);
    assert.ok(page.actions.slice(pausedAt).every(action => action === 'status'));
    assert.equal(page.command.isEnabled(), true);
    page.command.execute();
    await drain();
    assert.ok(page.actions.includes('retry'));
    assert.equal(page.phase, 'connecting');
});

test('manual retry works offline for a disconnected socket while the reconnect command bypasses duplicate suppression', async t => {
    const retry = Promise.withResolvers();
    const page = session(t, { connected: true, reply: action => action === 'retry' ? retry.promise : state('connected') });
    await drain();
    page.network(false);
    await drain();
    assert.equal(page.command.isVisible(), true);
    assert.equal(page.command.isEnabled(), true);
    page.socket.active = false;
    page.connect(false);
    assert.equal(page.command.isEnabled(), true);
    page.buttons[0].click();
    assert.equal(page.buttons[0].disabled, true);
    assert.equal(page.command.isEnabled(), true);
    page.command.execute();
    assert.equal(page.actions.filter(action => action === 'retry').length, 2);
    retry.resolve(state('connected', 1));
    await drain();
    assert.equal(page.socket.connect.mock.callCount(), 1);
});

test('socket recovery reports restoration, applies a non-connected reply and ignores a late retry result', async t => {
    const retry = Promise.withResolvers();
    const restored = Promise.withResolvers();
    const page = session(t, { connected: true, reply(action) {
        if (action === 'retry') return retry.promise;
        if (action === 'restored') return restored.promise;
        return state('connected');
    } });
    await drain();
    page.connect(false);
    await drain();
    assert.equal(page.command.isVisible(), true);
    page.command.execute();
    assert.ok(page.actions.includes('retry'));
    assert.ok(!page.actions.includes('restored'));
    page.connect(true);
    await drain();
    assert.ok(page.actions.includes('restored'));
    assert.equal(page.phase, undefined);
    assert.equal(page.command.isVisible(), true);
    const count = page.actions.length;
    retry.resolve(state('closed'));
    restored.resolve(state('waiting'));
    await drain();
    assert.equal(page.phase, 'waiting');
    const restoredCount = page.actions.length;
    await page.advance(1500);
    assert.equal(page.actions.length, restoredCount + 1);
    assert.equal(page.actions.at(-1), 'auto');
    assert.equal(page.reload.mock.callCount(), 0);
});

test('an expired SSH channel requests guarded reload only on the active connected page', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.events.emit('page', { active: false });
    page.connect(false);
    page.socket.emit('expired');
    page.connect(true);
    await drain();
    assert.equal(page.phase, 'reload');
    assert.equal(page.reload.mock.callCount(), 0);
    page.events.emit('page', { active: true });
    page.events.emit('page', { active: true });
    assert.equal(page.reload.mock.callCount(), 1);
    page.buttons[0].click(); // Electron may have deferred the automatic reload.
    assert.equal(page.reload.mock.callCount(), 2);
});

for (const local of [true, false]) {
    test(`${local ? 'local' : 'unknown remote'} pages keep their normal socket handling`, async t => {
        const page = session(t, { local, reply: () => undefined });
        await drain();
        page.network(false);
        page.network(true);
        page.connect(true);
        page.socket.emit('expired');
        await page.advance(30000);
        assert.deepEqual(page.actions, local ? [] : ['status']);
        assert.equal(page.enable.mock.callCount(), 0);
        assert.equal(page.reload.mock.callCount(), 0);
        assert.equal(page.phase, undefined);
        assert.equal(page.command.isVisible(), !local);
        assert.equal(page.command.isEnabled(), !local);
        assert.deepEqual(page.socket.eventNames(), []);
    });
}

test('automatic reload latch resets once per disconnect and reconnect episode', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.socket.emit('expired');
    assert.equal(page.reload.mock.callCount(), 1);
    page.socket.emit('expired');
    page.events.emit('page', { active: true });
    assert.equal(page.reload.mock.callCount(), 1);
    page.connect(false);
    await drain();
    page.connect(true);
    await drain();
    assert.equal(page.reload.mock.callCount(), 2);
    page.connect(false);
    await drain();
    page.connect(true);
    await drain();
    assert.equal(page.reload.mock.callCount(), 3);
});

test('online event requests online for a failed phase even when the socket reports connected', async t => {
    const page = session(t, { connected: true, reply: action => state(action === 'online' ? 'connected' : 'failed') });
    await drain();
    assert.equal(page.phase, 'failed');
    page.network(false);
    page.network(true);
    await drain();
    assert.ok(page.actions.includes('online'));
    assert.equal(page.phase, undefined);
});

test('online event refreshes a stale connected state after an offline period', async t => {
    const page = session(t, { connected: true, reply: action => state(action === 'online' ? 'waiting' : 'connected') });
    await drain();
    page.network(false);
    page.network(true);
    await drain();
    assert.ok(page.actions.includes('online'));
    assert.equal(page.phase, 'waiting');
});

test('focus triggers a liveness check and a status request when connected without polling', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    assert.deepEqual(page.actions, ['status']);
    page.events.emit('focus');
    await drain();
    assert.equal(page.checkLiveness.mock.callCount(), 1);
    assert.deepEqual(page.actions, ['status', 'status']);
    assert.equal(page.phase, undefined);
});

test('focus and visibility rechecks are throttled within five seconds', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.events.emit('focus');
    await drain();
    assert.equal(page.checkLiveness.mock.callCount(), 1);
    assert.equal(page.actions.length, 2);
    page.events.emit('focus');
    page.documentEvents.emit('visibilitychange');
    await drain();
    assert.equal(page.checkLiveness.mock.callCount(), 1);
    assert.equal(page.actions.length, 2);
    await page.advance(5000);
    page.documentEvents.emit('visibilitychange');
    await drain();
    assert.equal(page.checkLiveness.mock.callCount(), 2);
    assert.equal(page.actions.length, 3);
    assert.equal(page.actions.at(-1), 'status');
});

test('visibilitychange while hidden is ignored and a visible change rechecks', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    const count = page.actions.length;
    page.document.visibilityState = 'hidden';
    page.documentEvents.emit('visibilitychange');
    await drain();
    assert.equal(page.checkLiveness.mock.callCount(), 0);
    assert.equal(page.actions.length, count);
    page.document.visibilityState = 'visible';
    page.documentEvents.emit('visibilitychange');
    await drain();
    assert.equal(page.checkLiveness.mock.callCount(), 1);
    assert.equal(page.actions.length, count + 1);
    assert.equal(page.actions.at(-1), 'status');
});

test('onStop removes the focus and visibilitychange listeners', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    assert.equal(page.events.listenerCount('focus'), 1);
    assert.equal(page.documentEvents.listenerCount('visibilitychange'), 1);
    page.stop();
    assert.equal(page.events.listenerCount('focus'), 0);
    assert.equal(page.documentEvents.listenerCount('visibilitychange'), 0);
});

test('a timed out manual retry shows the local backend failure until a state change', async t => {
    const retry = Promise.withResolvers();
    const page = session(t, { connected: true, reply: action => action === 'retry' ? retry.promise : state('connected') });
    await drain();
    page.command.execute();
    await drain();
    assert.equal(page.phase, 'connecting');
    await page.advance(5000);
    assert.equal(page.phase, 'timeout');
    assert.match(page.status, /Local backend not responding/);
    assert.equal(page.command.isVisible(), true);
    assert.equal(page.command.isEnabled(), true);
    page.network(false);
    page.network(true);
    await drain();
    assert.notEqual(page.phase, 'timeout');
    assert.equal(page.phase, undefined);
});

test('pending requests below the activity notice threshold keep the banner hidden', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    assert.equal(page.phase, undefined);
    page.pendingRequests({ pending: 1, oldestMs: 1400 });
    assert.equal(page.phase, undefined);
    assert.equal(page.document.body.children.length, 0);
    page.pendingRequests({ pending: 0, oldestMs: 0 });
    assert.equal(page.phase, undefined);
});

test('slow pending requests show the activity banner with elapsed seconds and no retry button', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.pendingRequests({ pending: 2, oldestMs: 1600 });
    assert.equal(page.phase, 'activity');
    assert.match(page.status, /Waiting for the remote workspace/);
    assert.equal(page.detail, 'Pending requests: 2 · 1s');
    assert.equal(page.buttons[0].hidden, true);
    assert.equal(page.buttons[0].disabled, true);
    await page.advance(1000);
    page.pendingRequests({ pending: 2, oldestMs: 2600 });
    assert.equal(page.detail, 'Pending requests: 2 · 2s');
});

test('a long pending stall enables the reconnect button and sends a retry action', async t => {
    const page = session(t, { connected: true, reply: action => state(action === 'retry' ? 'connecting' : 'connected') });
    await drain();
    page.pendingRequests({ pending: 1, oldestMs: 15500 });
    assert.equal(page.phase, 'activity');
    assert.equal(page.detail, 'Pending requests: 1 · 15s');
    assert.equal(page.buttons[0].hidden, false);
    assert.equal(page.buttons[0].disabled, false);
    page.buttons[0].click();
    assert.ok(page.actions.includes('retry'));
    await drain();
});

test('the activity banner disappears once pending requests settle', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.pendingRequests({ pending: 1, oldestMs: 2000 });
    assert.equal(page.phase, 'activity');
    assert.equal(page.document.body.children.length, 1);
    page.pendingRequests({ pending: 0, oldestMs: 0 });
    assert.equal(page.phase, undefined);
    assert.equal(page.document.body.children.length, 0);
});

test('onStop disposes the command, listeners, banner and pending outage polling', async t => {
    const pending = Promise.withResolvers();
    const page = session(t, { reply: action => action === 'auto' ? pending.promise : state('waiting') });
    await drain();
    assert.equal(page.phase, 'waiting');
    const count = page.actions.length;
    page.stop();
    pending.resolve(state('closed'));
    await page.advance(30000);
    assert.deepEqual(page.events.eventNames(), []);
    assert.deepEqual(page.documentEvents.eventNames(), []);
    assert.deepEqual(page.socket.eventNames(), []);
    assert.equal(page.command, undefined);
    assert.equal(page.phase, undefined);
    assert.equal(page.actions.length, count);
});
