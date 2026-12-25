// After the service build, run from app/: node --test packages/agent-service/scripts/home-path.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { resolveFileLinks } from "../dist/file-links.js";
import { expandHomePath } from "../dist/home-path.js";
import { resolveTerminalShell } from "../dist/terminal-shells.js";
import { WorkspaceService } from "../dist/workspaces.js";

test("expandHomePath applies the POSIX and Windows rules", () => {
  assert.equal(expandHomePath("~", "/home/user", false), "/home/user");
  assert.equal(expandHomePath("~/a/b", "/home/user", false), "/home/user/a/b");
  assert.equal(expandHomePath("~/", "/home/user", false), "/home/user/");
  assert.equal(expandHomePath("~", "/home/user/", false), "/home/user");
  assert.equal(expandHomePath("~", "/", false), "/");
  assert.equal(expandHomePath("~/", "/", false), "/");
  assert.equal(expandHomePath("~/a/b", "/", false), "/a/b");
  assert.equal(expandHomePath("~", "C:\\Users\\user", true), "C:\\Users\\user");
  assert.equal(expandHomePath("~\\a\\b", "C:\\Users\\user", true), "C:\\Users\\user\\a\\b");
  assert.equal(expandHomePath("~/a/b", "C:\\Users\\user", true), "C:\\Users\\user\\a\\b");
  assert.equal(expandHomePath("~/", "C:\\Users\\user", true), "C:\\Users\\user\\");
  assert.equal(expandHomePath("~user/x", "/home/user", false), "~user/x");
  assert.equal(expandHomePath("~file.txt", "/home/user", false), "~file.txt");
  assert.equal(expandHomePath("~\\a", "/home/user", false), "~\\a");
  assert.equal(expandHomePath("~/a", "", false), "~/a");
  assert.equal(expandHomePath("", "/home/user", false), "");
  assert.equal(expandHomePath("/a/b", "/home/user", false), "/a/b");
});

test("suggestDirectories expands a home path and rejects a tilde user path", async () => {
  const service = new WorkspaceService([], {});
  const result = await service.suggestDirectories("~");
  assert.equal(result.basePath, await realpath(homedir()));
  await assert.rejects(service.suggestDirectories("~user/none"), { message: "Directory path must be absolute" });
});

test("add stores the expanded home path", async () => {
  const temp = await mkdtemp(join(homedir(), ".arkcode-home-path-test-"));
  try {
    const service = new WorkspaceService([], {});
    const workspace = await service.add({ path: "~/" + basename(temp) });
    assert.equal(workspace.path, await realpath(temp));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("resolveTerminalShell expands a custom executable home path", () => {
  let seen = "";
  const resolved = resolveTerminalShell(
    { shell: "custom", executable: "~/my-shell.exe", args: [], env: {} },
    { executable: (candidate) => { seen = candidate; return true; } },
  );
  assert.equal(seen, join(homedir(), "my-shell.exe"));
  assert.equal(resolved.executable, join(homedir(), "my-shell.exe"));
});

test("resolveFileLinks expands a home path and keeps the input spelling", async () => {
  const temp = await mkdtemp(join(homedir(), ".arkcode-file-link-test-"));
  try {
    const file = "note.txt";
    await writeFile(join(temp, file), "hello");
    const workspaces = new WorkspaceService([{ id: "w", name: "w", path: temp }]);
    const { links } = await resolveFileLinks(workspaces, "w", { paths: ["~/" + basename(temp) + "/" + file] });
    assert.equal(links.length, 1);
    assert.equal(links[0].input, "~/" + basename(temp) + "/" + file);
    assert.equal(links[0].path, file);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
