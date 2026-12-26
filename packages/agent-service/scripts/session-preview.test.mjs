// From app/: node --test packages/agent-service/scripts/session-preview.test.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { tsImport } from "tsx/esm/api";

const { AgentService, buildSessionDisplayMessages } = await tsImport("../src/agents.ts", import.meta.url);
const id = "00000000-0000-4000-8000-000000000001";
const key = `w:${id}`;
const timestamp = "2026-01-01T00:00:00.000Z";
const preview = { snapshotsOnly: true, oneShot: true };
const settings = { getModelContextWindow: () => 4096 };

class Socket extends EventEmitter {
  frames = [];
  readyState = 1;
  send(frame) { this.frames.push(JSON.parse(frame)); }
  close() { this.readyState = 3; this.emit("close"); }
}

function history(version = 3) {
  const entries = [{ type: "session", version, id, timestamp }];
  function add(type, fields, parentId = entries.length === 1 ? null : entries.at(-1).id) {
    const entry = { type, id: `e${entries.length}`, parentId, timestamp, ...fields };
    entries.push(entry);
    return entry.id;
  }
  function user(content, parentId) { return add("message", { message: { role: "user", content, timestamp: 1 } }, parentId); }
  function answer(tool) {
    const content = [tool ? { type: "toolCall", name: tool, id: "call", arguments: {} } : { type: "text", text: "reply" }];
    const usage = { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { total: 0.25 } };
    return add("message", { message: { role: "assistant", provider: "test", model: "m", content, usage, timestamp: 2 } });
  }
  return { add, user, answer, serialize: () => entries.map(entry => JSON.stringify(entry)).join("\r\n") };
}

async function fixture(t) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-session-preview-`));
  const workspace = { id: "w", path };
  const sessions = join(path, ".arkcode", "agents", "sessions");
  await mkdir(sessions, { recursive: true });
  const file = join(sessions, "history.jsonl");
  const service = new AgentService({ ...settings }, { currentRegistration: () => workspace });
  t.after(async () => {
    service.handles.clear();
    service.evictions.clear();
    service.opening.clear();
    await service.dispose();
  });
  const instantiate = t.mock.method(service, "instantiateSession", () => assert.fail("unexpected runtime creation"));
  const socket = new Socket();
  return { workspace, service, file, socket, instantiate };
}

function live(workspace) {
  const source = history();
  source.user("live");
  const manager = SessionManager.inMemory(workspace.path, undefined, parseSessionEntries(source.serialize()));
  return {
    workspace, clients: new Map(), pendingQuestions: new Map(), pendingApprovals: new Map(), queue: [], queueRevision: 17,
    modelSpeed: { view() {} }, session: {
      sessionManager: manager, sessionId: id, isIdle: false, isStreaming: true,
      getSessionStats: () => ({}), getAvailableThinkingLevels: () => [],
    },
  };
}

test("cold preview uses the current branch, file IDs and a complete turn without a runtime or subscription", async t => {
  const { workspace, file, service, socket, instantiate } = await fixture(t);
  const source = history();
  source.add("model_change", { provider: "old", modelId: "old" });
  source.add("thinking_level_change", { thinkingLevel: "high" });
  const fork = source.user("x".repeat(300000));
  source.user("not on this branch");
  source.add("session_info", { name: "  Title  " });
  const boundary = source.user("start of turn", fork);
  source.add("custom", { customType: "pi-ark.steering", data: { entryId: boundary } });
  source.add("message", { message: { role: "system", content: "hidden" } });
  source.add("custom_message", { customType: "pi-ark.project-instructions", content: "instructions", display: false });
  for (let n = 0; n < 102; n++) source.answer();
  const raw = source.serialize();
  await writeFile(file, raw);
  const manager = SessionManager.inMemory(workspace.path, undefined, parseSessionEntries(raw));
  const reference = buildSessionDisplayMessages(manager, settings.getModelContextWindow);
  const open = t.mock.method(service, "getOrOpen", () => assert.fail("unexpected SDK fallback"));
  const before = service.memoryStats();
  const disconnect = await service.connect(workspace, id, socket, preview);
  assert.equal(socket.frames.length, 1);
  assert.equal(socket.frames[0].type, "snapshot");
  const { session } = socket.frames[0];
  assert.equal(session.id, id);
  assert.equal(session.name, "Title");
  assert.equal(session.messageNumberOffset, 1);
  assert.equal(session.hasEarlierMessages, true);
  assert.equal(session.totalDisplayMessages, reference.length);
  assert.deepEqual(session.messages, JSON.parse(JSON.stringify(reference.slice(1))));
  assert.deepEqual(session.model, { provider: "test", id: "m" });
  assert.equal(session.thinkingLevel, "high");
  assert.equal(session.stats.tokens.total, 408);
  assert.equal(session.stats.cost, 25.5);
  assert.equal(session.queueRevision, 0);
  for (const field of ["isStreaming", "waitingForApproval", "waitingForAnswer"]) assert.equal(session[field], false);
  for (const field of ["queue", "approvals", "questions", "backgroundQuestions", "availableThinkingLevels"]) assert.deepEqual(session[field], []);
  for (const field of ["messageSliceOffset", "rollback", "rollbackEntryId", "leafEntryId", "activity", "targetMessageId"]) assert.equal(session[field], undefined);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(instantiate.mock.callCount(), 0);
  assert.deepEqual(service.memoryStats(), before);
  assert.deepEqual(socket.eventNames(), []);
  assert.throws(() => service.loadEarlier(workspace, id, socket), /unavailable/);
  disconnect();
});

test("older bodies stay out of projection and a model change after the last answer wins", async t => {
  const { workspace, file, service, socket } = await fixture(t);
  const source = history();
  source.user("first");
  for (let i = 0; i < 500; i++) source.answer();
  for (let i = 0; i < 99; i++) source.user(String(i));
  source.answer("read");
  source.add("model_change", { provider: "new", modelId: "selected" });
  await writeFile(file, source.serialize());
  const context = t.mock.method(service.settings, "getModelContextWindow");
  await service.connect(workspace, id, socket, preview);
  assert.equal(context.mock.callCount(), 1);
  const { session } = socket.frames[0];
  assert.equal(session.messages.length, 100);
  assert.equal(session.messages[0].content, "0");
  assert.equal(session.messageNumberOffset, 501);
  assert.equal(session.totalDisplayMessages, 601);
  assert.equal(session.stats.scope, "displayPage");
  assert.equal(session.stats.toolCalls, 1);
  assert.deepEqual(session.model, { provider: "new", id: "selected" });
});

test("unknown, incompatible, targeted and lifecycle-sensitive reads use getOrOpen", async t => {
  const { workspace, file, service, socket } = await fixture(t);
  const open = t.mock.method(service, "getOrOpen", async () => { throw new Error("existing path"); });
  async function fallback(options = preview) {
    const count = open.mock.callCount();
    await assert.rejects(service.connect(workspace, id, socket, options), /existing path/);
    assert.equal(open.mock.callCount(), count + 1);
  }
  await fallback();
  const old = history(2);
  old.user("legacy");
  await writeFile(file, old.serialize());
  await fallback();
  const source = history();
  source.user("ready");
  await writeFile(file, source.serialize());
  for (const option of [{ start: 0 }, { targetMessage: "1" }, { leafEntryId: "e1" }, { stream: "2" }]) await fallback({ ...preview, ...option });
  for (const states of [service.opening, service.evictions]) {
    states.set(key, Promise.resolve());
    await fallback();
    states.clear();
  }
  await assert.rejects(service.connect(workspace, id, socket, { oneShot: true }), /snapshotsOnly/);
  source.answer("question");
  await writeFile(file, source.serialize());
  await fallback();
  const child = history();
  child.add("custom", { customType: "pi-ark.subagent-origin" });
  child.user("child");
  await writeFile(file, child.serialize());
  await fallback();
  const broken = history();
  broken.user("orphan", "unknown");
  await writeFile(file, broken.serialize());
  await fallback();
  assert.deepEqual(socket.frames, []);
});

test("a live open during projection wins and a continuous Web subscriber still gets patches", async t => {
  const { workspace, file, service, socket } = await fixture(t);
  const source = history();
  source.user("persisted");
  source.answer();
  await writeFile(file, source.serialize());
  const handle = live(workspace);
  service.settings.getModelContextWindow = () => { service.handles.set(key, handle); return 4096; };
  await service.connect(workspace, id, socket, preview);
  assert.equal(socket.frames.length, 1);
  assert.equal(socket.frames[0].session.messages[0].content, "live");
  assert.equal(socket.frames[0].session.queueRevision, 17);
  assert.equal(handle.clients.size, 0);
  assert.equal(handle.displayMessages, undefined);
  const web = new Socket();
  const disconnect = await service.connect(workspace, id, web, { snapshotsOnly: true, stream: "2" });
  assert.equal(handle.clients.size, 1);
  service.broadcast(handle, { type: "notice" });
  service.sendSnapshot(handle);
  assert.equal(web.frames.length, 2);
  assert.equal(web.frames[1].session.messageSliceOffset, 1);
  assert.equal(socket.frames.length, 1);
  disconnect();
  assert.equal(handle.clients.size, 0);
});

for (const cause of ["close", "append", "unregister"]) {
  test(`preview revalidates after ${cause} during the read`, async t => {
    const { workspace, file, service, socket } = await fixture(t);
    const source = history();
    source.user("before");
    source.answer();
    await writeFile(file, source.serialize());
    service.settings.getModelContextWindow = () => {
      if (cause === "close") socket.close();
      if (cause === "append") appendFileSync(file, "\n");
      if (cause === "unregister") service.workspaces.currentRegistration = () => undefined;
      return 4096;
    };
    const open = t.mock.method(service, "getOrOpen", async () => { throw new Error("existing path"); });
    const result = service.connect(workspace, id, socket, preview);
    if (cause === "close") await result;
    else await assert.rejects(result, /existing path/);
    assert.equal(open.mock.callCount(), cause === "close" ? 0 : 1);
    assert.deepEqual(socket.frames, []);
    assert.deepEqual(socket.eventNames(), []);
  });
}
