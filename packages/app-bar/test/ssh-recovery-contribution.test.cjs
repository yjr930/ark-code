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

function session(t, { local = false, connected = false, online = true, reply = () => state('waiting') } = {}) {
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
    const globals = { window, location, navigator: { onLine: online }, document: { body, createElement } };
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
    contribution.source = {
        socket, enableSshRecovery: enable, onReloadRequired: listen('expired'),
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
    contribution.init();
    contribution.onStart();
    return {
        socket, events, enable, reload, actions, stop,
        get command() { return commands.get('arkcode.remote.reconnect'); },
        get phase() { return body.children[0]?.dataset.phase; },
        get buttons() { return body.children[0].children.filter(node => node.tag === 'button'); },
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
    assert.equal(page.command.isVisible(), false);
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
    assert.equal(page.command.isEnabled(), false);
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

test('manual retry works offline for a disconnected socket and suppresses duplicate attempts', async t => {
    const retry = Promise.withResolvers();
    const page = session(t, { connected: true, reply: action => action === 'retry' ? retry.promise : state('connected') });
    await drain();
    page.network(false);
    await drain();
    assert.equal(page.command.isEnabled(), false);
    page.socket.active = false;
    page.connect(false);
    assert.equal(page.command.isEnabled(), true);
    page.buttons[0].click();
    assert.equal(page.command.isEnabled(), false);
    page.command.execute();
    assert.equal(page.actions.filter(action => action === 'retry').length, 1);
    retry.resolve(state('connected', 1));
    await drain();
    assert.equal(page.socket.connect.mock.callCount(), 1);
});

test('socket recovery clears the outage, reports restoration and ignores a late retry result', async t => {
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
    assert.equal(page.command.isVisible(), false);
    const count = page.actions.length;
    retry.resolve(state('closed'));
    restored.resolve(state('waiting'));
    await page.advance(30000);
    assert.equal(page.actions.length, count);
    assert.equal(page.phase, undefined);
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
        assert.equal(page.command.isVisible(), false);
        assert.deepEqual(page.socket.eventNames(), []);
    });
}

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
    assert.deepEqual(page.socket.eventNames(), []);
    assert.equal(page.command, undefined);
    assert.equal(page.phase, undefined);
    assert.equal(page.actions.length, count);
});
