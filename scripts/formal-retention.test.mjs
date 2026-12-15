import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { archiveCandidate, formalPaths, pruneFormal } from "./formal-retention.mjs";
import { releaseArchiveNames } from "./release-candidate.mjs";

const scripts = dirname(fileURLToPath(import.meta.url));
const repo = dirname(scripts);
const stamp = new Date().toISOString();
const day = join(dirname(repo), ".onetime", stamp.slice(0, 10));
mkdirSync(day, { recursive: true });
const suite = mkdtempSync(join(day, `${stamp.slice(11, 19).replaceAll(":", "")}-formal-retention-`));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trimEnd();
const head = git(repo, "rev-parse", "HEAD");

function fixture() {
  const workspace = mkdtempSync(join(suite, "workspace-"));
  const app = join(workspace, "app");
  git(workspace, "init", "--quiet", app);
  // Reuse the existing object database for sparse fixtures. All refs, indexes
  // and worktree registrations belong to the isolated repository.
  const objects = git(repo, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  writeFileSync(join(app, ".git", "objects", "info", "alternates"), `${objects}\n`);
  function job(n, { worktree = false, ...fields } = {}) {
    const version = `1.0.${n}`;
    const paths = formalPaths(workspace, version);
    mkdirSync(paths.temporary, { recursive: true });
    const state = {
      schemaVersion: 1, workspace, version, repository: "test/repo", workflow: "release-agent.yml",
      candidate: paths.candidate, branch: `release/${version}`, tag: `service-${version}`,
      sourceCommit: head, releaseCommit: head, phase: "published", publishedAt: new Date(2026, 0, n).toISOString(), ...fields,
    };
    writeFileSync(paths.statePath, JSON.stringify(state));
    if (worktree) {
      git(app, "worktree", "add", "--no-checkout", "-b", state.branch, paths.candidate, head);
      git(paths.candidate, "sparse-checkout", "set", "--no-cone", "/AGENTS.md");
      git(paths.candidate, "read-tree", "-mu", "HEAD");
      assert.equal(git(paths.candidate, "status", "--porcelain"), "");
    }
    return { ...paths, state };
  }
  return { workspace, app, job };
}

test("dry-run and real retention agree; moving the entire job preserves its Git registration", () => {
  const { workspace, app, job } = fixture();
  const old = job(1, { worktree: true });
  writeFileSync(join(old.temporary, "note"), "keep");
  const prior = job(2);
  const latest = job(3);
  const before = git(app, "worktree", "list", "--porcelain");
  const dry = pruneFormal(workspace, { dryRun: true });
  assert.deepEqual(dry.planned, [old.version], JSON.stringify(dry));
  assert.deepEqual(dry.moved, []);
  assert.equal(git(app, "worktree", "list", "--porcelain"), before);
  assert.equal(existsSync(join(workspace, ".recycle_bin")), false);
  assert.deepEqual(pruneFormal(workspace, { protect: [old.candidate] }).planned, []);
  const report = pruneFormal(workspace);
  assert.deepEqual(report.planned, dry.planned, JSON.stringify(report));
  const [{ destination }] = report.moved;
  assert.equal(dirname(dirname(destination)), join(workspace, ".recycle_bin"));
  assert.equal(existsSync(old.directory), false);
  assert.equal(existsSync(prior.directory) && existsSync(latest.directory), true);
  assert.equal(readFileSync(join(destination, "tmp", "note"), "utf8"), "keep");
  assert.deepEqual(JSON.parse(readFileSync(join(destination, "state.json"))), old.state);
  assert.equal(existsSync(join(destination, "command.lock")), false);
  const candidate = join(destination, "candidate");
  assert.equal(git(candidate, "rev-parse", "HEAD"), head);
  assert.equal(git(candidate, "status", "--porcelain"), "");
  const listing = git(app, "worktree", "list", "--porcelain");
  assert.ok(listing.includes(realpathSync(candidate).replaceAll("\\", "/")), listing);
  assert.ok(!listing.includes("prunable"));
  assert.deepEqual(pruneFormal(workspace).moved, []);
});

test("keeps command locks, Git locks, dirty worktrees, pending jobs, malformed states and links", () => {
  const { workspace, app, job } = fixture();
  const locked = job(1);
  writeFileSync(locked.lockPath, String(process.pid));
  const gitLocked = job(2, { worktree: true });
  git(app, "worktree", "lock", gitLocked.candidate);
  const dirty = job(3, { worktree: true });
  writeFileSync(join(dirty.candidate, "local.txt"), "work");
  job(4, { phase: "tagged" });
  job(5, { phase: "prepared" });
  job(6, { candidate: workspace });
  writeFileSync(job(7).statePath, "{");
  const outside = join(workspace, "outside");
  mkdirSync(outside);
  const linked = job(8);
  symlinkSync(outside, linked.candidate, "junction");
  symlinkSync(outside, join(dirname(linked.directory), "1.0.9"), "junction");
  job(10);
  job(11);
  const report = pruneFormal(workspace);
  assert.deepEqual(report.moved, [], JSON.stringify(report));
  assert.equal(report.skipped.length, 9, JSON.stringify(report));
  assert.equal(readFileSync(locked.lockPath, "utf8"), String(process.pid));
  assert.equal(readFileSync(join(dirty.candidate, "local.txt"), "utf8"), "work");
  assert.equal(realpathSync(linked.candidate), outside);
  assert.equal(readdirSync(dirname(locked.directory)).length, 11);
  assert.throws(() => archiveCandidate(dirty, dirty.state), /local changes/);
});

test("retention refuses linked release and recycle directories", () => {
  const { workspace, job } = fixture();
  const old = job(1);
  job(2);
  job(3);
  const outside = mkdtempSync(join(suite, "outside-"));
  symlinkSync(outside, join(workspace, ".recycle_bin"), "junction");
  assert.throws(() => pruneFormal(workspace), /without links/);
  assert.deepEqual(readdirSync(outside), []);
  symlinkSync(join(workspace, "release"), join(outside, "release"), "junction");
  assert.throws(() => pruneFormal(outside), /without links/);
  assert.ok(existsSync(old.directory));
});

test("clean refresh saves the previous checkout and frees its branch in the fixture repository", () => {
  const { workspace, app, job } = fixture();
  const previous = job(1, { worktree: true, phase: "prepared" });
  archiveCandidate(previous, previous.state);
  assert.equal(existsSync(previous.candidate), false);
  const recycle = join(workspace, ".recycle_bin");
  const archived = join(recycle, readdirSync(recycle)[0], `candidate-${previous.version}`);
  assert.equal(git(archived, "rev-parse", "HEAD"), head);
  assert.equal(git(archived, "branch", "--show-current"), "");
  assert.equal(git(app, "rev-parse", previous.state.branch), head);
});

test("successful status counts a tag only after the release assets are complete", async (t) => {
  const { workspace, job } = fixture();
  const old = job(1);
  job(2);
  const { version, statePath, state } = job(3, { phase: "tagged", publishedAt: undefined });
  const saved = process.env.ARKCODE_RELEASE_WORKSPACE;
  process.env.ARKCODE_RELEASE_WORKSPACE = workspace;
  t.after(() => {
    if (saved === undefined) delete process.env.ARKCODE_RELEASE_WORKSPACE;
    else process.env.ARKCODE_RELEASE_WORKSPACE = saved;
  });
  const originalExec = childProcess.execFile;
  childProcess.execFile = (file, args, options, callback) => {
    assert.equal(file, "git");
    switch (args[0]) {
      case "show": return callback(null, { stdout: JSON.stringify({ version, packages: { "packages/agent-service": { version }, "packages/agents-web": { version } } }) });
      case "diff": return callback(null, { stdout: "" });
      case "ls-remote": return callback(null, { stdout: `${head}\trefs/tags/${state.tag}` });
      default: throw new Error(`Unexpected command: ${args.join(" ")}`);
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = originalExec;
    syncBuiltinESMExports();
  });
  const release = { tag_name: state.tag, prerelease: false, body: "Notes", assets: [] };
  t.mock.method(globalThis, "fetch", async (url) => Response.json(url.includes("/actions/") ? { workflow_runs: [] } : release));
  const { main } = await import("./release-process.mjs?mock-status");
  const args = ["status", "--version", version, "--repository", state.repository];
  assert.equal((await main(args)).done, false);
  assert.equal(JSON.parse(readFileSync(statePath)).phase, "tagged");
  assert.ok(existsSync(old.directory));
  release.assets = [...releaseArchiveNames(version), "SHA256SUMS"].map((name) => ({ name, size: 1 }));
  assert.equal((await main(args)).success, true);
  assert.equal(JSON.parse(readFileSync(statePath)).phase, "published");
  assert.equal(existsSync(old.directory), false);
});

test("failed status runs retention in the selected workspace and preserves unknown jobs", () => {
  const { workspace, job } = fixture();
  const obsolete = job(1);
  job(2);
  job(3);
  const unknown = formalPaths(workspace, "1.0.4");
  mkdirSync(unknown.directory);
  const failed = formalPaths(workspace, "1.0.5");
  assert.throws(() => execFileSync(process.execPath, [resolve(scripts, "release-process.mjs"), "status", "--version", failed.version], {
    cwd: workspace, env: { ...process.env, ARKCODE_RELEASE_WORKSPACE: workspace }, encoding: "utf8", stdio: "pipe",
  }), /is not prepared/);
  assert.equal(existsSync(obsolete.directory), false);
  assert.equal(existsSync(unknown.directory), true);
  assert.equal(existsSync(failed.directory), false);
  assert.equal(existsSync(join(workspace, "data")), false);
});
