import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { closeWorkspaceMcpConnections, createMcpExtension } from '@earendil-works/pi-coding-agent';
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing';

test('session shutdown preserves idle MCP connections; detach closes only the requested cwd', { timeout: 10000 }, async t => {
    const target = resolve('workspace');
    const other = resolve(target, 'nested');
    const opened = [];
    const closed = [];
    t.after(() => Promise.all([target, other].map(closeWorkspaceMcpConnections)));

    const extension = createMcpExtension({
        loadConfig: () => ({
            errors: [],
            servers: [{ name: 'fixture', config: { command: 'fixture', exposure: 'direct', timeout: 2 } }]
        }),
        createTransport(_entry, cwd) {
            const { client, server } = createInMemoryTransportPair();
            opened.push(cwd);
            server.onClose(() => closed.push(cwd));
            server.onMessage(({ id, method, params }) => {
                if (method === 'initialize') {
                    const result = {
                        protocolVersion: params.protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: { name: 'fixture', version: '1' }
                    };
                    void server.send({ jsonrpc: '2.0', id, result });
                } else if (method === 'tools/list') {
                    const tools = [{ name: 'probe', inputSchema: { type: 'object' } }];
                    void server.send({ jsonrpc: '2.0', id, result: { tools } });
                }
            });
            void server.start();
            return client;
        }
    });

    async function runSession(cwd) {
        const hooks = {};
        const tools = [];
        const notices = [];
        const ctx = { cwd, ui: { notify: message => notices.push(message) } };
        extension({
            on(name, handler) { hooks[name] = handler; },
            getMcpServers: () => [],
            registerToolRenderer() {},
            registerCommand() {},
            registerTool(tool) { tools.push(tool.name); }
        });
        await hooks.session_start({}, ctx);
        await hooks.before_agent_start({ systemPromptOptions: { sections: {} } }, ctx);
        await hooks.session_shutdown();
        assert.deepEqual(notices, []);
        assert.deepEqual(tools, ['mcp__fixture__probe']);
    }

    await runSession(target);
    await runSession(target);
    await runSession(other);
    assert.deepEqual(opened, [target, other]);
    assert.deepEqual(closed, []);

    await closeWorkspaceMcpConnections(target);
    assert.deepEqual(closed, [target]);
    await runSession(other);
    await runSession(target);
    assert.deepEqual(opened, [target, other, target]);
});
