/**
 * Decisions of the idle compaction sweep. The sweep reads a Session list entry, decides whether the
 * Session's last message activity was handled before, and checks the runtime state of the Session
 * before it compacts. The decision functions here are pure so the behaviour check can drive them
 * directly; the per-tick Workspace memo at the end is the stateful part that skips an unchanged
 * Workspace.
 */

import { readdir, stat } from "node:fs/promises";

/** Interval of the idle compaction sweep. */
export const IDLE_COMPACTION_SWEEP_MS = 60_000;
/** How long a Session stays excluded after an idle compaction failed with an unexpected error. */
export const IDLE_COMPACTION_ERROR_BACKOFF_MS = 30 * 60_000;

/** pi reports these when the Session has no compactable history left. */
const NOTHING_TO_COMPACT_MESSAGES = ["Nothing to compact (session too small)", "Already compacted"];

/**
 * Whether the inactivity of a Session file is inside the compaction window. The lower bound is
 * inclusive and the upper bound is exclusive: a Session whose provider prompt cache already expired
 * is left unchanged, because compacting it would read the full context at a cache miss.
 */
export function idleCompactionDue(modifiedAt: Date, now: number, minutes: number, maxMinutes: number): boolean {
  const idleMs = now - modifiedAt.getTime();
  return idleMs >= minutes * 60_000 && idleMs < maxMinutes * 60_000;
}

/** The handle state that the idle compaction decision reads. */
export interface IdleCompactionState {
  /** `AgentSession.isIdle`. */
  idle: boolean;
  /** `AgentSession.isCompacting`. */
  compacting: boolean;
  /** `AgentSession.isBashRunning`. */
  bashRunning: boolean;
  /** Whether the runtime status is `running`. */
  runtimeRunning: boolean;
  activeOperations: number;
  queueLength: number;
  /** `AgentSession.pendingMessageCount`. */
  pendingMessages: number;
  pendingQuestions: number;
  pendingApprovals: number;
  /** Whether the Session runs subagent work, owns a detached result, or is an active subagent task. */
  subagentActive: boolean;
  closing: boolean;
  resourceReloading: boolean;
  /** Last activity of the Session file. */
  modifiedAt: Date;
  /** Lower bound of the inactivity window, in minutes. */
  minutes: number;
  /** Upper bound of the inactivity window, in minutes. */
  maxMinutes: number;
  now: number;
}

/**
 * Whether the idle sweep may compact this Session runtime. Every condition protects work that a
 * compaction would interrupt: a running turn, an operation, the queue, questions, approvals,
 * subagent work, a closing handle and a resource reload. The inactivity window is part of the
 * decision, so the same predicate runs before and inside the runtime operation.
 */
export function shouldIdleCompactSession(state: IdleCompactionState): boolean {
  if (state.closing || state.resourceReloading) return false;
  if (!idleCompactionDue(state.modifiedAt, state.now, state.minutes, state.maxMinutes)) return false;
  if (!state.idle || state.compacting || state.bashRunning || state.runtimeRunning) return false;
  if (state.activeOperations > 0 || state.queueLength > 0 || state.pendingMessages > 0) return false;
  if (state.pendingQuestions > 0 || state.pendingApprovals > 0) return false;
  if (state.subagentActive) return false;
  return true;
}

/**
 * Whether the Session's current last message activity was already attempted. The mark stores the
 * activity time that the last attempt used, so an unchanged Session is not attempted twice.
 */
export function idleCompactionAttempted(mark: string | undefined, modifiedAt: Date): boolean {
  return typeof mark === "string" && mark === modifiedAt.toISOString();
}

/** Inputs of the candidate filter that runs before a Session runtime is opened. */
export interface IdleCompactionCandidate {
  /** Last activity of the Session file. */
  modifiedAt: Date;
  messageCount: number;
  archived: boolean;
  /** Whether the Session belongs to a delegation. */
  subagent: boolean;
  /** Persisted attempt mark of the Session. */
  mark?: string;
  /** Time of the last failed attempt in this process, if any. */
  failedAt?: number;
  now: number;
  minutes: number;
  maxMinutes: number;
}

/** Whether the sweep should try this Session file at all. */
export function isIdleCompactionCandidate(candidate: IdleCompactionCandidate): boolean {
  if (candidate.archived || candidate.subagent || candidate.messageCount <= 0) return false;
  if (!idleCompactionDue(candidate.modifiedAt, candidate.now, candidate.minutes, candidate.maxMinutes)) return false;
  if (idleCompactionAttempted(candidate.mark, candidate.modifiedAt)) return false;
  return candidate.failedAt === undefined || candidate.now - candidate.failedAt >= IDLE_COMPACTION_ERROR_BACKOFF_MS;
}

/** The outcome of an attempt that pi rejected, as far as the sweep cares about it. */
export function idleCompactionErrorOutcome(message: string): "nothing" | "error" {
  return NOTHING_TO_COMPACT_MESSAGES.some((known) => message.includes(known)) ? "nothing" : "error";
}

/** Session directory state that one sweep tick observed. */
interface IdleCompactionMemo {
  /** `mtimeMs` of the Session directory. */
  modifiedAt: number;
  /** Number of `.jsonl` entries in the Session directory. */
  files: number;
  /** Time of the observation, which bounds how long the memo may suppress a read. */
  observedAt: number;
}

/** Observed Session directory state per Workspace path. */
const memos = new Map<string, IdleCompactionMemo>();
/** How many Workspaces keep a memo; observing a Workspace that lost its memo costs one stat. */
const MEMO_LIMIT = 64;

/** Inputs of the per-tick Workspace check of the sweep. */
export interface IdleCompactionScanInput {
  /** Workspace path, the key of the memo. */
  workspacePath: string;
  /** Session directory of the Workspace, the directory that holds the `.jsonl` files. */
  sessionDir: string;
  /** Lower bound of the inactivity window, in minutes. */
  minutes: number;
  /** Upper bound of the inactivity window, in minutes. */
  maxMinutes: number;
  /** Current time in milliseconds. */
  now?: number;
}

/**
 * How long an observed Session directory state may suppress the read of a Workspace. pi appends to
 * the Session files in place, so a message changes the file without changing the directory; the
 * memo therefore only suppresses reads for the length of the inactivity window, which keeps one
 * read inside the window that follows the last message activity. A window shorter than the sweep
 * interval keeps every tick reading, which is the behaviour of a missing memo.
 */
export function idleCompactionMemoLifetime(minutes: number, maxMinutes: number): number {
  return Math.max(IDLE_COMPACTION_SWEEP_MS, (maxMinutes - minutes) * 60_000);
}

/**
 * Whether the sweep must read this Workspace now. One tick observes the Session directory (its
 * `mtimeMs` and the number of `.jsonl` entries) and skips the Session list, the Session metadata and
 * the subagent runs while that state and the memo lifetime allow it. The observation of a tick that
 * reads anyway is stored as the new memo.
 */
export async function idleCompactionScanRequired(input: IdleCompactionScanInput): Promise<boolean> {
  const now = input.now ?? Date.now();
  const observed = await observeSessionDirectory(input.sessionDir);
  const memo = memos.get(input.workspacePath);
  if (memo && memo.modifiedAt === observed.modifiedAt && memo.files === observed.files
    && now - memo.observedAt < idleCompactionMemoLifetime(input.minutes, input.maxMinutes)) {
    return false;
  }
  rememberMemo(input.workspacePath, { ...observed, observedAt: now });
  return true;
}

/**
 * Forgets the memo of one Workspace after a compaction attempt, so the next tick reads the Session
 * list, the Session metadata and the subagent runs again.
 */
export function forgetIdleCompactionScan(workspacePath: string): void {
  memos.delete(workspacePath);
}

/** Reads the directory stamp; a missing Session directory is the state of a Workspace without Sessions. */
async function observeSessionDirectory(directory: string): Promise<{ modifiedAt: number; files: number }> {
  try {
    const modifiedAt = (await stat(directory)).mtimeMs;
    // The entry count detects an added or removed Session file even when the file system mtime is coarse.
    let files = 0;
    for (const name of await readdir(directory)) if (name.endsWith(".jsonl")) files += 1;
    return { modifiedAt, files };
  } catch {
    return { modifiedAt: -1, files: 0 };
  }
}

/** Stores the memo of one Workspace and evicts the workspace that was observed longest ago. */
function rememberMemo(workspacePath: string, memo: IdleCompactionMemo): void {
  memos.delete(workspacePath);
  memos.set(workspacePath, memo);
  while (memos.size > MEMO_LIMIT) {
    const oldest = memos.keys().next();
    if (oldest.done) return;
    memos.delete(oldest.value);
  }
}
