import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVICE_TAG_PREFIX } from "./release-candidate.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });

function directory(base, ...names) {
  let path = base;
  for (const name of ["", ...names]) {
    path = join(path, name);
    const entry = stat(path);
    if (entry && !entry.isDirectory()) throw new Error(`Expected a directory without links: ${path}`);
  }
  return path;
}

function processDirectory(workspace) {
  return directory(workspace, "release", "stable", "service", "process");
}

export function formalPaths(workspace, version) {
  if (!versionPattern.test(version)) throw new Error(`Invalid formal version: ${version}`);
  const job = directory(processDirectory(workspace), version);
  const paths = {
    workspace, version, directory: job,
    candidate: directory(job, "candidate"),
    temporary: directory(job, "tmp"),
    statePath: join(job, "state.json"),
    lockPath: join(job, "command.lock"),
    failurePath: join(job, "failed.json"),
  };
  for (const path of [paths.statePath, paths.lockPath, paths.failurePath, join(paths.candidate, ".git")]) {
    const entry = stat(path);
    if (entry && !entry.isFile()) throw new Error(`Expected a regular file: ${path}`);
  }
  return paths;
}

export function formalBatch(workspace) {
  const recycle = directory(workspace, ".recycle_bin");
  mkdirSync(recycle, { recursive: true });
  return mkdtempSync(join(recycle, `formal-${Date.now()}-`));
}

function checkTree(path) {
  for (const item of readdirSync(path, { withFileTypes: true })) {
    if (item.isDirectory()) checkTree(join(path, item.name));
    else if (!item.isFile()) throw new Error(`Link or special file: ${join(path, item.name)}`);
  }
}

function git(cwd, ...args) {
  return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000,
  }).trimEnd();
}

function candidateRepository(paths, state) {
  const { workspace, candidate } = paths;
  const gitFile = join(candidate, ".git");
  const pointer = readFileSync(gitFile, "utf8").trim().match(/^gitdir: (.+)$/);
  if (!pointer) throw new Error(`Invalid worktree pointer: ${gitFile}`);
  const admin = resolve(candidate, pointer[1]);
  const common = dirname(dirname(admin));
  const source = [join(workspace, "app"), repo].find((path) => !relative(join(path, ".git"), common));
  if (!source || relative(directory(source, ".git", "worktrees"), dirname(admin)) || !stat(admin)?.isDirectory()) {
    throw new Error(`Unknown worktree registration: ${admin}`);
  }
  const backlink = join(admin, "gitdir");
  if (!stat(backlink)?.isFile() || relative(resolve(admin, readFileSync(backlink, "utf8").trim()), gitFile)) {
    throw new Error(`Invalid worktree backlink: ${admin}`);
  }
  const record = git(source, "worktree", "list", "--porcelain", "-z").split("\0\0")
    .map((entry) => entry.split("\0"))
    .find(([line]) => line.startsWith("worktree ") && !relative(line.slice(9), candidate));
  if (!record?.includes(`HEAD ${state.releaseCommit}`) || !record.includes(`branch refs/heads/${state.branch}`) ||
      record.some((line) => /^(locked|prunable)\b/.test(line)) || stat(join(admin, "index.lock"))) {
    throw new Error(`Candidate is locked or differs from its registration: ${candidate}`);
  }
  if (relative(git(candidate, "rev-parse", "--absolute-git-dir"), admin) ||
      git(candidate, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none", "--ignored=matching")) {
    throw new Error(`Candidate has local changes or invalid metadata: ${candidate}`);
  }
  return source;
}

// A refresh replaces the branch tip. Preserve the previous checkout and detach it
// before creating the replacement so Git can reuse the release branch.
export function archiveCandidate(paths, state) {
  if (!stat(paths.candidate)) return;
  if (!state?.releaseCommit) throw new Error(`Inspect the existing candidate: ${paths.candidate}`);
  checkTree(paths.candidate);
  const source = candidateRepository(paths, state);
  const target = join(formalBatch(paths.workspace), `candidate-${paths.version}`);
  git(source, "worktree", "move", paths.candidate, target);
  try {
    git(target, "switch", "--detach", state.releaseCommit);
  } catch (error) {
    git(source, "worktree", "move", target, paths.candidate);
    throw error;
  }
}

function readJob(paths) {
  const { version, workspace, statePath, failurePath, candidate } = paths;
  if (!stat(statePath)) {
    if (stat(candidate) || !stat(failurePath)) throw new Error("Missing release state");
    const failed = JSON.parse(readFileSync(failurePath, "utf8"));
    if (failed?.schemaVersion !== 1 || failed.version !== version || failed.workspace !== workspace || failed.phase !== "failed") {
      throw new Error("Invalid failure marker");
    }
    return failed;
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  if (state?.schemaVersion !== 1 || state.version !== version || state.workspace !== workspace || state.candidate !== candidate ||
      state.branch !== `release/${version}` || state.tag !== `${SERVICE_TAG_PREFIX}${version}` ||
      ![state.repository, state.workflow, state.sourceCommit, state.releaseCommit].every((value) => typeof value === "string") ||
      !/^[\w.-]+\/[\w.-]+$/.test(state.repository) || !/^[\w.-]+\.ya?ml$/.test(state.workflow) ||
      !commitPattern.test(state.sourceCommit) || !commitPattern.test(state.releaseCommit)) throw new Error("Invalid release metadata");
  if (state.phase !== "published") throw new Error("Publication pending");
  if (typeof state.publishedAt !== "string" || !Number.isFinite(Date.parse(state.publishedAt))) throw new Error("Invalid publication time");
  return state;
}

function checkJob(paths, state) {
  const allowed = new Set(["command.lock", "tmp", "failed.json", "candidate", "state.json"]);
  if (readdirSync(paths.directory).some((name) => !allowed.has(name))) throw new Error("Unexpected job files");
  checkTree(paths.directory);
  if (state.phase === "published" && stat(paths.candidate)) return candidateRepository(paths, state);
}

// Move the registration with Git before renaming its parent. A repository-wide
// worktree repair could also rewrite unrelated checkouts.
function recycle(paths, state, batch) {
  const { directory: job, lockPath, candidate, version } = paths;
  const target = join(batch, version);
  const staging = join(batch, `${version}-candidate`);
  let lock = lockPath;
  writeFileSync(lock, String(process.pid), { flag: "wx" });
  try {
    const current = readJob(formalPaths(paths.workspace, version));
    if (JSON.stringify(state) !== JSON.stringify(current)) throw new Error("Release state changed");
    const source = checkJob(paths, current);
    if (source) git(source, "worktree", "move", candidate, staging);
    try {
      renameSync(job, target);
      lock = join(target, "command.lock");
      if (source) git(source, "worktree", "move", staging, join(target, "candidate"));
    } catch (error) {
      if (lock !== lockPath) {
        renameSync(target, job);
        lock = lockPath;
      }
      if (source) git(source, "worktree", "move", staging, candidate);
      throw error;
    }
  } finally {
    renameSync(lock, join(batch, `${version}.lock`));
  }
  return target;
}

/** Keep the latest two confirmed publications in addition to all protected jobs. */
export function pruneFormal(workspace, { dryRun = false, protect = [] } = {}) {
  workspace = resolve(workspace);
  const report = { dryRun, planned: [], moved: [], skipped: [] };
  const base = processDirectory(workspace);
  if (!stat(base)) return report;
  directory(workspace, ".recycle_bin");
  const jobs = [];
  for (const version of readdirSync(base).filter((name) => versionPattern.test(name))) {
    try {
      const paths = formalPaths(workspace, version);
      if (stat(paths.lockPath)) throw new Error("Command lock");
      const state = readJob(paths);
      checkJob(paths, state);
      jobs.push({ paths, state });
    } catch (error) {
      report.skipped.push({ version, reason: error.message });
    }
  }
  jobs.sort((a, b) => (Date.parse(b.state.publishedAt) || 0) - (Date.parse(a.state.publishedAt) || 0) ||
    b.paths.version.localeCompare(a.paths.version, "en", { numeric: true }));
  let batch;
  let publications = 0;
  for (const { paths, state } of jobs) {
    const { version } = paths;
    if (state.phase === "published" && ++publications <= 2) continue;
    if (protect.some((item) => {
      const child = relative(paths.directory, resolve(workspace, item));
      return item === version || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`));
    })) {
      report.skipped.push({ version, reason: "Protected" });
      continue;
    }
    try {
      if (!dryRun) {
        batch ||= formalBatch(workspace);
        const destination = recycle(paths, state, batch);
        report.moved.push({ version, destination });
      }
      report.planned.push(version);
    } catch (error) {
      report.skipped.push({ version, reason: error.message });
    }
  }
  return report;
}
