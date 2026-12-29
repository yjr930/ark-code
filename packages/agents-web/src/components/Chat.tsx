import { FormEvent, Fragment, createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useId, type ClipboardEvent as ReactClipboardEvent, type ReactNode, type WheelEvent as ReactWheelEvent } from "react";
import { createPortal } from "react-dom";
import { Archive, ArrowDown, ArrowUp, BookOpen, Check, ChevronDown, ChevronLeft, ChevronUp, CircleStop, Clock3, Copy, File as FileIcon, FileText, GitFork, Info, Link2, LoaderCircle, Paperclip, Pencil, RefreshCw, RotateCcw, Search, ShieldAlert, Sparkles, Trash2, TriangleAlert, Undo2, UserRound, X } from "lucide-react";
import { api, websocketUrl } from "../api";
import { connectTimeoutMs, connectionWatchdogIntervalMs, isConnectionStale, reconnectDelay } from "../connection-retry";
import { buildConversationSegments, buildToolCallGroups, toolCallLabel, toolSequenceToggleAnchor, type ToolCallGroup } from "../conversation";
import { conversationSticksToBottom } from "../conversation-scroll";
import { formatMessageTime } from "../message-time";
import { internalMessageLink, internalSessionLink, sessionPermalink } from "../permalinks";
import { cacheSessionSnapshot, cacheSessionUiState, getCachedSessionSnapshot, getCachedSessionUiState, sessionCacheKey, type CachedSessionAttachment, type QuestionDraftByIndex, type QuestionDraftMap } from "../session-cache";
import { OUTBOX_ACK_TIMEOUT_MS, OUTBOX_MAX_AUTO_ATTEMPTS, type OutboxMessage } from "../../../agents/src/common/outbox";
import { capOutbox, outboxAttachmentFiles, outboxDisplayText, OUTBOX_CONNECTION_LOST_ERROR, OUTBOX_CONNECTION_NOT_READY_ERROR, OUTBOX_REJECTED_ERROR, OUTBOX_UNCONFIRMED_ERROR } from "../outbox";
import { applyAssistantUpdate, mergeAgentSnapshot, type AssistantUpdate } from "../streaming";
import type { AgentMessage, AgentSnapshot, ContentBlock, ModelPresetSettings, ModelSpeed, QueuedMessage, QueueState, QuestionAnswer, QuestionGroupState, SessionActivity, SessionInfo, SessionModelOption, SessionRuntimeStatus, SubagentRun, ToolApprovalRequest, Workspace } from "../types";
import { Markdown } from "./Markdown";
import { PreviewImage } from "../../../agents/src/ui/conversation/preview-image";
import { NameDialog } from "./NameDialog";
import { Select } from "./Select";
import { ComposerSuggest } from "./ComposerSuggest";
import { applySuggestion, detectTrigger, filterSuggestItems, splitMcpQuery, type SuggestItem, type Trigger } from "../composer-suggest";
import { autonameCommandArguments, compactCommandInstructions, reloadCommandArguments, withBuiltinCommands } from "../slash-commands";
import { SubagentBadge, SubagentList, SessionReference } from "./SubagentRun";
import { SessionFindBar } from "./SessionFindBar";
import { IS_MAC_CLIENT, SESSION_FIND_SHORTCUT } from "../keyboard";
import { QuestionCard } from "./QuestionCard";
import { BackgroundQuestions } from "./BackgroundQuestions";
import { ToolApprovalCard } from "./ToolApprovalCard";
import { subagentCallTasks, subagentElapsedMs, subagentFinished, subagentListItems, subagentResultTasks, subagentStateLabel, type SubagentCallTask, type SubagentListItem } from "../subagent-view";
import { pinnedPiArkLink } from "../../../agent-service/src/internal-links";

const RoleLabels = createContext({ user: "User", assistant: "AI" });
const SubagentRunsContext = createContext<SubagentRun[]>([]);
const LiveNestedToolsContext = createContext<ReadonlyMap<string, readonly string[]>>(new Map());
const OpenMemoryContext = createContext<((proposalId: string) => void) | undefined>(undefined);

interface QuestionUi {
  groups: Map<string, QuestionGroupState>;
  busyId?: string;
  drafts: QuestionDraftMap;
  onDraftChange: (toolCallId: string, drafts: QuestionDraftByIndex) => void;
  onAnswer: (toolCallId: string, answers: QuestionAnswer[]) => void;
  onDismiss: (toolCallId: string) => void;
}

const QuestionUiContext = createContext<QuestionUi | undefined>(undefined);

interface ToolApprovalUi {
  /** Pending approvals grouped by the tool call that shows the card: the bash call, or the parent `subagent` call. */
  byToolCall: Map<string, ToolApprovalRequest[]>;
  busyId?: string;
  onDecide: (approvalId: string, approve: boolean) => void;
}

const ToolApprovalUiContext = createContext<ToolApprovalUi | undefined>(undefined);

const SUPPORTED_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const SLOW_TOOL_RUNNING_MS = 5000;
/** After this many failed connects the header status turns into an error state and a notice names the unreachable service. */
const connectFailureNoticeLimit = 3;
type ChatWidth = "compact" | "wide" | "full";
type PendingAttachment = CachedSessionAttachment;
type DisclosureChange = (key: string, open: boolean) => void;
interface ComposerSuggestState { trigger: Trigger; items: SuggestItem[]; selected: number; loading: boolean; truncated: boolean }
interface CommandNotice { kind: "working" | "success" | "error"; message: string }
type OptimisticQueueOperation =
  | { id: string; type: "update"; itemId: string; update: { direction?: "up" | "down"; mode?: "steering" | "followUp" } }
  | { id: string; type: "remove"; itemId: string }
  | { id: string; type: "merge-follow-ups" };

function applyQueueOperation(queue: QueuedMessage[], operation: OptimisticQueueOperation): QueuedMessage[] {
  const next = queue.map((item) => ({ ...item }));
  if (operation.type === "remove") return next.filter((item) => item.id !== operation.itemId);
  if (operation.type === "merge-follow-ups") {
    const followUps = next.filter((item) => item.mode === "followUp");
    if (followUps.length < 2) return next;
    const firstFollowUpIndex = next.findIndex((item) => item.mode === "followUp");
    const merged = { ...followUps[0], text: followUps.map((item) => item.text).join("\n\n") };
    const withoutFollowUps = next.filter((item) => item.mode !== "followUp");
    withoutFollowUps.splice(firstFollowUpIndex, 0, merged);
    return withoutFollowUps;
  }
  const index = next.findIndex((item) => item.id === operation.itemId);
  if (index < 0) return next;
  const item = next[index];
  if (operation.update.mode && operation.update.mode !== item.mode) {
    next.splice(index, 1);
    item.mode = operation.update.mode;
    let insertAt = next.length;
    if (item.mode === "steering") {
      insertAt = 0;
      for (let queuedIndex = next.length - 1; queuedIndex >= 0; queuedIndex -= 1) if (next[queuedIndex].mode === "steering") { insertAt = queuedIndex + 1; break; }
    }
    next.splice(insertAt, 0, item);
  } else if (operation.update.direction) {
    const siblings = next.map((queued, queuedIndex) => queued.mode === item.mode ? queuedIndex : -1).filter((queuedIndex) => queuedIndex >= 0);
    const siblingIndex = siblings.indexOf(index);
    const targetSibling = operation.update.direction === "up" ? siblingIndex - 1 : siblingIndex + 1;
    if (targetSibling >= 0 && targetSibling < siblings.length) {
      const targetIndex = siblings[targetSibling];
      [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
    }
  }
  return next;
}

function applyQueueOperations(queue: QueuedMessage[], operations: OptimisticQueueOperation[]): QueuedMessage[] {
  return operations.reduce(applyQueueOperation, queue);
}

function blocks(content: AgentMessage["content"]): ContentBlock[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content || [];
}

function messageMarkdown(message: AgentMessage): string {
  return blocks(message.content).filter((block) => block.type === "text" && block.text).map((block) => block.text).join("\n\n");
}

function hasReasoning(message: AgentMessage): boolean {
  return blocks(message.content).some((block) => block.type === "thinking" && block.thinking?.trim());
}

function hasTextOrImage(message: AgentMessage): boolean {
  return blocks(message.content).some((block) => block.type === "text" ? Boolean(block.text?.trim()) : block.type === "image");
}

function matchesToolResult(call: ContentBlock, result: AgentMessage | undefined): result is AgentMessage {
  if (result?.role !== "toolResult") return false;
  return call.id && result.toolCallId ? call.id === result.toolCallId : true;
}

function pendingMemoryProposalId(result?: AgentMessage, callName?: string): string | undefined {
  if (result?.role !== "toolResult" || result.isError || (result.toolName || callName) !== "memory_propose") return;
  const extract = (value: unknown) => value && typeof value === "object" && "status" in value && value.status === "pending" && "proposalId" in value && typeof value.proposalId === "string" ? value.proposalId.trim() || undefined : undefined;
  const fromDetails = extract(result.details);
  if (fromDetails) return fromDetails;
  for (const block of blocks(result.content)) {
    if (block.type !== "text" || !block.text) continue;
    try { const id = extract(JSON.parse(block.text)); if (id) return id; } catch { /* Normal tool output need not be JSON. */ }
  }
}

function ReviewMemoryAction({ proposalId }: { proposalId: string }) {
  const openMemory = useContext(OpenMemoryContext);
  return openMemory ? <div className="feed-memory-action"><span>Memory suggestion</span><button type="button" className="secondary-button" onClick={() => openMemory(proposalId)}><BookOpen size={14} />Review memory</button></div> : null;
}

function toolCallPreview(call: ContentBlock): string {
  const argumentsValue = call.arguments || {};
  for (const key of ["command", "path", "filePath", "file_path", "query", "pattern", "url"]) {
    const value = argumentsValue[key];
    if (typeof value === "string" && value.trim()) return value.trim().replace(/\s+/g, " ");
  }
  return JSON.stringify(argumentsValue);
}

function toolResultPreview(message: AgentMessage): string {
  const text = blocks(message.content).find((block) => block.type === "text" && block.text?.trim())?.text;
  if (text) return text.trim().replace(/\s+/g, " ");
  if (blocks(message.content).some((block) => block.type === "image")) return "Image result";
  return "Empty result";
}

function formatToolArgumentValue(value: unknown, depth = 0): string {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const indent = "  ".repeat(depth);
  if (Array.isArray(value)) return value.length ? value.map((item) => typeof item === "object" && item !== null ? `${indent}-\n${formatToolArgumentValue(item, depth + 1)}` : `${indent}- ${formatToolArgumentValue(item, 0)}`).join("\n") : "No values";
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length ? entries.map(([key, item]) => typeof item === "object" && item !== null ? `${indent}${key}:\n${formatToolArgumentValue(item, depth + 1)}` : `${indent}${key}: ${formatToolArgumentValue(item, 0)}`).join("\n") : "No values";
  }
  return String(value);
}

function MessageLinkButton({ messageId, label, onCopyLink }: { messageId?: string; label?: string; onCopyLink: (messageId: string) => void }) {
  const [copied, setCopied] = useState(false);
  const [tooltip, setTooltip] = useState<{ left: number; top: number; above: boolean }>();
  const tooltipId = useId();
  useEffect(() => {
    if (!tooltip) return;
    const hide = () => setTooltip(undefined);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => { window.removeEventListener("scroll", hide, true); window.removeEventListener("resize", hide); };
  }, [tooltip]);
  if (!messageId) return null;
  const showTooltip = (element: HTMLButtonElement) => {
    const box = element.getBoundingClientRect();
    const above = box.top > 36;
    setTooltip({ left: Math.max(100, Math.min(window.innerWidth - 100, box.left + box.width / 2)), top: above ? box.top - 7 : box.bottom + 7, above });
  };
  return <><button type="button" className={`message-link-button ${label ? "message-source-link" : ""}`} aria-describedby={tooltip ? tooltipId : undefined} aria-label={copied ? "Internal link copied" : `Copy internal link for message ${messageId}`} onMouseEnter={(event) => showTooltip(event.currentTarget)} onMouseLeave={() => setTooltip(undefined)} onFocus={(event) => showTooltip(event.currentTarget)} onBlur={() => setTooltip(undefined)} onClick={() => { onCopyLink(messageId); setCopied(true); window.setTimeout(() => setCopied(false), 1200); }}>{label && <code>{label}</code>}{copied ? <Check size={12} /> : <Link2 size={12} />}</button>{tooltip && createPortal(<div className={`message-link-tooltip ${tooltip.above ? "above" : ""}`} role="tooltip" id={tooltipId} style={{ left: tooltip.left, top: tooltip.top }}>{copied ? "Link copied" : "Copy Ark Code link"}</div>, document.body)}</>;
}

function MessageSourceLinks({ sources, onCopyLink, children }: { sources: Array<{ label: string; messageId?: string }>; onCopyLink: (messageId: string) => void; children?: ReactNode }) {
  const availableSources = sources.filter((source): source is { label: string; messageId: string } => Boolean(source.messageId));
  return availableSources.length || children ? <div className="feed-source-links">{availableSources.map((source) => <MessageLinkButton label={source.label} messageId={source.messageId} onCopyLink={onCopyLink} key={`${source.label}-${source.messageId}`} />)}{children}</div> : null;
}

function FeedTextMetrics({ message }: { message: AgentMessage }) {
  const contextTokens = message.usage?.totalTokens || (message.usage ? message.usage.input + message.usage.output + message.usage.cacheRead + message.usage.cacheWrite : 0);
  const contextPercent = message.contextWindow && contextTokens ? contextTokens / message.contextWindow * 100 : undefined;
  return <div className="feed-text-metrics"><span>{message.responseModel || message.model || "Unknown model"}</span>{message.contextWindow && <span>Context {contextPercent?.toFixed(1) || "0.0"}%</span>}{message.usage && <span>I/{number(message.usage.input)} O/{number(message.usage.output)}</span>}</div>;
}

function hasMessageMetrics(message: AgentMessage | undefined): message is AgentMessage {
  return Boolean(message && (message.responseModel || message.model || message.contextWindow || message.usage));
}

function FeedTextMeta({ message, messageId, onCopyLink }: { message: AgentMessage; messageId?: string; onCopyLink: (messageId: string) => void }) {
  const completed = message.role !== "assistant" || Boolean(message.stopReason && message.stopReason !== "pending");
  const roles = useContext(RoleLabels);
  return <div className="feed-text-meta"><MessageSourceLinks sources={[{ label: roles.assistant, messageId }]} onCopyLink={onCopyLink} />{completed && <FeedTextMetrics message={message} />}</div>;
}

function MessageTime({ timestamp, className = "" }: { timestamp?: number; className?: string }) {
  const time = formatMessageTime(timestamp);
  return time ? <time className={`message-time ${className}`} dateTime={time.dateTime}>{time.label}</time> : null;
}

function FeedTextFooter({ message, messageId, infoOpen, onInfoToggle, onCopyLink, onFork }: { message: AgentMessage; messageId?: string; infoOpen: boolean; onInfoToggle: () => void; onCopyLink: (messageId: string) => void; onFork: (entryId: string) => void }) {
  const [markdownCopied, setMarkdownCopied] = useState(false);
  const completed = message.role !== "assistant" || Boolean(message.stopReason && message.stopReason !== "pending");
  const markdown = messageMarkdown(message);
  const roles = useContext(RoleLabels);
  const informationLabel = messageId ? `${roles.assistant} message ${messageId}` : `streaming ${roles.assistant} message`;
  return <div className="feed-text-footer">{infoOpen && <FeedTextMeta message={message} messageId={messageId} onCopyLink={onCopyLink} />}<div className="feed-text-actions"><MessageTime timestamp={message.timestamp} />{completed && message.entryId && <><button type="button" className="icon-tooltip" aria-label={markdownCopied ? "Markdown copied" : "Copy Markdown"} data-tooltip={markdownCopied ? "Markdown copied" : "Copy Markdown"} disabled={!markdown} onClick={() => void navigator.clipboard.writeText(markdown).then(() => { setMarkdownCopied(true); window.setTimeout(() => setMarkdownCopied(false), 1200); })}>{markdownCopied ? <Check size={13} /> : <Copy size={13} />}</button><button type="button" className="icon-tooltip" aria-label="Fork session" data-tooltip="Fork session" onClick={() => onFork(message.entryId!)}><GitFork size={13} /></button></>}<button type="button" className="icon-tooltip" aria-label={infoOpen ? `Hide information for ${informationLabel}` : `Show information for ${informationLabel}`} aria-expanded={infoOpen} data-tooltip={infoOpen ? "Hide message information" : "Show message information"} onClick={onInfoToggle}><Info size={13} /></button></div></div>;
}

function compactDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) return "—";
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.floor(durationMs / 60_000)}m ${Math.round(durationMs % 60_000 / 1000)}s`;
}

function formatCallDuration(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 3600) return `${Math.round(seconds)}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.round(seconds % 3600 / 60)}m`;
}

function formatLatency(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)} s`;
  return `${Math.floor(milliseconds / 60_000)}m ${Math.round(milliseconds % 60_000 / 1000)}s`;
}

function ModelCallTime({ milliseconds, description }: { milliseconds?: number; description: string }) {
  if (!milliseconds || milliseconds <= 0) return null;
  return <span className="session-model-time" title={description}> / {formatCallDuration(milliseconds)}</span>;
}

function ModelSpeedCell({ speed }: { speed?: ModelSpeed }) {
  if (speed?.ttftMs === undefined || speed.tokensPerSecond === undefined) return <dd title="No model request measured by this Server process">—</dd>;
  const requests = speed.requests === 1 ? "1 model request" : `${speed.requests} model requests`;
  const title = speed.live ? "Time to first token and output tokens per second on the streaming response; output tokens are estimated" : `Median time to first token and total output tokens per second, measured over the last ${requests}`;
  return <dd title={title}>{formatLatency(speed.ttftMs)} / {speed.live ? "≈" : ""}{speed.tokensPerSecond.toFixed(1)} tok/s</dd>;
}

function SessionActivityRow({ activity }: { activity: SessionActivity }) {
  const running = activity.status === "running";
  const error = activity.status === "error";
  const label = activity.kind === "reload" ? running ? "Reloading session resources" : error ? "Reload failed" : "Session resources reloaded" : running ? "Compacting context" : error ? "Compaction failed" : "Context compacted";
  return <div className={`session-activity ${activity.kind} ${activity.status}`} role="status" aria-live="polite">
    <span className="session-activity-icon">{running ? <LoaderCircle size={15} className="session-activity-spinner" /> : error ? <TriangleAlert size={15} /> : activity.kind === "reload" ? <RefreshCw size={15} /> : <Check size={15} />}</span>
    <div className="session-activity-copy"><strong>{label}</strong>{activity.detail && <span>{activity.detail}</span>}</div>
    {!running && activity.durationMs !== undefined && <span className="session-activity-duration">{compactDuration(activity.durationMs)}</span>}
  </div>;
}

function CompactOverview({ message }: { message: AgentMessage }) {
  const stats = message.compaction;
  const estimate = (tokens: number | undefined) => tokens === undefined ? "—" : `≈${Math.round(tokens)}`;
  return <div className="compact-overview"><div className="compact-title"><strong>Compact</strong><span>Duration {compactDuration(stats?.durationMs)}</span></div><div className="compact-context"><span>Before <b>{message.tokensBefore === undefined ? "—" : Math.round(message.tokensBefore)}</b></span><span aria-hidden="true">→</span><span>After <b>{estimate(stats?.tokensAfter)}{stats && stats.systemPromptTokens === undefined ? " + system" : ""}</b> tokens</span></div><div className="compact-breakdown"><span>System prompt <b>{estimate(stats?.systemPromptTokens)}</b></span><span>Summary <b>{estimate(stats?.summaryTokens)}</b></span><span>Retained <b>{estimate(stats?.retainedTokens)}</b></span></div></div>;
}

/** What one card of a `subagent` call shows: the delegated task, its tool input and its stored result. */
interface SubagentCard { task: SubagentCallTask; input: Record<string, unknown>; result?: SubagentRun["tasks"][number] }

/** Start clock and running duration of one delegated task. Only this card re-renders on each tick. */
function SubagentRuntime({ task }: { task: SubagentCallTask }) {
  const running = task.state === "running";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || !task.startedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, task.startedAt]);
  const started = task.startedAt ? new Date(task.startedAt) : undefined;
  const elapsed = subagentElapsedMs(task, now);
  if (!started || !Number.isFinite(started.getTime()) || elapsed === undefined) return null;
  const clock = started.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  return <span className="feed-tool-runtime"><span className="feed-tool-runtime-start"><time dateTime={task.startedAt} title={started.toLocaleString()}>{clock}</time><span aria-hidden="true">·</span></span><span className="feed-tool-runtime-elapsed">{formatCallDuration(Math.max(0, elapsed))}</span></span>;
}

/** One delegated task that is still queued or running, re-listed at the end of an idle parent conversation. */
function IdleSubagentRow({ item }: { item: SubagentListItem }) {
  return <SessionReference className="subagent-live-row" link={item.sessionLink} title={item.error || `Open subagent session: ${item.title}`}><GitFork size={13} /><strong>{item.title}</strong><span className={`subagent-live-state state-${item.state}`}>{subagentStateLabel(item.state)}</span><SubagentRuntime task={{ title: item.title, state: item.state, startedAt: item.startedAt, finishedAt: item.finishedAt }} /></SessionReference>;
}

/**
 * Five-line clamp of the text blocks of one user message. The measurement compares the content height
 * with the clamped box height and repeats whenever the wrapped text height changes, so a short message
 * never shows a toggle and a long message keeps its toggle while it stays expanded.
 */
function UserTextClamp({ stateKey, disclosureOpen, target, onDisclosureChange, children }: { stateKey: string; disclosureOpen?: boolean; target: boolean; onDisclosureChange: DisclosureChange; children: ReactNode }) {
  const clampRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const expanded = disclosureOpen ?? target;
  useLayoutEffect(() => {
    const clamp = clampRef.current;
    const body = bodyRef.current;
    if (!clamp || !body) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(window.getComputedStyle(clamp).lineHeight);
      const limit = Number.isFinite(lineHeight) ? Math.min(clamp.clientHeight, lineHeight * 5) : clamp.clientHeight;
      setOverflowing(clamp.scrollHeight > limit + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(clamp);
    observer.observe(body);
    return () => observer.disconnect();
  }, [expanded]);
  return <>
    <div ref={clampRef} className={`user-text-clamp ${expanded ? "expanded" : ""} ${overflowing ? "clipped" : ""}`}><div ref={bodyRef} className="user-text-clamp-body">{children}</div></div>
    {overflowing && <button type="button" className="user-text-toggle" aria-expanded={expanded} onClick={() => onDisclosureChange(stateKey, !expanded)}>{expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}{expanded ? "Show less" : "Show more"}</button>}
  </>;
}

function toolStatusIcon(status: string) {
  const key = status.toLowerCase();
  const light = key === "completed" || key === "result" || key === "failed";
  const Icon = key === "running" ? LoaderCircle : key === "queued" ? Clock3 : key === "cancelled" || key === "interrupted" ? X : key === "saved" ? Archive : Check;
  return <span className={`feed-tool-status-icon status-${key}`} role="img" aria-label={status} title={status}>{light ? <i className="feed-tool-status-light" aria-hidden="true" /> : <Icon size={13} className={key === "running" ? "feed-tool-status-spinner" : undefined} />}</span>;
}

/** One card per delegated task: the card opens that child Session and expands its own input and result. */
function SubagentToolSummary({ task, status, open, onToggle }: { task?: SubagentCallTask; status: string; open: boolean; onToggle: () => void }) {
  const title = task?.title || "Subagent";
  const header = <>
    {toolStatusIcon(status)}
    <strong>subagent</strong>
    <code className="feed-tool-title" title={title}>{title}</code>
    {task && <SubagentRuntime task={task} />}
  </>;
  return <span className="feed-tool-split">
    {task?.sessionLink ? <SessionReference link={task.sessionLink} leafEntryId={task.resultLeafEntryId} className="feed-tool-session feed-tool-jump" title={`Open subagent session: ${title}`}>{header}</SessionReference> : <span className="feed-tool-session">{header}</span>}
    <button type="button" className="feed-tool-expand" aria-expanded={open} title={open ? "Hide tool details" : "Show tool details"} onClick={(event) => { event.preventDefault(); onToggle(); }}>{open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</button>
  </span>;
}

function SubagentTaskResult({ task, onImageOpen }: { task: SubagentRun["tasks"][number]; onImageOpen: (source: string, alt: string) => void }) {
  if (task.result) return <><Markdown source={task.result} className="message-markdown" onImageOpen={onImageOpen} />{task.truncated && <p className="feed-tool-note">Result truncated</p>}</>;
  if (task.error) return <p className="feed-tool-note">{task.error}</p>;
  return <p className="feed-tool-note">{subagentStateLabel(task.state)}</p>;
}

function ToolFeedItem({ call, callTimestamp, result, summaryMessage, messageId, resultMessageId, renderResultAnchor = true, subagent, metaMessage, target, stateKey, disclosureOpen, onDisclosureChange, onImageOpen, onCopyLink }: { call?: ContentBlock; callTimestamp?: number; result?: AgentMessage; summaryMessage?: AgentMessage; messageId?: string; resultMessageId?: string; renderResultAnchor?: boolean; subagent?: SubagentCard; metaMessage?: AgentMessage; target: boolean; stateKey: string; disclosureOpen?: boolean; onDisclosureChange: DisclosureChange; onImageOpen: (source: string, alt: string) => void; onCopyLink: (messageId: string) => void }) {
  const previousRunningRef = useRef(Boolean(call && !result));
  const targetOpenedRef = useRef(false);
  const isSummary = Boolean(summaryMessage);
  const isCompaction = summaryMessage?.role === "compactionSummary";
  const isSubagentTool = call?.name === "subagent" || result?.toolName === "subagent";
  const liveNestedTools = useContext(LiveNestedToolsContext);
  const callId = call?.id || result?.toolCallId;
  const name = isSummary ? isCompaction ? "Compact" : "Branch summary" : toolCallLabel(call, result, callId ? liveNestedTools.get(callId) : undefined);
  const showsCodemodeTools = name.startsWith("[codemode] ");
  const labelClass = showsCodemodeTools ? "feed-codemode-label" : name.startsWith("mcp - ") ? "feed-mcp-label" : undefined;
  const preview = isSummary ? isCompaction && summaryMessage?.tokensBefore ? `${number(summaryMessage.tokensBefore)} tokens before compact` : "Saved conversation context" : call ? toolCallPreview(call) : result ? toolResultPreview(result) : "{}";
  const status = isSummary ? "Saved" : subagent?.task.state ? subagentStateLabel(subagent.task.state) : result?.isError ? "Failed" : call ? result ? "Completed" : "Running" : "Result";
  const statusClass = `status-${status.toLowerCase()}`;
  const argumentEntries = subagent && Object.keys(subagent.input).length > 0 ? Object.entries(subagent.input) : Object.entries(call?.arguments || {});
  const running = Boolean(call && !result);
  const proposalId = pendingMemoryProposalId(result, call?.name);
  const sources = [{ label: isSummary ? "Message" : call ? "Call" : "Result", messageId }, ...(resultMessageId ? [{ label: "Result", messageId: resultMessageId }] : [])];
  useLayoutEffect(() => {
    if (target && !running && !targetOpenedRef.current) {
      targetOpenedRef.current = true;
      if (disclosureOpen !== true) onDisclosureChange(stateKey, true);
    } else if (running && !previousRunningRef.current) onDisclosureChange(stateKey, false);
    previousRunningRef.current = running;
  }, [disclosureOpen, onDisclosureChange, running, stateKey, target]);
  const open = disclosureOpen ?? (target && !running);
  const questionUi = useContext(QuestionUiContext);
  const question = !isSummary && call?.id ? questionUi?.groups.get(call.id) : undefined;
  const approvalUi = useContext(ToolApprovalUiContext);
  const approvalCards = call?.id ? approvalUi?.byToolCall.get(call.id) || [] : [];
  if (!isSummary && (call?.name === "question_background" || result?.toolName === "question_background")) return null;
  if (question) return <div className={`feed-tool-item question-tool-item ${target ? "permalink-target" : ""}`}>
    {resultMessageId && <span id={`message-${resultMessageId}`} data-message-id={resultMessageId} data-message-role="toolResult" data-entry-id={result?.entryId} className="message-inline-anchor" />}
    <QuestionCard group={question} busy={questionUi?.busyId === question.toolCallId} drafts={questionUi?.drafts?.[question.toolCallId]} onDraftsChange={(next) => questionUi?.onDraftChange(question.toolCallId, next)} onSubmit={(answers) => questionUi?.onAnswer(question.toolCallId, answers)} onDismiss={() => questionUi?.onDismiss(question.toolCallId)} />
  </div>;
  return <div className="feed-tool-item">
    {renderResultAnchor && resultMessageId && <span id={`message-${resultMessageId}`} data-message-id={resultMessageId} data-message-role="toolResult" data-entry-id={result?.entryId} className="message-inline-anchor" />}
    <details open={open} onToggle={(event) => { if (event.currentTarget.open !== open) onDisclosureChange(stateKey, event.currentTarget.open); }} className={`feed-tool-details ${statusClass} ${isCompaction ? "is-compaction" : ""} ${isSubagentTool ? "is-subagent-tool" : ""} ${target ? "permalink-target" : ""}`}><summary onClick={(event) => { if ((event.target as Element).closest(".feed-tool-jump")) event.preventDefault(); }}>{isSubagentTool && !isSummary ? <SubagentToolSummary task={subagent?.task} status={status} open={open} onToggle={() => onDisclosureChange(stateKey, !open)} /> : <>{toolStatusIcon(status)}{isCompaction && summaryMessage ? <CompactOverview message={summaryMessage} /> : <><strong className={labelClass} title={labelClass ? name : undefined}>{name}</strong>{!showsCodemodeTools && <code title={preview}>{preview}</code>}</>}</>}</summary><div className="feed-tool-content"><MessageSourceLinks sources={sources} onCopyLink={onCopyLink}>{hasMessageMetrics(metaMessage) && <FeedTextMetrics message={metaMessage} />}</MessageSourceLinks>{call && <section><strong>Arguments</strong><div className="feed-tool-arguments">{argumentEntries.length > 0 ? argumentEntries.map(([key, value]) => <div key={key}><h5>{key}</h5><pre>{formatToolArgumentValue(value)}</pre></div>) : <p>No arguments</p>}</div></section>}{result && <section><strong>Result</strong><div>{subagent?.result ? <SubagentTaskResult task={subagent.result} onImageOpen={onImageOpen} /> : blocks(result.content).map((block, index) => {
      if (block.type === "text") return block.text ? <Markdown source={block.text} className="message-markdown" onImageOpen={onImageOpen} key={index} /> : null;
      if (block.type === "image" && block.data && block.mimeType) { const source = `data:${block.mimeType};base64,${block.data}`; return <button type="button" className="message-image-button" onClick={() => onImageOpen(source, "Tool result image")} key={index}><PreviewImage className="message-image" source={source} alt="Tool result" /></button>; }
      return null;
    })}</div></section>}{isCompaction && summaryMessage?.compaction && <section className="compact-generation-details"><strong>Compaction details</strong><dl><div><dt>Trigger</dt><dd>{summaryMessage.compaction.reason || "—"}</dd></div><div><dt>Duration</dt><dd>{compactDuration(summaryMessage.compaction.durationMs)}</dd></div>{summaryMessage.compaction.summarizerInputTokens !== undefined && <div><dt>Summarizer input tokens</dt><dd>{summaryMessage.compaction.summarizerInputTokens}</dd></div>}{summaryMessage.compaction.summarizerOutputTokens !== undefined && <div><dt>Summarizer output tokens</dt><dd>{summaryMessage.compaction.summarizerOutputTokens}</dd></div>}</dl><p>≈ Token estimates from pi SDK</p></section>}{summaryMessage?.summary && <section><strong>Summary</strong><Markdown source={summaryMessage.summary} className="message-markdown" onImageOpen={onImageOpen} /></section>}{!isSummary && <MessageTime timestamp={result?.timestamp ?? callTimestamp} className="feed-tool-time" />}</div></details>
    {proposalId && <ReviewMemoryAction proposalId={proposalId} />}
    {approvalCards.length > 0 && <div className="feed-tool-approvals">{approvalCards.map((approval) => <ToolApprovalCard request={approval} busy={approvalUi?.busyId === approval.approvalId} onDecide={(approvalId, approve) => approvalUi?.onDecide(approvalId, approve)} key={approval.approvalId} />)}</div>}
  </div>;
}

function AssistantError({ message }: { message: string }) {
  return <div className="feed-assistant-error" role="status"><TriangleAlert size={13} /><span>{message}</span></div>;
}

function ProjectInstructionsCard({ message, stateKey, disclosureOpen, onDisclosureChange }: { message: AgentMessage; stateKey: string; disclosureOpen?: boolean; onDisclosureChange: DisclosureChange }) {
  const open = disclosureOpen ?? false;
  const text = blocks(message.content).filter((block) => block.type === "text" && block.text).map((block) => block.text).join("\n\n");
  return <details open={open} onToggle={(event) => { if (event.currentTarget.open !== open) onDisclosureChange(stateKey, event.currentTarget.open); }} className="feed-instructions-details"><summary><FileText size={13} /><span>Project instructions added to this session</span><small>{text.length} characters</small></summary><pre>{text || "No instruction text was recorded."}</pre></details>;
}

function OutboxStatusLine({ record }: { record: OutboxMessage }) {
  if (record.status === "scheduling") return <span className="outbox-status scheduling"><LoaderCircle className="outbox-spinner" size={12} />Scheduling</span>;
  const label = record.status === "rejected" ? "Rejected" : "Failed";
  return <span className={`outbox-status ${record.status}`}><TriangleAlert size={12} /><strong>{label}</strong>{record.error && <span className="outbox-error">{record.error}</span>}</span>;
}

interface OutboxActionHandlers {
  onCopy: (record: OutboxMessage) => void;
  onEdit: (record: OutboxMessage) => void;
  onResend: (record: OutboxMessage) => void;
  onDismiss: (record: OutboxMessage) => void;
}

function OutboxActions({ record, onCopy, onEdit, onResend, onDismiss }: OutboxActionHandlers & { record: OutboxMessage }) {
  const resendable = record.status === "failed" || record.status === "rejected";
  return <div className="outbox-actions">
    <button type="button" title="Copy message" onClick={() => onCopy(record)}>Copy</button>
    <button type="button" title="Edit message" onClick={() => onEdit(record)}>Edit</button>
    {resendable && <button type="button" title="Resend message" onClick={() => onResend(record)}>Resend</button>}
    <button type="button" title="Dismiss message" onClick={() => onDismiss(record)}>Dismiss</button>
  </div>;
}

function OutboxQueueRow({ record, ...handlers }: OutboxActionHandlers & { record: OutboxMessage }) {
  const text = outboxDisplayText(record);
  return <div className={`queued-message outbox ${record.status}`}>
    <span className="queue-mode followUp">Follow-up</span>
    <div className="outbox-message-body">
      <div className="outbox-message-text" title={text}>{text}</div>
      <OutboxStatusLine record={record} />
    </div>
    <OutboxActions record={record} {...handlers} />
  </div>;
}

function OutboxTranscriptMessage({ record, userLabel, ...handlers }: OutboxActionHandlers & { record: OutboxMessage; userLabel: string }) {
  const text = outboxDisplayText(record);
  return <article className={`feed-source-message feed-user message-user outbox-transcript ${record.status}`}>
    <div className="feed-user-header">
      <div className="feed-user-identity"><div className="feed-user-avatar"><UserRound size={16} /></div><div className="feed-user-label">{userLabel}</div></div>
      <OutboxActions record={record} {...handlers} />
    </div>
    <div className="feed-message-content">
      <div className="outbox-transcript-text" title={text}>{text}</div>
      <OutboxStatusLine record={record} />
    </div>
  </article>;
}

function FeedMessage({ message, hiddenCalls, sequenceToggle, idByMessage, resultByCall, targetMessageId, hideReasoning, canRollback, rollbackTargetId, disclosures, onDisclosureChange, onImageOpen, onCopyLink, onFork, onRollback }: { message: AgentMessage; hiddenCalls?: ReadonlySet<ContentBlock>; sequenceToggle?: { call: ContentBlock; node: ReactNode }; idByMessage: Map<AgentMessage, string | undefined>; resultByCall: Map<ContentBlock, AgentMessage>; targetMessageId?: string; hideReasoning: boolean; canRollback: boolean; rollbackTargetId?: string; disclosures: Record<string, boolean>; onDisclosureChange: DisclosureChange; onImageOpen: (source: string, alt: string) => void; onCopyLink: (messageId: string) => void; onFork: (entryId: string) => void; onRollback: (entryId: string) => void }) {
  const roles = useContext(RoleLabels);
  const subagentRuns = useContext(SubagentRunsContext);
  const messageId = idByMessage.get(message);
  const target = Boolean(messageId && messageId === targetMessageId);
  const messageIdentity = message.entryId || messageId || `${message.role}-${message.timestamp || "pending"}`;
  const textInfoKey = `info:${messageIdentity}`;
  const textInfoOpen = disclosures[textInfoKey] ?? false;
  if (message.instructions === true) { const stateKey = `instructions:${messageIdentity}`; return <article id={messageId ? `message-${messageId}` : undefined} data-message-id={messageId} data-message-role="instructions" data-entry-id={message.entryId} className={`feed-source-message feed-instructions ${target ? "permalink-target" : ""}`}><ProjectInstructionsCard message={message} stateKey={stateKey} disclosureOpen={disclosures[stateKey]} onDisclosureChange={onDisclosureChange} /></article>; }
  if (message.role === "compactionSummary" || message.role === "branchSummary") { const stateKey = `tool:${messageIdentity}`; return <article id={messageId ? `message-${messageId}` : undefined} data-message-id={messageId} data-message-role={message.role} data-entry-id={message.entryId} className={`feed-source-message ${target ? "permalink-target" : ""}`}><ToolFeedItem summaryMessage={message} messageId={messageId} metaMessage={message} target={target} stateKey={stateKey} disclosureOpen={disclosures[stateKey]} onDisclosureChange={onDisclosureChange} onImageOpen={onImageOpen} onCopyLink={onCopyLink} /></article>; }
  if (message.role === "toolResult") { if (message.toolName === "question_background") return null; const stateKey = `tool:${messageIdentity}`; return <article id={messageId ? `message-${messageId}` : undefined} data-message-id={messageId} data-message-role={message.role} data-entry-id={message.entryId} className={`feed-source-message ${target ? "permalink-target" : ""}`}><ToolFeedItem result={message} messageId={messageId} metaMessage={message} target={target} stateKey={stateKey} disclosureOpen={disclosures[stateKey]} onDisclosureChange={onDisclosureChange} onImageOpen={onImageOpen} onCopyLink={onCopyLink} /></article>; }
  const isUser = message.role === "user";
  const isSteering = isUser && message.steering === true;
  // Keep the same parent for interactive cards when reasoning visibility changes.
  const textOrImage = hasTextOrImage(message);
  const showAssistantFooter = message.role === "assistant" && textOrImage;
  const hasText = textOrImage || hasReasoning(message);
  const sourceBlocks = blocks(message.content);
  const toggleInMessage = Boolean(sequenceToggle && sourceBlocks.includes(sequenceToggle.call));
  const contentBlocks = sourceBlocks.map((block, index) => {
    if (block.type === "text") return block.text && (isUser || block.text.trim()) ? <Markdown source={block.text} className="message-markdown feed-text-block" onImageOpen={onImageOpen} key={index} /> : null;
    if (block.type === "image" && block.data && block.mimeType) { const source = `data:${block.mimeType};base64,${block.data}`; return <button type="button" className="message-image-button feed-text-block" onClick={() => onImageOpen(source, "Attached image")} key={index}><PreviewImage className="message-image" source={source} alt="Attached image" /></button>; }
    if (block.type === "thinking") { const stateKey = `reasoning:${messageIdentity}:${index}`; const open = disclosures[stateKey] ?? false; return !hideReasoning && block.thinking?.trim() ? <details open={open} onToggle={(event) => { if (event.currentTarget.open !== open) onDisclosureChange(stateKey, event.currentTarget.open); }} className="thinking feed-text-block" key={index}><summary>Reasoning</summary><Markdown source={block.thinking} className="message-markdown thinking-markdown" onImageOpen={onImageOpen} /></details> : null; }
    if (block.type === "toolCall") {
      if (block.name === "question_background") return null;
      const result = resultByCall.get(block);
      const resultMessageId = result ? idByMessage.get(result) : undefined;
      const callTarget = target || Boolean(resultMessageId && resultMessageId === targetMessageId);
      const callKey = block.id || `${messageIdentity}:${index}`;
      const toggleBefore = sequenceToggle?.call === block ? sequenceToggle.node : null;
      if (block.name === "subagent") {
        const run = subagentRuns.find((item) => item.toolCallId === block.id);
        const tasks = subagentCallTasks(block, run);
        const inputs = Array.isArray(block.arguments?.tasks) ? block.arguments.tasks as Array<Record<string, unknown>> : [];
        const results = subagentResultTasks(result);
        const cards: Array<SubagentCallTask | undefined> = tasks.length ? tasks : [undefined];
        return <Fragment key={index}>{toggleBefore}{cards.map((task, taskIndex) => {
          const stateKey = `tool:${callKey}${cards.length > 1 ? `:${taskIndex}` : ""}`;
          return <div hidden={hiddenCalls?.has(block)} className="feed-tool-call-slot" key={`${index}:${taskIndex}`}><ToolFeedItem call={block} callTimestamp={message.timestamp} result={result} messageId={messageId} resultMessageId={resultMessageId} renderResultAnchor={taskIndex === 0} subagent={task ? { task, input: inputs[taskIndex] || {}, result: results[taskIndex] } : undefined} metaMessage={message} target={callTarget} stateKey={stateKey} disclosureOpen={disclosures[stateKey]} onDisclosureChange={onDisclosureChange} onImageOpen={onImageOpen} onCopyLink={onCopyLink} /></div>;
        })}</Fragment>;
      }
      const stateKey = `tool:${callKey}`;
      return <Fragment key={index}>{toggleBefore}<div hidden={hiddenCalls?.has(block)} className="feed-tool-call-slot" key={index}><ToolFeedItem call={block} callTimestamp={message.timestamp} result={result} messageId={messageId} resultMessageId={resultMessageId} metaMessage={message} target={callTarget} stateKey={stateKey} disclosureOpen={disclosures[stateKey]} onDisclosureChange={onDisclosureChange} onImageOpen={onImageOpen} onCopyLink={onCopyLink} /></div></Fragment>;
    }
    return null;
  });
  const assistantError = message.role === "assistant" && message.stopReason === "error" ? message.errorMessage || "Unknown response error" : undefined;
  if (message.role === "assistant" && !assistantError && contentBlocks.every((block) => block === null)) return null;
  if (isUser) {
    const clampKey = `clamp:${messageIdentity}`;
    const textBlocks = contentBlocks.filter((_, index) => sourceBlocks[index].type === "text" && Boolean(sourceBlocks[index].text));
    const otherBlocks = contentBlocks.filter((_, index) => sourceBlocks[index].type !== "text");
    return <article id={messageId ? `message-${messageId}` : undefined} data-message-id={messageId} data-message-role={message.role} data-entry-id={message.entryId} className={`feed-source-message feed-user message-user ${isSteering ? "steering" : ""} ${target ? "permalink-target" : ""}`}><div className="feed-user-header"><div className="feed-user-identity"><div className="feed-user-avatar"><UserRound size={16} /></div><div className="feed-user-label">{roles.user}{isSteering && <span>Steering</span>}</div></div><div className="feed-user-actions"><MessageLinkButton messageId={messageId} onCopyLink={onCopyLink} />{canRollback && rollbackTargetId && <button type="button" className="icon-tooltip" aria-label="Roll back latest user message" data-tooltip="Roll back latest user message" onClick={() => onRollback(rollbackTargetId)}><RotateCcw size={13} /></button>}</div></div><div className="feed-message-content">{textBlocks.length > 0 && <UserTextClamp stateKey={clampKey} disclosureOpen={disclosures[clampKey]} target={target} onDisclosureChange={onDisclosureChange}>{textBlocks}</UserTextClamp>}{otherBlocks}</div></article>;
  }
  const content = hasText ? <div className="feed-ai-text-body"><div className="feed-message-content">{contentBlocks}</div>{assistantError && <AssistantError message={assistantError} />}{showAssistantFooter && <FeedTextFooter message={message} messageId={messageId} infoOpen={textInfoOpen} onInfoToggle={() => onDisclosureChange(textInfoKey, !textInfoOpen)} onCopyLink={onCopyLink} onFork={onFork} />}</div> : <div className="feed-message-content">{contentBlocks}{assistantError && <AssistantError message={assistantError} />}</div>;
  const hidden = !assistantError && !toggleInMessage && contentBlocks.every((block, index) => block === null || hiddenCalls?.has(sourceBlocks[index]));
  return <article hidden={hidden} id={messageId ? `message-${messageId}` : undefined} data-message-id={messageId} data-message-role={message.role} data-entry-id={message.entryId} className={`feed-source-message feed-ai-message message-agent ${target ? "permalink-target" : ""}`}>{content}</article>;
}

function RunCollapse({ active, duration, toolMessages, target, stateKey, disclosureOpen, onDisclosureChange, proposalIds, children }: { active: boolean; duration: string; toolMessages: number; target: boolean; stateKey: string; disclosureOpen?: boolean; onDisclosureChange: DisclosureChange; proposalIds: string[]; children: ReactNode }) {
  const previousActiveRef = useRef(active);
  const targetOpenedRef = useRef(false);
  useLayoutEffect(() => {
    if (target && !targetOpenedRef.current) {
      targetOpenedRef.current = true;
      if (disclosureOpen !== true) onDisclosureChange(stateKey, true);
    } else if (previousActiveRef.current && !active) onDisclosureChange(stateKey, false);
    else if (active && disclosureOpen === undefined) onDisclosureChange(stateKey, true);
    previousActiveRef.current = active;
  }, [active, disclosureOpen, onDisclosureChange, stateKey, target]);
  const open = disclosureOpen ?? (active || target);
  return <><details open={open} onToggle={(event) => { if (event.currentTarget.open !== open) onDisclosureChange(stateKey, event.currentTarget.open); }} className={`run-collapse ${active ? "active" : ""}`}><summary><Clock3 size={13} />{active ? "Running" : duration}<span>{toolMessages} tool messages</span></summary><div>{children}</div></details>{!open && proposalIds.map((proposalId) => <ReviewMemoryAction key={proposalId} proposalId={proposalId} />)}</>;
}

function ToolCallSequence({ group, resultByCall, hideReasoning, target, stateKey, disclosureOpen, onDisclosureChange, children }: {
  group: Extract<ToolCallGroup, { type: "tools" }>;
  resultByCall: ReadonlyMap<ContentBlock, AgentMessage>;
  hideReasoning: boolean;
  target: boolean;
  stateKey: string;
  disclosureOpen?: boolean;
  onDisclosureChange: DisclosureChange;
  children: (hiddenCalls: ReadonlySet<ContentBlock>, foldReasoning: boolean, sequenceToggle?: { call: ContentBlock; node: ReactNode }) => ReactNode;
}) {
  const approvalUi = useContext(ToolApprovalUiContext);
  const questionUi = useContext(QuestionUiContext);
  const expanded = disclosureOpen ?? target;
  const targetOpenedRef = useRef(false);
  useLayoutEffect(() => {
    if (target && !targetOpenedRef.current) {
      targetOpenedRef.current = true;
      if (disclosureOpen !== true) onDisclosureChange(stateKey, true);
    }
  }, [disclosureOpen, onDisclosureChange, stateKey, target]);
  const callKey = (call: ContentBlock) => call.id || `#${group.calls.indexOf(call)}`;
  const isSubagentCall = (call: ContentBlock) => call.name === "subagent" || resultByCall.get(call)?.toolName === "subagent";
  const isAlwaysVisible = (call: ContentBlock) => isSubagentCall(call) || call.name === "question" || resultByCall.get(call)?.toolName === "question" || Boolean(call.id && (approvalUi?.byToolCall.has(call.id) || questionUi?.groups.get(call.id)?.status === "pending"));
  const isRunning = (call: ContentBlock) => Boolean(!resultByCall.get(call));
  const collapsibleCalls = group.calls.filter((call) => !isAlwaysVisible(call));
  const runningKeys = collapsibleCalls.filter(isRunning).map(callKey);
  const runningKeyList = runningKeys.join("|");
  const startTimesRef = useRef<Map<string, number>>(new Map());
  const [slowKeys, setSlowKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markSlow = (key: string) => setSlowKeys((previous) => {
    if (previous.has(key)) return previous;
    const next = new Set(previous);
    next.add(key);
    return next;
  });
  useEffect(() => {
    const activeKeys = runningKeyList ? runningKeyList.split("|") : [];
    const activeSet = new Set(activeKeys);
    for (const key of startTimesRef.current.keys()) if (!activeSet.has(key)) startTimesRef.current.delete(key);
    setSlowKeys((previous) => {
      let changed = false;
      for (const key of previous) if (!activeSet.has(key)) { changed = true; break; }
      if (!changed) return previous;
      const next = new Set<string>();
      for (const key of previous) if (activeSet.has(key)) next.add(key);
      return next;
    });
    const now = Date.now();
    const timers: number[] = [];
    for (const key of activeKeys) {
      let startedAt = startTimesRef.current.get(key);
      if (startedAt === undefined) { startedAt = now; startTimesRef.current.set(key, startedAt); }
      const remaining = SLOW_TOOL_RUNNING_MS - (now - startedAt);
      if (remaining <= 0) { markSlow(key); continue; }
      timers.push(window.setTimeout(() => markSlow(key), remaining));
    }
    return () => { for (const timer of timers) window.clearTimeout(timer); };
  }, [runningKeyList]);
  const hiddenCalls = new Set(expanded ? [] : collapsibleCalls.filter((call) => !(isRunning(call) && slowKeys.has(callKey(call)))));
  const showToggle = collapsibleCalls.length > 0 || (!hideReasoning && group.messages.some(hasReasoning));
  const label = collapsibleCalls.length > 0
    ? `Ran Commands (${collapsibleCalls.length})`
    : expanded ? "Hide reasoning" : "Show reasoning";
  const toggle = <button type="button" className="tool-sequence-toggle" aria-expanded={expanded} onClick={() => onDisclosureChange(stateKey, !expanded)}>{expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}{label}</button>;
  const anchorCall = showToggle && collapsibleCalls.length > 0 ? toolSequenceToggleAnchor(group.messages, group.calls) : undefined;
  return <div className="feed-tool-sequence">
    {showToggle && !anchorCall && toggle}
    {children(hiddenCalls, !expanded, anchorCall ? { call: anchorCall, node: toggle } : undefined)}
    {Array.from(hiddenCalls, (call, index) => {
      const proposalId = pendingMemoryProposalId(resultByCall.get(call), call.name);
      return proposalId ? <ReviewMemoryAction key={call.id || index} proposalId={proposalId} /> : null;
    })}
  </div>;
}

function TurnMessages({ messages, active, targetMessageId, hideReasoning, rollbackEntryId, disclosures, onDisclosureChange, onImageOpen, onCopyLink, onFork, onRollback }: { messages: AgentMessage[]; active: boolean; targetMessageId?: string; hideReasoning: boolean; rollbackEntryId?: string; disclosures: Record<string, boolean>; onDisclosureChange: DisclosureChange; onImageOpen: (source: string, alt: string) => void; onCopyLink: (messageId: string) => void; onFork: (entryId: string) => void; onRollback: (entryId: string) => void }) {
  const roles = useContext(RoleLabels);
  const idByMessage = new Map(messages.map((message) => [message, message.messageId]));
  const resultByToolCallId = new Map<string, AgentMessage>();
  for (const message of messages) if (message.role === "toolResult" && message.toolCallId) resultByToolCallId.set(message.toolCallId, message);
  const resultByCall = new Map<ContentBlock, AgentMessage>();
  const callNameByResult = new Map<AgentMessage, string | undefined>();
  const pairedToolResults = new Set<AgentMessage>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const calls = blocks(message.content).filter((block) => block.type === "toolCall");
    for (const call of calls) {
      const result = call.id ? resultByToolCallId.get(call.id) : calls.length === 1 && matchesToolResult(call, messages[index + 1]) ? messages[index + 1] : undefined;
      if (result) { resultByCall.set(call, result); callNameByResult.set(result, call.name); pairedToolResults.add(result); }
    }
  }
  let latestUserMessage: AgentMessage | undefined;
  if (rollbackEntryId) for (let index = messages.length - 1; index >= 0; index -= 1) { const candidate = messages[index]; if (candidate.role === "user") { latestUserMessage = candidate; break; } }
  const renderMessage = (message: AgentMessage, key: string, hiddenCalls?: ReadonlySet<ContentBlock>, foldReasoning = false, sequenceToggle?: { call: ContentBlock; node: ReactNode }) => pairedToolResults.has(message) ? null : <FeedMessage message={message} hiddenCalls={hiddenCalls} sequenceToggle={sequenceToggle} idByMessage={idByMessage} resultByCall={resultByCall} targetMessageId={targetMessageId} hideReasoning={hideReasoning || foldReasoning} canRollback={message === latestUserMessage} rollbackTargetId={rollbackEntryId} disclosures={disclosures} onDisclosureChange={onDisclosureChange} onImageOpen={onImageOpen} onCopyLink={onCopyLink} onFork={onFork} onRollback={onRollback} key={key} />;
  const renderToolGroups = (items: AgentMessage[]) => buildToolCallGroups(items, pairedToolResults, resultByCall).map((group, groupIndex) => {
    if (group.type === "message") return renderMessage(group.message, `message-${groupIndex}`);
    const first = group.messages[0];
    const stateKey = `tool-sequence:${first.entryId || first.messageId || groupIndex}:${group.calls[0].id || 0}`;
    const target = Boolean(targetMessageId && (group.messages.some((message) => message.messageId === targetMessageId) || group.calls.some((call) => resultByCall.get(call)?.messageId === targetMessageId)));
    return <ToolCallSequence group={group} resultByCall={resultByCall} hideReasoning={hideReasoning} target={target} stateKey={stateKey} disclosureOpen={disclosures[stateKey]} onDisclosureChange={onDisclosureChange} key={stateKey}>
      {(hiddenCalls, foldReasoning, sequenceToggle) => group.messages.map((message, index) => renderMessage(message, `${stateKey}-${index}`, hiddenCalls, foldReasoning, sequenceToggle))}
    </ToolCallSequence>;
  });
  return <>{buildConversationSegments(messages, active).map((segment) => {
    if (segment.type === "message" && segment.message.role === "user") return renderMessage(segment.message, segment.key);
    const turnHeader = segment.type !== "warning" && segment.aiStart ? <div className="ai-turn-header" aria-label={`${roles.assistant} response`}><div className="ai-turn-avatar"><Sparkles size={15} /></div><div className="ai-turn-label">{roles.assistant}</div></div> : null;
    if (segment.type === "message") return <div className={`ai-feed-segment ${segment.aiStart ? "start" : ""}`} key={segment.key}>{turnHeader}<div className="ai-feed-content">{renderMessage(segment.message, segment.key)}</div></div>;
    if (segment.type === "collapsed") {
      const firstMessage = segment.messages[0];
      const stateKey = `run:${firstMessage?.entryId || firstMessage?.messageId || segment.key}`;
      const proposalIds = new Set<string>();
      for (const message of segment.messages) {
        const proposalId = pendingMemoryProposalId(message, callNameByResult.get(message));
        if (proposalId) proposalIds.add(proposalId);
      }
      return <div className={`ai-feed-segment ${segment.aiStart ? "start" : ""}`} key={segment.key}>{turnHeader}<div className="ai-feed-content"><RunCollapse active={segment.active} duration={segment.duration} toolMessages={segment.toolMessages} target={segment.messages.some((message) => message.messageId === targetMessageId)} stateKey={stateKey} disclosureOpen={disclosures[stateKey]} onDisclosureChange={onDisclosureChange} proposalIds={[...proposalIds]}>{renderToolGroups(segment.messages)}</RunCollapse></div></div>;
    }
    return <div className="ai-feed-segment" key={segment.key}><div className="ai-feed-content"><div className="turn-warning" role="status"><TriangleAlert size={14} /><div className="turn-warning-copy"><strong>{segment.title}</strong>{segment.detail && <span>{segment.detail}</span>}</div></div></div></div>;
  })}</>;
}

function number(value: number): string { return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value); }
function fileData(file: File): Promise<string> { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(",")[1] || ""); reader.onerror = () => reject(reader.error || new Error("Cannot read attachment")); reader.readAsDataURL(file); }); }

export function Chat({ workspace, session, sessions, sessionStatuses, targetMessageId, leafEntryId, restorePosition, hideReasoning, onSessionChanged, onSessionForked, onOpenMemory, onBackToSearch }: { workspace: Workspace; session: SessionInfo; sessions: SessionInfo[]; sessionStatuses: Record<string, SessionRuntimeStatus>; targetMessageId?: string; leafEntryId?: string; restorePosition?: { scrollTop: number; followOutput: boolean }; hideReasoning: boolean; onSessionChanged: () => void; onSessionForked: (sessionId: string) => void; onOpenMemory: (proposalId: string) => void; onBackToSearch?: () => void }) {
  const cacheKey = sessionCacheKey(workspace.id, session.id) + (leafEntryId ? `:${leafEntryId}` : "");
  const [cachedSnapshot] = useState<AgentSnapshot | null>(() => {
    const cached = getCachedSessionSnapshot(cacheKey);
    if (!cached || !targetMessageId || restorePosition) return cached || null;
    if (/^[1-9]\d*$/.test(targetMessageId)) { const legacyNumber = Number(targetMessageId); return legacyNumber > cached.messageNumberOffset && legacyNumber <= cached.messageNumberOffset + cached.messages.length ? cached : null; }
    return cached.messages.some((message) => message.messageId === targetMessageId) ? cached : null;
  });
  const [snapshot, setSnapshot] = useState<AgentSnapshot | null>(cachedSnapshot);
  const [liveNestedTools, setLiveNestedTools] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map());
  const [cachedUiState, releaseInitialState] = useState(() => getCachedSessionUiState(cacheKey));
  useEffect(() => {
    // Older persisted drafts may restore URLs. Only a mounted image owns a preview now.
    if (!cachedUiState) return;
    for (const item of cachedUiState.attachments) if (item.preview) URL.revokeObjectURL(item.preview);
    releaseInitialState(undefined);
  }, [cachedUiState]);
  const [models, setModels] = useState<SessionModelOption[]>([]);
  const [draft, setDraft] = useState(cachedUiState?.draft || "");
  const [attachments, setAttachments] = useState<PendingAttachment[]>(() => cachedUiState?.attachments.map(({ id, file }) => ({ id, file })) || []);
  const [disclosures, setDisclosures] = useState<Record<string, boolean>>(cachedUiState?.disclosures || {});
  const [questionDrafts, setQuestionDrafts] = useState<QuestionDraftMap>(cachedUiState?.questionDrafts || {});
  const [preparingAttachments, setPreparingAttachments] = useState(false);
  const [status, setStatus] = useState(cachedSnapshot ? "Refreshing conversation" : "Connecting session");
  const [commandNotice, setCommandNotice] = useState<CommandNotice | null>(null);
  const reloadRequestRef = useRef<symbol | null>(null);
  const [chatWidth, setChatWidth] = useState<ChatWidth>(() => (localStorage.getItem("arkcode-chat-width") as ChatWidth) || "wide");
  const [infoOpen, setInfoOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusRequest, setFindFocusRequest] = useState(0);
  const [renameOpen, setRenameOpen] = useState(false);
  const [imageOpen, setImageOpen] = useState<{ source: string; alt: string } | null>(null);
  const [rollbackEntryId, setRollbackEntryId] = useState<string | null>(null);
  const [forkDialog, setForkDialog] = useState<{ entryId: string; defaultName: string } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [sessionLinkCopied, setSessionLinkCopied] = useState(false);
  const [subagentListOpen, setSubagentListOpen] = useState(false);
  const [stickyUserMessageId, setStickyUserMessageId] = useState<string>();
  const [loadingEarlierMessages, setLoadingEarlierMessages] = useState(false);
  const [queuedEditCandidate, setQueuedEditCandidate] = useState<{ id: string; text: string } | null>(null);
  const [queueBusy, setQueueBusy] = useState(false);
  const [outbox, setOutbox] = useState<OutboxMessage[]>(() => cachedUiState?.outbox || []);
  const outboxRef = useRef(outbox);
  const outboxTimersRef = useRef<Map<string, number>>(new Map());
  const [optimisticQueueOperations, setOptimisticQueueOperations] = useState<OptimisticQueueOperation[]>([]);
  const [retryNotice, setRetryNotice] = useState<{ attempt: number; maxAttempts: number; errorMessage: string } | null>(null);
  const [connectFailures, setConnectFailures] = useState(0);
  const [questionBusyId, setQuestionBusyId] = useState<string>();
  const [approvalBusyId, setApprovalBusyId] = useState<string>();
  const [suggest, setSuggest] = useState<ComposerSuggestState | null>(null);
  const suggestCacheRef = useRef<{ workspaceId: string; skills?: SuggestItem[]; commands?: SuggestItem[]; configured?: import("../types").McpConfiguredServer[]; servers?: import("../types").McpServerView[]; prefetching?: boolean }>({ workspaceId: "" });
  const suggestTimerRef = useRef<number | undefined>(undefined);
  const suggestSequenceRef = useRef(0);
  const socketRef = useRef<WebSocket | null>(null);
  const streamingRef = useRef<{ message: AgentMessage } | null>(null);
  const pendingUpdatesRef = useRef<AssistantUpdate[]>([]);
  const flushTimerRef = useRef<number | undefined>(undefined);
  const conversationRef = useRef<HTMLDivElement>(null);
  const followOutputRef = useRef(restorePosition?.followOutput ?? true);
  const restoredPositionRef = useRef<typeof restorePosition>(undefined);
  const restorePositionRef = useRef(restorePosition);
  const programmaticScrollRef = useRef(false);
  const programmaticScrollClearFrameRef = useRef<number | undefined>(undefined);
  const conversationMetricsRef = useRef<{ scrollHeight: number; scrollTop: number } | undefined>(undefined);
  const scrollAnchorRef = useRef<{ element: Element; offset: number } | null>(null);
  const messageNumberOffsetRef = useRef(snapshot?.messageNumberOffset || 0);
  const infoRef = useRef<HTMLDivElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Rollback marker whose draft was already applied or superseded by the user. */
  const rollbackDraftRef = useRef("");
  /** Prompt sent while a rollback marker was active, kept to restore the text when the Server rejects it. */
  const rollbackPromptRef = useRef<{ rollbackId: string; text: string } | null>(null);
  const scrolledPermalinkRef = useRef("");
  const sessionListedRef = useRef(sessions.some((item) => item.id === session.id));
  const changeDisclosure = useCallback<DisclosureChange>((key, open) => setDisclosures((current) => current[key] === open ? current : { ...current, [key]: open }), []);
  const changeQuestionDraft = useCallback((toolCallId: string, next: QuestionDraftByIndex) => {
    setQuestionDrafts((current) => {
      const hasContent = Object.values(next).some((draft) => draft.selected.length > 0 || draft.custom !== "");
      if (!hasContent) { if (!(toolCallId in current)) return current; const copy = { ...current }; delete copy[toolCallId]; return copy; }
      return { ...current, [toolCallId]: next };
    });
  }, []);

  /** Stops follow mode before a find navigation scrolls the conversation to a match. */
  const stopFollowingForFind = useCallback(() => {
    followOutputRef.current = false;
    if (programmaticScrollClearFrameRef.current !== undefined) {
      window.cancelAnimationFrame(programmaticScrollClearFrameRef.current);
      programmaticScrollClearFrameRef.current = undefined;
    }
    programmaticScrollRef.current = false;
  }, []);
  /** Marks the scroll events of a scripted scroll assignment as programmatic, so that they keep the follow flag untouched. */
  const markProgrammaticScroll = useCallback(() => {
    programmaticScrollRef.current = true;
    if (programmaticScrollClearFrameRef.current !== undefined) window.cancelAnimationFrame(programmaticScrollClearFrameRef.current);
    programmaticScrollClearFrameRef.current = window.requestAnimationFrame(() => { programmaticScrollClearFrameRef.current = undefined; programmaticScrollRef.current = false; });
  }, []);
  /** Sets the message list to the newest output. */
  const pinConversationToBottom = useCallback((conversation: HTMLDivElement) => {
    markProgrammaticScroll();
    conversation.scrollTop = conversation.scrollHeight;
  }, [markProgrammaticScroll]);
  /** Records the first visible transcript block and its offset from the viewport top, so a height change above the viewport can be compensated while the reader stays scrolled up. */
  const captureScrollAnchor = useCallback((conversation: HTMLDivElement) => {
    if (followOutputRef.current) { scrollAnchorRef.current = null; return; }
    const content = conversation.querySelector<HTMLElement>(".conversation-content");
    if (!content) { scrollAnchorRef.current = null; return; }
    const conversationTop = conversation.getBoundingClientRect().top;
    for (const child of Array.from(content.children)) {
      const rect = child.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.bottom <= conversationTop + 1) continue;
      scrollAnchorRef.current = { element: child, offset: rect.top - conversationTop };
      return;
    }
    scrollAnchorRef.current = null;
  }, []);
  useLayoutEffect(() => { restorePositionRef.current = restorePosition; }, [restorePosition]);
  useEffect(() => () => { if (programmaticScrollClearFrameRef.current !== undefined) window.cancelAnimationFrame(programmaticScrollClearFrameRef.current); }, []);

  // The parent keys Chat by the current view. Ignore reload responses after leaving it.
  useLayoutEffect(() => () => { reloadRequestRef.current = null; }, []);
  useEffect(() => {
    if (!commandNotice || commandNotice.kind === "working") return;
    const timer = window.setTimeout(() => setCommandNotice((current) => current === commandNotice ? null : current), 5000);
    return () => window.clearTimeout(timer);
  }, [commandNotice]);

  useEffect(() => { sessionListedRef.current = sessions.some((item) => item.id === session.id); }, [session.id, sessions]);

  useEffect(() => {
    const handleFindShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      const modifier = IS_MAC_CLIENT ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!modifier) return;
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(true);
      setFindFocusRequest((value) => value + 1);
    };
    window.addEventListener("keydown", handleFindShortcut, true);
    return () => window.removeEventListener("keydown", handleFindShortcut, true);
  }, []);

  useEffect(() => {
    setFindOpen(false);
    setFindFocusRequest(0);
  }, [session.id]);

  useEffect(() => { void api.sessionModels(workspace.id).then((result) => setModels(result.models)).catch(() => setModels([])); }, [workspace.id]);
  useEffect(() => { if (snapshot) cacheSessionSnapshot(cacheKey, snapshot); }, [cacheKey, snapshot]);
  useEffect(() => { cacheSessionUiState(cacheKey, { draft, attachments, disclosures, questionDrafts, outbox }); }, [attachments, cacheKey, disclosures, draft, outbox, questionDrafts]);
  useEffect(() => {
    const timers = outboxTimersRef.current;
    const schedulingIds = new Set(outbox.filter((record) => record.status === "scheduling").map((record) => record.clientId));
    for (const [clientId, timer] of timers) {
      if (schedulingIds.has(clientId)) continue;
      window.clearTimeout(timer);
      timers.delete(clientId);
    }
    for (const record of outbox) {
      if (record.status !== "scheduling" || timers.has(record.clientId)) continue;
      const timer = window.setTimeout(() => {
        timers.delete(record.clientId);
        handleOutboxTimeout(record.clientId);
      }, OUTBOX_ACK_TIMEOUT_MS);
      timers.set(record.clientId, timer);
    }
  }, [outbox]);
  useEffect(() => () => {
    for (const timer of outboxTimersRef.current.values()) window.clearTimeout(timer);
    outboxTimersRef.current.clear();
  }, []);
  useEffect(() => {
    if (!snapshot) return;
    const active = new Set([...(snapshot.questions || []), ...(snapshot.backgroundQuestions || [])].filter((group) => group.status === "pending").map((group) => group.toolCallId));
    setQuestionDrafts((current) => {
      const keys = Object.keys(current);
      if (!keys.some((key) => !active.has(key))) return current;
      const next: QuestionDraftMap = {};
      for (const key of keys) if (active.has(key)) next[key] = current[key];
      return next;
    });
  }, [snapshot]);
  useLayoutEffect(() => {
    const textarea = composerTextareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    const style = window.getComputedStyle(textarea);
    const lineHeight = Number.parseFloat(style.lineHeight) || 21;
    const verticalPadding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
    const maxHeight = lineHeight * 10 + verticalPadding;
    const nextHeight = Math.min(textarea.scrollHeight, maxHeight);
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY = textarea.scrollHeight > maxHeight + 1 ? "auto" : "hidden";
  }, [draft]);
  useEffect(() => {
    setInfoOpen(false); setRenameOpen(false); setForkDialog(null); setRollbackEntryId(null); setStickyUserMessageId(undefined); setLoadingEarlierMessages(false); setQueuedEditCandidate(null); setQueueBusy(false); setOptimisticQueueOperations([]); setRetryNotice(null); setConnectFailures(0); setStatus(cachedSnapshot ? "Refreshing conversation" : "Connecting session"); rollbackDraftRef.current = ""; rollbackPromptRef.current = null; scrolledPermalinkRef.current = ""; followOutputRef.current = restorePosition?.followOutput ?? true; programmaticScrollRef.current = false; conversationMetricsRef.current = undefined; messageNumberOffsetRef.current = snapshot?.messageNumberOffset || 0;
    streamingRef.current = null; pendingUpdatesRef.current = []; window.clearTimeout(flushTimerRef.current); flushTimerRef.current = undefined;
    let active = true;
    let socket: WebSocket | null = null;
    let retryTimer: number | undefined;
    let connectTimer: number | undefined;
    let retries = 0;
    let failedConnects = 0;
    let lastMessageAt = Date.now();
    let receivedSnapshot = false;
    let snapshotReceivedOnConnection = false;
    let windowStart = 0;
    let windowHasEarlier = false;
    const baseQuery = new URLSearchParams();
    if (leafEntryId) baseQuery.set("leafEntryId", leafEntryId);
    if (restorePosition && cachedSnapshot) baseQuery.set("start", String(cachedSnapshot.messageNumberOffset || 0));
    else if (targetMessageId) baseQuery.set("message", targetMessageId);
    else if (cachedSnapshot) baseQuery.set("start", String(cachedSnapshot.messageNumberOffset || 0));
    const connectionPath = `/ws/agent/${encodeURIComponent(workspace.id)}/${encodeURIComponent(session.id)}`;
    const connectionUrl = () => {
      const query = new URLSearchParams(baseQuery);
      query.set("stream", "2");
      if (receivedSnapshot) {
        query.delete("message");
        if (windowHasEarlier) query.set("start", String(windowStart));
        else query.delete("start");
      }
      return websocketUrl(`${connectionPath}${query.size ? `?${query}` : ""}`);
    };
    const flushStreaming = () => {
      flushTimerRef.current = undefined;
      const updates = pendingUpdatesRef.current.splice(0);
      if (updates.length === 0) return;
      setSnapshot((current) => {
        if (!current) return current;
        const messages = [...current.messages];
        const last = messages.at(-1);
        if (!last || last.role !== "assistant") return current;
        let message = last;
        for (const update of updates) message = applyAssistantUpdate(message, update);
        if (message === last) return current;
        messages[messages.length - 1] = message;
        streamingRef.current = { message };
        return { ...current, messages, isStreaming: true, isIdle: false };
      });
    };
    const queueStreamingUpdate = (update: AssistantUpdate) => {
      pendingUpdatesRef.current.push(update);
      if (flushTimerRef.current !== undefined) return;
      flushTimerRef.current = window.setTimeout(flushStreaming, 50);
    };
    const incomingMessages = (incoming: AgentMessage, type: string) => (current: AgentSnapshot | null) => {
      if (!current) return current;
      const messages = [...current.messages];
      const last = messages.at(-1);
      const replaceLast = type !== "message_start" && last?.role === incoming.role;
      if (replaceLast) messages[messages.length - 1] = incoming;
      else if (last?.timestamp !== incoming.timestamp || last?.role !== incoming.role) messages.push(incoming);
      return { ...current, messages, totalDisplayMessages: current.totalDisplayMessages + Math.max(0, messages.length - current.messages.length), isStreaming: true, isIdle: false };
    };
    const handleMessage = (event: MessageEvent) => {
      if (!active) return;
      lastMessageAt = Date.now();
      const payload = JSON.parse(event.data);
      if (payload.type === "snapshot") { retries = 0; receivedSnapshot = true; windowStart = payload.session.messageNumberOffset || 0; windowHasEarlier = Boolean(payload.session.hasEarlierMessages); }
      if (payload.type === "ping") return;
      if (payload.type === "snapshot") {
        const nextSnapshot = payload.session as AgentSnapshot;
        const rollback = nextSnapshot.rollback;
        if (rollback && rollbackDraftRef.current !== rollback.id) {
          rollbackDraftRef.current = rollback.id;
          // The draft fills an empty composer or refreshes its own earlier value; text the user typed stays untouched.
          setDraft((current) => current && current !== rollback.draft ? current : rollback.draft);
          window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
        }
        if (!rollback) { rollbackDraftRef.current = ""; rollbackPromptRef.current = null; }
        setLoadingEarlierMessages(false);
        setQuestionBusyId(undefined);
        removeQueuedOutbox(nextSnapshot.queue);
        if (!snapshotReceivedOnConnection) {
          snapshotReceivedOnConnection = true;
          resendOutboxAfterSnapshot();
        }
        setSnapshot((current) => mergeAgentSnapshot(current || undefined, nextSnapshot, streamingRef.current?.message));
        const activityStatus = nextSnapshot.activity?.status === "running" ? nextSnapshot.activity.kind === "compact" ? "Compacting context" : "Reloading session resources" : undefined;
        setStatus(activityStatus || (nextSnapshot.isStreaming ? "AI is working" : "Ready"));
      }
      if (payload.type === "subagent-state") {
        setSnapshot((current) => current ? { ...current, subagents: payload.subagents } : current);
        onSessionChanged();
      }
      if (payload.type === "model-presets") setPresetCatalog(payload.modelPresets as ModelPresetSettings);
      if (payload.type === "queue-state") applyAuthoritativeQueueState(payload as QueueState);
      if (payload.type === "prompt-ack") handlePromptAck(payload.clientId, payload.status, payload.error);
      if (payload.type === "model-speed") setSnapshot((current) => current ? { ...current, modelSpeed: payload.modelSpeed as ModelSpeed } : current);
      if (payload.type === "agent-event") {
        const agentEvent = payload.event;
        if (agentEvent.type === "compaction_start") setStatus("Compacting context");
        if (agentEvent.type === "agent_start") { streamingRef.current = null; pendingUpdatesRef.current = []; window.clearTimeout(flushTimerRef.current); flushTimerRef.current = undefined; setLiveNestedTools(new Map()); setRetryNotice(null); setStatus("AI is working"); setSnapshot((current) => current ? { ...current, isStreaming: true, isIdle: false } : current); }
        if (agentEvent.type === "auto_retry_start") { setRetryNotice({ attempt: agentEvent.attempt, maxAttempts: agentEvent.maxAttempts, errorMessage: agentEvent.errorMessage || "Unknown error" }); setStatus(`Retrying (${agentEvent.attempt}/${agentEvent.maxAttempts})`); setSnapshot((current) => current ? { ...current, isStreaming: true, isIdle: false } : current); }
        if (agentEvent.type === "auto_retry_end") { setRetryNotice(null); if (!agentEvent.success) setStatus(`Retry failed: ${agentEvent.finalError || "Unknown error"}`); }
        if (agentEvent.type === "message_end" && agentEvent.message?.role === "user" && !sessionListedRef.current) { sessionListedRef.current = true; onSessionChanged(); }
        if (agentEvent.type === "session_info_changed") { setSnapshot((current) => current ? { ...current, name: agentEvent.name } : current); onSessionChanged(); }
        if (agentEvent.type === "agent_settled") { streamingRef.current = null; pendingUpdatesRef.current = []; window.clearTimeout(flushTimerRef.current); flushTimerRef.current = undefined; setRetryNotice(null); setStatus("Ready"); setSnapshot((current) => current ? { ...current, isStreaming: false, isIdle: true } : current); onSessionChanged(); }
        if (agentEvent.type === "tool_execution_start") {
          setStatus(`Running ${agentEvent.toolName}`);
          setSnapshot((current) => current ? { ...current, isStreaming: true, isIdle: false } : current);
          const parentId = agentEvent.parentToolCallId;
          const tool = agentEvent.toolName;
          if (typeof parentId === "string" && typeof tool === "string" && tool) setLiveNestedTools((current) => new Map(current).set(parentId, [...(current.get(parentId) || []), tool]));
        }
        if (agentEvent.type === "message_start" && agentEvent.message) {
          const incoming = agentEvent.message as AgentMessage;
          if (incoming.role === "assistant") streamingRef.current = { message: incoming };
          pendingUpdatesRef.current = []; window.clearTimeout(flushTimerRef.current); flushTimerRef.current = undefined;
          setSnapshot(incomingMessages(incoming, "message_start"));
        }
        if (agentEvent.type === "message_end" && agentEvent.message) {
          const incoming = agentEvent.message as AgentMessage;
          pendingUpdatesRef.current = []; window.clearTimeout(flushTimerRef.current); flushTimerRef.current = undefined;
          if (incoming.role === "assistant") streamingRef.current = null;
          setSnapshot(incomingMessages(incoming, "message_end"));
        }
        if (agentEvent.type === "message_update") {
          if (agentEvent.message) {
            const incoming = agentEvent.message as AgentMessage;
            streamingRef.current = { message: incoming };
            setSnapshot(incomingMessages(incoming, "message_update"));
          } else if (typeof agentEvent.kind === "string") queueStreamingUpdate(agentEvent as AssistantUpdate);
        }
      }
      if (payload.type === "error") {
        setStatus(payload.message);
        // A rejected prompt leaves the rollback marker in place; return the sent text instead of the old rollback draft.
        const failedRollbackPrompt = rollbackPromptRef.current;
        if (failedRollbackPrompt && rollbackDraftRef.current === failedRollbackPrompt.rollbackId) { rollbackPromptRef.current = null; setDraft((current) => current || failedRollbackPrompt.text); }
        setLoadingEarlierMessages(false); setQuestionBusyId(undefined);
      }
    };
    const scheduleReconnect = () => {
      if (!active) return;
      window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(connect, reconnectDelay(retries++));
    };
    const connect = () => {
      if (!active) return;
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      window.clearTimeout(connectTimer);
      connectTimer = undefined;
      streamingRef.current = null; pendingUpdatesRef.current = []; window.clearTimeout(flushTimerRef.current); flushTimerRef.current = undefined;
      snapshotReceivedOnConnection = false;
      const previous = socket;
      const next = new WebSocket(connectionUrl());
      socket = next;
      socketRef.current = next;
      lastMessageAt = Date.now();
      let opened = false;
      if (previous && previous.readyState !== WebSocket.CLOSED) previous.close();
      connectTimer = window.setTimeout(() => { if (socket === next && next.readyState !== WebSocket.OPEN) next.close(4000); }, connectTimeoutMs);
      next.onopen = () => {
        if (!active || socket !== next) return;
        window.clearTimeout(connectTimer);
        connectTimer = undefined;
        opened = true;
        lastMessageAt = Date.now();
        failedConnects = 0;
        setConnectFailures(0);
        if (!receivedSnapshot) setStatus(cachedSnapshot ? "Refreshing conversation" : "Loading conversation");
        else setStatus((current) => current === "Reconnecting…" || current === "Connecting session" ? "Ready" : current);
      };
      next.onclose = (event) => {
        if (!active || socket !== next) return;
        window.clearTimeout(connectTimer);
        connectTimer = undefined;
        if (!opened) {
          failedConnects += 1;
          setConnectFailures(failedConnects);
        }
        setLoadingEarlierMessages(false);
        failSchedulingOutbox(OUTBOX_CONNECTION_LOST_ERROR);
        if (event.code === 1008) { setStatus("Disconnected"); return; }
        setStatus("Reconnecting…");
        scheduleReconnect();
      };
      next.onmessage = (event) => { if (socket === next) handleMessage(event); };
    };
    const reconnectIfClosed = () => {
      if (!active) return;
      if (socket?.readyState === WebSocket.OPEN) return;
      if (socket?.readyState === WebSocket.CONNECTING && !isConnectionStale(lastMessageAt, Date.now())) return;
      retries = 0;
      connect();
    };
    const reconnectWhenVisible = () => { if (document.visibilityState === "visible") reconnectIfClosed(); };
    const watchdog = window.setInterval(() => {
      if (!active || socket?.readyState !== WebSocket.OPEN) return;
      if (!isConnectionStale(lastMessageAt, Date.now())) return;
      lastMessageAt = Date.now();
      socket.close();
    }, connectionWatchdogIntervalMs);
    window.addEventListener("online", reconnectIfClosed);
    document.addEventListener("visibilitychange", reconnectWhenVisible);
    connect();
    return () => {
      active = false;
      window.clearTimeout(retryTimer);
      window.clearTimeout(connectTimer);
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = undefined;
      window.clearInterval(watchdog);
      window.removeEventListener("online", reconnectIfClosed);
      document.removeEventListener("visibilitychange", reconnectWhenVisible);
      const current = socket;
      socketRef.current = null;
      current?.close();
    };
  }, [workspace.id, session.id, targetMessageId, leafEntryId, restorePosition?.scrollTop, restorePosition?.followOutput, onSessionChanged, cachedSnapshot]);

  useEffect(() => {
    if (!infoOpen) return;
    const close = (event: MouseEvent) => { if (!infoRef.current?.contains(event.target as Node)) setInfoOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [infoOpen]);

  /**
   * The load-earlier command prepends older messages, so the height the new content adds above the viewport is the shift that keeps the reader on the same message.
   * The message list disables scroll anchoring, so the offset is restored here instead of by the browser.
   */
  useLayoutEffect(() => {
    const conversation = conversationRef.current;
    const metrics = conversationMetricsRef.current;
    const offset = snapshot?.messageNumberOffset || 0;
    if (!conversation || !metrics || offset >= messageNumberOffsetRef.current || followOutputRef.current) return;
    const addedHeight = conversation.scrollHeight - metrics.scrollHeight;
    if (addedHeight === 0) return;
    markProgrammaticScroll();
    conversation.scrollTop = metrics.scrollTop + addedHeight;
  }, [snapshot?.messageNumberOffset, markProgrammaticScroll]);
  useLayoutEffect(() => {
    const conversation = conversationRef.current;
    if (!conversation || !snapshot) return;
    const restoring = restorePosition && restoredPositionRef.current !== restorePosition;
    if (restoring) conversation.scrollTop = restorePosition.scrollTop;
    else if ((!targetMessageId || restorePosition) && followOutputRef.current) pinConversationToBottom(conversation);
    updateConversationPosition(conversation);
    if (restoring) followOutputRef.current = restorePosition.followOutput;
    restoredPositionRef.current = restorePosition;
    messageNumberOffsetRef.current = snapshot.messageNumberOffset || 0;
    rememberConversationMetrics(conversation);
  }, [snapshot?.messages, snapshot?.isStreaming, snapshot?.activity, outbox.length, targetMessageId, restorePosition, pinConversationToBottom]);
  const resolvedTargetMessageId = targetMessageId ? snapshot?.targetMessageId || (/^m[0-9a-z]{6}$/.test(targetMessageId) ? targetMessageId : undefined) : undefined;
  useEffect(() => {
    if (restorePosition || !resolvedTargetMessageId || !snapshot) return;
    const key = `${session.id}:${resolvedTargetMessageId}`;
    if (scrolledPermalinkRef.current === key) return;
    const conversation = conversationRef.current;
    if (!conversation) return;
    let attempts = 0;
    let frame = 0;
    let cancelled = false;
    const scrollToTarget = () => {
      if (cancelled) return;
      const element = document.getElementById(`message-${resolvedTargetMessageId}`);
      if (!element || !element.isConnected) return;
      const rect = element.getBoundingClientRect();
      if (conversation.clientHeight < 1 || rect.height < 1 || element.offsetHeight < 1) {
        if (attempts < 60) { attempts += 1; frame = window.requestAnimationFrame(scrollToTarget); }
        return;
      }
      const conversationRect = conversation.getBoundingClientRect();
      const stickyHeight = conversation.querySelector<HTMLElement>(".conversation-sticky-user")?.getBoundingClientRect().height || 0;
      const topMargin = 12;
      const available = Math.max(0, conversation.clientHeight - stickyHeight - topMargin);
      const targetTop = conversation.scrollTop + rect.top - conversationRect.top;
      const desired = rect.height <= available
        ? targetTop - stickyHeight - topMargin - (available - rect.height) / 2
        : targetTop - stickyHeight - topMargin;
      const maxScroll = Math.max(0, conversation.scrollHeight - conversation.clientHeight);
      const top = Math.min(maxScroll, Math.max(0, desired));
      scrolledPermalinkRef.current = key;
      conversation.scrollTo({ top, behavior: "smooth" });
    };
    frame = window.requestAnimationFrame(scrollToTarget);
    return () => { cancelled = true; window.cancelAnimationFrame(frame); };
  }, [resolvedTargetMessageId, restorePosition, session.id, snapshot]);
  const isLoading = snapshot === null;
  const active = Boolean(snapshot && !snapshot.isIdle);
  const origin = snapshot?.subagents?.origin || session.subagentOrigin;
  const isSubagent = Boolean(origin);
  const roles = { user: isSubagent ? "Parent Agent" : "User", assistant: isSubagent ? "SubAgent" : "AI" };
  const subagentRuns = useMemo(() => (snapshot?.subagents?.origin ? snapshot.subagents.parentRuns : snapshot?.subagents?.runs) || [], [snapshot?.subagents]);
  const agentItems = useMemo(() => subagentListItems(subagentRuns), [subagentRuns]);
  /** Delegated tasks that are still queued or running in this parent Session; the transcript re-lists them while the main turn is idle. */
  const idleSubagentItems = useMemo(() => isSubagent || active ? [] : agentItems.filter((item) => !subagentFinished(item)), [active, agentItems, isSubagent]);
  const idleSubagentsWorking = idleSubagentItems.length > 0 && status === "Ready";
  const parentSession = origin ? sessions.find((item) => item.id === origin.parentSessionId) : undefined;
  const parentStatus = origin ? sessionStatuses[origin.parentSessionId] : undefined;
  const runtimeStatus = sessionStatuses[session.id];
  const commandBusy = commandNotice?.kind === "working";
  const runtimeError = !commandNotice && status === "Ready" && runtimeStatus?.state === "error" ? runtimeStatus.errorMessage || "Session error" : undefined;
  const displayStatus = commandNotice?.message ?? (runtimeError ? "Error" : Boolean(snapshot?.waitingForApproval) ? "Waiting for approval" : Boolean(snapshot?.waitingForAnswer) ? "Waiting for answer" : status === "AI is working" && isSubagent ? "SubAgent is working" : idleSubagentsWorking ? "AI is working" : status);
  const allMessages = useMemo(() => snapshot?.messages.filter((message) => message.role !== "system") || [], [snapshot]);
  const conversationHasContent = !isLoading && (allMessages.length > 0 || outbox.length > 0);
  /** Keeps the newest output in view when the content grows without a new snapshot, for example a tool row that expands, a run collapse that opens, or streamed Markdown that reflows. */
  useEffect(() => {
    const conversation = conversationRef.current;
    const content = conversation?.querySelector<HTMLElement>(".conversation-content");
    if (!conversation || !content) return;
    const observer = new ResizeObserver(() => {
      const current = conversationRef.current;
      if (!current) return;
      // A permalink target owns the scroll position until the reader scrolls, which matches the pin condition of the layout effect above.
      if (targetMessageId && !restorePositionRef.current) return;
      if (restorePositionRef.current && restoredPositionRef.current !== restorePositionRef.current) return;
      if (followOutputRef.current) { pinConversationToBottom(current); return; }
      // The reader scrolled up: move the scroll position by the height change above the viewport, so a toggle or streamed output keeps the visible block in place.
      const anchor = scrollAnchorRef.current;
      const containerTop = current.getBoundingClientRect().top;
      if (anchor && anchor.element.isConnected && current.contains(anchor.element)) {
        const currentOffset = anchor.element.getBoundingClientRect().top - containerTop;
        const delta = currentOffset - anchor.offset;
        if (Math.abs(delta) > 0.5) {
          const maxTop = Math.max(0, current.scrollHeight - current.clientHeight);
          const target = Math.min(maxTop, Math.max(0, current.scrollTop + delta));
          if (Math.abs(target - current.scrollTop) > 0.5) {
            markProgrammaticScroll();
            current.scrollTop = target;
            updateConversationPosition(current, { fromScroll: true });
            scrollAnchorRef.current = { element: anchor.element, offset: anchor.element.getBoundingClientRect().top - current.getBoundingClientRect().top };
          } else anchor.offset = currentOffset;
        } else anchor.offset = currentOffset;
      } else captureScrollAnchor(current);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [session.id, conversationHasContent, targetMessageId, pinConversationToBottom, markProgrammaticScroll, captureScrollAnchor]);
  const messageNumberOffset = snapshot?.messageNumberOffset || 0;
  const stickyUserMessage = stickyUserMessageId ? allMessages.find((message) => message.messageId === stickyUserMessageId) : undefined;
  const stickyUserText = stickyUserMessage?.role === "user" ? messageMarkdown(stickyUserMessage).trim().split("\n", 1)[0] || `${roles.user} message` : "";
  const title = snapshot?.name || session.name || session.firstMessage || "New session";
  const modelValue = snapshot?.model ? `${snapshot.model.provider}/${snapshot.model.id}` : "";
  const selectedSessionModel = models.find((model) => `${model.provider}/${model.id}` === modelValue);
  const thinkingLevels = snapshot?.availableThinkingLevels?.length ? snapshot.availableThinkingLevels : selectedSessionModel?.thinkingLevels || ["off"];
  const cacheRetentionValue = snapshot?.cacheRetention?.value;
  const cacheRetentionSource = snapshot?.cacheRetention?.source;
  const [presetCatalog, setPresetCatalog] = useState<ModelPresetSettings | null>(null);
  useEffect(() => {
    if (!infoOpen || isSubagent) return;
    let cancelled = false;
    void api.modelPresets(workspace.id).then((presets) => { if (!cancelled) setPresetCatalog(presets); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [infoOpen, isSubagent, workspace.id]);
  const presetOptions = useMemo(() => {
    const enabled = presetCatalog?.presets || [];
    const fallback = enabled.find((preset) => preset.id === presetCatalog?.defaultPresetId) || enabled[0];
    return [{ value: "", label: fallback ? `Default preset · ${fallback.name}` : "Default preset" }, ...enabled.map((preset) => ({ value: preset.id, label: preset.name, status: preset.id === presetCatalog?.defaultPresetId ? "default" : undefined }))];
  }, [presetCatalog]);
  const sessionPresetId = snapshot?.modelPresetId || "";
  const presetValue = presetOptions.some((option) => option.value === sessionPresetId) ? sessionPresetId : "";
  const displayedQueue = useMemo(() => applyQueueOperations(snapshot?.queue || [], optimisticQueueOperations), [snapshot?.queue, optimisticQueueOperations]);
  const queuedFollowUpCount = displayedQueue.filter((item) => item.mode === "followUp").length;
  const backgroundQuestions = snapshot?.backgroundQuestions || [];
  const sessionContextPercent = snapshot?.stats?.contextUsage?.percent;
  const questionUi = useMemo<QuestionUi>(() => ({
    groups: new Map((snapshot?.questions || []).map((group) => [group.toolCallId, group])),
    busyId: questionBusyId,
    drafts: questionDrafts,
    onDraftChange: changeQuestionDraft,
    onAnswer: (toolCallId, answers) => { if (!send({ type: "answer-question", toolCallId, answers })) setStatus("Connection is not ready"); else setQuestionBusyId(toolCallId); },
    onDismiss: (toolCallId) => { if (!send({ type: "dismiss-question", toolCallId })) setStatus("Connection is not ready"); else setQuestionBusyId(toolCallId); },
  }), [snapshot?.questions, questionBusyId, questionDrafts, changeQuestionDraft]);
  const pendingApprovals = snapshot?.approvals || [];
  const toolApprovalUi = useMemo<ToolApprovalUi>(() => {
    const approvals = snapshot?.approvals || [];
    const byToolCall = new Map<string, ToolApprovalRequest[]>();
    for (const approval of approvals) byToolCall.set(approval.anchorToolCallId, [...byToolCall.get(approval.anchorToolCallId) || [], approval]);
    const busy = approvals.some((approval) => approval.approvalId === approvalBusyId) ? approvalBusyId : undefined;
    return {
      byToolCall,
      busyId: busy,
      onDecide: (approvalId, approve) => { if (!send({ type: approve ? "approve-tool" : "deny-tool", approvalId })) setStatus("Connection is not ready"); else setApprovalBusyId(approvalId); },
    };
  }, [snapshot?.approvals, approvalBusyId]);
  const statusIsError = commandNotice ? commandNotice.kind === "error" : Boolean(runtimeError) || !["Connecting session", "Loading conversation", "Refreshing conversation", ...(connectFailures >= connectFailureNoticeLimit ? [] : ["Reconnecting…"]), "Compacting context", "AI is working", "Ready", "Changing model", "Changing thinking level", "Preparing fork", "Forking session", "Rolling back latest user message", "Restoring rolled back user message"].includes(status) && !status.startsWith("Running ");

  function applyAuthoritativeQueueState(state: QueueState) {
    if (state.confirmedOperationId) setOptimisticQueueOperations((current) => current.filter((operation) => operation.id !== state.confirmedOperationId));
    removeQueuedOutbox(state.queue);
    setSnapshot((current) => !current || state.queueRevision < current.queueRevision ? current : { ...current, queue: state.queue, queueRevision: state.queueRevision });
  }

  function mutateOutbox(updater: (current: OutboxMessage[]) => OutboxMessage[]): void {
    const next = capOutbox(updater(outboxRef.current));
    if (next === outboxRef.current) return;
    outboxRef.current = next;
    setOutbox(next);
  }
  function clearOutboxTimer(clientId: string): void {
    const timer = outboxTimersRef.current.get(clientId);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    outboxTimersRef.current.delete(clientId);
  }
  function patchOutbox(clientId: string, patch: Partial<OutboxMessage>): void {
    if (!outboxRef.current.some((record) => record.clientId === clientId)) return;
    clearOutboxTimer(clientId);
    mutateOutbox((current) => current.map((record) => {
      if (record.clientId !== clientId) return record;
      const next: OutboxMessage = { ...record, ...patch };
      if ("error" in patch && patch.error === undefined) delete next.error;
      return next;
    }));
  }
  function removeOutbox(clientId: string): void {
    if (!outboxRef.current.some((record) => record.clientId === clientId)) return;
    clearOutboxTimer(clientId);
    mutateOutbox((current) => current.filter((record) => record.clientId !== clientId));
  }
  function sendPromptFrame(record: OutboxMessage): string | undefined {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return OUTBOX_CONNECTION_NOT_READY_ERROR;
    try {
      socket.send(JSON.stringify({ type: "prompt", text: record.text, attachments: record.attachments || [], clientId: record.clientId }));
      return undefined;
    } catch (reason) {
      return reason instanceof Error ? reason.message : "Cannot send message";
    }
  }
  function handleOutboxTimeout(clientId: string): void {
    const record = outboxRef.current.find((item) => item.clientId === clientId);
    if (!record || record.status !== "scheduling") return;
    if (record.attempts >= OUTBOX_MAX_AUTO_ATTEMPTS) {
      patchOutbox(clientId, { status: "failed", error: OUTBOX_UNCONFIRMED_ERROR });
      return;
    }
    const next: OutboxMessage = { ...record, attempts: record.attempts + 1 };
    patchOutbox(clientId, { attempts: next.attempts });
    const failure = sendPromptFrame(next);
    if (failure) patchOutbox(clientId, { status: "failed", error: failure });
  }
  function failSchedulingOutbox(error: string): void {
    for (const record of [...outboxRef.current]) if (record.status === "scheduling") patchOutbox(record.clientId, { status: "failed", error });
  }
  function removeQueuedOutbox(queue: QueuedMessage[]): void {
    const clientIds = new Set(queue.map((item) => item.clientId).filter((clientId): clientId is string => Boolean(clientId)));
    if (clientIds.size === 0) return;
    for (const record of [...outboxRef.current]) if (clientIds.has(record.clientId)) removeOutbox(record.clientId);
  }
  function resendOutboxAfterSnapshot(): void {
    for (const record of [...outboxRef.current]) {
      if (record.status !== "scheduling" && record.status !== "failed") continue;
      if (record.attempts >= OUTBOX_MAX_AUTO_ATTEMPTS) {
        if (record.status === "scheduling" || !record.error) patchOutbox(record.clientId, { status: "failed", error: record.error || OUTBOX_UNCONFIRMED_ERROR });
        continue;
      }
      const next: OutboxMessage = { ...record, status: "scheduling", attempts: record.attempts + 1 };
      delete next.error;
      patchOutbox(record.clientId, { status: "scheduling", attempts: next.attempts, error: undefined });
      const failure = sendPromptFrame(next);
      if (failure) patchOutbox(record.clientId, { status: "failed", error: failure });
    }
  }
  function handlePromptAck(clientId: unknown, status: unknown, error: unknown): void {
    if (typeof clientId !== "string" || !clientId) return;
    if (status === "queued" || status === "delivered") { removeOutbox(clientId); return; }
    if (status === "rejected") patchOutbox(clientId, { status: "rejected", error: typeof error === "string" && error.trim() ? error : OUTBOX_REJECTED_ERROR });
  }
  function copyOutboxMessage(record: OutboxMessage): void {
    void navigator.clipboard.writeText(record.text || outboxDisplayText(record)).catch(() => setStatus("Cannot copy message"));
  }
  function editOutboxMessage(record: OutboxMessage): void {
    const files = outboxAttachmentFiles(record);
    removeOutbox(record.clientId);
    setDraft(record.text);
    setAttachments(files.map((file) => ({ id: crypto.randomUUID(), file })));
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
  }
  function resendOutboxMessage(record: OutboxMessage): void {
    if (record.status === "scheduling") return;
    const next: OutboxMessage = { ...record, status: "scheduling", attempts: 1 };
    delete next.error;
    patchOutbox(record.clientId, { status: "scheduling", attempts: 1, error: undefined });
    const failure = sendPromptFrame(next);
    if (failure) patchOutbox(record.clientId, { status: "failed", error: failure });
  }
  function dismissOutboxMessage(record: OutboxMessage): void {
    removeOutbox(record.clientId);
  }

  function send(command: object): boolean { if (socketRef.current?.readyState !== WebSocket.OPEN) return false; socketRef.current.send(JSON.stringify(command)); return true; }
  function selectWidth(width: ChatWidth) { setChatWidth(width); localStorage.setItem("arkcode-chat-width", width); }
  function showEarlierMessages() {
    if (!snapshot?.hasEarlierMessages || loadingEarlierMessages) return;
    followOutputRef.current = false;
    setStickyUserMessageId(undefined);
    setLoadingEarlierMessages(true);
    if (!send({ type: "load-earlier" })) setLoadingEarlierMessages(false);
  }
  function updateConversationPosition(element: HTMLDivElement, options?: { fromScroll?: boolean }) {
    if (options?.fromScroll && programmaticScrollRef.current) {
      // A pin or the prepend compensation moved the view to a scripted position; this scroll event reports that position and leaves the follow flag alone.
      programmaticScrollRef.current = false;
      if (programmaticScrollClearFrameRef.current !== undefined) { window.cancelAnimationFrame(programmaticScrollClearFrameRef.current); programmaticScrollClearFrameRef.current = undefined; }
    } else {
      followOutputRef.current = conversationSticksToBottom(element);
    }
    const containerTop = element.getBoundingClientRect().top;
    let nextUserMessageId: string | undefined;
    for (const userMessage of element.querySelectorAll<HTMLElement>(".message-user[data-message-id]")) {
      if (userMessage.getClientRects().length === 0) continue;
      if (userMessage.getBoundingClientRect().top > containerTop + 1) break;
      nextUserMessageId = userMessage.dataset.messageId;
    }
    setStickyUserMessageId((current) => current === nextUserMessageId ? current : nextUserMessageId);
    rememberConversationMetrics(element);
    captureScrollAnchor(element);
  }
  /** Stores the geometry the reader currently sees, so a prepended page can be compensated by the height it added above the viewport. */
  function rememberConversationMetrics(element: HTMLDivElement) {
    conversationMetricsRef.current = { scrollHeight: element.scrollHeight, scrollTop: element.scrollTop };
  }
  /** Reports whether some element between the wheel target and the composer form scrolls in the direction of the wheel delta. */
  function scrollsInsideComposer(target: EventTarget | null, form: HTMLFormElement, deltaY: number): boolean {
    for (let element = target instanceof Element ? target : null; element && element !== form; element = element.parentElement) {
      if (element.scrollHeight <= element.clientHeight + 1) continue;
      const remaining = deltaY > 0 ? element.scrollHeight - element.clientHeight - element.scrollTop : element.scrollTop;
      if (remaining > 1) return true;
    }
    return false;
  }
  /** Wheel over the composer area moves the message list while no composer element under the pointer scrolls in that direction. */
  function forwardComposerWheel(event: ReactWheelEvent<HTMLFormElement>) {
    const conversation = conversationRef.current;
    if (!conversation || event.deltaY === 0) return;
    if (scrollsInsideComposer(event.target, event.currentTarget, event.deltaY)) return;
    conversation.scrollBy({ top: event.deltaY });
    updateConversationPosition(conversation);
  }
  function locateMessage(messageId: string) {
    const conversation = conversationRef.current;
    const message = document.getElementById(`message-${messageId}`);
    if (!conversation || !message) return;
    followOutputRef.current = false;
    const conversationTop = conversation.getBoundingClientRect().top;
    const messageTop = message.getBoundingClientRect().top;
    const stickyHeight = conversation.querySelector<HTMLElement>(".conversation-sticky-user")?.getBoundingClientRect().height || 0;
    conversation.scrollTo({ top: Math.max(0, conversation.scrollTop + messageTop - conversationTop - stickyHeight - 8), behavior: "smooth" });
  }
  function addFiles(files: FileList | File[] | null) {
    if (!files) return;
    const nextFiles = Array.from(files);
    setAttachments((current) => [...current, ...nextFiles.map((file) => ({ id: crypto.randomUUID(), file }))]);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }
  function pasteAttachments(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    const images = Array.from(event.clipboardData.items).filter((item) => item.kind === "file" && item.type.startsWith("image/")).map((item) => item.getAsFile()).filter((file): file is File => Boolean(file));
    if (images.length === 0) return;
    event.preventDefault();
    addFiles(images.map((file, index) => file.name ? file : new File([file], `pasted-image-${Date.now()}-${index + 1}.png`, { type: file.type || "image/png" })));
  }
  function removeAttachment(id: string) {
    setAttachments((current) => current.filter((item) => item.id !== id));
  }
  async function prepareFork(entryId: string) {
    setActionBusy(true); setStatus("Preparing fork");
    try {
      const result = await api.sessions(workspace.id);
      const baseName = title.replace(/ - fork \d+$/, "");
      const escapedBaseName = baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`^${escapedBaseName} - fork (\\d+)$`);
      const highestForkNumber = result.sessions.reduce((highest, item) => { const match = pattern.exec(item.name || item.firstMessage || "New session"); return Math.max(highest, match ? Number(match[1]) : 0); }, 0);
      setForkDialog({ entryId, defaultName: `${baseName} - fork ${highestForkNumber + 1}` }); setStatus(snapshot && !snapshot.isIdle ? "AI is working" : "Ready");
    } catch (reason) { setStatus(reason instanceof Error ? reason.message : "Cannot prepare fork"); }
    finally { setActionBusy(false); }
  }
  async function forkSession(name: string) {
    if (!forkDialog) return;
    setActionBusy(true); setStatus("Forking session");
    try {
      const forked = await api.forkSession(workspace.id, session.id, forkDialog.entryId);
      await api.updateSession(workspace.id, forked.id, { name });
      setForkDialog(null); onSessionChanged(); onSessionForked(forked.id);
    } catch (reason) { setStatus(reason instanceof Error ? reason.message : "Cannot fork session"); throw reason; }
    finally { setActionBusy(false); }
  }
  async function confirmRollback() {
    if (!rollbackEntryId) return;
    setActionBusy(true); setStatus("Rolling back latest user message");
    try {
      const rollback = await api.rollbackSession(workspace.id, session.id, rollbackEntryId);
      rollbackDraftRef.current = rollback.id; rollbackPromptRef.current = null; setDraft(rollback.draft); setSnapshot((current) => current ? { ...current, rollbackEntryId: undefined, rollback } : current); setRollbackEntryId(null); onSessionChanged(); setStatus("Ready"); window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
    } catch (reason) { setStatus(reason instanceof Error ? reason.message : "Cannot roll back session"); }
    finally { setActionBusy(false); }
  }
  async function restoreRollback() {
    if (!snapshot?.rollback || actionBusy) return;
    setActionBusy(true); setStatus("Restoring rolled back user message");
    try { await api.restoreRollback(workspace.id, session.id); rollbackDraftRef.current = ""; rollbackPromptRef.current = null; setDraft(""); setSnapshot((current) => current ? { ...current, rollback: undefined } : current); onSessionChanged(); setStatus("Ready"); }
    catch (reason) { setStatus(reason instanceof Error ? reason.message : "Cannot restore rolled back message"); }
    finally { setActionBusy(false); }
  }
  async function updateQueue(itemId: string, update: { direction?: "up" | "down"; mode?: "steering" | "followUp" }) {
    const operation: OptimisticQueueOperation = { id: crypto.randomUUID(), type: "update", itemId, update };
    setOptimisticQueueOperations((current) => [...current, operation]);
    try { applyAuthoritativeQueueState(await api.updateQueuedMessage(workspace.id, session.id, itemId, update, operation.id)); }
    catch (reason) { setOptimisticQueueOperations((current) => current.filter((item) => item.id !== operation.id)); setStatus(reason instanceof Error ? reason.message : "Cannot update queued message"); }
  }
  async function takeQueuedMessageForEdit(item: { id: string; text: string }) {
    if (queueBusy) return;
    const operation: OptimisticQueueOperation = { id: crypto.randomUUID(), type: "remove", itemId: item.id };
    setQueueBusy(true);
    setOptimisticQueueOperations((current) => [...current, operation]);
    try {
      const result = await api.takeQueuedMessage(workspace.id, session.id, item.id, operation.id);
      applyAuthoritativeQueueState(result);
      setAttachments([]);
      setDraft(result.text);
      setQueuedEditCandidate(null);
      window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
    } catch (reason) { setOptimisticQueueOperations((current) => current.filter((queuedOperation) => queuedOperation.id !== operation.id)); setStatus(reason instanceof Error ? reason.message : "Cannot edit queued message"); }
    finally { setQueueBusy(false); }
  }
  function editQueuedMessage(item: { id: string; text: string }) {
    if (draft.trim() || attachments.length > 0) setQueuedEditCandidate(item);
    else void takeQueuedMessageForEdit(item);
  }
  async function mergeQueuedFollowUps() {
    if (queueBusy) return;
    const operation: OptimisticQueueOperation = { id: crypto.randomUUID(), type: "merge-follow-ups" };
    setQueueBusy(true);
    setOptimisticQueueOperations((current) => [...current, operation]);
    try { applyAuthoritativeQueueState(await api.mergeQueuedFollowUps(workspace.id, session.id, operation.id)); }
    catch (reason) { setOptimisticQueueOperations((current) => current.filter((item) => item.id !== operation.id)); setStatus(reason instanceof Error ? reason.message : "Cannot merge queued follow-ups"); }
    finally { setQueueBusy(false); }
  }
  function suggestCache() {
    if (suggestCacheRef.current.workspaceId !== workspace.id) suggestCacheRef.current = { workspaceId: workspace.id };
    return suggestCacheRef.current;
  }
  function mcpItemsFor(configured: import("../types").McpConfiguredServer[], servers: import("../types").McpServerView[] | undefined, query: string): SuggestItem[] {
    const split = splitMcpQuery(query);
    if (split) {
      const server = servers?.find((entry) => entry.name === split.server);
      if (!server) return [];
      return filterSuggestItems(server.tools.map((tool) => ({ id: `mcp:${server.name}/${tool}`, kind: "mcp" as const, label: `${server.name}/${tool}`, detail: "tool", insert: `$${server.name}/${tool}` })), split.tool);
    }
    return filterSuggestItems(configured.map((server) => ({ id: `mcp:${server.name}`, kind: "mcp" as const, label: server.name, detail: server.description || server.transport, status: server.exposure, insert: `$${server.name}` })), query);
  }
  function prefetchMcpTools() {
    const cache = suggestCache();
    if (cache.servers || cache.prefetching) return;
    cache.prefetching = true;
    void api.mcpServers(workspace.id).then((response) => {
      cache.servers = response.servers.filter((server) => server.enabled);
    }).catch(() => undefined).finally(() => { cache.prefetching = false; });
  }
  function closeSuggest() {
    suggestSequenceRef.current += 1;
    setSuggest(null);
  }
  function applySuggestItem(item: SuggestItem) {
    if (!suggest) return;
    const next = applySuggestion(draft, suggest.trigger, item.insert);
    setDraft(next.text);
    closeSuggest();
    window.requestAnimationFrame(() => {
      const textarea = composerTextareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(next.caret, next.caret);
    });
  }
  function updateSuggest(text: string, caret: number) {
    if (suggestTimerRef.current !== undefined) window.clearTimeout(suggestTimerRef.current);
    const trigger = detectTrigger(text, caret);
    const sequence = suggestSequenceRef.current + 1;
    suggestSequenceRef.current = sequence;
    if (!trigger) { setSuggest(null); return; }
    if (trigger.kind === "file") {
      setSuggest({ trigger, items: [], selected: 0, loading: true, truncated: false });
      suggestTimerRef.current = window.setTimeout(() => {
        void api.searchWorkspaceFiles(workspace.id, trigger.query).then((result) => {
          if (suggestSequenceRef.current !== sequence) return;
          setSuggest({ trigger, items: result.entries.map((entry) => ({ id: `file:${entry.path}`, kind: "file" as const, label: entry.path.split("/").pop() || entry.path, detail: entry.path, insert: `@${entry.path}` })), selected: 0, loading: false, truncated: result.truncated });
        }).catch(() => { if (suggestSequenceRef.current === sequence) setSuggest({ trigger, items: [], selected: 0, loading: false, truncated: false }); });
      }, 120);
      return;
    }
    const cache = suggestCache();
    if (trigger.kind === "skill") {
      if (cache.skills && cache.commands) { setSuggest({ trigger, items: filterSuggestItems(withBuiltinCommands([...cache.skills, ...cache.commands]), trigger.query), selected: 0, loading: false, truncated: false }); return; }
      setSuggest({ trigger, items: [], selected: 0, loading: true, truncated: false });
      const skillsPromise = cache.skills ? Promise.resolve(cache.skills) : api.skills(workspace.id).then((response) => [...response.builtin, ...response.global, ...response.workspace].filter((skill) => skill.enabled).map((skill) => ({ id: `skill:${skill.name}`, kind: "skill" as const, label: skill.name, detail: skill.description, status: skill.source, insert: `/skill:${skill.name}` }))).catch(() => null);
      const commandsPromise = cache.commands ? Promise.resolve(cache.commands) : api.extensions(workspace.id).then((response) => {
        const commands = new Map<string, SuggestItem>();
        for (const extension of response.extensions) for (const command of extension.commands) commands.set(command.name, { id: `command:${command.name}`, kind: "command", label: command.name, detail: command.description || "Extension command", status: "Extension", insert: `/${command.name}` });
        return [...commands.values()];
      }).catch(() => null);
      void Promise.all([skillsPromise, commandsPromise]).then(([skills, commands]) => {
        if (suggestCacheRef.current !== cache) return;
        if (skills) cache.skills = skills;
        if (commands) cache.commands = commands;
        if (suggestSequenceRef.current !== sequence) return;
        const items = withBuiltinCommands([...(cache.skills ?? []), ...(cache.commands ?? [])]);
        setSuggest({ trigger, items: filterSuggestItems(items, trigger.query), selected: 0, loading: false, truncated: false });
      });
      return;
    }
    if (splitMcpQuery(trigger.query)) {
      if (cache.servers) { setSuggest({ trigger, items: mcpItemsFor(cache.configured || [], cache.servers, trigger.query), selected: 0, loading: false, truncated: false }); return; }
      setSuggest({ trigger, items: [], selected: 0, loading: true, truncated: false });
      void api.mcpServers(workspace.id).then((response) => {
        if (suggestCacheRef.current !== cache) return;
        const servers = response.servers.filter((server) => server.enabled);
        cache.servers = servers;
        if (suggestSequenceRef.current !== sequence) return;
        setSuggest({ trigger, items: mcpItemsFor(cache.configured || [], servers, trigger.query), selected: 0, loading: false, truncated: false });
      }).catch(() => { if (suggestCacheRef.current === cache && suggestSequenceRef.current === sequence) setSuggest(null); });
      return;
    }
    if (cache.configured) {
      setSuggest({ trigger, items: mcpItemsFor(cache.configured, cache.servers, trigger.query), selected: 0, loading: false, truncated: false });
      prefetchMcpTools();
      return;
    }
    setSuggest({ trigger, items: [], selected: 0, loading: true, truncated: false });
    void api.mcpConfigured().then((response) => {
      if (suggestCacheRef.current !== cache) return;
      const configured = response.servers.filter((server) => server.enabled);
      cache.configured = configured;
      if (suggestSequenceRef.current !== sequence) return;
      setSuggest({ trigger, items: mcpItemsFor(configured, cache.servers, trigger.query), selected: 0, loading: false, truncated: false });
      prefetchMcpTools();
    }).catch(() => { if (suggestCacheRef.current === cache && suggestSequenceRef.current === sequence) setSuggest(null); });
  }
  function moveSuggestion(direction: number) {
    if (!suggest) return;
    const count = suggest.items.length;
    if (count === 0) return;
    setSuggest({ ...suggest, selected: (suggest.selected + direction + count) % count });
  }
  async function reloadResources(args: string) {
    if (args) { setCommandNotice({ kind: "error", message: "Usage: /reload" }); return; }
    const hasQueuedWork = snapshot?.queue.length || optimisticQueueOperations.length || outbox.some((record) => record.status === "scheduling");
    if (active || status === "Compacting context" || hasQueuedWork || preparingAttachments || queueBusy || actionBusy) {
      setCommandNotice({ kind: "error", message: "Wait for the session and queue to finish before reloading" });
      return;
    }
    const request = Symbol();
    reloadRequestRef.current = request;
    setCommandNotice({ kind: "working", message: "Reloading session resources…" });
    setDraft("");
    try {
      await api.reloadSession(workspace.id, session.id);
      if (reloadRequestRef.current !== request) return;
      suggestCacheRef.current = { workspaceId: workspace.id };
      setSuggest((current) => current?.trigger.kind === "file" ? current : null);
      setCommandNotice({ kind: "success", message: "Session resources reloaded" });
    } catch (reason) {
      if (reloadRequestRef.current === request) setCommandNotice({ kind: "error", message: `Reload failed: ${reason instanceof Error ? reason.message : "Unknown error"}` });
    } finally {
      if (reloadRequestRef.current === request) reloadRequestRef.current = null;
    }
  }
  async function autonameSession(args: string) {
    if (args) { setCommandNotice({ kind: "error", message: "Usage: /autoname" }); return; }
    if (active || status === "Compacting context" || preparingAttachments || !snapshot || leafEntryId) { setCommandNotice({ kind: "error", message: "Wait for the session to finish before naming" }); return; }
    setCommandNotice({ kind: "working", message: "Naming session…" });
    setDraft("");
    try {
      await api.autonameSession(workspace.id, session.id);
      setCommandNotice({ kind: "success", message: "Session title updated" });
    } catch (reason) {
      setCommandNotice({ kind: "error", message: `Naming failed: ${reason instanceof Error ? reason.message : "Unknown error"}` });
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (leafEntryId || isSubagent || reloadRequestRef.current !== null) return;
    closeSuggest();
    const text = draft.trim();
    const reloadArgs = reloadCommandArguments(text);
    if (reloadArgs !== null) { await reloadResources(reloadArgs); return; }
    const autonameArgs = autonameCommandArguments(text);
    if (autonameArgs !== null) { await autonameSession(autonameArgs); return; }
    setCommandNotice(null);
    const compactInstructions = compactCommandInstructions(text);
    if (compactInstructions !== null) {
      if (!send({ type: "compact", instructions: compactInstructions || undefined })) { setStatus("Connection is not ready"); return; }
      setStatus("Compacting context");
      setDraft("");
      return;
    }
    if ((!text && attachments.length === 0) || preparingAttachments) return;
    const rollback = snapshot?.rollback;
    setPreparingAttachments(true);
    let clientId: string | undefined;
    try {
      const encoded = await Promise.all(attachments.map(async (attachment) => ({ name: attachment.file.name, mimeType: attachment.file.type || "application/octet-stream", data: await fileData(attachment.file) })));
      clientId = crypto.randomUUID();
      const record: OutboxMessage = { clientId, text, createdAt: Date.now(), status: "scheduling", attempts: 1 };
      if (encoded.length > 0) record.attachments = encoded;
      mutateOutbox((current) => [...current, record]);
      followOutputRef.current = true;
      if (rollback) rollbackPromptRef.current = { rollbackId: rollback.id, text };
      setSnapshot((current) => current ? { ...current, rollback: undefined } : current);
      setAttachments([]);
      setDraft("");
      const failure = sendPromptFrame(record);
      if (failure) throw new Error(failure);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Cannot read attachments";
      if (clientId) patchOutbox(clientId, { status: "failed", error: message });
      setStatus(message);
    }
    finally { setPreparingAttachments(false); }
  }

  return <RoleLabels.Provider value={roles}><SubagentRunsContext.Provider value={subagentRuns}><LiveNestedToolsContext.Provider value={liveNestedTools}><QuestionUiContext.Provider value={questionUi}><ToolApprovalUiContext.Provider value={toolApprovalUi}><OpenMemoryContext.Provider value={onOpenMemory}><section className={`chat-page ${leafEntryId ? "historical-branch" : ""} chat-width-${chatWidth}`} aria-busy={isLoading}>
    <div className="chat-top">{origin && <div className="parent-agent-bar" aria-label="Parent Agent status"><Sparkles size={14} /><span>Parent Agent</span>{origin.parentDeleted ? <strong>Session deleted</strong> : <SessionReference className="parent-agent-title" link={internalSessionLink(workspace.id, origin.parentSessionId)}>{parentSession?.name || parentSession?.firstMessage || "Parent Agent"}</SessionReference>}<SubagentBadge items={agentItems} open={subagentListOpen} onToggle={() => setSubagentListOpen((open) => !open)} /><span className={`status-dot ${parentStatus?.state === "error" ? "error" : ""}`} title={parentStatus?.errorMessage}><i className={parentStatus?.state === "running" ? "working" : parentStatus?.state === "error" ? "error" : ""} /><span>{parentStatus?.waitingForApproval ? "waiting for approval" : parentStatus?.state || "ready"}</span></span>{!origin.parentDeleted && <SessionReference className="parent-request-link" link={origin.parentLink} leafEntryId={origin.parentLeafEntryId}>Open parent request</SessionReference>}</div>}<header className="page-header chat-header">
      <div className="chat-title">{onBackToSearch && <button type="button" className="subtle-icon-button chat-back-to-search" title="Back to search results" aria-label="Back to search results" onClick={onBackToSearch}><ChevronLeft size={16} /></button>}<h2>{title}</h2><button className="subtle-icon-button" title="Rename session" disabled={isLoading || Boolean(leafEntryId)} onClick={() => setRenameOpen(true)}><Pencil size={14} /></button>{!isSubagent && <SubagentBadge items={agentItems} open={subagentListOpen} onToggle={() => setSubagentListOpen((open) => !open)} />}<span className={`status-dot ${statusIsError ? "error" : ""}`} role="status" title={runtimeError || (statusIsError || commandNotice ? displayStatus : undefined)}><i className={statusIsError ? "error" : active || isLoading || commandBusy || idleSubagentsWorking ? "working" : ""} /><span>{displayStatus}</span></span></div>
      <div className="chat-header-actions"><button type="button" className={`subtle-icon-button chat-search-toggle ${findOpen ? "active" : ""}`} title={`Search in session (${SESSION_FIND_SHORTCUT})`} aria-label={`Search in session (${SESSION_FIND_SHORTCUT})`} aria-pressed={findOpen} onClick={() => { if (findOpen) setFindOpen(false); else { setFindOpen(true); setFindFocusRequest((value) => value + 1); } }}><Search size={16} /></button><span className="chat-context-usage" aria-label={sessionContextPercent == null ? "Context usage unavailable" : `Context usage ${sessionContextPercent.toFixed(1)}%`}>{sessionContextPercent == null ? "—" : `${sessionContextPercent.toFixed(1)}%`}</span><div className="session-info-root" ref={infoRef}><button className="subtle-icon-button" title="Session information" disabled={isLoading} aria-expanded={infoOpen} onClick={() => setInfoOpen((current) => !current)}><Info size={16} /></button>{infoOpen && <div className="session-info-panel"><h3>Session information</h3><dl><div><dt>Created</dt><dd>{new Date(session.created).toLocaleString()}</dd></div><div><dt>Updated</dt><dd>{new Date(session.modified).toLocaleString()}</dd></div><div><dt>Messages</dt><dd>{snapshot?.totalDisplayMessages ?? session.messageCount}</dd></div><div><dt>Context</dt><dd>{sessionContextPercent == null ? "Unknown" : `${sessionContextPercent.toFixed(1)}% · ${number(snapshot?.stats?.contextUsage?.tokens || 0)} / ${number(snapshot?.stats?.contextUsage?.contextWindow || 0)}`}</dd></div><div><dt>Cache retention</dt><dd className="session-retention-cell"><span>{cacheRetentionSource === "session" ? "Session override" : cacheRetentionValue ? "Default" : "Unknown"}</span><span className="session-retention-control" role="group" aria-label="Cache retention">{(["short", "long"] as const).map((value) => <button type="button" className={cacheRetentionValue === value ? "active" : ""} aria-pressed={cacheRetentionValue === value} disabled={isLoading || Boolean(leafEntryId)} title={`Use ${value} prompt cache retention for this Session`} onClick={() => send({ type: "set-cache-retention", value })} key={value}>{value}</button>)}</span></dd></div>{!isSubagent && <div><dt>Model preset</dt><dd className="session-preset-cell"><Select ariaLabel="Session model preset" value={presetValue} options={presetOptions} disabled={isLoading || active || Boolean(leafEntryId)} onChange={(value) => { send({ type: "set-model-preset", presetId: value }); }} /></dd></div>}<div><dt>Input total</dt><dd>{number(snapshot?.stats?.tokens.input ?? 0)}<ModelCallTime milliseconds={snapshot?.modelSpeed?.inputMs} description="Time spent in model requests before the first token; tool execution, waiting and idle time are excluded" /></dd></div><div><dt>Output total</dt><dd>{number(snapshot?.stats?.tokens.output ?? 0)}<ModelCallTime milliseconds={snapshot?.modelSpeed?.outputMs} description="Time spent in model requests after the first token; tool execution, waiting and idle time are excluded" /></dd></div><div><dt>Model speed</dt><ModelSpeedCell speed={snapshot?.modelSpeed} /></div><div><dt>Cost</dt><dd>${number(snapshot?.stats?.cost ?? 0)}</dd></div></dl><div className="session-info-actions"><button type="button" onClick={() => void navigator.clipboard.writeText(sessionPermalink(workspace.id, session.id, undefined, leafEntryId)).then(() => { setSessionLinkCopied(true); window.setTimeout(() => setSessionLinkCopied(false), 1200); })}>{sessionLinkCopied ? <Check size={14} /> : <Link2 size={14} />}{sessionLinkCopied ? "Session URL copied" : "Copy session URL"}</button><div className="chat-width-control" aria-label="Conversation width">{(["compact", "wide", "full"] as const).map((width) => <button className={chatWidth === width ? "active" : ""} title={`${width} conversation width`} onClick={() => selectWidth(width)} key={width}>{width}</button>)}</div></div></div>}</div></div>
      <SessionFindBar open={findOpen} sessionId={session.id} conversationRef={conversationRef} focusRequest={findFocusRequest} onBeforeScroll={stopFollowingForFind} onClose={() => setFindOpen(false)} />
    </header>
    {connectFailures >= connectFailureNoticeLimit && <div className="chat-connection-notice" role="alert"><TriangleAlert size={14} /><span>Cannot reach the Ark Code agent service.</span><span className="chat-connection-notice-detail">Retrying the connection in the background.</span></div>}
    {leafEntryId && <div className="historical-branch-banner"><span>Historical conversation branch</span><SessionReference link={`agent://workspace/${encodeURIComponent(workspace.id)}/session/${encodeURIComponent(session.id)}`}>Open current conversation</SessionReference></div>}
    {subagentListOpen && agentItems.length > 0 && <SubagentList items={agentItems} sessionId={session.id} />}</div>
    <div ref={conversationRef} className={`conversation ${isLoading ? "conversation-loading" : allMessages.length === 0 && outbox.length === 0 ? "conversation-empty" : ""}`} onScroll={(event) => updateConversationPosition(event.currentTarget, { fromScroll: true })}>
      {isLoading ? <div className="session-loading" role="status" aria-live="polite"><div className="session-loading-icon"><LoaderCircle size={20} /></div><div><strong>Loading conversation</strong><span>{status}</span></div><div className="session-loading-progress" aria-label="Session loading progress"><i /></div></div> : allMessages.length === 0 && outbox.length === 0 ? <div className="empty-chat"><div className="empty-orb"><Sparkles size={28} /></div><h1>{isSubagent ? "SubAgent conversation" : "What are we building?"}</h1><p>{isSubagent ? <>Parent Agent manages this conversation in <strong>{workspace.name}</strong>.</> : <>Ask AI to inspect, explain, or change files in <strong>{workspace.name}</strong>.</>}</p></div> : <>{stickyUserMessage?.role === "user" && stickyUserMessageId && <div className="conversation-sticky-user"><button type="button" aria-label={`Go to ${roles.user} message ${stickyUserMessageId}`} onClick={() => locateMessage(stickyUserMessageId)}><span className="sticky-user-avatar"><UserRound size={15} /></span><span className="sticky-user-label">{roles.user}</span><span className="sticky-user-text" title={stickyUserText}>{stickyUserText}</span></button></div>}<div className="conversation-content">{snapshot?.hasEarlierMessages && <div className="conversation-history-page"><button type="button" disabled={loadingEarlierMessages} onClick={showEarlierMessages}>{loadingEarlierMessages ? "Loading earlier messages" : "Show earlier messages"} ({number(messageNumberOffset)})</button></div>}<TurnMessages messages={allMessages} active={active} targetMessageId={restorePosition ? undefined : resolvedTargetMessageId} hideReasoning={hideReasoning} rollbackEntryId={snapshot?.rollbackEntryId} disclosures={disclosures} onDisclosureChange={changeDisclosure} onImageOpen={(source, alt) => setImageOpen({ source, alt })} onCopyLink={(messageId) => void navigator.clipboard.writeText(pinnedPiArkLink(internalMessageLink(workspace.id, session.id, messageId), leafEntryId))} onFork={(entryId) => { if (!actionBusy && !leafEntryId) void prepareFork(entryId); }} onRollback={setRollbackEntryId} />{retryNotice && <div className="ai-feed-segment"><div className="ai-feed-content"><div className="turn-warning retrying" role="status"><TriangleAlert size={14} /><div className="turn-warning-copy"><strong>Retrying after error (attempt {retryNotice.attempt} of {retryNotice.maxAttempts})</strong><span>{retryNotice.errorMessage}</span></div></div></div></div>}{active && <div className="working-row"><span /><span /><span /></div>}{idleSubagentItems.length > 0 && <div className="subagent-live-group"><div className="subagent-live-header"><GitFork size={14} /><strong>Subagents still running</strong></div><p className="subagent-live-note">Started in an earlier turn. Each result arrives as a new message.</p>{idleSubagentItems.map((item) => <IdleSubagentRow item={item} key={item.sessionId} />)}</div>}{snapshot?.activity && <SessionActivityRow activity={snapshot.activity} />}{outbox.map((record) => <OutboxTranscriptMessage key={record.clientId} record={record} userLabel={roles.user} onCopy={copyOutboxMessage} onEdit={editOutboxMessage} onResend={resendOutboxMessage} onDismiss={dismissOutboxMessage} />)}</div></>}
    </div>
    {!isLoading && snapshot?.subagents?.managed && !leafEntryId && <div className="subagent-managed-notice"><span>The parent is managing this task.</span><button type="button" className="stop-button" title="Stop" onClick={() => send({ type: "abort" })}><CircleStop size={18} /></button></div>}
    {!isLoading && !leafEntryId && !isSubagent && <form className="composer" onSubmit={(event) => void submit(event)} onWheel={forwardComposerWheel}>
      {backgroundQuestions.length > 0 && <BackgroundQuestions groups={backgroundQuestions} busyId={questionBusyId} drafts={questionDrafts} onDraftChange={questionUi.onDraftChange} onAnswer={(toolCallId, answers) => questionUi.onAnswer(toolCallId, answers)} onDismiss={(toolCallId) => questionUi.onDismiss(toolCallId)} />}
      {pendingApprovals.length > 0 && <div className="tool-approval-notice" role="status"><ShieldAlert size={14} /><span>{pendingApprovals.length === 1 ? "A delete command is waiting for approval." : `${pendingApprovals.length} delete commands are waiting for approval.`}</span><button type="button" onClick={() => document.getElementById(`approval-${pendingApprovals[0].approvalId}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}>Show request</button></div>}
      {suggest && <ComposerSuggest kind={suggest.trigger.kind} query={suggest.trigger.query} items={suggest.items} selected={suggest.selected} loading={suggest.loading} truncated={suggest.truncated} onHover={(index) => setSuggest((current) => current ? { ...current, selected: index } : current)} onSelect={applySuggestItem} />}
      {snapshot?.rollback && <div className="rollback-restore"><span><Undo2 size={14} />Latest user message rolled back</span><button type="button" className="secondary-button" disabled={actionBusy} onClick={() => void restoreRollback()}><Undo2 size={13} />Restore message</button></div>}
      {(displayedQueue.length + outbox.length > 0) && <div className="message-queue"><div className="message-queue-title"><div><strong>Queue</strong><span>Steering runs before follow-up</span></div><button type="button" className="queue-merge-button" disabled={queueBusy || queuedFollowUpCount < 2} onClick={() => void mergeQueuedFollowUps()}>Merge follow-ups</button></div>{displayedQueue.map((item) => { const sameMode = displayedQueue.filter((queued) => queued.mode === item.mode); const position = sameMode.findIndex((queued) => queued.id === item.id); return <div className="queued-message" key={item.id}><span className={`queue-mode ${item.mode}`}>{item.mode === "steering" ? "Steering" : "Follow-up"}</span><strong title={item.text}>{item.text.split("\n")[0]}</strong><div><button type="button" title="Edit queued message" aria-label="Edit queued message" disabled={queueBusy} onClick={() => editQueuedMessage(item)}><Pencil size={12} /></button><button type="button" title="Move queued message up" disabled={queueBusy || position === 0} onClick={() => void updateQueue(item.id, { direction: "up" })}><ArrowUp size={13} /></button><button type="button" title="Move queued message down" disabled={queueBusy || position === sameMode.length - 1} onClick={() => void updateQueue(item.id, { direction: "down" })}><ArrowDown size={13} /></button><button type="button" disabled={queueBusy} onClick={() => void updateQueue(item.id, { mode: item.mode === "steering" ? "followUp" : "steering" })}>{item.mode === "steering" ? "Make follow-up" : "Make steering"}</button></div></div>; })}{outbox.map((record) => <OutboxQueueRow key={record.clientId} record={record} onCopy={copyOutboxMessage} onEdit={editOutboxMessage} onResend={resendOutboxMessage} onDismiss={dismissOutboxMessage} />)}</div>}
      {attachments.length > 0 && <div className="composer-attachments">{attachments.map((attachment) => <div className={`attachment-preview ${SUPPORTED_IMAGES.has(attachment.file.type) ? "image" : "file"}`} key={attachment.id}>{SUPPORTED_IMAGES.has(attachment.file.type) ? <PreviewImage source={attachment.file} alt={attachment.file.name} /> : <FileIcon size={18} />}<span><strong>{attachment.file.name}</strong><small>{number(attachment.file.size / 1024)} KB</small></span><button type="button" title={`Remove ${attachment.file.name}`} onClick={() => removeAttachment(attachment.id)}><Trash2 size={13} /></button></div>)}</div>}
      <textarea ref={composerTextareaRef} value={draft} onChange={(event) => { const value = event.target.value; setDraft(value); updateSuggest(value, event.currentTarget.selectionStart); }} onPaste={pasteAttachments} onClick={(event) => updateSuggest(event.currentTarget.value, event.currentTarget.selectionStart)} onKeyDown={(event) => { if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return; if (suggest) { if (event.key === "ArrowDown") { event.preventDefault(); moveSuggestion(1); return; } if (event.key === "ArrowUp") { event.preventDefault(); moveSuggestion(-1); return; } if (event.key === "Escape") { event.preventDefault(); closeSuggest(); return; } if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) { const item = suggest.items[suggest.selected]; if (item) { event.preventDefault(); applySuggestItem(item); return; } } } if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder="Send message here" rows={1} />
      <div className="composer-toolbar"><button type="button" className="attach-button" title="Add attachments or images" onClick={() => fileInputRef.current?.click()}><Paperclip size={16} /></button><input ref={fileInputRef} type="file" multiple hidden onChange={(event) => addFiles(event.target.files)} /><div className="composer-runtime composer-model"><Select ariaLabel="Session model" value={modelValue} placeholder={snapshot?.model ? `${snapshot.model.provider}/${snapshot.model.id}` : "Select…"} options={models.map((model) => ({ value: `${model.provider}/${model.id}`, label: model.name || model.id, description: `${model.providerName || model.provider} · ${model.id}` }))} onChange={(value) => { const model = models.find((item) => `${item.provider}/${item.id}` === value); if (model) { setStatus("Changing model"); send({ type: "set-model", provider: model.provider, model: model.id }); } }} /></div><div className="composer-runtime composer-thinking"><Select ariaLabel="Session thinking level" value={snapshot?.thinkingLevel || ""} options={thinkingLevels.map((level) => ({ value: level, label: level }))} onChange={(level) => { setStatus("Changing thinking level"); send({ type: "set-thinking-level", level }); }} /></div><span className="composer-hint">Enter to send · Shift Enter for a new line</span><button className="send-button" title={active ? "Send follow-up" : "Send"} disabled={commandBusy || preparingAttachments || (!draft.trim() && attachments.length === 0)}><ArrowUp size={18} /></button><button type="button" className="stop-button" title="Stop" disabled={!active} onClick={() => send({ type: "abort" })}><CircleStop size={18} /></button></div>
    </form>}
    {!isLoading && renameOpen && <NameDialog title="Rename session" description="Set a title that is easy to find in the session list." label="Session title" initialValue={title} submitLabel="Rename session" icon={<Pencil size={18} />} onClose={() => setRenameOpen(false)} onSubmit={async (name) => { send({ type: "rename-session", name }); setSnapshot((current) => current ? { ...current, name } : current); window.setTimeout(onSessionChanged, 150); setRenameOpen(false); }} />}
    {!isLoading && forkDialog && <NameDialog title="Fork session" description="Choose a name for the new session branch." label="Fork session title" initialValue={forkDialog.defaultName} submitLabel="Fork session" icon={<GitFork size={18} />} onClose={() => setForkDialog(null)} onSubmit={forkSession} />}
    {!isLoading && rollbackEntryId && <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !actionBusy) setRollbackEntryId(null); }}><div className="dialog-card compact-dialog rollback-dialog" role="dialog" aria-modal="true" aria-labelledby="rollback-session-title"><div className="dialog-header no-close"><div className="dialog-icon rollback-dialog-icon"><RotateCcw size={18} /></div><div><h2 id="rollback-session-title">Roll back latest user message?</h2><p>This removes the latest user message and its response, and returns the user message to the composer. Project files stay unchanged.</p></div></div><div className="dialog-actions"><button type="button" className="secondary-button" disabled={actionBusy} onClick={() => setRollbackEntryId(null)}>Cancel</button><button type="button" className="secondary-button rollback-confirm-button" disabled={actionBusy} onClick={() => void confirmRollback()}><RotateCcw size={14} />Roll back conversation</button></div></div></div>}
    {!isLoading && queuedEditCandidate && <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !queueBusy) setQueuedEditCandidate(null); }}><div className="dialog-card compact-dialog" role="dialog" aria-modal="true" aria-labelledby="replace-composer-title"><div className="dialog-header no-close"><div className="dialog-icon"><Pencil size={18} /></div><div><h2 id="replace-composer-title">Replace composer draft?</h2><p>The composer already contains content. Replace it with the queued message?</p></div></div><div className="dialog-actions"><button type="button" className="secondary-button" disabled={queueBusy} onClick={() => setQueuedEditCandidate(null)}>Cancel</button><button type="button" className="secondary-button" disabled={queueBusy} onClick={() => void takeQueuedMessageForEdit(queuedEditCandidate)}><Pencil size={14} />Replace draft</button></div></div></div>}
    {imageOpen && <div className="image-lightbox" role="dialog" aria-modal="true" aria-label="Image preview" onMouseDown={(event) => { if (event.target === event.currentTarget) setImageOpen(null); }}><button type="button" title="Close image preview" onClick={() => setImageOpen(null)}><X size={19} /></button><img src={imageOpen.source} alt={imageOpen.alt} /></div>}
  </section></OpenMemoryContext.Provider></ToolApprovalUiContext.Provider></QuestionUiContext.Provider></LiveNestedToolsContext.Provider></SubagentRunsContext.Provider></RoleLabels.Provider>;
}
