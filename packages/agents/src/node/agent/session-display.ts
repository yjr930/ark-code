import { sessionEntryToContextMessages, type SessionManager } from '@earendil-works/pi-coding-agent';
import { compactionStats, compactionTimings, type CompactionStats } from './compaction-stats';

export const MAX_SESSION_MESSAGES = 10_000_000;

const MESSAGE_ID_SPACE = 0x80000000;
const MESSAGE_ID_MASK = MESSAGE_ID_SPACE - 1;
const MESSAGE_ID_MULTIPLIER_MASK = 0x3ffffffe;
const MESSAGE_ID_MULTIPLIER_HIGH_BIT = 0x40000001;
const MESSAGE_ID_WIDTH = 6;

function hashMessageIdSeed(value: string, seed: number): number {
    let hash = seed >>> 0;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash;
}

/** Short, stable message id derived from the session id and the entry index. */
export function sessionMessageId(sessionId: string, entryIndex: number): string {
    if (!Number.isInteger(entryIndex) || entryIndex < 0 || entryIndex >= MAX_SESSION_MESSAGES) {
        throw new Error(`Session message limit is ${MAX_SESSION_MESSAGES}`);
    }
    const multiplier = (hashMessageIdSeed(sessionId, 2166136261) & MESSAGE_ID_MULTIPLIER_MASK) | MESSAGE_ID_MULTIPLIER_HIGH_BIT;
    const offset = hashMessageIdSeed(sessionId, 2246822519) & MESSAGE_ID_MASK;
    const value = (Math.imul(multiplier, entryIndex) + offset) & MESSAGE_ID_MASK;
    return `m${value.toString(36).padStart(MESSAGE_ID_WIDTH, '0')}`;
}

/** One projected display message plus the ids the interface uses to address it. */
export interface DisplayMessage {
    role: string;
    content?: unknown;
    timestamp?: number;
    summary?: string;
    tokensBefore?: number;
    fromId?: string | null;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    stopReason?: string;
    errorMessage?: string;
    provider?: string;
    model?: string;
    customType?: string;
    display?: boolean;
    command?: string;
    output?: string;
    entryId: string;
    messageId: string;
    contextWindow?: number;
    compaction?: CompactionStats;
    [key: string]: unknown;
}

export type DisplayMessages = DisplayMessage[];

export function buildSessionDisplayMessages(
    manager: SessionManager,
    getContextWindow: (provider: string, model: string) => number | undefined = () => undefined,
    leafEntryId?: string
): DisplayMessages {
    const entries = manager.getEntries();
    if (entries.length > MAX_SESSION_MESSAGES) {
        throw new Error(`Session message limit is ${MAX_SESSION_MESSAGES}`);
    }
    const entryIndexById = new Map(entries.map((entry, index) => [entry.id, index]));
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    if (leafEntryId && !manager.getEntry(leafEntryId)) {
        throw new Error('Unknown session branch entry');
    }
    const branch = manager.getBranch(leafEntryId);
    const timings = compactionTimings(branch);
    return branch.flatMap((entry) =>
        sessionEntryToContextMessages(entry)
            .filter((message) => message.role !== 'system' && !(message.role === 'custom' && !message.display))
            .map((message) => {
                const record = message as unknown as Omit<DisplayMessage, 'entryId' | 'messageId'> & {
                    provider?: string;
                    model?: string;
                };
                const display: DisplayMessage = {
                    ...record,
                    role: message.role,
                    entryId: entry.id,
                    messageId: sessionMessageId(manager.getSessionId(), entryIndexById.get(entry.id)!)
                };
                if (message.role === 'assistant' && record.provider && record.model) {
                    display.contextWindow = getContextWindow(record.provider, record.model);
                }
                if (entry.type === 'compaction' && message.role === 'compactionSummary') {
                    display.compaction = compactionStats(entries, entry, byId, timings.get(entry.id));
                }
                return display;
            })
    );
}

export function resolveDisplayMessageIndex(messages: DisplayMessages, target: string | undefined): number {
    if (!target) {
        return -1;
    }
    const index = messages.findIndex((message) => message.messageId === target);
    if (index >= 0 || !/^[1-9]\d*$/.test(target)) {
        return index;
    }
    const legacyIndex = Number(target) - 1;
    return Number.isSafeInteger(legacyIndex) && legacyIndex < messages.length ? legacyIndex : -1;
}

/** Display messages start a page at a turn boundary: a user message or a summary. */
export function isDisplayPageBoundary(message: DisplayMessage): boolean {
    return message.role === 'user' || message.role === 'compactionSummary' || message.role === 'branchSummary';
}

export const DISPLAY_PAGE_SIZE = 100;

export function previousDisplayPageStart(messages: DisplayMessages, currentStart = messages.length): number {
    const boundedStart = Math.max(0, Math.min(currentStart, messages.length));
    let nextStart = Math.max(0, boundedStart - DISPLAY_PAGE_SIZE);
    while (nextStart > 0 && !isDisplayPageBoundary(messages[nextStart])) {
        nextStart -= 1;
    }
    return nextStart;
}
