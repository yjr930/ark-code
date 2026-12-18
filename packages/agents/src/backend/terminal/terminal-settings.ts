import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TerminalSettings, TerminalSettingsResponse } from '../../common/agents-types';
import { defaultTerminalSettings, discoverTerminalProfiles, normalizeTerminalSettings, validateTerminalSettings } from './terminal-shells';

interface TerminalSettingsFile {
    settings?: unknown;
}

/**
 * IDE-local terminal settings.
 *
 * The IDE keeps the terminal preferences in ARKCODE_HOME next to the other IDE-side files and
 * serves profiles discovered from the process environment plus the saved environment overrides.
 */
export class IdeTerminalSettings {

    protected cached: TerminalSettings | undefined;
    protected writeQueue: Promise<void> = Promise.resolve();

    constructor(readonly home: string) {}

    get path(): string {
        return join(this.home, 'ide-terminal.json');
    }

    async load(): Promise<TerminalSettingsResponse> {
        if (!this.cached) {
            this.cached = await this.read();
        }
        return this.response(this.cached);
    }

    async save(input: unknown): Promise<TerminalSettingsResponse> {
        const next = validateTerminalSettings(input);
        const task = this.writeQueue.catch(() => undefined).then(() => this.write(next));
        this.writeQueue = task.then(() => undefined, () => undefined);
        await task;
        this.cached = next;
        return this.response(next);
    }

    protected async read(): Promise<TerminalSettings> {
        try {
            const parsed = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
            if (parsed && typeof parsed === 'object' && 'settings' in parsed) {
                return normalizeTerminalSettings((parsed as TerminalSettingsFile).settings);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn(`[arkcode] cannot read IDE terminal settings at ${this.path}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        return defaultTerminalSettings();
    }

    protected async write(settings: TerminalSettings): Promise<void> {
        await mkdir(this.home, { recursive: true, mode: 0o700 });
        const temporary = `${this.path}.${process.pid}.tmp`;
        const body: TerminalSettingsFile = { settings };
        await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, this.path);
    }

    protected response(settings: TerminalSettings): TerminalSettingsResponse {
        const value: TerminalSettings = { ...settings, args: [...settings.args], env: { ...settings.env } };
        return {
            settings: value,
            profiles: discoverTerminalProfiles({ env: { ...process.env, ...value.env } }),
            platform: process.platform
        };
    }
}
