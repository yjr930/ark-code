// After the service build, run from app/: node --test packages/agent-service/scripts/session-source-integration.test.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { ensureWorkspaceState } from "../dist/config.js";
import { sessionMessageId } from "../dist/session-display.js";
import { SessionReader } from "../dist/session-reader.js";

const threshold = 256 * 1024;
const sessionId = "00000000-0000-4000-8000-000000000002";
const timestamp = "2026-01-01T00:00:00.000Z";
const messageId = sessionMessageId(sessionId, 0);
const link = `agent://workspace/w/session/${sessionId}/message/${messageId}`;
const source = Object.freeze({ kind: "message", sessionId, entryId: "shared", link: `${link}?leafEntryId=old` });

async function fixture(t, { bytes = threshold, cycle = false } = {}) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-session-source-`));
  const workspace = { id: "w", name: "Workspace", path };
  const file = join(await ensureWorkspaceState(workspace), `transcript-${sessionId}.jsonl`);
  const message = (id, parentId) => ({ type: "message", id, parentId, timestamp, message: { role: "user", content: id, timestamp: Date.parse(timestamp) } });
  const entries = [
    { type: "session", version: 3, id: sessionId, timestamp },
    message("shared", null), message("old", "shared"), message("current", "shared"),
    { type: "custom", id: "tail", parentId: cycle ? "tail" : "current", timestamp, customType: "test", data: "" },
  ];
  const serialize = () => entries.map((entry) => JSON.stringify(entry)).join("\n");
  entries.at(-1).data = "x".repeat(bytes - Buffer.byteLength(serialize()));
  const raw = serialize();
  assert.equal(Buffer.byteLength(raw), bytes);
  await writeFile(file, raw);
  t.after(async () => assert.equal(await readFile(file, "utf8"), raw, "reader changed the transcript"));
  const manager = () => SessionManager.inMemory(path, undefined, parseSessionEntries(raw));
  function reader(query, getOpenManager) {
    const lookup = { query: t.mock.fn(query), close: t.mock.fn() };
    const disk = new SessionReader({ get: () => workspace }, getOpenManager, lookup);
    return { disk, lookup };
  }
  return { workspace, file, manager, reader };
}

test("the exact threshold enables only pinned memory queries using the discovered path", async (t) => {
  const { workspace, file, reader } = await fixture(t);
  let status = "active";
  const { disk, lookup } = reader(async () => status);
  assert.equal((await disk.read(source)).target.entryId, source.entryId);
  assert.deepEqual(await disk.images(source), []);
  assert.equal(lookup.query.mock.callCount(), 0);
  assert.equal(await disk.memorySourceStatus(workspace, source), "active");
  assert.deepEqual(lookup.query.mock.calls[0].arguments, [{ path: file, sessionId, entryId: "shared", messageId, leafEntryId: "old" }]);
  disk.clearFileIndex();
  assert.equal(lookup.close.mock.callCount(), 1);
  status = "missing";
  assert.equal(await disk.memorySourceStatus(workspace, source), "missing");
  assert.equal(lookup.query.mock.callCount(), 2);
});

test("invalid sources bypass discovery and a missing session bypasses the worker", async (t) => {
  const { workspace, reader } = await fixture(t);
  const { disk, lookup } = reader(async () => "active");
  const discover = t.mock.method(SessionManager, "findById");
  for (const patch of [
    { kind: "manual" }, { entryId: "../shared" }, { sessionId: "other" }, { link },
    { link: source.link.replace("/w/", "/other/") }, { link: source.link.replace(messageId, "1") },
    { link: source.link.replace("old", "../old") }, { link: source.link.replace(`/message/${messageId}`, "") },
  ]) assert.equal(await disk.memorySourceStatus(workspace, { ...source, ...patch }), "missing");
  assert.equal(discover.mock.callCount(), 0);
  const absent = { ...source, sessionId: "absent", link: source.link.replace(sessionId, "absent") };
  assert.equal(await disk.memorySourceStatus(workspace, absent), "missing");
  assert.equal(discover.mock.callCount(), 1);
  assert.equal(lookup.query.mock.callCount(), 0);
});

test("sessions below the threshold use the SDK", async (t) => {
  const { workspace, reader } = await fixture(t, { bytes: threshold - 1 });
  const { disk, lookup } = reader(async () => "active");
  assert.equal(await disk.memorySourceStatus(workspace, source), "historical");
  assert.equal(lookup.query.mock.callCount(), 0);
});

test("an open manager bypasses discovery and the worker", async (t) => {
  const { workspace, manager, reader } = await fixture(t);
  const open = manager();
  open.branch("old");
  const discover = t.mock.method(SessionManager, "findById");
  const { disk, lookup } = reader(async () => "historical", () => open);
  assert.equal(await disk.memorySourceStatus(workspace, source), "active");
  assert.equal(discover.mock.callCount(), 0);
  assert.equal(lookup.query.mock.callCount(), 0);
  assert.equal(lookup.close.mock.callCount(), 0);
});

test("a manager opened during the lookup supersedes both worker results and fallback", async (t) => {
  const { workspace, manager, reader } = await fixture(t);
  const live = manager();
  live.branch("old");
  for (const result of ["historical", undefined]) {
    let open;
    const { disk, lookup } = reader(async () => {
      await Promise.resolve();
      open = live;
      return result;
    }, () => open);
    assert.equal(await disk.memorySourceStatus(workspace, source), "active");
    assert.equal(lookup.query.mock.callCount(), 1);
  }
});

test("worker misses and failures reuse discovery for TypeScript branch and identity checks", async (t) => {
  const { workspace, reader } = await fixture(t);
  const discover = t.mock.method(SessionManager, "findById");
  const sdk = t.mock.method(SessionManager, "inMemory");
  for (const query of [
    async () => undefined,
    async () => { throw Object.assign(new Error("worker unavailable"), { code: "ENOENT" }); },
    () => { throw new Error("synchronous lookup error"); },
  ]) {
    const { disk, lookup } = reader(query);
    const before = discover.mock.callCount();
    assert.equal(await disk.memorySourceStatus(workspace, source), "historical");
    assert.equal(await disk.memorySourceStatus(workspace, { ...source, link: `${link}?leafEntryId=current` }), "active");
    assert.equal(await disk.memorySourceStatus(workspace, { ...source, entryId: "old" }), "missing");
    assert.equal(discover.mock.callCount() - before, 3);
    assert.equal(lookup.query.mock.callCount(), 3);
  }
  assert.equal(sdk.mock.callCount(), 0);
});

test("TypeScript fallback errors propagate after an adapter failure", async (t) => {
  const { workspace, reader } = await fixture(t, { cycle: true });
  const { disk, lookup } = reader(async () => { throw new Error("worker unavailable"); });
  await assert.rejects(disk.memorySourceStatus(workspace, source), /Cycle in Session entry parent chain/);
  assert.equal(lookup.query.mock.callCount(), 1);
});
