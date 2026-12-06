import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
    clampThinkingLevel,
    getSupportedThinkingLevels,
    type AuthInteraction,
    type AuthOperationOptions,
    type Credential,
    type CredentialInfo,
    type CredentialStore
} from '@earendil-works/pi-ai';
import {
    ModelRuntime,
    resolveModelScopeWithDiagnostics,
    SettingsManager,
    type ScopedModel
} from '@earendil-works/pi-coding-agent';
import type { Api, Model as PiModel } from '@earendil-works/pi-ai';
import type { GlobalSettings, ModelPreferences, SkillSelection, TerminalSettings } from '../../common/agents-types';
import type { GlobalSettingsInput, ModelPreferencesInput } from '../../common/agents-api';
import { AgentPaths, writeFileAtomic } from './paths';
import { isAbsolute } from 'node:path';
import { validateTerminalSettings } from './terminal-shells';

export const SETTINGS_VERSION = 3;

const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface StoredGlobalSettings {
    version: number;
    provider: string;
    model: string;
    thinkingLevel: ThinkingLevel;
    steeringMode: 'all' | 'one-at-a-time';
    followUpMode: 'all' | 'one-at-a-time';
    compactionEnabled: boolean;
    retryEnabled: boolean;
    agent: { systemPrompt: { append: string } };
    files: { showHiddenFiles: boolean; maxPreviewSizeMb: number };
    terminal: TerminalSettings;
    conversation: { hideReasoning: boolean; markdownLineBreaks: boolean };
    skills: SkillSelection;
}

export const EMPTY_SKILL_SELECTION: SkillSelection = { disabledBuiltin: [], disabledGlobal: [], disabledWorkspace: {} };

function defaultSettings(): StoredGlobalSettings {
    return {
        version: SETTINGS_VERSION,
        provider: '',
        model: '',
        thinkingLevel: 'medium',
        steeringMode: 'all',
        followUpMode: 'all',
        compactionEnabled: true,
        retryEnabled: true,
        agent: { systemPrompt: { append: '' } },
        files: { showHiddenFiles: true, maxPreviewSizeMb: 10 },
        terminal: { shell: 'auto', executable: '', args: [], env: {} },
        conversation: { hideReasoning: false, markdownLineBreaks: true },
        skills: EMPTY_SKILL_SELECTION
    };
}

function uniqueStrings(value: unknown): string[] {
    return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string'))] : [];
}

function normalizeSkillSelection(input: unknown): SkillSelection {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const workspaceRaw =
        typeof raw.disabledWorkspace === 'object' && raw.disabledWorkspace !== null && !Array.isArray(raw.disabledWorkspace)
            ? (raw.disabledWorkspace as Record<string, unknown>)
            : {};
    const disabledWorkspace: Record<string, string[]> = {};
    for (const [workspaceId, names] of Object.entries(workspaceRaw)) {
        disabledWorkspace[workspaceId] = uniqueStrings(names);
    }
    return {
        disabledBuiltin: uniqueStrings(raw.disabledBuiltin),
        disabledGlobal: uniqueStrings(raw.disabledGlobal),
        disabledWorkspace
    };
}

function normalizeTerminal(input: unknown): TerminalSettings {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const shell = typeof raw.shell === 'string' ? (raw.shell as TerminalSettings['shell']) : 'auto';
    return {
        shell,
        executable: typeof raw.executable === 'string' ? raw.executable : '',
        args: Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === 'string') : [],
        env:
            typeof raw.env === 'object' && raw.env !== null && !Array.isArray(raw.env)
                ? Object.fromEntries(Object.entries(raw.env as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
                : {}
    };
}

function normalizeSettings(input: unknown): StoredGlobalSettings {
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const base = defaultSettings();
    const thinkingLevel = THINKING_LEVELS.includes(raw.thinkingLevel as ThinkingLevel) ? (raw.thinkingLevel as ThinkingLevel) : base.thinkingLevel;
    const agent = typeof raw.agent === 'object' && raw.agent !== null ? (raw.agent as Record<string, unknown>) : {};
    const systemPrompt = typeof agent.systemPrompt === 'object' && agent.systemPrompt !== null ? (agent.systemPrompt as Record<string, unknown>) : {};
    const files = typeof raw.files === 'object' && raw.files !== null ? (raw.files as Record<string, unknown>) : {};
    const conversation = typeof raw.conversation === 'object' && raw.conversation !== null ? (raw.conversation as Record<string, unknown>) : {};
    const maxPreviewSizeMb = typeof files.maxPreviewSizeMb === 'number' && Number.isInteger(files.maxPreviewSizeMb) && files.maxPreviewSizeMb >= 1 && files.maxPreviewSizeMb <= 100
        ? files.maxPreviewSizeMb
        : base.files.maxPreviewSizeMb;
    return {
        version: SETTINGS_VERSION,
        provider: typeof raw.provider === 'string' ? raw.provider : base.provider,
        model: typeof raw.model === 'string' ? raw.model : base.model,
        thinkingLevel,
        steeringMode: raw.steeringMode === 'one-at-a-time' ? 'one-at-a-time' : 'all',
        followUpMode: raw.followUpMode === 'one-at-a-time' ? 'one-at-a-time' : 'all',
        compactionEnabled: typeof raw.compactionEnabled === 'boolean' ? raw.compactionEnabled : base.compactionEnabled,
        retryEnabled: typeof raw.retryEnabled === 'boolean' ? raw.retryEnabled : base.retryEnabled,
        agent: { systemPrompt: { append: typeof systemPrompt.append === 'string' ? systemPrompt.append : '' } },
        files: { showHiddenFiles: typeof files.showHiddenFiles === 'boolean' ? files.showHiddenFiles : base.files.showHiddenFiles, maxPreviewSizeMb },
        terminal: normalizeTerminal(raw.terminal),
        conversation: {
            hideReasoning: typeof conversation.hideReasoning === 'boolean' ? conversation.hideReasoning : base.conversation.hideReasoning,
            markdownLineBreaks: typeof conversation.markdownLineBreaks === 'boolean' ? conversation.markdownLineBreaks : base.conversation.markdownLineBreaks
        },
        skills: normalizeSkillSelection(raw.skills)
    };
}

/** Reads and writes `<home>/settings.json` (version 3), the authoritative Ark Code user settings. */
export class GlobalSettingsStore {
    private writeQueue: Promise<unknown> = Promise.resolve();
    private cached?: StoredGlobalSettings;

    constructor(private readonly paths: AgentPaths) {}

    async read(): Promise<StoredGlobalSettings> {
        if (this.cached) {
            return this.cached;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(await readFile(this.paths.settingsPath, 'utf8'));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                parsed = undefined;
            } else if (error instanceof SyntaxError) {
                parsed = undefined;
            } else {
                throw error;
            }
        }
        this.cached = normalizeSettings(parsed);
        return this.cached;
    }

    async save(patch: Partial<StoredGlobalSettings>): Promise<StoredGlobalSettings> {
        const operation = this.writeQueue.catch(() => undefined).then(async () => {
            const current = await this.read();
            const next = normalizeSettings({ ...current, ...patch, skills: patch.skills ?? current.skills });
            await writeFileAtomic(this.paths.settingsPath, `${JSON.stringify(next, null, 2)}\n`);
            this.cached = next;
            return next;
        });
        this.writeQueue = operation;
        return operation;
    }

    async saveSkillSelection(selection: SkillSelection): Promise<SkillSelection> {
        const saved = await this.save({ skills: normalizeSkillSelection(selection) });
        return saved.skills;
    }

}

interface CredentialFile {
    [providerId: string]: Credential;
}

/**
 * `<home>/credentials.json` implements the pi-ai CredentialStore interface. Writes are serialized
 * through one promise chain and land through a temporary file, so a crash cannot truncate the file.
 * The host process is the only writer, so an in-process queue is enough.
 */
export class FileCredentialStore implements CredentialStore {
    private queue: Promise<unknown> = Promise.resolve();

    constructor(private readonly path: string) {}

    private async readAll(): Promise<CredentialFile> {
        try {
            const parsed = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return {};
            }
            return parsed as CredentialFile;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
                return {};
            }
            throw error;
        }
    }

    private async writeAll(data: CredentialFile): Promise<void> {
        await writeFileAtomic(this.path, `${JSON.stringify(data, null, 2)}\n`);
    }

    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.queue.catch(() => undefined).then(operation);
        this.queue = next;
        return next;
    }

    read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
        return this.enqueue(async () => (await this.readAll())[providerId]);
    }

    list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
        return this.enqueue(async () => {
            const data = await this.readAll();
            return Object.entries(data)
                .filter((entry): entry is [string, Credential] => Boolean(entry[1]) && typeof entry[1] === 'object')
                .map(([providerId, credential]) => ({ providerId, type: credential.type }));
        });
    }

    modify(
        providerId: string,
        fn: (current: Credential | undefined) => Promise<Credential | undefined>,
        _options?: AuthOperationOptions
    ): Promise<Credential | undefined> {
        return this.enqueue(async () => {
            const data = await this.readAll();
            const next = await fn(data[providerId]);
            if (next === undefined) {
                return data[providerId];
            }
            data[providerId] = next;
            await this.writeAll(data);
            return next;
        });
    }

    delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
        return this.enqueue(async () => {
            const data = await this.readAll();
            if (!(providerId in data)) {
                return;
            }
            delete data[providerId];
            await this.writeAll(data);
        });
    }
}

export interface ModelScope {
    available: readonly PiModel<Api>[];
    enabled: readonly PiModel<Api>[];
    scopedModels: ScopedModel[];
}

/**
 * Model catalog, provider credentials, and the pi behavior settings manager. Ark Code user-facing
 * settings live in `<home>/settings.json`; pi behavior defaults live in `<home>/pi-agent/settings.json`
 * and are written through `SettingsManager`.
 */
export class AgentSettings {
    private readonly settingsManagers = new Map<string, SettingsManager>();

    private constructor(
        readonly paths: AgentPaths,
        readonly store: GlobalSettingsStore,
        readonly models: ModelRuntime,
        readonly credentials: FileCredentialStore
    ) {}

    static async create(paths: AgentPaths): Promise<AgentSettings> {
        await paths.ensure();
        const store = new GlobalSettingsStore(paths);
        const credentials = new FileCredentialStore(paths.credentialsPath);
        const models = await ModelRuntime.create({
            credentials,
            modelsPath: join(paths.agentDir, 'models.json'),
            refreshOnCreate: true
        });
        return new AgentSettings(paths, store, models, credentials);
    }

    settingsManager(workspacePath: string): SettingsManager {
        const existing = this.settingsManagers.get(workspacePath);
        if (existing) {
            return existing;
        }
        const manager = SettingsManager.create(workspacePath, this.paths.agentDir, { projectTrusted: false });
        this.settingsManagers.set(workspacePath, manager);
        return manager;
    }

    async applyBehaviorSettings(workspacePath: string): Promise<SettingsManager> {
        const manager = this.settingsManager(workspacePath);
        const settings = await this.store.read();
        await manager.reload();
        manager.setSteeringMode(settings.steeringMode);
        manager.setFollowUpMode(settings.followUpMode);
        manager.setCompactionEnabled(settings.compactionEnabled);
        manager.setRetryEnabled(settings.retryEnabled);
        await manager.flush();
        manager.drainErrors();
        return manager;
    }

    private async getModelScope(): Promise<ModelScope> {
        const manager = this.settingsManager(this.paths.workspacePath);
        await manager.reload().catch(() => undefined);
        const patterns = manager.getEnabledModels();
        const available = this.models.getAvailableSnapshot();
        if (!patterns?.length) {
            return { available, enabled: available, scopedModels: [] };
        }
        const resolved = await resolveModelScopeWithDiagnostics(patterns, this.models, { signal: AbortSignal.timeout(15_000) }).catch(
            () => undefined
        );
        if (!resolved || resolved.scopedModels.length === 0 || resolved.scopedModels.length === available.length) {
            return { available, enabled: available, scopedModels: [] };
        }
        return { available, enabled: resolved.scopedModels.map(({ model }) => model), scopedModels: resolved.scopedModels };
    }

    getModels(providerId: string) {
        if (!this.models.getProvider(providerId)) {
            throw new Error('Unknown provider');
        }
        return this.models.getModels(providerId).map((model) => ({
            id: model.id,
            name: model.name,
            reasoning: model.reasoning,
            contextWindow: model.contextWindow,
            input: [...model.input],
            thinkingLevels: getSupportedThinkingLevels(model) as GlobalSettings['thinkingLevel'][]
        }));
    }

    async getModelPreferences(): Promise<ModelPreferences> {
        const scope = await this.getModelScope();
        const manager = this.settingsManager(this.paths.workspacePath);
        const enabledReferences = new Set(scope.enabled.map((model) => `${model.provider}/${model.id}`));
        const configuredProvider = manager.getDefaultProvider();
        const configuredModel = manager.getDefaultModel();
        const defaultModel = scope.enabled.find(
            (model) => model.provider === configuredProvider && model.id === configuredModel
        ) ?? scope.enabled[0];
        const providerNames = new Map(this.models.getProviders().map((provider) => [provider.id, provider.name]));
        return {
            models: scope.available.map((model) => ({
                provider: model.provider,
                providerName: providerNames.get(model.provider) || model.provider,
                id: model.id,
                name: model.name,
                reasoning: model.reasoning,
                contextWindow: model.contextWindow,
                thinkingLevels: getSupportedThinkingLevels(model) as GlobalSettings['thinkingLevel'][],
                enabled: enabledReferences.has(`${model.provider}/${model.id}`)
            })),
            defaultProvider: defaultModel?.provider || '',
            defaultModel: defaultModel?.id || '',
            thinkingLevel: defaultModel
                ? clampThinkingLevel(defaultModel, manager.getDefaultThinkingLevel() ?? 'medium')
                : 'off'
        };
    }

    async saveModelPreferences(input: ModelPreferencesInput): Promise<ModelPreferences> {
        if (!Array.isArray(input.enabledModels) || input.enabledModels.some((reference) => typeof reference !== 'string' || !reference.trim())) {
            throw new Error('Invalid enabled model list');
        }
        const available = this.models.getAvailableSnapshot();
        const availableByReference = new Map(available.map((model) => [`${model.provider}/${model.id}`, model]));
        const enabledReferences = [...new Set(input.enabledModels)];
        if (enabledReferences.length === 0) {
            throw new Error('Select at least one model');
        }
        if (enabledReferences.some((reference) => !availableByReference.has(reference))) {
            throw new Error('Enabled model is not available');
        }
        const defaultReference = `${input.defaultProvider}/${input.defaultModel}`;
        const defaultModel = availableByReference.get(defaultReference);
        if (!defaultModel || !enabledReferences.includes(defaultReference)) {
            throw new Error('Default model must be enabled');
        }
        if (!(getSupportedThinkingLevels(defaultModel) as string[]).includes(input.thinkingLevel)) {
            throw new Error('Thinking level is not supported by the default model');
        }
        const manager = this.settingsManager(this.paths.workspacePath);
        await manager.reload();
        manager.setEnabledModels(enabledReferences.length === available.length ? undefined : enabledReferences);
        manager.setDefaultModelAndProvider(input.defaultProvider, input.defaultModel);
        manager.setDefaultThinkingLevel(input.thinkingLevel as ThinkingLevel);
        await manager.flush();
        const errors = manager.drainErrors();
        if (errors.length) {
            throw new Error(errors.map(({ error }) => error.message).join('; '));
        }
        await this.store.save({
            provider: input.defaultProvider,
            model: input.defaultModel,
            thinkingLevel: input.thinkingLevel as ThinkingLevel
        });
        return this.getModelPreferences();
    }

    async getSessionModels() {
        const scope = await this.getModelScope();
        return scope.enabled.map((model) => ({
            provider: model.provider,
            id: model.id,
            name: model.name,
            reasoning: model.reasoning,
            contextWindow: model.contextWindow,
            thinkingLevels: getSupportedThinkingLevels(model) as GlobalSettings['thinkingLevel'][]
        }));
    }

    async getSessionModelConfiguration(): Promise<{ model: PiModel<Api> | undefined; scopedModels: ScopedModel[] }> {
        const scope = await this.getModelScope();
        const settings = await this.store.read();
        const configured = scope.enabled.find((model) => model.provider === settings.provider && model.id === settings.model);
        return { model: configured ?? scope.enabled[0], scopedModels: scope.scopedModels };
    }

    async resolveModel(providerId: string, modelId: string): Promise<PiModel<Api>> {
        const scope = await this.getModelScope();
        const model = scope.enabled.find((candidate) => candidate.provider === providerId && candidate.id === modelId);
        if (!model) {
            throw new Error('Model is not enabled or available');
        }
        return model;
    }

    getModelContextWindow(providerId: string, modelId: string): number | undefined {
        return this.models.getModel(providerId, modelId)?.contextWindow;
    }

    async getTerminalSettings(): Promise<TerminalSettings> {
        const settings = await this.store.read();
        return { ...settings.terminal, args: [...settings.terminal.args], env: { ...settings.terminal.env } };
    }

    async saveTerminalSettings(input: unknown): Promise<TerminalSettings> {
        const terminal = validateTerminalSettings(input);
        if (terminal.shell === 'custom' && !isAbsolute(terminal.executable)) {
            throw new Error('Custom terminal executable must be an absolute path');
        }
        await this.store.save({ terminal });
        return { ...terminal, args: [...terminal.args], env: { ...terminal.env } };
    }

    async getGlobal(): Promise<GlobalSettings> {
        const scope = await this.getModelScope();
        const settings = await this.store.read();
        const configured = scope.enabled.find((model) => model.provider === settings.provider && model.id === settings.model);
        const fallback = configured ?? scope.enabled[0];
        const provider = fallback?.provider ?? settings.provider;
        const modelId = fallback?.id ?? settings.model;
        const model = fallback ?? this.models.getModel(provider, modelId);
        const thinkingLevel = model ? clampThinkingLevel(model, settings.thinkingLevel) : 'off';
        return {
            provider,
            model: modelId,
            thinkingLevel,
            steeringMode: settings.steeringMode,
            followUpMode: settings.followUpMode,
            compactionEnabled: settings.compactionEnabled,
            retryEnabled: settings.retryEnabled,
            agent: { systemPrompt: { append: settings.agent.systemPrompt.append } },
            files: { ...settings.files },
            terminal: { ...settings.terminal, args: [...settings.terminal.args], env: { ...settings.terminal.env } },
            conversation: { ...settings.conversation },
            providers: this.models
                .getProviders()
                .map((providerEntry) => {
                    const auth = this.models.getProviderAuthStatus(providerEntry.id);
                    const subscription = providerEntry.auth.oauth?.isSubscription ? providerEntry.auth.oauth : undefined;
                    return {
                        id: providerEntry.id,
                        name: providerEntry.name,
                        configured: auth.configured,
                        ...(auth.source ? { authSource: auth.source } : {}),
                        ...(auth.label ? { authLabel: auth.label } : {}),
                        canDisconnect: auth.source === 'stored',
                        supportsSubscription: Boolean(subscription),
                        ...(subscription?.name ? { subscriptionName: subscription.name } : {}),
                        ...(subscription?.loginLabel ? { subscriptionLoginLabel: subscription.loginLabel } : {}),
                        usingSubscription: this.models.isUsingSubscription(providerEntry.id)
                    };
                })
                .sort((left, right) => Number(right.configured) - Number(left.configured) || left.name.localeCompare(right.name))
        };
    }

    async loginApiKey(providerId: string, apiKey: string): Promise<void> {
        if (!this.models.getProvider(providerId)) {
            throw new Error('Unknown provider');
        }
        const value = apiKey.trim();
        if (!value) {
            throw new Error('API key is required');
        }
        await this.models.login(providerId, 'api_key', {
            prompt: async (prompt) => {
                if (prompt.type === 'text' || prompt.type === 'secret') {
                    return value;
                }
                if (prompt.type === 'select' && prompt.options.length === 1) {
                    return prompt.options[0].id;
                }
                throw new Error('This provider requires an interactive pi /login flow');
            },
            notify: () => undefined
        });
    }

    async loginSubscription(providerId: string, interaction: AuthInteraction): Promise<void> {
        const provider = this.models.getProvider(providerId);
        if (!provider?.auth.oauth?.isSubscription) {
            throw new Error('Provider does not support subscription login');
        }
        await this.models.login(providerId, 'oauth', interaction, {
            getDeviceId: () => this.settingsManager(this.paths.workspacePath).getOrCreateDeviceId()
        });
    }

    async logout(providerId: string): Promise<void> {
        if (!this.models.getProvider(providerId)) {
            throw new Error('Unknown provider');
        }
        await this.models.logout(providerId);
    }

    async saveGlobal(input: GlobalSettingsInput): Promise<GlobalSettings> {
        if (!(THINKING_LEVELS as string[]).includes(input.thinkingLevel)) {
            throw new Error('Invalid thinking level');
        }
        if (input.steeringMode !== 'all' && input.steeringMode !== 'one-at-a-time') {
            throw new Error('Invalid message queue mode');
        }
        if (input.followUpMode !== 'all' && input.followUpMode !== 'one-at-a-time') {
            throw new Error('Invalid message queue mode');
        }
        if (typeof input.compactionEnabled !== 'boolean' || typeof input.retryEnabled !== 'boolean') {
            throw new Error('Invalid agent default setting');
        }
        if (typeof input.agent?.systemPrompt?.append !== 'string') {
            throw new Error('Invalid system prompt append');
        }
        if (!Number.isInteger(input.files?.maxPreviewSizeMb) || input.files.maxPreviewSizeMb < 1 || input.files.maxPreviewSizeMb > 100) {
            throw new Error('File preview size must be an integer from 1 to 100 MB');
        }
        if (typeof input.files.showHiddenFiles !== 'boolean') {
            throw new Error('Invalid hidden file setting');
        }
        if (typeof input.conversation?.hideReasoning !== 'boolean' || typeof input.conversation?.markdownLineBreaks !== 'boolean') {
            throw new Error('Invalid conversation display setting');
        }
        const provider = this.models.getProvider(input.provider);
        if (!provider) {
            throw new Error('Unknown provider');
        }
        const apiKey = input.apiKey?.trim();
        if (apiKey) {
            await this.loginApiKey(input.provider, apiKey);
        }
        if (!(await this.models.checkAuth(input.provider))) {
            throw new Error('Configure this provider with an API key or pi /login before selecting it');
        }
        const model = this.models.getModel(input.provider, input.model);
        if (!model) {
            throw new Error('Model does not belong to the selected provider');
        }
        if (!(getSupportedThinkingLevels(model) as string[]).includes(input.thinkingLevel)) {
            throw new Error('Thinking level is not supported by the selected model');
        }
        const manager = this.settingsManager(this.paths.workspacePath);
        await manager.reload();
        const patterns = manager.getEnabledModels();
        if (patterns?.length) {
            const scope = await this.getModelScope();
            if (!scope.enabled.some((candidate) => candidate.provider === input.provider && candidate.id === input.model)) {
                manager.setEnabledModels([...patterns, `${input.provider}/${input.model}`]);
            }
        }
        await this.store.save({
            provider: input.provider,
            model: input.model,
            thinkingLevel: input.thinkingLevel as ThinkingLevel,
            steeringMode: input.steeringMode,
            followUpMode: input.followUpMode,
            compactionEnabled: input.compactionEnabled,
            retryEnabled: input.retryEnabled,
            agent: { systemPrompt: { append: input.agent.systemPrompt.append } },
            files: { ...input.files },
            terminal: { ...input.terminal, args: [...input.terminal.args], env: { ...input.terminal.env } },
            conversation: { hideReasoning: input.conversation.hideReasoning, markdownLineBreaks: input.conversation.markdownLineBreaks }
        });
        manager.setDefaultModelAndProvider(input.provider, input.model);
        manager.setDefaultThinkingLevel(input.thinkingLevel as ThinkingLevel);
        manager.setSteeringMode(input.steeringMode);
        manager.setFollowUpMode(input.followUpMode);
        manager.setCompactionEnabled(input.compactionEnabled);
        manager.setRetryEnabled(input.retryEnabled);
        await manager.flush();
        const errors = manager.drainErrors();
        if (errors.length) {
            throw new Error(errors.map(({ error }) => error.message).join('; '));
        }
        return this.getGlobal();
    }
}
