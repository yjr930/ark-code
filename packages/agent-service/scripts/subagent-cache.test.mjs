// After the service build, run from app/: node --test packages/agent-service/scripts/subagent-cache.test.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SubagentStore } from "../dist/subagent-store.js";

const empty = { workspaces: 0, runs: 0, serializedRuns: 0, pendingWrites: 0 };

async function fixture() {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-subagent-cache-`));
  return { id: "workspace", name: "Workspace", path };
}

function record(state = "completed") {
  return {
    version: 1, id: randomUUID(), revision: 3, createdAt: new Date().toISOString(), parentSessionId: "parent",
    tasks: [{ sessionId: "child", state }],
  };
}

function runFile(workspace, run) {
  return join(workspace.path, ".arkcode", "agents", "subagent-runs", `${run.id}.json`);
}

async function seed(workspace, run) {
  await mkdir(join(workspace.path, ".arkcode", "agents", "subagent-runs"), { recursive: true });
  await writeFile(runFile(workspace, run), JSON.stringify(run));
}

test("release isolates workspace paths even for the same run ID and reloads from disk", async () => {
  const store = new SubagentStore();
  const workspace = await fixture();
  const nested = { id: "nested", name: "Nested", path: join(workspace.path, "nested") };
  const run = record();
  await seed(workspace, run);
  await seed(nested, run);
  const initial = await store.load(workspace);
  const retained = await store.load(nested);
  assert.deepEqual(store.memoryStats(), { workspaces: 2, runs: 2, serializedRuns: 2, pendingWrites: 0 });

  await store.releaseWorkspace(workspace);
  await store.releaseWorkspace(workspace);
  assert.deepEqual(store.memoryStats(), { workspaces: 1, runs: 1, serializedRuns: 1, pendingWrites: 0 });
  assert.deepEqual(store.state(workspace, "parent").runs, []);
  assert.equal(await store.load(nested), retained);
  const unchanged = retained.get(run.id);
  await store.save(nested, unchanged);
  assert.equal(unchanged.revision, run.revision);

  run.tasks[0].result = "changed on disk";
  await seed(workspace, run);
  const reloaded = await store.load(workspace);
  assert.notEqual(reloaded, initial);
  assert.deepEqual(reloaded.get(run.id), run);
  await store.releaseWorkspace(nested);
  await store.releaseWorkspace(workspace);
  assert.deepEqual(store.memoryStats(), empty);
});

test("release waits for in-flight load and interruption recovery", async () => {
  const store = new SubagentStore();
  const workspace = await fixture();
  const run = record("running");
  await seed(workspace, run);
  const loading = store.load(workspace);
  await store.releaseWorkspace(workspace);
  assert.deepEqual(store.memoryStats(), empty);
  const recovered = JSON.parse(await readFile(runFile(workspace, run), "utf8"));
  assert.equal(recovered.tasks[0].state, "interrupted");
  assert.equal(recovered.revision, run.revision + 1);
  assert.notEqual(await loading, await store.load(workspace));
  assert.deepEqual(store.state(workspace, "parent").runs, [recovered]);
});

test("release drains queued revisions and writes for distinct runs", async () => {
  const store = new SubagentStore();
  const workspace = await fixture();
  await store.load(workspace);
  const first = record();
  const second = record();
  const writes = [store.save(workspace, first), store.save(workspace, second)];
  first.tasks[0].result = "last revision";
  writes.push(store.save(workspace, first));
  assert.equal(store.memoryStats().pendingWrites, 2);
  await store.releaseWorkspace(workspace);
  assert.deepEqual(store.memoryStats(), empty);
  await Promise.all(writes);
  const reloaded = await store.load(workspace);
  assert.deepEqual(reloaded.get(first.id), first);
  assert.deepEqual(reloaded.get(second.id), second);
});

test("a failed load releases partial state and permits a retry", async () => {
  const store = new SubagentStore();
  const workspace = await fixture();
  const run = record();
  await seed(workspace, { ...run, version: 2 });
  const failed = assert.rejects(store.load(workspace), /Invalid subagent record/);
  await store.releaseWorkspace(workspace);
  await failed;
  assert.deepEqual(store.memoryStats(), empty);
  await seed(workspace, run);
  assert.deepEqual((await store.load(workspace)).get(run.id), run);
});
