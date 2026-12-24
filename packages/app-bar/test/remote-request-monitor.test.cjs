const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
require('@theia/core/shared/reflect-metadata');
const { RpcProtocol } = require('@theia/core/lib/common/message-rpc/rpc-protocol');
const { RemoteRequestMonitor } = require('../lib/electron-browser/remote-request-monitor');

function createWriteBuffer() {
    const buffer = {
        writeUint8() { return buffer; },
        writeUint16() { return buffer; },
        writeUint32() { return buffer; },
        writeString() { return buffer; },
        writeBytes() { return buffer; },
        writeNumber() { return buffer; },
        writeLength() { return buffer; },
        writeRaw() { return buffer; },
        commit() {}
    };
    return buffer;
}

function createProtocol() {
    const closeListeners = [];
    const messageListeners = [];
    const channel = {
        onClose(listener) {
            closeListeners.push(listener);
            return { dispose: () => closeListeners.splice(closeListeners.indexOf(listener), 1) };
        },
        onMessage(listener) {
            messageListeners.push(listener);
            return { dispose: () => messageListeners.splice(messageListeners.indexOf(listener), 1) };
        },
        onError() { return { dispose() {} }; },
        getWriteBuffer: createWriteBuffer,
        close() {}
    };
    return new RpcProtocol(channel, undefined, { mode: 'clientOnly' });
}

test('constructing the monitor replaces sendRequest and dispose restores it', t => {
    const original = RpcProtocol.prototype.sendRequest;
    const monitor = new RemoteRequestMonitor();
    t.after(() => {
        monitor.dispose();
        RpcProtocol.prototype.sendRequest = original;
    });
    assert.notEqual(RpcProtocol.prototype.sendRequest, original);
    assert.deepEqual(monitor.activity, { pending: 0, oldestMs: 0 });
    monitor.dispose();
    assert.equal(RpcProtocol.prototype.sendRequest, original);
});

test('sendRequest tracks pending count and oldest elapsed time until reply', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
    const original = RpcProtocol.prototype.sendRequest;
    const monitor = new RemoteRequestMonitor();
    t.after(() => {
        monitor.dispose();
        assert.equal(RpcProtocol.prototype.sendRequest, original);
    });
    const protocol = createProtocol();
    const events = [];
    monitor.onDidChange(activity => events.push(activity));

    const request = protocol.sendRequest('slow', []);
    request.catch(() => {});
    assert.deepEqual(monitor.activity, { pending: 1, oldestMs: 0 });
    assert.deepEqual(events.at(-1), { pending: 1, oldestMs: 0 });

    t.mock.timers.tick(500);
    assert.deepEqual(monitor.activity, { pending: 1, oldestMs: 500 });
    assert.deepEqual(events.at(-1), { pending: 1, oldestMs: 500 });

    t.mock.timers.tick(700);
    assert.deepEqual(monitor.activity, { pending: 1, oldestMs: 1200 });

    protocol.handleReply(0, 'ok');
    assert.equal(await request, 'ok');
    await drain();
    assert.deepEqual(monitor.activity, { pending: 0, oldestMs: 0 });
    assert.deepEqual(events.at(-1), { pending: 0, oldestMs: 0 });
    assert.notEqual(events[0], events[1]);
});

test('a rejected reply drops the pending request and fires a change event', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
    const monitor = new RemoteRequestMonitor();
    t.after(() => monitor.dispose());
    const protocol = createProtocol();
    const events = [];
    monitor.onDidChange(activity => events.push(activity));

    const request = protocol.sendRequest('fail', []);
    const rejection = assert.rejects(request, /transport close/);
    assert.equal(monitor.activity.pending, 1);

    protocol.handleReplyErr(0, new Error('transport close'));
    await rejection;
    await drain();
    assert.deepEqual(monitor.activity, { pending: 0, oldestMs: 0 });
    assert.deepEqual(events.at(-1), { pending: 0, oldestMs: 0 });
});

test('multiple monitors share the tracker and restore sendRequest after the last dispose', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
    const original = RpcProtocol.prototype.sendRequest;
    const first = new RemoteRequestMonitor();
    const wrapper = RpcProtocol.prototype.sendRequest;
    const second = new RemoteRequestMonitor();
    t.after(() => {
        first.dispose();
        second.dispose();
        RpcProtocol.prototype.sendRequest = original;
    });
    assert.equal(RpcProtocol.prototype.sendRequest, wrapper);

    const protocol = createProtocol();
    const firstEvents = [];
    const secondEvents = [];
    first.onDidChange(activity => firstEvents.push(activity));
    second.onDidChange(activity => secondEvents.push(activity));
    const request = protocol.sendRequest('shared', []);
    request.catch(() => {});
    assert.equal(first.activity.pending, 1);
    assert.equal(second.activity.pending, 1);
    assert.equal(firstEvents.at(-1).pending, 1);
    assert.equal(secondEvents.at(-1).pending, 1);

    const pendingReply = protocol.handleReply(0, 'done');
    assert.equal(await request, 'done');
    await drain();
    assert.equal(pendingReply, undefined);
    assert.equal(first.activity.pending, 0);
    assert.equal(second.activity.pending, 0);

    first.dispose();
    assert.equal(RpcProtocol.prototype.sendRequest, wrapper);
    second.dispose();
    assert.equal(RpcProtocol.prototype.sendRequest, original);
});

test('a synchronous throw inside sendRequest leaves no pending entry', t => {
    const original = RpcProtocol.prototype.sendRequest;
    function throwing() {
        throw new Error('cannot write');
    }
    RpcProtocol.prototype.sendRequest = throwing;
    const monitor = new RemoteRequestMonitor();
    t.after(() => {
        monitor.dispose();
        RpcProtocol.prototype.sendRequest = original;
    });
    const protocol = createProtocol();

    assert.throws(() => protocol.sendRequest('explode', []), /cannot write/);
    assert.deepEqual(monitor.activity, { pending: 0, oldestMs: 0 });
    monitor.dispose();
    assert.equal(RpcProtocol.prototype.sendRequest, throwing);
});
