import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { parseSessionEntries, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { WorkspaceDefinition } from "./config.js";
import { internalMessageLink, internalSessionLink, internalWorkspaceLink, parsePiArkLink, pinnedPiArkLink, validLeafEntryId } from "./internal-links.js";
import { createRustSourceLookup, type SourceLookup } from "./rust-session-source.js";
import { buildSessionDisplayMessages, resolveDisplayMessageIndex, sessionMessageId } from "./session-display.js";
import { type SessionFileIndex, SessionFileIndexCache, visibleMessages, withSessionFileIndex } from "./session-file-index.js";
import type { MemoryMessageSource } from "./workspace-memory.js";
import type { WorkspaceService } from "./workspaces.js";

export const MAX_LINK_RESULT_BYTES = 48 * 1024;
export interface ReadPiArkLinkInput { link: string; context?: number; start?: number; limit?: number; offset?: number; leafEntryId?: string }
const INDEX_MIN_BYTES = 256 * 1024;
type SessionSource = SessionManager | SessionFileIndex;
interface MessageRef { entryId: string; messageId: string }
type DisplayMessage = ReturnType<typeof visibleMessages>[number] & MessageRef;
interface DisplayView {
  id: string;
  name?: string;
  leafId: string | null;
  messages: readonly MessageRef[];
  load(position: number): Promise<{ message: DisplayMessage; entry?: SessionEntry }>;
}
interface LinkRead { result: ReadPiArkLinkResult; images: ImageContent[] }
interface ReadMessage {
  messageId: string;
  entryId: string;
  position: number;
  link: string;
  role: string;
  timestamp?: number;
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  content: string;
  contentOffset: number;
  totalContentCharacters: number;
  nextContentOffset?: number;
}
interface Pagination { start: number; end: number; total: number; hasEarlier: boolean; hasLater: boolean; nextStart?: number }
interface SessionSummary { id: string; name?: string; link: string; created: string; modified: string; messageCount: number; firstMessage: string }
export interface ReadPiArkLinkResult {
  kind: "workspace" | "session" | "message";
  workspace: { id: string; name: string; link: string };
  session?: { id: string; name?: string; link: string; leafEntryId: string | null; totalDisplayMessages: number };
  target?: { messageId: string; entryId: string; position: number; link: string };
  sessions?: SessionSummary[];
  messages?: ReadMessage[];
  pagination: Pagination;
  truncated: boolean;
}

export function serializeLinkResult(result: ReadPiArkLinkResult): string {
  return JSON.stringify(result, null, 2);
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function integerOption(name: string, value: number | undefined, minimum: number, maximum = Number.MAX_SAFE_INTEGER): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > maximum)) throw failure("INVALID_ARGUMENT", `${name} must be an integer from ${minimum} to ${maximum}`);
}

function pagination(start: number, end: number, total: number): Pagination {
  return { start, end, total, hasEarlier: start > 1, hasLater: end < total, ...(end < total ? { nextStart: end + 1 } : {}) };
}

function contentText(message: DisplayMessage): string {
  if ("summary" in message && typeof message.summary === "string") return message.summary;
  if ("content" in message) {
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) return message.content.map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "thinking") return `[Reasoning]\n${block.thinking}`;
      if (block.type === "toolCall") return `[Tool call ${block.name}; toolCallId=${block.id}]\n${JSON.stringify(block.arguments, null, 2)}`;
      return `[Image: ${block.mimeType}]`;
    }).join("\n\n");
  }
  if (message.role === "bashExecution") return `$ ${message.command}\n${message.output}`;
  return "";
}

function readMessage(message: DisplayMessage, workspaceId: string, sessionId: string, index: number, content: string, offset: number, length: number, leafEntryId?: string): ReadMessage {
  const nextOffset = offset + length;
  return {
    messageId: message.messageId,
    entryId: message.entryId,
    position: index + 1,
    link: pinnedPiArkLink(internalMessageLink(workspaceId, sessionId, message.messageId), leafEntryId),
    role: message.role,
    timestamp: message.timestamp,
    ...(message.role === "assistant" ? { provider: message.provider, model: message.model, stopReason: message.stopReason, errorMessage: message.errorMessage } : {}),
    ...(message.role === "toolResult" ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } : {}),
    content: content.slice(offset, nextOffset),
    contentOffset: offset,
    totalContentCharacters: content.length,
    ...(nextOffset < content.length ? { nextContentOffset: nextOffset } : {}),
  };
}

function displayView(source: SessionSource, sessionId: string, leafEntryId?: string): DisplayView {
  if (leafEntryId && !("getEntry" in source ? source.getEntry(leafEntryId) : source.get(leafEntryId))) {
    throw failure("BRANCH_NOT_FOUND", "The branch entry does not exist in the linked Session");
  }
  if ("getEntry" in source) {
    const messages = buildSessionDisplayMessages(source, undefined, leafEntryId);
    return {
      id: source.getSessionId(), name: source.getSessionName(), leafId: source.getLeafId(), messages,
      async load(position) {
        const message = messages[position];
        return { message, entry: source.getEntry(message.entryId) };
      },
    };
  }

  // IDs use file ordinals, while pagination and legacy numeric links use branch positions.
  const messages: (MessageRef & { withinEntry: number })[] = [];
  for (const entry of source.branch(leafEntryId)) {
    for (let withinEntry = 0; withinEntry < entry.visible; withinEntry++) {
      messages.push({ entryId: entry.id, messageId: sessionMessageId(sessionId, entry.ordinal), withinEntry });
    }
  }
  return {
    id: sessionId, name: source.name, leafId: source.leafId, messages,
    async load(position) {
      const { entryId, messageId, withinEntry } = messages[position];
      const entry = await source.read(source.get(entryId)!);
      return { message: { ...visibleMessages(entry)[withinEntry], entryId, messageId }, entry };
    },
  };
}

export class SessionReader {
  private readonly fileIndex = new SessionFileIndexCache();

  constructor(
    private readonly workspaces: Pick<WorkspaceService, "get">,
    private readonly getOpenManager: (workspace: WorkspaceDefinition, sessionId: string) => SessionManager | undefined = () => undefined,
    private readonly lookup: SourceLookup | undefined = createRustSourceLookup(),
  ) {}

  clearFileIndex(): void {
    this.fileIndex.clear();
    try { this.lookup?.close(); } catch { /* Adapter failures must not interrupt workspace disposal. */ }
  }

  async read(input: ReadPiArkLinkInput, signal?: AbortSignal): Promise<ReadPiArkLinkResult> {
    return (await this.readLink(input, signal)).result;
  }

  async images(input: Pick<ReadPiArkLinkInput, "link" | "leafEntryId">, signal?: AbortSignal) {
    return (await this.readLink(input, signal, true)).images;
  }

  private async readLink(input: ReadPiArkLinkInput, signal?: AbortSignal, includeImages = false): Promise<LinkRead> {
    signal?.throwIfAborted();
    const target = typeof input.link === "string" ? parsePiArkLink(input.link) : undefined;
    if (!target) throw failure("INVALID_LINK", "Expected a Ark Code Workspace, Session, or Message link");
    integerOption("context", input.context, 0, 20);
    integerOption("start", input.start, 1);
    integerOption("limit", input.limit, 1, 100);
    integerOption("offset", input.offset, 0);
    if (input.leafEntryId !== undefined && !validLeafEntryId(input.leafEntryId)) throw failure("INVALID_ARGUMENT", "Invalid leafEntryId");
    if (input.leafEntryId && target.leafEntryId && input.leafEntryId !== target.leafEntryId) throw failure("INVALID_ARGUMENT", "The link and parameter specify different branch entries");
    const leafEntryId = input.leafEntryId || target.leafEntryId;
    if (leafEntryId && !target.sessionId) throw failure("INVALID_ARGUMENT", "leafEntryId requires a Session or Message link");
    if (target.messageId && (input.start !== undefined || input.limit !== undefined)) throw failure("INVALID_ARGUMENT", "Use context and offset with a Message link; use start and limit with a Session link");
    if (!target.messageId && (input.context !== undefined || input.offset !== undefined)) throw failure("INVALID_ARGUMENT", "context and offset require a Message link");
    let workspace: WorkspaceDefinition;
    try { workspace = this.workspaces.get(target.workspaceId); }
    catch { throw failure("UNKNOWN_WORKSPACE", "The linked Workspace is not registered in this Ark Code instance"); }
    const workspaceInfo = { id: workspace.id, name: workspace.name, link: internalWorkspaceLink(workspace.id) };
    const { sessionId, messageId } = target;
    if (!sessionId) return { result: await this.readWorkspace(workspace, workspaceInfo, input, signal), images: [] };
    return this.withSession(workspace, sessionId, signal, (source) => {
      const view = displayView(source, sessionId, leafEntryId);
      return this.readMessages(workspaceInfo, view, { ...input, messageId, leafEntryId }, includeImages, signal);
    });
  }

  private async readMessages(workspace: ReadPiArkLinkResult["workspace"], view: DisplayView, input: ReadPiArkLinkInput & { messageId?: string }, includeImages: boolean, signal?: AbortSignal): Promise<LinkRead> {
    const { messageId, leafEntryId } = input;
    const { messages } = view;
    const targetIndex = resolveDisplayMessageIndex(messages, messageId);
    if (messageId && targetIndex < 0) throw failure("MESSAGE_NOT_FOUND", "The Message target is outside the current active branch display projection");
    const context = input.context ?? 0;
    const limit = input.limit ?? 20;
    const start = targetIndex >= 0 ? Math.max(0, targetIndex - context) : (input.start ?? Math.max(1, messages.length - limit + 1)) - 1;
    if (start > 0 && start >= messages.length) throw failure("PAGE_OUT_OF_RANGE", `start exceeds the ${messages.length} display messages`);
    const end = Math.min(messages.length, targetIndex >= 0 ? targetIndex + context + 1 : start + limit);
    const session = { id: view.id, name: view.name, link: pinnedPiArkLink(internalSessionLink(workspace.id, view.id), leafEntryId), leafEntryId: leafEntryId || view.leafId, totalDisplayMessages: messages.length };
    const resolvedTarget = targetIndex >= 0 ? { messageId: messages[targetIndex].messageId, entryId: messages[targetIndex].entryId, position: targetIndex + 1, link: pinnedPiArkLink(internalMessageLink(workspace.id, session.id, messages[targetIndex].messageId), leafEntryId) } : undefined;
    const selected: ReadMessage[] = [];
    let images: ImageContent[] = [];
    const compose = (items: ReadMessage[]): ReadPiArkLinkResult => {
      const ordered = [...items].sort((a, b) => a.position - b.position);
      return { kind: resolvedTarget ? "message" : "session", workspace, session, ...(resolvedTarget ? { target: resolvedTarget } : {}), messages: ordered, pagination: pagination(ordered[0]?.position ?? start + 1, ordered.at(-1)?.position ?? start, messages.length), truncated: ordered.length < end - start || ordered.some((item) => item.nextContentOffset !== undefined || item.contentOffset > 0) };
    };
    const indexes: number[] = [];
    if (targetIndex >= 0) {
      indexes.push(targetIndex);
      for (let distance = 1; distance <= context; distance += 1) {
        if (targetIndex - distance >= start) indexes.push(targetIndex - distance);
        if (targetIndex + distance < end) indexes.push(targetIndex + distance);
      }
    } else for (let index = start; index < end; index += 1) indexes.push(index);
    for (const index of indexes) {
      signal?.throwIfAborted();
      const { message, entry } = await view.load(index);
      signal?.throwIfAborted();
      if (includeImages && index === targetIndex && entry?.type === "message" && "content" in entry.message && Array.isArray(entry.message.content)) {
        images = entry.message.content.filter((block) => block.type === "image");
      }
      const content = contentText(message);
      const offset = index === targetIndex ? input.offset ?? 0 : 0;
      if (offset > content.length) throw failure("CONTENT_OUT_OF_RANGE", `offset exceeds the ${content.length} content characters`);
      const candidate = (length: number) => readMessage(message, workspace.id, session.id, index, content, offset, length, leafEntryId);
      const fits = (length: number) => Buffer.byteLength(serializeLinkResult(compose([...selected, candidate(length)])), "utf8") <= MAX_LINK_RESULT_BYTES;
      let length = Math.min(content.length - offset, MAX_LINK_RESULT_BYTES);
      if (!fits(length)) {
        let low = 0;
        // Preserve the original midpoints: JSON can shrink when a slice completes a surrogate pair.
        // Larger candidates already exceed the byte limit, so skip their serialization.
        let high = content.length - offset;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (middle <= length && fits(middle)) low = middle;
          else high = middle - 1;
        }
        length = low;
        if (!fits(length) || (length === 0 && content.length > offset)) break;
      }
      const item = candidate(length);
      // Detach the selected slice from a large backing string, including any lone UTF-16 surrogate.
      if (content.length > MAX_LINK_RESULT_BYTES) item.content = Buffer.from(item.content, "utf16le").toString("utf16le");
      selected.push(item);
      if (offset + length < content.length) break;
    }
    return { result: compose(selected), images };
  }

  async memorySourceStatus(workspace: WorkspaceDefinition, source: MemoryMessageSource): Promise<"active" | "historical" | "missing"> {
    if (source?.kind !== "message" || typeof source.link !== "string" || typeof source.entryId !== "string" || !validLeafEntryId(source.entryId)) return "missing";
    const { sessionId, entryId } = source;
    const target = parsePiArkLink(source.link);
    if (target?.workspaceId !== workspace.id || target.sessionId !== sessionId || !target.leafEntryId || !target.messageId?.startsWith("m")) return "missing";
    const { leafEntryId, messageId } = target;
    const { lookup } = this;
    try {
      return await this.withSession(workspace, sessionId, undefined, async (session) => {
        const sdk = "getEntry" in session;
        let ordinal: number;
        if (sdk) {
          if (!session.getEntry(leafEntryId) || session.getEntry(entryId)?.type !== "message") return "missing";
          ordinal = session.getEntries().findIndex((entry) => entry.id === entryId);
        } else {
          const entry = session.get(entryId);
          if (!entry?.isMessage || !session.get(leafEntryId)) return "missing";
          ordinal = entry.ordinal;
        }
        if (ordinal < 0 || sessionMessageId(sessionId, ordinal) !== messageId) return "missing";
        const branch = (leaf?: string) => sdk ? session.getBranch(leaf) : session.branch(leaf);
        if (!branch(leafEntryId).some((entry) => entry.id === entryId)) return "missing";
        return branch().some((entry) => entry.id === leafEntryId) ? "active" : "historical";
      }, lookup ? (path) => lookup.query({ path, sessionId, entryId, messageId, leafEntryId }) : undefined);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "UNKNOWN_SESSION" || code === "ENOENT") return "missing";
      throw error;
    }
  }

  private async withSession<T>(
    workspace: WorkspaceDefinition, sessionId: string, signal: AbortSignal | undefined,
    read: (source: SessionSource) => Promise<T>, lookup?: (path: string) => Promise<T | undefined>,
  ): Promise<T> {
    const readOpen = (manager: SessionManager) => {
      this.fileIndex.clear();
      return read(manager);
    };
    const open = this.getOpenManager(workspace, sessionId);
    if (open) return readOpen(open);
    const sessionDirectory = join(workspace.path, ".arkcode", "agents", "sessions");
    const path = SessionManager.findById(workspace.path, sessionId, sessionDirectory);
    if (!path) throw failure("UNKNOWN_SESSION", "The linked Session does not exist in this Workspace");
    const info = await stat(path);
    signal?.throwIfAborted();
    const before = this.getOpenManager(workspace, sessionId);
    if (before) return readOpen(before);
    if (info.size >= INDEX_MIN_BYTES) {
      if (lookup && info.isFile()) {
        let status: T | undefined;
        try { status = await lookup(path); } catch { /* Continue with the same file through TypeScript. */ }
        const after = this.getOpenManager(workspace, sessionId);
        if (after) return readOpen(after);
        if (status !== undefined) return status;
      }
      // A declined status request goes directly to TypeScript, even if the worker supports pages.
      const project = lookup ? undefined : this.lookup?.index?.bind(this.lookup);
      let result: T | undefined;
      try {
        result = await withSessionFileIndex(path, sessionId, signal, read, this.fileIndex, project);
      } catch (error) {
        signal?.throwIfAborted();
        // The live branch may include a target that was missing from the persisted projection.
        const current = this.getOpenManager(workspace, sessionId);
        if (current) return readOpen(current);
        throw error;
      }
      signal?.throwIfAborted();
      const current = this.getOpenManager(workspace, sessionId);
      if (current) return readOpen(current);
      if (result !== undefined) return result;
    }
    const entries = parseSessionEntries(await readFile(path, { encoding: "utf8", signal }));
    signal?.throwIfAborted();
    const live = this.getOpenManager(workspace, sessionId);
    if (live) return readOpen(live);
    if (!entries.some((entry) => entry.type === "session" && entry.id === sessionId)) throw failure("UNKNOWN_SESSION", "The linked Session header does not match");
    return read(SessionManager.inMemory(workspace.path, undefined, entries));
  }

  private async readWorkspace(workspace: WorkspaceDefinition, workspaceInfo: ReadPiArkLinkResult["workspace"], input: ReadPiArkLinkInput, signal?: AbortSignal): Promise<ReadPiArkLinkResult> {
    const sessions = await SessionManager.list(workspace.path, join(workspace.path, ".arkcode", "agents", "sessions"), undefined, signal);
    signal?.throwIfAborted();
    const start = (input.start ?? 1) - 1;
    if (start > 0 && start >= sessions.length) throw failure("PAGE_OUT_OF_RANGE", `start exceeds the ${sessions.length} Sessions`);
    const requested = sessions.slice(start, start + (input.limit ?? 20));
    const result: ReadPiArkLinkResult = { kind: "workspace", workspace: workspaceInfo, sessions: [], pagination: pagination(start + 1, start, sessions.length), truncated: false };
    for (const info of requested) {
      const summary = { id: info.id, name: info.name, link: internalSessionLink(workspace.id, info.id), created: info.created.toISOString(), modified: info.modified.toISOString(), messageCount: info.messageCount, firstMessage: info.firstMessage.slice(0, 500) };
      const candidate = { ...result, sessions: [...result.sessions!, summary], pagination: pagination(start + 1, start + result.sessions!.length + 1, sessions.length), truncated: true };
      if (Buffer.byteLength(serializeLinkResult(candidate), "utf8") > MAX_LINK_RESULT_BYTES) break;
      result.sessions!.push(summary);
    }
    result.pagination = pagination(start + 1, start + result.sessions!.length, sessions.length);
    result.truncated = result.sessions!.length < requested.length;
    return result;
  }
}
