// After the service build, run from app/: node --test packages/agent-service/scripts/subagent-summary-index.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { indexSubagentTasks, SubagentStore } from "../dist/subagent-store.js";
import { SubagentService } from "../dist/subagents.js";

const payload = "private-body-".repeat(1024);
const readFile = fs.readFile;

function record(n, parentSessionId = `parent-${n}`, sessionId = `child-${n}`) {
  return {
    version: 1, id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, revision: 7,
    createdAt: new Date(1700000000000 + n).toISOString(), parentSessionId,
    parentLink: `agent://workspace/w/session/${parentSessionId}`, toolCallId: `call-${n}`,
    systemPromptAppend: payload, tasks: [{ sessionId, title: `task-${n}`, state: "completed",
      task: payload, expectedResult: payload, result: payload, configuration: { systemPromptAppend: payload } }],
  };
}

async function fixture(t, count = 1) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await fs.mkdir(directory, { recursive: true });
  const base = await fs.mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-subagent-index-`));
  const workspace = { path: join(base, "workspace"), id: "w", name: "Workspace" };
  const home = join(base, "home");
  const cache = join(home, "subagent-summary-index");
  const runs = join(workspace.path, ".arkcode", "agents", "subagent-runs");
  await fs.mkdir(home);
  await fs.mkdir(runs, { recursive: true });
  const file = (run) => join(runs, `${run.id}.json`);
  const seed = (run) => fs.writeFile(file(run), JSON.stringify(run));
  const records = Array.from({ length: count }, (_, n) => record(n));
  await Promise.all(records.map(seed));
  function store(location = home) {
    const store = new SubagentStore();
    store.enableSummaryIndex(location);
    return store;
  }
  const reads = [];
  const hooks = {};
  const mock = t.mock.method(fs, "readFile", async (path, ...args) => {
    const data = await readFile(path, ...args);
    if (typeof path === "string" && dirname(path) === runs) {
      reads.push(basename(path, ".json"));
      await hooks.afterRead?.(path);
    }
    return data;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  async function snapshot() {
    const files = await fs.readdir(cache);
    assert.equal(files.length, 1);
    return join(cache, files[0]);
  }
  return { workspace, base, cache, home, store, file, seed, records, reads, hooks, snapshot };
}

test("reopening reads no unchanged bodies, then reads only changed and added runs", async (t) => {
  const { workspace, base, store, file, seed, records, reads, snapshot } = await fixture(t, 24);
  const [changed, removed] = records;
  const time = new Date("2026-01-01T00:00:00.000Z");
  await fs.utimes(file(changed), time, time);
  const initial = store();
  const first = await initial.summaries(workspace);
  const coldReads = reads.splice(0).length;
  assert.equal(coldReads, records.length);
  await initial.releaseWorkspace(workspace);
  const reopened = store();
  assert.deepEqual(await reopened.summaries(workspace), first);
  const warmReads = reads.splice(0).length;
  assert.equal(warmReads, 0);
  assert.deepEqual(reopened.memoryStats(), { workspaces: 1, runs: 0, serializedRuns: 0, pendingWrites: 0 });
  const data = await readFile(await snapshot(), "utf8");
  assert.doesNotMatch(data, /private-body-|"(task|result|expectedResult|configuration|systemPromptAppend|toolCallId)":/);
  await reopened.releaseWorkspace(workspace);

  // Replace with the same size and mtime. The file identity and change time still differ.
  const replacement = join(base, "new-record.json");
  changed.tasks[0].title = "edit-0";
  await fs.writeFile(replacement, JSON.stringify(changed));
  await fs.utimes(replacement, time, time);
  await fs.rename(replacement, file(changed));
  await fs.rename(file(removed), join(base, "removed-record.json"));
  const added = record(42);
  await seed(added);
  const summaries = await reopened.summaries(workspace);
  assert.equal(summaries.size, records.length);
  assert.equal(summaries.get(changed.id).tasks[0].title, "edit-0");
  assert.ok(!summaries.has(removed.id));
  assert.ok(summaries.has(added.id));
  assert.deepEqual(reads.sort(), [changed.id, added.id]);
  t.diagnostic(`Full JSON reads: initial ${coldReads}, unchanged ${warmReads}, replaced + added + removed ${reads.length}`);
  reads.length = 0;
  assert.deepEqual(await store().summaries(workspace), summaries);
  assert.deepEqual(reads, []);
});

test("warm lazy loads share mutable families, preserve ties and retry failed hydration", async (t) => {
  const { workspace, store, seed, file, records: [first], reads } = await fixture(t);
  const sibling = record(1, first.parentSessionId, "sibling");
  const tied = record(2, "other", "child-0");
  tied.createdAt = first.createdAt;
  await seed(sibling);
  await seed(tied);
  const cold = await store().summaries(workspace);
  const warm = store();
  reads.length = 0;
  const summaries = await warm.summaries(workspace);
  assert.deepEqual([...summaries], [...cold]);
  assert.equal(indexSubagentTasks(summaries.values()).get("child-0").run.id, [...cold.keys()].find((id) => id !== sibling.id));
  assert.deepEqual(reads, []);
  await fs.writeFile(file(sibling), "{");
  await assert.rejects(warm.load(workspace, first.parentSessionId));
  assert.equal(warm.memoryStats().runs, 0);
  await seed(sibling);
  reads.length = 0;
  const family = await warm.load(workspace, first.parentSessionId);
  assert.deepEqual(reads.sort(), [first.id, sibling.id]);
  assert.equal(family.size, 2);
  const shared = family.get(first.id);
  shared.tasks[0].title = "changed in memory";
  assert.equal((await warm.summaries(workspace)).get(first.id).tasks[0].title, "changed in memory");
  assert.equal(await warm.load(workspace), family);
  assert.equal(family.get(first.id), shared);
  assert.deepEqual([...family.keys()], [...cold.keys()]);
  await warm.save(workspace, shared);
  await warm.releaseWorkspace(workspace);
  assert.deepEqual(warm.memoryStats(), { workspaces: 0, runs: 0, serializedRuns: 0, pendingWrites: 0 });
  const saved = JSON.parse(await readFile(file(first), "utf8"));
  assert.equal(saved.tasks[0].result, payload);
  assert.equal((await warm.summaries(workspace)).get(first.id).tasks[0].title, "changed in memory");
});

test("queued and running replacements recover once, including release during the scan", async (t) => {
  const { workspace, store, records, reads, seed, file } = await fixture(t, 3);
  await store().summaries(workspace);
  const active = records.slice(0, 2);
  for (const [i, run] of active.entries()) {
    Object.assign(run.tasks[0], { state: i ? "queued" : "running", currentTool: "read" });
    await seed(run);
  }
  reads.length = 0;
  const warm = store();
  const listing = warm.summaries(workspace);
  await warm.releaseWorkspace(workspace);
  const summaries = await listing;
  assert.deepEqual(reads.sort(), active.map(({ id }) => id));
  assert.equal(warm.memoryStats().workspaces, 0);
  assert.deepEqual(await warm.summaries(workspace), summaries);
  for (const run of active) {
    assert.equal(summaries.get(run.id).tasks[0].state, "interrupted");
    const saved = JSON.parse(await readFile(file(run), "utf8"));
    assert.equal(saved.revision, run.revision + 1);
    assert.equal(saved.tasks[0].state, "interrupted");
    assert.equal(saved.tasks[0].currentTool, undefined);
  }
  assert.equal(warm.memoryStats().serializedRuns, 0);
});

test("corrupt, oversized, absent and unavailable indexes fall back to source records", async (t) => {
  const { workspace, base, store, file, records: [run], reads, snapshot, seed } = await fixture(t);
  const expected = await store().summaries(workspace);
  const path = await snapshot();
  const malformed = JSON.parse(await readFile(path, "utf8"));
  malformed.runs[0].summary.tasks[0].state = "queued";
  const valid = await readFile(path, "utf8");
  const misplaced = { ...JSON.parse(valid), identity: JSON.stringify([workspace.id, base]) };
  for (const content of ["{", JSON.stringify(malformed), JSON.stringify(misplaced), " ".repeat(4 * 1024 * 1024) + valid]) {
    await fs.writeFile(path, content);
    reads.length = 0;
    assert.deepEqual(await store().summaries(workspace), expected);
    assert.deepEqual(reads, [run.id]);
    assert.deepEqual(await store().summaries(workspace), expected);
    assert.deepEqual(reads, [run.id]);
  }
  await fs.rename(path, join(base, "moved-index.json"));
  reads.length = 0;
  assert.deepEqual(await store().summaries(workspace), expected);
  assert.deepEqual(await store(file(run)).summaries(workspace), expected);
  assert.deepEqual(await new SubagentStore().summaries(workspace), expected);
  assert.deepEqual(reads, [run.id, run.id, run.id]);
  await fs.writeFile(file(run), "{");
  const retry = store();
  await assert.rejects(retry.summaries(workspace));
  assert.equal(retry.memoryStats().workspaces, 0);
  await seed(run);
  assert.deepEqual(await retry.summaries(workspace), expected);
});

test("a replacement during a record read cannot publish a stale summary with the new stamp", async (t) => {
  const { workspace, base, store, file, records: [run], hooks } = await fixture(t);
  hooks.afterRead = async () => {
    hooks.afterRead = undefined;
    const replacement = join(base, "replacement.json");
    run.tasks[0].title = "after replacement";
    await fs.writeFile(replacement, JSON.stringify(run));
    await fs.rename(replacement, file(run));
  };
  for (let i = 0; i < 3; i++) assert.equal((await store().summaries(workspace)).get(run.id).tasks[0].title, "after replacement");
});

test("a moved registration rebinds links and workspace-supplied caches cannot change send/continue ownership", async (t) => {
  const { workspace, home, store, seed, records: [first], reads, snapshot } = await fixture(t);
  const latest = record(1, "other", "child-0");
  await seed(latest);
  await store().summaries(workspace);
  const path = await snapshot();
  const forged = JSON.parse(await readFile(path, "utf8"));
  forged.runs.find(({ summary }) => summary.id === latest.id).summary.tasks[0].sessionId = "forged";
  const local = join(workspace.path, "subagent-summary-index");
  await fs.mkdir(local);
  await fs.writeFile(join(local, basename(path)), JSON.stringify(forged));
  reads.length = 0;
  const localScan = await store(workspace.path).summaries(workspace);
  assert.equal(indexSubagentTasks(localScan.values()).get("child-0").run.id, latest.id);
  assert.equal(reads.length, 2);
  const unexpected = () => assert.fail("Ownership must precede delegation or Session access");
  const service = new SubagentService({}, unexpected, unexpected, unexpected, unexpected);
  t.after(() => service.dispose());
  service.store.enableSummaryIndex(home);
  reads.length = 0;
  const parent = { sessionId: first.parentSessionId };
  const response = await service.message(workspace, parent.sessionId, ["child-0"], "Update", "steer");
  assert.equal(response.results[0].reason, "unknown");
  await assert.rejects(service.run(workspace, parent, {}, "continue-child", [{ sessionId: "child-0" }]), /Unknown child Session/);
  assert.deepEqual(reads, [first.id]);
  const moved = await store().summaries({ ...workspace, id: "moved" });
  assert.equal(moved.get(first.id).parentLink, `agent://workspace/moved/session/${first.parentSessionId}`);
});
