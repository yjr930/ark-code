import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';

/**
 * Read-only file endpoints for the Web shell. Paths must resolve inside the
 * runtime workspace; images are returned as data URLs and text as UTF-8.
 * `/api/files` lists one directory at a time for the workspace browser.
 */

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 500;
const TEXT_EXTENSIONS = new Set([
    '.md', '.markdown', '.txt', '.json', '.jsonc', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
    '.css', '.scss', '.less', '.html', '.htm', '.xml', '.svg', '.yml', '.yaml', '.toml', '.ini',
    '.log', '.sh', '.bash', '.ps1', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp',
    '.sql', '.env', '.gitignore', '.editorconfig'
]);
const IMAGE_TYPES: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp'
};

/** Heavy or generated directories that the directory browser leaves out. */
export const SKIPPED_DIRECTORY_NAMES = new Set([
    '.git',
    '.hg',
    '.svn',
    '.cache',
    '.pnpm-store',
    '.yarn',
    '.venv',
    '.next',
    '.nuxt',
    '.turbo',
    '.gradle',
    'node_modules',
    'venv',
    '__pycache__',
    '.pytest_cache',
    'target',
    'dist',
    'build',
    'coverage'
]);

export interface FilePreviewResponse {
    path: string;
    name: string;
    size: number;
    kind: 'text' | 'image' | 'binary';
    content?: string;
    dataUrl?: string;
    truncated?: boolean;
}

export interface DirectoryEntry {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size: number;
    mtime: string;
}

export interface DirectoryListingResponse {
    root: string;
    path: string;
    parent?: string;
    entries: DirectoryEntry[];
    truncated: boolean;
}

type WorkspacePath = { ok: true; realRoot: string; target: string } | { ok: false; status: 400 | 403 | 404; error: string };

/** A fixed workspace path, or a lazy provider used when the active workspace can change. */
export type WorkspaceRoot = string | (() => string | Promise<string | undefined>);

export function registerFilePreview(app: FastifyInstance, workspace: WorkspaceRoot): void {
    const resolveRoot = async (): Promise<string | undefined> => {
        const path = typeof workspace === 'function' ? await workspace() : workspace;
        return path && path.trim() ? resolve(path) : undefined;
    };

    app.get('/api/file', async (request, reply) => {
        const query = request.query as { path?: unknown };
        if (typeof query.path !== 'string' || !query.path.trim()) {
            return reply.code(400).send({ error: 'A path is required' });
        }
        const root = await resolveRoot();
        if (!root) {
            return reply.code(404).send({ error: 'The workspace directory is not available' });
        }
        const resolved = await resolveWorkspacePath(root, query.path);
        if (!resolved.ok) {
            return reply.code(resolved.status).send({ error: resolved.error });
        }
        const info = await stat(resolved.target).catch(() => undefined);
        if (!info || !info.isFile()) {
            return reply.code(400).send({ error: 'The path is not a file' });
        }
        const name = basename(resolved.target);
        const extension = extname(resolved.target).toLowerCase();
        const base: FilePreviewResponse = { path: resolved.target, name, size: info.size, kind: 'binary' };
        if (info.size > MAX_FILE_BYTES) {
            return { ...base, truncated: true };
        }
        if (IMAGE_TYPES[extension]) {
            const buffer = await readFile(resolved.target);
            return { ...base, kind: 'image', dataUrl: `data:${IMAGE_TYPES[extension]};base64,${buffer.toString('base64')}` };
        }
        const buffer = await readFile(resolved.target);
        if (TEXT_EXTENSIONS.has(extension) || (!extension && !buffer.includes(0))) {
            return { ...base, kind: 'text', content: buffer.toString('utf8') };
        }
        return base;
    });

    app.get('/api/files', async (request, reply) => {
        const query = request.query as { path?: unknown };
        if (query.path !== undefined && typeof query.path !== 'string') {
            return reply.code(400).send({ error: 'The path must be a string' });
        }
        const root = await resolveRoot();
        if (!root) {
            return reply.code(404).send({ error: 'The workspace directory is not available' });
        }
        const resolved = await resolveWorkspacePath(root, query.path);
        if (!resolved.ok) {
            return reply.code(resolved.status).send({ error: resolved.error });
        }
        const info = await stat(resolved.target).catch(() => undefined);
        if (!info || !info.isDirectory()) {
            return reply.code(400).send({ error: 'The path is not a directory' });
        }
        const dirents = await readdir(resolved.target, { withFileTypes: true }).catch(() => undefined);
        if (!dirents) {
            return reply.code(403).send({ error: 'The directory cannot be read' });
        }
        const candidates = dirents
            .filter(entry => !(entry.isDirectory() && SKIPPED_DIRECTORY_NAMES.has(entry.name)))
            .sort(compareCandidates);
        const truncated = candidates.length > MAX_DIRECTORY_ENTRIES;
        const entries: DirectoryEntry[] = [];
        for (const dirent of candidates.slice(0, MAX_DIRECTORY_ENTRIES)) {
            const entryPath = resolve(resolved.target, dirent.name);
            let type: DirectoryEntry['type'] | undefined = dirent.isDirectory()
                ? 'directory'
                : dirent.isFile()
                    ? 'file'
                    : undefined;
            let entryInfo: Awaited<ReturnType<typeof stat>> | undefined;
            if (dirent.isSymbolicLink()) {
                // Symlinks are only listed when they resolve inside the workspace.
                const linkTarget = await realpath(entryPath).catch(() => undefined);
                if (!linkTarget || !isInside(resolved.realRoot, linkTarget)) {
                    continue;
                }
                entryInfo = await stat(linkTarget).catch(() => undefined);
                if (!entryInfo) {
                    continue;
                }
                type = entryInfo.isDirectory() ? 'directory' : entryInfo.isFile() ? 'file' : undefined;
            } else {
                entryInfo = await stat(entryPath).catch(() => undefined);
            }
            if (!type || !entryInfo) {
                continue;
            }
            if (type === 'directory' && SKIPPED_DIRECTORY_NAMES.has(dirent.name)) {
                continue;
            }
            entries.push({
                name: dirent.name,
                path: entryPath,
                type,
                size: type === 'file' ? entryInfo.size : 0,
                mtime: entryInfo.mtime.toISOString()
            });
        }
        entries.sort(compareEntries);
        const listing: DirectoryListingResponse = {
            root: resolved.realRoot,
            path: resolved.target,
            ...(resolved.target === resolved.realRoot ? {} : { parent: dirname(resolved.target) }),
            entries,
            truncated
        };
        reply.header('cache-control', 'no-store');
        return listing;
    });
}

async function resolveWorkspacePath(root: string, requested: string | undefined): Promise<WorkspacePath> {
    const realRoot = await realpath(root).catch(() => undefined);
    if (!realRoot) {
        return { ok: false, status: 404, error: 'The workspace directory is not available' };
    }
    const text = requested?.trim() ?? '';
    if (text.includes('\0')) {
        return { ok: false, status: 400, error: 'The path is not valid' };
    }
    const candidate = text ? (isAbsolute(text) ? resolve(text) : resolve(realRoot, text)) : realRoot;
    const target = await realpath(candidate).catch(() => undefined);
    if (!target) {
        return { ok: false, status: 404, error: 'The path was not found' };
    }
    if (!isInside(realRoot, target)) {
        return { ok: false, status: 403, error: 'The path is outside the workspace' };
    }
    return { ok: true, realRoot, target };
}

function isInside(root: string, target: string): boolean {
    const relation = relative(root, target);
    return relation === '' || (relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}

function compareCandidates(a: { name: string; isDirectory(): boolean }, b: { name: string; isDirectory(): boolean }): number {
    if (a.isDirectory() !== b.isDirectory()) {
        return a.isDirectory() ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

function compareEntries(a: DirectoryEntry, b: DirectoryEntry): number {
    if (a.type !== b.type) {
        return a.type === 'directory' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}
