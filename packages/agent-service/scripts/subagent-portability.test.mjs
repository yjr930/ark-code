// After the service build, run from app/: node --test packages/agent-service/scripts/subagent-portability.test.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SubagentStore } from "../dist/subagent-store.js";

async function loadRun(record) {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(join(directory, `${now.slice(11, 19).replaceAll(":", "")}-subagent-move-`));
  const workspace = { id: "moved", name: "Moved workspace", path };
  const runs = join(path, ".arkcode", "agents", "subagent-runs");
  await mkdir(runs, { recursive: true });
  const id = randomUUID();
  const file = join(runs, `${id}.json`);
  const content = JSON.stringify({ version: 1, id, revision: 7, createdAt: now, parentSessionId: "parent", ...record });
  await writeFile(file, content);

  const store = new SubagentStore();
  const run = (await store.load(workspace)).get(id);
  assert.equal(await readFile(file, "utf8"), content, "loading should leave the original document intact");
  await store.save(workspace, run);
  assert.equal(await readFile(file, "utf8"), content, "an unchanged save should skip link migration");
  return run;
}

test("legacy run links follow the workspace while retaining message targets, pins and foreign references", async () => {
  const parentLink = "agent://workspace/old/session/parent/message/mabc123?leafEntryId=parent-pin";
  const local = { link: parentLink, leafEntryId: "parent-pin", purpose: `Review ${parentLink}` };
  const other = [
    { link: "agent://workspace/foreign/session/parent/message/23?leafEntryId=elsewhere", purpose: "External" },
    { link: "agent://workspace/old/session/other", purpose: "Other session" },
    { link: "agent://workspace/old", purpose: "Workspace" },
  ];
  const task = {
    state: "completed", sessionId: "child", sessionLink: "agent://workspace/old/session/child",
    resultLink: "pi-ark://workspace/old/session/child/message/42?leafEntryId=result-pin", resultLeafEntryId: "result-pin",
    task: `Read ${parentLink}`, result: parentLink, references: [local, ...other],
  };
  const run = await loadRun({ parentLink, parentLeafEntryId: "parent-pin", tasks: [task] });
  const movedParent = "agent://workspace/moved/session/parent/message/mabc123?leafEntryId=parent-pin";
  assert.equal(run.parentLink, movedParent);
  assert.equal(run.parentLeafEntryId, "parent-pin");
  assert.deepEqual(run.tasks, [{
    ...task, sessionLink: "agent://workspace/moved/session/child",
    resultLink: "agent://workspace/moved/session/child/message/42?leafEntryId=result-pin",
    references: [{ ...local, link: movedParent }, ...other],
  }]);
});

test("a mismatched parent cannot establish reference locality; each task link checks its own session", async () => {
  const parentLink = "agent://workspace/old/session/other";
  const task = {
    state: "completed", sessionId: "child", sessionLink: parentLink,
    resultLink: "agent://workspace/old/session/child/message/m000001",
    references: [{ link: "agent://workspace/old/session/parent", purpose: "Unknown locality" }],
  };
  const run = await loadRun({ parentLink, tasks: [task] });
  assert.equal(run.parentLink, parentLink);
  assert.deepEqual(run.tasks, [{ ...task, resultLink: "agent://workspace/moved/session/child/message/m000001" }]);
});

test("legacy missing or malformed link fields remain readable", async () => {
  const tasks = [
    { state: "failed", sessionId: "a" },
    { state: "failed", sessionId: "b", sessionLink: null, resultLink: 42, references: {} },
    { state: "failed", sessionId: "c", sessionLink: "invalid", resultLink: "agent://workspace/old/session/a/message/1", references: [null, {}, { link: 42 }] },
  ];
  const run = await loadRun({ parentLink: "agent://workspace/old/session/parent?leafEntryId=branch", tasks });
  assert.equal(run.parentLink, "agent://workspace/moved/session/parent?leafEntryId=branch");
  assert.deepEqual(run.tasks, tasks);
  const missing = await loadRun({ tasks: [{ state: "failed", sessionLink: "agent://workspace/old" }] });
  assert.equal(missing.parentLink, undefined);
  assert.equal(missing.tasks[0].sessionLink, "agent://workspace/old");
});
