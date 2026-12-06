import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { FileLink } from '../../common/agents-api';
import { isPathWithin } from './resource-loader';

function isNetworkOrUri(path: string): boolean {
    if (path.startsWith('//') || path.startsWith('\\\\')) {
        return true;
    }
    if (/^[a-z]:/i.test(path)) {
        return process.platform !== 'win32';
    }
    return /^[a-z][a-z\d+.-]*:/i.test(path);
}

/**
 * Resolves message paths to workspace-relative file links. Unavailable targets stay ordinary text,
 * so a stale path never fails the whole message.
 */
export async function resolveFileLinks(workspacePath: string, paths: string[], basePath = ''): Promise<{ links: FileLink[] }> {
    if (!Array.isArray(paths) || paths.length > 64 || paths.some((path) => typeof path !== 'string' || path.length > 2048 || path.includes('\0'))) {
        throw new Error('paths must contain at most 64 strings of at most 2048 characters');
    }
    if (typeof basePath !== 'string' || basePath.length > 2048 || basePath.includes('\0') || isAbsolute(basePath) || isNetworkOrUri(basePath)) {
        throw new Error('basePath must be a workspace-relative directory path of at most 2048 characters');
    }
    const workspaceRoot = resolve(workspacePath);
    const baseDirectory = basePath ? resolve(workspaceRoot, basePath) : workspaceRoot;
    if (!isPathWithin(baseDirectory, workspaceRoot)) {
        throw new Error('basePath must stay inside the workspace');
    }
    const baseInfo = await lstat(baseDirectory).catch(() => undefined);
    if (!baseInfo?.isDirectory()) {
        throw new Error('basePath does not exist or is not accessible');
    }
    const candidates = [...new Set(paths)];
    const results: Array<FileLink | undefined> = new Array(candidates.length);
    let cursor = 0;
    async function worker(): Promise<void> {
        while (cursor < candidates.length) {
            const index = cursor++;
            const requested = candidates[index];
            if (!requested || isNetworkOrUri(requested)) {
                continue;
            }
            try {
                const driveRelative = process.platform === 'win32' && /^[a-z]:/i.test(requested) && !isAbsolute(requested);
                const requestedPath = isAbsolute(requested)
                    ? requested
                    : driveRelative
                      ? `${resolve(baseDirectory, requested.slice(0, 2))}${sep}${requested.slice(2)}`
                      : resolve(baseDirectory, requested);
                if (!isPathWithin(requestedPath, workspaceRoot)) {
                    continue;
                }
                const info = await lstat(requestedPath);
                const type = info.isFile() ? 'file' : info.isDirectory() ? 'directory' : undefined;
                if (type) {
                    results[index] = { input: requested, path: relative(workspaceRoot, requestedPath).split(sep).join('/'), type };
                }
            } catch {
                // Missing or unreadable targets remain plain message text.
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, () => worker()));
    return { links: results.filter((link): link is FileLink => link !== undefined) };
}
