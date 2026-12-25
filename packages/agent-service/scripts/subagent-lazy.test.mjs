// After the service build, run from app/: node --test packages/agent-service/scripts/subagent-lazy.test.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentService } from "../dist/agents.js";
import { ensureWorkspaceState } from "../dist/config.js";
import { SubagentStore } from "../dist/subagent-store.js";
import { SubagentService } from "../dist/subagents.js";

const payload = "cold-payload-".repeat(2048);
const configuration = {
  model: { provider: "provider", id: "model" }, thinkingLevel: "medium", tools: ["read"],
  systemPromptAppend: `Prompt: ${payload}`,
};

function run(day, parentSessionId, ...children) {
  const parentLink = `agent://workspace/w/session/${parentSessionId}/message/m00000${day}?leafEntryId=pin${day}`;
  return {
    version: 1, id: `00000000-0000-4000-8000-00000000000${9 - day}`, revision: 7,
    createdAt: `2026-01-0${day}T00:00:00.000Z`, toolCallId: `call-${day}`,
    parentSessionId, parentLink, parentLeafEntryId: `pin${day}`, ...configuration,
    tasks: children.map((sessionId) => {
      const sessionLink = `agent://workspace/w/session/${sessionId}`;
      return {
        sessionId, sessionLink, title: `${sessionId} on day ${day}`, state: "completed", configuration,
        task: `Instructions: ${payload}`, expectedResult: `Expected: ${payload}`, result: `Result: ${payload}`,
        resultLink: `${sessionLink}/message/m123456?leafEntryId=result-pin`, resultLeafEntryId: "result-pin",
        references: [{ link: parentLink, leafEntryId: `pin${day}`, purpose: `Review: ${payload}` }],
      };
    }),
  };
}

function runFile(workspace, record) {
  return join(workspace.path, ".arkcode", "agents", "subagent-runs", `${record.id}.json`);
}

async function readRun(workspace, record) {
  return JSON.parse(await readFile(runFile(workspace, record), "utf8"));
}

async function fixture() {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-subagent-lazy-`));
  const workspace = { id: "w", name: "Workspace", path };
  const sessions = await ensureWorkspaceState(workspace);
  await mkdir(join(path, ".arkcode", "agents", "subagent-runs"), { recursive: true });
  const first = run(1, "parent", "child", "deleted");
  const sibling = run(2, "parent", "sibling");
  const continued = run(3, "parent", "child", "deleted");
  continued.tasks[1].deleted = true;
  const other = run(4, "other-parent", "other");
  const family = [first, sibling, continued];
  const records = [...family, other];
  const ids = new Set(records.flatMap((record) => [record.parentSessionId, ...record.tasks.map((task) => task.sessionId)]));
  for (const id of ids) {
    await writeFile(join(sessions, `${id}.jsonl`), JSON.stringify({ type: "session", id, timestamp: first.createdAt }));
  }
  for (const record of records) await writeFile(runFile(workspace, record), JSON.stringify(record));
  return { workspace, family, continued, other };
}

function serviceFor(t) {
  const service = new AgentService({}, {});
  t.after(() => service.dispose());
  return service;
}

test("listing saved Sessions resolves continuations and deleted origins from compact history", async (t) => {
  const { workspace, family, continued, other } = await fixture();
  const service = serviceFor(t);
  const sessions = new Map((await service.list(workspace)).map((session) => [session.id, session]));
  const origin = sessions.get("child").subagentOrigin;
  assert.equal(origin.runId, continued.id);
  assert.equal(origin.title, continued.tasks[0].title);
  assert.equal(origin.parentLink, continued.parentLink);
  assert.equal(origin.parentLeafEntryId, continued.parentLeafEntryId);
  assert.equal(sessions.get("deleted").subagentOrigin, undefined);
  assert.equal(sessions.get("other").subagentOrigin.runId, other.id);
  const store = service.subagents.store;
  const summaries = await store.summaries(workspace);
  assert.equal(summaries.size, family.length + 1);
  for (const record of [...family, other]) {
    const summary = summaries.get(record.id);
    assert.equal(summary.parentSessionId, record.parentSessionId);
    assert.equal(summary.tasks.length, record.tasks.length);
    for (const field of Object.keys(configuration)) {
      assert.equal(summary[field], undefined, `cold summary retained ${field}`);
    }
    for (const task of summary.tasks) {
      for (const field of ["task", "expectedResult", "result", "configuration", "references"]) {
        assert.equal(task[field], undefined, `cold summary retained ${field}`);
      }
    }
    assert.ok(!JSON.stringify(summary).includes("cold-payload-"));
  }
  assert.equal(store.memoryStats().runs, 0);
  assert.equal(store.memoryStats().serializedRuns, 0);
});

test("opening a child hydrates its entire family in chronological state order and reuses the workspace map", async () => {
  const { workspace, family, continued, other } = await fixture();
  const store = new SubagentStore();
  const records = await store.load(workspace, "child");
  assert.equal(records.has(other.id), false);
  assert.equal(store.memoryStats().runs, family.length);
  assert.deepEqual(store.state(workspace, "child").parentRuns, family);
  assert.deepEqual(store.state(workspace, "parent").runs, family);
  assert.deepEqual(store.findTask(workspace, "child"), { run: continued, task: continued.tasks[0] });
  assert.equal(store.findTask(workspace, "deleted").task.deleted, true);
  assert.equal(store.state(workspace, "deleted").origin, undefined);
  const hydrated = records.get(continued.id);
  assert.equal(await store.load(workspace, "parent"), records);
  assert.equal(await store.load(workspace, "other-parent"), records);
  assert.equal(records.get(continued.id), hydrated);
  assert.deepEqual(records.get(other.id), other);
  assert.equal(store.memoryStats().runs, family.length + 1);
});

test("a newer cold run under another parent blocks messaging and continuing the child", async (t) => {
  const { workspace, continued, other } = await fixture();
  const latest = run(5, other.parentSessionId, "child");
  await writeFile(runFile(workspace, latest), JSON.stringify(latest));
  const unexpected = t.mock.fn(() => assert.fail("Ownership must be checked before delegation or Session access"));
  const service = new SubagentService({}, unexpected, unexpected, unexpected, unexpected);
  t.after(() => service.dispose());
  const parent = { sessionId: continued.parentSessionId };
  const message = (id) => service.message(workspace, id, ["child"], "Update", "steer");
  async function loadEarlierParent() {
    const records = await service.store.load(workspace, parent.sessionId);
    assert.ok(records.has(continued.id));
    assert.equal(records.has(latest.id), false);
  }

  await loadEarlierParent();
  assert.deepEqual(await message(parent.sessionId), {
    results: [{ sessionId: "child", status: "rejected", reason: "unknown" }],
  });
  // The message lookup may hydrate the latest owner. Exercise continuation from a cold start too.
  await service.store.releaseWorkspace(workspace);
  await loadEarlierParent();
  const input = { sessionId: "child", title: "Continue", task: "Resume", expectedResult: "Report" };
  await assert.rejects(service.run(workspace, parent, configuration, "continue-child", [input]), /Unknown child Session "child"/);
  assert.deepEqual(await message(latest.parentSessionId), {
    results: [{ sessionId: "child", status: "rejected", reason: "finished" }],
  });
  assert.equal(unexpected.mock.callCount(), 0);
});

test("a parent save updates list origins and persists the complete run without hydrating unrelated history", async (t) => {
  const { workspace, family, continued, other } = await fixture();
  const service = serviceFor(t);
  const store = service.subagents.store;
  await store.summaries(workspace);
  const records = await store.load(workspace, "parent");
  const hydrated = records.get(continued.id);
  await store.save(workspace, hydrated);
  assert.equal(hydrated.revision, continued.revision);
  hydrated.tasks[0].title = "Revised title";
  await store.save(workspace, hydrated);
  continued.tasks[0].title = "Revised title";
  continued.revision++;
  assert.deepEqual(await readRun(workspace, continued), continued);
  assert.deepEqual(await readRun(workspace, other), other);
  const sessions = await service.list(workspace);
  assert.equal(sessions.find((session) => session.id === "child").subagentOrigin.title, "Revised title");
  assert.equal(store.memoryStats().runs, family.length);
  await store.releaseWorkspace(workspace);
  assert.equal(store.memoryStats().runs, 0);
  assert.equal(store.memoryStats().serializedRuns, 0);
  const reloaded = await store.load(workspace, "child");
  assert.notEqual(reloaded, records);
  assert.deepEqual(reloaded.get(continued.id), continued);
});

test("concurrent list and family loads see the same interruption recovery and a single revision change", async (t) => {
  const { workspace, family, continued, other } = await fixture();
  Object.assign(continued.tasks[0], {
    state: "running", currentTool: "read", result: undefined, resultLink: undefined, resultLeafEntryId: undefined,
  });
  await writeFile(runFile(workspace, continued), JSON.stringify(continued));
  const service = serviceFor(t);
  const store = service.subagents.store;
  const [sessions, child, parent] = await Promise.all([
    service.list(workspace), store.load(workspace, "child"), store.load(workspace, "parent"),
  ]);
  assert.equal(child, parent);
  assert.equal(sessions.find((session) => session.id === "child").subagentOrigin.state, "interrupted");
  const recovered = await readRun(workspace, continued);
  assert.equal(recovered.revision, continued.revision + 1);
  assert.equal(recovered.tasks[0].state, "interrupted");
  assert.equal(recovered.tasks[0].currentTool, undefined);
  assert.ok(recovered.tasks[0].finishedAt);
  assert.deepEqual(recovered.tasks[1], continued.tasks[1]);
  const source = store.findTask(workspace, "child");
  assert.equal(source.run, child.get(continued.id));
  assert.equal(source.task.state, "interrupted");
  assert.equal(source.task.finishedAt, recovered.tasks[0].finishedAt);
  assert.equal(store.memoryStats().runs, family.length);
  assert.equal(child.has(other.id), false);
  await store.releaseWorkspace(workspace);
  await store.summaries(workspace);
  assert.deepEqual(await readRun(workspace, continued), recovered);
  assert.equal(store.memoryStats().runs, 0);
});

test("a cold family read failure can be retried after the document is repaired", async () => {
  const { workspace, family, continued, other } = await fixture();
  const store = new SubagentStore();
  await store.summaries(workspace);
  const file = runFile(workspace, continued);
  await writeFile(file, "{");
  await assert.rejects(store.load(workspace, "child"));
  await writeFile(file, JSON.stringify(continued));
  const retried = await store.load(workspace, "child");
  assert.deepEqual(store.state(workspace, "child").parentRuns, family);
  assert.equal(retried.has(other.id), false);
  assert.equal(store.memoryStats().runs, family.length);
});
