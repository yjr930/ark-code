// Opt-in: run node scripts/renderer-retention-benchmark.mjs from app/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const client = new URL('../packages/agents/src/ui/client/', import.meta.url);
const modules = new Map([['react', {}]]);
function load(id) {
    if (modules.has(id)) return modules.get(id);
    const filename = fileURLToPath(new URL(`${id}.ts`, client));
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    });
    const exports = {};
    compileFunction(outputText, ['exports', 'require'], { filename })(exports, load);
    modules.set(id, exports);
    return exports;
}

const sessions = Array.from({ length: 64 }, (_, i) => ({ id: `s${i}` }));
const units = 512 * 1024;
function snapshot(id) {
    const content = String.fromCharCode(0x4e00 + Number(id.slice(1))).repeat(units);
    return {
        id, messages: [{ role: 'user', content }], totalDisplayMessages: 1,
        isIdle: true, isStreaming: false, queue: [], queueRevision: 0, rollbackEntryId: 'latest'
    };
}

function populate(store, mode) {
    const evicted = new Map();
    for (const { id } of sessions) {
        store.onFrame({ type: 'snapshot', sessionId: id, snapshot: snapshot(id) });
        const text = store.getSessionView(id).compactSnapshot;
        assert.equal(typeof text, 'string');
        // Model unbounded ownership using the store's actual strings, without reserializing.
        if (mode === 'unbounded') evicted.set(id, text);
    }
    for (const [id, view] of store.views) {
        if (view.compactSnapshot !== undefined) evicted.delete(id);
    }
    return evicted;
}

async function memory() {
    // Leave the population stack and let pending promise reactions finish before sampling.
    await setImmediate();
    globalThis.gc();
    await setImmediate();
    globalThis.gc();
    return process.memoryUsage();
}

function retention(store, evicted) {
    let count = 0;
    let estimatedBytes = 0;
    for (const { id } of sessions) {
        const view = store.views.get(id);
        assert.equal(view.snapshot, undefined);
        const text = view.compactSnapshot ?? evicted.get(id);
        if (text !== undefined) {
            count++;
            estimatedBytes += text.length * 2;
        }
    }
    assert.equal(count, store.idleSnapshotBytes.size + evicted.size);
    return { count, estimatedBytes };
}

async function trial(mode) {
    const { AgentsClientStore } = load('./agents-client');
    const store = new AgentsClientStore({ async closeSession() {}, async openSession(id) { return snapshot(id); } });
    // Omit the workspace so the store never binds its persisted display cache.
    await store.loadInitialState({ sessions, runtime: {} });
    const before = await memory();
    const evicted = populate(store, mode);
    const after = await memory();
    const retained = retention(store, evicted);
    if (mode === 'unbounded') assert.equal(retained.count, sessions.length);
    else {
        assert.ok(retained.count > 0 && retained.count <= 16);
        assert.ok(retained.estimatedBytes <= 16 * 1024 * 1024);
    }

    // Exercise both immediate hydration and a cold service reopen after the measurement.
    evicted.clear();
    const warm = sessions.at(-1).id;
    const cold = sessions[0].id;
    store.setActiveSession(warm);
    assert.deepEqual(store.getSessionView(warm).snapshot, snapshot(warm));
    store.setActiveSession(cold);
    assert.equal(store.getSessionView(cold).snapshot, undefined);
    await store.openSession(cold);
    assert.deepEqual(store.getSessionView(cold).snapshot, snapshot(cold));
    store.dispose();
    assert.equal(store.views.size, 0);
    assert.equal(store.idleSnapshotBytes.size, 0);

    const heapUsed = after.heapUsed - before.heapUsed;
    const external = after.external - before.external; // Includes arrayBuffers.
    return { retained, heapUsed, external, 'heapUsed + external': heapUsed + external };
}

const [, script, mode] = process.argv;
const trials = 3;
function run(variant) {
    const samples = Array.from({ length: trials }, () => JSON.parse(execFileSync(process.execPath,
        ['--expose-gc', script, variant], { encoding: 'utf8' })));
    const { retained } = samples[0];
    for (const sample of samples) assert.deepEqual(sample.retained, retained);
    console.log(`${variant}: ${retained.count} compact snapshots, ${retained.estimatedBytes} estimated UTF-16 bytes.`);
    return metric => samples.map(sample => sample[metric]).sort((a, b) => a - b)[Math.floor(trials / 2)];
}

if (mode === 'unbounded' || mode === 'current') {
    console.log(JSON.stringify(await trial(mode)));
} else {
    console.log(`Node ${process.version}: ${sessions.length} idle Sessions × ${units} non-ASCII UTF-16 units, no workspace cache.`);
    const unbounded = run('unbounded');
    const current = run('current');
    console.log(`Median post-GC increments from the empty store in bytes (${trials} fresh processes per mode):`);
    for (const metric of ['heapUsed', 'external', 'heapUsed + external']) {
        const old = unbounded(metric);
        const now = current(metric);
        console.log(`${metric}: simulated unbounded ${old}, current ${now}, unbounded minus current ${old - now}`);
    }
}
