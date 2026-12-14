import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureWorkspaceState, type WorkspaceDefinition } from "./config.js";

/**
 * The per-workspace settings file at `<workspace>/.arkcode/agents/settings.json`.
 *
 * Every key is optional. A missing key means the workspace inherits the installation default for
 * that setting, so a file that only names `approvals` keeps inheriting the installation models.
 */
export interface WorkspaceSettingsFile {
  version?: number;
  approvals?: unknown;
  models?: unknown;
  modelPresets?: unknown;
  [key: string]: unknown;
}

/** Serializes the read-modify-write cycles of one workspace settings file. */
const writeQueues = new Map<string, Promise<unknown>>();

export function workspaceSettingsFilePath(workspace: WorkspaceDefinition): string {
  return join(workspace.path, ".arkcode", "agents", "settings.json");
}

export function isWorkspaceSettingsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Waits for the pending write of this workspace settings file, so a read sees the latest content. */
export async function awaitWorkspaceSettingsFileWrites(workspace: WorkspaceDefinition): Promise<void> {
  await writeQueues.get(workspace.path)?.catch(() => undefined);
}

/** Reads the file without waiting for a pending write; `undefined` means the file does not exist. */
export async function readWorkspaceSettingsFile(workspace: WorkspaceDefinition): Promise<WorkspaceSettingsFile | undefined> {
  try {
    const parsed = JSON.parse(await readFile(workspaceSettingsFilePath(workspace), "utf8")) as unknown;
    return isWorkspaceSettingsRecord(parsed) ? parsed : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Replaces the file content in one atomic rename, keeping the owner-only file mode. */
export async function writeWorkspaceSettingsFile(workspace: WorkspaceDefinition, file: WorkspaceSettingsFile): Promise<void> {
  await ensureWorkspaceState(workspace);
  const target = workspaceSettingsFilePath(workspace);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, target);
}

/**
 * Runs one read-modify-write cycle per workspace path. The update callback writes the file itself
 * through `writeWorkspaceSettingsFile`, so a callback that changes nothing leaves the file untouched.
 */
export async function updateWorkspaceSettingsFile<T>(workspace: WorkspaceDefinition, update: (file: WorkspaceSettingsFile) => Promise<T>): Promise<T> {
  const key = workspace.path;
  const previous = writeQueues.get(key) || Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const file = await readWorkspaceSettingsFile(workspace) ?? {};
    return update(file);
  });
  writeQueues.set(key, operation);
  try { return await operation; }
  finally { if (writeQueues.get(key) === operation) writeQueues.delete(key); }
}
