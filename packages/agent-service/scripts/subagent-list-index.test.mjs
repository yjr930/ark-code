// After the service build, run from app/: node --test packages/agent-service/scripts/subagent-list-index.test.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentService } from "../dist/agents.js";
import { ensureWorkspaceState } from "../dist/config.js";
import { setSessionMetadata } from "../dist/session-metadata.js";
import { indexSubagentTasks, subagentOrigin, SubagentStore } from "../dist/subagent-store.js";

const earlier = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";

function records() {
  const old = { id: "old", createdAt: earlier, parentSessionId: "parent", tasks: [
    { sessionId: "child", title: "previous", state: "completed" },
    { sessionId: "deleted", title: "previous", state: "completed" },
  ] };
  const latest = {
    id: "latest", createdAt: later, parentSessionId: "parent", parentDeleted: true,
    parentLink: "agent://workspace/w/session/parent?leafEntryId=abcdef12", parentLeafEntryId: "abcdef12",
    tasks: [
      { sessionId: "child", title: "latest", state: "running" },
      { sessionId: "child", title: "duplicate", state: "completed" },
      { sessionId: "deleted", title: "removed", state: "running", deleted: true, task: "latest instructions", updatedAt: "2026-01-03T00:00:00.000Z" },
      { sessionId: "elsewhere", title: "other workspace handle", state: "completed" },
    ],
  };
  const tie = { id: "tie", createdAt: later, parentSessionId: "another", tasks: [
    { sessionId: "child", title: "tied", state: "completed" },
    { sessionId: "deleted", title: "tied", state: "completed" },
  ] };
  return new Map([old, latest, tie].map((run) => [run.id, run]));
}

test("index and single lookup match stable descending run order and the first task in a run", () => {
  const workspace = { path: "workspace" };
  const store = new SubagentStore();
  const runs = records();
  store.records.set(workspace.path, runs);
  const index = indexSubagentTasks(runs.values());
  const ordered = [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const id of ["child", "deleted", "elsewhere", "parent", "unknown"]) {
    const run = ordered.find((record) => record.tasks.some((task) => task.sessionId === id));
    const expected = run && { run, task: run.tasks.find((task) => task.sessionId === id) };
    assert.deepEqual(index.get(id), expected);
    assert.deepEqual(store.findTask(workspace, id), expected);
    assert.deepEqual(subagentOrigin(index.get(id)), store.state(workspace, id).origin);
  }
  const latest = runs.get("latest");
  assert.deepEqual(store.state(workspace, "child"), {
    runs: [], parentRuns: [runs.get("old"), latest], managed: true,
    origin: { runId: latest.id, parentSessionId: "parent", parentLink: latest.parentLink, parentLeafEntryId: "abcdef12", parentDeleted: true, title: "latest", state: "running" },
  });
  assert.deepEqual(store.state(workspace, "deleted"), { runs: [], managed: false });
  runs.delete("latest");
  const next = indexSubagentTasks(runs.values());
  assert.notEqual(next, index);
  assert.equal(next.get("child").run.id, "tie");
  assert.equal(index.get("child").run.id, "latest");
});

test("list rebuilds origins per request and adds only missing live child Sessions", async (t) => {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-subagent-list-`));
  const workspace = { id: "w", path };
  const service = new AgentService({}, {});
  t.after(() => { service.handles.clear(); return service.dispose(); });
  const dir = await ensureWorkspaceState(workspace);
  await writeFile(join(dir, "child.jsonl"), JSON.stringify({ type: "session", id: "child", timestamp: earlier }));
  await setSessionMetadata(workspace, "child", { pinned: true, archived: true, groups: ["group"] });
  const store = service.subagents.store;
  const loaded = await store.load(workspace);
  for (const [id, run] of records()) loaded.set(id, run);
  for (const sessionId of ["child", "deleted", "unknown", "elsewhere"]) {
    const owner = sessionId === "elsewhere" ? { id: "other" } : workspace;
    service.handles.set(sessionId, { workspace: owner, session: { sessionId, sessionName: "live" }, displayMessages: [{}] });
  }
  const state = t.mock.method(store, "state");
  const findTask = t.mock.method(store, "findTask");
  const sessions = await service.list(workspace);
  assert.deepEqual(sessions.map((item) => item.id), ["child", "deleted"]);
  const [saved, live] = sessions;
  assert.equal(saved.pinned, true);
  assert.equal(saved.archived, true);
  assert.deepEqual(saved.groups, ["group"]);
  assert.equal(saved.messageCount, 0);
  assert.equal(saved.subagentOrigin.title, "latest");
  assert.equal(saved.subagentOrigin.parentLeafEntryId, "abcdef12");
  assert.equal(saved.subagentOrigin.parentDeleted, true);
  assert.deepEqual(live, {
    id: "deleted", name: "live", cwd: path, created: new Date(later), modified: new Date("2026-01-03T00:00:00.000Z"),
    firstMessage: "latest instructions", messageCount: 1, subagentOrigin: undefined, pinned: false, archived: false, groups: [],
  });
  loaded.clear();
  const next = await service.list(workspace);
  assert.deepEqual(next.map((item) => item.id), ["child"]);
  assert.equal(next[0].subagentOrigin, undefined);
  assert.equal(state.mock.callCount(), 0);
  assert.equal(findTask.mock.callCount(), 0);
});
