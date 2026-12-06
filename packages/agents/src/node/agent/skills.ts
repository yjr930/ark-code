import { existsSync, readFileSync } from 'node:fs';
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent';
import type { SkillSelection, SkillsResponse, SkillView } from '../../common/agents-types';
import type { AgentPaths } from './paths';
import { skillSources, type SkillLocation } from './resource-loader';

interface ScannedSkill {
    name: string;
    description: string;
    scope: SkillView['scope'];
    source: SkillView['source'];
    origin: SkillView['origin'];
    location: string;
    explicitOnly: boolean;
    filePath: string;
}

interface ScanResult {
    builtin: ScannedSkill[];
    global: ScannedSkill[];
    workspace: ScannedSkill[];
    diagnostics: Array<{ path: string; message: string }>;
}

function scanWorkspace(paths: AgentPaths): ScanResult {
    const result: ScanResult = { builtin: [], global: [], workspace: [], diagnostics: [] };
    const winners = new Map<string, string>();
    const add = (source: SkillLocation): void => {
        if (!existsSync(source.directory)) {
            return;
        }
        const loaded = loadSkillsFromDir({ dir: source.directory, source: source.scope === 'builtin' ? 'builtin' : 'user' });
        for (const diagnostic of loaded.diagnostics) {
            result.diagnostics.push({ path: diagnostic.path || source.directory, message: diagnostic.message });
        }
        for (const skill of loaded.skills) {
            const winner = winners.get(skill.name);
            if (winner) {
                result.diagnostics.push({
                    path: skill.filePath,
                    message: `Skill name "${skill.name}" is already defined at ${winner}; the first skill is used.`
                });
                continue;
            }
            winners.set(skill.name, skill.filePath);
            result[source.scope].push({
                name: skill.name,
                description: skill.description,
                scope: source.scope,
                source: source.scope === 'builtin' ? 'built-in' : 'managed',
                origin: source.origin,
                location: skill.baseDir,
                explicitOnly: skill.disableModelInvocation,
                filePath: skill.filePath
            });
        }
    };
    for (const source of skillSources(paths)) {
        add(source);
    }
    return result;
}

function toViews(skills: ScannedSkill[], disabled: string[]): SkillView[] {
    const disabledNames = new Set(disabled);
    return skills.map(({ filePath: _filePath, ...skill }) => ({ ...skill, enabled: !disabledNames.has(skill.name) }));
}

function playwrightEnabled(paths: AgentPaths): boolean {
    try {
        const config = JSON.parse(readFileSync(paths.agentMcpPath, 'utf8')) as {
            mcpServers?: Record<string, { enabled?: boolean }>;
        };
        return config.mcpServers?.playwright?.enabled === true;
    } catch {
        return false;
    }
}

function unique(values: string[]): string[] {
    return [...new Set(values)];
}

/** Skill inventory and per-scope enable state, backed by `<home>/settings.json`. */
export class SkillService {
    constructor(
        private readonly paths: AgentPaths,
        private readonly loadSelection: () => Promise<SkillSelection>,
        private readonly saveSelection: (selection: SkillSelection) => Promise<SkillSelection>,
        private readonly reloadSessions: () => Promise<number>,
        private readonly workspaceId: string
    ) {}

    async list(selection?: SkillSelection): Promise<SkillsResponse> {
        const active = selection ?? (await this.loadSelection());
        const scan = scanWorkspace(this.paths);
        const browserEnabled = playwrightEnabled(this.paths);
        return {
            builtin: toViews(scan.builtin, active.disabledBuiltin).map((skill) =>
                skill.name === 'browser' ? { ...skill, enabled: browserEnabled } : skill
            ),
            global: toViews(scan.global, active.disabledGlobal),
            workspace: toViews(scan.workspace, active.disabledWorkspace[this.workspaceId] ?? []),
            diagnostics: scan.diagnostics,
            selection: active,
            workspaceId: this.workspaceId
        };
    }

    async save(input: SkillSelection): Promise<{ selection: SkillSelection; reloaded: number }> {
        const parsed = validateSkillSelection(input);
        const existing = await this.loadSelection();
        const builtinGlobal = scanWorkspace(this.paths);
        const workspaceNames = new Set(scanWorkspace(this.paths).workspace.map((skill) => skill.name));
        const requestedWorkspaces = { ...existing.disabledWorkspace, ...parsed.disabledWorkspace };
        const disabledWorkspace: Record<string, string[]> = {};
        for (const [workspaceId, names] of Object.entries(requestedWorkspaces)) {
            disabledWorkspace[workspaceId] =
                workspaceId === this.workspaceId ? unique(names.filter((name) => workspaceNames.has(name))) : unique(names);
        }
        const selection: SkillSelection = {
            disabledBuiltin: unique(parsed.disabledBuiltin.filter((name) => name !== 'browser' && builtinGlobal.builtin.some((skill) => skill.name === name))),
            disabledGlobal: unique(parsed.disabledGlobal.filter((name) => builtinGlobal.global.some((skill) => skill.name === name))),
            disabledWorkspace
        };
        const saved = await this.saveSelection(selection);
        const reloaded = await this.reloadSessions();
        return { selection: saved, reloaded };
    }

    reloadIdleSessions(): Promise<number> {
        return this.reloadSessions();
    }
}

function validateSkillNames(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new Error(`${field} must be an array of skill names`);
    }
    return unique(value);
}

export function validateSkillSelection(input: unknown): SkillSelection {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new Error('Invalid skill selection');
    }
    const raw = input as Record<string, unknown>;
    if (typeof raw.disabledWorkspace !== 'object' || raw.disabledWorkspace === null || Array.isArray(raw.disabledWorkspace)) {
        throw new Error('disabledWorkspace must map workspace ids to skill names');
    }
    const disabledWorkspace: Record<string, string[]> = {};
    for (const [workspaceId, names] of Object.entries(raw.disabledWorkspace as Record<string, unknown>)) {
        disabledWorkspace[workspaceId] = validateSkillNames(names, `disabledWorkspace.${workspaceId}`);
    }
    return {
        disabledBuiltin: validateSkillNames(raw.disabledBuiltin, 'disabledBuiltin'),
        disabledGlobal: validateSkillNames(raw.disabledGlobal, 'disabledGlobal'),
        disabledWorkspace
    };
}
