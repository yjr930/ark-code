import * as React from 'react';
import type { AgentsService } from '../../common/agents-api';
import type { AgentsClientStore } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import type { AgentsUiPlatform } from '../platform';
import {
    ExtensionsSettingsSection,
    GeneralSettingsSection,
    McpSettingsSection,
    ProvidersSettingsSection,
    SkillsSettingsSection
} from './sections';
import { ApprovalSettingsSection } from './approval-section';
import { MaintenanceSettingsSection } from './maintenance-section';
import { ModelPresetsSettingsSection } from './model-presets-section';
import { ProjectInstructionsSettingsSection } from './project-instructions-section';
import { ProviderPluginsSettingsSection } from './provider-plugins-section';
import { SessionAutomationSettingsSection } from './session-automation-section';
import { agentsSettingsSections, type AgentsSettingsSection } from './settings-types';

export interface AgentsSettingsDialogProps {
    service: AgentsService;
    platform: AgentsUiPlatform;
    client: AgentsClientStore;
    section: AgentsSettingsSection;
    onSectionChange: (section: AgentsSettingsSection) => void;
    onClose: () => void;
    mode?: 'dialog' | 'page';
}

/** Settings shell shared by both platforms; each page grows in the settings phase. */
const sectionIcons: Record<AgentsSettingsSection, React.ComponentProps<typeof AgentsIcon>['name']> = {
    general: 'wrench',
    providers: 'cpu',
    skills: 'sparkles',
    mcp: 'link',
    extensions: 'puzzle',
    'project-instructions': 'file',
    'session-automation': 'clock',
    'model-presets': 'tag',
    approvals: 'warning',
    'provider-plugins': 'cpu',
    maintenance: 'package'
};

/** Settings shell shared by both platforms; the desktop uses the page mode. */
export function AgentsSettingsDialog(props: AgentsSettingsDialogProps): React.ReactElement {
    const sectionProps = { service: props.service, platform: props.platform, client: props.client };
    const dialogRef = React.useRef<HTMLDivElement>(null);
    const contentRef = React.useRef<HTMLDivElement>(null);
    const scrollPositions = React.useRef<Partial<Record<AgentsSettingsSection, number>>>({});
    const [visited, setVisited] = React.useState<ReadonlySet<AgentsSettingsSection>>(() => new Set([props.section]));
    const [reloadToken, setReloadToken] = React.useState(0);
    React.useEffect(() => {
        dialogRef.current?.focus();
    }, []);
    React.useEffect(() => {
        setVisited(current => current.has(props.section) ? current : new Set([...current, props.section]));
        const frame = window.requestAnimationFrame(() => {
            contentRef.current?.scrollTo({ top: scrollPositions.current[props.section] ?? 0 });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [props.section]);
    const switchSection = (section: AgentsSettingsSection): void => {
        scrollPositions.current[props.section] = contentRef.current?.scrollTop ?? 0;
        props.onSectionChange(section);
    };
    const sectionPanel = (section: AgentsSettingsSection, content: React.ReactNode): React.ReactElement => <div key={`${section}:${reloadToken}`} hidden={section !== props.section}>
        {content}
    </div>;
    const currentSection = agentsSettingsSections.find(section => section.id === props.section) ?? agentsSettingsSections[0];
    const sectionEyebrow = props.section === 'skills' || props.section === 'mcp' || props.section === 'extensions'
        ? 'Agent resources'
        : 'Global settings';
    const content = <>
        <header className={props.mode === 'page' ? 'arkcode-agents-settings-page-header' : 'arkcode-agents-settings-header'}>
            <div>
                <h2>{props.mode === 'page' ? 'Settings' : 'Agents settings'}</h2>
                <p>{props.mode === 'page' ? 'Shared preferences for all workspaces, plus Agent resources.' : 'Settings apply to the runtime this client is connected to.'}</p>
            </div>
            <div className="arkcode-agents-settings-header-actions">
                <button type="button" className="arkcode-agents-icon-button" title="Refresh settings" aria-label="Refresh settings" onClick={() => setReloadToken(current => current + 1)}>
                    <AgentsIcon name="refresh" size={16} />
                </button>
                <button type="button" className="arkcode-agents-icon-button" title="Close settings" aria-label="Close settings" onClick={props.onClose}>
                    <AgentsIcon name="x" size={16} />
                </button>
            </div>
        </header>
        <div className="arkcode-agents-settings-layout">
            <nav className="arkcode-agents-settings-tabs" aria-label="Settings sections">
                {props.mode === 'page' && <span className="arkcode-agents-settings-nav-label">Preferences</span>}
                {agentsSettingsSections.map(section => <button
                    type="button"
                    className={section.id === props.section ? 'active' : ''}
                    aria-current={section.id === props.section ? 'page' : undefined}
                    onClick={() => switchSection(section.id)}
                    key={section.id}
                >
                    {props.mode === 'page' && <AgentsIcon name={sectionIcons[section.id]} size={16} />}
                    <span>{section.label}</span>
                    {props.mode !== 'page' && <small>{section.description}</small>}
                </button>)}
            </nav>
            <div className="arkcode-agents-settings-content" ref={contentRef}>
                {props.mode === 'page' && <div className="arkcode-agents-settings-content-heading">
                    <span>{sectionEyebrow}</span>
                    <h2>{currentSection.label}</h2>
                    <p>{currentSection.description}</p>
                </div>}
                {visited.has('general') && sectionPanel('general', <GeneralSettingsSection {...sectionProps} />)}
                {visited.has('providers') && sectionPanel('providers', <ProvidersSettingsSection {...sectionProps} active={props.section === 'providers'} />)}
                {visited.has('skills') && sectionPanel('skills', <SkillsSettingsSection {...sectionProps} />)}
                {visited.has('mcp') && sectionPanel('mcp', <McpSettingsSection {...sectionProps} active={props.section === 'mcp'} />)}
                {visited.has('extensions') && sectionPanel('extensions', <ExtensionsSettingsSection {...sectionProps} />)}
                {visited.has('project-instructions') && sectionPanel('project-instructions', <ProjectInstructionsSettingsSection {...sectionProps} />)}
                {visited.has('session-automation') && sectionPanel('session-automation', <SessionAutomationSettingsSection {...sectionProps} />)}
                {visited.has('model-presets') && sectionPanel('model-presets', <ModelPresetsSettingsSection {...sectionProps} />)}
                {visited.has('approvals') && sectionPanel('approvals', <ApprovalSettingsSection {...sectionProps} />)}
                {visited.has('provider-plugins') && sectionPanel('provider-plugins', <ProviderPluginsSettingsSection {...sectionProps} />)}
                {visited.has('maintenance') && sectionPanel('maintenance', <MaintenanceSettingsSection {...sectionProps} active={props.section === 'maintenance'} />)}
            </div>
        </div>
    </>;
    if (props.mode === 'page') {
        return <section ref={dialogRef} tabIndex={-1} className="arkcode-agents-settings-page arkcode-agents-settings-shell" data-arkcode-agents-theme={props.platform.getTheme()} aria-label="Settings" onKeyDown={event => {
            if (event.key === 'Escape') props.onClose();
        }}>
            {content}
        </section>;
    }
    return <div className="arkcode-agents-dialog-backdrop" role="presentation" onMouseDown={event => {
        if (event.target === event.currentTarget) props.onClose();
    }}>
        <div ref={dialogRef} tabIndex={-1} className="arkcode-agents-settings-dialog" data-arkcode-agents-theme={props.platform.getTheme()} role="dialog" aria-modal="true" aria-label="Agents settings" onKeyDown={event => {
            if (event.key === 'Escape') props.onClose();
        }}>
            {content}
        </div>
    </div>;
}
