import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { McpServersResponse, McpServerSource, McpServerState, McpServerView } from '../../common/agents-types';
import type { AgentPaths } from './paths';
import { writeFileAtomic } from './paths';

const PLAYWRIGHT_SERVER = 'playwright';
const EXA_SERVER = 'exa';
const BUILTIN_SERVERS = new Set([PLAYWRIGHT_SERVER, EXA_SERVER]);
const PLAYWRIGHT_MCP_PACKAGE = '@playwright/mcp@0.0.85';
const ADVANCED_CAPABILITIES = '--caps=config,network,storage,devtools,vision';
const PLAYWRIGHT_BROWSER_ARGS = ['--browser=chromium', '--headless'];

const EXA_DESCRIPTION =
    'Web search and page content fetching (Exa). Use for current technical docs, papers and news. web_search_exa requires query and objective: objective names the documents that should rank first and the facts to extract. web_fetch_exa takes urls.';
const PLAYWRIGHT_DESCRIPTION = 'Browser automation for web pages';

interface McpServerConfigFile {
    command?: string;
    args?: string[];
    url?: string;
    type?: string;
    headers?: Record<string, string>;
    enabled?: boolean;
    exposure?: string;
    description?: string;
    [key: string]: unknown;
}

interface McpConfigFile {
    mcpServers?: Record<string, McpServerConfigFile>;
    autoEnableCodemode?: boolean;
}

export interface LoadedMcpServer {
    name: string;
    config: McpServerConfigFile;
    source: McpServerSource;
    scope: 'global' | 'project';
    configPath: string;
}

function defaultConfig(): McpConfigFile {
    return {
        mcpServers: {
            [PLAYWRIGHT_SERVER]: {
                command: 'npx',
                args: [PLAYWRIGHT_MCP_PACKAGE, ...PLAYWRIGHT_BROWSER_ARGS, ADVANCED_CAPABILITIES],
                enabled: false,
                exposure: 'codemode',
                description: PLAYWRIGHT_DESCRIPTION
            },
            [EXA_SERVER]: {
                url: 'https://mcp.exa.ai/mcp',
                enabled: true,
                exposure: 'codemode',
                description: EXA_DESCRIPTION
            }
        }
    };
}

async function readConfig(path: string): Promise<McpConfigFile> {
    try {
        const parsed = JSON.parse(await readFile(path, 'utf8')) as McpConfigFile;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {};
        }
        return parsed;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
            return {};
        }
        throw error;
    }
}

/** Create the default global `mcp.json` once, so the settings panel lists exa and playwright. */
export async function ensureDefaultMcpConfig(paths: AgentPaths): Promise<void> {
    if (existsSync(paths.agentMcpPath)) {
        return;
    }
    await writeFileAtomic(paths.agentMcpPath, `${JSON.stringify(defaultConfig(), null, 2)}\n`, 0o600);
}

function projectConfigPath(paths: AgentPaths): string {
    return join(paths.workspacePath, '.pi', 'mcp.json');
}

/**
 * Global entries with project entries applied. A project entry without a command, URL, or type only
 * overrides `enabled`, `exposure`, and `toolExposure` of the global server with the same name.
 */
export async function loadMcpServers(paths: AgentPaths): Promise<{ servers: LoadedMcpServer[]; errors: string[]; projectPath: string }> {
    const globalConfig = await readConfig(paths.agentMcpPath);
    const projectPath = projectConfigPath(paths);
    const projectConfig = await readConfig(projectPath);
    const servers = new Map<string, LoadedMcpServer>();
    for (const [name, config] of Object.entries(globalConfig.mcpServers ?? {})) {
        servers.set(name, {
            name,
            config: { ...config },
            source: BUILTIN_SERVERS.has(name) ? 'built-in' : 'user',
            scope: 'global',
            configPath: paths.agentMcpPath
        });
    }
    for (const [name, projectEntry] of Object.entries(projectConfig.mcpServers ?? {})) {
        const globalEntry = servers.get(name);
        if (globalEntry && projectEntry.command === undefined && projectEntry.url === undefined && projectEntry.type === undefined) {
            servers.set(name, {
                name,
                config: {
                    ...globalEntry.config,
                    enabled: projectEntry.enabled ?? globalEntry.config.enabled,
                    exposure: projectEntry.exposure ?? globalEntry.config.exposure
                },
                source: globalEntry.source,
                scope: 'project',
                configPath: projectPath
            });
            continue;
        }
        servers.set(name, { name, config: { ...projectEntry }, source: 'project', scope: 'project', configPath: projectPath });
    }
    return { servers: [...servers.values()], errors: [], projectPath };
}

function transportOf(config: McpServerConfigFile): string {
    if (config.command) {
        return 'stdio';
    }
    if (config.url) {
        return config.type === 'sse' ? 'sse' : 'http';
    }
    return 'unknown';
}

function isAdvanced(config: McpServerConfigFile): boolean {
    return Array.isArray(config.args) && config.args.some((argument) => argument.startsWith('--caps='));
}

function viewOf(server: LoadedMcpServer): McpServerView {
    const enabled = server.config.enabled !== false;
    const diagnostics: string[] = [];
    const transport = transportOf(server.config);
    if (transport === 'unknown') {
        diagnostics.push('Entry has no command or url.');
    }
    const state: McpServerState = !enabled ? 'disabled' : 'starting';
    return {
        name: server.name,
        source: server.source,
        advanced: isAdvanced(server.config),
        enabled,
        exposure: server.config.exposure ?? 'codemode',
        transport,
        state,
        tools: [],
        diagnostics
    };
}

export async function listMcpServers(paths: AgentPaths): Promise<McpServersResponse> {
    await ensureDefaultMcpConfig(paths);
    const loaded = await loadMcpServers(paths);
    return { servers: loaded.servers.map(viewOf).sort((left, right) => left.name.localeCompare(right.name)), errors: loaded.errors };
}

/** Enable or disable one server in the `mcp.json` that defines it. */
export async function setMcpEnabled(paths: AgentPaths, name: string, enabled: boolean): Promise<void> {
    await ensureDefaultMcpConfig(paths);
    const loaded = await loadMcpServers(paths);
    const server = loaded.servers.find((candidate) => candidate.name === name);
    if (!server) {
        throw new Error('Unknown MCP server');
    }
    const target = server.scope === 'project' ? loaded.projectPath : paths.agentMcpPath;
    const config = await readConfig(target);
    const servers = { ...(config.mcpServers ?? {}) };
    const entry = servers[name];
    if (entry) {
        servers[name] = { ...entry, enabled };
    } else {
        servers[name] = { enabled };
    }
    await writeFileAtomic(target, `${JSON.stringify({ ...config, mcpServers: servers }, null, 2)}\n`, 0o600);
}
