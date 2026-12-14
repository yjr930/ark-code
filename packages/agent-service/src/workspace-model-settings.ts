import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { loadConfig, type WorkspaceDefinition } from "./config.js";
import { normalizeModelPresetSettings, THINKING_LEVELS, validateModelPresetSettings, type ModelPresetSettings } from "./model-presets.js";
import { awaitWorkspaceSettingsFileWrites, isWorkspaceSettingsRecord, readWorkspaceSettingsFile, updateWorkspaceSettingsFile, writeWorkspaceSettingsFile, type WorkspaceSettingsFile } from "./workspace-settings-file.js";

/** The `models` key of a workspace settings file: the model scope this workspace runs with. */
export interface WorkspaceModelSettings {
  /** `<provider>/<model-id>` references, optionally followed by `:<thinking-level>`. */
  enabledModels: string[];
  defaultProvider: string;
  defaultModel: string;
  thinkingLevel: ModelThinkingLevel;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function fail(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

/**
 * True when a stored model reference can only match models of the given provider.
 * The reference may carry a `:<thinking-level>` suffix, which is stripped before the comparison.
 */
export function referenceTargetsProvider(reference: string, providerId: string): boolean {
  const target = reference.split(":")[0];
  return target === providerId || target.startsWith(`${providerId}/`);
}

function normalizeThinkingLevel(value: unknown): ModelThinkingLevel | undefined {
  return THINKING_LEVELS.includes(value as ModelThinkingLevel) ? value as ModelThinkingLevel : undefined;
}

function normalizeReferences(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const references = value.map(text).filter(Boolean);
  return references.length === value.length ? references : undefined;
}

/** Returns the workspace model scope, or `undefined` when the key is absent or unusable and the workspace inherits the installation default. */
export function normalizeWorkspaceModelSettings(input: unknown): WorkspaceModelSettings | undefined {
  if (!isWorkspaceSettingsRecord(input)) return undefined;
  const enabledModels = normalizeReferences(input.enabledModels);
  const defaultProvider = text(input.defaultProvider);
  const defaultModel = text(input.defaultModel);
  const thinkingLevel = normalizeThinkingLevel(input.thinkingLevel);
  if (!enabledModels || !defaultProvider || !defaultModel || !thinkingLevel) return undefined;
  return { enabledModels, defaultProvider, defaultModel, thinkingLevel };
}

/** Validates a `models` key written by the browser, so an invalid value never reaches the file. */
export function validateWorkspaceModelSettings(input: unknown): WorkspaceModelSettings {
  if (!isWorkspaceSettingsRecord(input)) fail("Invalid workspace model settings");
  if (!Array.isArray(input.enabledModels)) fail("Invalid enabled model list");
  const enabledModels = input.enabledModels.map(text);
  if (enabledModels.some((reference) => !reference)) fail("Invalid enabled model list");
  if (enabledModels.length === 0) fail("Select at least one model");
  const defaultProvider = text(input.defaultProvider);
  const defaultModel = text(input.defaultModel);
  if (!defaultProvider || !defaultModel) fail("A default model is required");
  const thinkingLevel = normalizeThinkingLevel(input.thinkingLevel);
  if (!thinkingLevel) fail("Invalid thinking level");
  return { enabledModels: [...new Set(enabledModels)], defaultProvider, defaultModel, thinkingLevel };
}

/** Reads the `models` key; `undefined` means the workspace inherits the installation model scope. */
export async function loadWorkspaceModelSettings(workspace: WorkspaceDefinition): Promise<WorkspaceModelSettings | undefined> {
  await awaitWorkspaceSettingsFileWrites(workspace);
  const file = await readWorkspaceSettingsFile(workspace);
  if (!file || !Object.hasOwn(file, "models") || file.models === null) return undefined;
  return normalizeWorkspaceModelSettings(file.models);
}

/** Writes the `models` key and leaves every other key of the file in place. */
export async function saveWorkspaceModelSettings(workspace: WorkspaceDefinition, input: unknown): Promise<WorkspaceModelSettings> {
  const models = validateWorkspaceModelSettings(input);
  await updateWorkspaceSettingsFile(workspace, async (file) => {
    file.version = typeof file.version === "number" ? file.version : 1;
    file.models = models;
    await writeWorkspaceSettingsFile(workspace, file);
  });
  return models;
}

/** Removes the `models` key so the workspace inherits the installation model scope again. */
export async function clearWorkspaceModelSettings(workspace: WorkspaceDefinition): Promise<void> {
  await updateWorkspaceSettingsFile(workspace, async (file) => {
    if (!Object.hasOwn(file, "models")) return;
    delete file.models;
    await writeWorkspaceSettingsFile(workspace, file);
  });
}

/** Validates a `modelPresets` key written by the browser; the rules match the installation preset list. */
export function validateWorkspaceModelPresetSettings(input: unknown): ModelPresetSettings {
  return validateModelPresetSettings(input);
}

/** Reads the `modelPresets` key; `undefined` means the workspace inherits the installation preset list. */
export async function loadWorkspaceModelPresetSettings(workspace: WorkspaceDefinition): Promise<ModelPresetSettings | undefined> {
  await awaitWorkspaceSettingsFileWrites(workspace);
  const file = await readWorkspaceSettingsFile(workspace);
  if (!file || !Object.hasOwn(file, "modelPresets") || file.modelPresets === null) return undefined;
  return normalizeModelPresetSettings(file.modelPresets);
}

/** Writes the `modelPresets` key and leaves every other key of the file in place. */
export async function saveWorkspaceModelPresetSettings(workspace: WorkspaceDefinition, input: ModelPresetSettings): Promise<ModelPresetSettings> {
  const settings = normalizeModelPresetSettings(input);
  await updateWorkspaceSettingsFile(workspace, async (file) => {
    file.version = typeof file.version === "number" ? file.version : 1;
    file.modelPresets = settings;
    await writeWorkspaceSettingsFile(workspace, file);
  });
  return settings;
}

/** Removes the `modelPresets` key so the workspace inherits the installation preset list again. */
export async function clearWorkspaceModelPresetSettings(workspace: WorkspaceDefinition): Promise<void> {
  await updateWorkspaceSettingsFile(workspace, async (file) => {
    if (!Object.hasOwn(file, "modelPresets")) return;
    delete file.modelPresets;
    await writeWorkspaceSettingsFile(workspace, file);
  });
}

type ReadWorkspaceSettingsFile = WorkspaceSettingsFile | undefined;

function fileReferencesProvider(file: ReadWorkspaceSettingsFile, providerId: string): boolean {
  if (!file) return false;
  const models = file.models;
  if (Object.hasOwn(file, "models") && isWorkspaceSettingsRecord(models)) {
    const references = Array.isArray(models.enabledModels) ? models.enabledModels.filter((reference): reference is string => typeof reference === "string") : [];
    if (references.some((reference) => referenceTargetsProvider(reference, providerId))) return true;
    if (typeof models.defaultProvider === "string" && models.defaultProvider.trim() === providerId) return true;
  }
  return false;
}

function presetsReferenceProvider(file: ReadWorkspaceSettingsFile, providerId: string): boolean {
  if (!file || !Object.hasOwn(file, "modelPresets")) return false;
  const presets = normalizeModelPresetSettings(file.modelPresets);
  return presets.presets.some((preset) => preset.tiers.some((tier) => tier.model?.provider === providerId));
}

/**
 * Drops the model keys that name a removed provider from every registered workspace file.
 * The `models` key goes when its enabled list or default provider names the provider; the
 * `modelPresets` key goes when any tier names it. Other keys of the file stay untouched.
 * Returns the ids of the workspaces whose file changed.
 */
export async function pruneWorkspaceModelProviderReferences(providerId: string): Promise<string[]> {
  const config = await loadConfig();
  const pruned: string[] = [];
  for (const workspace of config.workspaces) {
    const changed = await updateWorkspaceSettingsFile(workspace, async (file) => {
      const dropModels = fileReferencesProvider(file, providerId);
      const dropPresets = presetsReferenceProvider(file, providerId);
      if (!dropModels && !dropPresets) return false;
      if (dropModels) delete file.models;
      if (dropPresets) delete file.modelPresets;
      await writeWorkspaceSettingsFile(workspace, file);
      return true;
    });
    if (changed) pruned.push(workspace.id);
  }
  return pruned;
}
