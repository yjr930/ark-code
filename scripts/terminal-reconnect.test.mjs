import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const workspace = 'workspace';
const notice = '\x18\x1b[0m\r\n[Earlier terminal output is no longer available.]\r\n';

// Compile once per implementation. Each test gets its own PTY, socket and browser globals.
function compile(path) {
    const source = readFileSync(new URL(`../packages/${path}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    });
    const run = compileFunction(outputText, ['exports', 'require', 'WebSocket', 'window'], { filename: path });
    return (stubs = {}, window) => {
        const exports = {};
        const load = id => id.startsWith('node:') ? require(id) : stubs[id.replace(/\.js$/, '')] ?? {};
        run(exports, load, Socket, window);
        return exports;
    };
}

class Socket extends EventEmitter {
    static OPEN = 1;
    OPEN = Socket.OPEN;
    readyState = Socket.OPEN;
    bufferedAmount = 0;
    constructor(url) {
        super();
        const query = new URL(url, 'ws://test.invalid').searchParams;
        this.offset = query.get('offset');
        this.supportsWindow = query.get('history') === 'window';
    }
    send(data) { this.onmessage({ data }); }
    terminate() {
        this.terminated = true;
        this.close(1006);
    }
    close(code) {
        this.readyState = 3;
        this.emit('close');
        this.onclose({ code });
    }
}

for (const platform of ['IDE', 'Web']) {
    const web = platform === 'Web';
    const backend = web ? 'agent-service/src' : 'agents/src/backend/terminal';
    const { TerminalHistory } = compile(`${backend}/terminal-history`)();
    const outboundFlow = web ? compile(`${backend}/outbound-flow`)() : undefined;
    const loadHost = compile(`${backend}/${web ? 'terminal' : 'terminal-service'}`);
    const loadClient = compile(web ? 'agents-web/src/terminal-client' : 'agents/src/ui/terminal/terminal-client');

    function fixture() {
        let emit;
        const pty = { onData(listener) { emit = listener; }, onExit() {} };
        const { TerminalService, LocalTerminalHost } = loadHost({
            'node-pty': { spawn: () => pty },
            './rust-pty': { spawnIdePty: (_, fallback) => fallback() },
            './rust-pty-loader': { spawnServicePty: (_, fallback) => fallback() },
            './outbound-flow': outboundFlow,
            './node-pty-spawn-helper': { ensureNodePtySpawnHelpers: () => [] },
            './terminal-shells': { resolveTerminalShell: () => ({ executable: 'mock' }) },
            './terminal-history': { TerminalHistory: class extends TerminalHistory { constructor() { super(8); } } }
        });
        const host = web ? new TerminalService({ get: () => ({ path: workspace }) }) : new LocalTerminalHost();
        const info = host.create(workspace, {});
        emit('seen');
        const writes = [];
        const requests = [];
        let retry;
        let drop = false;
        const { TerminalClient } = loadClient({ './api': { websocketUrl: path => path } }, {
            setTimeout(fn) { retry = fn; }
        });
        const client = Object.assign(Object.create(TerminalClient.prototype), {
            workspaceId: workspace, info, offset: 4, retries: 0, state: {},
            terminal: {
                modes: { mouseTrackingMode: 'none' },
                write(data, done) { writes.push(data); done?.(); }
            },
            callbacks: { onInfo() {}, onState() {} }
        });
        let session;
        client.service = {
            async attachTerminal(id, offset) {
                requests.push(offset);
                if (requests.length > 2) throw new Error('Repeated attach');
                session?.dispose();
                session = host.attach(workspace, id, offset, event => {
                    if (!drop) client.handleFrame({ ...event, event: event.type, type: 'terminal', terminalId: id });
                });
                return session.snapshot;
            }
        };
        function openSocket() {
            const socket = client.socket;
            requests.push(Number(socket.offset));
            const deliver = socket.onmessage;
            socket.onmessage = event => { if (!drop) deliver(event); };
            host.connect(workspace, info.id, socket, socket.offset, socket.supportsWindow);
        }
        async function reconnect() {
            if (web) {
                client.connect();
                openSocket();
            } else {
                client.attach();
                await Promise.resolve();
            }
            assert.equal(client.state.connection, 'connected');
            assert.equal(client.ready, true);
            assert.deepEqual(requests, [4]);
        }
        return {
            host, info, client, requests, emit, reconnect, output: () => writes.join(''),
            miss(data) { drop = true; emit(data); drop = false; },
            async finishRetry() {
                if (web) {
                    assert.equal(client.state.connection, 'reconnecting');
                    retry();
                    openSocket();
                }
                await Promise.resolve();
            }
        };
    }

    test(`${platform}: truncated replay displays one notice, then resumes at absolute offsets`, async () => {
        const f = fixture();
        // The retained window starts inside the surrogate pair. Replay must skip its low half.
        f.emit('lost😀1234567');
        await f.reconnect();
        assert.equal(f.output(), notice + '1234567');
        assert.equal(f.client.offset, 17);
        f.client.receive('1234567', 17, 10);
        f.emit('89');
        f.client.receive('89abc', 22);
        assert.equal(f.output(), notice + '123456789abc');
        assert.equal(f.client.offset, 22);
        assert.deepEqual(f.requests, [4]);
    });

    test(`${platform}: in-window replay and live frames need no notice`, async () => {
        const f = fixture();
        f.emit('abc😀');
        await f.reconnect();
        f.emit('!');
        assert.equal(f.output(), 'abc😀!');
        assert.equal(f.client.offset, 10);
        assert.deepEqual(f.requests, [4]);
    });

    test(`${platform}: a dropped live frame triggers retry from the last received offset`, async () => {
        const f = fixture();
        await f.reconnect();
        f.miss('miss');
        f.emit('next');
        assert.equal(f.output(), '');
        assert.equal(f.client.offset, 4);
        await f.finishRetry();
        assert.deepEqual(f.requests, [4, 4]);
        assert.equal(f.client.state.connection, 'connected');
        assert.equal(f.output(), 'missnext');
        assert.equal(f.client.offset, 12);
    });

    if (web) {
        test('Web: outbound overflow removes the subscription and replays missed output once on retry', async () => {
            const f = fixture();
            await f.reconnect();
            f.emit('ok');
            assert.equal(f.host.memoryStats().webSockets, 1);
            const socket = f.client.socket;
            socket.bufferedAmount = 16 * 1024 * 1024;
            f.emit('miss');
            assert.equal(socket.terminated, true);
            assert.equal(socket.listenerCount('message'), 0);
            assert.equal(socket.listenerCount('close'), 0);
            assert.equal(f.host.memoryStats().webSockets, 0);
            f.emit('next');
            assert.equal(f.output(), 'ok');
            assert.equal(f.client.offset, 6);

            await f.finishRetry();
            assert.deepEqual(f.requests, [4, 6]);
            assert.equal(f.client.state.connection, 'connected');
            assert.equal(f.host.memoryStats().webSockets, 1);
            assert.equal(f.output(), 'okmissnext');
            f.emit('!');
            assert.equal(f.output(), 'okmissnext!');
            assert.equal(f.client.offset, 15);
        });

        test('Web: legacy clients can replay from the oldest retained offset and receive live output', () => {
            const { host, info, emit } = fixture();
            emit('12345678');
            const socket = new Socket('/?offset=4');
            const frames = [];
            socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
            host.connect(workspace, info.id, socket, socket.offset);
            emit('!');
            assert.deepEqual(frames, [
                { type: 'ready', terminal: info, data: '12345678', offset: 12 },
                { type: 'output', data: '!', offset: 13 }
            ]);
        });

        test('Web: expired legacy replay advises reload and closes before subscription', () => {
            const { host, info, emit } = fixture();
            emit('123456789');
            const socket = new Socket('/?offset=4');
            const frames = [];
            socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
            socket.onclose = ({ code }) => { socket.closeCode = code; };
            host.connect(workspace, info.id, socket, socket.offset);
            assert.equal(socket.closeCode, 1008);
            assert.equal(socket.listenerCount('message'), 0);
            assert.equal(socket.listenerCount('close'), 0);
            assert.equal(frames.length, 1);
            assert.equal(frames[0].type, 'error');
            assert.equal(frames[0].code, 'HISTORY_EXPIRED');
            assert.match(frames[0].message, /reload/i);
        });
    }

    test(`${platform}: invalid offsets are rejected before subscription`, () => {
        const { host, info, emit } = fixture();
        const frames = [];
        for (const offset of [-1, 1.5, 5, NaN, 'bad']) {
            if (web) {
                const socket = new Socket('/');
                socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
                socket.onclose = ({ code }) => { socket.closeCode = code; };
                host.connect(workspace, info.id, socket, String(offset));
                assert.equal(socket.closeCode, 1008);
                const error = frames.shift();
                assert.equal(error.type, 'error');
                assert.equal(error.code, 'INVALID_OFFSET');
                assert.equal(error.offset, 4);
                assert.equal(socket.listenerCount('message'), 0);
            } else {
                assert.throws(() => host.attach(workspace, info.id, offset, event => frames.push(event)),
                    { code: 'INVALID_OFFSET', statusCode: 400 });
            }
        }
        emit('live');
        assert.deepEqual(frames, []);
    });
}
