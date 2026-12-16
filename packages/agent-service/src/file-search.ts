import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** An index older than this is rebuilt in the background while it keeps answering requests. */
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 60000;
/** Budget of one index build. The walk is the fallback for this workspace, so the ceiling stays short. */
const BUILD_TIMEOUT_MS = 5000;
const WALK_CONCURRENCY = 8;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_QUERY_LENGTH = 120;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Score points subtracted per path level, so shallow project paths rank above deep artifacts. */
const DEPTH_PENALTY = 2;
/** Extra levels that hidden tool directories count as, because they hold generated output. */
const HIDDEN_SEGMENT_PENALTY = 3;
const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".venv", "_venv", "__pycache__"]);
const SKIP_PATH_PATTERN = /(?:^|\/)(?:\.git|node_modules|\.venv|_venv|__pycache__)(?:\/|$)/;

export type FileListSource = "rg" | "git" | "walk";

export interface FileSearchEntry {
  path: string;
  score: number;
}

export interface FileSearchResult {
  query: string;
  entries: FileSearchEntry[];
  matches: number;
  total: number;
  truncated: boolean;
  source: FileListSource;
  builtAt: number;
  cached: boolean;
  refreshing: boolean;
}

interface FileList {
  paths: string[];
  lowerPaths: string[];
  builtAt: number;
  truncated: boolean;
  source: FileListSource;
}

function normalizePaths(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("/")) continue;
    const path = trimmed.split(sep).join("/");
    // The index skips dependency and tool directories, whatever source produced the list.
    if (SKIP_PATH_PATTERN.test(path)) continue;
    paths.push(path);
  }
  return paths;
}

function scorePath(lowerPath: string, query: string): number {
  const baseIndexInPath = lowerPath.lastIndexOf("/") + 1;
  const base = lowerPath.slice(baseIndexInPath);
  if (base === query) return 1200;
  if (base.startsWith(query)) return 1000 - base.length * 0.01;
  const baseIndex = base.indexOf(query);
  if (baseIndex > 0) return 900 - baseIndex - base.length * 0.01;
  if (lowerPath.startsWith(query)) return 800 - lowerPath.length * 0.01;
  const pathIndex = lowerPath.indexOf(query);
  if (pathIndex > 0) return 700 - pathIndex * 0.1 - lowerPath.length * 0.01;
  let cursor = 0;
  let gaps = 0;
  let previous = -1;
  for (let index = 0; index < lowerPath.length && cursor < query.length; index += 1) {
    if (lowerPath[index] !== query[cursor]) continue;
    if (previous >= 0) gaps += index - previous - 1;
    previous = index;
    cursor += 1;
  }
  if (cursor < query.length) return -1;
  return 500 - gaps * 0.6 - lowerPath.length * 0.02;
}

function depthOf(path: string): number {
  let depth = 0;
  for (const character of path) if (character === "/") depth += 1;
  return depth;
}

/** Shallow project paths rank first; hidden tool directories rank behind project paths of the same depth. */
function rankDepth(path: string): number {
  let rank = depthOf(path);
  for (const segment of path.split("/")) if (segment.startsWith(".")) rank += HIDDEN_SEGMENT_PENALTY;
  return rank;
}

/** Orders paths shallow first, so an empty query lists project paths before deep build artifacts. */
function orderPaths(paths: string[]): string[] {
  const ranked = paths.map((path) => ({ path, rank: rankDepth(path) }));
  ranked.sort((left, right) => left.rank - right.rank || left.path.length - right.path.length || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return ranked.map((entry) => entry.path);
}

function clampLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? Number.NaN)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(value as number)));
}

export class FileSearchIndex {
  private readonly lists = new Map<string, FileList>();
  private readonly builds = new Map<string, Promise<FileList>>();

  invalidate(root: string): void {
    this.lists.delete(root);
  }

  async closeWorkspace(root: string): Promise<void> {
    // A pending build can still hold the working directory and repopulate the cache.
    await this.builds.get(root)?.catch(() => undefined);
    this.invalidate(root);
  }

  /**
   * Builds the index of `root` in the background. Callers do not wait, and a failure keeps the
   * previous index in place.
   */
  warm(root: string): void {
    if (this.isFresh(this.lists.get(root))) return;
    void this.rebuild(root).catch(() => undefined);
  }

  async search(root: string, rawQuery: string, options: { limit?: number; refresh?: boolean } = {}): Promise<FileSearchResult> {
    const limit = clampLimit(options.limit);
    const query = rawQuery.trim().slice(0, MAX_QUERY_LENGTH).toLowerCase();
    const previous = this.lists.get(root);
    const fresh = this.isFresh(previous);
    let list: FileList;
    let cached = false;
    if (options.refresh === true) {
      list = await this.rebuild(root);
    } else if (!previous) {
      // A cold index has nothing to answer from, so the first request waits for the build.
      list = await this.rebuild(root);
    } else {
      // Stale-while-revalidate: answer from the kept index and refresh it off the request path.
      if (!fresh) this.warm(root);
      list = previous;
      cached = true;
    }
    const base = { query: rawQuery.trim(), matches: 0, total: list.paths.length, truncated: list.truncated, source: list.source, builtAt: list.builtAt, cached, refreshing: this.builds.has(root) };
    if (!query) {
      const entries = list.paths.slice(0, limit).map((path) => ({ path, score: 0 }));
      return { ...base, entries, matches: entries.length };
    }
    const scored: FileSearchEntry[] = [];
    for (let index = 0; index < list.paths.length; index += 1) {
      const score = scorePath(list.lowerPaths[index], query);
      if (score < 0) continue;
      scored.push({ path: list.paths[index], score: score - rankDepth(list.paths[index]) * DEPTH_PENALTY });
    }
    scored.sort((left, right) => right.score - left.score || left.path.length - right.path.length || left.path.localeCompare(right.path));
    return { ...base, entries: scored.slice(0, limit), matches: scored.length };
  }

  private isFresh(list: FileList | undefined): boolean {
    return list !== undefined && Date.now() - list.builtAt < CACHE_TTL_MS;
  }

  private rebuild(root: string): Promise<FileList> {
    const pending = this.builds.get(root);
    if (pending) return pending;
    const build = (async () => {
      try {
        const list = await this.build(root);
        this.lists.set(root, list);
        return list;
      } finally {
        this.builds.delete(root);
      }
    })();
    this.builds.set(root, build);
    return build;
  }

  private async build(root: string): Promise<FileList> {
    const fromRipgrep = await this.listWithRipgrep(root);
    if (fromRipgrep) return this.createList(fromRipgrep, false, "rg");
    const fromGit = await this.listWithGit(root);
    if (fromGit) return this.createList(fromGit, false, "git");
    const walked = await this.listByWalking(root);
    return this.createList(walked.paths, walked.truncated, "walk");
  }

  private createList(paths: string[], truncated: boolean, source: FileListSource): FileList {
    const ordered = orderPaths(paths);
    const kept = ordered.length > MAX_ENTRIES ? ordered.slice(0, MAX_ENTRIES) : ordered;
    return { paths: kept, lowerPaths: kept.map((path) => path.toLowerCase()), builtAt: Date.now(), truncated: truncated || kept.length < ordered.length, source };
  }

  private async listWithRipgrep(root: string): Promise<string[] | undefined> {
    try {
      const { stdout } = await execFileAsync("rg", ["--files", "--color", "never", "--no-messages"], { cwd: root, timeout: BUILD_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES });
      const paths = normalizePaths(stdout);
      return paths.length > 0 ? paths : undefined;
    } catch {
      return undefined;
    }
  }

  private async listWithGit(root: string): Promise<string[] | undefined> {
    try {
      const { stdout } = await execFileAsync("git", ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard"], { timeout: BUILD_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES });
      const paths = normalizePaths(stdout);
      return paths.length > 0 ? paths : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Walks the tree level by level with bounded concurrency. Breadth first order keeps shallow
   * project paths inside the entry cap of a large workspace, and reading several directories at
   * once keeps the walk inside the build budget.
   */
  private async listByWalking(root: string): Promise<{ paths: string[]; truncated: boolean }> {
    const deadline = Date.now() + BUILD_TIMEOUT_MS;
    const paths: string[] = [];
    let truncated = false;
    let level: string[] = [root];
    while (level.length > 0) {
      const next: string[] = [];
      for (let offset = 0; offset < level.length && !truncated; offset += WALK_CONCURRENCY) {
        if (paths.length >= MAX_ENTRIES || Date.now() > deadline) {
          truncated = true;
          break;
        }
        const batch = level.slice(offset, offset + WALK_CONCURRENCY);
        const listings = await Promise.all(batch.map(async (directory): Promise<Dirent[]> => {
          try {
            return await readdir(directory, { withFileTypes: true });
          } catch {
            return [];
          }
        }));
        for (let index = 0; index < batch.length && !truncated; index += 1) {
          for (const entry of listings[index]) {
            if (SKIP_DIRECTORIES.has(entry.name)) continue;
            const absolute = join(batch[index], entry.name);
            if (entry.isDirectory()) {
              next.push(absolute);
              continue;
            }
            paths.push(relative(root, absolute).split(sep).join("/"));
            if (paths.length >= MAX_ENTRIES) {
              truncated = true;
              break;
            }
          }
        }
      }
      if (truncated) break;
      level = next;
    }
    return { paths, truncated };
  }
}
