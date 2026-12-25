import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const source = new URL('../packages/agents/src/backend/agent-service/session-stream.ts', import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(source, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
});
const exports = {};
compileFunction(outputText, ['exports'], { filename: source.pathname })(exports);
const { SessionStream } = exports;
const options = { start: 12, leafEntryId: 'leaf' };
const command = { type: 'load-earlier' };

class Socket extends EventEmitter {
    readyState = 1;
    send(data) { assert.deepEqual(JSON.parse(data), command); }
    receive(frame) { this.emit('message', JSON.stringify(frame)); }
    snapshot(text) { this.receive({ type: 'snapshot', session: { messages: [{ text }] } }); }
    close() {
        this.readyState = 3;
        this.emit('close');
    }
}

function fixture() {
    const sockets = [];
    const frames = [];
    const http = {
        createWebSocket() {
            const socket = new Socket();
            sockets.push(socket);
            return socket;
        }
    };
    const stream = new SessionStream('session', () => http, frame => frames.push(frame));
    const opening = stream.open('workspace', options, 'rpc');
    return { stream, sockets, socket: sockets[0], frames, opening };
}

for (const origin of ['client', 'server']) {
    test(`${origin} close releases the snapshot and preserves reconnect state`, async () => {
        const { stream, sockets, socket, frames, opening } = fixture();
        socket.snapshot('old');
        assert.equal(await opening, stream.lastSnapshot);
        assert.deepEqual(frames, []);
        const pending = stream.requestSnapshot(command);
        if (origin === 'client') stream.close();
        else socket.close();
        await assert.rejects(pending, origin === 'client' ? /stream was closed/ : { code: 'ECONNRESET' });
        assert.equal(stream.lastSnapshot, undefined);
        assert.equal(stream.isOpen, false);
        assert.equal(socket.readyState, 3);
        assert.equal(stream.workspaceId, 'workspace');
        assert.deepEqual(stream.lastOptions, options);

        const reopening = stream.open(stream.workspaceId, stream.lastOptions);
        sockets[1].snapshot('new');
        const current = await reopening;
        socket.snapshot('late');
        socket.receive({ type: 'session-deleted' });
        socket.emit('close');
        assert.equal(stream.lastSnapshot, current);
        assert.equal(stream.isOpen, true);
        assert.deepEqual(frames, [{ type: 'snapshot', sessionId: 'session', snapshot: current }]);
    });
}

test('session deletion retires the socket and rejects all pending commands', async () => {
    const { stream, socket, frames, opening } = fixture();
    socket.snapshot('old');
    await opening;
    const pending = [stream.requestSnapshot(command), stream.requestSnapshot(command)];
    socket.receive({ type: 'session-deleted' });
    assert.equal(stream.lastSnapshot, undefined);
    assert.equal(socket.readyState, 3);
    assert.equal(stream.send(command), false);
    socket.snapshot('late');
    socket.receive({ type: 'session-deleted' });
    assert.equal(stream.lastSnapshot, undefined);
    assert.deepEqual(frames, [{ type: 'sessionDeleted', sessionId: 'session' }]);
    await Promise.all(pending.map(request => assert.rejects(request, /deleted/)));
});

test('session deletion before the first snapshot rejects the opening RPC', async () => {
    const { socket, opening } = fixture();
    socket.receive({ type: 'session-deleted' });
    socket.snapshot('late');
    await assert.rejects(opening, /deleted/);
    assert.equal(socket.readyState, 3);
});

test('command timeout falls back only on the same open socket', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { stream, socket, opening } = fixture();
    socket.snapshot('current');
    const current = await opening;
    const active = stream.requestSnapshot(command);
    t.mock.timers.tick(10_000);
    assert.equal(await active, current);

    const closing = stream.requestSnapshot(command);
    socket.readyState = 2;
    t.mock.timers.tick(10_000);
    await assert.rejects(closing, { code: 'ETIMEDOUT' });

    socket.close();
});

test('a timed-out command cannot use the replacement socket’s snapshot', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { stream, sockets, socket, opening } = fixture();
    socket.snapshot('old');
    await opening;
    const stale = stream.requestSnapshot(command);
    t.mock.timers.tick(10_000);
    // Reopen before the rejected waiter resumes in requestSnapshot.
    const next = stream.open('workspace', options);
    sockets[1].snapshot('next');
    await assert.rejects(stale, { code: 'ETIMEDOUT' });
    assert.equal(stream.lastSnapshot, await next);
});
