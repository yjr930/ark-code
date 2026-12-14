import { join } from "node:path";
import { ModelRuntime, SettingsManager, resolveModelScopeWithDiagnostics, type AgentSession, type ScopedModel } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { loadConfig, loadGlobalPreferences, piArkAgentDir, saveModelPresetSettings, saveSessionAutomationSettings, type WorkspaceDefinition } from "./config.js";
import { validateSessionAutomationSettings, type SessionAutomationSettings } from "./session-automation-settings.js";
import { resolveModelPreset, resolveModelPresetTier, type ModelPreset, type ModelPresetSettings, type ModelPresetTier, type PresetThinkingLevel } from "./model-presets.js";
import { loadWorkspaceModelPresetSettings, loadWorkspaceModelSettings, pruneWorkspaceModelProviderReferences, referenceTargetsProvider, saveWorkspaceModelPresetSettings, saveWorkspaceModelSettings, validateWorkspaceModelPresetSettings } from "./workspace-model-settings.js";
import { applyCacheRetention, cacheRetention } from "./cache-retention.js";
import type { AuthFlowInteraction } from "./auth-flows.js";
import { createProviderPluginConfig, forgetProviderInstanceModelCache, loadProviderInstances, loadProviderModelCache, loadProviderPlugins, persistProviderModelCaches, providerInstanceModelCache, providerInstanceStatePath, providerPluginDir, saveProviderInstances, uniqueProviderInstanceId, type ProviderInstance, type ProviderModelCache, type ProviderPlugin, type ProviderPluginsResponse } from "./provider-plugins.js";

export interface GlobalAgentDefaultsInput {
  steeringMode: "all" | "one-at-a-time";
  followUpMode: "all" | "one-at-a-time";
  compactionEnabled: boolean;
  retryEnabled: boolean;
}

export interface GlobalSettingsInput extends GlobalAgentDefaultsInput {
  provider: string;
  model: string;
  thinkingLevel: ModelThinkingLevel;
  apiKey?: string;
}

export interface ModelPreferencesInput {
  enabledModels: string[];
  defaultProvider: string;
  defaultModel: string;
  thinkingLevel: ModelThinkingLevel;
  /** When set, the preferences belong to that workspace instead of the installation. */
  workspaceId?: string;
}

/** Which settings file supplied the model scope a caller resolves against. */
export type ModelScopeSource = "workspace" | "global";

type AvailableModel = ReturnType<ModelRuntime["getAvailableSnapshot"]>[number];

export interface ModelScopeResolution {
  available: readonly AvailableModel[];
  enabled: readonly AvailableModel[];
  scopedModels: ScopedModel[];
  source: ModelScopeSource;
  /** Default provider of the resolved scope, before the enabled list is applied. */
  defaultProvider: string;
  defaultModel: string;
  thinkingLevel: ModelThinkingLevel;
}

export interface ModelPreferencesResponse {
  models: Array<{ provider: string; providerName: string; id: string; name: string; reasoning: boolean; contextWindow: number; thinkingLevels: ModelThinkingLevel[]; enabled: boolean }>;
  defaultProvider: string;
  defaultModel: string;
  thinkingLevel: ModelThinkingLevel;
  source: ModelScopeSource;
}

export interface ModelPresetsResponse extends ModelPresetSettings {
  source: ModelScopeSource;
}

const MODEL_REFRESH_TIMEOUT_MS = 30_000;

export function createGlobalSettingsManager(cwd: string): SettingsManager {
  const manager = SettingsManager.create(cwd, piArkAgentDir, { projectTrusted: false });
  keepStreamingCacheWarming(manager);
  return manager;
}

/**
 * pi 1.5.1 moved the default cache warming mode from `streaming` to `idle`, which keeps prompt caches warm
 * for up to 30 minutes after a run. Ark Code keeps the streaming behavior unless the settings file names a
 * mode, so upgrading the SDK does not add background requests on its own.
 */
function keepStreamingCacheWarming(manager: SettingsManager): void {
  if (manager.getSettings().cacheWarming !== undefined) return;
  manager.setCacheWarmingMode("streaming");
}

export class SettingsService {
  private providerPlugins: ProviderPlugin[] = [];
  private providerInstances: ProviderInstance[] = [];
  private providerPluginDiagnostics: Array<{ path: string; message: string }> = [];
  private providerInstanceIds = new Set<string>();

  private constructor(private readonly manager: SettingsManager, private readonly models: ModelRuntime) {}

  static async create(cwd: string): Promise<SettingsService> {
    const agentDir = piArkAgentDir;
    const manager = createGlobalSettingsManager(cwd);
    const models = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), refreshOnCreate: true });
    applyCacheRetention(models);
    cacheRetention.setDefault((await loadConfig()).preferences.cacheRetention);
    const service = new SettingsService(manager, models);
    await service.reloadProviderPlugins();
    // The saved catalogs are already in place, so the freshness request runs without holding up the server.
    void service.refreshProviderCatalogs([...service.providerInstanceIds]).catch(() => undefined);
    return service;
  }

  /** Runtime shared with Agent Sessions so per-request settings reach every model call. */
  get modelRuntime(): ModelRuntime {
    return this.models;
  }

  async reloadProviderPlugins(): Promise<void> {
    const catalog = await loadProviderPlugins();
    const instanceState = await loadProviderInstances();
    const stored = await loadProviderModelCache();
    this.providerPlugins = catalog.plugins;
    this.providerInstances = instanceState.state.instances;
    this.providerPluginDiagnostics = [...catalog.errors, ...instanceState.errors];
    const plugins = new Map(this.providerPlugins.map((plugin) => [plugin.id, plugin]));
    for (const providerId of this.providerInstanceIds) this.models.unregisterProvider(providerId);
    this.providerInstanceIds.clear();
    const registrations: Array<{ instance: ProviderInstance; plugin: ProviderPlugin; cache: ProviderModelCache }> = [];
    for (const instance of this.providerInstances) {
      const plugin = plugins.get(instance.plugin);
      if (!plugin) {
        this.providerPluginDiagnostics.push({ path: providerInstanceStatePath, message: `Provider "${instance.name}" uses missing plugin "${instance.plugin}"` });
        continue;
      }
      registrations.push({ instance, plugin, cache: providerInstanceModelCache(plugin, instance, stored) });
    }
    for (const { instance, plugin, cache } of registrations) {
      try {
        this.models.registerProvider(instance.id, createProviderPluginConfig(plugin, instance, cache, persistProviderModelCaches));
        this.providerInstanceIds.add(instance.id);
      } catch (error) {
        this.providerPluginDiagnostics.push({ path: plugin.path, message: error instanceof Error ? error.message : String(error) });
      }
    }
    persistProviderModelCaches();
    await this.applyProviderModelCaches();
  }

  /** Restores the registered instance catalogs so model lists are complete before the first network request. */
  private async applyProviderModelCaches(): Promise<void> {
    if (this.providerInstanceIds.size === 0) return;
    await this.models.refresh({ allowNetwork: false, providers: [...this.providerInstanceIds] });
  }

  /** Fetches the catalogs of the given instances so their models appear without a manual refresh. */
  private async refreshProviderCatalogs(providerIds: string[]): Promise<void> {
    if (providerIds.length === 0 || process.env.PI_OFFLINE !== undefined) return;
    await this.models.refresh({ allowNetwork: true, force: true, providers: providerIds, signal: AbortSignal.timeout(MODEL_REFRESH_TIMEOUT_MS) });
  }

  async getProviderPlugins(): Promise<ProviderPluginsResponse> {
    const catalog = await loadProviderPlugins();
    const instanceState = await loadProviderInstances();
    const plugins = new Set(catalog.plugins.map((plugin) => plugin.id));
    const missing = instanceState.state.instances
      .filter((instance) => !plugins.has(instance.plugin))
      .map((instance) => ({ path: providerInstanceStatePath, message: `Provider "${instance.name}" uses missing plugin "${instance.plugin}"` }));
    return { directory: providerPluginDir, plugins: catalog.plugins, errors: [...catalog.errors, ...instanceState.errors, ...missing, ...this.providerPluginDiagnostics.filter((diagnostic) => !catalog.errors.some((error) => error.path === diagnostic.path && error.message === diagnostic.message) && !instanceState.errors.some((error) => error.path === diagnostic.path && error.message === diagnostic.message) && !missing.some((error) => error.message === diagnostic.message))] };
  }

  async createProviderInstance(input: { pluginId?: unknown; name?: unknown; apiKey?: unknown }) {
    const pluginId = typeof input.pluginId === "string" ? input.pluginId.trim() : "";
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (!pluginId) throw Object.assign(new Error("A provider plugin is required"), { statusCode: 400 });
    if (!name) throw Object.assign(new Error("Provider name is required"), { statusCode: 400 });
    if (name.length > 80) throw Object.assign(new Error("Provider name must be 80 characters or fewer"), { statusCode: 400 });
    await this.reloadProviderPlugins();
    const plugin = this.providerPlugins.find((candidate) => candidate.id === pluginId);
    if (!plugin) throw Object.assign(new Error("Provider plugin is not installed"), { statusCode: 400 });
    const taken = new Set([...this.models.getProviders().map((provider) => provider.id), ...this.providerInstances.map((instance) => instance.id)]);
    const id = uniqueProviderInstanceId(name, taken);
    const instance: ProviderInstance = { id, name, plugin: plugin.id };
    const cache = providerInstanceModelCache(plugin, instance);
    this.models.registerProvider(id, createProviderPluginConfig(plugin, instance, cache, persistProviderModelCaches));
    try {
      if (apiKey) await this.models.login(id, "api_key", {
        prompt: async (prompt) => {
          if (prompt.type === "text" || prompt.type === "secret") return apiKey;
          if (prompt.type === "select" && prompt.options.length === 1) return prompt.options[0].id;
          throw new Error("This provider requires an interactive pi /login flow");
        },
        notify: () => undefined,
      });
      await saveProviderInstances({ version: 1, instances: [...this.providerInstances, instance] });
    } catch (error) {
      this.models.unregisterProvider(id);
      await this.models.logout(id).catch(() => undefined);
      throw error;
    }
    this.providerInstances = [...this.providerInstances, instance];
    this.providerInstanceIds.add(id);
    await this.refreshProviderCatalogs([id]);
    return { providerId: id, global: await this.getGlobal(), preferences: await this.getModelPreferences() };
  }

  async deleteProviderInstance(providerId: string) {
    const instance = this.providerInstances.find((candidate) => candidate.id === providerId);
    if (!instance) throw Object.assign(new Error("Provider instance not found"), { statusCode: 404 });
    const preferences = await this.getModelPreferences();
    const enabledReferences = new Set(preferences.models.filter((model) => model.enabled).map((model) => `${model.provider}/${model.id}`));
    const keptPatterns = (this.manager.getEnabledModels() ?? []).filter((pattern) => !referenceTargetsProvider(pattern, providerId));
    await this.models.logout(providerId).catch(() => undefined);
    this.models.unregisterProvider(providerId);
    this.providerInstanceIds.delete(providerId);
    forgetProviderInstanceModelCache(providerId);
    this.providerInstances = this.providerInstances.filter((candidate) => candidate.id !== providerId);
    await pruneWorkspaceModelProviderReferences(providerId);
    await saveProviderInstances({ version: 1, instances: this.providerInstances });
    persistProviderModelCaches();
    const remaining = this.models.getAvailableSnapshot();
    const enabled = remaining.filter((model) => enabledReferences.has(`${model.provider}/${model.id}`));
    const selected = enabled.length > 0 ? enabled : remaining.slice(0, 1);
    if (selected.length > 0) {
      const configured = selected.find((model) => model.provider === preferences.defaultProvider && model.id === preferences.defaultModel) || selected[0];
      const stored = enabled.length > 0 && keptPatterns.length > 0 ? keptPatterns : selected.map((model) => `${model.provider}/${model.id}`);
      this.manager.setEnabledModels(enabled.length === remaining.length ? undefined : stored);
      this.manager.setDefaultModelAndProvider(configured.provider, configured.id);
      this.manager.setDefaultThinkingLevel(clampThinkingLevel(configured, preferences.thinkingLevel));
      await this.manager.flush();
      const errors = this.manager.drainErrors();
      if (errors.length) throw new Error(errors.map(({ error }) => error.message).join("; "));
    }
    return { global: await this.getGlobal(), preferences: await this.getModelPreferences() };
  }

  /** Resolves the workspace settings file of an id; `undefined` means the installation scope. */
  private async workspaceForModelSettings(workspaceId?: string): Promise<WorkspaceDefinition | undefined> {
    if (!workspaceId) return undefined;
    const workspace = (await loadConfig()).workspaces.find((candidate) => candidate.id === workspaceId);
    if (!workspace) throw Object.assign(new Error("Unknown workspace"), { statusCode: 404 });
    return workspace;
  }

  /**
   * Resolves the model scope a Session runs with. The workspace `models` key wins when the file has one;
   * a reference whose model is no longer available is dropped, and a workspace scope that resolves to
   * nothing falls back to the installation scope.
   */
  async getModelScope(workspaceId?: string): Promise<ModelScopeResolution> {
    await this.manager.reload();
    const workspace = await this.workspaceForModelSettings(workspaceId);
    const workspaceModels = workspace ? await loadWorkspaceModelSettings(workspace) : undefined;
    if (workspaceModels) {
      const resolved = await resolveModelScopeWithDiagnostics(workspaceModels.enabledModels, this.models, { signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      const available = this.models.getAvailableSnapshot();
      const availableReferences = new Set(available.map((model) => `${model.provider}/${model.id}`));
      const seen = new Set<string>();
      // A model stays in the scope once, even when two patterns name it with different thinking levels.
      const scopedModels = (resolved?.scopedModels ?? []).filter(({ model }) => {
        const reference = `${model.provider}/${model.id}`;
        if (!availableReferences.has(reference) || seen.has(reference)) return false;
        seen.add(reference);
        return true;
      });
      if (scopedModels.length > 0) return {
        available,
        enabled: scopedModels.map(({ model }) => model),
        scopedModels: scopedModels.length === available.length ? [] : scopedModels,
        source: "workspace",
        defaultProvider: workspaceModels.defaultProvider,
        defaultModel: workspaceModels.defaultModel,
        thinkingLevel: workspaceModels.thinkingLevel,
      };
    }
    const patterns = this.manager.getEnabledModels();
    const globalScope = {
      source: "global" as const,
      defaultProvider: this.manager.getDefaultProvider() ?? "",
      defaultModel: this.manager.getDefaultModel() ?? "",
      thinkingLevel: (this.manager.getDefaultThinkingLevel() ?? "medium") as ModelThinkingLevel,
    };
    if (!patterns?.length) {
      const available = this.models.getAvailableSnapshot();
      return { available, enabled: available, scopedModels: [], ...globalScope };
    }
    const resolved = await resolveModelScopeWithDiagnostics(patterns, this.models, { signal: AbortSignal.timeout(15_000) });
    const available = this.models.getAvailableSnapshot();
    if (resolved.scopedModels.length === 0 || resolved.scopedModels.length === available.length) return { available, enabled: available, scopedModels: [], ...globalScope };
    return { available, enabled: resolved.scopedModels.map(({ model }) => model), scopedModels: resolved.scopedModels, ...globalScope };
  }

  async getGlobal(workspaceId?: string) {
    const scope = await this.getModelScope(workspaceId);
    const arkConfig = await loadConfig();
    const configuredProvider = scope.defaultProvider;
    const configuredModel = scope.defaultModel;
    const configured = scope.enabled.find((model) => model.provider === configuredProvider && model.id === configuredModel);
    const fallback = configured || scope.enabled[0];
    const provider = fallback?.provider || configuredProvider || "";
    const modelId = fallback?.id || configuredModel || "";
    const model = fallback || this.models.getModel(provider, modelId);
    const configuredThinking = scope.thinkingLevel;
    const instances = new Map(this.providerInstances.map((instance) => [instance.id, instance]));
    const plugins = new Map(this.providerPlugins.map((plugin) => [plugin.id, plugin]));
    return {
      ...arkConfig.preferences,
      provider,
      model: modelId,
      thinkingLevel: model ? clampThinkingLevel(model, configuredThinking) : "off",
      steeringMode: this.manager.getSteeringMode(),
      followUpMode: this.manager.getFollowUpMode(),
      compactionEnabled: this.manager.getCompactionEnabled(),
      retryEnabled: this.manager.getRetryEnabled(),
      providers: this.models.getProviders().map((provider) => {
        const auth = this.models.getProviderAuthStatus(provider.id);
        const subscription = provider.auth.oauth?.isSubscription ? provider.auth.oauth : undefined;
        const instance = instances.get(provider.id);
        const plugin = instance ? plugins.get(instance.plugin) : undefined;
        return { id: provider.id, name: provider.name, configured: auth.configured, authSource: auth.source, authLabel: auth.label, canDisconnect: auth.source === "stored", supportsSubscription: Boolean(subscription), subscriptionName: subscription?.name, subscriptionLoginLabel: subscription?.loginLabel, usingSubscription: this.models.isUsingSubscription(provider.id), custom: Boolean(instance), plugin: instance?.plugin, pluginName: plugin?.name, pluginAvailable: Boolean(instance && plugin) };
      }).sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name)),
    };
  }

  getModels(providerId: string) {
    if (!this.models.getProvider(providerId)) throw Object.assign(new Error("Unknown provider"), { statusCode: 400 });
    return this.models.getModels(providerId).map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      contextWindow: model.contextWindow,
      input: model.input,
      thinkingLevels: getSupportedThinkingLevels(model),
    }));
  }

  /** Validates tier models against the enabled model list, then stores the preset list for one workspace or the installation. */
  async saveModelPresets(input: unknown, workspaceId?: string): Promise<ModelPresetSettings> {
    const presets = validateWorkspaceModelPresetSettings(input);
    const workspace = await this.workspaceForModelSettings(workspaceId);
    const scope = await this.getModelScope(workspaceId);
    const enabled = new Map(scope.enabled.map((model) => [`${model.provider}/${model.id}`, model]));
    for (const preset of presets.presets) for (const tier of preset.tiers) {
      if (!tier.model) continue;
      const model = enabled.get(`${tier.model.provider}/${tier.model.id}`);
      if (!model) throw Object.assign(new Error(`Tier "${tier.name}" in model preset "${preset.name}" uses a model that is not enabled`), { statusCode: 400 });
      if (!tier.thinkingLevel || !getSupportedThinkingLevels(model).includes(tier.thinkingLevel)) throw Object.assign(new Error(`Tier "${tier.name}" in model preset "${preset.name}" uses a thinking level that the model does not support`), { statusCode: 400 });
    }
    return workspace ? saveWorkspaceModelPresetSettings(workspace, presets) : saveModelPresetSettings(presets);
  }

  /** Reads the preset list of a workspace, or the installation preset list when the workspace has no `modelPresets` key. */
  async getModelPresets(workspaceId?: string): Promise<ModelPresetsResponse> {
    const workspace = await this.workspaceForModelSettings(workspaceId);
    const workspacePresets = workspace ? await loadWorkspaceModelPresetSettings(workspace) : undefined;
    if (workspacePresets) return { ...workspacePresets, source: "workspace" };
    return { ...(await loadGlobalPreferences()).modelPresets, source: "global" };
  }

  /** Resolves a delegation tier to the model and thinking level a child Session runs with. */
  async resolveModelTier(input: { workspaceId?: string; presetId?: string; tierName?: string; parentModel: NonNullable<AgentSession["model"]>; parentThinkingLevel: ModelThinkingLevel }): Promise<{ preset: ModelPreset; tier: ModelPresetTier; model: NonNullable<AgentSession["model"]>; thinkingLevel: PresetThinkingLevel }> {
    const presets = await this.getModelPresets(input.workspaceId);
    const preset = resolveModelPreset(presets, input.presetId);
    const tier = resolveModelPresetTier(preset, input.tierName);
    const model = tier.model ? await this.resolveModel(tier.model.provider, tier.model.id, input.workspaceId) : input.parentModel;
    const thinkingLevel = clampThinkingLevel(model, tier.thinkingLevel ?? input.parentThinkingLevel) as PresetThinkingLevel;
    return { preset, tier, model, thinkingLevel };
  }

  /** Validates the utility model against all available models, then stores the automation settings. */
  async saveSessionAutomation(input: unknown): Promise<SessionAutomationSettings> {
    const automation = validateSessionAutomationSettings(input);
    if (automation.utilityModel) {
      const { provider, id } = automation.utilityModel;
      if (!this.models.getAvailableSnapshot().some((model) => model.provider === provider && model.id === id)) throw Object.assign(new Error("Utility model must be an available model"), { statusCode: 400 });
    }
    return saveSessionAutomationSettings(automation);
  }

  async getModelPreferences(workspaceId?: string): Promise<ModelPreferencesResponse> {
    const scope = await this.getModelScope(workspaceId);
    const enabledReferences = new Set(scope.enabled.map((model) => `${model.provider}/${model.id}`));
    const defaultModel = scope.enabled.find((model) => model.provider === scope.defaultProvider && model.id === scope.defaultModel) || scope.enabled[0];
    const providerNames = new Map(this.models.getProviders().map((provider) => [provider.id, provider.name]));
    return {
      models: scope.available.map((model) => ({ provider: model.provider, providerName: providerNames.get(model.provider) || model.provider, id: model.id, name: model.name, reasoning: model.reasoning, contextWindow: model.contextWindow, thinkingLevels: getSupportedThinkingLevels(model), enabled: enabledReferences.has(`${model.provider}/${model.id}`) })),
      defaultProvider: defaultModel?.provider || "",
      defaultModel: defaultModel?.id || "",
      thinkingLevel: defaultModel ? clampThinkingLevel(defaultModel, scope.thinkingLevel) : "off",
      source: scope.source,
    };
  }

  /** Reloads `models.json` and fetches provider catalogs so new models appear without a service restart. */
  async refreshModels(workspaceId?: string) {
    const previous = new Set(this.models.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`));
    const allowNetwork = process.env.PI_OFFLINE === undefined;
    const result = await this.models.refresh({ allowNetwork, force: true, signal: AbortSignal.timeout(MODEL_REFRESH_TIMEOUT_MS) });
    const added = this.models.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`).filter((reference) => !previous.has(reference));
    return {
      preferences: await this.getModelPreferences(workspaceId),
      added,
      errors: [...result.errors].map(([provider, error]) => ({ provider, message: error instanceof Error ? error.message : String(error) })),
    };
  }

  async getSessionModels(workspaceId?: string) {
    const scope = await this.getModelScope(workspaceId);
    const providerNames = new Map(this.models.getProviders().map((provider) => [provider.id, provider.name]));
    return scope.enabled.map((model) => ({ provider: model.provider, providerName: providerNames.get(model.provider) || model.provider, id: model.id, name: model.name, reasoning: model.reasoning, contextWindow: model.contextWindow, thinkingLevels: getSupportedThinkingLevels(model) }));
  }

  /**
   * Resolves the model a Session starts with. `thinkingLevel` is set only when the workspace file names
   * one, so the installation path keeps the pi settings default and its per-model override.
   */
  async getSessionModelConfiguration(workspaceId?: string): Promise<{ model: ReturnType<ModelRuntime["getModel"]>; scopedModels: ScopedModel[]; thinkingLevel?: ModelThinkingLevel }> {
    const scope = await this.getModelScope(workspaceId);
    const model = scope.enabled.find((candidate) => candidate.provider === scope.defaultProvider && candidate.id === scope.defaultModel) || scope.enabled[0];
    return { model, scopedModels: scope.scopedModels, thinkingLevel: scope.source === "workspace" && model ? clampThinkingLevel(model, scope.thinkingLevel) : undefined };
  }

  async resolveModel(providerId: string, modelId: string, workspaceId?: string) {
    const scope = await this.getModelScope(workspaceId);
    const model = scope.enabled.find((candidate) => candidate.provider === providerId && candidate.id === modelId);
    if (!model) throw Object.assign(new Error("Model is not enabled or available"), { statusCode: 400 });
    return model;
  }

  getModelContextWindow(providerId: string, modelId: string): number | undefined {
    return this.models.getModel(providerId, modelId)?.contextWindow;
  }

  async loginSubscription(providerId: string, interaction: AuthFlowInteraction): Promise<void> {
    const provider = this.models.getProvider(providerId);
    if (!provider?.auth.oauth?.isSubscription) throw Object.assign(new Error("Provider does not support subscription login"), { statusCode: 400 });
    await this.models.login(providerId, "oauth", interaction, { getDeviceId: () => this.manager.getOrCreateDeviceId() });
  }

  async loginApiKey(providerId: string, apiKey: string) {
    if (!this.models.getProvider(providerId)) throw Object.assign(new Error("Unknown provider"), { statusCode: 400 });
    const value = apiKey?.trim();
    if (!value) throw Object.assign(new Error("API key is required"), { statusCode: 400 });
    await this.models.login(providerId, "api_key", {
      prompt: async (prompt) => {
        if (prompt.type === "text" || prompt.type === "secret") return value;
        if (prompt.type === "select" && prompt.options.length === 1) return prompt.options[0].id;
        throw new Error("This provider requires an interactive pi /login flow");
      },
      notify: () => undefined,
    });
    return this.getGlobal();
  }

  async disconnectProvider(providerId: string) {
    if (!this.models.getProvider(providerId)) throw Object.assign(new Error("Unknown provider"), { statusCode: 400 });
    if (this.models.getProviderAuthStatus(providerId).source !== "stored") throw Object.assign(new Error("This provider does not use a saved credential"), { statusCode: 400 });
    const preferences = await this.getModelPreferences();
    const enabledReferences = new Set(preferences.models.filter((model) => model.enabled).map((model) => `${model.provider}/${model.id}`));
    const keptPatterns = (this.manager.getEnabledModels() ?? []).filter((pattern) => !referenceTargetsProvider(pattern, providerId));
    await this.models.logout(providerId);
    await pruneWorkspaceModelProviderReferences(providerId);
    const remaining = this.models.getAvailableSnapshot();
    const enabled = remaining.filter((model) => enabledReferences.has(`${model.provider}/${model.id}`));
    const selected = enabled.length > 0 ? enabled : remaining.slice(0, 1);
    if (selected.length > 0) {
      const configured = selected.find((model) => model.provider === preferences.defaultProvider && model.id === preferences.defaultModel) || selected[0];
      const stored = enabled.length > 0 && keptPatterns.length > 0 ? keptPatterns : selected.map((model) => `${model.provider}/${model.id}`);
      this.manager.setEnabledModels(enabled.length === remaining.length ? undefined : stored);
      this.manager.setDefaultModelAndProvider(configured.provider, configured.id);
      this.manager.setDefaultThinkingLevel(clampThinkingLevel(configured, preferences.thinkingLevel));
      await this.manager.flush();
      const errors = this.manager.drainErrors();
      if (errors.length) throw new Error(errors.map(({ error }) => error.message).join("; "));
    }
    return this.getGlobal();
  }

  /**
   * Stores the model scope of a workspace when `workspaceId` is present, so a Session of that workspace
   * resolves its models from the workspace file. Without it the installation defaults keep changing.
   */
  async saveModelPreferences(input: ModelPreferencesInput) {
    if (!Array.isArray(input.enabledModels) || input.enabledModels.some((reference) => typeof reference !== "string" || !reference.trim())) throw Object.assign(new Error("Invalid enabled model list"), { statusCode: 400 });
    const workspace = await this.workspaceForModelSettings(input.workspaceId);
    const available = this.models.getAvailableSnapshot();
    const availableByReference = new Map(available.map((model) => [`${model.provider}/${model.id}`, model]));
    const enabledReferences = [...new Set(input.enabledModels)];
    if (enabledReferences.length === 0) throw Object.assign(new Error("Select at least one model"), { statusCode: 400 });
    if (enabledReferences.some((reference) => !availableByReference.has(reference))) throw Object.assign(new Error("Enabled model is not available"), { statusCode: 400 });
    const defaultReference = `${input.defaultProvider}/${input.defaultModel}`;
    const defaultModel = availableByReference.get(defaultReference);
    if (!defaultModel || !enabledReferences.includes(defaultReference)) throw Object.assign(new Error("Default model must be enabled"), { statusCode: 400 });
    if (!getSupportedThinkingLevels(defaultModel).includes(input.thinkingLevel)) throw Object.assign(new Error("Thinking level is not supported by the default model"), { statusCode: 400 });
    if (workspace) {
      await saveWorkspaceModelSettings(workspace, { enabledModels: enabledReferences, defaultProvider: input.defaultProvider, defaultModel: input.defaultModel, thinkingLevel: input.thinkingLevel });
      return this.getModelPreferences(workspace.id);
    }
    this.manager.setEnabledModels(enabledReferences.length === available.length ? undefined : enabledReferences);
    this.manager.setDefaultModelAndProvider(input.defaultProvider, input.defaultModel);
    this.manager.setDefaultThinkingLevel(input.thinkingLevel);
    await this.manager.flush();
    const errors = this.manager.drainErrors();
    if (errors.length) throw new Error(errors.map(({ error }) => error.message).join("; "));
    return this.getModelPreferences();
  }

  async saveAgentDefaults(input: GlobalAgentDefaultsInput) {
    if (!(["all", "one-at-a-time"] as const).includes(input.steeringMode) || !(["all", "one-at-a-time"] as const).includes(input.followUpMode)) throw Object.assign(new Error("Invalid message queue mode"), { statusCode: 400 });
    if (typeof input.compactionEnabled !== "boolean" || typeof input.retryEnabled !== "boolean") throw Object.assign(new Error("Invalid agent default setting"), { statusCode: 400 });
    this.manager.setSteeringMode(input.steeringMode);
    this.manager.setFollowUpMode(input.followUpMode);
    this.manager.setCompactionEnabled(input.compactionEnabled);
    this.manager.setRetryEnabled(input.retryEnabled);
    await this.manager.flush();
    const errors = this.manager.drainErrors();
    if (errors.length) throw new Error(errors.map(({ error }) => error.message).join("; "));
    return input;
  }

  async saveGlobal(input: GlobalSettingsInput) {
    const provider = this.models.getProvider(input.provider);
    if (!provider) throw Object.assign(new Error("Unknown provider"), { statusCode: 400 });
    const apiKey = input.apiKey?.trim();
    if (apiKey) await this.loginApiKey(input.provider, apiKey);
    if (!(await this.models.checkAuth(input.provider))) throw Object.assign(new Error("Configure this provider with an API key or pi /login before selecting it"), { statusCode: 400 });
    const model = this.models.getModel(input.provider, input.model);
    if (!model) throw Object.assign(new Error("Model does not belong to the selected provider"), { statusCode: 400 });
    const patterns = this.manager.getEnabledModels();
    if (patterns?.length) {
      const scope = await this.getModelScope();
      if (!scope.enabled.some((candidate) => candidate.provider === input.provider && candidate.id === input.model)) this.manager.setEnabledModels([...patterns, `${input.provider}/${input.model}`]);
    }
    if (!getSupportedThinkingLevels(model).includes(input.thinkingLevel)) throw Object.assign(new Error("Thinking level is not supported by the selected model"), { statusCode: 400 });
    if (!(["all", "one-at-a-time"] as const).includes(input.steeringMode) || !(["all", "one-at-a-time"] as const).includes(input.followUpMode)) throw Object.assign(new Error("Invalid message queue mode"), { statusCode: 400 });

    this.manager.setDefaultModelAndProvider(input.provider, input.model);
    this.manager.setDefaultThinkingLevel(input.thinkingLevel);
    this.manager.setSteeringMode(input.steeringMode);
    this.manager.setFollowUpMode(input.followUpMode);
    this.manager.setCompactionEnabled(input.compactionEnabled);
    this.manager.setRetryEnabled(input.retryEnabled);
    await this.manager.flush();
    const errors = this.manager.drainErrors();
    if (errors.length) throw new Error(errors.map(({ error }) => error.message).join("; "));
    return this.getGlobal();
  }
}

