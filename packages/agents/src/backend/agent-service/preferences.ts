import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GlobalPreferences, GlobalSettings } from '../../common/agents-types';

export type ConversationPreferences = GlobalPreferences['conversation'];

export const DEFAULT_CONVERSATION_PREFERENCES: ConversationPreferences = {
    hideReasoning: false,
    markdownLineBreaks: true
};

interface PreferencesFile {
    conversation?: Partial<ConversationPreferences>;
}

/**
 * IDE-local conversation preferences.
 *
 * The agent service has no field for the desktop conversation view, so the IDE keeps these
 * values next to the other IDE-side files in ARKCODE_HOME and merges them into every
 * `GlobalSettings` the frontend receives.
 */
export class AgentIdePreferences {

    protected cached: ConversationPreferences | undefined;
    protected writeQueue: Promise<void> = Promise.resolve();

    constructor(readonly home: string) {}

    get path(): string {
        return join(this.home, 'ide-preferences.json');
    }

    async get(): Promise<ConversationPreferences> {
        if (!this.cached) {
            this.cached = await this.read();
        }
        return { ...this.cached };
    }

    async save(conversation: ConversationPreferences): Promise<ConversationPreferences> {
        const next = normalizeConversation(conversation);
        const task = this.writeQueue.catch(() => undefined).then(() => this.write(next));
        this.writeQueue = task.then(() => undefined, () => undefined);
        await task;
        this.cached = next;
        return { ...next };
    }

    protected async read(): Promise<ConversationPreferences> {
        try {
            const parsed = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
            if (parsed && typeof parsed === 'object' && 'conversation' in parsed) {
                return normalizeConversation((parsed as PreferencesFile).conversation);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn(`[agent-service] cannot read IDE preferences at ${this.path}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        return { ...DEFAULT_CONVERSATION_PREFERENCES };
    }

    protected async write(conversation: ConversationPreferences): Promise<void> {
        await mkdir(this.home, { recursive: true, mode: 0o700 });
        const temporary = `${this.path}.${process.pid}.tmp`;
        const body: PreferencesFile = { conversation };
        await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, this.path);
    }
}

export function normalizeConversation(value: Partial<ConversationPreferences> | undefined): ConversationPreferences {
    return {
        hideReasoning: typeof value?.hideReasoning === 'boolean' ? value.hideReasoning : DEFAULT_CONVERSATION_PREFERENCES.hideReasoning,
        markdownLineBreaks: typeof value?.markdownLineBreaks === 'boolean' ? value.markdownLineBreaks : DEFAULT_CONVERSATION_PREFERENCES.markdownLineBreaks
    };
}

/** Copies service settings and replaces the conversation view with the IDE-local value. */
export function withConversation(settings: GlobalSettings, conversation: ConversationPreferences): GlobalSettings {
    return { ...settings, conversation: { ...conversation } };
}
