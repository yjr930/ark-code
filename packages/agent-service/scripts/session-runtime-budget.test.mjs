// After the service build, run from app/: node --test packages/agent-service/scripts/session-runtime-budget.test.mjs
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createMcpExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { ensureWorkspaceState } from "../dist/config.js";
import { sessionRuntimeBudget } from "../dist/session-runtime-budget.js";

// Keep the warm and expired cases distinct even on hosts with a short timeout override.
process.env.ARKCODE_SESSION_IDLE_TIMEOUT_MS = "600000";
const { AgentService, SESSION_IDLE_TIMEOUT_MS } = await import("../dist/agents.js");

const workspace = { id: "alpha", path: resolve("alpha") };
const backing = fileURLToPath(import.meta.url);
const bytes = statSync(backing).size;
const now = 1_800_000_000_000;
const graceMs = 120_000;

function fixture(t, limits = {}) {
  t.mock.method(Date, "now", () => now);
  const service = new AgentService({}, {});
  service.runtimeBudget = { ...sessionRuntimeBudget({}), ...limits };
  t.after(() => service.dispose());
  return service;
}

function add(service, id, idleMs = graceMs + 1, target = workspace) {
  const handle = {
    workspace: target, runtimeId: `runtime-${id}`, runtimeState: "ready", lastUsedAt: now - idleMs,
    clients: new Map(), activeOperations: 0, pendingQuestions: new Map(), pendingApprovals: new Map(),
    queue: [], rebuildingQueue: false, unsubscribe() {},
    session: {
      sessionId: id, sessionFile: backing, isIdle: true, pendingMessageCount: 0,
      get sessionManager() { throw new Error("A sweep must not inspect history"); },
      clearQueue() {}, async abort() {}, dispose() {},
      extensionRunner: { getAllRegisteredTools: () => [], async emit() {} },
    },
  };
  service.handles.set(`${target.id}:${id}`, handle);
  return handle;
}

function remaining(service) {
  return [...service.handles.values()].map(handle => handle.session.sessionId);
}

test("warm limits accept integer overrides and preserve a minimum reconnect window", () => {
  assert.deepEqual(sessionRuntimeBudget({ ARKCODE_SESSION_WARM_MAX_COUNT: "2", ARKCODE_SESSION_WARM_MAX_BYTES: "1100", ARKCODE_SESSION_WARM_GRACE_MS: "60000" }),
    { maxCount: 2, maxBytes: 1100, graceMs: 60_000 });
  assert.deepEqual(sessionRuntimeBudget({ ARKCODE_SESSION_WARM_MAX_COUNT: "0", ARKCODE_SESSION_WARM_MAX_BYTES: "Infinity", ARKCODE_SESSION_WARM_GRACE_MS: "999" }),
    { maxCount: 8, maxBytes: 64 * 1024 * 1024, graceMs });
});

test("normal expiry runs first and a cache at both limits keeps its warm runtimes", async t => {
  const service = fixture(t, { maxCount: 2, maxBytes: 2 * bytes });
  add(service, "warm");
  add(service, "boundary", SESSION_IDLE_TIMEOUT_MS);
  add(service, "expired", SESSION_IDLE_TIMEOUT_MS + 1);
  assert.equal(await service.sweepIdleSessions(), 1);
  assert.deepEqual(remaining(service), ["warm", "boundary"]);
});

test("count pressure evicts least recently used entries across workspaces, independent of insertion order", async t => {
  const service = fixture(t, { maxCount: 2 });
  add(service, "recent", graceMs);
  add(service, "older", graceMs + 2);
  add(service, "oldest", graceMs + 3, { id: "beta", path: resolve("beta") });
  add(service, "warm");
  assert.equal(await service.sweepIdleSessions(), 2);
  assert.deepEqual(remaining(service), ["recent", "warm"]);
});

test("an oversized history is evictable alone, after inactivity and disconnect grace", async t => {
  const service = fixture(t, { maxBytes: bytes - 1 });
  const handle = add(service, "oversized", graceMs);
  assert.equal(await service.sweepIdleSessions(), 0);
  service.snapshotMessages = () => [];
  service.sendSnapshot = () => {};
  const disconnect = await service.connect(workspace, "oversized", {});
  handle.lastUsedAt = now - SESSION_IDLE_TIMEOUT_MS - 1;
  disconnect();
  assert.equal(handle.disconnectedAt, now);
  assert.equal(await service.sweepIdleSessions(), 0);
  handle.disconnectedAt = now - graceMs - 1;
  assert.equal(await service.sweepIdleSessions(), 1);
  assert.equal(service.handles.size, 0);
});

test("a real SDK history retains user and extension shutdown writes across pressure eviction and reopen", async t => {
  const service = fixture(t, { maxBytes: 1024 * 1024 });
  const stamp = new Date().toISOString();
  const day = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), stamp.slice(0, 10));
  await mkdir(day, { recursive: true });
  const path = await mkdtemp(join(day, `${stamp.slice(11, 19).replaceAll(":", "")}-runtime-history-`));
  const target = { id: "history", path };
  const manager = SessionManager.create(path, await ensureWorkspaceState(target));
  const id = manager.getSessionId();
  const handle = add(service, id, graceMs + 1, target);
  handle.session.sessionFile = manager.getSessionFile();
  assert.equal(await service.sweepIdleSessions(), 0);
  const content = "x".repeat(1024 * 1024);
  const entry = manager.appendMessage({ role: "user", content, timestamp: now });
  handle.session.extensionRunner.emit = async () => manager.appendCustomEntry("fixture.shutdown", { saved: true });
  assert.equal(await service.sweepIdleSessions(), 1);
  service.instantiateSession = async (_, restored) => {
    assert.equal(restored.getSessionId(), id);
    assert.equal(restored.getEntry(entry).message.content, content);
    assert.deepEqual(restored.getLeafEntry().data, { saved: true });
    return add(service, id, 0, target);
  };
  assert.notEqual(await service.getOrOpen(target, id), handle);
});

test("an outstanding automation checkpoint pins a settled Session until its write completes", async t => {
  const service = fixture(t, { maxBytes: 1 });
  const handle = add(service, "automatic");
  const checkpoint = Promise.withResolvers();
  service.automationTarget = () => ({});
  service.sessionAutomation.onSettled = () => checkpoint.promise;
  service.onEvent(handle, { type: "agent_settled", aborted: false });
  handle.lastUsedAt = now - graceMs - 1;
  assert.equal(await service.sweepIdleSessions(), 0);
  checkpoint.resolve();
  await nextTurn();
  assert.equal(handle.lastUsedAt, now);
  handle.lastUsedAt = now - graceMs - 1;
  assert.equal(await service.sweepIdleSessions(), 1);
});

test("pressure leaves active, pending, non-reopenable and recently completed background work intact", async t => {
  const service = fixture(t, { maxCount: 1, maxBytes: 1 });
  service.subagents.hasDetached = (_, id) => id === "detached";
  service.subagents.managesSession = (_, id) => id === "child";
  const protectedFields = {
    connected: { clients: new Map([[{}, {}]]) }, question: { pendingQuestions: new Map([["q", {}]]) },
    approval: { pendingApprovals: new Map([["a", {}]]) }, operation: { activeOperations: 1 },
    queued: { queue: [{}] }, rebuilding: { rebuildingQueue: true }, reloading: { resourceReload: Promise.resolve() },
    running: { runtimeState: "running" }, activity: { activity: { status: "running" } },
    detached: {}, child: {}, opening: {}, evicting: {}, bash: {}, pending: {}, compacting: {}, unsaved: {},
    completed: { lastBashCompletionAt: now - graceMs - 1 },
  };
  for (const [id, fields] of Object.entries(protectedFields)) Object.assign(add(service, id), fields);
  const get = id => service.handles.get(`alpha:${id}`);
  get("bash").session.isBashRunning = true;
  get("compacting").session.isCompacting = true;
  get("pending").session.pendingMessageCount = 1;
  get("unsaved").session.sessionFile = undefined;
  service.opening.set("alpha:opening", Promise.resolve(get("opening")));
  service.evictions.set("alpha:evicting", Promise.resolve(false));
  add(service, "evictable");
  assert.equal(await service.sweepIdleSessions(), 1);
  assert.deepEqual(remaining(service), Object.keys(protectedFields));
});

test("queued subagent work protects both ends; only a restorable task can replace missing JSONL", async t => {
  const service = fixture(t, { maxCount: 1 });
  const run = { id: "run", parentSessionId: "parent", tasks: [
    { sessionId: "child", state: "queued" }, { sessionId: "saved", state: "completed" },
    { sessionId: "deleted", state: "completed", deleted: true },
  ] };
  service.subagents.store.records.set(workspace.path, new Map([[run.id, run]]));
  add(service, "parent");
  for (const { sessionId } of run.tasks) add(service, sessionId).session.sessionFile = undefined;
  add(service, "recent", 0);
  assert.equal(await service.sweepIdleSessions(), 1);
  assert.deepEqual(remaining(service), ["parent", "child", "deleted", "recent"]);
});

test("a slow teardown blocks duplicate opens and the sweep revalidates later candidates", async t => {
  const service = fixture(t, { maxBytes: 1 });
  const old = add(service, "first", graceMs + 2);
  const touched = add(service, "touched");
  const busy = add(service, "busy");
  const unsaved = add(service, "unsaved");
  const shutdown = Promise.withResolvers();
  const order = [];
  old.session.extensionRunner.emit = async event => { order.push(event.type); await shutdown.promise; };
  old.session.dispose = () => order.push("dispose");
  const sweep = service.sweepIdleSessions();
  const reopen = () => service.openOnce(workspace, "first", async () => {
    order.push("open");
    return add(service, "first", 0);
  });
  const both = Promise.all([reopen(), reopen()]);
  try {
    await nextTurn();
    assert.deepEqual(order, ["session_shutdown"]);
    assert.equal(await service.getOrOpen(workspace, "touched"), touched);
    busy.pendingApprovals.set("new", {});
    unsaved.session.sessionFile = undefined;
  } finally { shutdown.resolve(); }
  assert.equal(await sweep, 1);
  const [first, second] = await both;
  assert.notEqual(first, old);
  assert.equal(first, second);
  assert.deepEqual(order, ["session_shutdown", "dispose", "open"]);
  assert.deepEqual(remaining(service), ["touched", "busy", "unsaved", "first"]);
});

// Drive the actual patched SDK with an in-memory transport. It owns the listener count and idle timer.
function sharedMcp() {
  const opened = [], closed = [];
  const extension = createMcpExtension({
    loadConfig: () => ({ errors: [], servers: [{ name: "fixture", config: { command: "fixture", exposure: "direct" } }] }),
    createTransport({ name }, cwd) {
      const { client, server } = createInMemoryTransportPair();
      opened.push(cwd);
      server.onClose(() => closed.push(cwd));
      server.onMessage(({ id, method, params }) => {
        if (method !== "initialize" && method !== "tools/list") return;
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } }
          : { tools: [{ name: "probe", inputSchema: { type: "object" } }] };
        void server.send({ jsonrpc: "2.0", id, result });
      });
      void server.start();
      return client;
    },
  });
  async function attach(handle) {
    const hooks = {}, tools = [];
    extension({
      on(name, handler) { hooks[name] = handler; }, getMcpServers: () => [],
      registerToolRenderer() {}, registerCommand() {}, registerTool(definition) { tools.push({ definition }); },
    });
    const ctx = { cwd: handle.workspace.path, ui: { notify: assert.fail } };
    await hooks.session_start({}, ctx);
    await hooks.before_agent_start({ systemPromptOptions: { sections: {} } }, ctx);
    assert.deepEqual(tools.map(t => t.definition.name), ["mcp__fixture__probe"]);
    handle.session.extensionRunner = { getAllRegisteredTools: () => tools, emit: event => hooks[event.type](event, ctx) };
    return handle;
  }
  return { opened, closed, attach };
}

test("pressure detaches only the evicted listener; reuse cancels idle close and another cwd stays independent", async t => {
  const service = fixture(t, { maxBytes: 1 });
  const mcp = sharedMcp();
  const other = { id: "nested", path: resolve(workspace.path, "nested") };
  await mcp.attach(add(service, "old"));
  const peer = await mcp.attach(add(service, "peer", 0));
  await mcp.attach(add(service, "other", 0, other));
  assert.deepEqual(mcp.opened, [workspace.path, other.path]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const idle = 60_000;
  assert.equal(await service.sweepIdleSessions(), 1);
  t.mock.timers.tick(idle);
  await nextTurn();
  assert.deepEqual(mcp.closed, []);
  peer.lastUsedAt = now - graceMs - 1;
  const pending = Promise.withResolvers();
  const opening = service.openOnce(workspace, "again", async () => {
    await pending.promise;
    return mcp.attach(add(service, "again", 0));
  });
  try {
    assert.equal(await service.sweepIdleSessions(), 1);
    t.mock.timers.tick(idle - 1);
    assert.deepEqual(mcp.closed, []);
  } finally { pending.resolve(); }
  const again = await opening;
  t.mock.timers.tick(idle);
  await nextTurn();
  assert.deepEqual(mcp.opened, [workspace.path, other.path]);
  assert.deepEqual(mcp.closed, []);
  again.lastUsedAt = now - graceMs - 1;
  assert.equal(await service.sweepIdleSessions(), 1);
  t.mock.timers.tick(idle);
  await nextTurn();
  assert.deepEqual(mcp.closed, [workspace.path]);
  await service.closeWorkspace(other);
  assert.deepEqual(mcp.closed, [workspace.path, other.path]);
});
