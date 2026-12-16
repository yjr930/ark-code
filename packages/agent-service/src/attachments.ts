import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { WorkspaceDefinition } from "./config.js";

type ImageContent = { type: "image"; data: string; mimeType: string };

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface IncomingAttachment { name: string; mimeType: string; data: string }
export interface SavedAttachment { name: string; mimeType: string; path: string; size: number; image?: ImageContent }

function cleanName(input: string): string {
  const name = basename(input || "attachment").replace(/[^a-zA-Z0-9._ -]+/g, "-").replace(/^\.+/, "").slice(0, 120);
  return name || "attachment";
}

export async function saveAttachments(workspace: WorkspaceDefinition, sessionId: string, incoming: IncomingAttachment[]): Promise<SavedAttachment[]> {
  if (!sessionId || sessionId === "." || sessionId === ".." || /[\\/]/.test(sessionId)) throw Object.assign(new Error("Invalid attachment session ID"), { statusCode: 400 });
  const directory = join(workspace.path, ".arkcode", "agents", "attachments", sessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const saved: SavedAttachment[] = [];
  for (const attachment of incoming) {
    if (!attachment || typeof attachment.data !== "string" || typeof attachment.name !== "string" || typeof attachment.mimeType !== "string") throw Object.assign(new Error("Invalid attachment"), { statusCode: 400 });
    const buffer = Buffer.from(attachment.data, "base64");
    const name = cleanName(attachment.name);
    const absolutePath = join(directory, `${randomUUID()}-${name}`);
    await writeFile(absolutePath, buffer, { mode: 0o600 });
    const path = relative(workspace.path, absolutePath).split(sep).join("/");
    saved.push({ name, mimeType: attachment.mimeType || "application/octet-stream", path, size: buffer.length, image: IMAGE_TYPES.has(attachment.mimeType) ? { type: "image", data: attachment.data, mimeType: attachment.mimeType } : undefined });
  }
  return saved;
}
