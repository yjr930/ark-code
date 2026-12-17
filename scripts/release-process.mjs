#!/usr/bin/env node
/**
 * Formal release process for the merged agent release of agent-service and agent-web.
 *
 * Commands:
 *   prepare  Creates the release/<version> candidate branch in a git worktree, rewrites the two
 *            agent package versions and the matching lock entries, commits and pushes the branch.
 *   status   Reports the Release Agent workflow run of the candidate (or of the release tag) and
 *            verifies the five uploaded artifacts or the published GitHub Release.
 *   publish  Verifies the candidate run and creates the annotated service-<version> tag.
 *
 * The script uses git and the GitHub REST API only. It does not call the `gh` command. Formal
 * service releases require the Release Agent CI workflow; prerelease builds run locally and do not
 * require CI.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { archiveCandidate, formalBatch, formalPaths, pruneFormal } from "./formal-retention.mjs";
import { AGENT_WORKFLOW, SERVICE_TAG_PREFIX, findVerifiedCandidate, githubJson, githubToken, releaseArchiveNames } from "./release-candidate.mjs";

const exec = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultRepository = "yjr930/ark-code";
const stableVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sourceVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-dev\.(?:0|[1-9]\d*))?$/;
const commitPattern = /^[a-f0-9]{40,64}$/;
const servicePackage = "packages/agent-service/package.json";
const webPackage = "packages/agents-web/package.json";
const lockFile = "package-lock.json";
const serviceWorkspace = "packages/agent-service";
const webWorkspace = "packages/agents-web";
const versionFiles = [servicePackage, webPackage, lockFile];

const help = `Ark Code agent release process

Usage:
  npm run release:prepare -- --version <version> [--source <ref>] [--refresh] [--dry-run]
  npm run release:status -- --version <version> [--watch] [--interval <seconds>]
  npm run release:publish -- --version <version> [--watch] [--interval <seconds>]

Options:
  --version <version>    Formal SemVer version: the next MINOR of the source version with PATCH 0,
                        for example 0.8.2 -> 0.9.0, or the next MAJOR when the operator asks for
                        a major release
  --source <ref>         Source commit for prepare; defaults to HEAD
  --refresh              Rebuild the candidate commit from --source and replace the branch
  --dry-run              Prepare the candidate locally without pushing or checking the remote tag
  --watch                Poll until the workflow run or the release assets are complete
  --interval <seconds>   Polling interval; defaults to 180 without a token and 30 with a token
  --repository <owner/repo>
  --workflow <file>
  --help

Candidate worktrees and state live in <workspace>/release/stable/service/process/<version>.
Set ARKCODE_RELEASE_WORKSPACE to override the workspace.
The GitHub API reads GH_TOKEN, GITHUB_TOKEN or <ARKCODE_HOME>/credentials/github-token in that order; git push uses the existing git configuration.
Formal service releases require the Release Agent CI workflow; prerelease builds run locally and do not require CI.
`;

const rawToken = githubToken();
let temporaryDirectory;
let repository = defaultRepository;
let workflow = AGENT_WORKFLOW;

function log(message) {
  console.log(message);
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv[0] === "help") return { help: true };
  const [command, ...args] = argv;
  if (!["prepare", "status", "publish"].includes(command)) throw new Error("Choose prepare, status or publish; use --help for the usage.");
  const options = { command, interval: rawToken ? 30 : 180, repository: defaultRepository, workflow: AGENT_WORKFLOW };
  const names = { "--version": "version", "--source": "source", "--interval": "interval", "--repository": "repository", "--workflow": "workflow" };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (seen.has(name)) throw new Error(`Duplicate argument: ${name}`);
    seen.add(name);
    if (name === "--watch" || name === "--refresh" || name === "--dry-run") {
      options[name.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = true;
      continue;
    }
    const key = names[name];
    if (!key) throw new Error(`Unknown argument: ${name}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
    options[key] = value;
    index += 1;
  }
  if (!stableVersionPattern.test(options.version || "")) throw new Error("Pass a stable SemVer version through --version, for example 0.5.0.");
  if (command !== "prepare" && (options.source || options.refresh || options.dryRun)) throw new Error("--source, --refresh and --dry-run belong to prepare.");
  if (command === "prepare" && options.watch) throw new Error("Use status --watch to follow the candidate workflow run.");
  if (options.refresh && !options.source) throw new Error("--refresh also needs --source <ref> for the new source commit.");
  if (command === "prepare" && seen.has("--interval")) throw new Error("--interval belongs to status and publish.");
  options.interval = Number(options.interval);
  if (!Number.isFinite(options.interval) || options.interval <= 0) throw new Error("--interval must be a positive number of seconds.");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(options.repository)) throw new Error("--repository must be owner/repo.");
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(options.workflow)) throw new Error("--workflow must be a workflow file name.");
  return options;
}

function releaseWorkspace() {
  return resolve(process.env.ARKCODE_RELEASE_WORKSPACE || join(repo, ".."));
}

function releasePaths(version) {
  return formalPaths(releaseWorkspace(), version);
}

function gitOptions(cwd) {
  const temporary = temporaryDirectory ? { TMPDIR: temporaryDirectory, TMP: temporaryDirectory, TEMP: temporaryDirectory } : {};
  return { cwd, encoding: "utf8", timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...temporary } };
}

async function git(args, cwd = repo) {
  const result = await exec("git", args, gitOptions(cwd));
  return result.stdout.trimEnd();
}

async function optionalGit(args, cwd = repo) {
  try {
    return await git(args, cwd);
  } catch (error) {
    if (error.code === 128 || error.code === 1) return undefined;
    throw error;
  }
}

async function localRef(ref) {
  return optionalGit(["rev-parse", "--verify", `${ref}^{commit}`]);
}

async function remoteRef(ref) {
  const output = await git(["ls-remote", "origin", ref, `${ref}^{}`]);
  const refs = new Map(output.split("\n").filter(Boolean).map((line) => {
    const [sha, name] = line.split(/\s+/);
    return [name, sha];
  }));
  return refs.get(`${ref}^{}`) || refs.get(ref);
}

async function jsonAt(commit, file) {
  return JSON.parse(await git(["show", `${commit}:${file}`]));
}

function versionedPackage(original, version) {
  const value = structuredClone(original);
  value.version = version;
  return value;
}

function versionedLock(original, version) {
  const value = structuredClone(original);
  for (const workspace of [serviceWorkspace, webWorkspace]) {
    if (!value.packages?.[workspace]) throw new Error(`${lockFile} has no workspace entry: ${workspace}`);
    value.packages[workspace].version = version;
  }
  return value;
}

/**
 * Validates the requested formal service release version against a source version. A formal
 * service release increments MINOR with PATCH 0, or increments MAJOR when the operator explicitly
 * requests a major release.
 */
export function validateServiceReleaseVersion(sourceVersion, requestedVersion) {
  const match = sourceVersionPattern.exec(sourceVersion || "");
  if (!match) throw new Error(`The source version ${sourceVersion} must be plain SemVer or the legacy -dev.<n> form.`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const nextMinor = `${major}.${minor + 1}.0`;
  const nextMajor = `${major + 1}.0.0`;
  if (requestedVersion !== nextMinor && requestedVersion !== nextMajor) {
    throw new Error(`The requested release version ${requestedVersion} must be the next MINOR ${nextMinor} or the next MAJOR ${nextMajor} of the source version ${sourceVersion}.`);
  }
  return requestedVersion;
}

async function assertSourceVersions(commit, version) {
  const currentVersions = [];
  for (const [file, expectedName] of [[servicePackage, "@arkcode/agent-service"], [webPackage, "@arkcode/agents-web"]]) {
    const manifest = await jsonAt(commit, file);
    if (manifest.name !== expectedName) throw new Error(`${file} at ${commit} is not ${expectedName}.`);
    const current = manifest.version;
    if (!sourceVersionPattern.test(current || "")) throw new Error(`${file} at ${commit} has version ${current}; a service release source needs plain SemVer or the legacy -dev.<n> suffix.`);
    currentVersions.push({ file, current });
  }
  if (currentVersions[0].current !== currentVersions[1].current) {
    throw new Error(`The agent packages at ${commit} do not share one version: ${currentVersions.map((entry) => `${entry.file} ${entry.current}`).join(", ")}. Run node scripts/arkcode-dev/arkcode.mjs prerelease --component service to align them before preparing a release.`);
  }
  validateServiceReleaseVersion(currentVersions[0].current, version);
}

async function assertWorkflow(commit, dryRun) {
  let workflowText;
  try {
    workflowText = await git(["show", `${commit}:.github/workflows/${workflow}`]);
  } catch {
    workflowText = undefined;
  }
  const candidateScript = (await optionalGit(["cat-file", "-e", `${commit}:scripts/release-candidate.mjs`])) !== undefined;
  if (workflowText?.includes("release-candidate.mjs") && candidateScript) return;
  if (dryRun) {
    for (const path of [join(repo, "scripts/release-candidate.mjs"), join(repo, ".github/workflows", workflow)]) {
      if (!existsSync(path)) throw new Error(`The candidate script is missing from ${commit} and from the checkout: ${path}`);
    }
    log(`Warning: source commit ${commit} does not contain the release workflow and scripts/release-candidate.mjs yet. The dry run continues with the local files; commit them before a real prepare.`);
    return;
  }
  throw new Error(`Source commit ${commit} does not contain the release workflow .github/workflows/${workflow} and scripts/release-candidate.mjs. Commit the release pipeline before running prepare.`);
}

async function assertCleanWorktree(dryRun) {
  const status = await git(["status", "--porcelain=v1", "--untracked-files=no"]);
  if (!status) return;
  const files = status.split("\n").filter(Boolean);
  if (dryRun) {
    log(`Warning: the source checkout has tracked changes that the dry run ignores: ${files.join(", ")}`);
    return;
  }
  throw new Error(`The source checkout has uncommitted changes: ${files.join(", ")}. Commit them, then run prepare again.`);
}

async function assertVersions(commit, version) {
  const lock = await jsonAt(commit, lockFile);
  for (const [file, workspace] of [[servicePackage, serviceWorkspace], [webPackage, webWorkspace]]) {
    const manifest = await jsonAt(commit, file);
    if (manifest.version !== version) throw new Error(`${file} at ${commit} has version ${manifest.version}; the release version is ${version}.`);
    if (lock.packages?.[workspace]?.version !== version) throw new Error(`${lockFile} workspace ${workspace} at ${commit} has version ${lock.packages?.[workspace]?.version}; the release version is ${version}.`);
  }
}

async function assertCandidate(commit, sourceCommit, version) {
  await assertVersions(commit, version);
  const files = (await git(["diff", "--name-only", sourceCommit, commit, "--"])).split("\n").filter(Boolean);
  const unexpected = files.filter((file) => !versionFiles.includes(file));
  if (unexpected.length) throw new Error(`The release candidate ${commit} changes files outside the version files: ${unexpected.join(", ")}.`);
  for (const file of files) {
    const original = await jsonAt(sourceCommit, file);
    const expected = file === lockFile ? versionedLock(original, version) : versionedPackage(original, version);
    if (!isDeepStrictEqual(await jsonAt(commit, file), expected)) throw new Error(`The release candidate ${commit} changes ${file} beyond its version entry.`);
  }
}

async function readState(paths) {
  let text;
  try {
    text = await readFile(paths.statePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch (error) {
    throw new Error(`Cannot parse the release state ${paths.statePath}: ${error.message}`, { cause: error });
  }
  if (state?.schemaVersion !== 1 || state.version !== paths.version || state.workspace !== paths.workspace || state.branch !== `release/${state.version}` || state.tag !== `${SERVICE_TAG_PREFIX}${state.version}` || state.candidate !== paths.candidate || typeof state.repository !== "string" || typeof state.workflow !== "string") throw new Error(`The release state needs attention: ${paths.statePath}`);
  if (state.releaseCommit !== undefined && !commitPattern.test(state.releaseCommit)) throw new Error(`The release state has no valid candidate commit: ${paths.statePath}`);
  if (state.sourceCommit !== undefined && !commitPattern.test(state.sourceCommit)) throw new Error(`The release state has no valid source commit: ${paths.statePath}`);
  return state;
}

async function saveState(state, paths) {
  await mkdir(paths.directory, { recursive: true });
  const temporary = `${paths.statePath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`);
  await rename(temporary, paths.statePath);
}

async function withLock(paths, action) {
  const lockBatch = formalBatch(paths.workspace);
  const created = await mkdir(paths.directory, { recursive: true });
  let handle;
  try {
    handle = await open(paths.lockPath, "wx");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(await readFile(paths.lockPath, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Inspect the release lock: ${paths.lockPath}`);
    try {
      process.kill(pid, 0);
      throw new Error(`Another release operation is still running with process ${pid}.`);
    } catch (check) {
      if (check.code !== "ESRCH") throw check;
    }
    await rename(paths.lockPath, join(lockBatch, `${paths.version}.stale.lock`));
    handle = await open(paths.lockPath, "wx");
  }
  try {
    await handle.writeFile(String(process.pid));
    await mkdir(paths.temporary, { recursive: true });
    return await action();
  } catch (error) {
    if (created && !existsSync(paths.statePath) && !existsSync(paths.candidate)) {
      const failed = { schemaVersion: 1, version: paths.version, workspace: paths.workspace, phase: "failed" };
      await writeFile(paths.failurePath, JSON.stringify(failed), { flag: "wx" }).catch((markerError) => {
        if (markerError.code !== "EEXIST") console.warn(`Cannot mark failed release: ${markerError.message}`);
      });
    }
    throw error;
  } finally {
    await handle.close();
    await rename(paths.lockPath, join(lockBatch, `${paths.version}.lock`));
  }
}

async function resolveRef(ref) {
  if (ref.startsWith("-")) throw new Error("--source needs a valid git ref.");
  const commit = await optionalGit(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!commit) throw new Error(`Cannot resolve the git ref: ${ref}`);
  if (!commitPattern.test(commit)) throw new Error("--source must resolve to a commit.");
  return commit;
}

async function ensureCandidateWorktree(paths, branch, headCommit, { create, refresh } = {}) {
  if (existsSync(paths.candidate)) {
    if (existsSync(join(paths.candidate, ".git"))) {
      const current = await git(["rev-parse", "HEAD"], paths.candidate);
      const currentBranch = await optionalGit(["symbolic-ref", "--short", "HEAD"], paths.candidate);
      if (current !== headCommit || (currentBranch && currentBranch !== branch)) throw new Error(`Inspect the release worktree ${paths.candidate}; expected ${branch} at ${headCommit}.`);
      return;
    }
    throw new Error(`Inspect the existing candidate directory: ${paths.candidate}`);
  }
  if (create) await git(["worktree", "add", refresh ? "-B" : "-b", branch, paths.candidate, headCommit]);
  else await git(["worktree", "add", paths.candidate, branch]);
}

async function pushCandidate(paths, branch, commit, { refresh = false } = {}) {
  const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
  const remote = await remoteRef(`refs/heads/${branch}`);
  if (!remote) {
    await git(["push", "--set-upstream", "origin", refspec], paths.candidate);
    return;
  }
  if (remote === commit) {
    log(`The candidate branch is already on origin/${branch} at ${commit}.`);
    return;
  }
  if (!refresh) throw new Error(`origin/${branch} points to ${remote}; the candidate commit is ${commit}. Inspect the remote branch, then use --refresh --source <ref> to replace it.`);
  await git(["push", `--force-with-lease=refs/heads/${branch}:${remote}`, "origin", refspec], paths.candidate);
}

function showPrepared(state) {
  log(`Release candidate: ${state.version}\nSource commit: ${state.sourceCommit}\nCandidate commit: ${state.releaseCommit}\nWorktree: ${state.candidate}\nBranch: https://github.com/${state.repository}/tree/${state.branch}\nNext: npm run release:status -- --version ${state.version} --watch`);
}

async function prepare(options) {
  const paths = releasePaths(options.version);
  temporaryDirectory = paths.temporary;
  repository = options.repository;
  workflow = options.workflow;
  return withLock(paths, async () => {
    const version = options.version;
    const branch = `release/${version}`;
    const tag = `${SERVICE_TAG_PREFIX}${version}`;
    const localTag = await localRef(`refs/tags/${tag}`);
    if (localTag) throw new Error(`The local tag ${tag} already exists at ${localTag}; confirm the existing release before preparing ${version} again.`);
    const remoteTag = options.dryRun ? undefined : await remoteRef(`refs/tags/${tag}`);
    if (remoteTag) throw new Error(`The remote tag ${tag} already exists at ${remoteTag}; the release ${version} is already published.`);

    let state = await readState(paths);
    if (state && (state.repository !== repository || state.workflow !== workflow || state.version !== version)) throw new Error(`The prepared release state does not match ${repository} / ${workflow} / ${version}.`);
    if (!state) {
      const recovered = await localRef(`refs/heads/${branch}`);
      if (recovered) {
        const message = await git(["show", "-s", "--format=%B", recovered]);
        const trailer = /^Ark-Code-Source: ([a-f0-9]{40,64})$/m.exec(message);
        if (!trailer) throw new Error(`The branch ${branch} exists but has no Ark-Code-Source trailer. Remove it before preparing ${version}.`);
        await assertCandidate(recovered, trailer[1], version);
        state = { schemaVersion: 1, version, repository, workflow, tag, branch, workspace: paths.workspace, candidate: paths.candidate, sourceCommit: trailer[1], releaseCommit: recovered, phase: "prepared", source: { type: "recovered" } };
        log(`Recovered the prepared candidate ${recovered} from the branch ${branch}.`);
      }
    }

    const headCommit = await git(["rev-parse", "HEAD^{commit}"]);
    const sourceCommit = options.source ? await resolveRef(options.source) : state?.sourceCommit ?? headCommit;
    if (state?.releaseCommit && sourceCommit !== state.sourceCommit && !options.refresh) {
      throw new Error(`The release ${version} is prepared from ${state.sourceCommit}; the requested source is ${sourceCommit}. Use --refresh --source <ref> to rebuild the candidate.`);
    }
    await assertCleanWorktree(options.dryRun);
    await assertWorkflow(sourceCommit, options.dryRun);
    await assertSourceVersions(sourceCommit, version);

    if (state?.releaseCommit && !options.refresh) {
      await assertCandidate(state.releaseCommit, state.sourceCommit, state.version);
      await ensureCandidateWorktree(paths, branch, state.releaseCommit);
      state.updatedAt = new Date().toISOString();
      await saveState(state, paths);
      if (!options.dryRun) {
        await pushCandidate(paths, branch, state.releaseCommit);
        state.pushedAt ||= new Date().toISOString();
        await saveState(state, paths);
      } else {
        log("Dry run: the candidate branch was not pushed.");
      }
      showPrepared(state);
      return state;
    }
    if (options.refresh && !state?.releaseCommit) throw new Error(`--refresh needs an existing candidate for ${version}; run prepare without --refresh first.`);

    const previousReleaseCommit = state?.releaseCommit;
    if (previousReleaseCommit) {
      log(`Rebuilding the candidate for ${version} from ${sourceCommit}.`);
      const tip = await localRef(`refs/heads/${branch}`);
      if (tip && tip !== previousReleaseCommit) throw new Error(`Inspect the changed branch ${branch} at ${tip}.`);
      archiveCandidate(paths, state);
    }

    await mkdir(paths.directory, { recursive: true });
    await mkdir(paths.temporary, { recursive: true });
    await ensureCandidateWorktree(paths, branch, sourceCommit, { create: true, refresh: Boolean(previousReleaseCommit) });
    for (const file of [servicePackage, webPackage, lockFile]) {
      const original = await jsonAt(sourceCommit, file);
      const value = file === lockFile ? versionedLock(original, version) : versionedPackage(original, version);
      await writeFile(join(paths.candidate, file), `${JSON.stringify(value, null, 2)}\n`);
    }
    await git(["add", "--", ...versionFiles], paths.candidate);
    await git(["commit", "--allow-empty", "-m", `Prepare release ${version}`, "-m", `Ark-Code-Source: ${sourceCommit}`], paths.candidate);
    const releaseCommit = await git(["rev-parse", "HEAD"], paths.candidate);
    await assertCandidate(releaseCommit, sourceCommit, version);

    const now = new Date().toISOString();
    state = {
      schemaVersion: 1,
      version,
      repository,
      workflow,
      tag,
      branch,
      workspace: paths.workspace,
      candidate: paths.candidate,
      sourceCommit,
      source: options.source ? { type: "ref", ref: options.source, sourceCommit } : state?.source ?? { type: "head", commit: headCommit },
      releaseCommit,
      previousReleaseCommit,
      phase: "prepared",
      createdAt: state?.createdAt ?? now,
      updatedAt: now,
    };
    await saveState(state, paths);
    if (options.dryRun) {
      log("Dry run: the candidate branch was not pushed and the remote tag was not checked.");
    } else {
      await pushCandidate(paths, branch, releaseCommit, { refresh: Boolean(previousReleaseCommit) });
      state.pushedAt = new Date().toISOString();
      await saveState(state, paths);
    }
    showPrepared(state);
    return state;
  });
}

async function api(path) {
  return githubJson(path, { repository, token: rawToken });
}

async function pages(path, key) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const data = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const list = key ? data[key] : data;
    if (!Array.isArray(list)) throw new Error(`The GitHub API response has no ${key || "array"}: ${path}`);
    items.push(...list);
    if (list.length < 100) return items;
  }
}

async function reportFailures(jobs) {
  for (const job of jobs.filter((item) => item.conclusion && !["success", "skipped", "neutral"].includes(item.conclusion))) {
    log(`Failed job: ${job.name} ${job.html_url || ""}`);
    if (!job.check_run_url) continue;
    try {
      const annotations = await pages(`${job.check_run_url}/annotations`);
      const shown = annotations.filter((annotation) => annotation.annotation_level === "failure");
      for (const annotation of shown.length ? shown : annotations) log(`${annotation.title || "CI annotation"}\n${annotation.message || annotation.raw_details || ""}`);
      if (!annotations.length) {
        const check = await api(job.check_run_url);
        if (check.output) log([check.output.title, check.output.summary, check.output.text].filter(Boolean).join("\n"));
      }
    } catch (error) {
      log(`Cannot read the failure details: ${error.message}`);
    }
  }
}

async function releaseFor(version) {
  try {
    return await api(`/releases/tags/${SERVICE_TAG_PREFIX}${version}`);
  } catch (error) {
    if (error.status === 404) return undefined;
    throw error;
  }
}

function inspectReleaseState(release, version, tag) {
  const errors = [];
  const pending = [];
  if (release.tag_name !== tag) errors.push(`The release tag is ${release.tag_name}, expected ${tag}.`);
  if (release.prerelease !== false) errors.push("The release must not be a prerelease.");
  if (release.draft === true) pending.push("The release is still a draft.");
  if (!release.body || !release.body.trim()) pending.push("The release notes are not written yet.");
  if (!Array.isArray(release.assets)) {
    errors.push("The release has no asset list.");
    return { errors, pending };
  }
  const expected = [...releaseArchiveNames(version), "SHA256SUMS"];
  const actual = release.assets.map((asset) => asset.name);
  const unexpected = actual.filter((name) => !expected.includes(name));
  if (unexpected.length) errors.push(`The release has unexpected assets: ${unexpected.join(", ")}.`);
  const missing = expected.filter((name) => !actual.includes(name));
  if (missing.length) pending.push(`Missing assets: ${missing.join(", ")}.`);
  for (const asset of release.assets) {
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0) pending.push(`Asset ${asset.name} has no final size yet.`);
  }
  return { errors, pending };
}

async function inspectRelease(state, context = {}) {
  const release = await releaseFor(state.version);
  const url = `https://github.com/${state.repository}/releases/tag/${state.tag}`;
  if (!release) {
    log(`Waiting for the GitHub Release: ${url}`);
    return { ...context, done: false, success: undefined };
  }
  const { errors, pending } = inspectReleaseState(release, state.version, state.tag);
  if (errors.length) {
    log(errors.join("\n"));
    return { ...context, done: true, success: false, release, error: errors.join(" ") };
  }
  if (pending.length) {
    log(`The GitHub Release assets are incomplete: ${pending.join(" ")}\n${release.html_url || url}`);
    return { ...context, done: false, success: undefined, release };
  }
  log(`The GitHub Release is complete: ${release.html_url || url}`);
  return { ...context, done: true, success: true, release };
}

async function inspect(state) {
  const link = `https://github.com/${state.repository}/actions/workflows/${state.workflow}`;
  const remoteTag = await remoteRef(`refs/tags/${state.tag}`);
  if (remoteTag && remoteTag !== state.releaseCommit) throw new Error(`The remote tag ${state.tag} points to ${remoteTag}; the candidate commit is ${state.releaseCommit}. Confirm the existing release.`);
  const formal = Boolean(remoteTag);
  const branch = formal ? state.tag : state.branch;
  const runs = (await pages(`/actions/workflows/${encodeURIComponent(state.workflow)}/runs?head_sha=${encodeURIComponent(state.releaseCommit)}`, "workflow_runs"))
    .filter((run) => run.head_sha === state.releaseCommit && run.event === "push" && run.head_branch === branch)
    .sort((left, right) => Number(right.id) - Number(left.id));
  const run = runs[0];
  if (!run) {
    if (formal) return inspectRelease(state, { formal: true, done: false });
    log(`Waiting for the candidate workflow run: ${link}`);
    return { formal, done: false, success: undefined };
  }
  log(`${formal ? "Formal publish" : "Candidate"} run: ${run.status}${run.conclusion ? ` / ${run.conclusion}` : ""}\n${run.html_url}`);
  const jobs = await pages(`/actions/runs/${run.id}/jobs`, "jobs");
  for (const job of jobs) {
    log(`  ${job.name}: ${job.status}${job.conclusion ? ` / ${job.conclusion}` : ""}`);
    for (const step of job.steps || []) log(`    ${step.name}: ${step.status}${step.conclusion ? ` / ${step.conclusion}` : ""}`);
  }
  if (run.status !== "completed") return { formal, done: false, success: undefined, run, jobs };
  if (run.conclusion !== "success") {
    await reportFailures(jobs);
    return { formal, done: true, success: false, run, jobs };
  }
  if (formal) return inspectRelease(state, { formal: true, done: false, run, jobs });
  const candidate = await findVerifiedCandidate({ repository: state.repository, commit: state.releaseCommit, version: state.version, workflow: state.workflow, token: rawToken });
  log(`Candidate verified: ${candidate.url}\nPublish: npm run release:publish -- --version ${state.version}`);
  return { formal, done: true, success: true, run, jobs, candidate };
}

async function loadPreparedState(paths, options) {
  const state = await readState(paths);
  if (!state?.releaseCommit) throw new Error(`The release candidate for ${options.version} is not prepared. Run release:prepare first.`);
  if (state.repository !== options.repository || state.workflow !== options.workflow) throw new Error(`The prepared release state does not match ${options.repository} / ${options.workflow}.`);
  await mkdir(paths.temporary, { recursive: true });
  await assertCandidate(state.releaseCommit, state.sourceCommit, state.version);
  return state;
}

async function status(options) {
  const paths = releasePaths(options.version);
  temporaryDirectory = paths.temporary;
  repository = options.repository;
  workflow = options.workflow;
  return withLock(paths, async () => {
    const state = await loadPreparedState(paths, options);
    for (;;) {
      const result = await inspect(state);
      if (result.formal && result.done && result.success) await confirmPublication(state, paths);
      if (!options.watch || result.done) return result;
      await sleep(options.interval * 1000);
    }
  });
}

async function confirmPublication(state, paths) {
  if (state.phase === "published") return;
  state.phase = "published";
  state.publishedAt = new Date().toISOString();
  state.updatedAt = state.publishedAt;
  await saveState(state, paths);
}

async function publish(options) {
  const paths = releasePaths(options.version);
  temporaryDirectory = paths.temporary;
  repository = options.repository;
  workflow = options.workflow;
  const result = await withLock(paths, async () => {
    const state = await loadPreparedState(paths, options);
    const tag = state.tag;
    const localTag = await localRef(`refs/tags/${tag}`);
    const remoteTag = await remoteRef(`refs/tags/${tag}`);
    for (const [place, commit] of [["origin", remoteTag], ["local", localTag]]) {
      if (commit && commit !== state.releaseCommit) throw new Error(`The ${place} tag ${tag} points to ${commit}; the candidate commit is ${state.releaseCommit}. Confirm the existing release.`);
    }
    if (remoteTag) {
      const check = await inspectRelease(state, { formal: true, done: false });
      if (check.done && check.success) {
        await confirmPublication(state, paths);
        return { ...check, state };
      }
      if (!check.done) log(`The tag ${tag} already exists; the release assets are still incomplete.`);
      return { ...check, state };
    }
    const remoteBranch = await remoteRef(`refs/heads/${state.branch}`);
    if (remoteBranch !== state.releaseCommit) throw new Error(`origin/${state.branch} points to ${remoteBranch ?? "no commit"}; the candidate commit is ${state.releaseCommit}. Run prepare again or confirm the branch.`);
    const candidate = await findVerifiedCandidate({ repository: state.repository, commit: state.releaseCommit, version: state.version, workflow: state.workflow, token: rawToken });
    if (candidate.artifacts.length !== 5) throw new Error("The verified candidate does not carry five artifacts.");
    if (!localTag) await git(["tag", "-a", tag, state.releaseCommit, "-m", `Ark Code Agent ${state.version}`]);
    await git(["push", "origin", `refs/tags/${tag}:refs/tags/${tag}`]);
    state.phase = "tagged";
    state.candidateRunId = candidate.runId;
    state.taggedAt = new Date().toISOString();
    state.updatedAt = state.taggedAt;
    await saveState(state, paths);
    log(`Pushed the annotated tag ${tag}\nTag: https://github.com/${state.repository}/tree/${tag}\nRelease: https://github.com/${state.repository}/releases/tag/${tag}\nNext: npm run release:status -- --version ${state.version} --watch`);
    return { state, formal: true, done: false, success: undefined, pushed: true, candidate };
  });
  if (options.watch) return status({ ...options, command: "status" });
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(help);
    return;
  }
  const workspace = releaseWorkspace();
  try {
    const result = options.command === "prepare" ? await prepare(options) : options.command === "status" ? await status(options) : await publish(options);
    if (result?.done && result.success === false) process.exitCode = 1;
    return result;
  } finally {
    try {
      const report = pruneFormal(workspace, { dryRun: options.dryRun });
      for (const version of report.planned) log(`${options.dryRun ? "Would recycle" : "Recycled"} formal service job ${version}.`);
    } catch (error) {
      console.warn(`Formal release cleanup: ${error.message}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Release process: ${error.message}`);
    process.exitCode = 1;
  });
}
