// Linux, Node 24: build agent-service, agents and the release PTY host, then run
// node scripts/pty-shell-memory.mjs [--stage <service-directory>] [--rounds 5 | --smoke]
// The observer is outside the measured process tree. No HTTP server or real workspace is used.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

assert.equal(process.platform, 'linux');
const { values: { stage, smoke, rounds } } = parseArgs({ options: {
    stage: { type: 'string' }, smoke: { type: 'boolean' }, rounds: { type: 'string' },
} });
const repetitions = Number(rounds ?? (smoke ? 1 : 5));
assert.ok(Number.isSafeInteger(repetitions) && repetitions > 0 && !(smoke && rounds), 'use --rounds N or --smoke');
const app = fileURLToPath(new URL('../', import.meta.url));
const serviceDir = stage ? resolve(stage) : join(app, 'packages/agent-service');
const hostPath = join(stage ? join(serviceDir, 'native') : join(app, 'rust/pty-host/target/release'), 'arkcode-pty-host');
const workspace = 'synthetic';
const dimensions = { cols: 100, rows: 30 };
const bash = {
    shell: 'custom', executable: '/bin/bash', args: ['--noprofile', '--norc', '-i'],
    env: { HISTFILE: '/dev/null', HISTSIZE: '0', INPUTRC: '/dev/null', PS1: 'PTY-$$-READY', PS2: '' },
};
const probes = smoke ? 4 : 100;
const rows = smoke ? 9216 : 32768;
const capacity = 1 << 20;
const rowWidth = 128; // Bash printf writes 126 digits and the PTY maps LF to CRLF.
const end = 'PTY-END\r\n';
const burstBytes = rows * rowWidth + end.length;
const intervalMs = 5;

async function loadService() {
    const entry = join(serviceDir, 'dist/terminal.js');
    // An unpacked stage may contain just dist/ and native/. In that case use
    // the checkout's node-pty for both runs, preserving the staged Rust loader.
    if (stage) {
        try { createRequire(entry).resolve('node-pty'); }
        catch (error) {
            if (error.code !== 'MODULE_NOT_FOUND') throw error;
            const local = createRequire(join(app, 'packages/agent-service/package.json'));
            registerHooks({ resolve(id, context, next) {
                if (id === 'node-pty' || id === 'node-pty/package.json') {
                    return { url: pathToFileURL(local.resolve(id)).href, shortCircuit: true };
                }
                return next(id, context);
            } });
        }
    }
    return import(pathToFileURL(entry));
}

// Exercise TerminalService's JSON input, subscriptions and output framing in memory.
// Keep only a small marker tail during streaming, never a transcript per client.
class Client extends EventEmitter {
    offset = 0;
    tail = '';
    closed = false;

    send(raw) {
        try {
            const frame = JSON.parse(raw);
            if (frame.type === 'closed') return;
            if (frame.type === 'ready') {
                this.ready = frame;
                this.offset = frame.offset;
                return;
            }
            assert.equal(frame.type, 'output', `unexpected terminal frame: ${frame.type}`);
            assert.equal(frame.offset, this.offset + frame.data.length);
            this.offset = frame.offset;
            this.tail = (this.tail + frame.data).slice(-128);
            const match = this.pattern?.exec(this.tail);
            if (match) {
                this.pattern = undefined;
                this.tail = '';
                this.emit('marker', match, performance.now());
            }
        } catch (error) {
            // sendJson catches socket exceptions; surface validation failures to the worker.
            queueMicrotask(() => { throw error; });
        }
    }

    close() { this.closed = true; this.emit('close'); }

    wait(pattern, command) {
        this.pattern = pattern;
        const marker = once(this, 'marker');
        if (command) {
            const data = command + '\r';
            assert.ok(this.emit('message', JSON.stringify({ type: 'input', data })));
        }
        return marker;
    }

    reconnect(offset) {
        this.disconnect();
        this.ready = undefined;
        this.disconnect = this.service.connect(workspace, this.id, this, offset, true);
        const replay = this.ready;
        this.ready = undefined;
        assert.equal(replay.terminal.id, this.id);
        assert.equal(replay.terminal.status, 'running');
        return replay;
    }
}

async function start(service) {
    const client = new Client();
    client.service = service;
    const ready = client.wait(/PTY-(\d+)-READY/);
    client.id = service.create(workspace, bash, dimensions).id;
    client.disconnect = service.connect(workspace, client.id, client, 0, true);
    assert.equal(client.ready.offset, 0);
    client.ready = undefined;
    const [match, time] = await ready;
    client.pid = Number(match[1]);
    client.started = time;
    // Split the marker in the command so terminal echo cannot satisfy the wait.
    await client.wait(/PTY-SET\r\n/, "bind 'set enable-bracketed-paste off'; stty -echo; PS1=; printf 'PTY-%s\\n' SET");
    return client;
}

async function probe(client, n) {
    const pattern = new RegExp(`ACK-${n}\\r\\n`);
    const start = performance.now();
    const [, time] = await client.wait(pattern, `printf 'ACK-%s\\n' ${n}`);
    return time - start;
}

async function burst(client) {
    const offset = client.offset;
    const [, time] = await client.wait(/PTY-END\r\n/,
        `for ((i=0;i<${rows};i++)); do printf '%0126d\\n' "$i"; done; printf 'PTY-%s\\n' END`);
    assert.equal(client.offset - offset, burstBytes, 'unexpected stream length');
    return time;
}

function replay(client) {
    const offset = client.offset;
    const window = client.reconnect(0);
    assert.equal(window.offset, offset);
    assert.equal(window.historyStart, offset - capacity);
    assert.equal(window.data.length, capacity);
    assert.ok(window.data.endsWith(end));
    // Verify every retained row, including the partial first row, without a second MiB buffer.
    for (let pos = capacity - end.length - rowWidth, row = rows - 1; pos > -rowWidth; pos -= rowWidth, row--) {
        const expected = String(row).padStart(rowWidth - 2, '0') + '\r\n';
        assert.ok(window.data.startsWith(expected.slice(Math.max(0, -pos)), Math.max(0, pos)), `bad replay row ${row}`);
    }
    const suffix = client.reconnect(offset - end.length);
    assert.equal(suffix.historyStart, undefined);
    assert.equal(suffix.offset, offset);
    assert.equal(suffix.data, end);
    return { offset, historyStart: window.historyStart };
}

async function collect() {
    global.gc();
    await tick();
    global.gc();
}

async function checkpoint(phase, details = {}) {
    process.send({ phase, ...details });
    const [reply] = await once(process, 'message');
    assert.equal(reply, 'continue');
}

async function worker(count) {
    const { TerminalService } = await loadService();
    const logs = [];
    const service = new TerminalService({ get: () => ({ path: '/' }) }, message => logs.push(message));
    const abort = () => { service.dispose(); process.exit(1); };
    process.once('disconnect', abort);
    try {
        const before = performance.now();
        const clients = await Promise.all(Array.from({ length: count }, () => start(service)));
        const startupMs = Math.max(...clients.map(c => c.started)) - before;
        assert.deepEqual(logs.filter(line => /Rust PTY|fallback/i.test(line)), [], 'Rust PTY fallback or host failure');
        const timings = [];
        for (let n = 0; n < probes; n++) timings.push(...await Promise.all(clients.map(c => probe(c, n))));
        timings.sort((a, b) => a - b);
        const inputP95Ms = timings[Math.ceil(timings.length * 0.95) - 1];
        await collect();
        await checkpoint('ready', { shells: clients.map(c => c.pid), startupMs, inputP95Ms });
        const begin = performance.now();
        const finished = await Promise.all(clients.map(burst));
        const outputMs = Math.max(...finished) - begin;
        await checkpoint('streamed', { outputMs });
        const replays = clients.map(replay);
        await Promise.all(clients.map(c => probe(c, probes)));
        assert.deepEqual(service.memoryStats(), {
            loaded: count, running: count, webSockets: count, historyBufferBytes: count * capacity * 2,
        });
        await checkpoint('replayed', { replays });
        await collect();
        await checkpoint('retained');
        const closing = performance.now();
        await service.closeWorkspace(workspace);
        const closeMs = performance.now() - closing;
        assert.deepEqual(service.memoryStats(), { loaded: 0, running: 0, webSockets: 0, historyBufferBytes: 0 });
        assert.ok(clients.every(c => c.closed && !c.listenerCount('message')));
        await checkpoint('closed', { closeMs });
    } finally {
        process.off('disconnect', abort);
        service.dispose();
    }
}

function parent(pid) {
    return Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]);
}

function processes(mode, node, shells, count) {
    assert.equal(new Set(shells).size, count);
    for (const pid of shells) {
        assert.ok(Number.isSafeInteger(pid) && pid > 1);
        assert.equal(realpathSync(`/proc/${pid}/exe`), realpathSync(bash.executable));
    }
    const owner = parent(shells[0]);
    assert.ok(shells.every(pid => parent(pid) === owner), 'mixed PTY backends');
    if (mode === 'node') {
        assert.equal(owner, node);
        return { node, shells };
    }
    assert.notEqual(owner, node, 'Rust PTY fell back to node-pty');
    assert.equal(parent(owner), node);
    assert.equal(realpathSync(`/proc/${owner}/exe`), realpathSync(hostPath));
    assert.equal(readFileSync(`/proc/${owner}/cmdline`, 'utf8').split('\0')[1], '--shell');
    return { node, host: owner, shells };
}

// Sum a whole process tree per observation; never add independent per-PID peaks.
function sample(pids) {
    let pss = 0, swapPss = 0;
    for (const pid of pids) {
        const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        pss += Number(/^Pss:\s+(\d+)/m.exec(rollup)[1]);
        swapPss += Number(/^SwapPss:\s+(\d+)/m.exec(rollup)[1]);
    }
    return { pss, swapPss };
}

async function measure(mode, count, round) {
    // Allowlist the entire inherited environment; neither the service nor Bash sees caller secrets.
    const env = { HOME: '/nonexistent', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', SHELL: '/bin/bash' };
    if (!stage) env.ARKCODE_SOURCE_MODE = '1';
    if (mode === 'rust') env.ARKCODE_RUST_PTY = '1';
    const child = fork(new URL(import.meta.url), process.argv.slice(2), { env: { ...env, BENCH_SHELLS: String(count) }, execArgv: ['--expose-gc'] });
    const exited = once(child, 'exit');
    const messages = on(child, 'message', { close: ['exit'] });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 60000);
    async function receive(phase) {
        const { value } = await messages.next();
        assert.equal(value?.[0].phase, phase, `${mode} worker stopped before ${phase}`);
        return value[0];
    }
    try {
        const { shells, startupMs, inputP95Ms } = await receive('ready');
        const tree = processes(mode, child.pid, shells, count);
        const pids = Object.values(tree).flat();
        const baseline = sample(pids);
        let samples = 0, peakPss = baseline.pss, peakSwapPss = baseline.swapPss;
        function observe() {
            const { pss, swapPss } = sample(pids);
            samples++;
            peakPss = Math.max(peakPss, pss);
            peakSwapPss = Math.max(peakSwapPss, swapPss);
        }
        async function monitor(phase) {
            const timer = setInterval(observe, intervalMs);
            try {
                child.send('continue');
                const result = await receive(phase);
                observe();
                return result;
            } finally { clearInterval(timer); }
        }
        const { outputMs } = await monitor('streamed');
        const streamPeakPss = peakPss;
        const { replays } = await monitor('replayed');
        child.send('continue');
        await receive('retained');
        const retained = sample(pids);
        child.send('continue');
        const { closeMs } = await receive('closed');
        child.send('continue');
        assert.deepEqual(await exited, [0, null]);
        for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        const metrics = {
            baselinePss: baseline.pss, streamPeakPss, peakPss, retainedPss: retained.pss,
            baselineSwapPss: baseline.swapPss, peakSwapPss, retainedSwapPss: retained.swapPss,
            startupMs, inputP95Ms, outputMs, closeMs,
        };
        console.log(JSON.stringify({ mode, round, tree, samples, replays, metrics }));
        return metrics;
    } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
}

function medians(runs) {
    return Object.fromEntries(Object.keys(runs[0]).map(key => {
        const values = runs.map(run => run[key]).sort((a, b) => a - b);
        const mid = Math.floor(values.length / 2);
        return [key, (values[mid] + values[values.length - mid - 1]) / 2];
    }));
}

if (process.send) {
    await worker(Number(process.env.BENCH_SHELLS));
} else {
    for (const count of [1, 4]) {
        const runs = { node: [], rust: [] };
        for (let round = 1; round <= repetitions; round++) {
            for (const mode of round % 2 ? ['node', 'rust'] : ['rust', 'node']) {
                runs[mode].push(await measure(mode, count, round));
            }
        }
        console.log(JSON.stringify({ units: 'KiB (Pss, SwapPss), ms', shells: count, rounds: repetitions,
            dimensions, intervalMs, probesPerShell: probes, bytesPerShell: burstBytes, historyUnitsPerShell: capacity,
            median: { node: medians(runs.node), rust: medians(runs.rust) } }));
    }
}
