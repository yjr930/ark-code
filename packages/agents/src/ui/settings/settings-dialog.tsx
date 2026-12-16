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
import { ProjectInstructionsSettingsSection } from './project-instructions-section';
import { SessionAutomationSettingsSection } from './session-automation-section';
import { agentsSettingsSections, normalizeAgentsSettingsSection, type AgentsSettingsSection } from './settings-types';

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
    approvals: 'warning'
};

/** Settings shell shared by both platforms; the desktop uses the page mode. */
export function AgentsSettingsDialog(props: AgentsSettingsDialogProps): React.ReactElement {
    const sectionProps = { service: props.service, platform: props.platform, client: props.client };
    const section = normalizeAgentsSettingsSection(props.section);
    const dialogRef = React.useRef<HTMLDivElement>(null);
    const contentRef = React.useRef<HTMLDivElement>(null);
    const scrollPositions = React.useRef<Partial<Record<AgentsSettingsSection, number>>>({});
    const [visited, setVisited] = React.useState<ReadonlySet<AgentsSettingsSection>>(() => new Set([section]));
    const [reloadToken, setReloadToken] = React.useState(0);
    React.useEffect(() => {
        dialogRef.current?.focus();
    }, []);
    React.useEffect(() => {
        setVisited(current => current.has(section) ? current : new Set([...current, section]));
        const frame = window.requestAnimationFrame(() => {
            contentRef.current?.scrollTo({ top: scrollPositions.current[section] ?? 0 });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [section]);
    const switchSection = (next: AgentsSettingsSection): void => {
        scrollPositions.current[section] = contentRef.current?.scrollTop ?? 0;
        props.onSectionChange(next);
    };
    const sectionPanel = (panelSection: AgentsSettingsSection, content: React.ReactNode): React.ReactElement => <div key={`${panelSection}:${reloadToken}`} hidden={panelSection !== section}>
        {content}
    </div>;
    const currentSection = agentsSettingsSections.find(item => item.id === section) ?? agentsSettingsSections[0];
    const sectionEyebrow = section === 'skills' || section === 'mcp' || section === 'extensions'
        ? 'Agent resources'
        : section === 'providers'
            ? 'Global and Workspace settings'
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
                {agentsSettingsSections.map(item => <button
                    type="button"
                    className={item.id === section ? 'active' : ''}
                    aria-current={item.id === section ? 'page' : undefined}
                    onClick={() => switchSection(item.id)}
                    key={item.id}
                >
                    {props.mode === 'page' && <AgentsIcon name={sectionIcons[item.id]} size={16} />}
                    <span>{item.label}</span>
                    {props.mode !== 'page' && <small>{item.description}</small>}
                </button>)}
            </nav>
            <div className="arkcode-agents-settings-content" ref={contentRef}>
                {props.mode === 'page' && <div className="arkcode-agents-settings-content-heading">
                    <span>{sectionEyebrow}</span>
                    <h2>{currentSection.label}</h2>
                    <p>{currentSection.description}</p>
                </div>}
                {visited.has('general') && sectionPanel('general', <GeneralSettingsSection {...sectionProps} />)}
                {visited.has('providers') && sectionPanel('providers', <ProvidersSettingsSection {...sectionProps} active={section === 'providers'} />)}
                {visited.has('skills') && sectionPanel('skills', <SkillsSettingsSection {...sectionProps} />)}
                {visited.has('mcp') && sectionPanel('mcp', <McpSettingsSection {...sectionProps} active={section === 'mcp'} />)}
                {visited.has('extensions') && sectionPanel('extensions', <ExtensionsSettingsSection {...sectionProps} />)}
                {visited.has('project-instructions') && sectionPanel('project-instructions', <ProjectInstructionsSettingsSection {...sectionProps} />)}
                {visited.has('session-automation') && sectionPanel('session-automation', <SessionAutomationSettingsSection {...sectionProps} />)}
                {visited.has('approvals') && sectionPanel('approvals', <ApprovalSettingsSection {...sectionProps} />)}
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
