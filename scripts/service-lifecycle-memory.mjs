// Linux/WSL, Node 24, openssl, and a trusted service stage (dist + node_modules).
// node scripts/service-lifecycle-memory.mjs --stage /path/to/stage --workspace /path/to/checkout --cycles 3 --idle-seconds 5,720,1800
// Each run keeps private fixtures and samples.jsonl under <workspace>/.onetime/. Idle offsets
// start at the last workspace removal. --direct isolates snapshot reads from GET /sessions.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { request } from 'node:https';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const host = '127.0.0.1';
const diagnostics = '/api/diagnostics/memory';
const timeoutMs = 30_000;
const messages = 200;

export function options(args) {
    const { values } = parseArgs({ args, options: {
        stage: { type: 'string' }, workspace: { type: 'string', default: fileURLToPath(new URL('../../', import.meta.url)) },
        cycles: { type: 'string', default: '3' }, sessions: { type: 'string', default: '6' },
        terminals: { type: 'string', default: '2' }, 'idle-seconds': { type: 'string', default: '1' },
        direct: { type: 'boolean', default: false },
    } });
    assert(values.stage && values.workspace, 'Supply --stage <directory> and optionally --workspace <directory>');
    const count = (value, name) => {
        assert(/^\d+$/.test(value) && Number.isSafeInteger(+value) && +value > 0, `Invalid ${name}`);
        return +value;
    };
    const idle = values['idle-seconds'].split(',').map(value => count(value, 'idle time'));
    assert(idle.every((time, i) => time <= 2_147_483 && (!i || time > idle[i - 1])), 'Use increasing timer offsets in seconds');
    return { stage: resolve(values.stage), workspace: resolve(values.workspace), direct: values.direct, idle,
        cycles: count(values.cycles, 'cycles'), sessions: count(values.sessions, 'sessions'), terminals: count(values.terminals, 'terminals') };
}

export function rollup(text) {
    function field(name) {
        const match = new RegExp(`^${name}: +([0-9]+) kB$`, 'm').exec(text);
        assert(match, `Missing ${name} in smaps_rollup`);
        return Number(match[1]);
    }
    return { pssKiB: field('Pss'), swapPssKiB: field('SwapPss') };
}

// Only walk children of this run's service, including children spawned by worker threads.
async function processMemory(pid) {
    const service = rollup(await readFile(`/proc/${pid}/smaps_rollup`, 'utf8'));
    const tree = { ...service, processes: 1, disappeared: 0 };
    const pending = new Set([pid]);
    for (const current of pending) {
        try {
            if (current !== pid) {
                const child = rollup(await readFile(`/proc/${current}/smaps_rollup`, 'utf8'));
                tree.pssKiB += child.pssKiB;
                tree.swapPssKiB += child.swapPssKiB;
                tree.processes++;
            }
            const tasks = `/proc/${current}/task`;
            await Promise.all((await readdir(tasks)).map(async tid => {
                const children = await readFile(`${tasks}/${tid}/children`, 'utf8').catch(error => {
                    if (error.code !== 'ENOENT') throw error;
                    return '';
                });
                for (const child of children.match(/\d+/g) ?? []) pending.add(Number(child));
            }));
        } catch (error) {
            if (current === pid || !['ENOENT', 'ESRCH'].includes(error.code)) throw error;
            tree.disappeared++;
        }
    }
    return { service, tree };
}

function fixtures(workspace) {
    const now = new Date().toISOString();
    const day = join(workspace, '.onetime', now.slice(0, 10));
    mkdirSync(day, { recursive: true });
    const run = mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-service-lifecycle-`));
    const home = join(run, 'home');
    const ark = join(home, '.arkcode');
    const env = { HOME: home, TMPDIR: join(run, 'tmp'), PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        ARKCODE_HOME: ark, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', SHELL: '/bin/bash', LANG: 'C.UTF-8' };
    mkdirSync(env.TMPDIR);
    mkdirSync(join(ark, 'pi-agent'), { recursive: true });
    // Reserve the built-in name so the service never adds its default enabled Exa launcher.
    writeFileSync(join(ark, 'pi-agent/mcp.json'), JSON.stringify({ mcpServers: { exa: { command: '/bin/false', enabled: false } } }));
    const tls = { keyPath: join(ark, 'key.pem'), certPath: join(ark, 'cert.pem') };
    execFileSync('openssl', [
        'req', '-x509', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-days', '1',
        '-subj', `/CN=${host}`, '-addext', `subjectAltName=IP:${host}`, '-keyout', tls.keyPath, '-out', tls.certPath,
    ], { env, cwd: home, stdio: 'pipe' });
    return { run, env, ark, home, tls };
}

function sessions(path, count) {
    const dir = join(path, '.arkcode/agents/sessions');
    mkdirSync(dir, { recursive: true });
    const timestamp = '2026-01-01T00:00:00.000Z';
    const entry = n => n.toString(16).padStart(8, '0');
    const rows = Array.from({ length: messages }, (_, i) => JSON.stringify({ type: 'message', id: entry(i),
        parentId: i ? entry(i - 1) : null, timestamp, message: { role: 'user', timestamp: Date.parse(timestamp) + i,
            content: `Synthetic ${i}: ${'x'.repeat(1024)}` } })).join('\n');
    return Array.from({ length: count }, (_, i) => {
        const id = `synthetic-${i}`;
        const header = JSON.stringify({ type: 'session', version: 3, id, timestamp });
        writeFileSync(join(dir, `${id}.jsonl`), `${header}\n${rows}\n`, { flag: 'wx' });
        return id;
    });
}

async function choosePort() {
    const server = createServer().listen(0, host);
    await once(server, 'listening');
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

function client(entry, port, ca, signal) {
    const WebSocket = createRequire(entry)('ws');
    let cookie;
    async function api(path, method = 'GET', body, expected = 200) {
        const headers = cookie ? { cookie } : {};
        if (body) headers['content-type'] = 'application/json';
        const req = request({ host, port, ca, method, path, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
        const response = once(req, 'response');
        req.end(JSON.stringify(body));
        const [res] = await response;
        let raw = '';
        for await (const chunk of res.setEncoding('utf8')) raw += chunk;
        assert.equal(res.statusCode, expected, `${method} ${path}: HTTP ${res.statusCode}`);
        if (path === '/api/auth/login') {
            cookie = res.headers['set-cookie']?.[0]?.split(';')[0];
            assert(cookie, 'Missing login cookie');
        }
        return raw ? JSON.parse(raw) : undefined;
    }
    async function connect(path, type) {
        const socket = new WebSocket(`wss://${host}:${port}${path}`, { ca, headers: { cookie }, handshakeTimeout: timeoutMs });
        const closed = new Promise(resolve => socket.once('close', resolve));
        socket.on('error', () => socket.terminate());
        // ws can deliver several PTY frames synchronously in one TCP read.
        const frames = on(socket, 'message', { close: ['close'], signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
        async function next(expected) {
            const { value, done } = await frames.next();
            assert(!done, `${path}: connection closed before ${expected}`);
            const frame = JSON.parse(value[0]);
            assert.equal(frame.type, expected, `${path}: expected ${expected}, received ${frame.type}`);
            return frame;
        }
        async function waitClosed() {
            const timer = setTimeout(() => socket.terminate(), timeoutMs);
            try { assert.notEqual(await closed, 1006, `${path}: abnormal WebSocket close`); }
            finally { clearTimeout(timer); }
        }
        return { socket, first: await next(type), next, waitClosed };
    }
    return { api, connect };
}

async function prefetch(connect, workspaceId, id) {
    const { first, waitClosed } = await connect(`/ws/agent/${workspaceId}/${id}?oneShot=1&snapshotsOnly=1`, 'snapshot');
    await waitClosed();
    assert.equal(first.session.id, id);
    assert.equal(first.session.stats.scope, 'displayPage');
    assert.equal(first.session.totalDisplayMessages, messages);
    assert.equal(first.session.messages.length, 100);
}

async function reconnect({ api, connect }, workspaceId) {
    const { id } = await api(`/api/workspaces/${workspaceId}/terminals`, 'POST', { cols: 100, rows: 30 }, 201);
    const path = `/ws/terminal/${workspaceId}/${id}?history=window`;
    const { socket, first, next, waitClosed } = await connect(path, 'ready');
    // A split marker distinguishes bash output from the PTY's echo of the input command.
    socket.send(JSON.stringify({ type: 'input', data: "printf '%s%s\\n' lifecycle- ready\r" }));
    let data = '';
    while (!data.includes('lifecycle-ready')) data += (await next('output')).data;
    socket.close();
    await waitClosed();
    const replay = await connect(`${path}&offset=${first.offset}`, 'ready');
    assert.equal(replay.first.terminal.id, id);
    assert.match(replay.first.data, /lifecycle-ready/);
    return replay;
}

// Keep taking samples on retention regressions so a single stale cache cannot hide growth over cycles.
export function violations({ sessions, terminals, sessionList, subagents, sseSubscribers, process }, phase, count) {
    const issues = [];
    const check = (name, actual, expected = 0) => {
        if (actual !== expected) issues.push(`${name}: expected ${expected}, got ${actual}`);
    };
    if (!(process.rss > 0 && process.heapUsed > 0)) issues.push('Invalid process memory counters');
    check('sseSubscribers', sseSubscribers);
    for (const field of ['loaded', 'running', 'connected', 'webSockets', 'opening', 'evicting', 'cachedDisplayMessages', 'mcpSessionRegistrations']) {
        check(`sessions.${field}`, sessions[field]);
    }
    const active = phase === 'reconnected' ? count : 0;
    for (const field of ['loaded', 'running', 'webSockets']) check(`terminals.${field}`, terminals[field], active);
    if (active) {
        if (!(terminals.historyBufferBytes > 0)) issues.push('Missing terminal history');
    } else check('terminals.historyBufferBytes', terminals.historyBufferBytes);
    if (['cold', 'removed', 'idle'].includes(phase)) {
        for (const field of ['workspaces', 'files']) check(`sessionList.${field}`, sessionList[field]);
        for (const field of ['workspaces', 'runs', 'serializedRuns', 'pendingWrites', 'pendingCalls']) check(`subagents.${field}`, subagents[field]);
    }
    return issues;
}

async function exercise(config, fixture, service, client, started, signal) {
    const { api, connect } = client;
    const { run } = fixture;
    const failures = [];
    const sample = async (cycle, phase, timing = {}) => {
        const at = performance.now();
        const [memory, stats] = await Promise.all([processMemory(service.pid), api(diagnostics)]);
        const issues = violations(stats, phase, config.terminals);
        const row = { cycle, phase, elapsedMs: Math.round(at - started), sampleMs: Math.round(performance.now() - at),
            ...timing, ...memory, diagnostics: stats, issues };
        appendFileSync(join(run, 'samples.jsonl'), JSON.stringify(row) + '\n');
        console.log(JSON.stringify(row));
        if (issues.length) failures.push(`${cycle}/${phase}: ${issues.join('; ')}`);
    };
    await sample(0, 'cold');
    let removed;
    for (let cycle = 1; cycle <= config.cycles; cycle++) {
        const path = join(fixture.home, `workspace-${cycle}`);
        const ids = sessions(path, config.sessions);
        const { id } = await api('/api/workspaces', 'POST', { path }, 201);
        const url = `/api/workspaces/${id}`;
        if (!config.direct) {
            const list = await api(`${url}/sessions`);
            assert.deepEqual(list.sessions.map(session => session.id).sort(), [...ids].sort());
        }
        for (const session of ids) await prefetch(connect, id, session);
        await sample(cycle, 'prefetched');
        const terminals = [];
        for (let i = 0; i < config.terminals; i++) terminals.push(await reconnect(client, id));
        await sample(cycle, 'reconnected');
        // Cover explicit terminal closure and workspace-driven teardown of a live terminal.
        for (const terminal of terminals.slice(1)) {
            await api(`${url}/terminals/${terminal.first.terminal.id}`, 'DELETE', undefined, 204);
            await terminal.waitClosed();
        }
        await api(url, 'DELETE', undefined, 204);
        removed = performance.now();
        await terminals[0].waitClosed();
        assert.deepEqual((await api('/api/workspaces')).workspaces, []);
        await sample(cycle, 'removed');
    }
    for (const seconds of config.idle) {
        await sleep(Math.max(0, removed + seconds * 1000 - performance.now()), undefined, { signal });
        await sample(config.cycles, 'idle', { targetIdleSeconds: seconds, idleMs: Math.round(performance.now() - removed) });
    }
    assert(!failures.length, failures.join('\n'));
}

async function main(config) {
    assert.equal(process.platform, 'linux', 'Requires Linux /proc and bash');
    process.umask(0o077);
    const entry = join(config.stage, 'dist/index.js');
    const { hashPassword } = await import(pathToFileURL(join(config.stage, 'dist/auth.js')));
    const fixture = fixtures(config.workspace);
    const { run, home, ark, tls, env } = fixture;
    const port = await choosePort();
    const username = 'fixture', password = randomUUID();
    const preferences = { terminal: { shell: 'custom', executable: '/bin/bash', args: ['--noprofile', '--norc'], env: {} },
        sessionAutomation: { autoName: { enabled: false }, autoGroup: { enabled: false }, idleCompact: { enabled: false } } };
    writeFileSync(join(ark, 'config.json'), JSON.stringify({ listen: { host, port }, tls, workspaces: [], preferences,
        auth: { username, passwordHash: await hashPassword(password) } }));
    const controller = new AbortController();
    const { signal } = controller;
    const stop = () => controller.abort();
    const { api, connect } = client(entry, port, readFileSync(tls.certPath), signal);
    const log = join(run, 'service.log');
    const fd = openSync(log, 'ax');
    const started = performance.now();
    const service = spawn(process.execPath, [entry], { cwd: home, env, stdio: ['ignore', fd, fd] });
    closeSync(fd);
    const exited = new Promise(resolve => service.once('close', resolve));
    service.once('exit', stop);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.error(`Run: ${run}`);
    try {
        await once(service, 'spawn');
        while (!readFileSync(log, 'utf8').includes(`agent-service: listening on https://${host}:${port} (pid ${service.pid})`)) {
            assert(performance.now() - started < timeoutMs, `Service start timeout; inspect ${log}`);
            await sleep(50, undefined, { signal });
        }
        const health = await api('/api/health');
        assert.equal(health.home, ark);
        assert.equal(health.osHome, home);
        writeFileSync(join(run, 'run.json'), JSON.stringify({ ...config, messages, node: process.version, version: health.version, pid: service.pid }, null, 2));
        await api(diagnostics, 'GET', undefined, 401);
        await api('/api/auth/login', 'POST', { username, password });
        await exercise(config, fixture, service, { api, connect }, started, signal);
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        service.kill('SIGTERM');
        const timer = setTimeout(() => service.kill('SIGKILL'), 20_000);
        try { await exited; } finally { clearTimeout(timer); }
    }
}

if (import.meta.main) await main(options(process.argv.slice(2)));
