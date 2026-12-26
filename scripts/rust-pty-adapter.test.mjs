// Opt-in: build rust/pty-host with cargo build --release --locked, then run
// node --test scripts/rust-pty-adapter.test.mjs. Supports CARGO_TARGET_DIR.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const app = fileURLToPath(new URL('../', import.meta.url));
const win = process.platform === 'win32';
const name = win ? 'arkcode-pty-host.exe' : 'arkcode-pty-host';
const binary = resolve(process.env.CARGO_TARGET_DIR || join(app, 'rust/pty-host/target'), 'release', name);
const stamp = new Date().toISOString();
const work = join(app, '..', '.onetime', stamp.slice(0, 10));
mkdirSync(work, { recursive: true });
const cwd = mkdtempSync(join(work, `${stamp.slice(11, 19).replaceAll(':', '')}-pty-adapter-`));
const ide = join(cwd, 'packages/agents/lib/backend/terminal');
const installed = join(cwd, 'installed');
const installedIde = join(installed, 'packages/agents/lib/backend/terminal');
const web = join(cwd, 'packages/agent-service/dist');
const source = join(cwd, 'rust/pty-host/target/release');
const ideNative = join(installed, 'packages/agents/native');
const webNative = join(web, '../native');
const settings = {
    shell: 'custom', executable: win ? process.env.ComSpec : '/bin/bash',
    args: win ? ['/d', '/q', '/k', 'chcp 65001'] : ['--noprofile', '--norc', '-i'],
    env: { HOME: cwd, HISTFILE: join(cwd, 'history'), PTY_VALUE: '终端🌎' }
};
const echo = marker => `echo ${marker}-${win ? '%PTY_VALUE%' : '$PTY_VALUE'}\r`;
const plain = text => stripVTControlCharacters(text).replace(/[\r\n]/g, '');

function write(path, data) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
}
function transpile(module, esm = false) {
    const input = readFileSync(join(app, 'packages', `${module}.ts`), 'utf8');
    return ts.transpileModule(input, { compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: esm ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS, esModuleInterop: true
    } }).outputText;
}

// Reproduce both layouts without touching the checkout's build outputs. A spy
// replaces only node-pty, so a silent fallback cannot pass the real-shell tests.
write(join(cwd, 'node_modules/node-pty/index.js'), `
const { EventEmitter } = require('node:events');
exports.calls = [];
exports.spawn = () => {
    const events = new EventEmitter();
    const pty = {
        actions: [],
        onData(fn) { events.on('data', fn); return { dispose: () => events.off('data', fn) }; },
        onExit(fn) { events.on('exit', fn); return { dispose: () => events.off('exit', fn) }; },
        write(data) { this.actions.push(data); },
        resize(cols, rows) { this.actions.push([cols, rows]); },
        kill() { queueMicrotask(() => events.emit('exit', { exitCode: 1 })); }
    };
    exports.calls.push(pty);
    return pty;
};`);
write(join(web, 'package.json'), '{"type":"module"}');
const ideManifest = JSON.stringify({ name: 'ark-code', main: 'lib/backend/start.js' });
for (const base of [cwd, installed]) write(join(base, 'package.json'), ideManifest);
write(join(installed, 'RELEASE.json'), '{}');
write(join(cwd, 'rust/pty-host/Cargo.toml'), '');
write(join(cwd, 'packages/agents/src/backend/terminal/rust-pty.ts'), '');
for (const file of ['terminal-service', 'terminal-history', 'node-pty-spawn-helper', 'terminal-shells', 'rust-pty']) {
    const compiled = transpile(`agents/src/backend/terminal/${file}`);
    for (const directory of [ide, installedIde]) write(join(directory, `${file}.js`), compiled);
}
for (const file of ['terminal', 'terminal-history', 'node-pty-spawn-helper', 'terminal-shells', 'home-path', 'outbound-flow', 'rust-pty-loader']) {
    write(join(web, `${file}.js`), transpile(`agent-service/src/${file}`, true));
}
const { LocalTerminalHost } = require(join(installedIde, 'terminal-service.js'));
const { LocalTerminalHost: SourceTerminalHost } = require(join(ide, 'terminal-service.js'));
const { TerminalService } = await import(pathToFileURL(join(web, 'terminal.js')));
const { calls, spawn: fallback } = require(join(cwd, 'node_modules/node-pty'));
const { spawnRustPty } = require(join(ide, 'rust-pty.js'));

async function until(check, description) {
    const end = Date.now() + 12000;
    while (!check()) {
        if (Date.now() > end) assert.fail(`Timed out: ${description}`);
        await delay(20);
    }
}
function reaped(pid) {
    assert.ok(Number.isInteger(pid) && pid > 0);
    return until(() => {
        try { process.kill(pid, 0); return false; }
        catch (error) { assert.equal(error.code, 'ESRCH'); return true; }
    }, `process ${pid} exited`);
}
let staged = false;
function configure(sourceMode = false) {
    process.env.ARKCODE_SOURCE_MODE = sourceMode ? '1' : '0';
    process.env.ARKCODE_RUST_PTY = '1';
    calls.length = 0;
    if (staged) return;
    for (const directory of [source, ideNative, webNative]) {
        mkdirSync(directory, { recursive: true });
        copyFileSync(binary, join(directory, name));
    }
    write(join(webNative, 'rust-pty.cjs'), transpile('agents/src/backend/terminal/rust-pty'));
    staged = true;
}
function watch(t, expected) {
    const hosts = [];
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (path, args, options) => {
        assert.equal(path, join(expected, name));
        assert.deepEqual(args, ['--shell']);
        const child = spawn(path, args, options);
        hosts.push(child);
        return child;
    });
    return hosts;
}

class Socket extends EventEmitter {
    frames = [];
    send(data) { this.frames.push(JSON.parse(data)); }
    close() { this.emit('close'); }
    input(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
}
function connect(service, id, offset = 0) {
    const socket = new Socket();
    const web = service instanceof TerminalService;
    const connection = web ? service.connect(cwd, id, socket, offset, true) :
        service.attach(cwd, id, offset, frame => socket.frames.push(frame));
    const ready = web ? socket.frames.shift() : connection.snapshot;
    return {
        ready, frames: socket.frames,
        output: () => ready.data + socket.frames.map(frame => frame.data ?? '').join(''),
        write: data => web ? socket.input({ type: 'input', data }) : service.write(cwd, id, data),
        resize: (cols, rows) => web ? socket.input({ type: 'resize', cols, rows }) : service.resize(cwd, id, cols, rows),
        detach: () => web ? connection() : connection.dispose()
    };
}
function fixture(t, web, sourceMode = false) {
    const log = [];
    const IdeHost = sourceMode ? SourceTerminalHost : LocalTerminalHost;
    const service = web ? new TerminalService({ get: () => ({ path: cwd }) }, message => log.push(message)) :
        new IdeHost(message => log.push(message));
    t.after(() => service.dispose());
    return { service, log, create: () => service.create(cwd, settings).id,
        pty: id => service.handles.get(cwd).get(id).process };
}

test('disabled, missing adapter and missing executable use node-pty synchronously', t => {
    for (const enabled of [false, true]) {
        process.env.ARKCODE_SOURCE_MODE = '0';
        process.env.ARKCODE_RUST_PTY = enabled ? '1' : '0';
        calls.length = 0;
        for (const web of [true, false]) {
            const { log, create, pty } = fixture(t, web);
            assert.equal(pty(create()), calls.at(-1));
            assert.equal(log.length, Number(enabled));
        }
        assert.equal(calls.length, 2);
    }
});

for (const web of [false, true]) for (const sourceMode of [true, false]) {
    test(`${web ? 'Web' : 'IDE'} ${sourceMode ? 'source' : 'installed'}: shared real shells, reconnect, exit and cleanup`, async t => {
        configure(sourceMode);
        const hosts = watch(t, sourceMode ? source : web ? webNative : ideNative);
        const { service, create, pty, log } = fixture(t, web, sourceMode);
        const a = create(), b = create();
        assert.equal(hosts.length, 1);
        const host = hosts[0];
        assert.equal(pty(a).pid, undefined);
        const first = connect(service, a);
        const other = connect(service, b);
        first.write(echo('FIRST'));
        other.resize(115, 35);
        other.write(`"${process.execPath}" -e "console.log('SIZE:'+process.stdout.columns+'x'+process.stdout.rows)"\r`);
        await until(() => plain(first.output()).includes('FIRST-终端🌎') && plain(other.output()).includes('SIZE:115x35'), 'parallel shell output');
        assert.ok(!other.output().includes('FIRST-终端'));
        const pids = [host.pid, pty(a).pid, pty(b).pid];
        assert.equal(new Set(pids).size, 3);
        const before = first.output();
        const offset = first.frames.at(-1).offset;
        assert.equal(offset, before.length);
        first.detach();
        // Another subscriber can drive the terminal while this one is away.
        const second = connect(service, a, offset);
        second.write(echo('MISSED'));
        await until(() => plain(second.output()).includes('MISSED-终端🌎'), 'detached output');
        assert.equal(first.output(), before);
        const resumed = connect(service, a, offset);
        assert.equal(resumed.ready.data, second.output());
        assert.equal(resumed.ready.offset, offset + second.output().length);
        resumed.write('exit 17\r');
        await until(() => resumed.frames.some(frame => frame.type === 'exit'), 'natural exit');
        assert.deepEqual(resumed.frames.at(-1), { type: 'exit', exitCode: 17 });
        const replay = connect(service, a);
        assert.equal(replay.ready.data, before + resumed.output());
        assert.equal(replay.ready.terminal.exitCode, 17);
        if (web) assert.equal(replay.frames[0].exitCode, 17);
        await reaped(pids[1]);
        assert.equal(host.exitCode, null);
        if (web) await service.closeWorkspace(cwd);
        else service.dispose();
        assert.deepEqual(service.list(cwd), []);
        assert.equal(other.frames.at(-1).type, 'closed');
        await Promise.all(pids.map(reaped));
        assert.deepEqual(log, []);
        assert.equal(calls.length, 0);
    });
}

test('Web: immediate workspace closure and temporary socket cancellation during startup', async t => {
    configure();
    const hosts = watch(t, webNative);
    const { service, create } = fixture(t, true);
    create();
    create();
    await service.closeWorkspace(cwd);
    const socket = new Socket();
    service.openTemporary(cwd, socket, settings);
    socket.close();
    assert.equal(service.memoryStats().loaded, 0);
    assert.equal(hosts.length, 2);
    await Promise.all(hosts.map(host => reaped(host.pid)));
    assert.equal(calls.length, 0);
});

test('IDE: host loss exits its shells once, next create starts a fresh host', async t => {
    configure();
    const hosts = watch(t, ideNative);
    const { service, create, pty } = fixture(t, false);
    const a = create(), b = create();
    const clients = [connect(service, a), connect(service, b)];
    await until(() => pty(a).pid && pty(b).pid, 'shell PIDs');
    const pids = [hosts[0].pid, pty(a).pid, pty(b).pid];
    // Breaking the receiver exercises ambiguous transport loss. The adapter
    // closes stdin so that the real host can still reap its children on POSIX.
    hosts[0].stdout.destroy();
    await until(() => clients.every(c => c.frames.some(frame => frame.type === 'exit')), 'transport exit');
    await Promise.all(pids.map(reaped));
    for (const client of clients) assert.deepEqual(client.frames.filter(f => f.type === 'exit'), [{ type: 'exit', exitCode: 1 }]);
    const next = create();
    await until(() => pty(next).pid, 'replacement shell');
    assert.equal(hosts.length, 2);
    service.close(cwd, next);
    await reaped(hosts[1].pid);
    assert.equal(calls.length, 0);
});

const launch = { executable: settings.executable, args: settings.args, env: process.env, cwd, cols: 80, rows: 24 };
function bundle(base, file = 'main.js') {
    const path = join(base, 'lib/backend', file);
    write(path, readFileSync(join(ide, 'rust-pty.js')));
    return require(path).spawnIdePty;
}

for (const file of ['main.js', 'worker/chunks/terminal.js']) {
    test(`IDE bundle ${file}: staged native wins over inherited source mode`, async t => {
        configure(true);
        const hosts = watch(t, ideNative);
        const spawn = bundle(installed, file);
        const pty = spawn(launch, fallback, () => {});
        t.after(() => pty.kill());
        await until(() => pty.pid, 'bundled shell PID');
        assert.equal(hosts.length, 1);
        assert.equal(calls.length, 0);
        const pid = pty.pid;
        pty.kill();
        await Promise.all([reaped(pid), reaped(hosts[0].pid)]);
    });
}

test('IDE bundle: a checkout can use its source host without a launcher flag', async t => {
    configure();
    delete process.env.ARKCODE_SOURCE_MODE;
    const hosts = watch(t, source);
    const pty = bundle(cwd)(launch, fallback, () => {});
    t.after(() => pty.kill());
    await until(() => pty.pid, 'source shell PID');
    assert.equal(hosts.length, 1);
    pty.kill();
    await reaped(hosts[0].pid);
});

test('IDE bundle: reject unrelated ancestors, other packages and release source lookalikes', t => {
    configure(true);
    const spy = t.mock.method(childProcess, 'spawn', () => { throw new Error('unexpected launch'); });
    const other = join(cwd, 'other');
    const release = join(cwd, 'release');
    const nested = join(cwd, 'lib/backend/inner');
    const redirected = join(cwd, 'redirected');
    write(join(redirected, 'package.json'), ideManifest);
    mkdirSync(join(redirected, 'packages/agents'), { recursive: true });
    symlinkSync(source, join(redirected, 'packages/agents/native'), win ? 'junction' : 'dir');
    write(join(other, 'package.json'), '{"name":"other","main":"lib/backend/start.js"}');
    write(join(other, 'packages/agents/native', name), '');
    write(join(release, 'package.json'), ideManifest);
    write(join(release, 'RELEASE.json'), '{}');
    write(join(release, 'rust/pty-host/Cargo.toml'), '');
    write(join(release, 'packages/agents/src/backend/terminal/rust-pty.ts'), '');
    write(join(release, 'rust/pty-host/target/release', name), '');
    for (const base of [other, release, nested, redirected]) {
        const pty = bundle(base)(launch, fallback, () => {});
        assert.equal(pty, calls.at(-1));
    }
    assert.equal(calls.length, 4);
    assert.equal(spy.mock.callCount(), 0);
});

test('explicit launch rejection replays buffered actions in order on node-pty', async t => {
    configure();
    const hosts = watch(t, source);
    const pty = spawnRustPty(source, { ...launch, executable: join(cwd, 'missing.exe') }, fallback, () => {});
    pty.write('before');
    pty.resize(80, 25);
    pty.write('after');
    await until(() => calls.length, 'fallback');
    assert.deepEqual(calls[0].actions, ['before', [80, 25], 'after']);
    const done = new Promise(resolve => pty.onExit(resolve));
    pty.kill();
    await done;
    await reaped(hosts[0].pid);
});

// Deterministically exercise pipe races that depend on kernel buffer sizes.
function fake(t) {
    configure();
    const stdin = new PassThrough({ highWaterMark: 1 });
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, pid: 500 });
    t.mock.method(childProcess, 'spawn', () => child);
    const lines = [];
    stdin.on('finish', () => child.emit('close'));
    const send = frame => stdout.write(JSON.stringify(frame) + '\n');
    const start = () => spawnRustPty(source, launch, fallback, () => {});
    return { child, send, start, lines, drain() { stdin.on('data', line => lines.push(JSON.parse(line))); } };
}

test('startup bounds, drain ordering, cancellation between create and created', async t => {
    const { start, send, drain, lines } = fake(t);
    const pty = start();
    assert.throws(() => pty.resize(1025, 30), /dimensions/);
    assert.throws(() => pty.write('\n'.repeat(600000)), /capacity/);
    for (let i = 0; i < 64; i++) pty.write('x');
    assert.throws(() => pty.write('overflow'), /capacity/);
    send({ type: 'ready' });
    pty.kill();
    drain();
    await until(() => lines.length === 2, 'stop after drain');
    assert.deepEqual(lines.map(line => line.op), ['create', 'stop']);
    const id = lines[0].id;
    const done = new Promise(resolve => pty.onExit(resolve));
    send({ type: 'created', id, pid: 501 });
    send({ type: 'exit', id, exitCode: 1 });
    assert.equal((await done).exitCode, 1);
    assert.equal(calls.length, 0);
});

test('only unsent creates fall back when the control pipe breaks under backpressure', async t => {
    const { start, send, child, drain, lines } = fake(t);
    const sent = start(), unsent = start();
    const done = new Promise(resolve => sent.onExit(resolve));
    send({ type: 'ready' });
    child.stdin.emit('error', new Error('EPIPE'));
    drain();
    assert.equal((await done).exitCode, 1);
    assert.equal(calls.length, 1);
    unsent.write('fallback');
    assert.deepEqual(calls[0].actions, ['fallback']);
    unsent.kill();
    await until(() => lines.length === 1, 'one create sent');
});

test('early spawn failure falls back once; malformed reply after create never retries', async t => {
    const { start, child, drain, lines } = fake(t);
    const first = start();
    child.emit('error', new Error('spawn failed'));
    first.write('fallback');
    assert.deepEqual(calls[0].actions, ['fallback']);
    first.kill();
    drain();
    assert.deepEqual(lines, []);
    // A separate host receives the next create.
    const next = fake(t);
    next.drain();
    const second = next.start();
    const done = new Promise(resolve => second.onExit(resolve));
    next.send({ type: 'ready' });
    await until(() => next.lines.length === 1, 'create sent');
    next.child.stdout.write('bad reply\n');
    assert.equal((await done).exitCode, 1);
    assert.equal(calls.length, 0);
});

test('runtime queue errors stop the affected PTY without retrying commands', async t => {
    const { start, send, drain, lines } = fake(t);
    drain();
    const pty = start();
    send({ type: 'ready' });
    await until(() => lines.length === 1, 'create sent');
    const { id } = lines[0];
    send({ type: 'created', id, pid: 501 });
    send({ type: 'error', id, message: 'terminal input queue full or closed' });
    pty.write('later');
    await until(() => lines.length === 2, 'stop sent');
    assert.equal(lines[1].op, 'stop');
    const done = new Promise(resolve => pty.onExit(resolve));
    send({ type: 'exit', id, exitCode: 1 });
    assert.equal((await done).exitCode, 1);
    assert.equal(calls.length, 0);
});
