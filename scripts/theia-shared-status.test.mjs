import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const compiled = new Map();
const url = 'https://localhost:8000/service';

// Exercise the real facade, sharing registry, SSE parser and reconnect loop with local transports and timers.
function fixture() {
    const requests = [];
    const timers = new Set();
    const warnings = [];
    function schedule(callback, delay, repeat = false) {
        const timer = { callback, delay, repeat };
        timers.add(timer);
        return timer;
    }
    const cancel = timer => timers.delete(timer);
    function fire(delay, expected = 1) {
        const pending = [...timers].filter(timer => timer.delay === delay);
        assert.equal(pending.length, expected, `scheduled callbacks at ${delay} ms`);
        for (const timer of pending) {
            if (!timer.repeat) cancel(timer);
            timer.callback();
        }
    }
    function request(target, { headers }, accept) {
        const req = Object.assign(new EventEmitter(), {
            target, headers, destroyed: 0, end() {}, destroy() { this.destroyed++; },
            reply(statusCode = 200) {
                const res = Object.assign(new EventEmitter(), {
                    statusCode, destroyed: 0, setEncoding() {}, resume() {}, destroy() { this.destroyed++; },
                    status(workspaceId) {
                        this.emit('data', `event: session-status-changed\ndata: ${JSON.stringify({ workspaceId })}\n\n`);
                    }
                });
                accept(res);
                return res;
            }
        });
        requests.push(req);
        return req;
    }
    function load(source, imports = {}) {
        if (!compiled.has(source)) {
            const filename = fileURLToPath(new URL(`../packages/agents/src/backend/${source}.ts`, import.meta.url));
            const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
                compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
            });
            compiled.set(source, compileFunction(outputText,
                ['exports', 'require', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'console'], { filename }));
        }
        const exports = {};
        compiled.get(source)(exports, id => imports[id] ?? (id.startsWith('node:') ? require(id) : {}),
            schedule, cancel, (fn, delay) => schedule(fn, delay, true), cancel, { warn: message => warnings.push(message) });
        return exports;
    }
    const httpModule = load('agent-service/http');
    const events = load('agent-service/events', { './http': httpModule, 'node:http': { request }, 'node:https': { request } });
    const shared = load('agent-service/shared-status-events', { './events': events });
    const { AgentsBackendService } = load('agents-backend-service', { './agent-service/shared-status-events': shared });
    const client = () => new httpModule.AgentServiceHttp(url, 'session=first');
    const connection = {
        http: client(), currentStatus: { phase: 'connected', url }, onDidChange: () => ({ dispose() {} }),
        probeHeaders: async () => ({ Authorization: 'first' })
    };
    function facade(workspace, scope = connection, listStatuses = async id => [id]) {
        const frames = [];
        const service = new AgentsBackendService(scope, { onFrame: frame => frames.push(frame) }, {}, {});
        service.clientFor = () => ({ listStatuses });
        service.bindWorkspace({ id: workspace });
        return { service, frames };
    }
    return { facade, connection, client, requests, timers, fire, warnings, ...shared };
}

test('facades share one stream, debounce by workspace, rebind and close on the last disposal', async () => {
    const { facade, requests, fire, timers } = fixture();
    const a = facade('a');
    const b = facade('b');
    await setImmediate();
    const res = requests[0].reply();
    assert.equal(requests[0].target.href, `${url}/api/events`);
    a.service.bindWorkspace({ id: 'a' });
    await setImmediate();
    assert.equal(requests.length, 1);
    a.frames.length = b.frames.length = 0;
    res.status('a');
    res.status('a');
    fire(250);
    await setImmediate();
    assert.deepEqual(a.frames, [{ type: 'status', sessions: ['a'] }]);
    assert.deepEqual(b.frames, []);
    res.status('a');
    a.service.bindWorkspace({ id: 'c' });
    await setImmediate();
    assert.equal(requests.length, 1);
    res.status('a');
    fire(250, 0);
    res.status();
    fire(250, 2);
    await setImmediate();
    assert.equal(b.frames.length, 1);
    a.service.dispose();
    a.service.dispose();
    assert.equal(res.destroyed, 0);
    res.status('b');
    fire(250);
    await setImmediate();
    assert.equal(b.frames.length, 2);
    b.service.dispose();
    assert.equal(res.destroyed, 1);
    assert.equal(requests[0].destroyed, 1);
    assert.equal(timers.size, 0);
});

test('HTTP object, endpoint, cookie and probe headers each separate stream identities', async () => {
    const { facade, requests, connection, client } = fixture();
    const a = facade('a');
    const b = facade('b', { ...connection, probeHeaders: async () => ({ Authorization: 'second' }) });
    const c = facade('c', { ...connection, http: client() });
    await setImmediate();
    assert.equal(requests.length, 3);
    connection.probeHeaders = async () => ({ Authorization: 'second' });
    a.service.startStatusRefresh();
    await setImmediate();
    assert.equal(requests.length, 3);
    assert.equal(requests[0].destroyed, 1);
    connection.http.setCookie('session=next');
    a.service.startStatusRefresh();
    await setImmediate();
    assert.equal(requests[3].headers.Cookie, 'session=next');
    assert.equal(requests[1].headers.Cookie, 'session=first');
    connection.http.baseUrl = `${url}/next`;
    b.service.startStatusRefresh();
    await setImmediate();
    assert.equal(requests[4].target.href, `${url}/next/api/events`);
    connection.http = client();
    a.service.startStatusRefresh();
    await setImmediate();
    assert.equal(requests.length, 6);
    for (const item of [a, b, c]) item.service.dispose();
    assert.ok(requests.every(req => req.destroyed === 1));
});

test('one backoff loop survives repeated drops; late subscribers resync and old sockets stay detached', async () => {
    const { facade, requests, fire, timers } = fixture();
    const a = facade('a');
    await setImmediate();
    const first = requests[0].reply();
    first.emit('end');
    first.emit('close');
    const b = facade('b');
    await setImmediate();
    assert.equal(requests.length, 1);
    fire(1000);
    requests[1].reply(503).emit('end');
    fire(2000);
    const next = requests[2].reply();
    await setImmediate();
    assert.equal(a.frames.length, 2);
    assert.equal(b.frames.length, 2);
    first.status('b');
    first.emit('close');
    requests[0].emit('error', new Error('late'));
    fire(250, 0);
    fire(1000, 0);
    next.emit('error', new Error('drop'));
    fire(1000);
    const last = requests[3].reply();
    await setImmediate();
    assert.equal(a.frames.length, 3);
    assert.equal(b.frames.length, 3);
    last.emit('end');
    a.service.dispose();
    b.service.dispose();
    assert.equal(timers.size, 0);
});

test('superseded identity lookups and polls cannot revive a workspace after rebind or disconnect', async () => {
    const { facade, connection, requests, timers } = fixture();
    const probes = [];
    connection.probeHeaders = () => new Promise(resolve => probes.push(resolve));
    let complete;
    const pending = new Promise(resolve => { complete = resolve; });
    const a = facade('a', connection, () => pending);
    a.service.clientFor = () => ({ listStatuses: async id => [id] });
    a.service.bindWorkspace({ id: 'b' });
    a.service.bindWorkspace({ id: 'a' });
    a.service.startStatusRefresh();
    probes[3]({ Authorization: 'current' });
    await setImmediate();
    complete(['stale']);
    for (const resolve of probes.slice(0, 3)) resolve({ Authorization: 'old' });
    await setImmediate();
    assert.deepEqual(a.frames, [{ type: 'status', sessions: ['a'] }]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers.Authorization, 'current');
    a.service.startStatusRefresh();
    connection.http = undefined;
    connection.currentStatus = { phase: 'unauthorized', url };
    a.service.onConnectionChange({ status: connection.currentStatus, reason: 'disconnect' });
    probes[4]({});
    assert.equal(requests[0].reply().destroyed, 1);
    a.service.dispose();
    await setImmediate();
    assert.equal(requests.length, 1);
    assert.equal(timers.size, 0);
});

test('a cookie rotation during authorization cannot attach a stale identity', async () => {
    const { facade, connection, requests, fire } = fixture();
    const a = facade('a');
    connection.http.setCookie('session=replaced');
    await setImmediate();
    assert.equal(requests.length, 0);
    fire(30000);
    await setImmediate();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers.Cookie, 'session=replaced');
    a.service.dispose();
});

test('listener failures stay local, open state replays and duplicate disposal preserves remaining listeners', () => {
    const { subscribeStatusEvents, connection, requests, warnings } = fixture();
    const fail = () => { throw new Error('private'); };
    const detach = subscribeStatusEvents(connection.http, {}, { onEvent: fail, onState: fail });
    const res = requests[0].reply();
    const seen = [];
    const done = subscribeStatusEvents(connection.http, {}, {
        onState: state => seen.push(state), onEvent: name => seen.push(name)
    });
    res.status('a');
    assert.deepEqual(seen, ['open', 'session-status-changed']);
    assert.equal(warnings.length, 2);
    assert.doesNotMatch(warnings.join(''), /private/);
    detach();
    detach();
    assert.equal(res.destroyed, 0);
    done();
    assert.equal(res.destroyed, 1);
});

test('identity failure retries via fallback; disposal during authorization cancels setup', async () => {
    const { facade, connection, requests, fire, warnings } = fixture();
    connection.probeHeaders = async () => { throw new Error('private'); };
    const a = facade('a');
    await setImmediate();
    assert.equal(requests.length, 0);
    assert.doesNotMatch(warnings.join(''), /private/);
    connection.probeHeaders = async () => ({ Authorization: 'valid' });
    fire(30000);
    await setImmediate();
    assert.equal(requests.length, 1);
    a.service.dispose();
    const b = facade('b');
    b.service.dispose();
    await setImmediate();
    assert.equal(requests.length, 1);
});
