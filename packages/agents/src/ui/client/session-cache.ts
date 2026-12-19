import type { AgentMessage, AgentSnapshot } from '../../common/agents-types';

/**
 * Snapshot cache of the Agents app.
 *
 * The cache keeps the last full snapshot of a Session in IndexedDB, keyed by workspace id and
 * session id, so a Session renders its conversation before the service answers the open request and
 * so a restart or a reconnect has content to show. Only the bound workspace lives in memory.
 * All workspaces share the IndexedDB limits; expired and oldest snapshots leave first.
 *
 * A cached snapshot is display data only. `cachedSnapshotForDisplay` clears the fields that drive
 * commands (queue, approvals, questions, rollback, activity, streaming state and the idle flag), and
 * the store never reads a cached snapshot to decide a send, a queue edit, an approval or an answer:
 * every command goes to the service, which holds the authoritative Session state.
 */

/** Sessions the cache keeps; the entry stored longest ago leaves first. */
export const SESSION_CACHE_MAX_ENTRIES = 12;

/** Snapshot bytes the cache keeps across all entries. */
export const SESSION_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/** A snapshot above this size stays display-only, because it would spend the budget of several Sessions. */
export const SESSION_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

/** Entries stored longer ago than this are dropped when the workspace loads. */
export const SESSION_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** IndexedDB writes of cache entries that run at the same time. */
export const SESSION_CACHE_WRITE_CONCURRENCY = 2;

/** The database open resolves without a database when IndexedDB does not answer within this time. */
const DATABASE_OPEN_TIMEOUT_MS = 1000;

const DATABASE_NAME = 'arkcode-agents-session-cache';
const DATABASE_VERSION = 2;
const SNAPSHOT_STORE = 'snapshots';
const RETENTION_INDEX = 'byStoredAtBytesWorkspace';

/** One Session snapshot with the metadata that states when it was stored and which list row it matches. */
export interface CachedSessionRecord {
    key: string;
    workspaceId: string;
    sessionId: string;
    snapshot: AgentSnapshot;
    /** Time the entry was written; the cache drops the oldest entry first. */
    storedAt: number;
    /** `modified` of the Session list row when the snapshot was cached. */
    sessionModified: string;
    /** Serialized size of the record, filled when the entry is written. */
    bytes: number;
}

interface PendingWrite {
    record: CachedSessionRecord;
    done: () => void;
}

const records = new Map<string, CachedSessionRecord>();
const writeQueue: PendingWrite[] = [];
const queuedWrites = new Map<string, PendingWrite>();
const writeWaiters: Array<() => void> = [];

let cachedWorkspaceId = '';
let initialization: Promise<void> | undefined;
let restoreGeneration = 0;
let databasePromise: Promise<IDBDatabase | null> | undefined;
let activeWrites = 0;

/** Cache key of one Session; the record also stores both ids, so the key is never parsed. */
function sessionCacheKey(workspaceId: string, sessionId: string): string {
    return `${workspaceId}:${sessionId}`;
}

/** Replaces the in-memory binding and restores this workspace's retained snapshots. */
export function openSessionCache(nextWorkspaceId: string): Promise<void> {
    if (!nextWorkspaceId) {
        restoreGeneration += 1;
        cachedWorkspaceId = '';
        initialization = undefined;
        records.clear();
        discardWrites(() => false);
        resolveWriteWaiters();
        return Promise.resolve();
    }
    if (cachedWorkspaceId === nextWorkspaceId && initialization) return initialization;
    cachedWorkspaceId = nextWorkspaceId;
    restoreGeneration += 1;
    records.clear();
    discardWrites(record => record.workspaceId === nextWorkspaceId);
    initialization = restoreWorkspace(nextWorkspaceId, restoreGeneration);
    return initialization;
}

/** Cached record of one Session, or `undefined` when the cache holds no usable entry. */
export function readCachedSession(workspaceId: string | undefined, sessionId: string): CachedSessionRecord | undefined {
    if (!workspaceId) return undefined;
    const key = sessionCacheKey(workspaceId, sessionId);
    const record = records.get(key);
    if (!record) return undefined;
    // Touch the entry so the Session the user works with survives the next trim.
    records.delete(key);
    records.set(key, record);
    return record;
}

/**
 * Stores the snapshot of one Session. The new entry replaces the entry of that Session, so a fresh
 * snapshot never leaves the cached copy behind. The returned promise resolves once IndexedDB has
 * the record, or immediately when IndexedDB is unavailable.
 */
export function writeCachedSession(workspaceId: string | undefined, sessionId: string, snapshot: AgentSnapshot, sessionModified?: string): Promise<void> {
    if (!workspaceId || !sessionId || !snapshot || snapshot.id !== sessionId) return Promise.resolve();
    if (cachedWorkspaceId && cachedWorkspaceId !== workspaceId) return Promise.resolve();
    if (estimateSnapshotBytes(snapshot) > SESSION_CACHE_MAX_ENTRY_BYTES) {
        // An oversized snapshot never enters the cache, so no existing entry of this Session stays behind.
        dropCachedSession(workspaceId, sessionId);
        return Promise.resolve();
    }
    const record: CachedSessionRecord = {
        key: sessionCacheKey(workspaceId, sessionId),
        workspaceId,
        sessionId,
        snapshot,
        storedAt: Date.now(),
        sessionModified: sessionModified || '',
        bytes: 0
    };
    records.delete(record.key);
    records.set(record.key, record);
    trim();
    return enqueueWrite(record);
}

/** Drops the cached snapshot of one Session, for example after the Session was deleted. */
export function dropCachedSession(workspaceId: string | undefined, sessionId: string): void {
    if (!workspaceId) return;
    const key = sessionCacheKey(workspaceId, sessionId);
    records.delete(key);
    discardWrites(record => record.key !== key);
    void deletePersisted([key]);
}

/** Drops cached snapshots of the workspace whose Session id the given set does not contain. */
export function pruneCachedSessions(workspaceId: string | undefined, keep: ReadonlySet<string>): void {
    if (!workspaceId) return;
    const dropped: string[] = [];
    for (const record of [...records.values()]) {
        if (record.workspaceId !== workspaceId || keep.has(record.sessionId)) continue;
        records.delete(record.key);
        dropped.push(record.key);
    }
    if (dropped.length === 0) return;
    const droppedKeys = new Set(dropped);
    discardWrites(record => !droppedKeys.has(record.key));
    void deletePersisted(dropped);
}

/**
 * Copy of a cached snapshot for the conversation view.
 *
 * The copy keeps the transcript, the window offsets, the model and the Session name, and clears the
 * fields that decide a command: sends, queue edits, approvals and answers always go to the service,
 * so the cached copy must not look like the authoritative Session state. `isIdle` starts as `true`,
 * because the composer stays usable while the request runs; a prompt that reaches a Session which is
 * still running is queued by the service. The store narrows `isIdle` with the live Session status
 * when the status poller already knows the Session.
 */
export function cachedSnapshotForDisplay(snapshot: AgentSnapshot): AgentSnapshot {
    return {
        ...snapshot,
        isStreaming: false,
        isIdle: true,
        queue: [],
        queueRevision: 0,
        activity: undefined,
        modelSpeed: undefined,
        questions: [],
        backgroundQuestions: [],
        approvals: [],
        waitingForAnswer: false,
        waitingForApproval: false,
        rollback: undefined,
        rollbackEntryId: undefined
    };
}

/** Resolves once the queued cache writes reached IndexedDB. */
export async function flushSessionCache(): Promise<void> {
    if (activeWrites === 0 && writeQueue.length === 0) return;
    await new Promise<void>(resolve => {
        writeWaiters.push(() => resolve());
    });
}

async function restoreWorkspace(workspaceId: string, generation: number): Promise<void> {
    const database = await openDatabase();
    if (!database) return;
    if (generation !== restoreGeneration) return;
    const stored = await maintainPersisted(database, { workspaceId });
    if (generation !== restoreGeneration) return;
    // The index returns newest first. Insert oldest first for the in-memory trim.
    for (const record of stored.reverse()) {
        // A snapshot the store wrote while the read ran is newer than the stored copy.
        if (records.has(record.key)) continue;
        records.set(record.key, record);
    }
    trim();
}

/** Memory follows local access order. IndexedDB evicts independently by global write time. */
function trim(): void {
    let bytes = 0;
    for (const record of records.values()) bytes += record.bytes;
    const dropped: string[] = [];
    for (const record of [...records.values()]) {
        if (records.size <= SESSION_CACHE_MAX_ENTRIES && bytes <= SESSION_CACHE_MAX_BYTES) break;
        records.delete(record.key);
        bytes -= record.bytes;
        dropped.push(record.key);
    }
    if (dropped.length === 0) return;
    const droppedKeys = new Set(dropped);
    discardWrites(record => !droppedKeys.has(record.key));
}

function enqueueWrite(record: CachedSessionRecord): Promise<void> {
    return new Promise<void>(resolve => {
        const queued = queuedWrites.get(record.key);
        if (queued) {
            // A newer snapshot of the same Session replaces the queued record instead of adding a write.
            const previousDone = queued.done;
            queued.record = record;
            queued.done = () => {
                previousDone();
                resolve();
            };
            return;
        }
        const pending: PendingWrite = { record, done: () => resolve() };
        queuedWrites.set(record.key, pending);
        writeQueue.push(pending);
        pumpWrites();
    });
}

function pumpWrites(): void {
    while (activeWrites < SESSION_CACHE_WRITE_CONCURRENCY && writeQueue.length > 0) {
        const pending = writeQueue.shift()!;
        if (queuedWrites.get(pending.record.key) === pending) queuedWrites.delete(pending.record.key);
        activeWrites += 1;
        void writeRecord(pending.record).finally(() => {
            activeWrites -= 1;
            pending.done();
            pumpWrites();
            resolveWriteWaiters();
        });
    }
}

async function writeRecord(record: CachedSessionRecord): Promise<void> {
    record.bytes = measure(record);
    // A workspace switch can release the memory entry. Only an explicit drop deletes its saved copy.
    if (records.get(record.key) !== record) return;
    if (record.bytes > SESSION_CACHE_MAX_ENTRY_BYTES) {
        // The snapshot is too large for the budget, so the Session opens from the service snapshot only.
        records.delete(record.key);
        await deletePersisted([record.key]);
        return;
    }
    const database = await openDatabase();
    if (!database || records.get(record.key) !== record) return;
    await maintainPersisted(database, { write: record });
    trim();
}

/** Removes queued writes that the predicate rejects and resolves the callers of those writes. */
function discardWrites(keep: (record: CachedSessionRecord) => boolean): void {
    let index = 0;
    while (index < writeQueue.length) {
        const pending = writeQueue[index];
        if (keep(pending.record)) {
            index += 1;
            continue;
        }
        writeQueue.splice(index, 1);
        if (queuedWrites.get(pending.record.key) === pending) queuedWrites.delete(pending.record.key);
        pending.done();
    }
    resolveWriteWaiters();
}

function resolveWriteWaiters(): void {
    if (activeWrites > 0 || writeQueue.length > 0) return;
    while (writeWaiters.length > 0) {
        const resolve = writeWaiters.shift();
        resolve?.();
    }
}

function measure(record: CachedSessionRecord): number {
    return byteSize({
        key: record.key,
        workspaceId: record.workspaceId,
        sessionId: record.sessionId,
        storedAt: record.storedAt,
        sessionModified: record.sessionModified,
        snapshot: record.snapshot
    });
}

/**
 * Cheap lower-bound estimate of the serialized snapshot size. A snapshot above the entry limit is
 * rejected before `JSON.stringify` and `Blob` would allocate the whole transcript just to measure it.
 */
export function estimateSnapshotBytes(snapshot: AgentSnapshot): number {
    let bytes = 0;
    for (const message of snapshot.messages) {
        bytes += 64 + estimateMessageBytes(message);
        if (bytes > SESSION_CACHE_MAX_ENTRY_BYTES) return bytes;
    }
    return bytes;
}

function estimateMessageBytes(message: AgentMessage): number {
    let bytes = 0;
    const content = message.content;
    if (typeof content === 'string') {
        bytes += content.length;
    } else if (Array.isArray(content)) {
        for (const block of content) {
            if (typeof block.text === 'string') bytes += block.text.length;
            if (typeof block.thinking === 'string') bytes += block.thinking.length;
            if (typeof block.data === 'string') bytes += block.data.length;
            if (typeof block.name === 'string') bytes += block.name.length;
            if (typeof block.id === 'string') bytes += block.id.length;
            if (block.arguments) bytes += estimateValueBytes(block.arguments, 1);
        }
    }
    if (typeof message.summary === 'string') bytes += message.summary.length;
    if (typeof message.errorMessage === 'string') bytes += message.errorMessage.length;
    return bytes;
}

function estimateValueBytes(value: unknown, depth: number): number {
    if (depth > 4) return 0;
    if (typeof value === 'string') return value.length;
    if (Array.isArray(value)) {
        let bytes = 0;
        for (const item of value) bytes += estimateValueBytes(item, depth + 1);
        return bytes;
    }
    if (value && typeof value === 'object') {
        let bytes = 0;
        for (const item of Object.values(value as Record<string, unknown>)) bytes += estimateValueBytes(item, depth + 1);
        return bytes;
    }
    return 0;
}

function byteSize(value: unknown): number {
    let text = '';
    try {
        text = JSON.stringify(value) ?? '';
    } catch {
        return 0;
    }
    try {
        return new Blob([text]).size;
    } catch {
        return text.length * 2;
    }
}

function openDatabase(): Promise<IDBDatabase | null> {
    if (databasePromise) return databasePromise;
    if (typeof indexedDB === 'undefined') {
        databasePromise = Promise.resolve(null);
        return databasePromise;
    }
    databasePromise = new Promise<IDBDatabase | null>(resolve => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (database: IDBDatabase | null): void => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            resolve(database);
        };
        // A blocked or stalled open would hold every later cache request, so the open gives up.
        timer = setTimeout(() => settle(null), DATABASE_OPEN_TIMEOUT_MS);
        let request: IDBOpenDBRequest;
        try {
            request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
        } catch {
            settle(null);
            return;
        }
        request.onupgradeneeded = () => {
            const database = request.result;
            const store = database.objectStoreNames.contains(SNAPSHOT_STORE)
                ? request.transaction!.objectStore(SNAPSHOT_STORE)
                : database.createObjectStore(SNAPSHOT_STORE, { keyPath: 'key' });
            if (store.indexNames.contains('byStoredAt')) store.deleteIndex('byStoredAt');
            store.createIndex(RETENTION_INDEX, ['storedAt', 'bytes', 'workspaceId']);
        };
        request.onsuccess = () => {
            const database = request.result;
            database.onversionchange = () => {
                database.close();
                databasePromise = undefined;
            };
            settle(database);
        };
        request.onerror = () => settle(null);
        request.onblocked = () => settle(null);
    });
    return databasePromise;
}

/**
 * Serialize retention with the write so another renderer cannot replace a snapshot between the
 * scan and deletion. Scan only index keys; fetch transcripts only when restoring their workspace.
 */
function maintainPersisted(database: IDBDatabase, operation: { workspaceId: string } | { write: CachedSessionRecord }): Promise<CachedSessionRecord[]> {
    return new Promise(resolve => {
        const restored: CachedSessionRecord[] = [];
        try {
            const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
            const store = transaction.objectStore(SNAPSHOT_STORE);
            const index = store.index(RETENTION_INDEX);
            if ('write' in operation) store.put(operation.write);
            const request = index.openKeyCursor(null, 'prev');
            const cutoff = Date.now() - SESSION_CACHE_MAX_AGE_MS;
            let count = 0;
            let bytes = 0;
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const [storedAt, size, workspaceId] = cursor.key as [number, number, string];
                count += 1;
                bytes += size;
                if (storedAt < cutoff || count > SESSION_CACHE_MAX_ENTRIES || bytes > SESSION_CACHE_MAX_BYTES) {
                    store.delete(cursor.primaryKey);
                } else if ('workspaceId' in operation && operation.workspaceId === workspaceId) {
                    const read = store.get(cursor.primaryKey);
                    read.onsuccess = () => {
                        if (isCachedRecord(read.result)) restored.push(read.result);
                    };
                }
                cursor.continue();
            };
            transaction.oncomplete = () => resolve(restored);
            transaction.onabort = () => resolve([]);
        } catch {
            resolve([]);
        }
    });
}

function deletePersistedWith(database: IDBDatabase, keys: readonly string[]): Promise<void> {
    return new Promise(resolve => {
        try {
            const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
            const store = transaction.objectStore(SNAPSHOT_STORE);
            for (const key of keys) store.delete(key);
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => resolve();
            transaction.onabort = () => resolve();
        } catch {
            resolve();
        }
    });
}

async function deletePersisted(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const database = await openDatabase();
    if (!database) return;
    await deletePersistedWith(database, keys);
}

function isCachedRecord(value: unknown): value is CachedSessionRecord {
    const record = value as CachedSessionRecord | null;
    return Boolean(record && typeof record === 'object'
        && typeof record.key === 'string'
        && typeof record.workspaceId === 'string'
        && typeof record.sessionId === 'string'
        && typeof record.sessionModified === 'string'
        && Number.isFinite(record.storedAt)
        && Number.isFinite(record.bytes)
        && record.snapshot
        && Array.isArray(record.snapshot.messages));
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', () => {
        void flushSessionCache();
    });
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') void flushSessionCache();
        });
    }
}
