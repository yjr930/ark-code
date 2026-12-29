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
    const requestReload = t.mock.fn();
    const location = new URL(`file:///index.html?port=4000${local ? '' : '&localPort=3000'}`);
    location.reload = reload;
    const dispatchEvent = t.mock.fn();
    const window = {
        location, setInterval, clearInterval, setTimeout, clearTimeout, dispatchEvent,
        addEventListener: events.on.bind(events), removeEventListener: events.off.bind(events),
        arkWorkspacePages: { onUpdate(listener) {
            events.on('page', listener);
            return () => events.off('page', listener);
        } },
        electronTheiaCore: { requestReload }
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
    const reconnectNow = t.mock.fn();
    const sourceDispose = t.mock.fn();
    contribution.source = {
        socket, checkLiveness, enableSshRecovery: enable, reconnectNow, dispose: sourceDispose,
        onReloadRequired: listen('expired'),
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
    const notices = [];
    contribution.messageService = { async showProgress(message) {
        const { promise: result, resolve: choose } = Promise.withResolvers();
        // Allow late results after cancellation to exercise stale action guards.
        const progress = { message, result, choose, cancel: t.mock.fn() };
        notices.push(progress);
        return progress;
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
        socket, events, enable, checkLiveness, reconnectNow, sourceDispose, document, documentEvents,
        reload, requestReload, dispatchEvent, actions, stop,
        notices, monitorEvents, pendingRequests(next) {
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
    assert.equal(page.enable.mock.callCount(), 1);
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
    assert.equal(page.requestReload.mock.callCount(), 0);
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
        assert.equal(page.enable.mock.callCount(), local ? 0 : 1);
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

test('healthy SSH stays silent for short RPC delays and shows one native notice per continuous stall', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    for (const oldestMs of [3000, 14999]) {
        page.pendingRequests({ pending: 7, oldestMs });
        assert.equal(page.notices.length, 0);
        assert.equal(page.document.body.children.length, 0);
    }
    page.pendingRequests({ pending: 7, oldestMs: 15000 });
    await drain();
    const [notice] = page.notices;
    assert.equal(notice.message.text, 'test.invalid: Waiting for the remote workspace…');
    assert.deepEqual(notice.message.actions, ['Reconnect Now', 'Close Remote Connection']);
    assert.equal(page.document.body.children.length, 0);
    await page.advance(7999);
    assert.equal(notice.cancel.mock.callCount(), 0);
    await page.advance(1);
    assert.equal(notice.cancel.mock.callCount(), 1);
    await page.advance(60000);
    page.pendingRequests({ pending: 2, oldestMs: 83000 });
    assert.equal(page.notices.length, 1);
    notice.choose('Reconnect Now');
    await drain();
    assert.deepEqual(page.actions, ['status']);
});

test('recovery cancels progress and the next stall waits for the notification cooldown', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.pendingRequests({ pending: 1, oldestMs: 15000 });
    await drain();
    page.pendingRequests({ pending: 0, oldestMs: 0 });
    assert.equal(page.notices[0].cancel.mock.callCount(), 1);
    await page.advance(59999);
    page.pendingRequests({ pending: 1, oldestMs: 20000 });
    assert.equal(page.notices.length, 1);
    await page.advance(1);
    page.pendingRequests({ pending: 1, oldestMs: 20001 });
    assert.equal(page.notices.length, 2);
    page.notices[0].choose('Close Remote Connection');
    await drain();
    assert.equal(page.requestReload.mock.callCount(), 0);
    page.notices[1].choose('Close Remote Connection');
    await drain();
    assert.deepEqual(page.requestReload.mock.calls[0].arguments, ['file:///index.html?port=3000']);
});

test('Reconnect Now starts a manual retry for the current stall', async t => {
    const page = session(t, { connected: true, reply: action => state(action === 'retry' ? 'connecting' : 'connected') });
    await drain();
    page.pendingRequests({ pending: 1, oldestMs: 15500 });
    page.notices[0].choose('Reconnect Now');
    await drain();
    assert.deepEqual(page.actions, ['status', 'retry']);
    assert.equal(page.phase, 'connecting');
    assert.equal(page.notices[0].cancel.mock.callCount(), 1);
});

test('disconnect cancels the activity notice and retains the outage banner', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.pendingRequests({ pending: 1, oldestMs: 15000 });
    await drain();
    page.connect(false);
    assert.equal(page.notices[0].cancel.mock.callCount(), 1);
    assert.equal(page.phase, 'connected');
    assert.equal(page.buttons[0].hidden, false);
});

test('stop cancels a progress handle delivered after teardown and ignores its action', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.pendingRequests({ pending: 1, oldestMs: 15000 });
    page.stop();
    page.notices[0].choose('Reconnect Now');
    await page.advance(10000);
    assert.equal(page.notices[0].cancel.mock.callCount(), 1);
    assert.deepEqual(page.actions, ['status']);
});

test('Reconnect Now is enabled during connecting and requests a retry', async t => {
    const retry = Promise.withResolvers();
    const page = session(t, { reply: action => action === 'retry' ? retry.promise : state('connecting') });
    await drain();
    assert.equal(page.phase, 'connecting');
    assert.equal(page.buttons[0].hidden, false);
    assert.equal(page.buttons[0].disabled, false);
    page.buttons[0].click();
    await drain();
    assert.equal(page.buttons[0].disabled, true);
    assert.ok(page.actions.includes('retry'));
    retry.resolve(state('connecting'));
    await drain();
    assert.equal(page.buttons[0].disabled, false);
});

test('a connected recovery reply forces a fresh socket connection when the socket is down', async t => {
    const page = session(t, { reply: action => state(action === 'retry' ? 'connected' : 'waiting', action === 'retry' ? 1 : 0) });
    await drain();
    assert.equal(page.socket.connected, false);
    page.command.execute();
    await drain();
    assert.equal(page.reconnectNow.mock.callCount(), 1);
});

test('onStart announces remote readiness so the preload overlay can hide', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    assert.equal(page.dispatchEvent.mock.callCount(), 1);
    assert.equal(page.dispatchEvent.mock.calls[0].arguments[0].type, 'arkcode:remote-ready');
});

test('local pages do not announce remote readiness', async t => {
    const page = session(t, { local: true, reply: () => undefined });
    await drain();
    assert.equal(page.dispatchEvent.mock.callCount(), 0);
    assert.equal(page.enable.mock.callCount(), 0);
});

test('stopMonitoring disposes the SSH connection source hook', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    assert.equal(page.sourceDispose.mock.callCount(), 0);
    page.stop();
    assert.equal(page.sourceDispose.mock.callCount(), 1);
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
