// Opt-in: run node scripts/theia-retention-benchmark.mjs from app/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const workspace = fileURLToPath(new URL('../', import.meta.url));
const count = 8;
const capacity = 1 << 20;
const chunk = 4096;
const probe = '追🛰';

function loadBackend(source, imports = {}) {
    const filename = resolve(workspace, 'packages/agents/src/backend', source);
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    });
    const exports = {};
    compileFunction(outputText, ['exports', 'require'], { filename })(exports, id =>
        id.startsWith('node:') ? require(id) : imports[id] ?? {});
    return exports;
}

// Echo synthetic writes through the host's real onData, history and notification path.
class EchoPty {
    onData(accept) { this.accept = accept; return { dispose() {} }; }
    onExit() { return { dispose() {} }; }
    write(data) { this.accept(data); }
    kill() {}
}

async function fixture(mode) {
    const { LocalTerminalHost } = loadBackend('terminal/terminal-service.ts', {
        'node-pty': { spawn: () => new EchoPty() },
        './rust-pty': { spawnIdePty: (_, fallback) => fallback() },
        './node-pty-spawn-helper': { ensureNodePtySpawnHelpers: () => [] },
        './terminal-shells': { resolveTerminalShell: () => ({ executable: 'synthetic' }) },
        './terminal-history': loadBackend('terminal/terminal-history.ts')
    });
    const { AgentsBackendService } = loadBackend('agents-backend-service.ts', {
        './agent-service/events': { AgentServiceEvents: class { close() {} } }
    });
    // Simulate the old subscription lifetime while running the same facade in both modes.
    class RetainingHost extends LocalTerminalHost {
        attach(...args) {
            const session = super.attach(...args);
            return { snapshot: session.snapshot, dispose: () => session.dispose() };
        }
    }
    const host = mode === 'session' ? new RetainingHost() : new LocalTerminalHost();
    const deliveries = new Map();
    const service = new AgentsBackendService(
        { currentStatus: {}, onDidChange: () => ({ dispose() {} }) },
        { onFrame(frame) {
            if (frame.type === 'terminal' && frame.event === 'data' && frame.data === probe) {
                deliveries.set(frame.terminalId, frame.offset);
            }
        } }, host, {}
    );
    await service.selectTerminalWorkspace(workspace);
    const ids = Array.from({ length: count }, (_, i) => {
        const { id } = host.create(workspace, {});
        // Distinct two-byte BMP characters for every chunk across all terminals.
        for (let start = 0; start < capacity; start += chunk) {
            const unit = 0x4e00 + (i * capacity + start) / chunk;
            host.write(workspace, id, String.fromCharCode(unit).repeat(chunk));
        }
        return id;
    });
    return { host, service, ids, deliveries };
}

// Let all RPC promises and response locals leave scope before measuring.
async function attachAll(service, ids) {
    const refs = [];
    for (const [i, id] of ids.entries()) {
        const snapshot = await service.attachTerminal(id);
        assert.equal(snapshot.terminal.id, id);
        assert.equal(snapshot.offset, capacity);
        assert.equal(snapshot.data.length, capacity);
        assert.equal(snapshot.data.charCodeAt(0), 0x4e00 + i * capacity / chunk);
        assert.equal(snapshot.data.charCodeAt(capacity - 1), 0x4e00 + (i + 1) * capacity / chunk - 1);
        assert.equal(typeof service.terminalSessions.get(id), 'function');
        refs.push(new WeakRef(snapshot));
    }
    return refs;
}

async function memory() {
    // Cross job boundaries to clear WeakRef keep-alives and settled promise reactions.
    await setImmediate();
    globalThis.gc();
    await setImmediate();
    globalThis.gc();
    return process.memoryUsage();
}

async function trial(mode) {
    const { host, service, ids, deliveries } = await fixture(mode);
    const before = await memory();
    const refs = await attachAll(service, ids);
    const after = await memory();
    // Node can account for large Buffer.toString('utf16le') results as external strings.
    // arrayBuffers is already included in external; report it separately to track history buffers.
    const heapUsed = after.heapUsed - before.heapUsed;
    const external = after.external - before.external;
    const arrayBuffers = after.arrayBuffers - before.arrayBuffers;
    for (const ref of refs) assert.equal(ref.deref() !== undefined, mode === 'session');

    // Exercise the still-live subscriptions and resume from the original cursor after sampling.
    for (const id of ids) {
        await service.writeTerminal(id, probe);
        assert.equal(deliveries.get(id), capacity + probe.length);
        const resumed = await service.attachTerminal(id, capacity);
        assert.equal(resumed.data, probe);
        assert.equal(resumed.offset, capacity + probe.length);
    }
    service.dispose();
    host.dispose();
    return { heapUsed, external, arrayBuffers, 'heapUsed + external': heapUsed + external };
}

const [, script, mode] = process.argv;
if (mode === 'session' || mode === 'disposer') {
    console.log(JSON.stringify(await trial(mode)));
} else {
    const trials = 3;
    console.log(`Node ${process.version}: ${count} Theia terminals × ${capacity} non-ASCII UTF-16 units.`);
    console.log(`Median post-GC deltas from pre-attach over ${trials} fresh processes per mode:`);
    const run = variant => Array.from({ length: trials }, () => JSON.parse(execFileSync(process.execPath,
        ['--expose-gc', script, variant], { encoding: 'utf8' })));
    const session = run('session');
    const disposer = run('disposer');
    for (const metric of Object.keys(session[0])) {
        const median = samples => samples.map(s => s[metric]).sort((a, b) => a - b)[Math.floor(trials / 2)];
        const retained = median(session);
        const current = median(disposer);
        const format = bytes => metric === 'heapUsed' ? `${(bytes / 1024).toFixed(2)} KiB` : `${(bytes / 2 ** 20).toFixed(3)} MiB`;
        console.log(`${metric}: simulated session ${format(retained)}, current disposer ${format(current)}, session minus disposer ${format(retained - current)}`);
    }
}
