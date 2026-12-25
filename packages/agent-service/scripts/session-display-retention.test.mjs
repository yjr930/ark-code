// After the service build, run from app/: node --test packages/agent-service/scripts/session-display-retention.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentService, SESSION_IDLE_TIMEOUT_MS } from "../dist/agents.js";

const workspace = { id: "alpha", path: "alpha" };
const now = Date.now();
const old = now - Math.max(60_000, SESSION_IDLE_TIMEOUT_MS + 1);
// The eviction check needs an existing path. The sweep must never read its contents.
const existingFile = fileURLToPath(import.meta.url);

function fixture(t) {
  t.mock.method(Date, "now", () => now);
  const service = new AgentService({}, {});
  t.after(() => service.dispose());
  return service;
}

function addSession(service, sessionId, manager) {
  const handle = {
    workspace, runtimeState: "ready", lastUsedAt: old, clients: new Map(), unsubscribe() {},
    activeOperations: 0, pendingQuestions: new Map(), pendingApprovals: new Map(), queue: [], rebuildingQueue: false,
    modelSpeed: { view() {} },
    session: {
      sessionId, isIdle: true, pendingMessageCount: 0, clearQueue() {}, async abort() {}, dispose() {},
      get sessionManager() {
        if (!manager) throw new Error("Unexpected history access");
        return manager;
      },
      extensionRunner: { getAllRegisteredTools: () => [], async emit() {} },
      getSessionStats: () => ({}), getAvailableThinkingLevels: () => [],
    },
  };
  service.handles.set(`${workspace.id}:${sessionId}`, handle);
  return handle;
}

function history(t, sessionId) {
  const entries = ["first", "second"].map((content, index) => ({
    id: content, type: "message", message: { role: "user", content, timestamp: index },
  }));
  return {
    getSessionId: () => sessionId, getEntries: t.mock.fn(() => entries),
    getBranch: () => entries, getLeafEntry: () => entries.at(-1),
  };
}

function assertReleased(handle) {
  assert.equal(handle.displayMessages, undefined);
  assert.equal(handle.displayQuestions, undefined);
}

test("only the last current subscription releases the display, even during work", async (t) => {
  const service = fixture(t);
  const manager = history(t, "live");
  const handle = addSession(service, "live", manager);
  const socket = { send() {} };
  const stale = await service.connect(workspace, "live", socket);
  const last = await service.connect(workspace, "live", socket);
  const other = await service.connect(workspace, "live", { send() {} });
  const { displayMessages, displayQuestions } = handle;
  assert.ok(displayMessages && displayQuestions);
  stale();
  other();
  assert.equal(handle.clients.size, 1);
  assert.equal(handle.displayMessages, displayMessages);
  assert.equal(handle.displayQuestions, displayQuestions);
  handle.activeOperations = 1;
  handle.lastUsedAt = old;
  last();
  assertReleased(handle);
  assert.equal(handle.lastUsedAt, old);
  assert.equal(handle.activeOperations, 1);
  assert.equal(manager.getEntries.mock.callCount(), 1);
  const rebuilt = service.snapshotMessages(handle);
  last();
  assert.equal(handle.displayMessages, rebuilt);
  await service.teardownHandle(handle);
  assertReleased(handle);
});

test("the idle sweep trims a connected display at 60s and preserves stream=2 incremental delivery", async (t) => {
  const service = fixture(t);
  const manager = history(t, "connected");
  const handle = addSession(service, "connected", manager);
  const frames = [];
  const socket = { send(frame) { frames.push(JSON.parse(frame).session); } };
  await service.connect(workspace, "connected", socket, { stream: "2", start: 1 });
  const cursor = { ...handle.clients.get(socket) };
  assert.equal(cursor.start, 1);
  assert.equal(cursor.delivered, 2);
  handle.lastUsedAt = now - 59_999;
  assert.equal(await service.sweepIdleSessions(), 0);
  assert.ok(handle.displayMessages && handle.displayQuestions);
  handle.lastUsedAt -= 1;
  assert.equal(await service.sweepIdleSessions(), 0);
  assertReleased(handle);
  assert.equal(handle.lastUsedAt, now - 60_000);
  assert.deepEqual(handle.clients.get(socket), cursor);
  assert.equal(manager.getEntries.mock.callCount(), 1);
  assert.equal(frames.length, 1);

  manager.getBranch().push({ id: "third", type: "message", message: { role: "user", content: "third", timestamp: 2 } });
  service.sendSnapshot(handle);
  assert.equal(manager.getEntries.mock.callCount(), 2);
  assert.equal(handle.displayMessages.length, 3);
  assert.ok(handle.displayQuestions);
  assert.equal(frames[1].messageNumberOffset, 1);
  assert.equal(frames[1].messageSliceOffset, 2);
  assert.deepEqual(frames[1].messages.map((message) => message.entryId), ["third"]);
});

test("active work protects both display and runtime during the sweep", async (t) => {
  const service = fixture(t);
  service.subagents.hasDetached = (_, id) => id === "subagent";
  const guards = {
    operation: { activeOperations: 1 }, running: { runtimeState: "running" },
    questions: { pendingQuestions: new Map([["id", {}]]) }, approvals: { pendingApprovals: new Map([["id", {}]]) },
    queue: { queue: [{}] }, rebuilding: { rebuildingQueue: true }, reload: { resourceReload: Promise.resolve() },
    closing: { closing: Promise.resolve(false) }, subagent: {}, opening: {}, evicting: {},
    session: {}, bash: {}, pending: {},
  };
  for (const [id, fields] of Object.entries(guards)) {
    const handle = addSession(service, id);
    Object.assign(handle, fields, { displayMessages: [], displayQuestions: [] });
    handle.session.sessionFile = existingFile;
    if (id === "session") handle.session.isIdle = false;
    if (id === "bash") handle.session.isBashRunning = true;
    if (id === "pending") handle.session.pendingMessageCount = 1;
    if (id === "opening") service.opening.set("alpha:opening", Promise.resolve(handle));
    if (id === "evicting") service.evictions.set("alpha:evicting", Promise.resolve(false));
  }
  assert.equal(await service.sweepIdleSessions(), 0);
  for (const id of Object.keys(guards)) {
    const handle = service.handles.get(`alpha:${id}`);
    assert.ok(handle?.displayMessages && handle.displayQuestions, id);
    assert.equal(handle.lastUsedAt, old);
  }
});

test("trimming works without a backing file; eviction still requires reopenability, no clients and elapsed timeout", async (t) => {
  const service = fixture(t);
  const partial = addSession(service, "partial");
  partial.queue = undefined;
  const memory = addSession(service, "memory");
  memory.displayQuestions = [];
  const connected = addSession(service, "connected");
  connected.clients.set({}, {});
  const boundary = addSession(service, "boundary");
  boundary.lastUsedAt = now - SESSION_IDLE_TIMEOUT_MS;
  const evicted = addSession(service, "expired");
  for (const handle of [connected, boundary, evicted]) {
    handle.session.sessionFile = existingFile;
    handle.displayMessages = [{}];
    handle.displayQuestions = [];
  }
  assert.equal(await service.sweepIdleSessions(), 1);
  assert.deepEqual([...service.handles.values()], [partial, memory, connected, boundary]);
  for (const handle of [memory, connected, evicted]) assertReleased(handle);
  assert.equal(memory.lastUsedAt, old);
  assert.equal(connected.clients.size, 1);
});
