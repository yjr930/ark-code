import { existsSync } from 'node:fs';
import { chmod, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { CURRENT_SESSION_VERSION, parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { AgentPaths } from './paths';

export interface SessionHeaderOptions {
    parentSession?: string;
}

function sessionHeader(paths: AgentPaths, sessionId: string, options: SessionHeaderOptions): Record<string, unknown> {
    return {
        type: 'session',
        version: CURRENT_SESSION_VERSION,
        id: sessionId,
        timestamp: new Date().toISOString(),
        cwd: paths.workspacePath,
        ...(options.parentSession ? { parentSession: options.parentSession } : {})
    };
}

/**
 * Creates a session file named `<sessionId>.jsonl` and opens it. The runtime owns the id, so the
 * header is written before the SDK opens the file; the SDK then appends its normal entries.
 */
export async function createSessionManager(paths: AgentPaths, sessionId: string, options: SessionHeaderOptions = {}): Promise<SessionManager> {
    await paths.ensure();
    const file = paths.sessionFile(sessionId);
    const header = `${JSON.stringify(sessionHeader(paths, sessionId, options))}\n`;
    const existing = existsSync(file) ? await stat(file) : undefined;
    if (!existing) {
        try {
            await writeFile(file, header, { mode: 0o600, flag: 'wx' });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }
    } else if (existing.size === 0) {
        await writeFile(file, header, { mode: 0o600 });
    }
    return SessionManager.open(file, paths.sessionsDir);
}

/** Opens a session by id, locating the file through the SDK session directory. */
export async function openSessionManager(paths: AgentPaths, sessionId: string): Promise<SessionManager | undefined> {
    const file = SessionManager.findById(paths.workspacePath, sessionId, paths.sessionsDir);
    return file ? SessionManager.open(file, paths.sessionsDir) : undefined;
}

/**
 * `createBranchedSession` writes `<timestamp>_<id>.jsonl`. The runtime keeps the flat
 * `<id>.jsonl` naming, so the new file is renamed before it is opened.
 */
export async function adoptBranchedSession(paths: AgentPaths, branchPath: string): Promise<{ manager: SessionManager; id: string }> {
    const entries = parseSessionEntries(await readFile(branchPath, 'utf8'));
    const header = entries.find((entry) => entry.type === 'session');
    if (!header || header.type !== 'session') {
        throw new Error('Branched session file has no session header');
    }
    const id = header.id;
    const target = paths.sessionFile(id);
    let finalPath = branchPath;
    if (resolve(branchPath) !== resolve(target)) {
        if (existsSync(target)) {
            throw new Error('Branched session target already exists');
        }
        await rename(branchPath, target);
        finalPath = target;
    }
    await chmod(finalPath, 0o600).catch(() => undefined);
    return { manager: SessionManager.open(finalPath, paths.sessionsDir), id };
}
