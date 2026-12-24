import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { closeWorkspaceMcpConnections, createMcpExtension } from '@earendil-works/pi-coding-agent';
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing';

function createFixture(serverTools) {
    const opened = [];
    const closed = [];
    const expectedTools = Object.entries(serverTools).map(([name, tool]) => `mcp__${name}__${tool}`).sort();

    const extension = createMcpExtension({
        loadConfig: () => ({
            errors: [],
            servers: Object.keys(serverTools).map(name => ({
                name, config: { command: name, exposure: 'direct', timeout: 2 }
            }))
        }),
        createTransport({ name }, cwd) {
            const { client, server } = createInMemoryTransportPair();
            opened.push([cwd, name]);
            server.onClose(() => closed.push([cwd, name]));
            server.onMessage(({ id, method, params }) => {
                if (method === 'initialize') {
                    const result = {
                        protocolVersion: params.protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: { name, version: '1' }
                    };
                    void server.send({ jsonrpc: '2.0', id, result });
                } else if (method === 'tools/list') {
                    const tools = [{ name: serverTools[name], inputSchema: { type: 'object' } }];
                    void server.send({ jsonrpc: '2.0', id, result: { tools } });
                } else if (method === 'tools/call') {
                    const content = [{ type: 'text', text: `mcp__${name}__${params.name}` }];
                    void server.send({ jsonrpc: '2.0', id, result: { content } });
                }
            });
            void server.start();
            return client;
        }
    });

    async function openSession(cwd) {
        const hooks = {};
        const tools = [];
        const notices = [];
        const ctx = { cwd, ui: { notify: message => notices.push(message) } };
        extension({
            on(name, handler) { hooks[name] = handler; },
            getMcpServers: () => [],
            registerToolRenderer() {},
            registerCommand() {},
            registerTool(tool) { tools.push(tool); }
        });
        await hooks.session_start({}, ctx);
        await hooks.before_agent_start({ systemPromptOptions: { sections: {} } }, ctx);
        assert.deepEqual(notices, []);
        assert.deepEqual(tools.map(tool => tool.name).sort(), expectedTools);
        for (const tool of tools) assert.equal(tool.exposure, 'direct');
        return {
            tools,
            async shutdown() {
                await hooks.session_shutdown();
                assert.deepEqual(notices, []);
            }
        };
    }

    return { openSession, opened, closed };
}

test('session shutdown preserves idle MCP connections; detach closes only the requested cwd', { timeout: 10000 }, async t => {
    const target = resolve('workspace');
    const other = resolve(target, 'nested');
    const { openSession, opened, closed } = createFixture({ fixture: 'probe' });
    t.after(() => Promise.all([target, other].map(closeWorkspaceMcpConnections)));

    async function runSession(cwd) {
        const session = await openSession(cwd);
        await session.shutdown();
    }

    await runSession(target);
    await runSession(target);
    await runSession(other);
    assert.deepEqual(opened, [[target, 'fixture'], [other, 'fixture']]);
    assert.deepEqual(closed, []);

    await closeWorkspaceMcpConnections(target);
    assert.deepEqual(closed, [[target, 'fixture']]);
    await runSession(other);
    await runSession(target);
    assert.deepEqual(opened, [[target, 'fixture'], [other, 'fixture'], [target, 'fixture']]);
});

test('seven concurrent sessions share Playwright and Exa stdio connections until workspace detach', { timeout: 10000 }, async t => {
    const cwd = resolve('concurrent-workspace');
    const { openSession, opened, closed } = createFixture({ playwright: 'browser_snapshot', exa: 'web_search_exa' });
    const expected = [[cwd, 'exa'], [cwd, 'playwright']];
    t.after(() => closeWorkspaceMcpConnections(cwd));

    const [first, ...remaining] = await Promise.all(Array.from({ length: 7 }, () => openSession(cwd)));
    assert.deepEqual(opened.toSorted(), expected);
    assert.deepEqual(closed, []);

    await first.shutdown();
    assert.deepEqual(closed, []);
    await Promise.all(remaining.flatMap(session => session.tools.map(async tool => {
        const result = await tool.execute('probe', {});
        assert.deepEqual(result.content, [{ type: 'text', text: tool.name }]);
    })));

    await Promise.all(remaining.map(session => session.shutdown()));
    assert.deepEqual(opened.toSorted(), expected);
    assert.deepEqual(closed, []);
    await closeWorkspaceMcpConnections(cwd);
    assert.deepEqual(closed.toSorted(), expected);
});
