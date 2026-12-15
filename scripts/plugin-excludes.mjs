/**
 * Shared helpers for the `theiaPluginsExcludeIds` list in `package.json`.
 *
 * The build step, snapshot creation, and instance start all read the same exclude list, so the
 * matching rules live in this module. Excluded plugin directories are moved to the recycle
 * directory instead of being deleted.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** Reads the exclude ids from package.json; missing or invalid input yields an empty list. */
export function readPluginExcludeIds(packageJsonPath) {
    let packageJson;
    try {
        packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    } catch {
        return [];
    }
    if (!packageJson || !Array.isArray(packageJson.theiaPluginsExcludeIds)) return [];
    return packageJson.theiaPluginsExcludeIds
        .filter(id => typeof id === 'string')
        .map(id => id.trim())
        .filter(id => id.length > 0);
}

/** Reads publisher.name from a package.json; returns undefined when it is unavailable. */
function readExtensionId(packageJsonPath) {
    try {
        const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
        if (typeof packageJson?.publisher !== 'string' || typeof packageJson?.name !== 'string') {
            return undefined;
        }
        return `${packageJson.publisher}.${packageJson.name}`;
    } catch {
        return undefined;
    }
}

/** Returns the sorted directory names under pluginsRoot that match an exclude id. */
export function excludedPluginDirectories(pluginsRoot, excludeIds) {
    const normalizedIds = new Set(
        (excludeIds ?? [])
            .filter(id => typeof id === 'string')
            .map(id => id.trim().toLowerCase())
            .filter(id => id.length > 0),
    );
    if (normalizedIds.size === 0) return [];

    let entries;
    try {
        entries = readdirSync(pluginsRoot, { withFileTypes: true });
    } catch {
        return [];
    }

    const matched = [];
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const directoryPath = join(pluginsRoot, entry.name);
        if (normalizedIds.has(entry.name.toLowerCase())) {
            matched.push(entry.name);
            continue;
        }
        const extensionId =
            readExtensionId(join(directoryPath, 'extension', 'package.json')) ??
            readExtensionId(join(directoryPath, 'package.json'));
        if (extensionId && normalizedIds.has(extensionId.toLowerCase())) {
            matched.push(entry.name);
        }
    }
    return matched.sort();
}

/** Returns a destination path that does not exist yet, appending a numeric suffix when needed. */
function uniqueDestination(basePath) {
    if (!existsSync(basePath)) return basePath;
    let suffix = 2;
    while (existsSync(`${basePath}-${suffix}`)) suffix += 1;
    return `${basePath}-${suffix}`;
}

/** Moves one plugin directory to the recycle destination, copying across devices when needed. */
function moveDirectory(from, to) {
    try {
        renameSync(from, to);
    } catch (error) {
        if (error?.code !== 'EXDEV') throw error;
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true, force: true });
    }
}

/**
 * Moves every excluded plugin directory under pluginsRoot to a timestamped directory under
 * recycleRoot. Returns the exclude ids and the moved directories.
 */
export function pruneExcludedPlugins({ pluginsRoot, packageJsonPath, recycleRoot }) {
    const excludeIds = readPluginExcludeIds(packageJsonPath);
    const directories = excludedPluginDirectories(pluginsRoot, excludeIds);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const recycleBase = join(recycleRoot, `plugins-${timestamp}`);
    let recycleDirectory;
    const moved = [];

    for (const directory of directories) {
        const from = join(pluginsRoot, directory);
        let stats;
        try {
            stats = lstatSync(from);
        } catch {
            continue;
        }
        if (!stats.isDirectory()) continue;
        if (!recycleDirectory) {
            recycleDirectory = uniqueDestination(recycleBase);
            mkdirSync(recycleDirectory, { recursive: true });
        }
        const to = uniqueDestination(join(recycleDirectory, directory));
        moveDirectory(from, to);
        moved.push({ directory, from, to });
    }
    return { excludeIds, moved };
}
