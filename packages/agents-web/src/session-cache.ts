import { isSupportedImage } from "../../agents/src/ui/conversation/attachments";
import type { OutboxMessage } from "../../agents/src/common/outbox";
import type { AgentSnapshot, SessionInfo } from "./types";
import { fileLinkKey, type PersistedFileLink } from "./file-links";
import { base64ToBlob, blobToBase64, OUTBOX_RECORD_LIMIT } from "./outbox";

export const SESSION_CACHE_LIMIT = 50;
export const SESSION_LIST_CACHE_LIMIT = 100;
export const FILE_LINK_CACHE_LIMIT = 2048;

export interface CachedSessionAttachment { id: string; file: File; preview?: string }
export interface QuestionDraft { selected: string[]; custom: string }
export type QuestionDraftByIndex = Record<number, QuestionDraft>;
export type QuestionDraftMap = Record<string, QuestionDraftByIndex>;
export interface SessionUiState { draft: string; attachments: CachedSessionAttachment[]; disclosures: Record<string, boolean>; questionDrafts: QuestionDraftMap; outbox?: OutboxMessage[] }
export interface SessionCacheSummary { bytes: number; entries: number; persistent: boolean }

interface PersistedSnapshot { key: string; usedAt: number; snapshot: AgentSnapshot }
interface PersistedAttachment { id: string; file: Blob; previewable: boolean }
interface PersistedOutboxAttachment { name: string; mimeType: string; file: Blob }
interface PersistedOutboxMessage { clientId: string; text: string; createdAt: number; status: OutboxMessage["status"]; error?: string; attempts: number; attachments: PersistedOutboxAttachment[] }
interface PersistedUiState { key: string; usedAt: number; draft: string; disclosures: Record<string, boolean>; questionDrafts?: QuestionDraftMap; attachments: PersistedAttachment[]; outbox?: PersistedOutboxMessage[] }
interface PersistedSessionList { key: string; usedAt: number; sessions: SessionInfo[] }
export interface PersistedFileLinkRecord extends PersistedFileLink { key: string; usedAt: number }

const SNAPSHOT_STORE = "snapshots";
const UI_STATE_STORE = "uiStates";
const SESSION_LIST_STORE = "sessionLists";
const FILE_LINK_STORE = "fileLinks";
const DATABASE_VERSION = 3;
const DATABASE_PREFIX = "arkcode-session-cache:";
const PERSISTENCE_DELAY_MS = 250;

const snapshots = new Map<string, AgentSnapshot>();
const snapshotUsedAt = new Map<string, number>();
const uiStates = new Map<string, SessionUiState>();
const uiStateUsedAt = new Map<string, number>();
const sessionLists = new Map<string, SessionInfo[]>();
const sessionListUsedAt = new Map<string, number>();
const pendingSnapshots = new Set<string>();
const pendingUiStates = new Set<string>();
const pendingSessionLists = new Set<string>();
const pendingFileLinks = new Map<string, PersistedFileLinkRecord>();
const snapshotBytes = new Map<string, number>();
const uiStateBytes = new Map<string, number>();
const sessionListBytes = new Map<string, number>();
const fileLinkBytes = new Map<string, number>();

let initializedScope = "";
let initialization: Promise<void> | undefined;
let databaseName = "";
let databasePromise: Promise<IDBDatabase | null> | undefined;
let persistenceAvailable = false;
let usageClock = Date.now();
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function nextUsedAt(): number {
  usageClock = Math.max(usageClock + 1, Date.now());
  return usageClock;
}

function releaseUiState(state: SessionUiState | undefined): void {
  for (const attachment of state?.attachments || []) if (attachment.preview) URL.revokeObjectURL(attachment.preview);
}

function clearMemory(): void {
  for (const state of uiStates.values()) releaseUiState(state);
  snapshots.clear();
  snapshotUsedAt.clear();
  uiStates.clear();
  uiStateUsedAt.clear();
  sessionLists.clear();
  sessionListUsedAt.clear();
  pendingSnapshots.clear();
  pendingUiStates.clear();
  pendingSessionLists.clear();
  pendingFileLinks.clear();
  snapshotBytes.clear();
  uiStateBytes.clear();
  sessionListBytes.clear();
  fileLinkBytes.clear();
}

function byteSize(value: unknown): number {
  try { return new Blob([JSON.stringify(value) ?? ""]).size; }
  catch { return 0; }
}

function cancelScheduledPersistence(): void {
  if (persistTimer !== undefined) clearTimeout(persistTimer);
  persistTimer = undefined;
}

function schedulePersistence(): void {
  if (!persistenceAvailable) return;
  cancelScheduledPersistence();
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    void flushSessionCache();
  }, PERSISTENCE_DELAY_MS);
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (databasePromise) return databasePromise;
  if (typeof indexedDB === "undefined" || !databaseName) return Promise.resolve(null);
  databasePromise = new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open(databaseName, DATABASE_VERSION); }
    catch { resolve(null); return; }
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const storeName of [SNAPSHOT_STORE, UI_STATE_STORE, SESSION_LIST_STORE, FILE_LINK_STORE]) {
        const store = database.objectStoreNames.contains(storeName) ? request.transaction!.objectStore(storeName) : database.createObjectStore(storeName, { keyPath: "key" });
        if (!store.indexNames.contains("byUsedAt")) store.createIndex("byUsedAt", "usedAt");
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return databasePromise;
}

async function closeDatabase(): Promise<void> {
  const database = databasePromise ? await databasePromise : null;
  database?.close();
  databasePromise = undefined;
}

function readAll<T>(database: IDBDatabase, storeName: string): Promise<T[]> {
  return new Promise((resolve) => {
    try {
      const request = database.transaction(storeName, "readonly").objectStore(storeName).getAll();
      request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result as T[] : []);
      request.onerror = () => resolve([]);
    } catch { resolve([]); }
  });
}

function writeRecords<T>(database: IDBDatabase, storeName: string, records: T[]): Promise<void> {
  if (records.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      for (const record of records) {
        try { store.put(record); }
        catch { /* Skip records that cannot be cloned. */ }
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    } catch { resolve(); }
  });
}

function deleteRecords(database: IDBDatabase, storeName: string, keys: string[]): Promise<void> {
  if (keys.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      for (const key of keys) store.delete(key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    } catch { resolve(); }
  });
}

function clearStore(database: IDBDatabase, storeName: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.objectStore(storeName).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    } catch { resolve(); }
  });
}

function trimPersistedStore(database: IDBDatabase, storeName: string, limit = SESSION_CACHE_LIMIT): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = database.transaction(storeName, "readwrite").objectStore(storeName).index("byUsedAt").openCursor(null, "prev");
      let kept = 0;
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(); return; }
        if (kept < limit) {
          kept += 1;
          cursor.continue();
        } else {
          cursor.delete();
          cursor.continue();
        }
      };
      request.onerror = () => resolve();
    } catch { resolve(); }
  });
}

function isPersistedSnapshot(value: unknown): value is PersistedSnapshot {
  return Boolean(value && typeof value === "object" && typeof (value as PersistedSnapshot).key === "string" && (value as PersistedSnapshot).snapshot);
}

function isPersistedUiState(value: unknown): value is PersistedUiState {
  return Boolean(value && typeof value === "object" && typeof (value as PersistedUiState).key === "string");
}

function isPersistedSessionList(value: unknown): value is PersistedSessionList {
  return Boolean(value && typeof value === "object" && typeof (value as PersistedSessionList).key === "string" && Array.isArray((value as PersistedSessionList).sessions));
}

function isPersistedFileLinkRecord(value: unknown): value is PersistedFileLinkRecord {
  const record = value as PersistedFileLinkRecord | null;
  return Boolean(record && typeof record === "object" && typeof record.key === "string" && typeof record.workspaceId === "string" && typeof record.basePath === "string" && typeof record.input === "string" && typeof record.path === "string" && (record.type === "file" || record.type === "directory") && Number.isFinite(record.resolvedAt) && Number.isFinite(record.usedAt));
}

async function restoreOutboxMessage(record: PersistedOutboxMessage): Promise<OutboxMessage | undefined> {
  if (!record || typeof record.clientId !== "string" || !record.clientId || typeof record.text !== "string" || !Number.isFinite(record.createdAt) || (record.status !== "scheduling" && record.status !== "failed" && record.status !== "rejected") || !Number.isFinite(record.attempts)) return undefined;
  const attachments: NonNullable<OutboxMessage["attachments"]> = [];
  for (const attachment of Array.isArray(record.attachments) ? record.attachments : []) {
    if (!attachment || typeof attachment.name !== "string" || typeof attachment.mimeType !== "string" || !(attachment.file instanceof Blob)) continue;
    try { attachments.push({ name: attachment.name, mimeType: attachment.mimeType, data: await blobToBase64(attachment.file) }); }
    catch { /* Skip attachments whose blob cannot be read. */ }
  }
  const message: OutboxMessage = { clientId: record.clientId, text: record.text, createdAt: record.createdAt, status: record.status, attempts: record.attempts };
  if (typeof record.error === "string" && record.error) message.error = record.error;
  if (attachments.length > 0) message.attachments = attachments;
  return message;
}

async function restoreUiState(record: PersistedUiState): Promise<SessionUiState> {
  const disclosures = record.disclosures && typeof record.disclosures === "object" ? Object.fromEntries(Object.entries(record.disclosures).filter((entry): entry is [string, boolean] => typeof entry[0] === "string" && typeof entry[1] === "boolean")) : {};
  const attachments: CachedSessionAttachment[] = [];
  for (const attachment of Array.isArray(record.attachments) ? record.attachments : []) {
    if (!attachment || typeof attachment.id !== "string") continue;
    const file = attachment.file instanceof File
      ? attachment.file
      : attachment.file instanceof Blob
        ? new File([attachment.file], "attachment", { type: attachment.file.type, lastModified: Date.now() })
        : undefined;
    if (!file) continue;
    // Chat passes the File to PreviewImage, which owns the URL while the image is visible.
    attachments.push({ id: attachment.id, file });
  }
  const questionDrafts: QuestionDraftMap = {};
  if (record.questionDrafts && typeof record.questionDrafts === "object") {
    for (const [toolCallId, group] of Object.entries(record.questionDrafts)) {
      if (typeof toolCallId !== "string" || !group || typeof group !== "object") continue;
      const drafts: QuestionDraftByIndex = {};
      for (const [key, draft] of Object.entries(group)) {
        if (!/^\d+$/.test(key) || !draft || typeof draft !== "object") continue;
        const value = draft as Partial<QuestionDraft>;
        drafts[Number(key)] = {
          selected: Array.isArray(value.selected) ? value.selected.filter((item): item is string => typeof item === "string") : [],
          custom: typeof value.custom === "string" ? value.custom : "",
        };
      }
      questionDrafts[toolCallId] = drafts;
    }
  }
  const outbox: OutboxMessage[] = [];
  for (const outboxRecord of Array.isArray(record.outbox) ? record.outbox.slice(0, OUTBOX_RECORD_LIMIT) : []) {
    const message = await restoreOutboxMessage(outboxRecord);
    if (message) outbox.push(message);
  }
  return { draft: typeof record.draft === "string" ? record.draft : "", attachments, disclosures, questionDrafts, outbox };
}

function persistedOutboxMessage(message: OutboxMessage): PersistedOutboxMessage {
  const attachments: PersistedOutboxAttachment[] = [];
  for (const attachment of message.attachments || []) {
    try { attachments.push({ name: attachment.name, mimeType: attachment.mimeType, file: base64ToBlob(attachment.data, attachment.mimeType) }); }
    catch { /* Skip attachments whose data cannot be decoded. */ }
  }
  return {
    clientId: message.clientId,
    text: message.text,
    createdAt: message.createdAt,
    status: message.status,
    ...(message.error ? { error: message.error } : {}),
    attempts: message.attempts,
    attachments,
  };
}

function persistedUiState(key: string, state: SessionUiState): PersistedUiState {
  return {
    key,
    usedAt: uiStateUsedAt.get(key) || nextUsedAt(),
    draft: state.draft,
    disclosures: state.disclosures,
    questionDrafts: state.questionDrafts,
    attachments: state.attachments.map((attachment) => ({ id: attachment.id, file: attachment.file, previewable: isSupportedImage(attachment.file.type) })),
    outbox: (state.outbox || []).slice(0, OUTBOX_RECORD_LIMIT).map(persistedOutboxMessage),
  };
}

async function deletePersistedRecord(storeName: string, key: string): Promise<void> {
  if (!persistenceAvailable) return;
  const database = await openDatabase();
  if (database) await deleteRecords(database, storeName, [key]);
}

export function sessionCacheKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}:${sessionId}`;
}

function measureSnapshot(key: string): number {
  const snapshot = snapshots.get(key);
  return snapshot ? byteSize({ key, usedAt: snapshotUsedAt.get(key) || 0, snapshot }) : 0;
}

function measureUiState(key: string): number {
  const state = uiStates.get(key);
  if (!state) return 0;
  const outbox = state.outbox || [];
  const metadata = { key, usedAt: uiStateUsedAt.get(key) || 0, draft: state.draft, disclosures: state.disclosures, questionDrafts: state.questionDrafts, outbox: outbox.map((message) => ({ ...message, attachments: (message.attachments || []).map((attachment) => ({ name: attachment.name, mimeType: attachment.mimeType, length: attachment.data.length })) })) };
  const outboxAttachmentBytes = outbox.reduce((total, message) => total + (message.attachments || []).reduce((sum, attachment) => sum + attachment.data.length, 0), 0);
  return byteSize(metadata) + state.attachments.reduce((total, attachment) => total + (attachment.file?.size || 0), 0) + outboxAttachmentBytes;
}

function measureSessionList(key: string): number {
  const sessions = sessionLists.get(key);
  return sessions ? byteSize({ key, usedAt: sessionListUsedAt.get(key) || 0, sessions }) : 0;
}

export async function initializeSessionCache(scope: string): Promise<void> {
  if (initializedScope === scope) return initialization || Promise.resolve();
  initializedScope = scope;
  databaseName = `${DATABASE_PREFIX}${encodeURIComponent(scope)}`;
  persistenceAvailable = false;
  cancelScheduledPersistence();
  clearMemory();
  initialization = (async () => {
    await closeDatabase();
    if (typeof indexedDB === "undefined") return;
    const database = await openDatabase();
    if (!database) return;
    const [snapshotRecords, uiRecords, listRecords] = await Promise.all([readAll<PersistedSnapshot>(database, SNAPSHOT_STORE), readAll<PersistedUiState>(database, UI_STATE_STORE), readAll<PersistedSessionList>(database, SESSION_LIST_STORE)]);
    const validSnapshots = snapshotRecords.filter(isPersistedSnapshot).sort((left, right) => right.usedAt - left.usedAt).slice(0, SESSION_CACHE_LIMIT);
    const validUiStates = uiRecords.filter(isPersistedUiState).sort((left, right) => right.usedAt - left.usedAt).slice(0, SESSION_CACHE_LIMIT);
    const validLists = listRecords.filter(isPersistedSessionList).sort((left, right) => right.usedAt - left.usedAt).slice(0, SESSION_LIST_CACHE_LIMIT);
    for (const record of validSnapshots) {
      snapshots.set(record.key, record.snapshot);
      snapshotUsedAt.set(record.key, record.usedAt);
      usageClock = Math.max(usageClock, record.usedAt);
    }
    const restoredUiStates = await Promise.all(validUiStates.map(async (record) => ({ record, state: await restoreUiState(record) })));
    for (const { record, state } of restoredUiStates) {
      uiStates.set(record.key, state);
      uiStateUsedAt.set(record.key, record.usedAt);
      usageClock = Math.max(usageClock, record.usedAt);
    }
    for (const record of validLists) {
      sessionLists.set(record.key, record.sessions);
      sessionListUsedAt.set(record.key, record.usedAt);
      usageClock = Math.max(usageClock, record.usedAt);
    }
    await Promise.all([trimPersistedStore(database, SNAPSHOT_STORE), trimPersistedStore(database, UI_STATE_STORE), trimPersistedStore(database, SESSION_LIST_STORE, SESSION_LIST_CACHE_LIMIT), trimPersistedStore(database, FILE_LINK_STORE, FILE_LINK_CACHE_LIMIT)]);
    persistenceAvailable = true;
    if (pendingFileLinks.size) schedulePersistence();
  })();
  return initialization;
}

export function getCachedSessionSnapshot(key: string): AgentSnapshot | undefined {
  const snapshot = snapshots.get(key);
  if (!snapshot) return undefined;
  snapshots.delete(key);
  snapshots.set(key, snapshot);
  return snapshot;
}

export function cacheSessionSnapshot(key: string, snapshot: AgentSnapshot): void {
  snapshots.delete(key);
  snapshots.set(key, snapshot);
  snapshotUsedAt.set(key, nextUsedAt());
  snapshotBytes.delete(key);
  pendingSnapshots.add(key);
  while (snapshots.size > SESSION_CACHE_LIMIT) {
    const oldestKey = snapshots.keys().next().value!;
    snapshots.delete(oldestKey);
    snapshotUsedAt.delete(oldestKey);
    snapshotBytes.delete(oldestKey);
    pendingSnapshots.delete(oldestKey);
    void deletePersistedRecord(SNAPSHOT_STORE, oldestKey);
  }
  schedulePersistence();
}

export function getCachedSessionUiState(key: string): SessionUiState | undefined {
  const state = uiStates.get(key);
  if (!state) return undefined;
  uiStates.delete(key);
  uiStates.set(key, state);
  return state;
}

export function cacheSessionUiState(key: string, state: SessionUiState): void {
  uiStates.delete(key);
  uiStates.set(key, state);
  uiStateUsedAt.set(key, nextUsedAt());
  uiStateBytes.delete(key);
  pendingUiStates.add(key);
  while (uiStates.size > SESSION_CACHE_LIMIT) {
    const oldestKey = uiStates.keys().next().value!;
    releaseUiState(uiStates.get(oldestKey));
    uiStates.delete(oldestKey);
    uiStateUsedAt.delete(oldestKey);
    uiStateBytes.delete(oldestKey);
    pendingUiStates.delete(oldestKey);
    void deletePersistedRecord(UI_STATE_STORE, oldestKey);
  }
  schedulePersistence();
}

export function deleteCachedSessionSnapshot(key: string): void {
  snapshots.delete(key);
  snapshotUsedAt.delete(key);
  snapshotBytes.delete(key);
  pendingSnapshots.delete(key);
  releaseUiState(uiStates.get(key));
  uiStates.delete(key);
  uiStateUsedAt.delete(key);
  uiStateBytes.delete(key);
  pendingUiStates.delete(key);
  void deletePersistedRecord(SNAPSHOT_STORE, key);
  void deletePersistedRecord(UI_STATE_STORE, key);
}

export function getCachedSessionList(workspaceId: string): SessionInfo[] | undefined {
  const list = sessionLists.get(workspaceId);
  if (!list) return undefined;
  sessionLists.delete(workspaceId);
  sessionLists.set(workspaceId, list);
  return list;
}

/** Each Workspace keeps its Session list here so switching back never waits for the Server list. */
export function cacheSessionList(workspaceId: string, sessions: SessionInfo[]): void {
  sessionLists.delete(workspaceId);
  sessionLists.set(workspaceId, sessions);
  sessionListUsedAt.set(workspaceId, nextUsedAt());
  sessionListBytes.delete(workspaceId);
  pendingSessionLists.add(workspaceId);
  while (sessionLists.size > SESSION_LIST_CACHE_LIMIT) {
    const oldestKey = sessionLists.keys().next().value!;
    sessionLists.delete(oldestKey);
    sessionListUsedAt.delete(oldestKey);
    sessionListBytes.delete(oldestKey);
    pendingSessionLists.delete(oldestKey);
    void deletePersistedRecord(SESSION_LIST_STORE, oldestKey);
  }
  schedulePersistence();
}

export function cacheResolvedFileLinks(links: PersistedFileLink[]): void {
  for (const link of links) {
    if (!link || !link.input || !link.path || typeof link.workspaceId !== "string" || typeof link.basePath !== "string") continue;
    const key = fileLinkKey(link.workspaceId, link.basePath, link.input);
    const record = { ...link, key, usedAt: nextUsedAt() };
    pendingFileLinks.set(key, record);
    fileLinkBytes.set(key, byteSize(record));
  }
  while (pendingFileLinks.size > FILE_LINK_CACHE_LIMIT) {
    const oldestKey = pendingFileLinks.keys().next().value!;
    pendingFileLinks.delete(oldestKey);
    fileLinkBytes.delete(oldestKey);
  }
  schedulePersistence();
}

/** Confirmed links from earlier page loads are reused before the first transport request. */
export async function readPersistedFileLinks(): Promise<PersistedFileLinkRecord[]> {
  if (!persistenceAvailable) return [];
  const database = await openDatabase();
  if (!database) return [];
  const records = (await readAll<PersistedFileLinkRecord>(database, FILE_LINK_STORE)).filter(isPersistedFileLinkRecord).sort((left, right) => right.usedAt - left.usedAt).slice(0, FILE_LINK_CACHE_LIMIT);
  for (const record of records) fileLinkBytes.set(record.key, byteSize(record));
  await trimPersistedStore(database, FILE_LINK_STORE, FILE_LINK_CACHE_LIMIT);
  return records;
}

export function getSessionCacheSummary(): SessionCacheSummary {
  let bytes = 0;
  for (const key of snapshots.keys()) {
    let size = snapshotBytes.get(key);
    if (size === undefined) { size = measureSnapshot(key); snapshotBytes.set(key, size); }
    bytes += size;
  }
  for (const key of uiStates.keys()) {
    let size = uiStateBytes.get(key);
    if (size === undefined) { size = measureUiState(key); uiStateBytes.set(key, size); }
    bytes += size;
  }
  for (const key of sessionLists.keys()) {
    let size = sessionListBytes.get(key);
    if (size === undefined) { size = measureSessionList(key); sessionListBytes.set(key, size); }
    bytes += size;
  }
  for (const size of fileLinkBytes.values()) bytes += size;
  return { bytes: Math.round(bytes), entries: snapshots.size + uiStates.size + sessionLists.size + fileLinkBytes.size, persistent: persistenceAvailable };
}

export function formatCacheSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${Number(value.toFixed(digits))} ${units[unit]}`;
}

export async function flushSessionCache(): Promise<void> {
  cancelScheduledPersistence();
  if (!persistenceAvailable) return;
  const database = await openDatabase();
  if (!database) return;
  const snapshotRecords: PersistedSnapshot[] = [];
  for (const key of pendingSnapshots) {
    const snapshot = snapshots.get(key);
    if (snapshot) snapshotRecords.push({ key, usedAt: snapshotUsedAt.get(key) || nextUsedAt(), snapshot });
  }
  const uiRecords: PersistedUiState[] = [];
  for (const key of pendingUiStates) {
    const state = uiStates.get(key);
    if (state) uiRecords.push(persistedUiState(key, state));
  }
  const listRecords: PersistedSessionList[] = [];
  for (const key of pendingSessionLists) {
    const sessions = sessionLists.get(key);
    if (sessions) listRecords.push({ key, usedAt: sessionListUsedAt.get(key) || nextUsedAt(), sessions });
  }
  pendingSnapshots.clear();
  pendingUiStates.clear();
  pendingSessionLists.clear();
  const linkRecords = [...pendingFileLinks.values()];
  pendingFileLinks.clear();
  await Promise.all([writeRecords(database, SNAPSHOT_STORE, snapshotRecords), writeRecords(database, UI_STATE_STORE, uiRecords), writeRecords(database, SESSION_LIST_STORE, listRecords), writeRecords(database, FILE_LINK_STORE, linkRecords)]);
  await Promise.all([trimPersistedStore(database, SNAPSHOT_STORE), trimPersistedStore(database, UI_STATE_STORE), trimPersistedStore(database, SESSION_LIST_STORE, SESSION_LIST_CACHE_LIMIT), trimPersistedStore(database, FILE_LINK_STORE, FILE_LINK_CACHE_LIMIT)]);
}

export async function clearSessionCache(): Promise<void> {
  cancelScheduledPersistence();
  clearMemory();
  if (!persistenceAvailable) return;
  const database = await openDatabase();
  if (!database) return;
  await Promise.all([clearStore(database, SNAPSHOT_STORE), clearStore(database, UI_STATE_STORE), clearStore(database, SESSION_LIST_STORE), clearStore(database, FILE_LINK_STORE)]);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { void flushSessionCache(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") void flushSessionCache(); });
}
