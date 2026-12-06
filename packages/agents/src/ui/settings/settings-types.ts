import type { AgentsService } from '../../common/agents-api';
import type { AgentsClientStore } from '../client/agents-client';
import type { AgentsUiPlatform } from '../platform';

export type AgentsSettingsSection = 'general' | 'providers' | 'skills' | 'mcp' | 'extensions';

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
    { id: 'providers', label: 'Models & providers', description: 'Credentials, available models, and defaults for new sessions' },
    { id: 'general', label: 'Agent behavior', description: 'Shared instructions and conversation defaults' },
    { id: 'skills', label: 'Skills', description: 'Agent skills available globally and in each workspace' },
    { id: 'mcp', label: 'MCP', description: 'Agent tool servers, connection state, and diagnostics' },
    { id: 'extensions', label: 'Extensions', description: 'User-installed extensions and the tools they register' }
];
