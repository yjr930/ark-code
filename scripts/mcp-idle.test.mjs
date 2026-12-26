// Run from app/: node --test scripts/mcp-idle.test.mjs
// Set ARKCODE_TEST_PI_CLEAN to the extracted npm 1.8.0 package directory to replay the patch offline.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { STATELESS_PROTOCOL_VERSION, StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { createInMemoryTransportPair } from '../node_modules/@earendil-works/pi-mcp/dist/transports/in-memory.js';
import { closeWorkspaceMcpConnections, createMcpExtension } from '../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/index.js';
import { McpOAuthCredentialStore } from '../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js';

const a = resolve('workspace-a');
const b = resolve('workspace-b');
const tool = { name: 'echo', inputSchema: { type: 'object' } };
const stdio = { command: 'simulated', exposure: 'direct' };
const remote = { url: 'https://api.example.com/mcp', protocol: STATELESS_PROTOCOL_VERSION, shareStatelessTools: true, exposure: 'direct' };

function inMemory() {
  const pairs = [];
  const createTransport = (entry, cwd, auth) => {
    const { client, server } = createInMemoryTransportPair();
    pairs.push({ client, server, cwd, auth });
    server.onMessage(({ method, id }) => {
      if (id === undefined) return;
      const result = method === 'initialize'
        ? { protocolVersion: '2025-11-25', serverInfo: { name: entry.name, version: '1' }, capabilities: { tools: {} } }
        : { tools: [tool] };
      void server.send({ jsonrpc: '2.0', id, result });
    });
    void server.start();
    return client;
  };
  return { pairs, createTransport };
}

async function open(t, cwd, config, { registered = false, fields, modelRegistry, ...options } = {}) {
  t.after(() => closeWorkspaceMcpConnections(cwd));
  const hooks = new Map();
  const tools = new Map();
  const notices = [];
  const ctx = { cwd, modelRegistry, ui: { notify: (text) => notices.push(text) } };
  const entry = { name: 'test', config, scope: 'global', source: 'global/mcp.json', ...fields };
  const registration = (value) => value ? [{ name: entry.name, config: value, extensionPath: 'test.js' }] : [];
  let servers = registered ? registration(config) : [];
  let command;
  createMcpExtension({
    loadConfig: () => ({ servers: registered ? [] : [entry], errors: [] }),
    ...options,
  })({
    on: (event, hook) => hooks.set(event, hook),
    getMcpServers: () => servers,
    registerToolRenderer() {},
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [],
    registerTool: (definition) => tools.set(definition.name, definition),
    registerCommand: (_, definition) => { command = definition.handler; },
  });
  const emit = (event) => hooks.get(event)({}, ctx);
  await emit('session_start');
  await command('', ctx); // The real status command waits for all pending startup attempts.
  return {
    tools, notices,
    echo: (text) => tools.get('mcp__test__echo').execute('call', { text }),
    reconnect: () => command('reconnect test', ctx),
    shutdown: () => emit('session_shutdown'),
    change: async (value) => { servers = registration(value); await emit('mcp_servers_change'); },
  };
}

// Capture the timer only during shutdown. Calling cancelled callbacks also exercises stale timer races.
async function detach(t, session, value) {
  const original = process.env.ARKCODE_MCP_IDLE_MS;
  const timers = [];
  const set = t.mock.method(globalThis, 'setTimeout', (fire, delay) => {
    const timer = { fire, delay, unref() { this.unreferenced = true; } };
    timers.push(timer);
    return timer;
  });
  const clear = t.mock.method(globalThis, 'clearTimeout', () => {});
  try {
    if (value === undefined) delete process.env.ARKCODE_MCP_IDLE_MS;
    else process.env.ARKCODE_MCP_IDLE_MS = value;
    await session.shutdown();
    return timers;
  } finally {
    set.mock.restore();
    clear.mock.restore();
    if (original === undefined) delete process.env.ARKCODE_MCP_IDLE_MS;
    else process.env.ARKCODE_MCP_IDLE_MS = original;
  }
}

test('idle delay validates decimal milliseconds and closes after the final listener', async (t) => {
  for (const value of [undefined, '', '0', '-3', '1.25', '1e4', '2147483648', '100ms', ' 12 ']) {
    const { pairs, createTransport } = inMemory();
    const session = await open(t, a, stdio, { createTransport });
    assert.ok(session.tools.has('mcp__test__echo'), session.notices.join('\n'));
    const [timer] = await detach(t, session, value);
    assert.equal(timer.delay, value === ' 12 ' ? 12 : 60_000);
    assert.equal(timer.unreferenced, true);
    assert.equal(pairs[0].client.closed, false);
    timer.fire();
    await nextTurn();
    assert.equal(pairs[0].client.closed, true);
  }
});

test('stdio reuses one cwd, ignores stale callbacks, and closes only the selected workspace', async (t) => {
  const { pairs, createTransport } = inMemory();
  const start = (cwd) => open(t, cwd, { ...stdio, shareStatelessTools: true }, { createTransport });
  const [one, two] = await Promise.all([start(a), start(a)]);
  await start(b);
  assert.deepEqual(pairs.map(({ cwd }) => cwd), [a, b]);
  assert.deepEqual(await detach(t, one), []);
  const [first] = await detach(t, two);
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const three = await start(a);
  assert.ok(clear.mock.calls.some(({ arguments: args }) => args[0] === first));
  clear.mock.restore();
  assert.equal(pairs.length, 2);
  first.fire();
  assert.equal(pairs[0].client.closed, false);
  const [second] = await detach(t, three);
  first.fire();
  assert.equal(pairs[0].client.closed, false);
  await closeWorkspaceMcpConnections(a);
  assert.equal(pairs[0].client.closed, true);
  await start(a);
  second.fire();
  assert.equal(pairs[2].client.closed, false);
  assert.equal(pairs[1].client.closed, false);
});

test('registered reconfiguration, removal and disable close immediately', async (t) => {
  const { pairs, createTransport } = inMemory();
  const session = await open(t, a, stdio, { registered: true, createTransport });
  await session.change({ ...stdio, args: ['changed'] });
  assert.equal(pairs[0].client.closed, true);
  await session.change(undefined);
  assert.equal(pairs[1].client.closed, true);
  await session.change(stdio);
  await session.change({ ...stdio, enabled: false });
  assert.equal(pairs[2].client.closed, true);
  assert.equal(pairs.length, 3);
});

test('different credential stores and provider registries stay separate within a cwd', async (t) => {
  const { pairs, createTransport } = inMemory();
  for (const token of ['alpha', 'beta']) {
    const modelRegistry = { getApiKeyForProvider: () => token };
    await open(t, a, { ...remote, protocol: 'auto', auth: { provider: 'sample' } }, { createTransport, modelRegistry });
    await open(t, a, { ...remote, protocol: 'auto' }, { createTransport, credentials: { forServer: () => ({}) } });
  }
  assert.equal(pairs.length, 4);
  assert.equal(await pairs[0].auth.token(), 'alpha');
  assert.equal(await pairs[2].auth.token(), 'beta');
});

function simulateHttp(t) {
  const requests = [];
  const server = { capabilities: { tools: {} }, requests, discoveries: () => requests.filter(({ method }) => method === 'server/discover' || method === 'initialize').length };
  server.stores = t.mock.method(McpOAuthCredentialStore.prototype, 'forServer', () => ({ load: () => undefined }));
  server.closes = t.mock.method(StreamableHttpTransport.prototype, 'close');
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (init.method === 'GET') return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(init.body);
    requests.push({ method, params, init });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = method === 'initialize' ? { protocolVersion: '2025-11-25', serverInfo: { name: 'test', version: '1' }, capabilities: server.capabilities }
      : method === 'server/discover' ? { supportedVersions: [STATELESS_PROTOCOL_VERSION], capabilities: server.capabilities }
      : method === 'tools/list' ? { tools: [tool] }
      : { content: [{ type: 'text', text: params.arguments.text }] };
    return Response.json({ jsonrpc: '2.0', id, result }, { headers: server.headers });
  });
  return server;
}

test('opted-in global HTTP shares only anonymous stateless tools, isolates calls and revokes one workspace', async (t) => {
  const http = simulateHttp(t);
  const [one, two] = await Promise.all([open(t, a, remote), open(t, b, remote)]);
  assert.equal(http.discoveries(), 1);
  const results = await Promise.all([one.echo('one'), two.echo('two')]);
  assert.deepEqual(results.map(({ content }) => content[0].text), ['one', 'two']);
  for (const { init, params } of http.requests) {
    assert.equal(init.headers.has('authorization'), false);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(params._meta['io.modelcontextprotocol/clientCapabilities'], {});
    assert.equal(params._meta['io.modelcontextprotocol/logLevel'], undefined);
  }
  assert.equal(http.stores.mock.callCount(), 0);
  await closeWorkspaceMcpConnections(a);
  await assert.rejects(one.echo('closed'), /still starting/);
  assert.equal((await two.echo('active')).content[0].text, 'active');
  assert.equal(http.closes.mock.callCount(), 0);
  const [timer] = await detach(t, two);
  await closeWorkspaceMcpConnections(a);
  assert.equal(http.closes.mock.callCount(), 0);
  await closeWorkspaceMcpConnections(b);
  timer.fire();
  assert.equal(http.closes.mock.callCount(), 1);
});

test('project config, auth, headers, local addresses and mixed options stay scoped', async (t) => {
  const http = simulateHttp(t);
  for (const [patch, options] of [
    [{ protocol: 'auto' }], [{ shareStatelessTools: false }], [{ shareStatelessTools: 'true' }], [{ headers: {} }], [{ oauth: {} }],
    [{ auth: { provider: 'test' } }], [{ cwd: '.' }], [{ url: 'https://127.0.0.1/mcp' }],
    [{ url: 'https://localhost/mcp' }], [{ url: 'https://api.example.com/mcp?key=sample' }],
    [{ url: 'https://user:sample@api.example.com/mcp' }], [{ url: 'http://api.example.com/mcp' }],
    [{}, { fields: { scope: 'project' } }], [{}, { fields: { override: 'project/mcp.json' } }],
    [{}, { logPath: 'custom.log' }], [{}, { registered: true }],
  ]) {
    const before = http.discoveries();
    for (const cwd of [a, b]) await open(t, cwd, { ...remote, ...patch }, options);
    assert.equal(http.discoveries() - before, 2, JSON.stringify([patch, options]));
    await Promise.all([a, b].map(closeWorkspaceMcpConnections));
  }
});

test('resource discovery prevents sharing; reconnect cannot add resources to a shared connection', async (t) => {
  const http = simulateHttp(t);
  http.capabilities.resources = {};
  await open(t, a, remote);
  await open(t, b, remote);
  assert.equal(http.discoveries(), 2);
  await Promise.all([a, b].map(closeWorkspaceMcpConnections));
  http.capabilities = { tools: {} };
  const first = await open(t, a, remote);
  await open(t, b, remote);
  http.capabilities.resources = {};
  await first.reconnect();
  assert.match(first.notices.at(-1), /changed its capabilities/);
});

test('an endpoint issuing a session ID fails closed in anonymous mode', async (t) => {
  const http = simulateHttp(t);
  http.headers = { 'mcp-session-id': 'unexpected' };
  const session = await open(t, a, remote);
  assert.match(session.notices.join('\n'), /Expected a stateless MCP response/);
  assert.equal(session.tools.size, 0);
});

const clean = process.env.ARKCODE_TEST_PI_CLEAN;
test('offline patch-package replay matches installed files', { skip: !clean }, () => {
  const app = resolve(import.meta.dirname, '..');
  const patch = 'patches/@earendil-works+pi-coding-agent+1.8.0.patch';
  const prefix = 'node_modules/@earendil-works/pi-coding-agent/';
  assert.equal(JSON.parse(readFileSync(join(clean, 'package.json'))).version, '1.8.0');
  const date = new Date().toISOString();
  const day = join(app, '..', '.onetime', date.slice(0, 10));
  mkdirSync(day, { recursive: true });
  const dest = mkdtempSync(join(day, `${date.slice(11, 19).replaceAll(':', '')}-mcp-replay-`));
  const files = [...readFileSync(join(app, patch), 'utf8').matchAll(/^diff --git a\/(\S+)/gm)].map((match) => match[1]);
  assert.ok(files.includes(`${prefix}dist/extensions/mcp/index.js`));
  for (const file of [...files, `${prefix}package.json`]) {
    assert.ok(file.startsWith(prefix) && !file.includes('..'));
    mkdirSync(dirname(join(dest, file)), { recursive: true });
    copyFileSync(join(clean, file.slice(prefix.length)), join(dest, file));
  }
  mkdirSync(join(dest, 'patches'));
  copyFileSync(join(app, patch), join(dest, patch));
  writeFileSync(join(dest, 'package.json'), '{}');
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve('patch-package'), '--error-on-fail'], { cwd: dest });
  const source = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  for (const file of files) assert.equal(source(join(dest, file)), source(join(app, file)), file);
});
