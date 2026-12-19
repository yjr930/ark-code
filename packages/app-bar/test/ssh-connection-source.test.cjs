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
    return { adapter, source, original, socket, receive, flush, drain, required, reload };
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

test('local reconnect keeps Theia’s direct reload behavior', t => {
    const { source, original, receive, required, reload } = session(t, { ssh: false });
    assert.equal(source.negogiateReconnect, original);
    assert.equal(Object.hasOwn(source, 'negogiateReconnect'), false);
    receive('connect');
    receive('reconnect', false);
    assert.equal(reload.mock.callCount(), 1);
    assert.equal(required.mock.callCount(), 0);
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
