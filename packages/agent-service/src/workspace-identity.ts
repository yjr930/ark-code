import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const workspaceId = /^[a-zA-Z0-9_-]{1,128}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function readIdentity(marker: string): Promise<{ id: string; key: string } | undefined> {
  const entry = await lstat(marker, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("Workspace identity must be a regular file, not a symlink");
  const file = await open(marker, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error("Workspace identity changed while opening");
    if (opened.size > 4096n) throw new Error("Workspace identity file is too large");

    // An exclusive creator may still be writing the first bytes when another caller opens the file.
    let text = await file.readFile("utf8");
    for (let attempt = 0; !text && attempt < 4; attempt++) {
      await delay(10 * (attempt + 1));
      text = await file.readFile("utf8");
    }

    let value: unknown;
    try { value = JSON.parse(text); }
    catch { throw new Error("Invalid JSON in workspace identity"); }
    if (!value || typeof value !== "object" || Object.keys(value).length !== 2 ||
        !("id" in value) || typeof value.id !== "string" || !workspaceId.test(value.id) ||
        !("key" in value) || typeof value.key !== "string" || !uuid.test(value.key)) {
      throw new Error("Invalid workspace identity");
    }
    return { id: value.id, key: value.key };
  } finally {
    await file.close();
  }
}

export async function ensureWorkspaceIdentity(path: string, preferredId?: string): Promise<{ id: string; key: string }> {
  if (preferredId !== undefined && (typeof preferredId !== "string" || !workspaceId.test(preferredId))) {
    throw new Error("Invalid preferred workspace id");
  }
  if (!(await stat(path)).isDirectory()) throw new Error("Workspace path must be a directory");

  // Never recreate a missing workspace at a previous location.
  const state = join(path, ".arkcode");
  try { await mkdir(state, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!(await lstat(state)).isDirectory()) throw new Error("Workspace state must be a directory, not a symlink");

  const marker = join(state, "workspace.json");
  let identity = await readIdentity(marker);
  if (!identity) {
    const id = preferredId ?? `w${randomUUID().replaceAll("-", "")}`;
    const created = { id, key: randomUUID() };
    try {
      await writeFile(marker, JSON.stringify(created, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      return created;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      identity = await readIdentity(marker);
      if (!identity) throw error;
    }
  }

  if (preferredId !== undefined && identity.id !== preferredId) {
    throw new Error("Workspace identity does not match the registered workspace id");
  }
  return identity;
}
