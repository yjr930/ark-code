/**
 * Release candidate verification for the merged agent release.
 *
 * The module validates that a candidate commit pushed to `release/<version>` produced a successful
 * `Release Agent` workflow run that uploaded the six expected platform artifacts. It is used by the
 * release workflow, the publish job and the local release process.
 *
 * CLI (run from the app repository):
 *   node scripts/release-candidate.mjs --commit <sha> --version <version>
 *       [--repository <owner/repo>] [--workflow <file>]
 *
 * When GITHUB_OUTPUT is set, the CLI writes `run-id` and `artifact-ids` for later workflow steps.
 */
import { existsSync, readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The tag prefix shared by the merged agent-service and agent-web release, used as service-<version>. */
export const SERVICE_TAG_PREFIX = "service-";
/** The workflow file that builds and publishes the release. */
export const AGENT_WORKFLOW = "release-agent.yml";
/** The GitHub repository that hosts the release. */
export const AGENT_REPOSITORY = "yjr930/ark-code";

/** GitHub Actions artifact names for the release, in publication order. */
export const RELEASE_ARTIFACT_NAMES = Object.freeze([
  "arkcode-service-linux-x64",
  "arkcode-service-linux-arm64",
  "arkcode-service-darwin-x64",
  "arkcode-service-darwin-arm64",
  "arkcode-service-win32-x64",
  "arkcode-web",
]);

const COMMIT_PATTERN = /^[a-f0-9]{40,64}$/;
const STABLE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Returns the archive file names of a release. The six names follow RELEASE_ARTIFACT_NAMES;
 * the Windows service archive is a ZIP file and every other archive is a tar.gz file.
 */
export function releaseArchiveNames(version) {
  if (!STABLE_VERSION_PATTERN.test(version || "")) throw new Error(`Expected a stable SemVer release version, received ${JSON.stringify(version)}`);
  return RELEASE_ARTIFACT_NAMES.map((name) => {
    if (name === "arkcode-web") return `arkcode-web-${version}.tar.gz`;
    const triple = name.replace("arkcode-service-", "");
    return `arkcode-service-${version}-${triple}.${triple.startsWith("win32-") ? "zip" : "tar.gz"}`;
  });
}

/**
 * Resolves the GitHub token from the environment or from the credentials file.
 * The lookup order is GH_TOKEN, GITHUB_TOKEN and <ARKCODE_HOME>/credentials/github-token.
 * Empty values are treated as absent.
 */
export function githubToken(env = process.env, homeDir = homedir()) {
  const environmentToken = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (environmentToken) return environmentToken;
  const arkcodeHome = env.ARKCODE_HOME || join(homeDir, ".arkcode");
  const tokenPath = join(resolve(arkcodeHome), "credentials", "github-token");
  if (!existsSync(tokenPath)) return undefined;
  const content = readFileSync(tokenPath, "utf8").trim();
  return content || undefined;
}

/**
 * Requests a GitHub REST API path. Relative paths are resolved against the public API for the
 * repository; absolute API URLs are accepted for pagination links and check run URLs.
 */
export async function githubJson(path, { repository = AGENT_REPOSITORY, token, fetchImpl = fetch } = {}) {
  const url = new URL(path.startsWith("/") ? `https://api.github.com/repos/${repository}${path}` : path);
  if (url.origin !== "https://api.github.com") throw new Error(`Expected a GitHub API URL, received ${url.href}`);
  token ??= githubToken();
  let response;
  try {
    response = await fetchImpl(url.href, {
      signal: AbortSignal.timeout(30000),
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "arkcode-release-candidate",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  } catch (error) {
    throw new Error(`GitHub API request failed: ${url.href}: ${error.message}`, { cause: error });
  }
  if (!response.ok) {
    const detail = await response.text();
    const error = new Error(`GitHub API HTTP ${response.status} ${response.statusText || ""}: ${url.href}: ${detail}`);
    error.status = response.status;
    throw error;
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`Invalid GitHub API JSON: ${url.href}: ${error.message}`, { cause: error });
  }
}

async function listPages(path, key, options) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const result = await githubJson(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, options);
    if (!Array.isArray(result[key])) throw new Error(`GitHub API response is missing ${key}: ${path}`);
    items.push(...result[key]);
    if (result[key].length === 0 || items.length >= result.total_count || result[key].length < 100) return items;
  }
}

/** Reads and decodes a JSON file from a commit through the contents API. */
async function readCommittedJson(commit, file, options) {
  const path = `/contents/${file}?ref=${encodeURIComponent(commit)}`;
  const entry = await githubJson(path, options);
  if (entry.encoding !== "base64" || typeof entry.content !== "string") throw new Error(`Expected base64 content for ${file} at ${commit}`);
  try {
    return JSON.parse(Buffer.from(entry.content, "base64").toString("utf8"));
  } catch (error) {
    throw new Error(`Cannot parse ${file} at ${commit}: ${error.message}`, { cause: error });
  }
}

async function assertPackageVersions(commit, version, options) {
  for (const file of ["packages/agent-service/package.json", "packages/agents-web/package.json"]) {
    const manifest = await readCommittedJson(commit, file, options);
    if (manifest.version !== version) throw new Error(`Candidate version mismatch: ${file} at ${commit} contains ${JSON.stringify(manifest.version)}, expected ${version}`);
  }
}

/**
 * Finds a successful `Release Agent` run for the candidate branch and commit, and verifies that the
 * run uploaded exactly one unexpired artifact per expected name.
 */
export async function findVerifiedCandidate({ repository = AGENT_REPOSITORY, commit, version, workflow = AGENT_WORKFLOW, token, fetchImpl = fetch } = {}) {
  if (!COMMIT_PATTERN.test(commit || "")) throw new Error(`Expected a full commit SHA, received ${JSON.stringify(commit)}`);
  if (!STABLE_VERSION_PATTERN.test(version || "")) throw new Error(`Expected a stable SemVer release version, received ${JSON.stringify(version)}`);
  if (typeof workflow !== "string" || !/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflow)) throw new Error(`Expected a workflow file name, received ${JSON.stringify(workflow)}`);
  const options = { repository, token, fetchImpl };
  const branch = `release/${version}`;
  const workflowUrl = `https://github.com/${repository}/actions/workflows/${workflow}?query=${encodeURIComponent(`branch:${branch}`)}`;
  await assertPackageVersions(commit, version, options);
  const runs = await listPages(`/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${encodeURIComponent(commit)}`, "workflow_runs", options);
  const reasons = [];
  for (const run of runs) {
    const url = run.html_url || `https://github.com/${repository}/actions/runs/${run.id}`;
    if (run.event !== "push" || run.head_sha !== commit || run.head_branch !== branch) {
      reasons.push(`Run source mismatch: event=${run.event}, branch=${run.head_branch}, commit=${run.head_sha}: ${url}`);
      continue;
    }
    if (run.status !== "completed" || run.conclusion !== "success") {
      reasons.push(`Candidate status=${run.status}, conclusion=${run.conclusion ?? "pending"}: ${url}`);
      continue;
    }
    const artifacts = await listPages(`/actions/runs/${run.id}/artifacts`, "artifacts", options);
    const selected = [];
    const problems = [];
    for (const name of RELEASE_ARTIFACT_NAMES) {
      const matches = artifacts.filter((artifact) => artifact.name === name);
      if (matches.length !== 1) {
        problems.push(`${name}: expected one artifact, received ${matches.length}`);
      } else if (matches[0].expired || (matches[0].expires_at && Date.parse(matches[0].expires_at) <= Date.now())) {
        problems.push(`${name}: expired (${matches[0].expires_at || "expired=true"})`);
      } else if (!Number.isSafeInteger(matches[0].id) || matches[0].id <= 0) {
        problems.push(`${name}: invalid artifact id=${matches[0].id}`);
      } else {
        selected.push({ id: matches[0].id, name });
      }
    }
    if (problems.length) {
      reasons.push(`Candidate artifacts incomplete: ${problems.join("; ")}: ${url}`);
      continue;
    }
    return { repository, workflow, runId: run.id, url, commit, version, artifacts: selected };
  }
  throw new Error(`No verified release candidate for ${branch} at ${commit}: ${workflowUrl}${reasons.length ? `\n${reasons.join("\n")}` : "\nNo push run exists for this branch and commit; push the release branch and wait for its Release Agent run."}`);
}

function parseArgs(argv) {
  const values = {};
  const allowed = new Set(["--commit", "--version", "--repository", "--workflow"]);
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--help" || name === "-h") return { help: true };
    if (!allowed.has(name)) throw new Error(`Unknown argument: ${name}`);
    if (values[name]) throw new Error(`Duplicate argument: ${name}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
    values[name] = value;
    index += 1;
  }
  if (!values["--commit"] || !values["--version"]) throw new Error("Usage: node scripts/release-candidate.mjs --commit <sha> --version <version> [--repository <owner/repo>] [--workflow <file>]");
  return {
    commit: values["--commit"],
    version: values["--version"],
    repository: values["--repository"],
    workflow: values["--workflow"],
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node scripts/release-candidate.mjs --commit <sha> --version <version> [--repository <owner/repo>] [--workflow <file>]");
    return;
  }
  const candidate = await findVerifiedCandidate(options);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `run-id=${candidate.runId}\nartifact-ids=${candidate.artifacts.map((artifact) => artifact.id).join(",")}\nversion=${candidate.version}\ncandidate-url=${candidate.url}\n`);
  }
  console.log(JSON.stringify(candidate, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Release candidate: ${error.message}`);
    process.exitCode = 1;
  });
}
