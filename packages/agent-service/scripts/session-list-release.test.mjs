// After the service build, run from app/: node --test packages/agent-service/scripts/session-list-release.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentService } from "../dist/agents.js";
import { readSessionList, releaseSessionListCache, resetSessionListCache, sessionListCacheStats } from "../dist/session-list.js";
import { searchSessions } from "../dist/session-search.js";
import { WorkspaceService } from "../dist/workspaces.js";

async function fixture(t, id = "first") {
  t.after(resetSessionListCache);
  const now = new Date().toISOString();
  const parent = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await fs.mkdir(parent, { recursive: true });
  const path = await fs.mkdtemp(join(parent, `${now.slice(11, 19).replaceAll(":", "")}-session-list-release-`));
  const dir = join(path, ".arkcode", "agents", "sessions");
  await fs.mkdir(dir, { recursive: true });
  const write = (id) => fs.writeFile(join(dir, "session.jsonl"), JSON.stringify({ type: "session", id, timestamp: now }) + "\n");
  await write(id);
  return { workspace: { path, id, name: id }, dir, write, cache: join(dir, ".session-list-cache.json") };
}

function intercept(t, method, implementation) {
  const mock = t.mock.method(fs, method, implementation);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

// Expire the scan during readdir, so the caller gets the fallback after the scan settles.
function timedOutList(dir) {
  let now = 0;
  const pending = readSessionList("new", dir, { scanTimeoutMs: 10000, now: () => now });
  now = 10000;
  return pending;
}

function resident(workspaces, files) {
  const stats = sessionListCacheStats();
  assert.equal(stats.workspaces, workspaces);
  assert.equal(stats.files, files);
}

test("close detaches a shared scan and keeps other workspaces and persisted summaries", async (t) => {
  const first = await fixture(t);
  const other = await fixture(t, "other");
  const service = new AgentService({}, {});
  t.after(() => service.dispose());
  await Promise.all([readSessionList("first", first.dir), readSessionList("other", other.dir)]);
  resident(2, 2);
  const persisted = await fs.readFile(first.cache, "utf8");
  const scans = [readSessionList("first", first.dir), readSessionList("alias", first.dir)];
  await Promise.all([...scans, service.closeWorkspace(first.workspace)]);
  resident(1, 1);
  assert.equal(await fs.readFile(first.cache, "utf8"), persisted);
  assert.equal((await readSessionList("other", other.dir))[0].id, "other");
  assert.deepEqual(await timedOutList(first.dir), []);
  const reopened = await Promise.all([readSessionList("first", first.dir), readSessionList("alias", first.dir)]);
  assert.deepEqual(reopened.map(([session]) => session.cwd), ["first", "alias"]);
  assert.equal(sessionListCacheStats().parsedFiles, 2);
});

test("close during directory preparation skips pending list and idle sweep calls and allows re-registration", async (t) => {
  const { workspace } = await fixture(t);
  const workspaces = new WorkspaceService([workspace]);
  const service = new AgentService({}, workspaces);
  t.after(() => service.dispose());
  const listing = service.list(workspace);
  const sweep = service.compactInactiveSessions(workspace, { minutes: 1, maxMinutes: 10 });
  await service.closeWorkspace(workspace);
  assert.deepEqual(await listing, []);
  assert.equal(await sweep, 0);
  resident(0, 0);
  workspaces.remove(workspace.id);
  const replacement = { ...workspace };
  workspaces.restore(replacement);
  assert.deepEqual(await service.list(workspace), []);
  assert.equal((await service.list(replacement))[0].id, workspace.id);
  resident(1, 1);
  await service.closeWorkspace(replacement);
  resident(0, 0);
});

test("search rechecks closure and registration after directory preparation before starting a scan", async (t) => {
  const { workspace, dir } = await fixture(t);
  const workspaces = new WorkspaceService([workspace]);
  const closing = new Set();
  const search = (target) => searchSessions(target, { query: "needle" },
    () => !closing.has(target.id) && !!workspaces.currentRegistration(target));

  const pending = search(workspace);
  closing.add(workspace.id);
  releaseSessionListCache(dir);
  assert.equal((await pending).scannedSessions, 0);
  resident(0, 0);

  closing.clear();
  const stale = search(workspace);
  workspaces.remove(workspace.id);
  releaseSessionListCache(dir);
  const replacement = { ...workspace };
  workspaces.restore(replacement);
  assert.equal((await stale).scannedSessions, 0);
  assert.equal(sessionListCacheStats().statCalls, 0);
  resident(0, 0);

  await search(replacement);
  resident(1, 1);
});

test("a late empty directory scan cannot discard the reopened directory or its timeout fallback", async (t) => {
  const { dir, cache } = await fixture(t);
  const { readdir } = fs;
  const delayed = Promise.withResolvers();
  let first = true;
  intercept(t, "readdir", (...args) => {
    if (args[0] !== dir || !first) return readdir(...args);
    first = false;
    return delayed.promise;
  });
  const old = readSessionList("old", dir);
  releaseSessionListCache(dir);
  try {
    assert.equal((await readSessionList("new", dir))[0].id, "first");
  } finally {
    delayed.resolve([]);
    await old;
  }
  resident(1, 1);
  assert.equal(JSON.parse(await fs.readFile(cache, "utf8")).files["session.jsonl"].info.id, "first");
  assert.equal((await timedOutList(dir))[0].id, "first");
});

test("a released write cannot publish its temporary file or replace the reopened timeout fallback", async (t) => {
  const { dir, cache, write } = await fixture(t);
  await readSessionList("initial", dir);
  const persisted = await fs.readFile(cache, "utf8");
  await write("superseded");
  const { writeFile } = fs;
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  intercept(t, "writeFile", async (...args) => {
    await writeFile(...args);
    if (args[0].startsWith(cache)) {
      writing.resolve();
      await resume.promise;
    }
  });
  const old = readSessionList("old", dir, { fileRefreshIntervalMs: 0 });
  await writing.promise;
  releaseSessionListCache(dir);
  resident(0, 0);
  try {
    // Use the persisted entry while the old scan still has a temporary file ready to rename.
    const [fresh] = await readSessionList("new", dir, { fileRefreshIntervalMs: Infinity });
    assert.equal(fresh.id, "first");
  } finally {
    resume.resolve();
    await old;
  }
  assert.equal(await fs.readFile(cache, "utf8"), persisted);
  assert.equal((await timedOutList(dir))[0].id, "first");
  assert.equal((await readSessionList("new", dir, { fileRefreshIntervalMs: 0 }))[0].id, "superseded");
});
