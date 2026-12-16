// After the service build, run from app/: node --test packages/agent-service/scripts/session-portability.test.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { saveAttachments } from "../dist/attachments.js";
import { readSessionList, resetSessionListCache, sessionListCacheStats } from "../dist/session-list.js";
import { SessionReader } from "../dist/session-reader.js";

async function testDirectory() {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  return mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-session-move-`));
}

function userMessage(content) {
  return { role: "user", content, timestamp: Date.now() };
}

async function rawHeader(path) {
  return JSON.parse((await readFile(path, "utf8")).split("\n", 1)[0]);
}

test("Ark sessions, cached summaries, links and attachments follow a workspace directory move", async (t) => {
  t.after(resetSessionListCache);
  const directory = await testDirectory();
  const original = { id: "move-test", name: "Move test", path: join(directory, "original") };
  const moved = { ...original, path: join(directory, "moved") };
  const originalDir = join(original.path, ".arkcode", "agents", "sessions");
  const movedDir = join(moved.path, ".arkcode", "agents", "sessions");

  const manager = SessionManager.create(original.path, originalDir);
  const id = manager.getSessionId();
  const [attachment] = await saveAttachments(original, id, [{
    name: "note.txt", mimeType: "text/plain", data: Buffer.from("portable file").toString("base64"),
  }]);
  assert.ok(attachment.path.startsWith(`.arkcode/agents/attachments/${id}/`));
  const prompt = `Review this file.\n\nAttached files:\n- ${attachment.name}: ${attachment.path}`;
  const leaf = manager.appendMessage(userMessage(prompt));
  const file = manager.getSessionFile();
  const header = await rawHeader(file);
  assert.equal(header.id, id);
  assert.equal(Object.hasOwn(header, "cwd"), false);

  // Branching switches the manager to the new session.
  const branchFile = manager.createBranchedSession(leaf);
  const branch = await rawHeader(branchFile);
  assert.notEqual(branch.id, id);
  assert.equal(Object.hasOwn(branch, "cwd"), false);
  assert.equal(branch.parentSession, basename(file));

  // A legacy header still names the old workspace after the move. Its filename cannot identify it.
  const legacy = { ...header, id: "legacy-session", cwd: original.path };
  const legacyFile = join(originalDir, "imported.jsonl");
  const entry = { type: "message", id: "deadbeef", parentId: null, timestamp: header.timestamp, message: userMessage("Legacy history") };
  await writeFile(legacyFile, `${JSON.stringify(legacy)}\n${JSON.stringify(entry)}\n`);

  const sessions = [
    { id, file, firstMessage: prompt },
    { id: branch.id, file: branchFile, firstMessage: prompt },
    { id: legacy.id, file: legacyFile, firstMessage: entry.message.content },
  ];
  const ids = sessions.map((session) => session.id).sort();
  function checkList(list, cwd) {
    assert.deepEqual(list.map((info) => info.id).sort(), ids);
    for (const info of list) {
      assert.equal(info.cwd, cwd);
      assert.equal(info.firstMessage, sessions.find((session) => session.id === info.id).firstMessage);
    }
  }

  checkList(await readSessionList(original.path, originalDir), original.path);
  const cache = await readFile(join(originalDir, ".session-list-cache.json"), "utf8");
  assert.doesNotMatch(cache, /"cwd"\s*:/);
  const { files } = JSON.parse(cache);
  for (const session of sessions) assert.equal(files[basename(session.file)].info.id, session.id);

  resetSessionListCache();
  await rename(original.path, moved.path);
  checkList(await readSessionList(moved.path, movedDir), moved.path);
  assert.equal(sessionListCacheStats().parsedFiles, 0, "the moved cache should serve every summary");
  checkList(await SessionManager.list(moved.path, movedDir), moved.path);

  for (const session of sessions) {
    const path = SessionManager.findById(moved.path, session.id, movedDir);
    assert.equal(path, join(movedDir, basename(session.file)));
    const reopened = SessionManager.open(path, movedDir, moved.path);
    assert.equal(reopened.getSessionId(), session.id);
    assert.equal(reopened.getCwd(), moved.path);
    assert.equal(reopened.getHeader().cwd, moved.path);
    reopened.appendMessage(userMessage(`Continued ${session.id}`));
  }

  // Appending changes each file's size, so this scan also exercises legacy parsing at the new path.
  const refreshed = await readSessionList(moved.path, movedDir, { fileRefreshIntervalMs: 0 });
  checkList(refreshed, moved.path);
  for (const info of refreshed) assert.equal(info.messageCount, 2);

  const reader = new SessionReader({
    get(workspaceId) {
      assert.equal(workspaceId, moved.id);
      return moved;
    },
  });
  const link = `agent://workspace/${moved.id}`;
  const workspace = await reader.read({ link });
  assert.equal(workspace.workspace.link, link);
  assert.deepEqual(workspace.sessions.map((summary) => summary.id).sort(), ids);
  for (const summary of workspace.sessions) {
    assert.equal(summary.link, `${link}/session/${summary.id}`);
    const result = await reader.read({ link: summary.link });
    assert.equal(result.session.id, summary.id);
    const expected = sessions.find((session) => session.id === summary.id);
    assert.deepEqual(result.messages.map((message) => message.content), [expected.firstMessage, `Continued ${summary.id}`]);
  }
  assert.equal(await readFile(join(moved.path, attachment.path), "utf8"), "portable file");
  await assert.rejects(stat(original.path), { code: "ENOENT" });
});

test("pi keeps cwd filtering in a shared custom directory outside Ark storage", async () => {
  const directory = await testDirectory();
  const custom = join(directory, "shared-sessions");
  const owner = join(directory, "owner");
  const other = join(directory, "other");
  await mkdir(owner);
  await mkdir(other);
  const manager = SessionManager.create(owner, custom);
  manager.appendMessage(userMessage("Private to owner"));
  const id = manager.getSessionId();
  assert.equal((await rawHeader(manager.getSessionFile())).cwd, owner);
  assert.deepEqual((await SessionManager.list(owner, custom)).map((info) => info.id), [id]);
  assert.equal(SessionManager.findById(owner, id, custom), manager.getSessionFile());
  assert.deepEqual(await SessionManager.list(other, custom), []);
  assert.equal(SessionManager.findById(other, id, custom), undefined);
});
