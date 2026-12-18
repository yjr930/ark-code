import * as React from 'react';
import type { AgentsService } from '../../common/agents-api';
import type { AgentsClientStore } from '../client/agents-client';
import { useAgentsClientState } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import type { AgentsUiPlatform } from '../platform';
import {
    SettingsPage,
    type SettingsCategoryOption,
    type SettingsScopeOption
} from '@arkcode/app-bar/lib/browser/settings-page';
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
import { SettingsHeadingScope } from './settings-search';
import {
    agentsSettingsSections,
    isAgentsSettingsSection,
    normalizeAgentsSettingsSection,
    type AgentsSettingsScope,
    type AgentsSettingsSection
} from './settings-types';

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
    const isPage = props.mode === 'page';
    const clientState = useAgentsClientState(props.client);
    const workspace = clientState.workspace;
    const [scope, setScope] = React.useState<AgentsSettingsScope>('global');
    const [search, setSearch] = React.useState('');
    const section = normalizeAgentsSettingsSection(props.section);
    const dialogRef = React.useRef<HTMLDivElement>(null);
    const contentRef = React.useRef<HTMLDivElement>(null);
    const scrollPositions = React.useRef<Partial<Record<AgentsSettingsSection, number>>>({});
    const pageScrollPositions = React.useRef<Record<string, number>>({});
    const previousPageKey = React.useRef<string>();
    const [visited, setVisited] = React.useState<ReadonlySet<AgentsSettingsSection>>(() => new Set([section]));
    const [reloadToken, setReloadToken] = React.useState(0);
    React.useEffect(() => {
        dialogRef.current?.focus();
    }, []);
    React.useEffect(() => {
        if (isPage) {
            return;
        }
        setVisited(current => current.has(section) ? current : new Set([...current, section]));
        const frame = window.requestAnimationFrame(() => {
            contentRef.current?.scrollTo({ top: scrollPositions.current[section] ?? 0 });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [section, isPage]);

    // The Workspace scope is unavailable until the client reports a workspace. A stored Workspace
    // scope falls back to Global when the workspace closes.
    React.useEffect(() => {
        if (!workspace && scope === 'workspace') {
            setScope('global');
        }
    }, [workspace, scope]);

    const pageSections = React.useMemo(
        () => agentsSettingsSections.filter(item => item.scopes.includes(scope)),
        [scope]
    );
    const activePageSection: AgentsSettingsSection = pageSections.some(item => item.id === section)
        ? section
        : pageSections[0].id;
    React.useEffect(() => {
        if (!isPage) {
            return;
        }
        if (activePageSection !== section) {
            props.onSectionChange(activePageSection);
        }
    }, [isPage, activePageSection, section, props.onSectionChange]);

    // The shell owns the scroll container of the page content, so every category keeps its own
    // scroll offset across category and scope switches.
    React.useEffect(() => {
        if (!isPage) {
            return;
        }
        const key = `${scope}:${activePageSection}`;
        const container = dialogRef.current?.querySelector<HTMLElement>('.arkcode-settings-page-content');
        if (!container) {
            return;
        }
        const previous = previousPageKey.current;
        if (previous && previous !== key) {
            pageScrollPositions.current[previous] = container.scrollTop;
        }
        previousPageKey.current = key;
        const frame = window.requestAnimationFrame(() => {
            container.scrollTo({ top: pageScrollPositions.current[key] ?? 0 });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [isPage, scope, activePageSection]);

    const switchSection = (next: AgentsSettingsSection): void => {
        scrollPositions.current[section] = contentRef.current?.scrollTop ?? 0;
        props.onSectionChange(next);
    };
    const sectionPanel = (panelSection: AgentsSettingsSection, content: React.ReactNode): React.ReactElement => <div key={`${panelSection}:${reloadToken}`} hidden={panelSection !== section}>
        {content}
    </div>;
    const headerActions = <>
        <button type="button" className="arkcode-settings-header-button is-icon" title="Refresh settings" aria-label="Refresh settings" onClick={() => setReloadToken(current => current + 1)}>
            <AgentsIcon name="refresh" size={16} />
        </button>
        <button type="button" className="arkcode-settings-header-button is-icon" title="Close settings" aria-label="Close settings" onClick={props.onClose}>
            <AgentsIcon name="x" size={16} />
        </button>
    </>;

    const renderSection = (panelSection: AgentsSettingsSection, activeScope?: AgentsSettingsScope): React.ReactNode => {
        const scopeProps = activeScope ? { scope: activeScope } : {};
        const active = panelSection === (isPage ? activePageSection : section);
        switch (panelSection) {
            case 'general':
                return <GeneralSettingsSection {...sectionProps} {...scopeProps} />;
            case 'providers':
                return <ProvidersSettingsSection {...sectionProps} {...scopeProps} active={active} />;
            case 'skills':
                return <SkillsSettingsSection {...sectionProps} {...scopeProps} />;
            case 'mcp':
                return <McpSettingsSection {...sectionProps} {...scopeProps} active={active} />;
            case 'extensions':
                return <ExtensionsSettingsSection {...sectionProps} {...scopeProps} />;
            case 'project-instructions':
                return <ProjectInstructionsSettingsSection {...sectionProps} {...scopeProps} />;
            case 'session-automation':
                return <SessionAutomationSettingsSection {...sectionProps} {...scopeProps} />;
            case 'approvals':
                return <ApprovalSettingsSection {...sectionProps} {...scopeProps} />;
        }
    };

    if (isPage) {
        const activeInfo = agentsSettingsSections.find(item => item.id === activePageSection) ?? agentsSettingsSections[0];
        const categories: SettingsCategoryOption[] = pageSections.map(item => ({
            id: item.id,
            label: item.label,
            icon: <AgentsIcon name={sectionIcons[item.id]} size={16} />
        }));
        const scopes: SettingsScopeOption[] = [
            { id: 'global', label: 'Global' },
            { id: 'workspace', label: 'Workspace', disabled: !workspace }
        ];
        return <section
            ref={dialogRef}
            tabIndex={-1}
            className="arkcode-agents-settings-shell arkcode-agents-settings-host"
            data-arkcode-agents-theme={props.platform.getTheme()}
            aria-label="Settings"
            onKeyDown={event => {
                if (event.key === 'Escape') {
                    props.onClose();
                }
            }}
        >
            <SettingsPage
                title="Settings"
                headerActions={headerActions}
                scopes={scopes}
                activeScope={scope}
                onSelectScope={id => {
                    if (id === 'workspace' && !workspace) {
                        return;
                    }
                    if (id === 'global' || id === 'workspace') {
                        setScope(id);
                    }
                }}
                searchValue={search}
                onSearchChange={setSearch}
                searchPlaceholder="Search settings"
                categories={categories}
                activeCategory={activePageSection}
                onSelectCategory={id => {
                    if (isAgentsSettingsSection(id)) {
                        props.onSectionChange(id);
                    }
                }}
                categoriesLabel="Settings categories"
                emptyMessage="No settings match your search."
                className="arkcode-agents-settings-page-shell"
            >
                <div className="arkcode-settings-section-head arkcode-agents-settings-category-head">
                    <div className="arkcode-agents-settings-section-head-copy">
                        <h3>{activeInfo.label}</h3>
                        <p>{activeInfo.description}</p>
                    </div>
                </div>
                <SettingsHeadingScope heading={[activeInfo.label, activeInfo.description]}>
                    <React.Fragment key={`${scope}:${activePageSection}:${reloadToken}`}>
                        {renderSection(activePageSection, scope)}
                    </React.Fragment>
                </SettingsHeadingScope>
            </SettingsPage>
        </section>;
    }

    return <div className="arkcode-agents-dialog-backdrop" role="presentation" onMouseDown={event => {
        if (event.target === event.currentTarget) props.onClose();
    }}>
        <div ref={dialogRef} tabIndex={-1} className="arkcode-agents-settings-dialog" data-arkcode-agents-theme={props.platform.getTheme()} role="dialog" aria-modal="true" aria-label="Agents settings" onKeyDown={event => {
            if (event.key === 'Escape') props.onClose();
        }}>
            <header className="arkcode-agents-settings-header">
                <div>
                    <h2>Agents settings</h2>
                    <p>Settings apply to the runtime this client is connected to.</p>
                </div>
                <div className="arkcode-agents-settings-header-actions">{headerActions}</div>
            </header>
            <div className="arkcode-agents-settings-layout">
                <nav className="arkcode-agents-settings-tabs" aria-label="Settings sections">
                    {agentsSettingsSections.map(item => <button
                        type="button"
                        className={item.id === section ? 'active' : ''}
                        aria-current={item.id === section ? 'page' : undefined}
                        onClick={() => switchSection(item.id)}
                        key={item.id}
                    >
                        <span>{item.label}</span>
                        <small>{item.description}</small>
                    </button>)}
                </nav>
                <div className="arkcode-agents-settings-content" ref={contentRef}>
                    {visited.has('general') && sectionPanel('general', renderSection('general'))}
                    {visited.has('providers') && sectionPanel('providers', renderSection('providers'))}
                    {visited.has('skills') && sectionPanel('skills', renderSection('skills'))}
                    {visited.has('mcp') && sectionPanel('mcp', renderSection('mcp'))}
                    {visited.has('extensions') && sectionPanel('extensions', renderSection('extensions'))}
                    {visited.has('project-instructions') && sectionPanel('project-instructions', renderSection('project-instructions'))}
                    {visited.has('session-automation') && sectionPanel('session-automation', renderSection('session-automation'))}
                    {visited.has('approvals') && sectionPanel('approvals', renderSection('approvals'))}
                </div>
            </div>
        </div>
    </div>;
}
