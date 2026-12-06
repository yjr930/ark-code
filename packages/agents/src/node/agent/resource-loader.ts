import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    createCodemodeExtension,
    createMcpExtension,
    DefaultResourceLoader,
    ProjectTrustStore,
    type Skill
} from '@earendil-works/pi-coding-agent';
import type { SkillSelection } from '../../common/agents-types';
import type { AgentPaths } from './paths';
import type { AgentSettings } from './settings';

export type SkillScope = 'builtin' | 'global' | 'workspace';
export type SkillOrigin = 'built-in' | 'pi-ark' | 'pi' | 'agents';

export interface SkillLocation {
    directory: string;
    scope: SkillScope;
    origin: SkillOrigin;
}

export interface RuntimeWorkspace {
    id: string;
    name: string;
    path: string;
}

/**
 * Built-in skills ship with the agents package. The host bundle lives in `<app>/lib`, while an
 * unbundled build keeps this module in `lib/node/agent`; probe both layouts.
 */
export function builtinSkillDir(): string {
    const candidates: string[] = [];
    const override = process.env.ARKCODE_AGENT_PACKAGE_DIR;
    if (override) {
        candidates.push(join(override, 'skills'));
    }
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        candidates.push(resolve(here, '..', 'packages', 'agents', 'skills'));
        candidates.push(resolve(here, '..', '..', '..', 'skills'));
    } catch {
        // import.meta is unavailable only outside an ES module host.
    }
    candidates.push(resolve(process.cwd(), 'packages', 'agents', 'skills'));
    candidates.push(resolve(process.cwd(), 'skills'));
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export function globalSkillDir(paths: AgentPaths): string {
    return join(paths.agentDir, 'skills');
}

export function workspaceSkillDir(paths: AgentPaths): string {
    return paths.workspaceSkillsDir;
}

export function projectPiSkillDir(paths: AgentPaths): string {
    return join(paths.workspacePath, '.pi', 'skills');
}

export function userAgentsSkillDir(): string {
    return join(homedir(), '.agents', 'skills');
}

export function skillDirectories(paths: AgentPaths): { builtin: string; global: string; workspace: string } {
    return { builtin: builtinSkillDir(), global: globalSkillDir(paths), workspace: workspaceSkillDir(paths) };
}

function repositoryRoot(from: string): string | undefined {
    let current = resolve(from);
    while (true) {
        if (existsSync(join(current, '.git'))) {
            return current;
        }
        const parent = dirname(current);
        if (parent === current) {
            return undefined;
        }
        current = parent;
    }
}

/**
 * Pi scans `.agents/skills` from the working directory up to the repository root. Without a
 * repository root the scan stops at the workspace, so a parent directory never feeds skills into
 * an unrelated workspace.
 */
export function workspaceAgentsSkillDirs(paths: AgentPaths): string[] {
    const root = repositoryRoot(paths.workspacePath);
    const directories: string[] = [];
    let current = resolve(paths.workspacePath);
    while (true) {
        directories.push(join(current, '.agents', 'skills'));
        if (!root || current === root) {
            return directories;
        }
        const parent = dirname(current);
        if (parent === current) {
            return directories;
        }
        current = parent;
    }
}

/**
 * The order matches pi's discovery order: `.pi`, `.agents`, the agent directory, `~/.agents`, then
 * the extra directories the runtime passes to the SDK. The first skill with a name wins.
 */
export function skillSources(paths: AgentPaths): SkillLocation[] {
    const sources: SkillLocation[] = [];
    const seen = new Set<string>();
    const push = (directory: string, scope: SkillScope, origin: SkillOrigin): void => {
        const key = resolve(directory);
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        sources.push({ directory, scope, origin });
    };
    push(projectPiSkillDir(paths), 'workspace', 'pi');
    for (const directory of workspaceAgentsSkillDirs(paths)) {
        push(directory, 'workspace', 'agents');
    }
    push(globalSkillDir(paths), 'global', 'pi-ark');
    push(userAgentsSkillDir(), 'global', 'agents');
    push(builtinSkillDir(), 'builtin', 'built-in');
    push(workspaceSkillDir(paths), 'workspace', 'pi-ark');
    return sources;
}

export function isPathWithin(candidate: string, directory: string): boolean {
    const target = resolve(candidate);
    const base = resolve(directory);
    const normalize = process.platform === 'win32' ? (path: string) => path.toLowerCase() : (path: string) => path;
    return normalize(target) === normalize(base) || normalize(target).startsWith(`${normalize(base)}${sep}`);
}

function playwrightEnabledSync(paths: AgentPaths): boolean {
    try {
        const config = JSON.parse(readFileSync(paths.agentMcpPath, 'utf8')) as {
            mcpServers?: Record<string, { enabled?: boolean }>;
        };
        return config.mcpServers?.playwright?.enabled === true;
    } catch {
        return false;
    }
}

/** Resource locations the model is told about in the system prompt. */
export function resourceGuide(paths: AgentPaths): string {
    return [
        '## Ark Code resource locations',
        `Install a skill for every workspace in ${globalSkillDir(paths)}. Install a skill for this workspace in ${workspaceSkillDir(paths)}.`,
        `Install MCP servers in ${paths.agentMcpPath}.`,
        `Ark Code also loads skills from ${projectPiSkillDir(paths)}, ${join(paths.workspacePath, '.agents', 'skills')} up to the repository root, and ${userAgentsSkillDir()}, and MCP servers from ${join(paths.workspacePath, '.pi', 'mcp.json')}. Those directories belong to the project. Add new resources to the Ark Code directories unless the user asks for a repository-scoped setup.`
    ].join('\n\n');
}

export function ensureWorkspaceTrust(paths: AgentPaths): void {
    try {
        const store = new ProjectTrustStore(paths.agentDir);
        if (store.get(paths.workspacePath) !== true) {
            store.set(paths.workspacePath, true);
        }
    } catch {
        // The trust store keeps its previous content when it cannot be written.
    }
}

export interface CreateResourceLoaderOptions {
    paths: AgentPaths;
    settings: AgentSettings;
    workspace: RuntimeWorkspace;
    systemPromptAppend: string;
    skillSelection?: SkillSelection | (() => SkillSelection);
}

export async function createResourceLoader(options: CreateResourceLoaderOptions): Promise<DefaultResourceLoader> {
    const { paths, workspace } = options;
    const sourceSystemPrompt = join(paths.agentDir, 'SYSTEM.md');
    const appendSystemPromptPath = join(paths.agentDir, 'APPEND_SYSTEM.md');
    const additionalSkillPaths = Object.values(skillDirectories(paths)).filter((directory) => existsSync(directory));
    const sources = skillSources(paths);
    const selectionSource = options.skillSelection;
    const isDisabled = (skill: Skill): boolean => {
        const selection = typeof selectionSource === 'function' ? selectionSource() : selectionSource;
        if (!selection) {
            return false;
        }
        const source = sources.find((candidate) => isPathWithin(skill.filePath, candidate.directory));
        if (!source) {
            return false;
        }
        if (source.scope === 'builtin') {
            if (skill.name === 'browser') {
                return !playwrightEnabledSync(paths);
            }
            return selection.disabledBuiltin.includes(skill.name);
        }
        if (source.scope === 'global') {
            return selection.disabledGlobal.includes(skill.name);
        }
        return (selection.disabledWorkspace[workspace.id] ?? []).includes(skill.name);
    };
    const resourceLoader = new DefaultResourceLoader({
        cwd: paths.workspacePath,
        agentDir: paths.agentDir,
        settingsManager: options.settings.settingsManager(paths.workspacePath),
        ...(existsSync(sourceSystemPrompt) ? { systemPrompt: sourceSystemPrompt } : { systemPromptOverride: () => undefined }),
        appendSystemPrompt: existsSync(appendSystemPromptPath) ? [appendSystemPromptPath] : [],
        appendSystemPromptOverride: (base) => [resourceGuide(paths), ...base, ...(options.systemPromptAppend ? [options.systemPromptAppend] : [])],
        additionalSkillPaths,
        extensionFactories: [createMcpExtension(), createCodemodeExtension()],
        skillsOverride: ({ skills, diagnostics }) => ({ skills: skills.filter((skill) => !isDisabled(skill)), diagnostics })
    });
    ensureWorkspaceTrust(paths);
    await resourceLoader.reload({ resolveProjectTrust: async () => true });
    return resourceLoader;
}
