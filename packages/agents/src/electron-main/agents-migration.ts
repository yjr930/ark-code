import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { injectable } from '@theia/core/shared/inversify';
import { app, safeStorage } from '@theia/electron/shared/electron';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface LegacyProviderSettings {
    mode?: string;
    providerId?: string;
    modelId?: string;
    thinkingLevel?: string;
    systemPrompt?: string;
}

interface LegacySettings {
    version?: number;
    provider?: LegacyProviderSettings;
    encryptedCredentials?: Record<string, string>;
}

interface Credential {
    type: 'api_key' | 'oauth';
    key?: string;
}

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Moves provider credentials from the Electron safeStorage file into ARKCODE_HOME.
 * Runs in the Electron main process, where safeStorage is available. The migration
 * is skipped when the new settings file already exists.
 */
@injectable()
export class AgentsMigrationContribution implements ElectronMainApplicationContribution {

    async onStart(_application: ElectronMainApplication): Promise<void> {
        const home = process.env.ARKCODE_HOME ?? join(homedir(), '.arkcode');
        const settingsPath = join(home, 'settings.json');
        if (existsSync(settingsPath)) {
            return;
        }
        const legacyPath = join(app.getPath('userData'), 'arkcode-agents', 'settings.json');
        if (!existsSync(legacyPath)) {
            return;
        }
        let legacy: LegacySettings;
        try {
            legacy = JSON.parse(await readFile(legacyPath, 'utf8')) as LegacySettings;
        } catch (error) {
            console.warn(`[agents-migration] cannot read ${legacyPath}: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        const provider = legacy.provider ?? {};
        if (provider.mode !== 'live') {
            return;
        }

        const credentials: Record<string, Credential> = {};
        for (const [providerId, encrypted] of Object.entries(legacy.encryptedCredentials ?? {})) {
            try {
                const decrypted = safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
                const credential = JSON.parse(decrypted) as Credential;
                if (credential && (credential.type === 'api_key' || credential.type === 'oauth')) {
                    credentials[providerId] = credential;
                }
            } catch (error) {
                console.warn(`[agents-migration] cannot decrypt ${providerId}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        await mkdir(home, { recursive: true });
        const settings = {
            version: 3,
            provider: provider.providerId ?? '',
            model: provider.modelId ?? '',
            thinkingLevel: THINKING_LEVELS.has(provider.thinkingLevel ?? '') ? provider.thinkingLevel : 'medium',
            steeringMode: 'all',
            followUpMode: 'all',
            compactionEnabled: true,
            retryEnabled: true,
            agent: { systemPrompt: { append: provider.systemPrompt ?? '' } },
            files: { showHiddenFiles: true, maxPreviewSizeMb: 10 },
            terminal: { shell: 'auto', executable: '', args: [], env: {} },
            skills: { disabledBuiltin: [], disabledGlobal: [], disabledWorkspace: {} }
        };
        await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
        if (Object.keys(credentials).length > 0) {
            const credentialsPath = join(home, 'credentials.json');
            await writeFile(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
            await chmod(credentialsPath, 0o600);
        }

        const { encryptedCredentials: _removed, ...rest } = legacy;
        await writeFile(legacyPath, `${JSON.stringify(rest, null, 2)}\n`);
        console.info(`[agents-migration] migrated ${Object.keys(credentials).length} provider credential(s) to ${home}`);
    }
}
