import * as React from 'react';
import type { QueuedMessage } from '../../common/agents-types';
import { OUTBOX_ACK_TIMEOUT_MS, OUTBOX_MAX_AUTO_ATTEMPTS, type OutboxMessage } from '../../common/outbox';
import {
    deletePersistedOutboxMessage,
    subscribeOutboxRestore,
    subscribeOutboxSessionDrop,
    writePersistedOutboxMessage,
    type PersistedOutboxRecord
} from '../client/session-cache';

/** Most recent records kept per Session; the oldest failed and rejected rows leave first. */
export const OUTBOX_MAX_RECORDS_PER_SESSION = 20;

const EMPTY_RECORDS: readonly OutboxMessage[] = [];

/** Sends one record to the agent service; the service reports the outcome with a prompt-ack frame. */
export interface OutboxTransport {
    send(sessionId: string, message: OutboxMessage): Promise<void>;
}

let boundWorkspaceId = '';
const sessionRecords = new Map<string, readonly OutboxMessage[]>();
const listeners = new Set<() => void>();
const ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Sessions whose records wait for a snapshot that proves the reconnect. */
const resendOnSnapshot = new Set<string>();
let transport: OutboxTransport | undefined;
/**
 * True when the connected service acknowledges prompts with `prompt-ack` (serviceApi >= 2).
 * Unknown and legacy services use fire-and-forget sends, so no acknowledgement timer or automatic
 * resend runs for them.
 */
let promptAckSupported = false;

/** Updates whether the connected service supports prompt acknowledgements. */
export function setPromptAckSupported(supported: boolean): void {
    if (promptAckSupported === supported) return;
    promptAckSupported = supported;
    if (supported) return;
    clearAllTimers();
    resendOnSnapshot.clear();
    let changed = false;
    for (const [sessionId, records] of [...sessionRecords]) {
        let updated: OutboxMessage[] | undefined;
        for (let index = 0; index < records.length; index += 1) {
            const record = records[index];
            if (record.status !== 'scheduling') continue;
            const next: OutboxMessage = { ...record, status: 'failed', error: 'Connection lost' };
            if (!updated) updated = records.slice();
            updated[index] = next;
            persistRecord(sessionId, next);
            changed = true;
        }
        if (updated) sessionRecords.set(sessionId, updated);
    }
    if (changed) emit();
}

function timerKey(sessionId: string, clientId: string): string {
    return `${sessionId}\u0000${clientId}`;
}

function sortRecords(records: readonly OutboxMessage[]): OutboxMessage[] {
    return [...records].sort((left, right) => left.createdAt - right.createdAt);
}

function trimRecords(records: readonly OutboxMessage[]): { kept: OutboxMessage[]; dropped: OutboxMessage[] } {
    const sorted = sortRecords(records);
    if (sorted.length <= OUTBOX_MAX_RECORDS_PER_SESSION) return { kept: sorted, dropped: [] };
    const kept = [...sorted];
    const dropped: OutboxMessage[] = [];
    // Drop the oldest failed and rejected rows first, so pending work survives the cap.
    while (kept.length > OUTBOX_MAX_RECORDS_PER_SESSION) {
        const index = kept.findIndex(record => record.status === 'failed' || record.status === 'rejected');
        if (index < 0) break;
        dropped.push(kept.splice(index, 1)[0]);
    }
    while (kept.length > OUTBOX_MAX_RECORDS_PER_SESSION) dropped.push(kept.shift()!);
    return { kept, dropped };
}

function normalizeMessage(raw: OutboxMessage, clientId: string): OutboxMessage | undefined {
    if (!raw || typeof raw !== 'object' || raw.clientId !== clientId) return undefined;
    if (typeof raw.text !== 'string' || typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return undefined;
    if (raw.status !== 'scheduling' && raw.status !== 'failed' && raw.status !== 'rejected') return undefined;
    if (raw.attachments !== undefined) {
        if (!Array.isArray(raw.attachments)) return undefined;
        for (const attachment of raw.attachments) {
            if (!attachment || typeof attachment.name !== 'string' || typeof attachment.mimeType !== 'string' || typeof attachment.data !== 'string') {
                return undefined;
            }
        }
    }
    const attempts = Number.isFinite(raw.attempts) && raw.attempts >= 1 ? Math.floor(raw.attempts) : 1;
    return {
        clientId,
        text: raw.text,
        ...(raw.attachments && raw.attachments.length > 0
            ? { attachments: raw.attachments.map(attachment => ({ name: attachment.name, mimeType: attachment.mimeType, data: attachment.data })) }
            : {}),
        createdAt: raw.createdAt,
        status: raw.status,
        ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
        attempts
    };
}

function emit(): void {
    for (const listener of [...listeners]) listener();
}

function getRecord(sessionId: string, clientId: string): OutboxMessage | undefined {
    return sessionRecords.get(sessionId)?.find(record => record.clientId === clientId);
}

function startAckTimer(sessionId: string, clientId: string): void {
    clearAckTimer(sessionId, clientId);
    const key = timerKey(sessionId, clientId);
    const timer = setTimeout(() => {
        ackTimers.delete(key);
        handleAckTimeout(sessionId, clientId);
    }, OUTBOX_ACK_TIMEOUT_MS);
    ackTimers.set(key, timer);
}

function clearAckTimer(sessionId: string, clientId: string): void {
    const key = timerKey(sessionId, clientId);
    const timer = ackTimers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    ackTimers.delete(key);
}

function clearAllTimers(): void {
    for (const timer of ackTimers.values()) clearTimeout(timer);
    ackTimers.clear();
}

function persistRecord(sessionId: string, record: OutboxMessage): void {
    if (!boundWorkspaceId) return;
    void writePersistedOutboxMessage(boundWorkspaceId, sessionId, record);
}

function forgetPersistedRecord(sessionId: string, clientId: string): void {
    if (!boundWorkspaceId) return;
    void deletePersistedOutboxMessage(boundWorkspaceId, sessionId, clientId);
}

function dispatchSend(sessionId: string, message: OutboxMessage): void {
    if (!transport) {
        patchOutboxMessage(sessionId, message.clientId, { status: 'failed', error: 'Cannot send the message.' });
        return;
    }
    const expectAck = promptAckSupported;
    let sending: Promise<void>;
    try {
        sending = transport.send(sessionId, message);
    } catch (reason) {
        sending = Promise.reject(reason);
    }
    void sending.then(() => {
        // Legacy mode has no acknowledgement frame, so the record leaves once the frame is sent.
        if (!expectAck) removeOutboxMessage(sessionId, message.clientId);
    }, reason => {
        const current = getRecord(sessionId, message.clientId);
        if (!current || current.status !== 'scheduling') return;
        const error = reason instanceof Error && reason.message ? reason.message : 'Cannot send the message.';
        patchOutboxMessage(sessionId, message.clientId, { status: 'failed', error });
    });
}

function handleAckTimeout(sessionId: string, clientId: string): void {
    if (!promptAckSupported) return;
    const record = getRecord(sessionId, clientId);
    if (!record || record.status !== 'scheduling') return;
    if (record.attempts < OUTBOX_MAX_AUTO_ATTEMPTS) {
        const next = patchOutboxMessage(sessionId, clientId, { attempts: record.attempts + 1 });
        if (next) dispatchSend(sessionId, next);
        return;
    }
    patchOutboxMessage(sessionId, clientId, {
        status: 'failed',
        error: 'The message was not confirmed by the agent service.'
    });
}

/** Reads the outbox records of one Session, sorted by creation time. */
export function getOutboxMessages(sessionId: string): readonly OutboxMessage[] {
    return sessionRecords.get(sessionId) ?? EMPTY_RECORDS;
}

/** Subscribes to outbox changes, so React can render the current records of a Session. */
export const subscribeOutbox = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

export function useOutboxMessages(sessionId: string): readonly OutboxMessage[] {
    const getSnapshot = React.useCallback(() => getOutboxMessages(sessionId), [sessionId]);
    return React.useSyncExternalStore(subscribeOutbox, getSnapshot, getSnapshot);
}

/** Adds one record and persists it through the Session cache. */
export function enqueueOutboxMessage(sessionId: string, message: OutboxMessage): void {
    const records = sortRecords([...(sessionRecords.get(sessionId) ?? []), { ...message }]);
    const { kept, dropped } = trimRecords(records);
    for (const record of dropped) {
        clearAckTimer(sessionId, record.clientId);
        forgetPersistedRecord(sessionId, record.clientId);
    }
    if (kept.length === 0) {
        sessionRecords.delete(sessionId);
    } else {
        sessionRecords.set(sessionId, kept);
    }
    const stored = kept.find(record => record.clientId === message.clientId);
    if (stored) {
        persistRecord(sessionId, stored);
        if (stored.status === 'scheduling' && promptAckSupported) startAckTimer(sessionId, stored.clientId);
    }
    emit();
}

/** Applies a partial update to one record, manages its acknowledgement timer and persists it. */
export function patchOutboxMessage(sessionId: string, clientId: string, patch: Partial<OutboxMessage>): OutboxMessage | undefined {
    const records = sessionRecords.get(sessionId);
    if (!records) return undefined;
    const index = records.findIndex(record => record.clientId === clientId);
    if (index < 0) return undefined;
    const previous = records[index];
    const next: OutboxMessage = {
        ...previous,
        ...patch,
        clientId: previous.clientId,
        createdAt: previous.createdAt
    };
    const updated = records.slice();
    updated[index] = next;
    sessionRecords.set(sessionId, sortRecords(updated));
    if (next.status === 'scheduling' && promptAckSupported) startAckTimer(sessionId, clientId);
    else clearAckTimer(sessionId, clientId);
    persistRecord(sessionId, next);
    emit();
    return next;
}

/** Removes one record from memory and from the persisted outbox. */
export function removeOutboxMessage(sessionId: string, clientId: string): void {
    const records = sessionRecords.get(sessionId);
    if (!records) return;
    const next = records.filter(record => record.clientId !== clientId);
    if (next.length === records.length) return;
    clearAckTimer(sessionId, clientId);
    if (next.length === 0) sessionRecords.delete(sessionId);
    else sessionRecords.set(sessionId, next);
    forgetPersistedRecord(sessionId, clientId);
    emit();
}

/**
 * Applies the result of the composer's direct prompt send. Legacy mode removes the record as soon
 * as the send resolves, while acknowledgement mode keeps it until the service answers.
 */
export function handleOutboxPromptSent(sessionId: string, clientId: string): void {
    if (promptAckSupported) return;
    removeOutboxMessage(sessionId, clientId);
}

/** Sends a failed or rejected record again with the same client id and a fresh attempt count. */
export function resendOutboxMessage(sessionId: string, clientId: string): void {
    const record = getRecord(sessionId, clientId);
    if (!record) return;
    const next = patchOutboxMessage(sessionId, clientId, { status: 'scheduling', attempts: 1, error: undefined });
    if (next) dispatchSend(sessionId, next);
}

/** Retires records whose client id already appears in an authoritative queue or snapshot. */
export function retireOutboxFromQueue(sessionId: string, queue: readonly QueuedMessage[]): void {
    for (const item of queue) {
        if (item.clientId) removeOutboxMessage(sessionId, item.clientId);
    }
}

/** Applies the acknowledgement frame of one prompt to the outbox record. */
export function handleOutboxPromptAck(sessionId: string, clientId: string, status: 'queued' | 'delivered' | 'rejected', error?: string): void {
    const record = getRecord(sessionId, clientId);
    if (!record) return;
    if (status === 'queued' || status === 'delivered') {
        removeOutboxMessage(sessionId, clientId);
        return;
    }
    patchOutboxMessage(sessionId, clientId, {
        status: 'rejected',
        error: error || 'The agent service rejected the prompt.'
    });
}

/**
 * Marks a lost connection. Records waiting for an acknowledgement fail with `Connection lost`, and
 * each Session with records waits for the next snapshot before its eligible records are resent.
 */
export function handleOutboxConnectionLost(): void {
    // Legacy mode keeps failed records for manual resend only, so no snapshot resend is scheduled.
    for (const sessionId of sessionRecords.keys()) {
        if (promptAckSupported) resendOnSnapshot.add(sessionId);
    }
    let changed = false;
    for (const [sessionId, records] of [...sessionRecords]) {
        let updated: OutboxMessage[] | undefined;
        for (let index = 0; index < records.length; index += 1) {
            const record = records[index];
            if (record.status !== 'scheduling') continue;
            clearAckTimer(sessionId, record.clientId);
            const next: OutboxMessage = { ...record, status: 'failed', error: 'Connection lost' };
            if (!updated) updated = records.slice();
            updated[index] = next;
            persistRecord(sessionId, next);
            changed = true;
        }
        if (updated) sessionRecords.set(sessionId, updated);
    }
    if (changed) emit();
}

/**
 * Called when a snapshot arrives. The snapshot proves the stream works again, so scheduling and failed
 * records below the attempt limit are sent again; rejected records stay put.
 */
export function resendOutboxAfterReconnect(sessionId: string): void {
    if (!resendOnSnapshot.has(sessionId)) return;
    resendOnSnapshot.delete(sessionId);
    // Without prompt acknowledgements an automatic resend can duplicate a prompt, so failed
    // records stay for manual resend.
    if (!promptAckSupported) return;
    const records = sessionRecords.get(sessionId) ?? [];
    const eligible = records.filter(record => (record.status === 'scheduling' || record.status === 'failed')
        && record.attempts < OUTBOX_MAX_AUTO_ATTEMPTS);
    for (const record of eligible) {
        const next = patchOutboxMessage(sessionId, record.clientId, {
            status: 'scheduling',
            attempts: record.attempts + 1,
            error: undefined
        });
        if (next) dispatchSend(sessionId, next);
    }
}

/** Binds the store that can send a record; the returned callback clears only its own binding. */
export function bindOutboxTransport(next: OutboxTransport | undefined): () => void {
    transport = next;
    return () => {
        if (transport === next) transport = undefined;
    };
}

/** Copies the text of a record to the clipboard. */
export function copyOutboxText(text: string): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        return Promise.reject(new Error('The clipboard is unavailable.'));
    }
    return navigator.clipboard.writeText(text);
}

function restoreWorkspaceOutbox(workspaceId: string, records: readonly PersistedOutboxRecord[]): void {
    clearAllTimers();
    sessionRecords.clear();
    resendOnSnapshot.clear();
    boundWorkspaceId = workspaceId;
    if (!workspaceId) {
        emit();
        return;
    }
    const grouped = new Map<string, OutboxMessage[]>();
    for (const entry of records) {
        if (entry.workspaceId !== workspaceId) continue;
        const message = normalizeMessage(entry.message, entry.clientId);
        if (!message) continue;
        const list = grouped.get(entry.sessionId) ?? [];
        if (list.some(item => item.clientId === message.clientId)) continue;
        list.push(message);
        grouped.set(entry.sessionId, list);
    }
    for (const [sessionId, list] of grouped) {
        const { kept, dropped } = trimRecords(list);
        for (const record of dropped) forgetPersistedRecord(sessionId, record.clientId);
        if (kept.length === 0) continue;
        // A record restored as `scheduling` waited for a response while the app was closing, so its
        // outcome is unknown. It fails with `Connection lost`. With prompt acknowledgements it waits
        // for the next snapshot, which resends it with the same client id. In legacy mode restored
        // and failed records stay failed for manual resend, because no acknowledgement stops a
        // duplicate automatic send.
        const restored = kept.map(record => {
            if (record.status !== 'scheduling') return record;
            const next: OutboxMessage = { ...record, status: 'failed', error: 'Connection lost' };
            persistRecord(sessionId, next);
            return next;
        });
        sessionRecords.set(sessionId, restored);
        if (promptAckSupported && restored.some(record => record.status === 'failed')) resendOnSnapshot.add(sessionId);
    }
    emit();
}

function dropOutboxSessions(workspaceId: string, sessionIds: readonly string[]): void {
    if (!boundWorkspaceId || workspaceId !== boundWorkspaceId) return;
    let changed = false;
    for (const sessionId of sessionIds) {
        const records = sessionRecords.get(sessionId);
        if (!records) continue;
        for (const record of records) clearAckTimer(sessionId, record.clientId);
        sessionRecords.delete(sessionId);
        resendOnSnapshot.delete(sessionId);
        changed = true;
    }
    if (changed) emit();
}

subscribeOutboxRestore(restoreWorkspaceOutbox);
subscribeOutboxSessionDrop(dropOutboxSessions);
