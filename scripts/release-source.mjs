/**
 * Records the Git source state of a release build and verifies that the source stayed fixed
 * while the build was running.
 *
 * The build scripts import this module; it has no npm dependencies.
 */
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const COMMIT_PATTERN = /^[a-f0-9]{40,64}$/;

/**
 * Reads the committed source state of a Git checkout.
 *
 * Untracked files are ignored on purpose: the release payload is produced from the committed
 * tree, so files that are not part of the commit cannot change what the archive contains.
 * Modifications of tracked files still make the source dirty.
 */
export async function readBuildSource(root, { execute = exec } = {}) {
  const git = async (...args) => (await execute("git", args, { cwd: root, encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
  try {
    const top = await git("rev-parse", "--show-toplevel");
    if (relative(await realpath(root), await realpath(top))) throw new Error("Build from the Ark Code app checkout directory");
    const sourceCommit = await git("rev-parse", "--verify", "HEAD^{commit}");
    if (!COMMIT_PATTERN.test(sourceCommit)) throw new Error("HEAD must identify a committed source revision");
    const status = await git("status", "--porcelain=v1", "--untracked-files=no");
    return { sourceCommit, sourceDirty: Boolean(status) };
  } catch (error) {
    throw new Error(`Release builds require a committed Git checkout: ${error.message}`, { cause: error });
  }
}

/**
 * Verifies that a build still runs on the same source commit. With requireClean (the default), it
 * also rejects a dirty source because formal release builds require committed source. A prerelease
 * build passes { requireClean: false } so it can record sourceDirty=true.
 */
export function verifyBuildSource(initial, current, { requireClean = true } = {}) {
  if (!COMMIT_PATTERN.test(initial?.sourceCommit || "")) throw new Error("The initial build source has no source commit");
  if (initial.sourceCommit !== current?.sourceCommit) throw new Error("The source commit changed during the build; build again from the fixed release worktree");
  const source = { sourceCommit: initial.sourceCommit, sourceDirty: initial.sourceDirty === true || current.sourceDirty === true };
  if (requireClean && source.sourceDirty) throw new Error("Formal release builds require committed source; commit the tracked changes and build from the fixed release worktree");
  return source;
}
