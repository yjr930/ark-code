// After building the service: node --test packages/agent-service/scripts/session-index-projection.test.mjs
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { ensureWorkspaceState } from "../dist/config.js";
import { sessionMessageId } from "../dist/session-display.js";
import { SessionReader } from "../dist/session-reader.js";

const sessionId = "00000000-0000-4000-8000-000000000003";
const timestamp = "2026-01-01T00:00:00.000Z";
const link = `agent://workspace/w/session/${sessionId}`;
const photo = { link: `${link}/message/${sessionMessageId(sessionId, 3)}?leafEntryId=photo` };
const image = { type: "image", mimeType: "image/png", data: "YWJj" };
const source = { kind: "message", sessionId, entryId: "photo", link: photo.link };

function message(id, parentId, content = id, role = "user") {
  return { type: "message", id, parentId, timestamp, message: { role, content, timestamp: Date.parse(timestamp) } };
}

async function fixture(t, { version = 3, small = false, title = false, headerId = sessionId } = {}) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-session-projection-`));
  const workspace = { id: "w", name: "Workspace", path };
  const file = join(await ensureWorkspaceState(workspace), `${sessionId}.jsonl`);
  const entries = [
    message("system", null, "hidden", "system"),
    message("shared", "system", "分支 🌱"),
    message("large", "shared", "x".repeat(small ? 1 : 256 * 1024)),
    message("photo", "shared", [{ type: "text", text: "📷" }, image]),
    title ? { type: "session_info", id: "current", parentId: "shared", name: "Named session", timestamp } : message("current", "shared"),
  ];
  let raw = JSON.stringify({ type: "session", id: headerId, version, timestamp });
  const rows = entries.map(({ id, parentId }, i) => {
    raw += "\r\n";
    const offset = Buffer.byteLength(raw);
    const line = JSON.stringify(entries[i]);
    raw += line;
    return [id, parentId, offset, Buffer.byteLength(line), i === 0 ? 0 : 1];
  });
  await writeFile(file, raw);
  const manager = SessionManager.inMemory(path, undefined, parseSessionEntries(raw));
  const workspaces = { get: () => workspace };
  const sdk = new SessionReader(workspaces, () => manager, null);
  const fallback = t.mock.method(SessionManager, "inMemory");
  // A callback count alone cannot distinguish worker use from an unconditional scan after the call.
  const parse = t.mock.method(JSON, "parse");
  const scans = () => parse.mock.calls.filter(({ arguments: [line] }) => typeof line === "string" && line.includes('"id":"large"')).length;
  function reader(index = async () => rows, getOpenManager, query = async () => undefined) {
    const lookup = { index: t.mock.fn(index), query: t.mock.fn(query), close: t.mock.fn() };
    const disk = new SessionReader(workspaces, getOpenManager, lookup);
    t.after(() => disk.clearFileIndex());
    return { lookup, disk };
  }
  return { workspace, file, rows, sdk, manager, reader, scans, fallback };
}

test("a single worker projection serves pages, historical images and stable file ordinals without parsing the large sibling", async (t) => {
  const { workspace, file, reader, sdk, scans, fallback } = await fixture(t);
  const { disk, lookup } = reader(undefined, undefined, async () => "historical");
  for (const input of [{ link, start: 1, limit: 1 }, { link }, { link, leafEntryId: "photo" }, { ...photo, context: 1 }, { link: `${link}/message/2` }]) {
    assert.deepEqual(await disk.read(input), await sdk.read(input));
  }
  assert.deepEqual(await disk.images(photo), [image]);
  assert.deepEqual(lookup.index.mock.calls.map(call => call.arguments), [[file, sessionId]]);
  assert.equal(lookup.query.mock.callCount(), 0);
  assert.equal(await disk.memorySourceStatus(workspace, source), "historical");
  assert.equal(lookup.query.mock.callCount(), 1);
  disk.clearFileIndex();
  assert.equal(lookup.close.mock.callCount(), 1);
  assert.deepEqual(await disk.images(photo), [image]);
  assert.equal(lookup.index.mock.callCount(), 2);
  assert.equal(scans(), 0);
  assert.equal(fallback.mock.callCount(), 0);
});

for (const options of [{ version: 2 }, { small: true }]) {
  test(`SDK compatibility bypasses projection for ${JSON.stringify(options)}`, async (t) => {
    const { reader, sdk, fallback } = await fixture(t, options);
    const { disk, lookup } = reader();
    assert.deepEqual(await disk.read({ link }), await sdk.read({ link }));
    assert.equal(lookup.index.mock.callCount(), 0);
    assert.equal(fallback.mock.callCount(), 1);
  });
}

test("a worker cannot override a mismatched session header", async (t) => {
  const { reader } = await fixture(t, { headerId: "other" });
  const { disk, lookup } = reader();
  await assert.rejects(disk.read({ link }), { code: "UNKNOWN_SESSION" });
  assert.equal(lookup.index.mock.callCount(), 0);
});

test("a worker miss reuses the TypeScript index for later reads", async (t) => {
  const { reader, scans, sdk } = await fixture(t);
  const { disk, lookup } = reader(async () => undefined);
  assert.deepEqual(await disk.read({ link }), await sdk.read({ link }));
  assert.deepEqual(await disk.images(photo), [image]);
  assert.equal(scans(), 1);
  assert.equal(lookup.index.mock.callCount(), 1);
});

test("a declined status request uses the scanner rather than requesting or trusting a projection", async (t) => {
  const { workspace, reader, rows, scans } = await fixture(t);
  const bad = structuredClone(rows);
  bad[3][0] = "wrong"; // Outside the displayed branch.
  const { disk, lookup } = reader(async () => bad);
  await disk.read({ link });
  assert.equal(scans(), 0);
  assert.equal(await disk.memorySourceStatus(workspace, source), "historical");
  assert.equal(scans(), 1);
  assert.equal(lookup.query.mock.callCount(), 1);
  assert.equal(lookup.index.mock.callCount(), 1);
  const cold = reader();
  assert.equal(await cold.disk.memorySourceStatus(workspace, source), "historical");
  assert.equal(cold.lookup.index.mock.callCount(), 0);
});

test("invalid worker metadata and lookup failures fall back to a reusable TypeScript index", async (t) => {
  const { reader, rows, sdk, scans, fallback } = await fixture(t);
  const expected = await sdk.read({ link });
  for (const corrupt of [
    r => { r[1][2] = r[0][2]; }, r => { r[0][2] = -1; }, r => { r[2][2] += 0.5; },
    r => { r[4][3]++; }, r => { r[2][3] = 0; }, r => { r[2][3] = 8 * 1024 * 1024 + 1; },
    r => { r[2][0] = "shared"; }, r => { r[3][1] = "photo"; }, r => { r[1][4] = 2; },
    r => { r[3].push(0); }, r => { r.splice(2, 1); }, r => { r.length = 8193; },
    r => { r[4][0] = "wrong"; }, r => { r[4][1] = null; }, r => { r[0][4] = 1; }, r => { r[4][4] = 0; },
    r => { r.length = 0; }, () => { throw new Error("worker unavailable"); },
  ]) {
    const before = scans();
    const { disk, lookup } = reader(async () => {
      const copy = structuredClone(rows);
      corrupt(copy);
      return copy;
    });
    assert.deepEqual(await disk.read({ link }), expected, String(corrupt));
    assert.deepEqual(await disk.read({ link }), expected);
    assert.equal(scans(), before + 1, String(corrupt));
    assert.equal(lookup.index.mock.callCount(), 1);
  }
  assert.equal(fallback.mock.callCount(), 0);
});

test("a non-message record masquerading as a message restores the session name via TypeScript", async (t) => {
  const { reader, sdk, scans, fallback } = await fixture(t, { title: true });
  const { disk } = reader();
  assert.deepEqual(await disk.read({ link }), await sdk.read({ link }));
  assert.equal(scans(), 1);
  assert.equal(fallback.mock.callCount(), 0);
});

test("a later page detects an invalid cached range and retries the read via TypeScript", async (t) => {
  const { reader, rows, scans, fallback } = await fixture(t);
  rows[4][3]--; // The claimed trailing newline is actually the closing brace.
  const { disk, lookup } = reader();
  assert.deepEqual(await disk.images(photo), [image]);
  assert.equal(scans(), 0);
  assert.equal((await disk.read({ link })).messages.at(-1).entryId, "current");
  assert.equal(scans(), 1);
  assert.equal(lookup.index.mock.callCount(), 1);
  assert.equal(fallback.mock.callCount(), 0);
});

test("an open manager supersedes a pending projection, including worker misses and live-only targets", async (t) => {
  const { reader, rows, manager } = await fixture(t);
  manager.branch("photo");
  const live = manager.appendMessage({ role: "user", content: "unsaved", timestamp: Date.now() });
  for (const [result, input] of [[rows, { link }], [rows, { link, leafEntryId: live }], [undefined, { link, leafEntryId: live }]]) {
    let open;
    const { disk, lookup } = reader(async () => {
      await Promise.resolve();
      open = manager;
      return result;
    }, () => open);
    assert.equal((await disk.read(input)).messages.at(-1).content, "unsaved");
    assert.equal((await disk.read({ link })).session.leafEntryId, live);
    assert.equal(lookup.index.mock.callCount(), 1);
  }
});

test("an append during projection discards the old leaf", async (t) => {
  const { file, reader, rows } = await fixture(t);
  const { disk } = reader(async () => {
    await appendFile(file, `\n${JSON.stringify(message("latest", "current"))}`);
    return rows;
  });
  assert.equal((await disk.read({ link })).session.leafEntryId, "latest");
});

test("cancellation during projection preserves the original reason and leaves the cache empty", async (t) => {
  const { reader, rows, scans } = await fixture(t);
  const controller = new AbortController();
  const reason = new Error("cancelled");
  const { disk, lookup } = reader(async () => {
    controller.abort(reason);
    return rows;
  });
  await assert.rejects(disk.read({ link }, controller.signal), error => error === reason);
  await disk.read({ link });
  assert.equal(lookup.index.mock.callCount(), 2);
  assert.equal(scans(), 0);
});
