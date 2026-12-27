import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { maxRecentDirectories, SshHost, SshSession } from '../common/ssh-recovery';

interface Entry extends SshHost {
    session?: SshSession;
}

const maxHosts = 20;

function configDirectory(): string {
    return process.env.THEIA_CONFIG_DIR || join(process.env.ARKCODE_HOME || join(homedir(), '.arkcode'), 'theia');
}

function matches(a: SshHost, b: SshHost): boolean {
    return a.host === b.host && a.user === b.user;
}

function sessionData(session?: SshSession): SshSession | undefined {
    if (!Array.isArray(session?.directories) || !session.directories.every(dir => typeof dir === 'string' && dir.length > 0)) {
        return undefined;
    }
    const directories = [...new Set(session.directories)];
    const data: SshSession = { directories };
    if (session.active && directories.includes(session.active)) {
        data.active = session.active;
    }
    if (Array.isArray(session.recent)) {
        const recent = session.recent.filter(dir => typeof dir === 'string' && dir.length > 0);
        data.recent = [...new Set(recent)].slice(0, maxRecentDirectories);
    }
    return data;
}

/** Shared by all RPC channels of the local backend. Only login changes the MRU order. */
export class SshHistory {
    private readonly file: string;
    private pending = Promise.resolve();

    constructor(private readonly directory = configDirectory()) {
        this.file = join(directory, 'ssh-history.json');
    }

    private async load(): Promise<Entry[]> {
        try {
            const entries = JSON.parse(await readFile(this.file, 'utf8'));
            if (Array.isArray(entries)) {
                return entries.filter(entry => typeof entry?.host === 'string' && entry.host && typeof entry.user === 'string')
                    .slice(0, maxHosts)
                    .map(({ host, user, session }) => ({ host, user, session: sessionData(session) }));
            }
        } catch (error) {
            if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
            }
        }
        return [];
    }

    private update(change: (entries: Entry[]) => boolean): Promise<void> {
        this.pending = this.pending.then(async () => {
            const entries = await this.load();
            if (change(entries)) {
                await mkdir(this.directory, { recursive: true, mode: 0o700 });
                const temporary = `${this.file}.${randomUUID()}.tmp`;
                await writeFile(temporary, JSON.stringify(entries.slice(0, maxHosts)), { mode: 0o600, flag: 'wx' });
                await rename(temporary, this.file);
            }
        }).catch(() => console.warn('Could not persist SSH history'));
        return this.pending;
    }

    recordLogin({ host, user }: SshHost): Promise<void> {
        return this.update(entries => {
            const index = entries.findIndex(entry => matches(entry, { host, user }));
            entries.unshift(index < 0 ? { host, user } : entries.splice(index, 1)[0]);
            return true;
        });
    }

    async recentHosts(): Promise<SshHost[]> {
        await this.pending;
        const entries = await this.load().catch(() => []);
        return entries.map(({ host, user }) => ({ host, user }));
    }

    async readSession(target: SshHost): Promise<SshSession | undefined> {
        await this.pending;
        const entries = await this.load().catch(() => []);
        return entries.find(entry => matches(entry, target))?.session;
    }

    async saveSession(target: SshHost, session: SshSession): Promise<void> {
        const data = sessionData(session);
        if (data) {
            await this.update(entries => {
                const entry = entries.find(candidate => matches(candidate, target));
                if (!entry) {
                    return false;
                }
                entry.session = data;
                return true;
            });
        }
    }
}
