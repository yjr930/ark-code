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

export interface AgentsSettingsSectionProps {
    service: AgentsService;
    platform: AgentsUiPlatform;
    client: AgentsClientStore;
    active?: boolean;
}

export interface AgentsSettingsSectionInfo {
    id: AgentsSettingsSection;
    label: string;
    description: string;
}

export const agentsSettingsSections: AgentsSettingsSectionInfo[] = [
    { id: 'providers', label: 'Models & providers', description: 'Provider credentials in Global, available models, default model and model presets in each workspace' },
    { id: 'general', label: 'Agent behavior', description: 'Shared instructions and conversation defaults' },
    { id: 'skills', label: 'Skills', description: 'Agent skills available globally and in each workspace' },
    { id: 'mcp', label: 'MCP', description: 'Agent tool servers, connection state, and diagnostics' },
    { id: 'extensions', label: 'Extensions', description: 'User-installed extensions and the tools they register' },
    { id: 'project-instructions', label: 'Project instructions', description: 'Instruction files sent to each session, through the system prompt or a hidden message' },
    { id: 'session-automation', label: 'Session automation', description: 'Generated titles, session grouping, idle compaction, and the utility model' },
    { id: 'approvals', label: 'Command approval', description: 'Delete command approval mode, auto-deny message, and the workspace override' }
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
