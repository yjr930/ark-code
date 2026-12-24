const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: drain } = require('node:timers/promises');
require('@theia/core/shared/reflect-metadata');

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

function session(t, { local = false, connected = false, online = true, reply = () => state('waiting'), externalCommands = [] } = {}) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
    const body = createElement('body');
    const socket = Object.assign(new EventEmitter(), { connected, active: true, connect: t.mock.fn() });
    const events = new EventEmitter();
    const reload = t.mock.fn();
    const location = new URL(`file:///index.html?port=4000${local ? '' : '&localPort=3000'}#section`);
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
    const handlers = new Map();
    const definitions = new Map();
    const external = new Set(externalCommands);
    const executeCommand = t.mock.fn();
    contribution.commands = {
        registerCommand(command, handler) {
            handlers.set(command.id, handler);
            definitions.set(command.id, command);
            return { dispose: () => { handlers.delete(command.id); definitions.delete(command.id); } };
        },
        getCommand(id) {
            if (definitions.has(id)) {
                return definitions.get(id);
            }
            return external.has(id) ? { id } : undefined;
        },
        executeCommand,
        commandIds: [...external]
    };
    contribution.init();
    contribution.onStart();
    return {
        socket, events, enable, reload, actions, executeCommand, stop,
        handlers, definitions,
        command(id) { return handlers.get(id); },
        get phase() { return body.children[0]?.dataset.phase; },
        get status() { return body.children[0]?.children[0]?.textContent; },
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

test('the four remote palette commands use the Remote category and follow remote-page visibility', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    const expected = {
        'arkcode.remote.reconnect': 'Reconnect to Remote',
        'arkcode.remote.reload': 'Reload Remote Workspace',
        'arkcode.remote.reset': 'Reset Remote Connection',
        'arkcode.remote.disconnect': 'Close Remote Connection'
    };
    for (const [id, label] of Object.entries(expected)) {
        assert.equal(page.definitions.get(id).label, label);
        assert.equal(page.definitions.get(id).category, 'Remote');
        assert.equal(page.command(id).isVisible(), true);
        assert.equal(page.command(id).isEnabled(), true);
    }
});

test('the four remote palette commands hide on non-remote pages', async t => {
    const page = session(t, { local: true, connected: true, reply: () => undefined });
    await drain();
    for (const id of ['arkcode.remote.reconnect', 'arkcode.remote.reload', 'arkcode.remote.reset', 'arkcode.remote.disconnect']) {
        assert.equal(page.command(id).isVisible(), false);
        assert.equal(page.command(id).isEnabled(), false);
    }
});

test('reconnect sends retry even while the socket reports connected and a retry is pending', async t => {
    const retry = Promise.withResolvers();
    const page = session(t, { connected: true, reply: action => action === 'retry' ? retry.promise : state('connected') });
    await drain();
    page.command('arkcode.remote.reconnect').execute();
    assert.equal(page.actions.filter(action => action === 'retry').length, 1);
    page.command('arkcode.remote.reconnect').execute();
    assert.equal(page.actions.filter(action => action === 'retry').length, 2);
});

for (const phase of ['failed', 'authentication', 'paused']) {
    test(`reconnect sends retry when the backend reports ${phase}`, async t => {
        const page = session(t, { reply: () => state(phase) });
        await drain();
        page.command('arkcode.remote.reconnect').execute();
        assert.ok(page.actions.includes('retry'));
    });
}

test('reload forces requestReload regardless of latches, readiness and page activity', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.command('arkcode.remote.reload').execute();
    assert.equal(page.reload.mock.callCount(), 1);
    page.events.emit('page', { active: false });
    page.socket.emit('expired');
    assert.equal(page.reload.mock.callCount(), 1);
    page.command('arkcode.remote.reload').execute();
    assert.equal(page.reload.mock.callCount(), 2);
    page.events.emit('page', { active: true });
    assert.equal(page.reload.mock.callCount(), 3);
    page.command('arkcode.remote.reload').execute();
    assert.equal(page.reload.mock.callCount(), 4);
});

test('reset sends retry, waits for the request timeout and forces a reload', async t => {
    const retry = Promise.withResolvers();
    const page = session(t, { connected: true, reply: action => action === 'retry' ? retry.promise : state('connected') });
    await drain();
    const reset = page.command('arkcode.remote.reset').execute();
    assert.ok(page.actions.includes('retry'));
    await drain();
    assert.equal(page.reload.mock.callCount(), 0);
    await page.advance(5000);
    await reset;
    assert.equal(page.reload.mock.callCount(), 1);
});

test('reset forces a reload immediately when retry answers', async t => {
    const page = session(t, { connected: true, reply: action => state(action === 'retry' ? 'connecting' : 'connected') });
    await drain();
    await page.command('arkcode.remote.reset').execute();
    assert.ok(page.actions.includes('retry'));
    assert.equal(page.reload.mock.callCount(), 1);
});

test('disconnect executes remote.disconnect when that command is registered', async t => {
    const page = session(t, { connected: true, reply: () => state('connected'), externalCommands: ['remote.disconnect'] });
    await drain();
    page.command('arkcode.remote.disconnect').execute();
    assert.equal(page.executeCommand.mock.callCount(), 1);
    assert.deepEqual(page.executeCommand.mock.calls[0].arguments, ['remote.disconnect']);
    assert.equal(page.reload.mock.callCount(), 0);
});

test('disconnect reloads the local page with the local port when remote.disconnect is missing', async t => {
    const page = session(t, { connected: true, reply: () => state('connected') });
    await drain();
    page.command('arkcode.remote.disconnect').execute();
    assert.equal(page.reload.mock.callCount(), 1);
    assert.equal(page.reload.mock.calls[0].arguments[0], 'file:///index.html?port=3000');
});
