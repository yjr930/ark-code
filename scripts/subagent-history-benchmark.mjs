// Opt-in: build agent-service first, then run node scripts/subagent-history-benchmark.mjs from app/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SubagentStore, indexSubagentTasks, subagentOrigin } from '../packages/agent-service/dist/subagent-store.js';

const workspaceId = 'w0000000000000001';
const familySize = 8;
const count = 64 * familySize;
const uuid = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const child = i => uuid(count + i);
const parent = i => uuid(2 * count + Math.floor(i / familySize));
const link = id => `agent://workspace/${workspaceId}/session/${id}`;

function fixture() {
    const now = new Date().toISOString();
    const day = fileURLToPath(new URL(`../../.onetime/${now.slice(0, 10)}/`, import.meta.url));
    mkdirSync(day, { recursive: true });
    const path = mkdtempSync(join(day, `${now.slice(11, 19).replaceAll(':', '')}-subagent-history-`));
    const directory = join(path, '.arkcode', 'agents', 'subagent-runs');
    mkdirSync(directory, { recursive: true });
    let bytes = 0;
    for (let i = 0; i < count; i++) {
        const createdAt = new Date(Date.UTC(2025, 0, 1) + i * 1000).toISOString();
        const configuration = {
            model: { provider: 'synthetic', id: 'benchmark' }, thinkingLevel: 'off', tools: ['read'],
            systemPromptAppend: `Configuration ${i}`.padEnd(1536, 'c')
        };
        const record = JSON.stringify({
            version: 1, id: uuid(i), parentSessionId: parent(i), parentLink: link(parent(i)),
            toolCallId: `call-${i}`, createdAt, revision: 1, ...configuration,
            tasks: [{
                sessionId: child(i), sessionLink: link(child(i)), title: `Task ${i}`, state: 'completed',
                task: `Task ${i}`.padEnd(8192, 't'), result: `Result ${i}`.padEnd(8192, 'r'),
                expectedResult: 'Report', references: [], configuration, startedAt: createdAt, finishedAt: createdAt
            }]
        }, null, 2) + '\n';
        bytes += Buffer.byteLength(record);
        writeFileSync(join(directory, `${uuid(i)}.json`), record);
    }
    console.log(`Fixture: ${path} (${count} records, ${(bytes / count / 1024).toFixed(2)} KiB each on average)`);
    return path;
}

// Let the request-scoped index go out of scope before sampling the retained store.
async function list(store, workspace, mode) {
    const runs = mode === 'eager' ? await store.load(workspace) : await store.summaries(workspace);
    const latest = indexSubagentTasks(runs.values());
    assert.equal(latest.size, count);
    for (let i = 0; i < count; i++) {
        const origin = subagentOrigin(latest.get(child(i)));
        assert.equal(origin?.runId, uuid(i));
        assert.equal(origin.parentSessionId, parent(i));
        assert.equal(origin.state, 'completed');
    }
}

async function heap() {
    await setImmediate();
    globalThis.gc();
    return process.memoryUsage().heapUsed;
}

async function trial(mode, path) {
    const workspace = { id: workspaceId, name: 'Synthetic history', path };
    const store = new SubagentStore();
    const baseline = await heap();
    const samples = [];
    async function sample(stage, expectedRuns, expectedSerialized) {
        const delta = await heap() - baseline;
        const { runs, serializedRuns } = store.memoryStats();
        assert.equal(runs, expectedRuns);
        assert.equal(serializedRuns, expectedSerialized);
        samples.push({ stage, delta, runs, serializedRuns });
    }
    await list(store, workspace, mode);
    if (mode === 'eager') {
        await sample('eager list', count, 64);
    } else {
        await sample('lazy list', 0, 0);
        await store.load(workspace, child(0));
        await sample('lazy + child', familySize, familySize);
    }
    await store.releaseWorkspace(workspace);
    await sample(`${mode} released`, 0, 0);
    return samples;
}

const [, script, mode, path] = process.argv;
if (mode === 'eager' || mode === 'lazy') {
    console.log(JSON.stringify(await trial(mode, path)));
} else {
    const directory = fixture();
    const trials = 3;
    console.log(`Node ${process.version}: median retained heapUsed delta over ${trials} fresh processes per mode (post-GC).`);
    for (const variant of ['eager', 'lazy']) {
        const results = Array.from({ length: trials }, () => JSON.parse(execFileSync(process.execPath,
            ['--expose-gc', script, variant, directory], { encoding: 'utf8' })));
        results[0].forEach(({ stage, runs, serializedRuns }, i) => {
            const median = results.map(samples => samples[i].delta).sort((a, b) => a - b)[Math.floor(trials / 2)];
            console.log(`${stage}: ${(median / 2 ** 20).toFixed(3)} MiB, hydrated runs=${runs}, serializedRuns=${serializedRuns}`);
        });
    }
}
