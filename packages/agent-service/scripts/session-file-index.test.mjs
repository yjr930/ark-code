// After the service build, run from app/: node --test packages/agent-service/scripts/session-file-index.test.mjs
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionFileIndexCache, withSessionFileIndex } from "../dist/session-file-index.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const header = { type: "session", version: 3, id: "session", timestamp };
const chunkBytes = 256 * 1024;
const maxLineBytes = 8 * 1024 * 1024;

function message(id, parentId, content = id) {
  return { type: "message", id, parentId, timestamp, message: { role: "user", content, timestamp: Date.parse(timestamp) } };
}

function info(id, parentId, name) {
  return { type: "session_info", id, parentId, timestamp, name };
}

// Strings represent raw lines. The last line has no LF unless the caller adds an empty line.
function serialize(lines) {
  return lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\r\n");
}

async function fixture(...lines) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-session-file-index-`));
  const file = join(path, "session.jsonl");
  await writeFile(file, serialize(lines));
  return file;
}

async function expectFallback(file) {
  const result = await withSessionFileIndex(file, header.id, undefined, async () => assert.fail("Unexpected index callback"));
  assert.equal(result, undefined);
}

test("a split UTF-8 name, malformed lines and an unterminated leaf preserve branch ordinals and reads", async () => {
  const first = message("first", null, "开端");
  const old = info("old", first.id, "old name");
  const sibling = message("sibling", old.id);
  const entries = [header, first, old, sibling];
  const rename = info("new", old.id, "新名称  ");
  // Put the first byte of the new name at the end of the first scan chunk.
  const unpadded = Buffer.from(serialize([...entries, rename]));
  const padding = chunkBytes - 1 - unpadded.indexOf("新");
  rename.name = " ".repeat(padding) + rename.name;
  const leaf = message("leaf", rename.id, "final 🌱");
  const file = await fixture(...entries, rename, "", "{broken", "  ", leaf);
  const result = await withSessionFileIndex(file, header.id, undefined, async (index) => {
    assert.equal(index.name, "新名称");
    assert.equal(index.leafId, leaf.id);
    assert.deepEqual(index.branch().map(({ id, ordinal, isMessage, visible }) => [id, ordinal, isMessage, visible]), [
      ["first", 0, true, 1], ["old", 1, false, 0], ["new", 3, false, 0], ["leaf", 4, true, 1],
    ]);
    assert.deepEqual(index.branch(sibling.id).map((entry) => entry.id), ["first", "old", "sibling"]);
    assert.equal(index.get("missing"), undefined);
    for (const entry of [leaf, sibling, rename, first]) assert.deepEqual(await index.read(index.get(entry.id)), entry);
    return index.leafId;
  });
  assert.equal(result, leaf.id);
});

test("a blank final Session name clears the earlier name", async () => {
  const file = await fixture(header, info("old", null, "old name"), info("new", "old", "  "));
  const result = await withSessionFileIndex(file, header.id, undefined, async (index) => ({ name: index.name }));
  assert.deepEqual(result, { name: undefined });
});

test("the line limit excludes CRLF and applies to the last line without LF", async () => {
  const overhead = Buffer.byteLength(JSON.stringify(message("long", null, "")));
  const content = "x".repeat(maxLineBytes - overhead - Buffer.byteLength("終")) + "終";
  const leaf = message("leaf", "long");
  const file = await fixture(header, message("long", null, content), leaf);
  const result = await withSessionFileIndex(file, header.id, undefined, async (index) => {
    assert.deepEqual(await index.read(index.get(leaf.id)), leaf);
    const entry = await index.read(index.get("long"));
    return entry.message.content === content;
  });
  assert.equal(result, true);
  await expectFallback(await fixture(header, message("long", null, content + "!")));
});

test("legacy versions and duplicate entry ids request fallback before the callback", async () => {
  const first = message("first", null);
  await expectFallback(await fixture({ ...header, version: 2 }, first));
  await expectFallback(await fixture(header, first, message(first.id, null, "duplicate")));
});

test("cancellation before open and inside the callback propagates the original abort reason", async () => {
  const file = await fixture(header, message("first", null));
  const reason = new Error("cancelled");
  const before = AbortSignal.abort(reason);
  const unopened = withSessionFileIndex(`${file}.missing`, header.id, before, async () => assert.fail());
  await assert.rejects(unopened, (error) => error === reason);

  const controller = new AbortController();
  let readError;
  await assert.rejects(withSessionFileIndex(file, header.id, controller.signal, async (index) => {
    controller.abort(reason);
    readError = await index.read(index.get("first")).catch((error) => error);
    return "discarded";
  }), (error) => error === reason);
  assert.equal(readError, reason);
});

for (const outcome of ["result", "error"]) {
  test(`an append during the callback discards its stale ${outcome} and requests fallback`, async () => {
    const file = await fixture(header, message("first", null));
    const leaf = message("appended", "first");
    const result = await withSessionFileIndex(file, header.id, undefined, async (index) => {
      assert.equal(index.get(leaf.id), undefined);
      await appendFile(file, `\n${JSON.stringify(leaf)}\n`);
      if (outcome === "error") throw new Error("missing leaf");
      return index.leafId;
    });
    assert.equal(result, undefined);
    assert.equal(await withSessionFileIndex(file, header.id, undefined, async (index) => index.leafId), leaf.id);
  });
}

function cacheFor(t) {
  const cache = new SessionFileIndexCache();
  t.after(() => cache.clear());
  return cache;
}

// A rescan creates new entry objects even when the file contents are identical.
async function cachedLeaf(file, cache) {
  const entry = await withSessionFileIndex(file, header.id, undefined, async (index) => index.get(index.leafId), cache);
  assert.ok(entry);
  return entry;
}

test("cache hits reuse metadata with a fresh reader, and an append invalidates the cached leaf", async (t) => {
  const cache = cacheFor(t);
  const first = message("first", null);
  const file = await fixture(header, first);
  const original = await cachedLeaf(file, cache);
  const actual = await withSessionFileIndex(file, header.id, undefined, async (index) => {
    assert.equal(index.get(first.id), original);
    return index.read(original);
  }, cache);
  assert.deepEqual(actual, first);

  const next = message("next", first.id);
  await appendFile(file, `\n${JSON.stringify(next)}\n`);
  const updated = await cachedLeaf(file, cache);
  assert.equal(updated.id, next.id);
  assert.equal(updated.ordinal, 1);
  assert.equal(await cachedLeaf(file, cache), updated);
});

test("clear evicts cached entries and an in-flight read cannot repopulate a cleared cache", async (t) => {
  const cache = cacheFor(t);
  const file = await fixture(header, message("first", null));
  const original = await cachedLeaf(file, cache);
  cache.clear();
  const inFlight = await withSessionFileIndex(file, header.id, undefined, async (index) => {
    cache.clear();
    return index.get(index.leafId);
  }, cache);
  assert.ok(inFlight);
  assert.notEqual(inFlight, original);
  const fresh = await cachedLeaf(file, cache);
  assert.notEqual(fresh, inFlight);
  assert.equal(await cachedLeaf(file, cache), fresh);
});

test("idle cached metadata expires after 30 seconds", async (t) => {
  const file = await fixture(header, message("first", null));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const cache = cacheFor(t);
  const original = await cachedLeaf(file, cache);
  t.mock.timers.tick(29_999);
  assert.equal(await cachedLeaf(file, cache), original);
  t.mock.timers.tick(30_000);
  assert.notEqual(await cachedLeaf(file, cache), original);
});

test("the cache retains 8192 entries and still serves larger indexes without retaining them", async (t) => {
  const cache = cacheFor(t);
  const rows = Array.from({ length: 8192 }, (_, i) => message(String(i), i ? String(i - 1) : null));
  const file = await fixture(header, ...rows);
  const last = await cachedLeaf(file, cache);
  assert.equal(last.ordinal, rows.length - 1);
  assert.equal(await cachedLeaf(file, cache), last);

  await appendFile(file, `\n${JSON.stringify(message("extra", last.id))}`);
  const extra = await cachedLeaf(file, cache);
  assert.equal(extra.ordinal, rows.length);
  assert.notEqual(await cachedLeaf(file, cache), extra);
});

test("metadata exceeding 512 Ki UTF-16 code units across entries bypasses the cache", async (t) => {
  const cache = cacheFor(t);
  const prefix = "🌱".repeat(128 * 1024);
  const file = await fixture(header, message(prefix + "a", null, "a"), message(prefix + "b", null, "b"), message("leaf", null));
  const leaf = await cachedLeaf(file, cache);
  assert.equal(leaf.ordinal, 2);
  assert.notEqual(await cachedLeaf(file, cache), leaf);
});

test("a cycle in another branch rejects only when traversed and the unchanged file preserves the error", async () => {
  const file = await fixture(header, message("a", "b"), message("b", "a"), message("leaf", null));
  await assert.rejects(withSessionFileIndex(file, header.id, undefined, async (index) => {
    assert.deepEqual(index.branch().map((entry) => entry.id), ["leaf"]);
    return index.branch("a");
  }), /cycle/i);
});
