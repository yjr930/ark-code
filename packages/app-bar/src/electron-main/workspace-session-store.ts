import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Workspace page list and active workspace of a window, stored between launches. */
export interface WindowSession {
    directories: string[];
    active?: string;
}

const SESSION_FILE = 'arkcode-window-state.json';

/** Resolves the Theia configuration directory the same way the launcher provides it. */
function configDirectory(): string {
    const override = process.env.THEIA_CONFIG_DIR;
    const trimmed = typeof override === 'string' ? override.trim() : '';
    return trimmed || join(homedir(), '.arkcode', 'theia');
}

function sessionFile(): string {
    return join(configDirectory(), SESSION_FILE);
}

/** Reads the stored window session and returns undefined when the file is missing or invalid. */
export function readWindowSession(): WindowSession | undefined {
    try {
        const parsed: unknown = JSON.parse(readFileSync(sessionFile(), 'utf8'));
        if (!parsed || typeof parsed !== 'object') {
            return undefined;
        }
        const record = parsed as Record<string, unknown>;
        if (!Array.isArray(record.directories)
            || !record.directories.every(entry => typeof entry === 'string' && entry.startsWith('file://'))) {
            return undefined;
        }
        const directories = [...record.directories] as string[];
        return typeof record.active === 'string' ? { directories, active: record.active } : { directories };
    } catch {
        return undefined;
    }
}

/** Writes the window session, skipping empty directory lists so an empty window keeps the stored list. */
export function writeWindowSession(session: WindowSession): void {
    if (session.directories.length === 0) {
        return;
    }
    try {
        const file = sessionFile();
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${JSON.stringify(session)}\n`, 'utf8');
    } catch {
        console.warn('[workspace-pages] session-write-failed');
    }
}
