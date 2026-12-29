const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
require('@theia/core/shared/reflect-metadata');
const { FrontendApplicationConfigProvider } = require('@theia/core/lib/browser/frontend-application-config-provider');
const { SocketWriteBuffer } = require('@theia/core/lib/common/messaging/socket-write-buffer');
const { ElectronWebSocketConnectionSource } = require('@theia/core/lib/electron-browser/messaging/electron-ws-connection-source');
const { SshConnectionSource } = require('../lib/electron-browser/ssh-connection-source');

function session(t, { ssh = true, reloadOnReconnect = true } = {}) {
    const reload = t.mock.fn();
    const previous = globalThis.window;
    globalThis.window = { location: { reload } };
    t.after(() => { globalThis.window = previous; });
    FrontendApplicationConfigProvider.set({ reloadOnReconnect });

    // Socket.IO sends emit() to the server. Deliver server events separately.
    const socket = new EventEmitter();
    const manager = new EventEmitter();
    const engine = new EventEmitter();
    socket.io = manager;
    manager.engine = engine;
    socket.connected = false;
    const receive = socket.emit.bind(socket);
    socket.emit = t.mock.fn();
    socket.connect = t.mock.fn();
    socket.close = t.mock.fn();
    socket.send = t.mock.fn();
    const source = new ElectronWebSocketConnectionSource();
    source.createWebSocketUrl = () => 'ws://test.invalid';
    source.createWebSocket = t.mock.fn(() => socket);
    source.frontendIdProvider = { getId: () => 'frontend-id' };
    source.writeBuffer = new SocketWriteBuffer();
    source.openSocket();
    source.connectNewChannel();
    const flush = t.mock.method(source.writeBuffer, 'flush');
    const drain = t.mock.method(source.writeBuffer, 'drain');
    source.writeBuffer.buffer(Uint8Array.of(42));
    const required = t.mock.fn();
    const original = source.negogiateReconnect;
    const adapter = new SshConnectionSource(source);
    t.after(() => adapter.dispose());
    adapter.onReloadRequired(required);
    if (ssh) {
        adapter.enableSshRecovery();
    }
    return { adapter, source, original, socket, manager, engine, receive, flush, drain, required, reload };
}

test('the SSH adapter uses the open Electron socket and installs one instance hook', t => {
    const { adapter, source, original, socket } = session(t);
    const hook = source.negogiateReconnect;
    assert.notEqual(hook, original);
    assert.equal(ElectronWebSocketConnectionSource.prototype.negogiateReconnect, original);
    adapter.enableSshRecovery();
    assert.equal(source.negogiateReconnect, hook);
    assert.equal(adapter.socket, socket);
    assert.equal(adapter.onSocketDidOpen, source.onSocketDidOpen);
    assert.equal(adapter.onSocketDidClose, source.onSocketDidClose);
    assert.equal(source.createWebSocket.mock.callCount(), 1);
    assert.equal(socket.connect.mock.callCount(), 1);
});

test('SSH reconnect sends the frontend ID and flushes buffered writes once', t => {
    const { socket, receive, flush, required } = session(t);
    receive('connect');
    assert.deepEqual(socket.emit.mock.calls.map(call => call.arguments), [['reconnect', 'frontend-id']]);
    receive('reconnect', true);
    receive('reconnect', false);
    assert.equal(flush.mock.callCount(), 1);
    assert.deepEqual(socket.send.mock.calls.map(call => call.arguments), [[Uint8Array.of(42)]]);
    assert.equal(required.mock.callCount(), 0);
    assert.equal(socket.listenerCount('reconnect'), 0);
    assert.equal(socket.listenerCount('disconnect'), 1); // Theia's permanent listener.
});

test('expired SSH channel requests a guarded reload and discards writes across later reconnects', t => {
    const { source, socket, receive, flush, drain, required, reload } = session(t);
    receive('connect');
    receive('reconnect', false);
    assert.equal(drain.mock.callCount(), 1);
    assert.equal(required.mock.callCount(), 1);
    receive('disconnect');
    source.writeBuffer.buffer(Uint8Array.of(9));
    receive('connect');
    receive('reconnect', true);
    assert.equal(drain.mock.callCount(), 2);
    assert.equal(flush.mock.callCount(), 0);
    assert.equal(required.mock.callCount(), 1);
    assert.equal(reload.mock.callCount(), 0);
    assert.equal(socket.connect.mock.callCount(), 1); // openSocket only.
});

test('a disconnect cancels the pending negotiation and preserves writes for the next attempt', t => {
    const { socket, receive, flush, drain, required } = session(t);
    receive('connect');
    const [lateReply] = socket.listeners('reconnect');
    receive('disconnect');
    assert.equal(socket.listenerCount('reconnect'), 0);
    assert.equal(socket.listenerCount('disconnect'), 1);
    receive('connect');
    lateReply(false);
    receive('reconnect', true);
    assert.equal(required.mock.callCount(), 0);
    assert.equal(drain.mock.callCount(), 0);
    assert.equal(flush.mock.callCount(), 1);
});

test('disposing cancels the pending SSH reply, restores negotiation and leaves shutdown to Theia', t => {
    const { adapter, source, original, socket, receive, required, reload } = session(t);
    receive('connect');
    const [lateReply] = socket.listeners('reconnect');
    adapter.dispose();
    adapter.dispose();
    assert.equal(socket.listenerCount('reconnect'), 0);
    assert.equal(socket.listenerCount('disconnect'), 1);
    assert.equal(socket.close.mock.callCount(), 0);
    assert.equal(source.negogiateReconnect, original);
    assert.equal(Object.hasOwn(source, 'negogiateReconnect'), false);
    lateReply(false);
    assert.equal(required.mock.callCount(), 0);
    receive('connect');
    receive('reconnect', false);
    assert.equal(reload.mock.callCount(), 1);
    source.onStop();
    assert.equal(socket.close.mock.callCount(), 1);
});

test('repeated negotiation cycles replace listeners without leaking', t => {
    const { socket, receive, flush, required } = session(t);
    receive('connect');
    assert.equal(socket.listenerCount('reconnect'), 1);
    assert.equal(socket.listenerCount('disconnect'), 2);
    const [staleReply] = socket.listeners('reconnect');
    receive('connect');
    assert.equal(socket.listenerCount('reconnect'), 1);
    assert.equal(socket.listenerCount('disconnect'), 2);
    staleReply(false);
    assert.equal(required.mock.callCount(), 0);
    receive('connect');
    assert.equal(socket.listenerCount('reconnect'), 1);
    assert.equal(socket.listenerCount('disconnect'), 2);
    receive('reconnect', true);
    assert.equal(socket.listenerCount('reconnect'), 0);
    assert.equal(socket.listenerCount('disconnect'), 1);
    assert.equal(flush.mock.callCount(), 1);
    assert.equal(required.mock.callCount(), 0);
});

test('repeated socket open cycles keep the expired channel drained and request reload once', t => {
    const { socket, receive, drain, flush, required } = session(t);
    receive('connect');
    receive('reconnect', false);
    assert.equal(required.mock.callCount(), 1);
    assert.equal(drain.mock.callCount(), 1);
    for (const expectedDrains of [2, 3]) {
        receive('disconnect');
        receive('connect');
        assert.equal(drain.mock.callCount(), expectedDrains);
        assert.equal(flush.mock.callCount(), 0);
        assert.equal(required.mock.callCount(), 1);
        assert.equal(socket.listenerCount('reconnect'), 0);
        assert.equal(socket.listenerCount('disconnect'), 1);
    }
});

test('reconnectNow disconnects and reconnects a disconnected socket', t => {
    const { adapter, socket } = session(t);
    const order = [];
    socket.connected = false;
    socket.disconnect = t.mock.fn(() => order.push('disconnect'));
    socket.connect = t.mock.fn(() => order.push('connect'));
    adapter.reconnectNow();
    assert.deepEqual(order, ['disconnect', 'connect']);
    assert.equal(socket.disconnect.mock.callCount(), 1);
    assert.equal(socket.connect.mock.callCount(), 1);
});

test('reconnectNow leaves a connected socket and a disposed adapter alone', t => {
    const { adapter, socket } = session(t);
    socket.connected = true;
    socket.disconnect = t.mock.fn();
    socket.connect = t.mock.fn();
    adapter.reconnectNow();
    assert.equal(socket.disconnect.mock.callCount(), 0);
    assert.equal(socket.connect.mock.callCount(), 0);
    socket.connected = false;
    adapter.dispose();
    adapter.reconnectNow();
    assert.equal(socket.disconnect.mock.callCount(), 0);
    assert.equal(socket.connect.mock.callCount(), 0);
});

test('reconnectNow tolerates missing disconnect and throwing socket methods', t => {
    const { adapter, socket } = session(t);
    socket.connected = false;
    socket.disconnect = undefined;
    socket.connect = t.mock.fn();
    adapter.reconnectNow();
    assert.equal(socket.connect.mock.callCount(), 1);
    socket.disconnect = t.mock.fn(() => { throw new Error('already closing'); });
    socket.connect = t.mock.fn(() => { throw new Error('already connecting'); });
    assert.doesNotThrow(() => adapter.reconnectNow());
    assert.equal(socket.disconnect.mock.callCount(), 1);
    assert.equal(socket.connect.mock.callCount(), 1);
});

test('disposing cleans the reconnect and disconnect listeners of every pending attempt', t => {
    const { adapter, source, original, socket, receive } = session(t);
    receive('connect');
    receive('connect');
    assert.equal(socket.listenerCount('reconnect'), 1);
    assert.equal(socket.listenerCount('disconnect'), 2);
    adapter.dispose();
    assert.equal(socket.listenerCount('reconnect'), 0);
    assert.equal(socket.listenerCount('disconnect'), 1);
    assert.equal(source.negogiateReconnect, original);
});

test('local reconnect keeps Theia’s direct reload behavior', t => {
    const { source, original, receive, required, reload } = session(t, { ssh: false });
    assert.equal(source.negogiateReconnect, original);
    assert.equal(Object.hasOwn(source, 'negogiateReconnect'), false);
    receive('connect');
    receive('reconnect', false);
    assert.equal(reload.mock.callCount(), 1);
    assert.equal(required.mock.callCount(), 0);
});

test('heartbeats from the manager and engine keep the connection live', t => {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const { adapter, socket, manager, engine } = session(t);
    socket.connected = true;
    assert.equal(adapter.checkLiveness(), false);
    manager.emit('open');
    assert.equal(manager.listenerCount('open'), 1);
    assert.equal(engine.listenerCount('heartbeat'), 1);
    assert.equal(engine.listenerCount('open'), 1);
    now += 40_000;
    assert.equal(adapter.checkLiveness(), false);
    engine.emit('heartbeat');
    now += 40_000;
    assert.equal(adapter.checkLiveness(), false);
    now += 10_000;
    engine.emit('open');
    now += 40_000;
    assert.equal(adapter.checkLiveness(), false);
});

test('checkLiveness forces a reconnect when the last heartbeat is older than 45 seconds', t => {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    const { adapter, socket, manager } = session(t);
    socket.connected = true;
    manager.emit('open');
    now += 45_000;
    assert.equal(adapter.checkLiveness(), false);
    const order = [];
    socket.disconnect = t.mock.fn(() => order.push('disconnect'));
    socket.connect = t.mock.fn(() => order.push('connect'));
    now += 1;
    assert.equal(adapter.checkLiveness(), true);
    assert.deepEqual(order, ['disconnect', 'connect']);
    socket.connected = false;
    assert.equal(adapter.checkLiveness(), false);
});

test('repeated manager open events replace engine listeners without leaking', t => {
    const { socket, manager, engine } = session(t);
    socket.connected = true;
    manager.emit('open');
    manager.emit('open');
    assert.equal(engine.listenerCount('heartbeat'), 1);
    assert.equal(engine.listenerCount('open'), 1);
    assert.equal(manager.listenerCount('open'), 1);
    const next = new EventEmitter();
    manager.engine = next;
    manager.emit('open');
    assert.equal(engine.listenerCount('heartbeat'), 0);
    assert.equal(engine.listenerCount('open'), 0);
    assert.equal(next.listenerCount('heartbeat'), 1);
    assert.equal(next.listenerCount('open'), 1);
});

test('enabling SSH recovery on a connected socket attaches engine listeners', t => {
    const { adapter, socket, manager, engine } = session(t, { ssh: false });
    socket.connected = true;
    manager.emit('open');
    assert.equal(engine.listenerCount('heartbeat'), 0);
    adapter.enableSshRecovery();
    assert.equal(manager.listenerCount('open'), 1);
    assert.equal(engine.listenerCount('heartbeat'), 1);
    assert.equal(engine.listenerCount('open'), 1);
});

test('dispose removes manager and engine heartbeat listeners', t => {
    const { adapter, socket, manager, engine } = session(t);
    socket.connected = true;
    manager.emit('open');
    assert.equal(manager.listenerCount('open'), 1);
    assert.equal(engine.listenerCount('heartbeat'), 1);
    adapter.dispose();
    assert.equal(manager.listenerCount('open'), 0);
    assert.equal(engine.listenerCount('heartbeat'), 0);
    assert.equal(engine.listenerCount('open'), 0);
    assert.equal(adapter.checkLiveness(), false);
});

test('SSH delegates to Theia when reloadOnReconnect is disabled', t => {
    const { adapter, source, receive, required, flush } = session(t, { ssh: false, reloadOnReconnect: false });
    const negotiate = t.mock.method(source, 'negogiateReconnect');
    adapter.enableSshRecovery();
    receive('connect');
    assert.equal(negotiate.mock.callCount(), 1);
    assert.equal(negotiate.mock.calls[0].this, source);
    receive('reconnect', true);
    assert.equal(flush.mock.callCount(), 1);
    assert.equal(required.mock.callCount(), 0);
    adapter.dispose();
    assert.equal(source.negogiateReconnect, negotiate);
});
