import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AgentPaths } from './paths';
import { writeFileAtomic } from './paths';

export interface SessionMetadata {
    pinned: boolean;
    archived: boolean;
    groups: string[];
    updatedAt: string;
}

type SessionGroupRecord = { id: string; name: string };

interface SessionMetadataStore {
    version: 2;
    groups: SessionGroupRecord[];
    sessions: Record<string, SessionMetadata>;
}

function normalizeGroupName(value: string): string {
    const name = value.trim();
    if (!name) throw new Error('Group name is required');
    if (name.length > 60) throw new Error('Group name must be 60 characters or fewer');
    return name;
}

const writeQueues = new Map<string, Promise<unknown>>();

function normalizeMetadata(value: Partial<SessionMetadata> | undefined): SessionMetadata {
    return {
        pinned: Boolean(value?.pinned),
        archived: Boolean(value?.archived),
        groups: Array.isArray(value?.groups) ? [...new Set(value.groups.filter((id): id is string => typeof id === 'string'))] : [],
        updatedAt: typeof value?.updatedAt === 'string' ? value.updatedAt : new Date(0).toISOString()
    };
}

async function readStore(paths: AgentPaths): Promise<SessionMetadataStore> {
    try {
        const parsed = JSON.parse(await readFile(paths.metadataPath, 'utf8')) as {
            groups?: SessionMetadataStore['groups'];
            sessions?: Record<string, Partial<SessionMetadata>>;
        };
        return {
            version: 2,
            groups: Array.isArray(parsed.groups)
                ? parsed.groups.filter((group) => group && typeof group.id === 'string' && typeof group.name === 'string')
                    .map(group => ({ id: group.id, name: group.name }))
                : [],
            sessions: Object.fromEntries(
                Object.entries(parsed.sessions ?? {}).map(([id, metadata]) => [id, normalizeMetadata(metadata)])
            )
        };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { version: 2, groups: [], sessions: {} };
        }
        throw error;
    }
}

async function updateStore<T>(paths: AgentPaths, update: (store: SessionMetadataStore) => T): Promise<T> {
    const key = paths.metadataPath;
    const previous = writeQueues.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
        const store = await readStore(paths);
        const result = update(store);
        await writeFileAtomic(paths.metadataPath, `${JSON.stringify(store, null, 2)}\n`);
        return result;
    });
    writeQueues.set(key, operation);
    try {
        return await operation;
    } finally {
        if (writeQueues.get(key) === operation) {
            writeQueues.delete(key);
        }
    }
}

export async function getSessionMetadata(paths: AgentPaths): Promise<Record<string, SessionMetadata>> {
    await writeQueues.get(paths.metadataPath)?.catch(() => undefined);
    return (await readStore(paths)).sessions;
}

export async function getSessionMetadataEntry(paths: AgentPaths, sessionId: string): Promise<SessionMetadata> {
    return normalizeMetadata((await getSessionMetadata(paths))[sessionId]);
}

export async function setSessionMetadata(
    paths: AgentPaths,
    sessionId: string,
    patch: Partial<Pick<SessionMetadata, 'pinned' | 'archived' | 'groups'>>
): Promise<SessionMetadata> {
    return updateStore(paths, (store) => {
        const current = normalizeMetadata(store.sessions[sessionId]);
        const metadata: SessionMetadata = {
            ...current,
            ...patch,
            groups: patch.groups ? [...new Set(patch.groups)] : current.groups,
            updatedAt: new Date().toISOString()
        };
        store.sessions[sessionId] = metadata;
        return metadata;
    });
}

export async function removeSessionMetadata(paths: AgentPaths, sessionId: string): Promise<void> {
    await updateStore(paths, (store) => {
        delete store.sessions[sessionId];
    });
}

export async function listSessionGroups(paths: AgentPaths): Promise<SessionGroupRecord[]> {
    await writeQueues.get(paths.metadataPath)?.catch(() => undefined);
    const groups = (await readStore(paths)).groups;
    return [...groups].sort((left, right) => left.name.localeCompare(right.name));
}

export async function createSessionGroup(paths: AgentPaths, value: string): Promise<SessionGroupRecord> {
    const name = normalizeGroupName(value);
    return updateStore(paths, (store) => {
        if (store.groups.some(group => group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
            throw new Error('A group with this name already exists');
        }
        const group = { id: randomUUID(), name };
        store.groups.push(group);
        return group;
    });
}

export async function renameSessionGroup(paths: AgentPaths, id: string, value: string): Promise<SessionGroupRecord> {
    const name = normalizeGroupName(value);
    return updateStore(paths, (store) => {
        const group = store.groups.find(item => item.id === id);
        if (!group) throw new Error('Unknown session group');
        if (store.groups.some(item => item.id !== id && item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
            throw new Error('A group with this name already exists');
        }
        group.name = name;
        return { ...group };
    });
}

export async function deleteSessionGroup(paths: AgentPaths, id: string): Promise<void> {
    await updateStore(paths, (store) => {
        const index = store.groups.findIndex(group => group.id === id);
        if (index < 0) throw new Error('Unknown session group');
        store.groups.splice(index, 1);
        for (const metadata of Object.values(store.sessions)) {
            metadata.groups = metadata.groups.filter(groupId => groupId !== id);
        }
    });
}

