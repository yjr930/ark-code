import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { expandHomePath } from "./home-path.js";
import type { WorkspaceService } from "./workspaces.js";

type FileLink = { input: string; path: string; type: "file" | "directory"; absolutePath: string };
const BASE_PATH_MESSAGE = "basePath must be a Workspace-relative directory path of at most 2048 characters";

function invalidInput(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function isNetworkOrUri(path: string): boolean {
  if (path.startsWith("//") || path.startsWith("\\\\")) return true;
  if (/^[a-z]:/i.test(path)) return process.platform !== "win32";
  return /^[a-z][a-z\d+.-]*:/i.test(path);
}

export async function resolveFileLinks(workspaces: WorkspaceService, workspaceId: string, input: unknown): Promise<{ links: FileLink[] }> {
  const workspace = workspaces.get(workspaceId);
  if (!input || typeof input !== "object" || Array.isArray(input)) invalidInput("File link input must be an object");
  const { paths, basePath = "" } = input as Record<string, unknown>;
  if (!Array.isArray(paths) || paths.length > 64 || paths.some((path) => typeof path !== "string" || path.length > 2048 || path.includes("\0"))) invalidInput("paths must contain at most 64 strings of at most 2048 characters");
  // A Session working directory arrives as a host absolute path, so the resolver accepts either form
  // and resolves against the Workspace-relative directory.
  if (typeof basePath !== "string" || basePath.length > 2048 || basePath.includes("\0")) invalidInput(BASE_PATH_MESSAGE);
  const expandedBasePath = expandHomePath(basePath);
  if (isNetworkOrUri(expandedBasePath) || (!isAbsolute(expandedBasePath) && /^[a-z]:/i.test(expandedBasePath))) invalidInput(BASE_PATH_MESSAGE);
  let relativeBasePath = expandedBasePath;
  if (isAbsolute(expandedBasePath)) {
    const computed = relative(workspace.path, resolve(expandedBasePath));
    if (computed && (isAbsolute(computed) || computed === ".." || computed.startsWith(`..${sep}`) || computed.startsWith("../"))) invalidInput(BASE_PATH_MESSAGE);
    relativeBasePath = computed.split(/[\\/]+/).filter(Boolean).join("/");
  }

  let workspaceDirectory: string;
  let baseDirectory: string;
  try {
    baseDirectory = await workspaces.safePath(workspace, relativeBasePath);
    if (!(await lstat(baseDirectory)).isDirectory()) invalidInput("basePath must point to a directory");
    workspaceDirectory = relativeBasePath === "" ? baseDirectory : await workspaces.safePath(workspace);
  } catch (error) {
    if (error && typeof error === "object" && "statusCode" in error) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw Object.assign(new Error("basePath does not exist or is not accessible"), { statusCode: code === "EACCES" || code === "EPERM" ? 403 : 400 });
  }

  // Preserve the supplied spelling until safePath checks private path segments.
  const candidates = [...new Set<string>(paths)];
  const results: Array<FileLink | undefined> = new Array(candidates.length);
  async function checkCandidate(requested: string, requestedPath: string): Promise<FileLink | undefined> {
    try {
      const candidate = await workspaces.safePath(workspace, requestedPath);
      const stat = await lstat(candidate);
      const type = stat.isFile() ? "file" : stat.isDirectory() ? "directory" : undefined;
      if (type) return { input: requested, path: relative(workspaceDirectory, candidate).split(sep).join("/"), type, absolutePath: candidate };
    } catch {
      // Unavailable targets remain ordinary message text.
    }
    return undefined;
  }
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < candidates.length) {
      const index = cursor++;
      const requested = candidates[index]!;
      if (!requested) continue;
      const expandedRequested = expandHomePath(requested);
      if (isNetworkOrUri(expandedRequested)) continue;
      try {
        const driveRelative = process.platform === "win32" && /^[a-z]:/i.test(expandedRequested) && !isAbsolute(expandedRequested);
        const requestedPath = isAbsolute(expandedRequested) ? expandedRequested : driveRelative ? `${resolve(baseDirectory, expandedRequested.slice(0, 2))}${sep}${expandedRequested.slice(2)}` : `${baseDirectory}${sep}${expandedRequested}`;
        const bareName = !isAbsolute(expandedRequested) && !/[\\/]/.test(expandedRequested) && !/^[a-z]:/i.test(expandedRequested);
        let link = await checkCandidate(requested, requestedPath);
        // A bare name mentioned in a Session whose working directory is a subdirectory may refer to a Workspace-root file.
        if (!link && bareName && baseDirectory !== workspaceDirectory) link = await checkCandidate(requested, `${workspaceDirectory}${sep}${expandedRequested}`);
        if (link) results[index] = link;
      } catch {
        // Unavailable targets remain ordinary message text.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, () => worker()));
  return { links: results.filter((link): link is FileLink => link !== undefined) };
}
