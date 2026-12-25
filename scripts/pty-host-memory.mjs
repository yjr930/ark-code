// Opt-in on Linux: build the release PTY host and agent-service, then run node scripts/pty-host-memory.mjs [--multi].
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const binary = fileURLToPath(new URL('../rust/pty-host/target/release/arkcode-pty-host', import.meta.url));
const size = { cols: 80, rows: 24 };
const pauseMs = 600;
const multi = process.argv.includes('--multi');
const targets = multi
    ? ['alpha', 'beta'].flatMap(workspace => ['first', 'second'].map(terminal => ({ workspace, terminal })))
    : [{}];

async function nodeTerminal() {
    const { default: pty } = await import('node-pty');
    const { TerminalHistory } = await import('../packages/agent-service/dist/terminal-history.js');
    const history = new TerminalHistory();
    const terminal = pty.spawn(binary, ['--protocol-fixture'], size);
    const exited = new Promise(resolve => terminal.onExit(resolve));
    await new Promise(resolve => {
        let startup = '';
        terminal.onData(data => {
            history.append(data);
            if (startup !== null) {
                startup += data;
                if (startup.includes('fixture-ready')) {
                    startup = null;
                    resolve();
                }
            }
        });
    });
    return {
        fixture: terminal.pid,
        input: data => terminal.write(data),
        replay: () => history.replay(0),
        async close() {
            terminal.write('exit\r');
            assert.equal((await exited).exitCode, 17);
        },
    };
}

async function rustTerminals() {
    const host = spawn(binary, [multi ? '--multi' : '--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(host, 'close');
    // Queue one next() per write in request order, including bursts sent in the same turn.
    const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
    async function frame(type, command) {
        if (command) host.stdin.write(JSON.stringify(command) + '\n');
        const line = await lines.next();
        assert.ok(!line.done, `EOF waiting for ${type}`);
        const response = JSON.parse(line.value);
        assert.equal(response.type, type, response.message);
        return response;
    }
    const ready = await frame('ready');
    const terminals = [];
    for (const ids of targets) {
        const { pid, cols, rows } = multi ? await frame('created', { op: 'create', ...ids }) : ready;
        assert.deepEqual({ cols, rows }, size);
        const input = data => frame('ok', { op: 'input', ...ids, data });
        const read = (offset, waitMs) => frame('history', { op: 'read', ...ids, offset, waitMs });
        terminals.push({
            fixture: pid, input,
            replay: () => read(0),
            async close(offset) {
                await input('exit\r');
                for (;;) {
                    const tail = await read(offset, 1000);
                    offset = tail.offset;
                    if (tail.exitCode !== undefined) {
                        assert.equal(tail.exitCode, 17);
                        break;
                    }
                }
                assert.equal((await frame('exit', { op: 'stop', ...ids })).exitCode, 17);
            },
        });
    }
    return {
        terminals, host: host.pid,
        async shutdown() {
            if (multi) assert.equal((await frame('exit', { op: 'shutdown' })).exitCode, 0);
            host.stdin.end();
            assert.deepEqual(await closed, [0, null]);
        },
    };
}

// Compare every retained character to the same fixture output without transferring a MiB over IPC.
function verify({ data, offset, historyStart, exitCode }) {
    assert.equal(exitCode, undefined);
    assert.equal(data.length, 1 << 20);
    assert.equal(historyStart, offset - data.length);
    const end = 'burst-done\r\n';
    assert.ok(data.endsWith(end), 'incomplete burst at replay');
    const suffix = ':abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\r\n';
    const width = 5 + suffix.length;
    const limit = data.length - end.length;
    const partial = limit % width;
    assert.ok(partial <= suffix.length && data.startsWith(suffix.slice(suffix.length - partial)));
    for (let i = partial; i < limit; i += width) {
        let row = 20000 - (limit - i) / width;
        for (let digit = 4; digit >= 0; digit--) {
            if (data.charCodeAt(i + digit) !== 48 + row % 10) assert.fail(`unexpected row at ${i}`);
            row = Math.floor(row / 10);
        }
        if (!data.startsWith(suffix, i + 5)) assert.fail(`unexpected replay at ${i}`);
    }
    return { offset, historyStart, length: data.length };
}

async function collect() {
    global.gc();
    await tick();
    global.gc();
}

async function worker(mode) {
    const abort = () => process.exit(1);
    process.once('disconnect', abort);
    const { terminals, host, shutdown } = mode === 'node'
        ? { terminals: await Promise.all(targets.map(nodeTerminal)) }
        : await rustTerminals();
    const fixtures = terminals.map(t => t.fixture);
    async function checkpoint(stage, details) {
        process.send({ stage, ...details });
        const [command] = await once(process, 'message');
        assert.equal(command, 'continue');
    }
    await collect();
    await checkpoint('ready', { node: process.pid, fixtures, host });
    await Promise.all(terminals.map(t => t.input('burst\r')));
    await delay(pauseMs);
    let replays = await Promise.all(terminals.map(t => t.replay()));
    const metadata = replays.map(verify);
    for (const result of metadata) assert.deepEqual(result, metadata[0]);
    await checkpoint('replayed', metadata[0]);
    // Keep every replay live through the same final sample, then release them together.
    for (const replay of replays) assert.equal(replay.data.length, metadata[0].length);
    replays = null;
    await collect();
    await checkpoint('retained', metadata[0]);
    await Promise.all(terminals.map(t => t.close(metadata[0].offset)));
    await shutdown?.();
    for (const pid of fixtures) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    process.off('disconnect', abort);
}

function sample(pids) {
    let pss = 0, swap = 0;
    for (const pid of pids) {
        const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        pss += Number(/^Pss:\s+(\d+)/m.exec(rollup)[1]);
        swap += Number(/^SwapPss:\s+(\d+)/m.exec(rollup)[1]);
    }
    return { pss, swap };
}

function stats(rows) {
    const result = {};
    for (const key of Object.keys(rows[0])) {
        const values = rows.map(row => row[key]).sort((a, b) => a - b);
        const mid = Math.floor(values.length / 2);
        result[key] = { median: (values[mid] + values[values.length - mid - 1]) / 2, max: values.at(-1) };
    }
    return result;
}

async function measure(mode) {
    const child = fork(new URL(import.meta.url), [mode, ...process.argv.slice(2)], { execArgv: ['--expose-gc'] });
    const exited = once(child, 'exit');
    const messages = on(child, 'message', { close: ['exit'] });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);
    async function receive(stage) {
        const { value } = await messages.next();
        assert.equal(value?.[0].stage, stage, `${mode} worker stopped before ${stage}`);
        return value[0];
    }
    try {
        const { node, fixtures, host } = await receive('ready');
        assert.equal(node, child.pid);
        assert.equal(fixtures.length, targets.length);
        const pids = mode === 'node' ? [node, ...fixtures] : [node, ...fixtures, host];
        assert.ok(pids.every(pid => Number.isInteger(pid) && pid > 1) && new Set(pids).size === pids.length);
        const baseline = sample(pids);
        const samples = [];
        child.send('continue');
        let done = false;
        await Promise.all([receive('replayed').finally(() => { done = true; }), (async () => {
            while (!done) {
                const start = performance.now();
                samples.push(sample(pids));
                await delay(Math.max(1, Math.round(5 - (performance.now() - start))));
            }
        })()]);
        samples.push(sample(pids));
        child.send('continue');
        const { offset, historyStart, length } = await receive('retained');
        const retained = sample(pids);
        child.send('continue');
        assert.deepEqual(await exited, [0, null]);
        const { pss, swap } = stats(samples);
        const metrics = {
            samples: samples.length, baseline: baseline.pss, activeMedian: pss.median, peak: pss.max, retained: retained.pss,
            baselineSwap: baseline.swap, activeMedianSwap: swap.median, peakSwap: swap.max, retainedSwap: retained.swap,
        };
        console.log(JSON.stringify({ mode, pids, ...metrics }));
        return { metadata: { offset, historyStart, length }, metrics };
    } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
}

assert.equal(process.platform, 'linux');
if (process.send) {
    assert.ok(['node', 'rust'].includes(process.argv[2]));
    await worker(process.argv[2]);
} else {
    assert.equal(process.argv.length, multi ? 3 : 2, 'usage: node scripts/pty-host-memory.mjs [--multi]');
    const runs = { node: [], rust: [] };
    let replay;
    for (let round = 0; round < 5; round++) {
        for (const mode of Object.keys(runs)) {
            const { metadata, metrics } = await measure(mode);
            replay ??= metadata;
            assert.deepEqual(metadata, replay);
            runs[mode].push(metrics);
        }
    }
    const scenario = multi ? { targets, size, replayPerTerminal: replay } : { replay };
    console.log(JSON.stringify({ units: 'KiB (Pss, SwapPss)', pauseMs, ...scenario, node: stats(runs.node), rust: stats(runs.rust) }));
}
