// Opt-in: build rust/pty-host in release mode, then run node scripts/pty-host-protocol.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const exe = process.platform === 'win32' ? 'arkcode-pty-host.exe' : 'arkcode-pty-host';
const hostPath = fileURLToPath(new URL(`../rust/pty-host/target/release/${exe}`, import.meta.url));
const capacity = 1048576;

async function withHost(scenario) {
    const host = spawn(hostPath, ['--serve'], { stdio: 'pipe', windowsHide: true });
    const closed = new Promise(resolve => host.once('close', (code, signal) => resolve({ code, signal })));
    let stderr = '';
    host.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    const lines = createInterface({ input: host.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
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

    async function run() {
        const { pid, cols, rows } = await receive('ready');
        assert.ok(Number.isInteger(pid) && pid > 0 && pid !== host.pid && pid !== process.pid);
        assert.ok(Number.isInteger(cols) && cols > 0 && Number.isInteger(rows) && rows > 0);
        process.kill(pid, 0); // Check liveness without signalling the fixture.
        await scenario(request, () => host.stdin.end());
        pending = 'shutdown';
        assert.deepEqual(await closed, { code: 0, signal: null });
        assert.ok((await lines.next()).done, 'unexpected frame at shutdown');
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }

    try {
        await Promise.race([run(), failure]);
    } catch (error) {
        // Give EOF cleanup a chance to reap the fixture before forcing our own host down.
        host.stdin.end();
        const cleanup = new AbortController();
        if (!await Promise.race([closed, delay(6000, null, { signal: cleanup.signal })])) {
            if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
            for (const stream of host.stdio) stream.destroy();
            host.unref();
        }
        cleanup.abort();
        if (stderr) console.error(stderr);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

// Marker checks ignore terminal decoration. All offsets and replay comparisons use raw JS strings.
function visible(data) {
    return stripVTControlCharacters(data).replace(/[\r\n]/g, '');
}

test('PTY protocol recovers, replays bounded history and drains output before exit', () => withHost(async request => {
    // CR is Enter for ConPTY and maps to newline via the Unix PTY line discipline.
    const input = line => request({ op: 'input', data: `${line}\r` }, 'ok');
    async function read(offset, waitMs = 0) {
        const frame = await request({ op: 'read', offset, waitMs }, 'history');
        assert.equal(typeof frame.data, 'string');
        assert.equal(frame.offset, (frame.historyStart ?? offset) + frame.data.length);
        if (frame.historyStart !== undefined) {
            assert.ok(frame.historyStart > offset);
            assert.equal(frame.historyStart, frame.offset - capacity);
        }
        return frame;
    }

    async function until(offset, marker) {
        for (;;) {
            const frame = await read(offset);
            assert.equal(frame.exitCode, undefined);
            if (visible(frame.data).includes(marker)) {
                // The marker and trailing terminal controls can arrive in separate reads.
                const tail = await read(frame.offset, 100);
                if (tail.data) continue;
                return frame;
            }
            await delay(50);
        }
    }

    assert.ok((await request('{', 'error')).message);
    const oversized = JSON.stringify({ op: 'read', offset: 0 }) + ' '.repeat(65536 * 2);
    assert.match((await request(oversized, 'error')).message, /64 KiB/);
    const initial = await read(0);
    assert.equal(initial.historyStart, undefined);
    assert.ok(visible(initial.data).includes('fixture-ready'));
    await input('echo probe-终端🌎');
    const echo = await until(initial.offset, 'reply:PROBE-终端🌎!');
    assert.equal(echo.historyStart, undefined);
    assert.deepEqual(await read(initial.offset), echo);
    assert.deepEqual(await request({ op: 'resize', cols: 100, rows: 32 }, 'resized'),
        { type: 'resized', cols: 100, rows: 32 });

    // Keep this consumer's absolute cursor fixed through the burst, including any polling retries.
    const paused = echo.offset;
    await input('burst');
    await delay(200);
    const burst = await until(paused, 'burst-done');
    assert.equal(burst.data.length, capacity);
    assert.ok(burst.historyStart > paused);
    assert.deepEqual(await read(paused), burst);
    assert.deepEqual(await read(burst.historyStart - 1), burst);
    const boundary = await read(burst.historyStart);
    assert.equal(boundary.historyStart, undefined);
    assert.equal(boundary.data, burst.data);
    const cursor = burst.offset - 256;
    assert.equal((await read(cursor)).data, burst.data.slice(-256));
    assert.match((await request({ op: 'read', offset: burst.offset + 1 }, 'error')).message, /exceeds/);

    await input('echo resumed');
    const resumed = await until(burst.offset, 'reply:RESUMED!');
    assert.equal(resumed.historyStart, undefined);
    assert.equal(visible(resumed.data).split('reply:RESUMED!').length - 1, 1);
    assert.deepEqual(await read(resumed.offset), { type: 'history', offset: resumed.offset, data: '' });

    await input('echo final');
    await input('exit');
    let end = resumed.offset;
    let data = '';
    for (;;) {
        const frame = await read(end, 1000);
        assert.equal(frame.historyStart, undefined);
        end = frame.offset;
        data += frame.data;
        if (frame.exitCode !== undefined) {
            assert.equal(frame.exitCode, 17);
            break;
        }
    }
    assert.ok(visible(data).includes('reply:FINAL!'));
    assert.deepEqual(await read(resumed.offset), { type: 'history', offset: end, data, exitCode: 17 });
    assert.deepEqual(await read(end), { type: 'history', offset: end, data: '', exitCode: 17 });
    assert.deepEqual(await request({ op: 'stop' }, 'exit'), { type: 'exit', exitCode: 17 });
}));

test('stop reaps a live PTY fixture', () => withHost(async request => {
    const { exitCode } = await request({ op: 'stop' }, 'exit');
    assert.ok(Number.isInteger(exitCode) && exitCode > 0 && exitCode !== 17 && exitCode !== 124);
}));

test('stdin EOF reaps a live PTY fixture without a response', () => withHost((_, end) => end()));
