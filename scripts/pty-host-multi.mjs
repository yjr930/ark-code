// Opt-in: build rust/pty-host in release mode, then run node scripts/pty-host-multi.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const exe = process.platform === 'win32' ? 'arkcode-pty-host.exe' : 'arkcode-pty-host';
const hostPath = fileURLToPath(new URL(`../rust/pty-host/target/release/${exe}`, import.meta.url));
const a = { workspace: 'alpha', terminal: 'shared' };
const b = { workspace: 'beta', terminal: 'shared' };

function reaped(pid) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `fixture ${pid} still alive`);
}

async function withHost(scenario, expectedCode = 0) {
    const host = spawn(hostPath, ['--multi'], { stdio: 'pipe', windowsHide: true });
    const closed = new Promise(resolve => host.once('close', (code, signal) => resolve({ code, signal })));
    const lines = createInterface({ input: host.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    const pids = new Set();
    let stderr = '';
    host.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    let pending = 'ready';
    let timer;
    const failure = new Promise((_, reject) => {
        host.once('error', reject);
        host.stdin.on('error', reject);
        timer = setTimeout(() => reject(new Error(`PTY host timed out waiting for ${pending}`)), 45000);
    });

    async function receive(type) {
        pending = type;
        const line = await lines.next();
        assert.ok(!line.done, `EOF waiting for ${type}`);
        const response = JSON.parse(line.value);
        assert.equal(response.type, type, response.message);
        return response;
    }

    function request(command, type) {
        const line = typeof command === 'string' ? command : JSON.stringify(command);
        host.stdin.write(line + '\n');
        return receive(type);
    }

    async function create(ids) {
        const frame = await request({ op: 'create', ...ids }, 'created');
        const { pid } = frame;
        assert.ok(Number.isInteger(pid) && pid > 0 && pid !== host.pid && pid !== process.pid);
        assert.deepEqual(frame, { type: 'created', pid, cols: 80, rows: 24 });
        process.kill(pid, 0);
        pids.add(pid);
        return pid;
    }

    async function run() {
        assert.deepEqual(await receive('ready'), { type: 'ready' });
        await scenario({ request, create, host });
        pending = 'host exit';
        const status = await closed;
        for (const pid of pids) reaped(pid);
        assert.deepEqual(status, { code: expectedCode, signal: null });
        if (expectedCode === 0) assert.ok((await lines.next()).done, 'unexpected frame at shutdown');
    }

    try {
        await Promise.race([run(), failure]);
    } catch (error) {
        host.stdin.end();
        if (!await Promise.race([closed, delay(6000, null, { ref: false })])) {
            if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
            for (const stream of host.stdio) stream.destroy();
            host.unref();
        }
        if (stderr) console.error(stderr);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

function visible(data) {
    return stripVTControlCharacters(data).replace(/[\r\n]/g, '');
}

test('workspace and terminal IDs isolate UTF-16 history, stop and workspace cleanup', () => withHost(async ({ request, create }) => {
    const input = (ids, text) => request({ op: 'input', ...ids, data: `${text}\r` }, 'ok');
    async function read(ids, offset = 0, waitMs = 0) {
        const frame = await request({ op: 'read', ...ids, offset, waitMs }, 'history');
        assert.equal(frame.offset, (frame.historyStart ?? offset) + frame.data.length);
        return frame;
    }
    async function through(ids, start, marker) {
        let offset = start;
        let data = '';
        for (;;) {
            const frame = await read(ids, offset, 100);
            assert.equal(frame.historyStart, undefined);
            assert.equal(frame.exitCode, undefined);
            offset = frame.offset;
            data += frame.data;
            if (!frame.data && visible(data).includes(marker)) return { type: 'history', data, offset };
        }
    }

    for (const malformed of [
        '{', ' '.repeat(65537), ['shutdown'], { op: 2 }, { op: 0, ...a },
        { op: 'stop', ...a }, { op: 'create', workspace: 'alpha' },
        { op: 'create', ...a, terminal: '' }, { op: 'create', ...a, workspace: 'w'.repeat(65) },
        { op: 'create', ...a, terminal: 42 }, { op: 'create', ...a, workspace: '../alpha' },
        { op: 'create', ...a, command: 'other' }, { op: 'shutdown', ...a },
    ]) assert.ok((await request(malformed, 'error')).message);

    const pidA = await create(a);
    const pidB = await create(b);
    assert.notEqual(pidA, pidB);
    assert.match((await request({ op: 'create', ...a }, 'error')).message, /duplicate/);
    const initialA = await through(a, 0, 'fixture-ready');
    const initialB = await through(b, 0, 'fixture-ready');
    await input(a, 'echo alpha-终端🌎');
    const resultA = await through(a, initialA.offset, 'reply:ALPHA-终端🌎!');
    assert.deepEqual(await read(b), initialB);
    await request({ op: 'read', ...b, offset: resultA.offset }, 'error');
    await input(b, 'echo beta');
    const resultB = await through(b, initialB.offset, 'reply:BETA!');
    assert.deepEqual(await read(a, initialA.offset), resultA);
    assert.deepEqual(await request({ op: 'resize', ...a, cols: 100, rows: 32 }, 'resized'),
        { type: 'resized', cols: 100, rows: 32 });

    // Keep a naturally exited terminal alongside a live sibling until workspace removal.
    const sibling = { ...a, terminal: 'sibling' };
    const pidSibling = await create(sibling);
    await input(a, 'exit');
    let final = await read(a);
    while (final.exitCode === undefined) final = await read(a, final.offset, 500);
    assert.equal(final.exitCode, 17);
    reaped(pidA);
    await request({ op: 'create', ...a }, 'error');
    const close = { op: 'closeWorkspace', workspace: a.workspace };
    assert.deepEqual(await request(close, 'closed'), { type: 'closed', count: 2 });
    reaped(pidSibling);
    assert.deepEqual(await request(close, 'closed'), { type: 'closed', count: 0 });
    for (const ids of [a, sibling]) await request({ op: 'read', ...ids, offset: 0 }, 'error');
    assert.deepEqual(await read(b, initialB.offset), resultB);

    const replacement = await create(a);
    assert.ok(!visible((await read(a)).data).includes('ALPHA'));
    const { exitCode } = await request({ op: 'stop', ...b }, 'exit');
    assert.ok(Number.isInteger(exitCode) && exitCode > 0 && exitCode !== 17 && exitCode !== 124);
    reaped(pidB);
    await request({ op: 'stop', ...b }, 'error');
    process.kill(replacement, 0);
    await input(a, 'echo active');
    await through(a, 0, 'reply:ACTIVE!');
    assert.deepEqual(await request({ op: 'shutdown' }, 'exit'), { type: 'exit', exitCode: 0 });
    reaped(replacement);
}));

test('global capacity spans workspaces; EOF reaps every remaining fixture', () => withHost(async ({ request, create, host }) => {
    const first = await create(a);
    const live = new Set([first]);
    for (let i = 1; i < 16; i++) live.add(await create({ workspace: `w${i}`, terminal: a.terminal }));
    assert.equal(live.size, 16);
    assert.match((await request({ op: 'create', ...b }, 'error')).message, /limit/);
    await request({ op: 'stop', ...a }, 'exit');
    reaped(first);
    await create(b);
    host.stdin.end();
}));

test('a failed reply reaps all fixtures even while stdin stays open', () => withHost(async ({ create, host }) => {
    await create(a);
    await create(b);
    const disconnected = once(host.stdout, 'close');
    host.stdout.destroy();
    await disconnected;
    host.stdin.write(JSON.stringify({ op: 'read', ...a, offset: 0 }) + '\n');
}, 1));
