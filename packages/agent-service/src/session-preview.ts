import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SUBAGENT } from "./agent-tools/subagent.js";
import { SUBAGENT_MESSAGE } from "./agent-tools/subagent-message.js";
import type { WorkspaceDefinition } from "./config.js";
import { PROJECT_INSTRUCTIONS_TYPE } from "./project-instructions-message.js";
import { QUESTION_TOOLS } from "./questions.js";
import { type buildSessionDisplayMessages, sessionMessageId, STEERING_MESSAGE_TYPE } from "./session-display.js";
import { type IndexedEntry, type SessionFileIndex, visibleMessages, withSessionFileIndex } from "./session-file-index.js";

export const DISPLAY_PAGE_SIZE = 100;

export function isDisplayPageBoundary(message: { role: string }): boolean {
  return message.role === "user" || message.role === "compactionSummary" || message.role === "branchSummary";
}

type ContextWindow = (provider: string, model: string) => number | undefined;
type DisplayMessages = ReturnType<typeof buildSessionDisplayMessages>;
const interactiveTools = new Set<string>([...QUESTION_TOOLS, SUBAGENT, SUBAGENT_MESSAGE]);

/** Usage of the displayed messages only. A live open replaces this with the SDK's all-branch totals. */
function displayStats(messages: DisplayMessages) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const stats = { scope: "displayPage", userMessages: 0, assistantMessages: 0, toolCalls: 0, totalMessages: messages.length, tokens, cost: 0 };
  for (const message of messages) {
    if (message.role === "user") stats.userMessages++;
    if (message.role === "assistant") {
      stats.assistantMessages++;
      for (const block of message.content) if (block.type === "toolCall") stats.toolCalls++;
    }
    if (message.role !== "assistant" && message.role !== "toolResult") continue;
    const usage = message.usage;
    if (!usage) continue;
    tokens.input += usage.input;
    tokens.output += usage.output;
    tokens.cacheRead += usage.cacheRead;
    tokens.cacheWrite += usage.cacheWrite;
    stats.cost += usage.cost.total;
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return stats;
}

export interface HistoricalPreview { leafEntryId: string; start?: number; targetMessage?: string }

/** Translate visible branch positions into a reverse scan limit. Explicit offsets take precedence
 * over turn boundaries, except that an offset past the end requests the default page. */
function pageWindow(branch: IndexedEntry[], id: string, request?: HistoricalPreview) {
  let total = 0;
  let targetPosition: number | undefined;
  let targetMessageId: string | undefined;
  const target = request?.targetMessage;
  for (const row of branch) {
    if (!row.visible) continue;
    if (row.visible !== 1) return;
    total++;
    // As in resolveDisplayMessageIndex, legacy targets are one-based visible positions. Short
    // IDs always use file ordinals. Keep neither an ID table nor off-page message bodies.
    if (!target || targetPosition !== undefined) continue;
    if (target !== String(total) && target !== sessionMessageId(id, row.ordinal)) continue;
    targetPosition = total;
    targetMessageId = sessionMessageId(id, row.ordinal);
  }
  const offset = request?.start;
  const start = offset !== undefined && Number.isInteger(offset) ? Math.max(0, offset) : undefined;
  const exact = start !== undefined && start < total;
  const end = start === undefined && targetPosition !== undefined ? targetPosition : total;
  const count = exact ? total - start : DISPLAY_PAGE_SIZE + total - end;
  return { total, count, exact, targetMessageId };
}

async function displayPage(index: SessionFileIndex, id: string, contextWindow: ContextWindow, historical?: HistoricalPreview) {
  // A pin to the latest entry still describes the current conversation. Retain its SDK fallback.
  if (historical && (historical.leafEntryId === index.leafId || !index.get(historical.leafEntryId))) return;
  const current = index.branch();
  const branch = historical ? index.branch(historical.leafEntryId) : current;
  const page = pageWindow(branch, id, historical);
  if (!page) return;
  const messages: DisplayMessages = [];
  const steering = new Set<string>();
  let model: { provider: string; id: string } | null = null;
  let thinkingLevel: string | undefined;
  // The session's model and thinking level follow the current path. Inspect its divergent
  // suffix first, then visit shared entries once while projecting the requested branch.
  let shared = branch.length;
  if (historical) {
    shared = 0;
    while (shared < branch.length && branch[shared].id === current[shared]?.id) shared++;
    for (let i = current.length - 1; i >= shared; --i) {
      const row = current[i];
      if (i && current[i - 1].ordinal >= row.ordinal) return;
      if (i && row.isMessage && (model || !row.visible)) continue;
      const entry = await index.read(row);
      if (!i && entry.parentId !== null) return;
      if (entry.type === "custom" && entry.customType !== STEERING_MESSAGE_TYPE) return;
      if (entry.type === "model_change") model ??= { provider: entry.provider, id: entry.modelId };
      if (entry.type === "message" && entry.message.role === "assistant") model ??= { provider: entry.message.provider, id: entry.message.model };
      if (entry.type === "thinking_level_change") thinkingLevel ??= entry.thinkingLevel;
    }
  }
  let complete = false;
  let skippedMessages = false;
  for (let i = branch.length - 1; i >= 0; --i) {
    const row = branch[i];
    if (i && branch[i - 1].ordinal >= row.ordinal) return;
    // Continue through metadata for thinking changes, steering markers and incompatible state.
    // A missing parent would silently truncate branch(), so validate its first record too.
    // Historical question groups span the entire pinned branch. Check off-page calls too,
    // but keep their bodies out of the response and the page statistics.
    if (i && row.isMessage && ((!historical && complete) || !row.visible)) {
      if (row.visible && i < shared) skippedMessages = true;
      continue;
    }
    const entry = await index.read(row);
    if (!i && entry.parentId !== null) return;
    switch (entry.type) {
      case "session_info": case "label": case "usage": continue;
      case "model_change":
        if (i < shared && !skippedMessages) model ??= { provider: entry.provider, id: entry.modelId };
        continue;
      case "thinking_level_change":
        if (i < shared) thinkingLevel ??= entry.thinkingLevel;
        continue;
      case "custom": {
        if (entry.customType !== STEERING_MESSAGE_TYPE) return;
        const target = (entry.data as { entryId?: unknown } | undefined)?.entryId;
        if (typeof target !== "string") return;
        steering.add(target);
        continue;
      }
      case "custom_message":
        if (entry.customType !== PROJECT_INSTRUCTIONS_TYPE) return;
        break;
      case "message": case "branch_summary": break;
      default: return; // Compaction stats and edits require more than a page of entries.
    }
    if (!row.visible || (complete && !historical)) continue;
    const [message] = visibleMessages(entry);
    if (message.role === "assistant") {
      if (!Array.isArray(message.content) || message.content.some((block) => block.type === "toolCall" && interactiveTools.has(block.name))) return;
      if (i < shared && message.provider && message.model) model ??= { provider: message.provider, id: message.model };
    }
    if (message.role === "toolResult" && interactiveTools.has(message.toolName)) return;
    if (message.role === "custom" && message.customType !== PROJECT_INSTRUCTIONS_TYPE) return;
    if (complete) continue;
    messages.push({
      ...message, entryId: row.id, messageId: sessionMessageId(id, row.ordinal),
      ...(message.role === "custom" ? { instructions: true } : {}),
      ...(message.role === "assistant" && !historical ? { contextWindow: contextWindow(message.provider, message.model) } : {}),
      ...(message.role === "user" && steering.has(row.id) ? { steering: true } : {}),
    });
    complete = messages.length >= page.count && (page.exact || isDisplayPageBoundary(message));
  }
  if (!messages.length) return;
  messages.reverse();
  const totalDisplayMessages = page.total;
  const messageNumberOffset = totalDisplayMessages - messages.length;
  // Mirror cachedSnapshotForDisplay. Never infer live controls, approvals or rollback from a file.
  return {
    id, name: index.name, messages, messageNumberOffset, totalDisplayMessages, hasEarlierMessages: messageNumberOffset > 0,
    leafEntryId: historical?.leafEntryId, targetMessageId: page.targetMessageId,
    model, thinkingLevel: thinkingLevel ?? "off", availableThinkingLevels: [], stats: displayStats(messages),
    isIdle: true, isStreaming: false, queue: [], queueRevision: 0, questions: [], backgroundQuestions: [], approvals: [],
    waitingForAnswer: false, waitingForApproval: false,
  };
}

/** No SDK session, extension discovery, writable workspace initialization or retained file index. */
export async function readSessionPreview(workspace: WorkspaceDefinition, id: string, contextWindow: ContextWindow, signal: AbortSignal, historical?: HistoricalPreview) {
  let directory = workspace.path;
  for (const part of [".arkcode", "agents", "sessions"]) {
    directory = join(directory, part);
    if (!(await lstat(directory)).isDirectory()) return;
  }
  signal.throwIfAborted();
  const path = SessionManager.findById(workspace.path, id, directory);
  if (!path) return;
  return withSessionFileIndex(path, id, signal, (index) => displayPage(index, id, contextWindow, historical));
}
