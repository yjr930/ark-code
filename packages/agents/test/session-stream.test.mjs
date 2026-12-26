import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { readSessionSnapshot, SessionStream } from '../lib/backend/agent-service/session-stream.js';

class FakeSocket extends EventEmitter {
    readyState = 1;
    commands = [];

    send(raw) {
        this.commands.push(JSON.parse(raw));
    }

    receive(frame) {
        this.emit('message', JSON.stringify(frame));
    }

    snapshot(name) {
        this.receive({ type: 'snapshot', session: { id: 'session', name } });
    }

    close() {
        this.readyState = 3;
        this.emit('close');
    }
}

function setup(t) {
    const sockets = [];
    const frames = [];
    const http = {
        createWebSocket(path) {
            const socket = new FakeSocket();
            socket.path = path;
            sockets.push(socket);
            return socket;
        }
    };
    const stream = new SessionStream('session', () => http, frame => frames.push(frame));
    t.after(() => stream.close());
    return { stream, sockets, frames, http };
}

test('only cache prefetch requests oneShot and closes after an older service sends a snapshot', async t => {
    const { stream, sockets, frames, http } = setup(t);
    const prefetch = readSessionSnapshot(() => http, 'workspace', 'session');
    assert.equal(sockets[0].path, '/ws/agent/workspace/session?snapshotsOnly=1&oneShot=1');
    sockets[0].snapshot('cached');
    assert.deepEqual(await prefetch, { id: 'session', name: 'cached' });
    assert.equal(sockets[0].readyState, 3);
    assert.deepEqual(frames, []);
    const open = stream.open('workspace', { start: 2 });
    assert.equal(sockets[1].path, '/ws/agent/workspace/session?start=2');
    sockets[1].snapshot('live');
    await open;
    assert.equal(stream.isOpen, true);
});

test('RPC opens return the first snapshot and push other frames, including the next snapshot', async t => {
    const { stream, sockets, frames } = setup(t);
    const first = stream.open('workspace', {}, 'rpc');
    const second = stream.open('workspace', {}, 'rpc');
    assert.equal(sockets.length, 1);
    sockets[0].receive({ type: 'notice', message: 'loading' });
    sockets[0].snapshot('first');
    sockets[0].snapshot('next');
    assert.deepEqual(await first, { id: 'session', name: 'first' });
    assert.equal(await second, await first);
    assert.deepEqual(stream.lastSnapshot, { id: 'session', name: 'next' });
    assert.deepEqual(frames, [
        { type: 'notice', sessionId: 'session', message: 'loading' },
        { type: 'snapshot', sessionId: 'session', snapshot: stream.lastSnapshot }
    ]);
});

test('an automatic reopen pushes its first snapshot after an RPC open', async t => {
    const { stream, sockets, frames } = setup(t);
    const rpc = stream.open('workspace', { start: 5 }, 'rpc');
    sockets[0].snapshot('initial');
    assert.equal(await rpc, stream.lastSnapshot);
    stream.close();
    const reconnect = stream.open('workspace', stream.lastOptions);
    sockets[1].snapshot('reconnected');
    assert.deepEqual(frames, [{ type: 'snapshot', sessionId: 'session', snapshot: await reconnect }]);
});

for (const modes of [['rpc', 'push'], ['push', 'rpc']]) {
    test(`coalesced opens push once for the automatic caller (${modes.join(' then ')})`, async t => {
        const { stream, sockets, frames } = setup(t);
        const opens = modes.map(mode => stream.open('workspace', {}, mode));
        assert.equal(sockets.length, 1);
        sockets[0].snapshot('shared');
        const [first, second] = await Promise.all(opens);
        assert.equal(first, second);
        assert.deepEqual(frames, [{ type: 'snapshot', sessionId: 'session', snapshot: first }]);
    });
}

test('an outstanding command still receives and pushes a snapshot during an RPC open', async t => {
    const { stream, sockets, frames } = setup(t);
    const opening = stream.open('workspace', {}, 'rpc');
    const command = stream.requestSnapshot({ type: 'load-earlier' });
    assert.deepEqual(sockets[0].commands, [{ type: 'load-earlier' }]);
    sockets[0].snapshot('command');
    assert.equal(await command, await opening);
    assert.deepEqual(frames, [{ type: 'snapshot', sessionId: 'session', snapshot: await command }]);
});

test('opening timeout retires the socket, settles pending commands and isolates retries', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { stream, sockets, frames } = setup(t);
    const opening = assert.rejects(stream.open('workspace', {}, 'rpc'), { code: 'ETIMEDOUT' });
    t.mock.timers.tick(15_000);
    const command = assert.rejects(stream.requestSnapshot({ type: 'load-earlier' }), { code: 'ETIMEDOUT' });
    t.mock.timers.tick(5_000);
    assert.equal(sockets[0].readyState, 3);
    assert.equal(stream.isOpen, false);
    const retry = stream.open('workspace', {}, 'rpc');
    sockets[0].snapshot('stale');
    assert.equal(stream.lastSnapshot, undefined);
    sockets[1].snapshot('retry');
    sockets[0].snapshot('late');
    await Promise.all([opening, command]);
    assert.deepEqual(await retry, { id: 'session', name: 'retry' });
    assert.equal(stream.lastSnapshot, await retry);
    assert.deepEqual(frames, []);
});

test('a command timeout leaves the opening socket and other waiters active', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { stream, sockets } = setup(t);
    const opening = stream.open('workspace');
    const expired = assert.rejects(stream.requestSnapshot({ type: 'load-earlier' }), { code: 'ETIMEDOUT' });
    t.mock.timers.tick(5_000);
    const pending = stream.requestSnapshot({ type: 'load-earlier' });
    t.mock.timers.tick(5_000);
    await expired;
    assert.equal(stream.isOpen, true);
    sockets[0].snapshot('available');
    assert.equal(await pending, await opening);
});
