// After the service build, run from app/: node --test packages/agent-service/scripts/workspace-portability.test.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureWorkspaceState } from "../dist/config.js";
import { WorkspaceService } from "../dist/workspaces.js";

async function testDirectory() {
  const now = new Date().toISOString();
  const directory = join(fileURLToPath(new URL("../../../../.onetime/", import.meta.url)), now.slice(0, 10));
  await mkdir(directory, { recursive: true });
  return mkdtemp(join(await realpath(directory), `${now.slice(11, 19).replaceAll(":", "")}-workspace-move-`));
}

function marker(path) {
  return join(path, ".arkcode", "workspace.json");
}

test("a legacy workspace keeps its registration across a directory move and service restart", async () => {
  const directory = await testDirectory();
  const original = { id: "legacy-id", name: "Custom name", memoryStoreId: randomUUID(), path: join(directory, "original") };
  await mkdir(original.path);
  const sessions = await ensureWorkspaceState(original);
  await writeFile(join(sessions, "note.txt"), "existing state");

  const service = new WorkspaceService([{ ...original }]);
  assert.equal(await service.initializeIdentities(assert.fail), true);
  const identity = JSON.parse(await readFile(marker(original.path), "utf8"));
  assert.equal(identity.id, original.id);
  assert.ok(identity.key);
  assert.deepEqual(service.registrationKeys(), { [original.id]: identity.key });
  assert.deepEqual(service.list(), [original]);

  const registry = join(directory, "registry.json");
  await writeFile(registry, JSON.stringify({ workspaces: service.list(), workspaceKeys: service.registrationKeys() }));
  const destination = join(directory, "moved");
  await rename(original.path, destination);

  const saved = JSON.parse(await readFile(registry, "utf8"));
  const restarted = new WorkspaceService(saved.workspaces, saved.workspaceKeys);
  assert.equal(await restarted.initializeIdentities(assert.fail), false);
  const previous = restarted.get(original.id);
  await assert.rejects(ensureWorkspaceState(previous), { code: "ENOENT" });
  await assert.rejects(stat(original.path), { code: "ENOENT" });

  const relocations = [];
  const moved = await restarted.add({ path: destination }, async (workspace) => {
    assert.equal(restarted.get(original.id), previous);
    relocations.push({ ...workspace });
  });
  assert.deepEqual(relocations, [original]);
  assert.deepEqual(moved, { ...original, path: destination });
  assert.deepEqual(restarted.list(), [moved]);
  assert.deepEqual(restarted.registrationKeys(), { [original.id]: identity.key });
  assert.equal(await readFile(join(await ensureWorkspaceState(moved), "note.txt"), "utf8"), "existing state");
  await assert.rejects(stat(original.path), { code: "ENOENT" });
});

test("a copy cannot replace a present workspace or claim a missing workspace with a different key", async () => {
  const directory = await testDirectory();
  const path = join(directory, "original");
  const copy = join(directory, "copy");
  await mkdir(path);
  const service = new WorkspaceService([]);
  const original = await service.add({ path });
  const keys = service.registrationKeys();
  await cp(path, copy, { recursive: true });
  await assert.rejects(service.add({ path: copy }, assert.fail), { statusCode: 409 });
  assert.deepEqual(service.list(), [original]);

  await rename(path, join(directory, "moved"));
  await writeFile(marker(copy), JSON.stringify({ id: original.id, key: randomUUID() }));
  await assert.rejects(service.add({ path: copy }, assert.fail), { statusCode: 409 });
  assert.deepEqual(service.list(), [original]);
  assert.deepEqual(service.registrationKeys(), keys);
});

test("detaching clears the registration and re-adding recovers the identity from disk", async () => {
  const directory = await testDirectory();
  const path = join(directory, "project");
  await mkdir(path);
  const service = new WorkspaceService([]);
  const original = await service.add({ path });
  const { id, key } = JSON.parse(await readFile(marker(path), "utf8"));
  assert.deepEqual(original, { id, name: "project", path });
  service.remove(id);
  assert.deepEqual(service.list(), []);
  assert.deepEqual(service.registrationKeys(), {});

  const restarted = new WorkspaceService(service.list(), service.registrationKeys());
  const added = await restarted.add({ path }, assert.fail);
  assert.deepEqual(added, original);
  assert.deepEqual(restarted.registrationKeys(), { [id]: key });
});

test("a missing legacy directory does not block unrelated registrations", async () => {
  const directory = await testDirectory();
  const missing = { id: "legacy-id", name: "Missing", path: join(directory, "missing") };
  const service = new WorkspaceService([missing]);
  assert.equal(await service.initializeIdentities(assert.fail), false);
  assert.deepEqual(service.registrationKeys(), {});

  const path = join(directory, "unrelated");
  await mkdir(path);
  const added = await service.add({ path }, assert.fail);
  assert.notEqual(added.id, missing.id);
  assert.deepEqual(service.list(), [missing, added]);
  assert.deepEqual(Object.keys(service.registrationKeys()), [added.id]);
  await assert.rejects(stat(missing.path), { code: "ENOENT" });
});
