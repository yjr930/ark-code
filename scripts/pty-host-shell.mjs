// Opt-in: cargo build --release --locked --manifest-path rust/pty-host/Cargo.toml
// then node scripts/pty-host-shell.mjs. CARGO_TARGET_DIR may select an isolated build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const windows = process.platform === 'win32';
const app = fileURLToPath(new URL('../', import.meta.url));
const target = process.env.CARGO_TARGET_DIR || join(app, 'rust/pty-host/target');
const binary = resolve(target, 'release', windows ? 'arkcode-pty-host.exe' : 'arkcode-pty-host');
const stamp = new Date().toISOString();
const work = join(app, '..', '.onetime', stamp.slice(0, 10));
mkdirSync(work, { recursive: true });
const cwd = mkdtempSync(join(work, `${stamp.slice(11, 19).replaceAll(':', '')}-pty-shell-`));
const executable = windows ? process.env.ComSpec : '/bin/bash';
const args = windows ? ['/d', '/q', '/k', 'chcp 65001'] : ['--noprofile', '--norc', '-i'];
const env = { ...process.env, HOME: cwd, HISTFILE: join(cwd, 'history'), TEST_VALUE: '终端🌎', TERM: 'xterm-256color' };
const launch = id => ({ op: 'create', id, executable, args, env, cwd, cols: 80, rows: 24 });

async function reaped(pid) {
    for (let n = 0; n < 100; n++) {
        try { process.kill(pid, 0); }
        catch (error) { assert.equal(error.code, 'ESRCH'); return; }
        await delay(25);
    }
    assert.fail(`process ${pid} survived termination`);
}

async function withHost(scenario, expectedCode = 0) {
    const host = spawn(binary, ['--shell'], { cwd, stdio: 'pipe', windowsHide: true });
    const closed = once(host, 'close');
    const lines = createInterface({ input: host.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    const live = new Map();
    const pids = new Set();
    const output = new Map();
    let pending = 'ready';
    let timer;
    let stderr = '';
    host.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-1024); });
    const failure = new Promise((_, reject) => {
        host.on('error', reject);
        host.stdin.on('error', reject);
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${pending}`)), 30000);
    });
    function send(frame) {
        host.stdin.write((typeof frame === 'string' ? frame : JSON.stringify(frame)) + '\n');
    }
    function input(id, data) { send({ op: 'input', id, data: data + '\r' }); }
    async function receive(type, id, marker) {
        pending = `${type} ${id ?? ''} ${marker ?? ''}`;
        for (;;) {
            const line = await lines.next();
            assert.ok(!line.done, `EOF waiting for ${pending}`);
            const frame = JSON.parse(line.value);
            if (frame.type === 'data') {
                assert.ok(live.has(frame.id), 'data outside created..exit');
                assert.ok(Buffer.byteLength(frame.data) <= 16384);
                const data = output.get(frame.id) + frame.data;
                output.set(frame.id, data);
                if (frame.id === id && marker) {
                    const match = stripVTControlCharacters(data).replace(/[\r\n]/g, '').match(marker);
                    if (match) return match;
                }
                continue;
            }
            assert.equal(frame.type, type, frame.message);
            assert.equal(frame.id, id);
            if (type === 'created') {
                assert.ok(Number.isInteger(frame.pid) && frame.pid > 0 && frame.pid !== host.pid);
                assert.ok(!live.has(id));
                pids.add(frame.pid);
                live.set(id, frame.pid);
                output.set(id, '');
            } else if (type === 'exit') {
                assert.ok(Number.isInteger(frame.exitCode));
                assert.ok(live.delete(id));
            }
            return frame;
        }
    }
    async function create(id, overrides = {}) {
        send({ ...launch(id), ...overrides });
        return (await receive('created', id)).pid;
    }
    async function run() {
        assert.deepEqual(await receive('ready'), { type: 'ready' });
        await scenario({ host, send, create, input, receive, output, pids });
        pending = 'host shutdown';
        assert.deepEqual(await closed, [expectedCode, null]);
        if (expectedCode === 0) {
            assert.equal(live.size, 0);
            assert.ok((await lines.next()).done);
        }
        for (const pid of pids) await reaped(pid);
        assert.ok(!stderr.includes('SECRET_VALUE'));
    }
    try {
        await Promise.race([run(), failure]);
    } catch (error) {
        host.stdin.end();
        if (!await Promise.race([closed, delay(6000, null, { ref: false })])) host.kill('SIGKILL');
        if (stderr) console.error(stderr);
        console.error(pending, [...output.values()].map(text => text.slice(-512)));
        throw error;
    } finally { clearTimeout(timer); }
}

test('invalid and failed launches expose no environment; the same ID can retry', () => withHost(async ({ send, receive, create }) => {
    const id = randomUUID();
    for (const frame of ['{', ' '.repeat(1048577), { op: 'create', id: 'wrong' }, { op: 'shutdown', extra: true }]) {
        send(frame);
        await receive('error', '');
    }
    for (const options of [{ cols: 0 }, { rows: 1025 }, { cwd: '.' }, { args: [42] },
        { env: { SECRET_VALUE: false } }, { executable: join(cwd, 'missing.exe'), env: { PATH: 'SECRET_VALUE' } }]) {
        send({ ...launch(id), ...options });
        const { message } = await receive('error', id);
        assert.ok(message && !message.includes('SECRET_VALUE'));
    }
    await create(id);
    send(launch(id));
    assert.match((await receive('error', id)).message, /duplicate/);
    send({ op: 'resize', id, cols: 70, rows: 0 });
    await receive('error', id);
    send({ op: 'shutdown' });
    await receive('exit', id);
}));

test('concurrent real shells: Unicode, actual dimensions, exit ordering and ID reuse', () => withHost(async ({ send, create, input, receive, output }) => {
    const a = randomUUID();
    const b = randomUUID();
    const pid = await create(a);
    assert.notEqual(await create(b, { executable: windows ? 'cmd.exe' : 'bash' }), pid);
    input(a, windows ? 'echo A-%TEST_VALUE%-输入' : 'echo A-$TEST_VALUE-输入');
    await receive('data', a, /A-终端🌎-输入/);
    send({ op: 'resize', id: b, cols: 115, rows: 35 });
    input(b, `"${process.execPath}" -e "console.log('B:'+process.stdout.columns+'x'+process.stdout.rows)"`);
    await receive('data', b, /B:115x35/);
    assert.ok(!output.get(b).includes('A-终端'));
    assert.ok(!output.get(a).includes('B:115x35'));
    input(a, windows ? 'echo LAST-%TEST_VALUE% & exit 17' : 'echo LAST-$TEST_VALUE; exit 17');
    assert.equal((await receive('exit', a)).exitCode, 17);
    assert.match(stripVTControlCharacters(output.get(a)), /LAST-终端🌎/);
    await reaped(pid);
    await create(a);
    for (const id of [a, b]) {
        send({ op: 'stop', id });
        await receive('exit', id);
    }
    send({ op: 'shutdown' });
}));

test('a blocked writer cannot delay a second shell or cancellation', () => withHost(async ({ send, create, receive }) => {
    const a = randomUUID();
    const b = randomUUID();
    await create(a, { executable: process.execPath, args: ['-e', 'setTimeout(process.exit,60000)'] });
    const frame = JSON.stringify({ op: 'input', id: a, data: '' });
    send({ op: 'input', id: a, data: 'a'.repeat(1048576 - frame.length) });
    await create(b, { executable: process.execPath, args: ['-e', 'process.exit(23)'] });
    assert.equal((await receive('exit', b)).exitCode, 23);
    send({ op: 'stop', id: a });
    await receive('exit', a);
    send({ op: 'shutdown' });
}));

test('the shared host rejects a seventeenth shell and releases capacity on exit', () => withHost(async ({ send, create, receive }) => {
    const ids = Array.from({ length: 16 }, () => randomUUID());
    for (const id of ids) await create(id);
    const extra = randomUUID();
    send(launch(extra));
    assert.match((await receive('error', extra)).message, /limit/);
    for (const id of [...ids, extra]) {
        if (id === extra) await create(id);
        send({ op: 'stop', id });
        await receive('exit', id);
    }
    send({ op: 'shutdown' });
}));

for (const mode of ['stop', 'EOF', 'broken stdout']) {
    test(`${mode} terminates the shell and its child`, () => withHost(async ({ host, send, create, input, receive, pids }) => {
        const id = randomUUID();
        await create(id);
        input(id, `"${process.execPath}" -e "console.log('CHILD:'+process.pid+';');setTimeout(process.exit,60000)"`);
        const child = Number((await receive('data', id, /CHILD:(\d+);/))[1]);
        process.kill(child, 0);
        pids.add(child);
        if (mode === 'broken stdout') {
            const disconnected = once(host.stdout, 'close');
            host.stdout.destroy();
            await disconnected;
            send({ op: 'resize', id, cols: 0, rows: 0 });
            return;
        }
        if (mode === 'EOF') host.stdin.end();
        else send({ op: 'stop', id });
        await receive('exit', id);
        await reaped(child);
        if (mode === 'stop') send({ op: 'shutdown' });
    }, mode === 'broken stdout' ? 1 : 0));
}
