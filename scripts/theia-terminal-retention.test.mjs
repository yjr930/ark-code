import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const workspace = fileURLToPath(new URL('../', import.meta.url));
const filename = resolve(workspace, 'packages/agents/src/backend/agents-backend-service.ts');
const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
});
const exports = {};
compileFunction(outputText, ['exports', 'require'], { filename })(exports, id => {
    if (id.startsWith('node:')) return require(id);
    if (id === './agent-service/events') return { AgentServiceEvents: class { close() {} } };
    return {};
});

async function fixture() {
    const frames = [];
    const subscriptions = [];
    const writes = [];
    const closes = [];
    const host = {
        attach(path, id, offset, emit) {
            const subscription = { path, id, offset, emit, disposals: 0 };
            subscription.dispose = () => { subscription.disposals++; };
            subscriptions.push(subscription);
            return { snapshot: { terminal: { id }, data: 'replay', offset: offset + 6 }, dispose: subscription.dispose };
        },
        write(...args) { writes.push(args); },
        close(path, id) {
            closes.push([path, id]);
            const current = subscriptions.find(s => s.path === path && s.id === id && !s.disposals);
            if (!current) throw new Error('Unknown terminal');
            current.emit({ type: 'closed' });
        }
    };
    const service = new exports.AgentsBackendService(
        { currentStatus: {}, onDidChange: () => ({ dispose() {} }) },
        { onFrame: frame => frames.push(frame) }, host, {}
    );
    await service.selectTerminalWorkspace(workspace);
    return { service, host, frames, subscriptions, writes, closes };
}

test('Theia: attach returns replay and keeps only the host disposer through shell exit', async () => {
    const { service, subscriptions, frames, writes } = await fixture();
    const snapshot = await service.attachTerminal('a', 4);
    const [current] = subscriptions;
    assert.deepEqual(snapshot, { terminal: { id: 'a' }, data: 'replay', offset: 10 });
    assert.equal(service.terminalSessions.get('a'), current.dispose);
    current.emit({ type: 'data', data: '!', offset: 11 });
    current.emit({ type: 'exit', exitCode: 7 });
    assert.equal(current.disposals, 0);
    await service.writeTerminal('a', 'input');
    assert.deepEqual(writes, [[resolve(workspace), 'a', 'input']]);
    current.emit({ type: 'closed' });
    assert.equal(current.disposals, 1);
    assert.equal(service.terminalSessions.size, 0);
    await assert.rejects(service.writeTerminal('a', 'late'), /not attached/);
    assert.deepEqual(frames, [
        { type: 'terminal', terminalId: 'a', event: 'data', data: '!', offset: 11 },
        { type: 'terminal', terminalId: 'a', event: 'exit', exitCode: 7 },
        { type: 'terminal', terminalId: 'a', event: 'closed' }
    ]);
});

test('Theia: reselecting a resolved path or rejecting a file preserves attachments until a workspace change', async () => {
    const { service, subscriptions, closes, writes } = await fixture();
    await service.attachTerminal('a');
    await service.attachTerminal('b');
    await service.selectTerminalWorkspace(`${workspace}/scripts/..`);
    await assert.rejects(service.selectTerminalWorkspace(filename), /workspace directory/);
    assert.deepEqual(subscriptions.map(s => s.disposals), [0, 0]);
    await service.writeTerminal('a', 'input');
    assert.deepEqual(writes, [[resolve(workspace), 'a', 'input']]);
    const next = resolve(workspace, 'scripts');
    await service.selectTerminalWorkspace(next);
    assert.deepEqual(subscriptions.map(s => s.disposals), [1, 1]);
    await assert.rejects(service.resizeTerminal('b', 80, 24), /not attached/);
    await service.attachTerminal('a');
    assert.equal(subscriptions[2].path, next);
    service.dispose();
    service.dispose();
    assert.deepEqual(subscriptions.map(s => s.disposals), [1, 1, 1]);
    assert.equal(service.terminalSessions.size, 0);
    assert.deepEqual(closes, []);
});

test('Theia: stale callbacks cannot forward frames or detach a replacement; explicit close releases once', async () => {
    const { service, subscriptions, frames, closes } = await fixture();
    await service.attachTerminal('a');
    await service.attachTerminal('a', 6);
    const [old, current] = subscriptions;
    assert.equal(old.disposals, 1);
    old.emit({ type: 'data', data: 'late', offset: 10 });
    old.emit({ type: 'closed' });
    assert.deepEqual(frames, []);
    assert.equal(service.terminalSessions.get('a'), current.dispose);
    await service.closeTerminal('a');
    assert.deepEqual(closes, [[resolve(workspace), 'a']]);
    assert.deepEqual(frames, [{ type: 'terminal', terminalId: 'a', event: 'closed' }]);
    assert.equal(current.disposals, 1);
    assert.equal(service.terminalSessions.size, 0);
});

test('Theia: close cleanup applies only to the subscription that initiated the close', async () => {
    const { service, host, subscriptions } = await fixture();
    await service.attachTerminal('a');
    let replacement;
    service.client.onFrame = frame => {
        if (frame.event === 'closed') replacement = service.attachTerminal('a');
    };
    await service.closeTerminal('a');
    await replacement;
    assert.equal(service.terminalSessions.get('a'), subscriptions[1].dispose);
    host.close = () => { throw new Error('Unknown terminal'); };
    await service.closeTerminal('a');
    assert.deepEqual(subscriptions.map(s => s.disposals), [1, 1]);
    assert.equal(service.terminalSessions.size, 0);
});
