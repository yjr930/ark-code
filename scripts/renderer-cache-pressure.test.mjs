import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const MiB = 1024 * 1024;
const now = 1800000000000;
const filename = fileURLToPath(new URL('../packages/agents/src/ui/client/session-cache.ts', import.meta.url));
const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
});
const load = compileFunction(outputText, ['exports', 'indexedDB', 'Date', 'JSON'], { filename });

function fixture(indexedDB) {
    const cache = {};
    let serializations = 0;
    load(cache, indexedDB, { now: () => now }, {
        stringify(value) { serializations++; return JSON.stringify(value); }
    });
    return { ...cache, serializations: () => serializations };
}

// Hold opening the database and finishing write transactions independently. Restore sees an empty index.
function slowDatabase() {
    const writes = [];
    const pending = [];
    const request = {
        result: {
            transaction() {
                let writing = false;
                const store = {
                    index: () => ({ openKeyCursor: () => ({}) }),
                    delete() {},
                    put(record) {
                        writing = true;
                        writes.push(structuredClone(record));
                        pending.push(() => transaction.oncomplete());
                    }
                };
                const transaction = { objectStore: () => store };
                queueMicrotask(() => { if (!writing) transaction.oncomplete(); });
                return transaction;
            }
        }
    };
    return {
        open: () => request,
        ready: () => request.onsuccess(),
        writes,
        pending,
        async finish() {
            pending.shift()();
            await nextTurn();
        }
    };
}

function snapshot(id, content = '') {
    return { id, messages: [{ role: 'user', content }] };
}

// Match the persisted format, which excludes the size field itself. Include UTF-8 and JSON escaping.
function sized(id, bytes, extraMessages = []) {
    const value = snapshot(id, '汉\n"');
    value.messages.push(...extraMessages);
    const overhead = Buffer.byteLength(JSON.stringify({
        key: `A:${id}`, workspaceId: 'A', sessionId: id, snapshot: value, storedAt: now, sessionModified: ''
    }));
    value.messages[0].content += 'x'.repeat(bytes - overhead);
    return value;
}

function retained(cache, ids) {
    return ids.map(id => cache.readCachedSession('A', id)).filter(Boolean);
}

for (const mode of ['missing', 'delayed']) {
    test(`${mode} IndexedDB: admission enforces exact entry and total bytes before persistence`, async () => {
        const database = mode === 'delayed' ? slowDatabase() : undefined;
        const cache = fixture(database);
        const opening = cache.openSessionCache('A');
        const ids = ['a', 'b', 'c', 'd'];
        const writes = ids.map(id => cache.writeCachedSession('A', id, sized(id, 2 * MiB)));
        assert.deepEqual(retained(cache, ids).map(record => record.bytes), ids.map(() => 2 * MiB));
        const extra = cache.writeCachedSession('A', 'e', snapshot('e'));
        assert.equal(cache.readCachedSession('A', 'a'), undefined);
        const replacement = cache.writeCachedSession('A', 'e', sized('e', 2 * MiB));
        assert.equal(replacement, extra);
        assert.equal(retained(cache, [...ids, 'e']).reduce((sum, record) => sum + record.bytes, 0), 8 * MiB);
        cache.writeCachedSession('A', 'e', sized('e', 2 * MiB + 1));
        assert.equal(cache.readCachedSession('A', 'e'), undefined);
        assert.equal(cache.serializations(), 7);
        cache.writeCachedSession('A', 'd', snapshot('d', 'x'.repeat(3 * MiB)));
        assert.equal(cache.readCachedSession('A', 'd'), undefined);
        assert.equal(cache.serializations(), 7);
        database?.ready();
        await opening;
        await nextTurn();
        if (database) {
            assert.deepEqual(database.writes.map(record => record.sessionId), ['b', 'c']);
            await database.finish();
            await database.finish();
        }
        await Promise.all([...writes, extra, cache.flushSessionCache()]);
        assert.deepEqual(retained(cache, [...ids, 'e']).map(record => record.sessionId), ['b', 'c']);
        assert.equal(cache.serializations(), 7);
    });
}

test('admission accepts exact bytes even when per-message estimates overcount and rejects unmeasurable data', async () => {
    const cache = fixture();
    await cache.openSessionCache('A');
    const exact = sized('id', 2 * MiB, Array.from({ length: 30 }, () => ({ role: 'user', content: '' })));
    await cache.writeCachedSession('A', 'id', exact);
    assert.equal(cache.readCachedSession('A', 'id').bytes, 2 * MiB);
    const cyclic = snapshot('id');
    cyclic.extra = cyclic;
    await cache.writeCachedSession('A', 'id', cyclic);
    assert.equal(cache.readCachedSession('A', 'id'), undefined);
});

test('missing IndexedDB: count eviction follows local access order and persists after flush', async () => {
    const cache = fixture();
    await cache.openSessionCache('A');
    const ids = Array.from({ length: 12 }, (_, i) => String(i));
    for (const id of ids) cache.writeCachedSession('A', id, snapshot(id));
    assert.equal(retained(cache, ids).length, 12);
    cache.readCachedSession('A', '0');
    cache.writeCachedSession('A', '12', snapshot('12'));
    assert.equal(cache.readCachedSession('A', '1'), undefined);
    await cache.flushSessionCache();
    assert.equal(retained(cache, [...ids, '12']).length, 12);
    assert.ok(cache.readCachedSession('A', '0'));
});

test('busy IndexedDB: repeated writes share completion and persist the latest payload once', async () => {
    const database = slowDatabase();
    const cache = fixture(database);
    const opening = cache.openSessionCache('A');
    database.ready();
    await opening;
    for (const id of ['first', 'second']) cache.writeCachedSession('A', id, snapshot(id));
    await nextTurn();
    assert.equal(database.pending.length, 2);
    const shared = cache.writeCachedSession('A', 'target', snapshot('target'));
    for (let i = 1; i <= 12000; i++) {
        assert.equal(cache.writeCachedSession('A', 'target', snapshot('target', String(i))), shared);
    }
    let flushed = false;
    const flush = cache.flushSessionCache();
    flush.then(() => { flushed = true; });
    assert.equal(cache.flushSessionCache(), flush);
    assert.equal(database.writes.length, 2);
    await database.finish();
    assert.equal(database.pending.length, 2);
    assert.equal(database.writes[2].snapshot.messages[0].content, '12000');
    await database.finish();
    assert.equal(flushed, false);
    await database.finish();
    await Promise.all([shared, flush]);
    assert.equal(flushed, true);
    assert.equal(database.writes.length, 3);
    assert.equal(cache.serializations(), 12003);
});

test('delayed open: drop and workspace rebind cancel pending writes even when a key is reused', async () => {
    const database = slowDatabase();
    const cache = fixture(database);
    const opening = cache.openSessionCache('A');
    const old = cache.writeCachedSession('A', 'id', snapshot('id', 'old'));
    assert.equal(cache.writeCachedSession('A', 'id', snapshot('id', 'older workspace')), old);
    const dropped = cache.writeCachedSession('A', 'drop', snapshot('drop'));
    cache.dropCachedSession('A', 'drop');
    const queued = cache.writeCachedSession('A', 'other', snapshot('other'));
    const switching = cache.openSessionCache('B');
    await Promise.all([old, dropped, queued]);
    await cache.writeCachedSession('A', 'id', snapshot('id', 'stale'));
    assert.equal(cache.readCachedSession('A', 'id'), undefined);
    const returning = cache.openSessionCache('A');
    const current = cache.writeCachedSession('A', 'id', snapshot('id', 'new'));
    assert.notEqual(current, old);
    database.ready();
    await Promise.all([opening, switching, returning]);
    await nextTurn();
    assert.deepEqual(database.writes.map(record => record.snapshot.messages[0].content), ['new']);
    await database.finish();
    await Promise.all([current, cache.flushSessionCache()]);
});
