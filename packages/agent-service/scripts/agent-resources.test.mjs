// After the service build, run from app/: node --test packages/agent-service/scripts/agent-resources.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AgentService } from "../dist/agents.js";

const workspace = { id: "alpha", path: "alpha" };
const other = { id: "alpha2", path: "alpha/nested" };

function fixture(t) {
  const service = new AgentService({}, {});
  t.after(() => service.dispose());
  return service;
}

function addSession(service, workspace, sessionId, tools = []) {
  const handle = {
    workspace, runtimeState: "ready", lastUsedAt: 123, clients: new Map(), unsubscribe() {},
    session: {
      sessionId, isIdle: true, clearQueue() {}, dispose() {},
      get sessionManager() { throw new Error("Unexpected history access"); },
      extensionRunner: {
        getAllRegisteredTools: () => tools.map((name) => ({ definition: { name } })),
        async emit() {},
      },
    },
  };
  service.handles.set(`${workspace.id}:${sessionId}`, handle);
  return handle;
}

test("memoryStats counts cached resources and per-Session MCP registrations without reading history or touching idle state", (t) => {
  const service = fixture(t);
  const first = addSession(service, workspace, "first", ["mcp__shared__a", "mcp__shared__b", "mcp__private__c", "bash"]);
  first.runtimeState = "running";
  first.clients.set({ close() {} }, {});
  first.clients.set({ close() {} }, {});
  first.displayMessages = [{ text: "private" }, { text: "content" }];
  const second = addSession(service, other, "second", ["mcp__shared__a"]);
  second.displayMessages = [{ text: "another" }];
  const uncached = addSession(service, other, "third");
  service.opening.set("alpha:opening", Promise.resolve());
  service.evictions.set("alpha2:evicting", Promise.resolve(true));
  service.subagents.store.memoryStats = () => ({ workspaces: 2, runs: 7, serializedRuns: 4, pendingWrites: 1 });
  Object.defineProperty(service.subagents, "pendingCallCount", { value: 5 });

  assert.deepEqual(service.memoryStats(), {
    sessions: { loaded: 3, running: 1, connected: 1, webSockets: 2, opening: 1, evicting: 1, cachedDisplayMessages: 3, mcpSessionRegistrations: 3 },
    subagents: { workspaces: 2, runs: 7, serializedRuns: 4, pendingWrites: 1, pendingCalls: 5 },
  });
  assert.equal(uncached.displayMessages, undefined);
  for (const handle of service.handles.values()) assert.equal(handle.lastUsedAt, 123);
});

test("closeWorkspace awaits Session shutdown then store release for the requested workspace only", async (t) => {
  const service = fixture(t);
  addSession(service, workspace, "fast");
  addSession(service, workspace, "slow");
  const retained = addSession(service, other, "slow");
  const shutdown = Promise.withResolvers();
  const release = Promise.withResolvers();
  const released = [];
  service.subagents.stop = async (_, id) => { if (id === "slow") await shutdown.promise; };
  service.subagents.store.releaseWorkspace = async (target) => {
    released.push(target);
    await release.promise;
  };
  let closed = false;
  const closing = service.closeWorkspace(workspace).then(() => { closed = true; });
  try {
    await nextTurn();
    assert.equal(service.handles.size, 2);
    assert.deepEqual(released, []);
    shutdown.resolve();
    await nextTurn();
    assert.deepEqual([...service.handles.values()], [retained]);
    assert.deepEqual(released, [workspace]);
    assert.equal(closed, false);
  } finally {
    shutdown.resolve();
    release.resolve();
  }
  await closing;
  assert.equal(closed, true);
});

test("a failed subagent stop preserves the store even when the Session handle was removed", async (t) => {
  const service = fixture(t);
  addSession(service, workspace, "parent");
  const failure = new Error("stop failed");
  service.subagents.stop = async () => { throw failure; };
  const release = t.mock.method(service.subagents.store, "releaseWorkspace");
  await assert.rejects(service.closeWorkspace(workspace), (error) => error === failure);
  assert.equal(service.handles.size, 0);
  assert.equal(release.mock.callCount(), 0);
});

test("closeWorkspace preserves an earlier idle eviction error if store cleanup also fails", async (t) => {
  const service = fixture(t);
  const failure = new Error("eviction failed");
  service.evictions.set("alpha:idle", Promise.reject(failure));
  const release = t.mock.method(service.subagents.store, "releaseWorkspace", async () => { throw new Error("release failed"); });
  await assert.rejects(service.closeWorkspace(workspace), (error) => error === failure);
  assert.equal(release.mock.callCount(), 1);
});

test("closeWorkspace reports store errors even when the workspace has no loaded Sessions", async (t) => {
  const service = fixture(t);
  service.subagents.store.releaseWorkspace = async () => { throw new Error("release failed"); };
  await assert.rejects(service.closeWorkspace(workspace), /release failed/);
});
