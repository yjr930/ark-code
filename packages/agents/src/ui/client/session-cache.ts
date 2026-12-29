import type { AgentMessage, AgentSnapshot } from '../../common/agents-types';
import type { OutboxMessage } from '../../common/outbox';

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
const DATABASE_VERSION = 3;
const SNAPSHOT_STORE = 'snapshots';
const OUTBOX_STORE = 'outbox';
const RETENTION_INDEX = 'byStoredAtBytesWorkspace';

/**
 * Attachment payloads above this size stay in memory only. The outbox record still lives in the
 * store until it is sent or dismissed, and IndexedDB quota remains available to snapshots.
 */
const OUTBOX_MAX_PERSISTED_ATTACHMENT_BYTES = 2 * 1024 * 1024;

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
    /** Serialized size of the record excluding this field, measured before admission. */
    bytes: number;
}

/** One outbox record persisted for a Session. */
export interface PersistedOutboxRecord {
    key: string;
    workspaceId: string;
    sessionId: string;
    clientId: string;
    message: OutboxMessage;
}

type OutboxRestoreListener = (workspaceId: string, records: readonly PersistedOutboxRecord[]) => void;
type OutboxSessionDropListener = (workspaceId: string, sessionIds: readonly string[]) => void;

const outboxRestoreListeners = new Set<OutboxRestoreListener>();
const outboxSessionDropListeners = new Set<OutboxSessionDropListener>();
let lastOutboxRestore: { workspaceId: string; records: readonly PersistedOutboxRecord[] } | undefined;

/** Receives the outbox records restored for a workspace, so the outbox store keeps them in memory. */
export function subscribeOutboxRestore(listener: OutboxRestoreListener): () => void {
    outboxRestoreListeners.add(listener);
    if (lastOutboxRestore) listener(lastOutboxRestore.workspaceId, lastOutboxRestore.records);
    return () => {
        outboxRestoreListeners.delete(listener);
    };
}

/** Receives the Sessions whose outbox records were dropped with their cached snapshot. */
export function subscribeOutboxSessionDrop(listener: OutboxSessionDropListener): () => void {
    outboxSessionDropListeners.add(listener);
    return () => {
        outboxSessionDropListeners.delete(listener);
    };
}

function notifyOutboxRestored(workspaceId: string, records: readonly PersistedOutboxRecord[]): void {
    lastOutboxRestore = { workspaceId, records };
    for (const listener of [...outboxRestoreListeners]) listener(workspaceId, records);
}

function notifyOutboxSessionsDropped(workspaceId: string, sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    for (const listener of [...outboxSessionDropListeners]) listener(workspaceId, sessionIds);
}

interface Completion {
    promise: Promise<void>;
    done: () => void;
}

interface PendingWrite extends Completion {
    opening: boolean;
}

const records = new Map<string, CachedSessionRecord>();
// Keep snapshots in the records map alone. A replacement also updates its pending write.
const writeQueue = new Map<string, PendingWrite>();
let flush: Completion | undefined;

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
        discardRemovedWrites();
        notifyOutboxRestored('', []);
        return Promise.resolve();
    }
    if (cachedWorkspaceId === nextWorkspaceId && initialization) return initialization;
    cachedWorkspaceId = nextWorkspaceId;
    restoreGeneration += 1;
    records.clear();
    discardRemovedWrites();
    // Clear the previous workspace's outbox before the store reads the persisted records.
    notifyOutboxRestored(nextWorkspaceId, []);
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
    // Use payload lengths alone for early rejection. Estimated metadata can overcount short messages.
    if (estimateMessages(snapshot, 0) >= SESSION_CACHE_MAX_ENTRY_BYTES) {
        dropCachedSession(workspaceId, sessionId);
        return Promise.resolve();
    }
    const candidate = {
        key: sessionCacheKey(workspaceId, sessionId),
        workspaceId,
        sessionId,
        snapshot,
        storedAt: Date.now(),
        sessionModified: sessionModified || ''
    };
    // Charge the complete UTF-8 record even while the database is busy or unavailable.
    const bytes = byteSize(candidate);
    if (bytes > SESSION_CACHE_MAX_ENTRY_BYTES) {
        dropCachedSession(workspaceId, sessionId);
        return Promise.resolve();
    }
    records.delete(candidate.key);
    records.set(candidate.key, { ...candidate, bytes });
    trim();
    return enqueueWrite(candidate.key);
}

/** Drops the cached snapshot of one Session, for example after the Session was deleted. */
export function dropCachedSession(workspaceId: string | undefined, sessionId: string): void {
    if (!workspaceId) return;
    const key = sessionCacheKey(workspaceId, sessionId);
    records.delete(key);
    discardRemovedWrites();
    void deletePersisted([key]);
    void deletePersistedOutboxSessions(workspaceId, [sessionId]);
    notifyOutboxSessionsDropped(workspaceId, [sessionId]);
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
    if (dropped.length > 0) {
        discardRemovedWrites();
        void deletePersisted(dropped);
    }
    // The outbox store holds records for Sessions without a cached snapshot as well, so prune by keep set.
    void deletePersistedOutboxExcept(workspaceId, keep).then(droppedSessions => notifyOutboxSessionsDropped(workspaceId, droppedSessions));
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
export function flushSessionCache(): Promise<void> {
    if (activeWrites === 0 && writeQueue.size === 0) return Promise.resolve();
    flush ??= completion();
    return flush.promise;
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
    const outbox = await readPersistedOutbox(database, workspaceId);
    if (generation !== restoreGeneration) return;
    notifyOutboxRestored(workspaceId, outbox);
}

/** Memory follows local access order. IndexedDB evicts independently by global write time. */
function trim(): void {
    let bytes = 0;
    for (const record of records.values()) bytes += record.bytes;
    for (const record of records.values()) {
        if (records.size <= SESSION_CACHE_MAX_ENTRIES && bytes <= SESSION_CACHE_MAX_BYTES) break;
        records.delete(record.key);
        bytes -= record.bytes;
    }
    discardRemovedWrites();
}

function completion(): Completion {
    let done!: () => void;
    const promise = new Promise<void>(resolve => { done = resolve; });
    return { promise, done };
}

function enqueueWrite(key: string): Promise<void> {
    const queued = writeQueue.get(key);
    if (queued) return queued.promise;
    const pending = { ...completion(), opening: false };
    writeQueue.set(key, pending);
    pumpWrites();
    return pending.promise;
}

function pumpWrites(): void {
    for (const [key, pending] of writeQueue) {
        if (activeWrites >= SESSION_CACHE_WRITE_CONCURRENCY) break;
        if (pending.opening) continue;
        pending.opening = true;
        activeWrites += 1;
        void writeRecord(key, pending).finally(() => {
            activeWrites -= 1;
            pending.done();
            pumpWrites();
        });
    }
    if (activeWrites === 0 && writeQueue.size === 0) {
        flush?.done();
        flush = undefined;
    }
}

async function writeRecord(key: string, pending: PendingWrite): Promise<void> {
    const database = await openDatabase();
    // A drop or rebind can invalidate this write and then reuse the same key while open is pending.
    if (writeQueue.get(key) !== pending) return;
    writeQueue.delete(key);
    if (!database) return;
    const record = records.get(key);
    if (record) await maintainPersisted(database, { write: record });
}

function discardRemovedWrites(): void {
    for (const [key, pending] of writeQueue) {
        if (records.has(key)) continue;
        writeQueue.delete(key);
        pending.done();
    }
}

/** View retention includes an allowance for each message's metadata. */
export function estimateSnapshotBytes(snapshot: AgentSnapshot): number {
    return estimateMessages(snapshot, 64);
}

function estimateMessages(snapshot: AgentSnapshot, messageOverhead: number): number {
    let bytes = 0;
    for (const message of snapshot.messages) {
        bytes += messageOverhead + estimateMessageBytes(message);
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
    try {
        const text = JSON.stringify(value);
        return new TextEncoder().encode(text).byteLength;
    } catch {
        // Unserializable snapshots cannot safely participate in the byte limit.
        return Infinity;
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
            if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
                database.createObjectStore(OUTBOX_STORE, { keyPath: 'key' });
            }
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
            const restoreId = 'workspaceId' in operation ? operation.workspaceId : undefined;
            if ('write' in operation) store.put(operation.write);
            const request = index.openKeyCursor(null, 'prev');
            const cutoff = Date.now() - SESSION_CACHE_MAX_AGE_MS;
            let count = 0;
            let bytes = 0;
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const [storedAt, size, workspaceId] = cursor.key as [number, number, string];
                if (!Number.isFinite(size) || size <= 0 || size > SESSION_CACHE_MAX_ENTRY_BYTES) {
                    store.delete(cursor.primaryKey);
                    cursor.continue();
                    return;
                }
                count += 1;
                bytes += size;
                if (storedAt < cutoff || count > SESSION_CACHE_MAX_ENTRIES || bytes > SESSION_CACHE_MAX_BYTES) {
                    store.delete(cursor.primaryKey);
                } else if (restoreId === workspaceId) {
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

/** Key of one persisted outbox record; the record also stores the three ids, so the key is never parsed. */
export function outboxRecordKey(workspaceId: string, sessionId: string, clientId: string): string {
    return `${workspaceId}:${sessionId}:${clientId}`;
}

/**
 * Stores one outbox record. A record whose attachment payload is above 2 MiB stays in memory only;
 * an older persisted copy leaves so a restored record never carries stale attachments.
 */
export function writePersistedOutboxMessage(workspaceId: string, sessionId: string, message: OutboxMessage): Promise<void> {
    if (!workspaceId || !sessionId || !message.clientId) return Promise.resolve();
    const key = outboxRecordKey(workspaceId, sessionId, message.clientId);
    if (message.attachments && message.attachments.length > 0 && byteSize(message.attachments) > OUTBOX_MAX_PERSISTED_ATTACHMENT_BYTES) {
        return deletePersistedOutboxKeys([key]);
    }
    return putPersistedOutboxRecord({
        key,
        workspaceId,
        sessionId,
        clientId: message.clientId,
        message
    });
}

/** Removes one persisted outbox record. */
export function deletePersistedOutboxMessage(workspaceId: string, sessionId: string, clientId: string): Promise<void> {
    if (!workspaceId || !sessionId || !clientId) return Promise.resolve();
    return deletePersistedOutboxKeys([outboxRecordKey(workspaceId, sessionId, clientId)]);
}

function putPersistedOutboxRecord(record: PersistedOutboxRecord): Promise<void> {
    return openDatabase().then(database => {
        if (!database) return;
        return new Promise<void>(resolve => {
            try {
                const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
                transaction.objectStore(OUTBOX_STORE).put(record);
                transaction.oncomplete = () => resolve();
                transaction.onerror = () => resolve();
                transaction.onabort = () => resolve();
            } catch {
                resolve();
            }
        });
    });
}

async function deletePersistedOutboxKeys(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const database = await openDatabase();
    if (!database) return;
    await new Promise<void>(resolve => {
        try {
            const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
            const store = transaction.objectStore(OUTBOX_STORE);
            for (const key of keys) store.delete(key);
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => resolve();
            transaction.onabort = () => resolve();
        } catch {
            resolve();
        }
    });
}

async function deletePersistedOutboxSessions(workspaceId: string, sessionIds: readonly string[]): Promise<void> {
    if (!workspaceId || sessionIds.length === 0) return;
    await deletePersistedOutboxExcept(workspaceId, undefined, new Set(sessionIds));
}

/**
 * Deletes persisted outbox records of a workspace. With `keep` defined every Session outside the set
 * leaves, otherwise only Sessions inside `drop` leave.
 */
async function deletePersistedOutboxExcept(workspaceId: string, keep?: ReadonlySet<string>, drop?: ReadonlySet<string>): Promise<string[]> {
    if (!workspaceId) return [];
    const database = await openDatabase();
    if (!database) return [];
    return new Promise<string[]>(resolve => {
        const dropped = new Set<string>();
        try {
            const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
            const store = transaction.objectStore(OUTBOX_STORE);
            const request = store.openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const record = readPersistedOutboxRecord(cursor.value);
                const matchesWorkspace = record ? record.workspaceId === workspaceId : false;
                const shouldDrop = record && matchesWorkspace
                    && (keep ? !keep.has(record.sessionId) : Boolean(drop?.has(record.sessionId)));
                if (record && shouldDrop) {
                    store.delete(cursor.primaryKey);
                    dropped.add(record.sessionId);
                }
                cursor.continue();
            };
            transaction.oncomplete = () => resolve([...dropped]);
            transaction.onerror = () => resolve([...dropped]);
            transaction.onabort = () => resolve([...dropped]);
        } catch {
            resolve([]);
        }
    });
}

function readPersistedOutbox(database: IDBDatabase, workspaceId: string): Promise<PersistedOutboxRecord[]> {
    return new Promise(resolve => {
        const recordsForWorkspace: PersistedOutboxRecord[] = [];
        try {
            const transaction = database.transaction(OUTBOX_STORE, 'readonly');
            const store = transaction.objectStore(OUTBOX_STORE);
            const request = store.openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const record = readPersistedOutboxRecord(cursor.value);
                if (record && record.workspaceId === workspaceId) recordsForWorkspace.push(record);
                cursor.continue();
            };
            transaction.oncomplete = () => {
                recordsForWorkspace.sort((left, right) => left.message.createdAt - right.message.createdAt);
                resolve(recordsForWorkspace);
            };
            transaction.onerror = () => resolve([]);
            transaction.onabort = () => resolve([]);
        } catch {
            resolve([]);
        }
    });
}

function readPersistedOutboxRecord(value: unknown): PersistedOutboxRecord | undefined {
    const record = value as Partial<PersistedOutboxRecord> | null;
    if (!record || typeof record !== 'object') return undefined;
    if (typeof record.key !== 'string' || typeof record.workspaceId !== 'string'
        || typeof record.sessionId !== 'string' || typeof record.clientId !== 'string') return undefined;
    const message = record.message as Partial<OutboxMessage> | undefined;
    if (!message || typeof message !== 'object' || message.clientId !== record.clientId) return undefined;
    if (typeof message.text !== 'string' || typeof message.createdAt !== 'number' || !Number.isFinite(message.createdAt)) return undefined;
    if (message.status !== 'scheduling' && message.status !== 'failed' && message.status !== 'rejected') return undefined;
    if (typeof message.attempts !== 'number' || !Number.isFinite(message.attempts) || message.attempts < 1) return undefined;
    if (message.error !== undefined && typeof message.error !== 'string') return undefined;
    if (message.attachments !== undefined) {
        if (!Array.isArray(message.attachments)) return undefined;
        for (const attachment of message.attachments) {
            if (!attachment || typeof attachment.name !== 'string' || typeof attachment.mimeType !== 'string' || typeof attachment.data !== 'string') {
                return undefined;
            }
        }
    }
    return record as PersistedOutboxRecord;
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
