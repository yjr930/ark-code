import { statSync } from "node:fs";

/** Soft limits on the disconnected, inactive runtime cache across all workspaces. */
export interface SessionRuntimeBudget {
  maxCount: number;
  maxBytes: number;
  graceMs: number;
}

function limit(value: string | undefined, fallback: number, minimum = 1): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : fallback;
}

export function sessionRuntimeBudget(env = process.env): SessionRuntimeBudget {
  return {
    maxCount: limit(env.ARKCODE_SESSION_WARM_MAX_COUNT, 8),
    maxBytes: limit(env.ARKCODE_SESSION_WARM_MAX_BYTES, 64 * 1024 * 1024),
    graceMs: limit(env.ARKCODE_SESSION_WARM_GRACE_MS, 120_000, 60_000),
  };
}

/** JSONL size approximates retained history without traversing SDK entries or building a projection. */
export function sessionHistoryBytes(path: string | undefined): number | undefined {
  if (!path) return undefined;
  try {
    const file = statSync(path, { throwIfNoEntry: false });
    return file?.isFile() && file.size > 0 ? file.size : undefined;
  } catch {
    // A transient storage error cannot establish that the Session can be reopened.
    return undefined;
  }
}

/** Only warm runtimes compete for space. Recent entries count toward both limits but retain their grace period. */
export function pressureVictims<T extends { lastUsedAt: number; historyBytes: number }>(warm: T[], now: number, budget: SessionRuntimeBudget): T[] {
  let bytes = warm.reduce((total, entry) => total + entry.historyBytes, 0);
  if (warm.length <= budget.maxCount && bytes <= budget.maxBytes) return [];
  const victims: T[] = [];
  for (const entry of warm.toSorted((a, b) => a.lastUsedAt - b.lastUsedAt)) {
    if (now - entry.lastUsedAt <= budget.graceMs) break;
    victims.push(entry);
    bytes -= entry.historyBytes;
    if (warm.length - victims.length <= budget.maxCount && bytes <= budget.maxBytes) break;
  }
  return victims;
}
