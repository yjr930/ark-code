import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Extension, LoadExtensionsResult, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ExtensionsResponse, ExtensionView } from '../../common/agents-types';
import type { AgentPaths } from './paths';
import { isPathWithin } from './resource-loader';

export interface ExtensionDirectoryEntry {
    name: string;
    path: string;
    entries: string[];
}

export interface ExtensionsSource {
    getExtensions(): LoadExtensionsResult;
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

function packageEntries(directory: string): string[] {
    try {
        const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
            pi?: { extensions?: unknown };
        };
        const declared = Array.isArray(manifest.pi?.extensions)
            ? manifest.pi.extensions.filter((entry): entry is string => typeof entry === 'string')
            : [];
        return declared.map((entry) => resolve(directory, entry)).filter((entry) => isFile(entry));
    } catch {
        return [];
    }
}

export function scanExtensionEntries(paths: AgentPaths): ExtensionDirectoryEntry[] {
    const directory = paths.agentExtensionsDir;
    if (!existsSync(directory)) {
        return [];
    }
    let names: string[];
    try {
        names = readdirSync(directory).sort();
    } catch {
        return [];
    }
    const entries: ExtensionDirectoryEntry[] = [];
    for (const name of names) {
        if (name.startsWith('.')) {
            continue;
        }
        const path = join(directory, name);
        if (isFile(path)) {
            if (!name.endsWith('.ts') && !name.endsWith('.js')) {
                continue;
            }
            entries.push({ name: name.replace(/\.(ts|js)$/, ''), path, entries: [resolve(path)] });
            continue;
        }
        if (!isDirectory(path)) {
            continue;
        }
        const declared = packageEntries(path);
        if (declared.length > 0) {
            entries.push({ name, path, entries: declared });
            continue;
        }
        const index = ['index.ts', 'index.js'].map((file) => join(path, file)).find((candidate) => isFile(candidate));
        if (index) {
            entries.push({ name, path, entries: [resolve(index)] });
        }
    }
    return entries;
}

function belongsToEntry(entry: ExtensionDirectoryEntry, path: string): boolean {
    if (entry.entries.includes(resolve(path))) {
        return true;
    }
    return isDirectory(entry.path) && isPathWithin(path, entry.path);
}

function isDeclarable(definition: ToolDefinition): boolean {
    const exposure = definition.exposure ?? 'direct';
    return exposure === 'direct' || exposure === 'model-only';
}

function isActiveTool(definition: ToolDefinition): boolean {
    return isDeclarable(definition) && definition.defaultActive !== false;
}

function matchesExtension(entry: ExtensionDirectoryEntry, extension: Extension): boolean {
    return entry.entries.includes(resolve(extension.resolvedPath));
}

/** Tool names that user extensions add to the session's active tool set. */
export function extensionToolNames(loader: ExtensionsSource): string[] {
    const names = new Set<string>();
    for (const extension of loader.getExtensions().extensions) {
        if (extension.path.startsWith('<inline:') || extension.path.startsWith('builtin:')) {
            continue;
        }
        for (const [name, tool] of extension.tools) {
            if (isActiveTool(tool.definition)) {
                names.add(name);
            }
        }
    }
    return [...names];
}

function viewFor(entry: ExtensionDirectoryEntry, result: LoadExtensionsResult): ExtensionView {
    const extensions = result.extensions.filter((extension) => matchesExtension(entry, extension));
    const diagnostics = [
        ...result.errors
            .filter((error) => !error.path.startsWith('<') && belongsToEntry(entry, error.path))
            .map((error) => error.error),
        ...(result.warnings ?? [])
            .filter((warning) => !warning.path.startsWith('<') && belongsToEntry(entry, warning.path))
            .map((warning) => warning.warning)
    ];
    const tools = new Map<string, { name: string; active: boolean }>();
    for (const extension of extensions) {
        for (const [name, tool] of extension.tools) {
            tools.set(name, { name, active: isActiveTool(tool.definition) });
        }
    }
    const commands = new Map<string, { name: string; description?: string }>();
    for (const extension of extensions) {
        for (const command of extension.commands.values()) {
            commands.set(command.name, { name: command.name, ...(command.description ? { description: command.description } : {}) });
        }
    }
    return {
        name: entry.name,
        path: entry.path,
        entry: entry.entries[0] ?? entry.path,
        status: extensions.length > 0 ? 'loaded' : 'failed',
        tools: [...tools.values()],
        commands: [...commands.values()],
        diagnostics: diagnostics.length > 0 ? diagnostics : extensions.length > 0 ? [] : ['Entry point was not loaded.']
    };
}

/** Lists user extensions from `<home>/pi-agent/extensions` and the load result of one workspace. */
export class ExtensionService {
    constructor(
        private readonly paths: AgentPaths,
        private readonly createLoader: () => Promise<ExtensionsSource>,
        private readonly reloadSessions: () => Promise<number>
    ) {}

    async list(): Promise<ExtensionsResponse> {
        const directory = this.paths.agentExtensionsDir;
        const entries = scanExtensionEntries(this.paths);
        const loader = await this.createLoader();
        const result = loader.getExtensions();
        const diagnostics = [
            ...result.errors
                .filter((error) => !error.path.startsWith('<') && !entries.some((entry) => belongsToEntry(entry, error.path)))
                .map((error) => ({ path: error.path, message: error.error })),
            ...(result.warnings ?? [])
                .filter((warning) => !warning.path.startsWith('<') && !entries.some((entry) => belongsToEntry(entry, warning.path)))
                .map((warning) => ({ path: warning.path, message: warning.warning }))
        ];
        return { directory, extensions: entries.map((entry) => viewFor(entry, result)), diagnostics };
    }

    reloadIdleSessions(): Promise<number> {
        return this.reloadSessions();
    }
}
