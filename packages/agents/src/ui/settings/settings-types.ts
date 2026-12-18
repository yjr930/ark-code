import type { ModelOption, ModelPreferenceOption } from '../../common/agents-types';
import type { AgentsService } from '../../common/agents-api';
import type { AgentsClientStore } from '../client/agents-client';
import type { AgentsUiPlatform } from '../platform';

export type AgentsSettingsSection =
    | 'providers'
    | 'general'
    | 'skills'
    | 'mcp'
    | 'extensions'
    | 'project-instructions'
    | 'session-automation'
    | 'approvals';

/** The two places a settings value lives: the installation (Global) or the bound workspace. */
export type AgentsSettingsScope = 'global' | 'workspace';

export interface AgentsSettingsSectionProps {
    service: AgentsService;
    platform: AgentsUiPlatform;
    client: AgentsClientStore;
    active?: boolean;
    /**
     * The scope the settings page currently shows. Sections that cover both scopes render only the
     * blocks and rows of this scope. Dialog callers leave the scope unset, and those sections then
     * render every scope as before.
     */
    scope?: AgentsSettingsScope;
}

export interface AgentsSettingsSectionInfo {
    id: AgentsSettingsSection;
    label: string;
    description: string;
    scopes: AgentsSettingsScope[];
}

export const agentsSettingsSections: AgentsSettingsSectionInfo[] = [
    { id: 'providers', label: 'Models & providers', description: 'Provider credentials in Global, available models, default model and model presets in each workspace', scopes: ['global', 'workspace'] },
    { id: 'general', label: 'Agent behavior', description: 'Shared instructions and conversation defaults', scopes: ['global'] },
    { id: 'skills', label: 'Skills', description: 'Agent skills available globally and in each workspace', scopes: ['global', 'workspace'] },
    { id: 'mcp', label: 'MCP', description: 'Agent tool servers, connection state, and diagnostics', scopes: ['global', 'workspace'] },
    { id: 'extensions', label: 'Extensions', description: 'User-installed extensions and the tools they register', scopes: ['global'] },
    { id: 'project-instructions', label: 'Project instructions', description: 'Instruction files sent to each session, through the system prompt or a hidden message', scopes: ['workspace'] },
    { id: 'session-automation', label: 'Session automation', description: 'Generated titles, session grouping, idle compaction, and the utility model', scopes: ['global'] },
    { id: 'approvals', label: 'Command approval', description: 'Delete command approval mode, auto-deny message, and the workspace override', scopes: ['global', 'workspace'] }
];

/**
 * Whether a persisted or forwarded value names one of the current settings sections. Navigation
 * history entries written before a section was removed still carry the old section id, so readers
 * check the value before they store it.
 */
export function isAgentsSettingsSection(value: unknown): value is AgentsSettingsSection {
    return typeof value === 'string' && agentsSettingsSections.some(section => section.id === value);
}

/** Maps any value to a current settings section; an unknown id falls back to the first section. */
export function normalizeAgentsSettingsSection(value: unknown): AgentsSettingsSection {
    return isAgentsSettingsSection(value) ? value : agentsSettingsSections[0].id;
}

/** A Provider and model pair used by presets and by the session automation settings. */
export interface AgentsModelReference {
    provider: string;
    id: string;
}

/** Model references in settings drafts use `provider/id`, the same form a saved model preference uses. */
export function modelReferenceValue(reference: AgentsModelReference | null): string {
    return reference ? `${reference.provider}/${reference.id}` : '';
}

/** Reads a `provider/id` reference; provider ids never contain a slash, model ids may. */
export function parseModelReference(value: string): AgentsModelReference | null {
    const index = value.indexOf('/');
    if (index <= 0 || index === value.length - 1) {
        return null;
    }
    return { provider: value.slice(0, index), id: value.slice(index + 1) };
}

/** Options for the shared model picker; the option id keeps the Provider so two Providers can offer one model id. */
export function enabledModelOptions(models: ModelPreferenceOption[]): ModelOption[] {
    return models.filter(model => model.enabled).map(model => ({
        id: modelReferenceValue({ provider: model.provider, id: model.id }),
        name: model.name || model.id,
        reasoning: model.reasoning,
        contextWindow: model.contextWindow,
        input: [],
        thinkingLevels: model.thinkingLevels
    }));
}
