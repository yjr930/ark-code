// Build agent-service and cargo build --offline --locked --release --example source_status
// in rust/session-pages. The native tests also honor an absolute CARGO_TARGET_DIR.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { ensureWorkspaceState } from "../dist/config.js";
import { sessionMessageId } from "../dist/session-display.js";
import { SessionReader } from "../dist/session-reader.js";
import { visibleMessages } from "../dist/session-file-index.js";

const target = process.env.CARGO_TARGET_DIR || fileURLToPath(new URL("../../../rust/session-pages/target", import.meta.url));
const binary = ["source_status.exe", "source_status"].map(name => join(target, "release", "examples", name)).find(existsSync);
const native = { skip: binary ? false : "build the source_status release example" };
const sessionId = "00000000-0000-4000-8000-000000000003";
const timestamp = "2026-01-01T00:00:00.000Z";
const link = `agent://workspace/w/session/${sessionId}`;
const message = (role, content) => ({ type: "message", message: { role, content, timestamp: Date.parse(timestamp) } });
const line = entry => JSON.stringify(entry) + "\r\n";

async function fixture() {
  const now = new Date().toISOString();
  const day = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(day, { recursive: true });
  const path = await mkdtemp(join(day, `${now.slice(11, 19).replaceAll(":", "")}-session-cache-`));
  const workspace = { id: "w", name: "Workspace", path };
  const file = join(await ensureWorkspaceState(workspace), `${sessionId}.jsonl`);
  const directory = join(path, "index");
  const entries = [];
  function add(id, payload, parentId = entries.at(-1)?.id ?? null) {
    entries.push({ id, timestamp, parentId, ...payload });
  }
  add("state", { type: "session_info", name: "  private title  " });
  add("base", message("user", "private body 🔍"));
  add("marker", { type: "custom", customType: "pi-ark.steering", data: { entryId: "base" } });
  add("old", message("assistant", "private sibling" + "x".repeat(300_000)));
  add("meta", { type: "model_change", provider: "p", modelId: "m" }, "marker");
  add("level", { type: "thinking_level_change", thinkingLevel: "off" });
  add("usage", { type: "usage", provider: "p", model: "m", kind: "normal", usage: {} });
  add("label", { type: "label", targetId: "base", label: "private label" });
  add("edit", { type: "context_edit", targetId: "base", replacement: { content: [] } });
  add("hidden", { type: "custom_message", customType: "private type", display: false, content: "private hidden" });
  add("instructions", { type: "custom_message", customType: "pi-ark.project-instructions", display: false, content: "private rules" });
  add("branch", { type: "branch_summary", summary: "private summary", fromId: "old" });
  add("empty", { type: "branch_summary", summary: "", fromId: "old" });
  add("compact", { type: "compaction", summary: "private recap", tokensBefore: 1000, firstKeptEntryId: "base",
    systemMessage: { role: "system", content: "private system" } });
  add("custom", { type: "message", message: { role: "custom", customType: "notice", display: true, content: "private notice" } });
  add("bash", { type: "message", message: { role: "bashExecution", command: "private command", output: "private output" } });
  add("tip", message("assistant", "private tail"));
  const data = line({ id: sessionId, type: "session", version: 3, timestamp }) + entries.map(line).join("");
  await writeFile(file, data);
  return { workspace, file, entries, directory, data };
}

function probe({ file, directory }, request = { op: "index" }) {
  return async () => {
    const s = await stat(file, { bigint: true });
    const fileStamp = [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs, s.birthtimeNs].join(":");
    const input = JSON.stringify({ path: file, sessionId, fileStamp, ...request }) + "\n";
    const child = spawnSync(binary, ["--worker"], {
      encoding: "utf8", env: { ARKCODE_RUST_INDEX_DIR: directory }, input, windowsHide: true, timeout: 5000,
    });
    assert.equal(child.status, 0, String(child.error ?? child.stderr));
    return JSON.parse(child.stdout);
  };
}

test("cross-worker reuse checks the full prefix, identity, stamp, corruption and record boundaries", native, async () => {
  const f = await fixture();
  const { file, directory, data, entries } = f;
  const read = probe(f);
  const first = await read();
  assert.equal(first.cache, "miss");
  assert.equal(first.rows.length, entries.length);
  const bytes = Buffer.from(data);
  for (const [i, [id, parentId, offset, length, visible, kind]] of first.rows.entries()) {
    const entry = entries[i];
    assert.deepEqual(JSON.parse(bytes.subarray(offset, offset + length)), entry);
    assert.deepEqual([id, parentId, visible, kind === undefined], [entry.id, entry.parentId, visibleMessages(entry).length, entry.type === "message"]);
  }
  const source = probe(f, { entryId: "base", leafEntryId: "old", messageId: sessionMessageId(sessionId, 1) });
  assert.deepEqual(await source(), { cache: "hit", status: "historical" });
  const slot = join(directory, (await readdir(directory))[0]);
  const payload = await readFile(slot);
  assert.ok(payload.length < 8192);
  assert.equal(payload.includes("private"), false);
  assert.equal(payload.includes(file), false);
  await writeFile(slot.replace(/\.bin$/, ".pending"), "interrupted");
  await writeFile(slot, payload.subarray(0, payload.length - 1));
  assert.deepEqual(await read(), first);
  const tail = { ...message("user", "private append"), id: "after", parentId: "old", timestamp };
  await appendFile(file, JSON.stringify(tail));
  assert.deepEqual(await source(), { status: "active", cache: "append" });
  assert.equal((await read()).cache, "hit");
  await appendFile(file, "\n" + line({ ...tail, id: "next", parentId: "after" }));
  assert.equal((await read()).cache, "append");
  const changed = (await readFile(file, "utf8")).replace('"parentId":"marker","type":"model_change"', '"parentId":"old","type":"model_change"   ');
  assert.equal(Buffer.byteLength(changed), Number((await stat(file)).size));
  await writeFile(file, changed + line({ ...tail, id: "growing", parentId: "tip" }));
  const rebuilt = await read();
  assert.equal(rebuilt.cache, "miss");
  assert.equal(rebuilt.rows[4][1], "old");
  await writeFile(file, data);
  assert.deepEqual(await read(), first);
  const middle = Math.floor(data.length / 2);
  await writeFile(file, data.slice(0, middle) + "!" + data.slice(middle + 1) + line(tail));
  assert.equal((await read()).cache, "miss", "interior edits invalidate the append prefix");
  const replacement = file + ".replacement";
  await writeFile(replacement, data.replace('"id":"tip"', '"id":"new"'));
  await rename(replacement, file);
  assert.equal((await read()).rows.at(-1)[0], "new");
  await appendFile(file, '{"type":');
  assert.deepEqual(await read(), { status: "fallback" });
});

test("packaged service worker accepts complex sessions and declines unsupported projections", native, async t => {
  const { workspace, file, data, directory } = await fixture();
  const dist = join(workspace.path, "dist");
  const executables = join(workspace.path, "native");
  await mkdir(dist);
  await mkdir(executables);
  const adapter = join(dist, "rust-session-source.mjs");
  await copyFile(new URL(import.meta.resolve("../dist/rust-session-source.js")), adapter);
  const { createRustSourceLookup } = await import(pathToFileURL(adapter).href);
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, ARKCODE_RUST_SESSION_SOURCE: "1", ARKCODE_RUST_INDEX_DIR: directory };
  delete process.env.ARKCODE_SOURCE_MODE;
  assert.equal(createRustSourceLookup(), undefined);
  await copyFile(binary, join(executables, basename(binary)));
  delete process.env.ARKCODE_RUST_INDEX_DIR;
  const ephemeral = createRustSourceLookup();
  try {
    assert.equal((await ephemeral.index(file, sessionId)).at(-1)[0], "tip");
    assert.equal(existsSync(directory), false);
  } finally { ephemeral.close(); }
  process.env.ARKCODE_RUST_INDEX_DIR = directory;
  const lookup = createRustSourceLookup();
  assert.ok(lookup);
  const workspaces = { get: () => workspace };
  const reader = new SessionReader(workspaces, undefined, lookup);
  t.after(() => reader.clearFileIndex());
  const manager = SessionManager.inMemory(workspace.path, undefined, parseSessionEntries(data));
  const sdk = new SessionReader(workspaces, () => manager, null);
  const parse = t.mock.method(JSON, "parse");
  const rows = await lookup.index(file, sessionId);
  assert.equal(rows?.at(-1)[0], "tip");
  for (const input of [{ link }, { link, start: 2, limit: 3 }, { link: `${link}/message/2` },
    { link: `${link}/message/${sessionMessageId(sessionId, 13)}?leafEntryId=compact` },
    { link, leafEntryId: "old", start: 1, limit: 1 }]) {
    assert.deepEqual(await reader.read(input), await sdk.read(input));
  }
  assert.equal(parse.mock.calls.some(({ arguments: [text] }) => String(text).includes("private sibling")), false);
  assert.equal((await readdir(directory)).length, 1);
  await appendFile(file, line({ type: "future", timestamp, parentId: "tip", id: "future" }));
  assert.equal(await lookup.index(file, sessionId), undefined);
  assert.equal((await reader.read({ link })).session.leafEntryId, "future");
});
