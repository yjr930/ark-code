const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
require('@theia/core/shared/reflect-metadata');
const { FrontendApplicationConfigProvider } = require('@theia/core/lib/browser/frontend-application-config-provider');
const { SocketWriteBuffer } = require('@theia/core/lib/common/messaging/socket-write-buffer');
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
    const source = new SshConnectionSource();
    source.createWebSocketUrl = () => 'ws://test.invalid';
    source.createWebSocket = () => socket;
    source.frontendIdProvider = { getId: () => 'frontend-id' };
    source.writeBuffer = new SocketWriteBuffer();
    source.openSocket();
    source.connectNewChannel();
    const flush = t.mock.method(source.writeBuffer, 'flush');
    const drain = t.mock.method(source.writeBuffer, 'drain');
    source.writeBuffer.buffer(Uint8Array.of(42));
    const required = t.mock.fn();
    source.onReloadRequired(required);
    if (ssh) {
        source.enableSshRecovery();
    }
    return { source, socket, receive, flush, drain, required, reload };
}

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

test('onStop removes pending SSH listeners and retains Electron socket shutdown', t => {
    const { source, socket, receive, required } = session(t);
    receive('connect');
    source.onStop();
    assert.equal(socket.listenerCount('reconnect'), 0);
    assert.equal(socket.listenerCount('disconnect'), 1);
    assert.equal(socket.close.mock.callCount(), 1);
    receive('reconnect', false);
    assert.equal(required.mock.callCount(), 0);
});

test('local reconnect keeps Theia’s direct reload behavior', t => {
    const { receive, required, reload } = session(t, { ssh: false });
    receive('connect');
    receive('reconnect', false);
    assert.equal(reload.mock.callCount(), 1);
    assert.equal(required.mock.callCount(), 0);
});

test('SSH delegates to Theia when reloadOnReconnect is disabled', t => {
    const { source, receive, required } = session(t, { reloadOnReconnect: false });
    const parent = Object.getPrototypeOf(SshConnectionSource.prototype);
    const negotiate = t.mock.method(parent, 'negogiateReconnect', () => {});
    receive('connect');
    assert.equal(negotiate.mock.callCount(), 1);
    assert.equal(negotiate.mock.calls[0].this, source);
    assert.equal(required.mock.callCount(), 0);
});
