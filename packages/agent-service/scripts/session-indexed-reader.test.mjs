// After the service build, run from app/: node --test packages/agent-service/scripts/session-indexed-reader.test.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { ensureWorkspaceState } from "../dist/config.js";
import { withSessionFileIndex } from "../dist/session-file-index.js";
import { serializeLinkResult, SessionReader } from "../dist/session-reader.js";

const sessionId = "00000000-0000-4000-8000-000000000001";
const link = `agent://workspace/w/session/${sessionId}`;
const timestamp = "2026-01-01T00:00:00.000Z";
const image = {
  type: "image", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};
const output = "数据📚".repeat(28000) + "\nEnd of output";

function transcript(version) {
  const system = { role: "system", content: "Hidden prompt", timestamp: Date.parse(timestamp) };
  const usage = {
    input: 12, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const lines = [JSON.stringify({ type: "session", version, id: sessionId, timestamp })];
  let parentId = null;
  function add(id, type, fields) {
    lines.push(JSON.stringify({ type, id, parentId, timestamp, ...fields }));
    parentId = id;
  }
  function message(id, fields) {
    add(id, "message", { message: { timestamp: Date.parse(timestamp), ...fields } });
  }
  message("system", system);
  add("model", "model_change", { provider: "provider", modelId: "model" });
  add("state", "custom", { customType: "extension.state", data: { ready: true } });
  add("hidden", "custom_message", { customType: "internal", display: false, content: "Hidden custom" });
  add("instructions", "custom_message", { customType: "pi-ark.project-instructions", display: false, content: "Instructions" });
  lines.push("", "  ", '{"type":"message",');
  add("notice", "custom_message", { customType: "notice", display: true, content: "Visible custom" });
  message("shared", { role: "user", content: "Résumé — 分支" });

  add("old-name", "session_info", { name: "Earlier title" });
  message("photo", { role: "user", content: [{ type: "text", text: "Image 📷" }, image] });
  add("old-tip", "label", { targetId: "photo", label: "Archived" });

  parentId = "shared";
  add("fork", "branch_summary", { fromId: "old-tip", summary: "Fork summary" });
  add("compact", "compaction", { firstKeptEntryId: "shared", tokensBefore: 100, summary: "Summary", systemMessage: system });
  add("title", "session_info", { name: "  Global 名称  " });
  message("call", {
    role: "assistant", provider: "provider", model: "model", api: "openai-completions", usage, stopReason: "toolUse",
    content: [{ type: "thinking", thinking: "Inspect" }, { type: "toolCall", id: "call-id", name: "read", arguments: { path: "数据.txt" } }],
  });
  message("result", { role: "toolResult", toolName: "read", toolCallId: "call-id", isError: false, content: [{ type: "text", text: output }] });
  message("current-tip", { role: "user", content: "After the long line ✓" });
  return lines.join("\r\n"); // Exercise the last record without a trailing newline.
}

async function fixture(t, version = 3) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-session-indexed-reader-`));
  const workspace = { id: "w", name: "Workspace", path };
  const file = join(await ensureWorkspaceState(workspace), `${sessionId}.jsonl`);
  await writeFile(file, transcript(version));
  const raw = await readFile(file, "utf8");
  assert.ok(Buffer.byteLength(raw) > 256 * 1024);
  const manager = SessionManager.inMemory(path, undefined, parseSessionEntries(raw));
  const workspaces = { get: () => workspace };
  const sdk = new SessionReader(workspaces, () => manager);
  const disk = new SessionReader(workspaces);
  // Install the spy after creating the reference manager: silent SDK fallback would mask index regressions.
  const fallback = t.mock.method(SessionManager, "inMemory");
  if (version === 3) t.after(() => assert.equal(fallback.mock.callCount(), 0, "expected indexed reads"));
  async function read(input) {
    const actual = await disk.read(input);
    assert.deepEqual(actual, await sdk.read(input));
    return actual;
  }
  return { workspace, file, manager, sdk, disk, read, fallback };
}

test("indexed pages retain file IDs, branch positions and the global name across forks", async (t) => {
  const { file, read, sdk, disk } = await fixture(t);
  const indexed = await withSessionFileIndex(file, sessionId, undefined, async (index) => {
    assert.equal(index.leafId, "current-tip");
    assert.equal(index.name, "Global 名称");
    return (await index.read(index.get("current-tip"))).message.content;
  });
  assert.equal(indexed, "After the long line ✓");
  const old = await read({ link: `${link}?leafEntryId=old-tip` });
  assert.equal(old.session.name, "Global 名称");
  assert.deepEqual(old.messages.map((m) => m.entryId), ["instructions", "notice", "shared", "photo"]);
  const page = await read({ link, start: 2, limit: 5 });
  assert.deepEqual(page.messages.map((m) => m.entryId), ["notice", "shared", "fork", "compact", "call"]);
  assert.equal(page.pagination.nextStart, 7);
  assert.equal(page.messages[1].messageId, old.messages[2].messageId);
  const last = await read({ link, limit: 1 });
  assert.equal(last.messages[0].entryId, "current-tip");
  assert.equal(last.session.leafEntryId, "current-tip");

  const legacy = await read({ link: `${link}/message/4`, leafEntryId: "old-tip", context: 1 });
  const photo = { link: old.messages.at(-1).link };
  assert.deepEqual(await read({ ...photo, context: 1 }), legacy);
  assert.equal(legacy.target.entryId, "photo");
  assert.equal((await read({ link: `${link}/message/4` })).target.entryId, "fork");
  assert.deepEqual(await disk.images(photo), await sdk.images(photo));
  assert.deepEqual(await disk.images(photo), [image]);
  assert.deepEqual(await disk.images({ link: `${link}/message/4` }), []);
});

test("indexed tool results resume by UTF-16 offset within the 48 KiB serialized limit", async (t) => {
  const { read } = await fixture(t);
  let input = { link: `${link}/message/7`, leafEntryId: "current-tip", context: 1 };
  let restored = "";
  for (;;) {
    const result = await read(input);
    assert.ok(Buffer.byteLength(serializeLinkResult(result)) <= 48 * 1024);
    assert.equal(result.target.entryId, "result");
    const part = result.messages.find((m) => m.entryId === "result");
    assert.equal(part.contentOffset, restored.length);
    assert.equal(part.totalContentCharacters, output.length);
    assert.ok(part.content.length > 0);
    restored += part.content;
    if (part.nextContentOffset === undefined) break;
    assert.equal(result.truncated, true);
    assert.equal(part.nextContentOffset, restored.length);
    input = { link: result.target.link, offset: part.nextContentOffset };
  }
  assert.equal(restored, output);
});

test("indexed branch, message, page and content failures match SDK errors", async (t) => {
  const { read, disk, sdk } = await fixture(t);
  const old = await read({ link, leafEntryId: "old-tip" });
  for (const [input, code] of [
    [{ link, leafEntryId: "unknown" }, "BRANCH_NOT_FOUND"],
    [{ link: `${link}/message/${old.messages.at(-1).messageId}` }, "MESSAGE_NOT_FOUND"],
    [{ link, start: 5, leafEntryId: "old-tip" }, "PAGE_OUT_OF_RANGE"],
    [{ link: `${link}/message/3`, offset: 100 }, "CONTENT_OUT_OF_RANGE"],
  ]) {
    const expected = await sdk.read(input).catch((error) => error);
    assert.equal(expected.code, code);
    await assert.rejects(disk.read(input), { code, message: expected.message });
  }
});

test("indexed memory sources check the pinned branch, entry type and message identity", async (t) => {
  const { workspace, sdk, disk, read } = await fixture(t);
  const old = await read({ link, leafEntryId: "old-tip" });
  const active = await read({ link, leafEntryId: "current-tip", limit: 1 });
  const photo = old.messages.at(-1);
  const current = active.messages[0];
  for (const [entryId, sourceLink, status] of [
    [current.entryId, current.link, "active"],
    [photo.entryId, photo.link, "historical"],
    ["shared", old.messages[2].link, "historical"],
    ["notice", old.messages[1].link, "missing"],
    ["shared", photo.link, "missing"],
    [photo.entryId, photo.link.replace("old-tip", "current-tip"), "missing"],
    [current.entryId, current.link.replace("current-tip", "unknown"), "missing"],
    ["unknown", current.link, "missing"],
  ]) {
    const source = { kind: "message", sessionId, entryId, link: sourceLink };
    assert.equal(await sdk.memorySourceStatus(workspace, source), status);
    assert.equal(await disk.memorySourceStatus(workspace, source), status);
  }
});

test("an open manager takes precedence when its active branch diverges from disk", async (t) => {
  const { manager, sdk, disk } = await fixture(t);
  manager.branch("old-tip");
  const input = { link, limit: 1 };
  assert.equal((await sdk.read(input)).messages[0].entryId, "photo");
  assert.equal((await disk.read(input)).messages[0].entryId, "current-tip");
  assert.deepEqual(await sdk.images({ link: `${link}/message/4` }), [image]);
});

test("a large unsupported v2 transcript uses the SDK fallback", async (t) => {
  const { file, read, fallback } = await fixture(t, 2);
  assert.equal(await withSessionFileIndex(file, sessionId, undefined, async () => true), undefined);
  const page = await read({ link, leafEntryId: "old-tip" });
  assert.equal(page.messages.at(-1).entryId, "photo");
  assert.equal(fallback.mock.callCount(), 1);
});
