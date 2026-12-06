import { mkdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/** Storage layout shared by the runtime: one workspace state directory plus the runtime home. */
export class AgentPaths {
    readonly workspacePath: string;
    readonly home: string;

    constructor(workspacePath: string, home: string) {
        this.workspacePath = resolve(workspacePath);
        this.home = resolve(home);
    }

    get stateDir(): string {
        return join(this.workspacePath, '.arkcode', 'agents');
    }

    get sessionsDir(): string {
        return join(this.stateDir, 'sessions');
    }

    get metadataPath(): string {
        return join(this.stateDir, 'sessions-meta.json');
    }

    get attachmentsDir(): string {
        return join(this.stateDir, 'attachments');
    }

    get subagentRunsDir(): string {
        return join(this.stateDir, 'subagent-runs');
    }

    get workspaceSkillsDir(): string {
        return join(this.stateDir, 'skills');
    }

    get agentDir(): string {
        return join(this.home, 'pi-agent');
    }

    get agentExtensionsDir(): string {
        return join(this.agentDir, 'extensions');
    }

    get agentSkillsDir(): string {
        return join(this.agentDir, 'skills');
    }

    get agentMcpPath(): string {
        return join(this.agentDir, 'mcp.json');
    }

    get settingsPath(): string {
        return join(this.home, 'settings.json');
    }

    get credentialsPath(): string {
        return join(this.home, 'credentials.json');
    }

    get deviceIdPath(): string {
        return join(this.home, 'device-id');
    }

    sessionFile(sessionId: string): string {
        return join(this.sessionsDir, `${sessionId}.jsonl`);
    }

    attachmentDir(sessionId: string): string {
        return join(this.attachmentsDir, sessionId);
    }

    subagentRunFile(runId: string): string {
        return join(this.subagentRunsDir, `${runId}.json`);
    }

    async ensure(): Promise<void> {
        await Promise.all([
            mkdir(this.sessionsDir, { recursive: true, mode: 0o700 }),
            mkdir(this.attachmentsDir, { recursive: true, mode: 0o700 }),
            mkdir(this.subagentRunsDir, { recursive: true, mode: 0o700 }),
            mkdir(this.workspaceSkillsDir, { recursive: true, mode: 0o700 }),
            mkdir(this.agentDir, { recursive: true, mode: 0o700 }),
            mkdir(this.agentExtensionsDir, { recursive: true, mode: 0o700 }),
            mkdir(this.home, { recursive: true, mode: 0o700 })
        ]);
    }
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 16777619;

function fnv1a(value: string, seed: number): string {
    let hash = seed >>> 0;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, FNV_PRIME) >>> 0;
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Stable workspace id derived from the resolved path, so `agent://workspace/...` links keep
 * pointing at the same workspace across restarts without a registry file.
 */
export function workspaceIdFor(path: string): string {
    const normalized = resolve(path);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    return `w${fnv1a(key, FNV_OFFSET)}${fnv1a(key, 0x01000193)}`;
}

export function workspaceNameFor(path: string): string {
    const name = basename(resolve(path));
    return name || resolve(path);
}

/** Replace characters that are illegal in a file name while keeping the readable part. */
export function safeFileName(name: string, fallback: string): string {
    const cleaned = name
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .slice(0, 80)
        .trim();
    return cleaned || fallback;
}

export async function writeFileAtomic(path: string, content: string, mode = 0o600): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
    await writeFile(temporary, content, { mode });
    await rename(temporary, path);
}
