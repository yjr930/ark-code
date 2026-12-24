const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createConnection } = require('node:net');
require('@theia/core/shared/reflect-metadata');
const { RemoteConnectionService } = require('@theia/remote/lib/electron-node/remote-connection-service');
const { SshTunnels } = require('../lib/node/ssh-tunnels');

const drain = () => new Promise(resolve => setImmediate(resolve));
const target = { host: 'test.invalid', user: 'tester' };

class FakeRemote {
    name = target.host;
    client = new EventEmitter();
    disposed = false;

    constructor(id) { this.id = id; }
    onDidDisconnect(listener) {
        this.client.on('disconnect', listener);
        return { dispose: () => this.client.off('disconnect', listener) };
    }
    forwardOut(socket) {
        // A single-byte reply identifies which SSH connection received the request.
        socket.on('data', () => socket.write(this.id));
    }
    dispose() {
        this.disposed = true;
        this.client.emit('close');
    }
}

async function session(t) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const connections = new RemoteConnectionService();
    const tunnels = new SshTunnels(connections);
    t.after(() => tunnels.onStop());
    const original = new FakeRemote('A');
    const port = Number(await tunnels.open({ ...target }, original));
    const registered = () => connections.getConnectionFromPort(port);
    const attempts = [];
    function connect(options, interactive, signal, expectedHost, activity) {
        const pending = Promise.withResolvers();
        attempts.push({ options, interactive, signal, expectedHost, activity, ...pending });
        return pending.promise;
    }
    function client() {
        const socket = createConnection({ host: '127.0.0.1', port });
        t.after(() => socket.destroy());
        return socket;
    }
    const recover = (action = 'status') => tunnels.recover(port, action, connect);
    return { tunnels, original, port, registered, attempts, client, recover };
}

async function reply(socket) {
    const response = once(socket, 'data', { signal: AbortSignal.timeout(5000) });
    socket.write('?');
    const [data] = await response;
    return data.toString();
}

test('loss drops forwarded sockets and reattaches a new SSH connection on the original port', async t => {
    const { tunnels, original, port, registered, client, recover, attempts } = await session(t);
    assert.equal(registered(), original);
    const page = client();
    assert.equal(await reply(page), 'A');
    const closed = once(page, 'close', { signal: AbortSignal.timeout(5000) });
    original.client.emit('disconnect');
    await closed;
    assert.equal(registered(), undefined);
    assert.equal(recover().phase, 'waiting');
    // The listener keeps the port reserved but drops new sockets until SSH returns.
    await once(client(), 'close', { signal: AbortSignal.timeout(5000) });
    assert.equal(recover('online').phase, 'connecting');
    assert.equal(attempts[0].interactive, false);
    assert.deepEqual(attempts[0].options, target);
    const replacement = new FakeRemote('B');
    attempts[0].resolve(replacement);
    await drain();
    original.client.emit('close');
    assert.deepEqual(recover(), { phase: 'connected', name: target.host, attempt: 1 });
    assert.deepEqual(recover('restored'), { phase: 'connected', name: target.host, attempt: 0 });
    assert.equal(registered(), replacement);
    assert.equal(await reply(client()), 'B');
    assert.equal(tunnels.close(port), true);
    assert.equal(replacement.disposed, true);
    assert.equal(registered(), undefined);
});

test('closing a pending retry releases the listener and disposes a late SSH connection', async t => {
    const { original, tunnels, port, registered, recover, client, attempts } = await session(t);
    original.client.emit('close');
    recover('online');
    assert.equal(tunnels.close(port), true);
    assert.equal(attempts[0].signal.aborted, true);
    const late = new FakeRemote('B');
    attempts[0].resolve(late);
    await drain();
    assert.equal(late.disposed, true);
    assert.equal(registered(), undefined);
    assert.equal(recover('retry'), undefined);
    assert.equal(recover('restored'), undefined);
    assert.equal(tunnels.close(port), false);
    await assert.rejects(once(client(), 'connect'), { code: 'ECONNREFUSED' });
});

test('automatic retries use capped backoff and stay waiting well beyond five network failures', async t => {
    const { original, recover, attempts } = await session(t);
    original.client.emit('close');
    for (const [index, delay] of [2000, 4000, 8000, 16000, 30000, 30000, 30000].entries()) {
        assert.equal(recover().retryAt, Date.now() + delay);
        t.mock.timers.tick(delay - 1);
        assert.equal(recover('auto').phase, 'waiting');
        assert.equal(attempts.length, index);
        t.mock.timers.tick(1);
        assert.equal(recover('auto').attempt, index + 1);
        assert.equal(attempts[index].interactive, false);
        attempts[index].reject(new Error('network unavailable'));
        await drain();
    }
    assert.equal(recover('auto').phase, 'waiting');
    assert.equal(recover('auto').retryAt, Date.now() + 30000);
    t.mock.timers.tick(29999);
    assert.equal(recover('auto').phase, 'waiting');
    t.mock.timers.tick(1);
    assert.equal(recover('auto').attempt, 8);
    assert.equal(attempts.length, 8);
    assert.equal(attempts[7].interactive, false);
});

test('SSH setup alone cannot restart automatic retries while the workspace remains unreachable', async t => {
    const { original, registered, recover, attempts } = await session(t);
    original.client.emit('close');
    let live;
    for (let index = 0; index < 5; index++) {
        t.mock.timers.tick(index === 0 ? 2000 : 30000);
        assert.equal(recover('auto').attempt, index + 1);
        assert.equal(attempts[index].expectedHost, target.host);
        live = new FakeRemote(String(index));
        attempts[index].resolve(live);
        await drain();
        assert.equal(recover('auto').phase, 'connected');
        assert.equal(registered(), live);
    }
    t.mock.timers.tick(30000);
    assert.deepEqual(recover('auto'), { phase: 'failed', name: target.host, attempt: 5 });
    assert.equal(recover('online').phase, 'failed');
    assert.equal(recover('auto').phase, 'failed');
    assert.equal(attempts.length, 5);
    assert.equal(registered(), live);
    assert.equal(live.disposed, false);
    assert.equal(recover('retry').phase, 'connecting');
    assert.equal(attempts[5].interactive, true);
    assert.equal(live.disposed, true);
});

test('only a live workspace restoration resets retries and extends protection from stale polls', async t => {
    const { original, registered, recover, attempts } = await session(t);
    original.client.emit('close');
    assert.equal(recover('restored').phase, 'waiting');
    recover('online');
    assert.equal(recover('restored').phase, 'connecting');
    const replacement = new FakeRemote('B');
    attempts[0].resolve(replacement);
    await drain();
    t.mock.timers.tick(29999);
    assert.equal(recover('auto').phase, 'connected');
    assert.equal(recover('restored').phase, 'connected');
    t.mock.timers.tick(29999);
    assert.equal(recover('auto').phase, 'connected');
    assert.equal(registered(), replacement);
    assert.equal(attempts.length, 1);
    replacement.client.emit('close');
    assert.equal(recover().retryAt, Date.now() + 2000);
    assert.equal(recover('online').attempt, 1);
});

test('pause cancels an in-flight automatic retry and ignores network and timer events', async t => {
    const { original, recover, registered, attempts } = await session(t);
    original.client.emit('close');
    recover('online');
    assert.equal(recover('pause').phase, 'paused');
    assert.equal(attempts[0].signal.aborted, true);
    const late = new FakeRemote('B');
    attempts[0].resolve(late);
    await drain();
    t.mock.timers.tick(60000);
    assert.equal(late.disposed, true);
    assert.equal(registered(), undefined);
    assert.equal(recover('auto').phase, 'paused');
    assert.equal(recover('online').phase, 'paused');
    assert.equal(attempts.length, 1);
    assert.equal(recover('retry').phase, 'connecting');
    assert.equal(attempts[1].interactive, true);
});

test('rejected credentials stop automatic recovery and only explicit retries request authentication', async t => {
    const { original, recover, registered, attempts } = await session(t);
    original.client.emit('close');
    recover('online');
    assert.equal(attempts[0].interactive, false);
    attempts[0].reject(Object.assign(new Error('denied'), { level: 'client-authentication' }));
    await drain();
    assert.equal(recover('online').phase, 'authentication');
    recover('retry');
    assert.equal(attempts[1].interactive, true);
    attempts[1].reject(new Error('All configured authentication methods failed'));
    await drain();
    t.mock.timers.tick(60000);
    assert.equal(recover('auto').phase, 'authentication');
    assert.equal(attempts.length, 2);
    assert.equal(registered(), undefined);
    recover('retry');
    assert.equal(attempts[2].interactive, true);
    const replacement = new FakeRemote('B');
    attempts[2].resolve(replacement);
    await drain();
    assert.equal(registered(), replacement);
    assert.equal(recover().phase, 'connected');
});

test('an unresponsive link can recover after grace and a timed-out attempt cannot replace its successor', async t => {
    const { original, recover, registered, attempts } = await session(t);
    t.mock.timers.tick(31000);
    assert.equal(recover('auto').phase, 'connecting');
    assert.equal(original.disposed, true);
    t.mock.timers.tick(60000);
    assert.equal(attempts[0].signal.aborted, true);
    assert.equal(recover().phase, 'waiting');
    recover('online');
    const replacement = new FakeRemote('B');
    attempts[1].resolve(replacement);
    await drain();
    const late = new FakeRemote('C');
    attempts[0].resolve(late);
    await drain();
    assert.equal(late.disposed, true);
    assert.equal(registered(), replacement);
    assert.equal(recover().phase, 'connected');
});

test('simultaneous page requests share an attempt and a stale page preserves a healthy sibling', async t => {
    const { original, recover, client, registered, attempts } = await session(t);
    original.client.emit('close');
    t.mock.timers.tick(2000);
    for (const action of ['auto', 'status', 'auto', 'online']) {
        assert.equal(recover(action).phase, 'connecting');
    }
    assert.equal(attempts.length, 1);
    const replacement = new FakeRemote('B');
    attempts[0].resolve(replacement);
    await drain();
    assert.equal(recover('auto').phase, 'connected');
    const sibling = client();
    assert.equal(await reply(sibling), 'B');
    recover('status');
    t.mock.timers.tick(31000);
    assert.equal(await reply(sibling), 'B');
    assert.equal(recover('auto').phase, 'connected');
    assert.equal(attempts.length, 1);
    assert.equal(registered(), replacement);
    recover('pause');
    t.mock.timers.tick(31000);
    assert.equal(recover('status').phase, 'paused');
    assert.equal(recover('auto').phase, 'paused');
    assert.equal(await reply(sibling), 'B');
    assert.equal(replacement.disposed, false);
});

test('manual retry cancels an in-flight attempt and starts an interactive attempt immediately', async t => {
    const { original, recover, registered, attempts } = await session(t);
    original.client.emit('close');
    recover('online');
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].interactive, false);
    assert.equal(recover('retry').phase, 'connecting');
    assert.equal(attempts[0].signal.aborted, true);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].interactive, true);
    assert.equal(attempts[1].signal.aborted, false);
    const stale = new FakeRemote('S');
    attempts[0].resolve(stale);
    await drain();
    assert.equal(stale.disposed, true);
    assert.equal(registered(), undefined);
    assert.equal(recover().phase, 'connecting');
    const replacement = new FakeRemote('B');
    attempts[1].resolve(replacement);
    await drain();
    assert.equal(registered(), replacement);
    assert.equal(recover().phase, 'connected');
    assert.equal(recover('retry').phase, 'connecting');
    assert.equal(replacement.disposed, true);
    assert.equal(attempts.length, 3);
    assert.equal(attempts[2].interactive, true);
});

test('a stalled attempt times out unless activity keeps resetting the stall deadline', async t => {
    const { original, recover, attempts } = await session(t);
    original.client.emit('close');
    recover('online');
    assert.equal(attempts[0].signal.aborted, false);
    t.mock.timers.tick(59999);
    assert.equal(attempts[0].signal.aborted, false);
    attempts[0].activity();
    t.mock.timers.tick(59999);
    assert.equal(attempts[0].signal.aborted, false);
    assert.equal(recover().phase, 'connecting');
    attempts[0].activity();
    t.mock.timers.tick(59999);
    assert.equal(attempts[0].signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(attempts[0].signal.aborted, true);
    assert.equal(recover().phase, 'waiting');
});

test('activity extends the stall timeout but the hard attempt cap still ends the attempt', async t => {
    const { original, recover, attempts } = await session(t);
    original.client.emit('close');
    recover('online');
    for (let elapsed = 0; elapsed < 1200000; elapsed += 30000) {
        t.mock.timers.tick(30000);
        if (attempts[0].signal.aborted) {
            break;
        }
        attempts[0].activity();
    }
    assert.equal(attempts[0].signal.aborted, true);
    assert.equal(recover().phase, 'waiting');
});

test('a cancelled attempt settling late cannot overwrite newer state or detach its connection', async t => {
    const { original, recover, registered, attempts } = await session(t);
    original.client.emit('close');
    recover('online');
    recover('retry');
    const replacement = new FakeRemote('B');
    attempts[1].resolve(replacement);
    await drain();
    assert.equal(recover().phase, 'connected');
    assert.equal(registered(), replacement);
    attempts[0].reject(new Error('network unavailable'));
    await drain();
    assert.equal(recover().phase, 'connected');
    assert.equal(registered(), replacement);
    assert.equal(replacement.disposed, false);
});
