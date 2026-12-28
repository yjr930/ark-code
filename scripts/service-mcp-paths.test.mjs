import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// config.js resolves the agent directory at import time. Keep the fixture local to this test process.
const now = new Date().toISOString();
const day = join(fileURLToPath(new URL('../../.onetime/', import.meta.url)), now.slice(0, 10));
await mkdir(day, { recursive: true });
const home = await mkdtemp(join(day, `${now.slice(11, 19).replaceAll(':', '')}-service-mcp-`));
process.env.ARKCODE_HOME = home;
process.env.ARKCODE_AGENT_DIR = '';
process.env.ARKCODE_NODE_PATH = process.execPath;
const { piArkAgentDir } = await import('../packages/agent-service/dist/config.js');
assert.equal(piArkAgentDir, join(home, 'pi-agent'));
const { McpService } = await import('../packages/agent-service/dist/mcp.js');
await mkdir(piArkAgentDir, { recursive: true });
const configPath = join(piArkAgentDir, 'mcp.json');
const proxy = fileURLToPath(new URL('../packages/agent-service/dist/agent-tools/exa-proxy.js', import.meta.url));
const other = { command: 'node', args: ['/old/apps/server/dist/agent-tools/exa-proxy.js'] };
const settings = {
    description: 'Operator search', enabled: false, exposure: 'direct', timeout: 1200,
    toolExposure: { web_search_exa: 'codemode' }, env: { EXA_API_KEY: 'fixture-key', EXTRA: 'value' }
};

async function checkEntry(exa, expected = exa) {
    const config = { mcpServers: { exa, other } };
    const original = JSON.stringify(config);
    await writeFile(configPath, original);
    await new McpService().ensureConfig();
    const saved = await readFile(configPath, 'utf8');
    assert.deepEqual(JSON.parse(saved), { mcpServers: { exa: expected, other } });
    if (exa === expected) assert.equal(saved, original, 'unchanged configuration should keep its formatting');
}

for (const layout of ['apps/server', 'packages/agent-service', 'releases/agent-service/0.7.0', 'releases/agent-service/0.8.1-dev.12']) {
    const script = `${layout}/dist/agent-tools/exa-proxy.js`;
    test(`repoint a POSIX ${layout} launcher and keep trailing arguments`, async () => {
        const extra = ['--profile', 'search profile'];
        await checkEntry(
            { ...settings, command: '/old/bin/node', args: [`/old/${script}`, ...extra] },
            { ...settings, command: process.execPath, args: [proxy, ...extra] }
        );
    });
    test(`repoint a Windows ${layout} launcher`, async () => {
        await checkEntry(
            { ...settings, command: 'D:\\Old Node\\node.exe', args: [`D:\\Old Ark\\${script.replaceAll('/', '\\')}`] },
            { ...settings, command: process.execPath, args: [proxy] }
        );
    });
}

test('normalize a stale Node command even when the proxy is current, then skip further writes', async () => {
    const current = { ...settings, command: process.execPath, args: [proxy] };
    await checkEntry({ ...current, command: 'node' }, current);
    await checkEntry(current);
});

test('repoint entries saved with a legacy Electron launcher', async () => {
    const electron = '/Applications/Ark Code.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper';
    await checkEntry(
        { ...settings, command: electron, args: ['/old/releases/agent-service/0.8.1-dev.22/dist/agent-tools/exa-proxy.js', '--profile', 'search'] },
        { ...settings, command: process.execPath, args: [proxy, '--profile', 'search'] }
    );
    await checkEntry(
        { ...settings, command: '/opt/Ark Code/Ark Code.exe', args: ['D:\\old\\releases\\agent-service\\0.8.1-dev.22\\dist\\agent-tools\\exa-proxy.js'] },
        { ...settings, command: process.execPath, args: [proxy] }
    );
});

test('repoint a legacy Electron launcher for the playwright CLI', async () => {
    const electron = '/Applications/Ark Code.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper';
    const legacyCli = '/old/releases/agent-service/0.8.3/node_modules/@playwright/mcp/cli.js';
    const playwright = {
        command: electron,
        args: [legacyCli, '--browser=chromium', '--headless'],
        enabled: true,
        exposure: 'codemode'
    };
    const exa = { ...settings, command: process.execPath, args: [proxy] };
    await writeFile(configPath, JSON.stringify({ mcpServers: { playwright, exa } }));
    await new McpService().ensureConfig();
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved.mcpServers.playwright.command, process.execPath);
    assert.match(saved.mcpServers.playwright.args[0], /[\\/]@playwright[\\/]mcp[\\/]cli\.js$/);
    assert.deepEqual(saved.mcpServers.playwright.args.slice(1), ['--browser=chromium', '--headless']);
    assert.deepEqual(saved.mcpServers.exa, exa);
});

test('leave custom commands, lookalike paths, and unrelated launchers unchanged', async () => {
    const description = 'Web search and page content fetching (Exa). Earlier description.';
    for (const command of ['/custom/mynode', 'wrapper.exe', 'npx']) {
        await checkEntry({ command, args: other.args, description });
    }
    for (const directory of ['myapps/server', 'custom-packages/agent-service', 'releases/agent-service/custom',
        'releases/agent-service/0.7.0/other', 'releases/other/0.7.0', 'agent-service']) {
        await checkEntry({ command: 'node', args: [`/old/${directory}/dist/agent-tools/exa-proxy.js`], description });
    }
    await checkEntry({ command: 'node', args: [`${other.args[0]}.bak`], description });
    await checkEntry({ command: 'node', args: ['/custom/wrapper.js', proxy], description });
    await checkEntry({ command: 'node', args: [`--require=${other.args[0]}`, '/custom/wrapper.js'], description });
    await checkEntry({ command: 'wrapper', args: [proxy], description });
});
