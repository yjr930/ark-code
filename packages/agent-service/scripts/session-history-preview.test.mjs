// From app/: node --test packages/agent-service/scripts/session-history-preview.test.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { tsImport } from "tsx/esm/api";

const { AgentService, buildSessionDisplayMessages } = await tsImport("../src/agents.ts", import.meta.url);
const id = "00000000-0000-4000-8000-000000000002";
const key = `w:${id}`;
const frozen = { oneShot: true, snapshotsOnly: true, leafEntryId: "pin" };
const timestamp = "2026-01-01T00:00:00.000Z";

class Socket extends EventEmitter {
  frames = [];
  readyState = 1;
  send(frame) { this.frames.push(JSON.parse(frame)); }
}

async function fixture(t) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const workspace = { id: "w", path: await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-history-preview-`)) };
  const sessions = join(workspace.path, ".arkcode", "agents", "sessions");
  await mkdir(sessions, { recursive: true });
  const file = join(sessions, "history.jsonl");
  const service = new AgentService({}, { currentRegistration: () => workspace });
  t.after(async () => {
    service.handles.clear();
    service.opening.clear();
    await service.dispose();
  });
  t.mock.method(service, "instantiateSession", () => assert.fail("unexpected runtime creation"));
  const entries = [{ type: "session", version: 3, id, timestamp }];
  const add = (fields, parentId = entries.length > 1 ? entries.at(-1).id : null) => {
    entries.push({ id: `e${entries.length}`, parentId, timestamp, ...fields });
    return entries.at(-1).id;
  };
  const user = content => ({ type: "message", message: { role: "user", content, timestamp: 1 } });
  const shared = add(user("shared"));
  add(user("sibling"));
  const first = add(user("historical"), shared);
  add({ type: "custom", customType: "pi-ark.steering", data: { entryId: first } });
  add({ type: "custom_message", customType: "pi-ark.project-instructions", content: "instructions", display: false });
  add({ type: "message", message: { role: "system", content: "hidden" } });
  add({ type: "thinking_level_change", thinkingLevel: "low" });
  for (let i = 0; i < 108; i++) {
    add(user(`prompt ${i}`));
    const usage = { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
    add({ type: "message", message: { role: "assistant", provider: "test", model: "historical", usage, content: [{ type: "text", text: "answer" }], timestamp: 2 } });
  }
  add({ id: "pin", type: "session_info", name: "Old" });
  add(user("active"), shared);
  add({ type: "model_change", provider: "test", modelId: "current" });
  add({ type: "thinking_level_change", thinkingLevel: "high" });
  add({ type: "session_info", name: "Title" });
  const save = () => writeFile(file, entries.map(entry => JSON.stringify(entry)).join("\n"));
  await save();
  const manager = SessionManager.inMemory(workspace.path, undefined, entries);
  const handle = {
    workspace, clients: new Map(), pendingQuestions: new Map(), pendingApprovals: new Map(), queue: [], queueRevision: 9,
    session: { sessionManager: manager, sessionId: id, sessionName: "Live", getSessionStats: () => ({ cost: 77 }), getAvailableThinkingLevels: () => [] },
  };
  return { workspace, service, entries, save, handle, reference: buildSessionDisplayMessages(manager, undefined, "pin") };
}

test("frozen pages match the live branch projection for short IDs, numeric links, boundaries and explicit offsets", async t => {
  const { workspace, service, handle, reference } = await fixture(t);
  const before = service.memoryStats();
  for (const options of [{}, { targetMessage: reference[158].messageId }, { targetMessage: "3" }, { targetMessage: "missing" }, { start: 24 }, { start: 0 }, { start: 30, targetMessage: "2" }, { start: 999, targetMessage: "1" }]) {
    const socket = new Socket();
    await service.connect(workspace, id, socket, { ...frozen, ...options });
    assert.equal(socket.frames.length, 1);
    assert.deepEqual(socket.eventNames(), []);
    assert.throws(() => service.loadEarlier(workspace, id, socket), /unavailable/);
    assert.deepEqual(service.memoryStats(), before);
    const page = socket.frames[0].session;
    const live = new Socket();
    service.handles.set(key, handle);
    const disconnect = await service.connect(workspace, id, live, { leafEntryId: "pin", ...options });
    disconnect();
    service.handles.clear();
    for (const field of ["messages", "targetMessageId", "leafEntryId", "hasEarlierMessages", "totalDisplayMessages", "messageNumberOffset"]) {
      assert.deepEqual(page[field], live.frames[0].session[field], `${field} for ${JSON.stringify(options)}`);
    }
    assert.equal(page.name, "Title");
    assert.deepEqual(page.model, { provider: "test", id: "current" });
    assert.equal(page.thinkingLevel, "high");
    assert.equal(page.stats.scope, "displayPage");
    assert.equal(page.stats.totalMessages, page.messages.length);
    assert.equal(page.stats.cost, page.messages.filter(message => message.role === "assistant").length * 0.5);
    assert.equal(page.rollbackEntryId, undefined);
  }
});

test("historical subscriptions still receive load-earlier, broadcasts and SDK totals", async t => {
  const { workspace, service, handle, reference } = await fixture(t);
  const open = t.mock.method(service, "getOrOpen", async () => { service.handles.set(key, handle); return handle; });
  const socket = new Socket();
  const disconnect = await service.connect(workspace, id, socket, { leafEntryId: "pin", stream: "2" });
  assert.equal(open.mock.callCount(), 1);
  assert.equal(socket.frames[0].session.stats.cost, 77);
  service.loadEarlier(workspace, id, socket);
  assert.ok(socket.frames[1].session.messageNumberOffset < socket.frames[0].session.messageNumberOffset);
  service.broadcast(handle, { type: "subagent-state" });
  assert.equal(socket.frames[2].type, "subagent-state");
  service.sendSnapshot(handle, undefined, [], { full: true });
  assert.equal(socket.frames[3].session.totalDisplayMessages, reference.length);
  assert.equal(handle.displayMessages, undefined);
  disconnect();
  assert.throws(() => service.loadEarlier(workspace, id, socket), /unavailable/);
});

test("a live open during a frozen read wins without creating a subscription or caching a branch", async t => {
  const { workspace, service, handle } = await fixture(t);
  const check = service.canPreview.bind(service);
  let calls = 0;
  t.mock.method(service, "canPreview", (...args) => {
    if (++calls === 2) service.opening.set(key, Promise.resolve(handle));
    return check(...args);
  });
  const socket = new Socket();
  await service.connect(workspace, id, socket, frozen);
  assert.equal(socket.frames.length, 1);
  assert.equal(socket.frames[0].session.name, "Live");
  assert.equal(socket.frames[0].session.queueRevision, 9);
  assert.equal(handle.clients.size, 0);
  assert.equal(handle.displayMessages, undefined);
});

test("cold Subagent summaries and off-page question calls require the SDK path", async t => {
  const { workspace, service, entries, save } = await fixture(t);
  const socket = new Socket();
  t.mock.method(service, "getOrOpen", async () => { throw new Error("SDK fallback"); });
  const firstAnswer = entries.find(entry => entry.message?.role === "assistant");
  const previous = firstAnswer.message.content;
  firstAnswer.message.content = [{ type: "toolCall", name: "question" }];
  await save();
  await assert.rejects(service.connect(workspace, id, socket, frozen), /SDK fallback/);
  firstAnswer.message.content = previous;
  await save();
  const directory = join(workspace.path, ".arkcode", "agents", "subagent-runs");
  const run = { id: "00000000-0000-4000-8000-000000000003", version: 1, parentSessionId: id, tasks: [] };
  await mkdir(directory);
  await writeFile(join(directory, `${run.id}.json`), JSON.stringify(run));
  await assert.rejects(service.connect(workspace, id, socket, frozen), /SDK fallback/);
  assert.deepEqual(socket.frames, []);
});

test("missing anchors and incompatible historical records use the SDK fallback", async t => {
  const { workspace, service, entries, save } = await fixture(t);
  const socket = new Socket();
  const open = t.mock.method(service, "getOrOpen", async () => { throw new Error("SDK fallback"); });
  await assert.rejects(service.connect(workspace, id, socket, { ...frozen, leafEntryId: "invalid!" }), /Invalid historical/);
  assert.equal(open.mock.callCount(), 0);
  await assert.rejects(service.connect(workspace, id, socket, { ...frozen, leafEntryId: "unknown" }), /SDK fallback/);
  const pin = entries.findIndex(entry => entry.id === "pin");
  const { parentId } = entries[pin];
  for (const fields of [
    { type: "custom", customType: "pi-ark.subagent-origin" },
    { type: "compaction", tokensBefore: 10, summary: "summary", firstKeptEntryId: parentId },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "question" }] } },
    { type: "session_info", parentId: "absent" },
  ]) {
    entries[pin] = { id: "pin", parentId, timestamp, ...fields };
    await save();
    await assert.rejects(service.connect(workspace, id, socket, frozen), /SDK fallback/);
  }
  assert.deepEqual(socket.frames, []);
});
