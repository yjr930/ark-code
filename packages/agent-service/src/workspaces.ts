import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { WorkspaceDefinition } from "./config.js";

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 16777619;

function fnv1a(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function workspaceIdFor(path: string): string {
  const normalized = resolve(path);
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return `w${fnv1a(key, FNV_OFFSET)}${fnv1a(key, 0x01000193)}`;
}

const IMAGE_MIME_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

function isPrivateSegment(segment: string): boolean {
  return (process.platform === "win32" || process.platform === "darwin" ? segment.toLowerCase() : segment) === ".arkcode";
}

function assertWorkspacePath(workspacePath: string, candidate: string): void {
  const requested = relative(workspacePath, candidate);
  if (requested === ".." || requested.startsWith(`..${sep}`) || isAbsolute(requested)) throw Object.assign(new Error("Path leaves the workspace"), { statusCode: 403 });
  if (requested.split(sep).some(isPrivateSegment)) throw Object.assign(new Error("Ark Code workspace state is private"), { statusCode: 403 });
}

export type FilePreview = { name: string; path: string; size: number } & ({ kind: "text"; content: string; markdown: boolean } | { kind: "image"; mimeType: string });

export class WorkspaceService {
  private readonly byId = new Map<string, WorkspaceDefinition>();
  private readonly registrations = new WeakMap<WorkspaceDefinition, object>();

  constructor(workspaces: WorkspaceDefinition[]) {
    for (const workspace of workspaces) this.restore(workspace);
  }

  currentRegistration(workspace: WorkspaceDefinition): WorkspaceDefinition | undefined {
    const current = this.byId.get(workspace.id);
    const key = this.registrations.get(workspace);
    return current && key && this.registrations.get(current) === key ? current : undefined;
  }

  async ensureMemoryStore(workspaceId: string, save: () => Promise<void>): Promise<string> {
    const workspace = this.get(workspaceId);
    if (workspace.memoryStoreId) return workspace.memoryStoreId;
    const id = randomUUID();
    workspace.memoryStoreId = id;
    try { await save(); }
    catch (error) { delete workspace.memoryStoreId; throw error; }
    return id;
  }

  list(): WorkspaceDefinition[] {
    return [...this.byId.values()];
  }

  get(id: string): WorkspaceDefinition {
    const workspace = this.byId.get(id);
    if (!workspace) throw Object.assign(new Error("Unknown workspace"), { statusCode: 404 });
    return workspace;
  }

  async add(input: { name?: string; path: string }): Promise<WorkspaceDefinition> {
    if (!input.path || !isAbsolute(input.path)) throw Object.assign(new Error("Workspace path must be absolute"), { statusCode: 400 });
    const workspacePath = await realpath(input.path).catch(() => { throw Object.assign(new Error("Workspace directory does not exist"), { statusCode: 400 }); });
    const workspaceStat = await lstat(workspacePath);
    if (!workspaceStat.isDirectory()) throw Object.assign(new Error("Workspace path must be a directory"), { statusCode: 400 });
    for (const existing of this.byId.values()) {
      if (await realpath(existing.path) === workspacePath) throw Object.assign(new Error("Workspace is already in the list"), { statusCode: 409 });
    }
    const name = input.name?.trim() || basename(workspacePath) || workspacePath;
    const workspace = { id: workspaceIdFor(workspacePath), name, path: workspacePath };
    this.restore(workspace);
    return workspace;
  }

  rename(id: string, inputName: string): WorkspaceDefinition {
    const workspace = this.get(id);
    const name = inputName?.trim();
    if (!name) throw Object.assign(new Error("Workspace name is required"), { statusCode: 400 });
    const updated = { ...workspace, name };
    this.registrations.set(updated, this.registrations.get(workspace)!);
    this.byId.set(id, updated);
    return updated;
  }

  remove(id: string): WorkspaceDefinition {
    const workspace = this.get(id);
    this.byId.delete(id);
    return workspace;
  }

  restore(workspace: WorkspaceDefinition): void {
    if (!this.registrations.has(workspace)) this.registrations.set(workspace, {});
    this.byId.set(workspace.id, workspace);
  }

  move(id: string, direction: "up" | "down"): WorkspaceDefinition[] {
    const current = this.list();
    const index = current.findIndex((workspace) => workspace.id === id);
    if (index < 0) throw Object.assign(new Error("Unknown workspace"), { statusCode: 404 });
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= current.length) return current;
    const reordered = [...current];
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    this.replaceOrder(reordered);
    return this.list();
  }

  replaceOrder(workspaces: WorkspaceDefinition[]): void {
    this.byId.clear();
    for (const workspace of workspaces) this.byId.set(workspace.id, workspace);
  }

  async suggestDirectories(inputPath: string): Promise<{ basePath: string; directories: Array<{ name: string; path: string }> }> {
    if (!inputPath || !isAbsolute(inputPath)) throw Object.assign(new Error("Directory path must be absolute"), { statusCode: 400 });
    const requested = resolve(inputPath);
    let directory: string;
    let prefix = "";
    try {
      const existing = await realpath(requested);
      if (!(await lstat(existing)).isDirectory()) throw Object.assign(new Error("Path must point to a directory"), { statusCode: 400 });
      directory = existing;
    } catch (error) {
      if ("statusCode" in (error as object)) throw error;
      prefix = basename(requested).toLowerCase();
      directory = await realpath(dirname(requested)).catch(() => { throw Object.assign(new Error("Parent directory does not exist or is not accessible"), { statusCode: 400 }); });
    }
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch { throw Object.assign(new Error("Directory is not accessible"), { statusCode: 403 }); }
    const children = entries.filter((entry) => entry.isDirectory() && (prefix.startsWith(".") || !entry.name.startsWith(".")) && entry.name.toLowerCase().startsWith(prefix)).slice(0, 100).map((entry) => ({ name: entry.name, path: join(directory, entry.name) })).sort((a, b) => a.name.localeCompare(b.name));
    const directories = prefix ? children : [{ name: basename(directory) || directory, path: directory }, ...children].slice(0, 100);
    return { basePath: directory, directories };
  }

  async safePath(workspace: WorkspaceDefinition, requestedPath = ""): Promise<string> {
    const pathSegments = requestedPath.split(/[\\/]+/).filter(Boolean);
    if (pathSegments.some(isPrivateSegment)) throw Object.assign(new Error("Ark Code workspace state is private"), { statusCode: 403 });
    const root = await realpath(workspace.path);
    const candidate = await realpath(resolve(root, requestedPath));
    assertWorkspacePath(root, candidate);
    return candidate;
  }

  async listDirectory(workspace: WorkspaceDefinition, requestedPath = "", showHiddenFiles = true): Promise<Array<{ name: string; path: string; type: "file" | "directory" | "symlink"; size: number }>> {
    const root = await realpath(workspace.path);
    const directory = await this.safePath(workspace, requestedPath);
    const stat = await lstat(directory);
    if (!stat.isDirectory()) throw Object.assign(new Error("Path is not a directory"), { statusCode: 400 });
    const entries = await readdir(directory, { withFileTypes: true });
    const result = await Promise.all(entries.filter((entry) => !isPrivateSegment(entry.name) && (showHiddenFiles || !entry.name.startsWith("."))).map(async (entry) => {
      const absolute = join(directory, entry.name);
      const entryStat = await lstat(absolute);
      return {
        name: entry.name,
        path: relative(root, absolute).split(sep).join("/"),
        type: entry.isSymbolicLink() ? "symlink" as const : entry.isDirectory() ? "directory" as const : "file" as const,
        size: entryStat.size,
      };
    }));
    return result.sort((a, b) => (a.type === "directory" ? 0 : 1) - (b.type === "directory" ? 0 : 1) || a.name.localeCompare(b.name));
  }

  private async openWorkspaceFile(workspace: WorkspaceDefinition, requestedPath: string) {
    const root = await realpath(workspace.path);
    const candidate = await this.safePath(workspace, requestedPath);
    const handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const identity = await handle.stat({ bigint: true });
      if (!identity.isFile()) throw Object.assign(new Error("Path is not a file"), { statusCode: 400 });
      const file = await realpath(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : candidate);
      assertWorkspacePath(root, file);
      if (process.platform !== "linux") {
        // Verify the opened file against the resolved path on platforms without procfs.
        const current = await lstat(file, { bigint: true });
        if (current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) throw Object.assign(new Error("File changed while opening"), { statusCode: 403 });
      }
      const stat = await handle.stat();
      return { root, file, stat, handle };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async readFilePreview(workspace: WorkspaceDefinition, requestedPath: string, maxSizeBytes: number): Promise<FilePreview> {
    const opened = await this.openWorkspaceFile(workspace, requestedPath);
    try {
      if (opened.stat.size > maxSizeBytes) throw Object.assign(new Error(`File exceeds the ${Math.round(maxSizeBytes / 1024 / 1024)} MB preview limit. Download the file to open it locally.`), { statusCode: 413 });
      const common = { name: basename(opened.file), path: relative(opened.root, opened.file).split(sep).join("/"), size: opened.stat.size };
      const mimeType = IMAGE_MIME_TYPES[extname(opened.file).toLowerCase()];
      if (mimeType) return { ...common, kind: "image", mimeType };
      const buffer = await opened.handle.readFile();
      if (buffer.includes(0)) throw Object.assign(new Error("This binary file cannot be previewed. Download the file to open it locally."), { statusCode: 415 });
      return { ...common, kind: "text", content: buffer.toString("utf8"), markdown: /\.(md|markdown|mdx)$/i.test(opened.file) };
    } finally { await opened.handle.close(); }
  }

  async readImage(workspace: WorkspaceDefinition, requestedPath: string, maxSizeBytes: number) {
    const opened = await this.openWorkspaceFile(workspace, requestedPath);
    const mimeType = IMAGE_MIME_TYPES[extname(opened.file).toLowerCase()];
    if (!mimeType || opened.stat.size > maxSizeBytes) {
      await opened.handle.close();
      if (!mimeType) throw Object.assign(new Error("Unsupported image"), { statusCode: 415 });
      throw Object.assign(new Error(`Image exceeds the ${Math.round(maxSizeBytes / 1024 / 1024)} MB preview limit`), { statusCode: 413 });
    }
    return { content: opened.handle.createReadStream(), size: opened.stat.size, mimeType };
  }

  async downloadFile(workspace: WorkspaceDefinition, requestedPath: string) {
    const opened = await this.openWorkspaceFile(workspace, requestedPath);
    return { content: opened.handle.createReadStream(), name: basename(opened.file), size: opened.stat.size };
  }
}
