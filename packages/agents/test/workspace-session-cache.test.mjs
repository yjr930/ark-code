import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import {
    openSessionCache, readCachedSession, writeCachedSession,
    SESSION_CACHE_MAX_AGE_MS, SESSION_CACHE_MAX_BYTES, SESSION_CACHE_MAX_ENTRIES, SESSION_CACHE_MAX_ENTRY_BYTES
} from '../lib/ui/client/session-cache.js';

const now = 1_800_000_000_000;
const persisted = new Map();
const fetched = [];
const snapshot = (id, name) => ({ id, name, messages: [] });

function seed(workspaceId, sessionId, storedAt, bytes = 200) {
    const key = `${workspaceId}:${sessionId}`;
    persisted.set(key, { key, workspaceId, sessionId, snapshot: snapshot(sessionId, workspaceId), storedAt, bytes, sessionModified: '' });
}

// Exercise the public cache API with a shared v1 store. Only the requests used by this cache are needed.
const indexes = new Map([['byStoredAt', 'storedAt']]);
const store = {
    indexNames: { contains: name => indexes.has(name) },
    deleteIndex: name => indexes.delete(name),
    createIndex: (name, fields) => indexes.set(name, fields),
    put: record => persisted.set(record.key, structuredClone(record)),
    delete: key => persisted.delete(key),
    get(key) {
        fetched.push(key);
        const request = { result: structuredClone(persisted.get(key)) };
        queueMicrotask(() => request.onsuccess());
        return request;
    }
};
function keyCursor(name, direction) {
    const rows = [...persisted.values()].sort((a, b) => a.storedAt - b.storedAt);
    if (direction === 'prev') rows.reverse();
    const request = {};
    const advance = () => queueMicrotask(() => {
        const row = rows.shift();
        request.result = row && { primaryKey: row.key, key: indexes.get(name).map(field => row[field]), continue: advance };
        request.onsuccess();
    });
    advance();
    return request;
}
const database = {
    objectStoreNames: { contains: () => true },
    transaction() {
        const index = name => ({ openKeyCursor: (_range, direction) => keyCursor(name, direction) });
        const transaction = { objectStore: () => ({ ...store, index }) };
        setImmediate(() => transaction.oncomplete());
        return transaction;
    }
};
const previous = globalThis.indexedDB;
globalThis.indexedDB = {
    open(_name, version) {
        const request = { result: database, transaction: { objectStore: () => store } };
        queueMicrotask(() => {
            if (version > 1) request.onupgradeneeded();
            request.onsuccess();
        });
        return request;
    }
};
after(() => { globalThis.indexedDB = previous; });
beforeEach(async t => {
    await openSessionCache('');
    persisted.clear();
    fetched.length = 0;
    t.mock.method(Date, 'now', () => now);
});

test('A–B–A restores only the bound workspace even with identical session ids', async () => {
    await openSessionCache('A');
    await writeCachedSession('A', 'session', snapshot('session', 'from A'));
    await openSessionCache('B');
    assert.equal(readCachedSession('A', 'session'), undefined);
    assert.equal(readCachedSession('B', 'session'), undefined);
    await writeCachedSession('B', 'session', snapshot('session', 'from B'));
    await openSessionCache('A');
    assert.equal(readCachedSession('A', 'session').snapshot.name, 'from A');
    assert.equal(readCachedSession('B', 'session'), undefined);
    assert.deepEqual(fetched, ['A:session']);
    assert.equal(persisted.get('B:session').snapshot.name, 'from B');
});

test('a workspace switch during a pending write preserves the previous saved snapshot', async () => {
    seed('A', 'session', now - 1);
    await openSessionCache('A');
    const pending = writeCachedSession('A', 'session', snapshot('session', 'pending'));
    await Promise.all([pending, openSessionCache('B')]);
    assert.ok(persisted.has('A:session'));
});

test('restore expires entries across workspaces and keeps the exact cutoff', async () => {
    const cutoff = now - SESSION_CACHE_MAX_AGE_MS;
    seed('A', 'expired', cutoff - 2);
    seed('B', 'expired', cutoff - 1);
    seed('B', 'boundary', cutoff);
    await openSessionCache('A');
    assert.deepEqual([...persisted.keys()], ['B:boundary']);
    assert.equal(readCachedSession('A', 'expired'), undefined);
});

test('restore and write evict the globally oldest entries at the shared count limit', async () => {
    for (let i = 0; i <= SESSION_CACHE_MAX_ENTRIES; i++) {
        seed(i % 2 ? 'B' : 'A', String(i), now - 100 + i);
    }
    await openSessionCache('A');
    assert.equal(persisted.size, SESSION_CACHE_MAX_ENTRIES);
    assert.equal(persisted.has('A:0'), false);
    assert.equal(readCachedSession('A', '0'), undefined);
    await writeCachedSession('A', 'new', snapshot('new', 'latest'));
    assert.equal(persisted.size, SESSION_CACHE_MAX_ENTRIES);
    assert.equal(persisted.has('B:1'), false);
    assert.ok(persisted.has('A:new'));
});

test('a local read changes memory order without causing an extra storage eviction', async () => {
    for (let i = 0; i < SESSION_CACHE_MAX_ENTRIES; i++) seed('A', String(i), now - 100 + i);
    await openSessionCache('A');
    assert.ok(readCachedSession('A', '0'));
    await writeCachedSession('A', 'new', snapshot('new', 'latest'));
    assert.equal(persisted.size, SESSION_CACHE_MAX_ENTRIES);
    assert.equal(persisted.has('A:0'), false);
    assert.ok(persisted.has('A:1'));
});

test('restore and write enforce the byte limit across workspaces below the count limit', async () => {
    const slots = SESSION_CACHE_MAX_BYTES / SESSION_CACHE_MAX_ENTRY_BYTES;
    for (let i = 0; i <= slots; i++) {
        seed(i % 2 ? 'A' : 'B', String(i), now - 100 + i, SESSION_CACHE_MAX_ENTRY_BYTES);
    }
    await openSessionCache('A');
    assert.equal(persisted.size, slots);
    assert.equal(persisted.has('B:0'), false);
    await writeCachedSession('A', 'new', snapshot('new', 'latest'));
    assert.equal(persisted.size, slots);
    assert.equal(persisted.has('A:1'), false);
    assert.ok(persisted.has('A:new'));
});
