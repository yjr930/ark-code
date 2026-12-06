import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { OpenerService } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import type { SessionInfo } from '../common/agents-types';
import { focusComposerEditingTarget } from '../ui/conversation/composer-editing';
import {
    AgentsClientStore,
    AgentsComposer,
    AgentsIcon,
    AgentsNameDialog,
    AgentsSettingsDialog,
    AgentsUiProvider,
    ConversationView,
    SessionList,
    useAgentsClientState,
    useAgentsSession,
    parseSessionLink,
    type AgentsSessionOpenOptions,
    type ParsedSessionLink,
    type AgentsSettingsSection
} from '../ui';
import { AgentsConnection } from './agents-connection';
import { agentsStorageAdapter, AgentsPlatform, AgentsService } from './agents-platform';
import './agents-shell.css';

export { AgentsService };

function describeError(reason: unknown): string {
    if (reason instanceof Error && reason.message) {
        return reason.message;
    }
    if (typeof reason === 'string' && reason.trim()) {
        return reason;
    }
    return 'The agents host rejected the request.';
}

function currentTheme(themeService: ThemeService): 'light' | 'dark' {
    return themeService.getCurrentTheme().type === 'dark' ? 'dark' : 'light';
}

/**
 * Desktop entry of the Agents app.
 * The shell only owns the three-column container, the Theia platform services and the
 * session selection; the session list, the conversation view and the composer come from
 * the shared interface layer in `src/ui`.
 */
@injectable()
export class AgentsAppV2 implements AppContribution {
    readonly id = 'agents';
    readonly label = 'Agent';
    readonly iconClass = 'codicon codicon-comment-discussion';
    readonly area = 'full';
    readonly order = 10;

    @inject(AgentsService)
    protected readonly service: AgentsService;

    @inject(AgentsConnection)
    protected readonly connection: AgentsConnection;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    @inject(StorageService)
    protected readonly storageService: StorageService;

    @inject(ClipboardService)
    protected readonly clipboardService: ClipboardService;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    /** Focuses the composer, so the clipboard shortcut and typing reach the draft on app switch. */
    activate(): void {
        focusComposerEditingTarget();
    }

    render(): React.ReactNode {
        return <AgentsShell
            service={this.service}
            connection={this.connection}
            openerService={this.openerService}
            storageService={this.storageService}
            clipboardService={this.clipboardService}
            themeService={this.themeService}
            workspaceService={this.workspaceService}
        />;
    }
}

interface AgentsShellProps {
    service: AgentsService;
    connection: AgentsConnection;
    openerService: OpenerService;
    storageService: StorageService;
    clipboardService: ClipboardService;
    themeService: ThemeService;
    workspaceService: WorkspaceService;
}

function AgentsShell(props: AgentsShellProps): React.ReactElement {
    const storage = React.useMemo(() => agentsStorageAdapter(props.storageService), [props.storageService]);
    const store = React.useMemo(() => new AgentsClientStore(props.service, storage), [props.service, storage]);
    const clientState = useAgentsClientState(store);
    const activeSessionId = clientState.activeSessionId;
    const [shellError, setShellError] = React.useState<string>();
    const [busy, setBusy] = React.useState(false);
    const [settingsOpen, setSettingsOpen] = React.useState(false);
    const [settingsSection, setSettingsSection] = React.useState<AgentsSettingsSection>('providers');
    const [showArchived, setShowArchived] = React.useState(false);
    const [sessionLinkOpen, setSessionLinkOpen] = React.useState(false);
    const [groupOpen, setGroupOpen] = React.useState(false);
    const [sidebarWidth, setSidebarWidth] = React.useState(() => {
        const stored = Number(window.localStorage.getItem('arkcode.agents.sidebarWidth'));
        return Number.isFinite(stored) && stored >= 220 ? Math.min(460, stored) : 280;
    });
    const [sidebarResizing, setSidebarResizing] = React.useState(false);
    const [theme, setTheme] = React.useState<'light' | 'dark'>(() => currentTheme(props.themeService));

    const selectSession = React.useCallback(async (sessionId: string, options?: AgentsSessionOpenOptions): Promise<void> => {
        setSettingsOpen(false);
        store.setActiveSession(sessionId);
        try {
            await store.openSession(sessionId, options);
        } catch {
            // AgentsClientStore keeps the service error in the session view.
        }
    }, [store]);

    // Session links arrive from rendered messages, so the platform callback reads the latest store.
    const selectSessionRef = React.useRef(selectSession);
    selectSessionRef.current = selectSession;
    const openSessionLink = React.useCallback(async (link: ParsedSessionLink): Promise<void> => {
        let state = await props.service.getState();
        if (link.workspaceId && state.runtime.workspace?.id !== link.workspaceId) {
            const target = state.workspaces.find(workspace => workspace.id === link.workspaceId);
            if (!target) {
                throw new Error('The linked workspace is not registered in this runtime. Open that folder first.');
            }
            state = await props.service.selectWorkspace(target.path);
            await store.loadInitialState();
        }
        if (!state.sessions.some(session => session.id === link.sessionId)) {
            throw new Error('The linked session is not present in this workspace.');
        }
        await selectSession(link.sessionId, {
            ...(link.message ? { message: link.message } : {}),
            ...(link.leafEntryId ? { leafEntryId: link.leafEntryId } : {})
        });
    }, [props.service, selectSession, store]);
    const openSessionLinkRef = React.useRef(openSessionLink);
    openSessionLinkRef.current = openSessionLink;

    const platform = React.useMemo(() => new AgentsPlatform({
        service: props.service,
        openerService: props.openerService,
        storageService: props.storageService,
        clipboardService: props.clipboardService,
        themeService: props.themeService,
        openProviderSettings: () => {
            setSettingsSection('providers');
            setSettingsOpen(true);
        },
        openSession: (sessionId, options, workspaceId) => workspaceId
            ? openSessionLinkRef.current({
                sessionId,
                workspaceId,
                ...(options?.message ? { message: options.message } : {}),
                ...(options?.leafEntryId ? { leafEntryId: options.leafEntryId } : {})
            })
            : selectSessionRef.current(sessionId, options)
    }), [props.service, props.openerService, props.storageService, props.clipboardService, props.themeService]);

    React.useEffect(() => {
        const stopListening = props.connection.listen(frame => store.onFrame(frame));
        void store.loadInitialState().catch(reason => setShellError(describeError(reason)));
        return () => {
            stopListening();
            store.dispose();
        };
    }, [props.connection, store]);

    // The remote backend starts with its install directory; follow the folder opened in Theia.
    React.useEffect(() => {
        let lastPath = '';
        const sync = (): void => {
            const path = props.workspaceService.workspace?.resource.path.fsPath();
            if (!path || path === lastPath) {
                return;
            }
            lastPath = path;
            void props.service.selectWorkspace(path).then(async () => {
                await store.loadInitialState();
                // A draft session has no list row, so the workspace switch restores it by id.
                const draft = await store.getDraftSession();
                if (draft) {
                    await selectSessionRef.current(draft);
                    return;
                }
                const state = store.getState();
                if (state.activeSessionId && !state.sessions.some(session => session.id === state.activeSessionId)) {
                    store.setActiveSession(undefined);
                }
            }, () => {
                lastPath = '';
            });
        };
        sync();
        const disposable = props.workspaceService.onWorkspaceChanged(() => sync());
        return () => disposable.dispose();
    }, [props.service, props.workspaceService, store]);

    React.useEffect(() => {
        const disposable = props.themeService.onDidColorThemeChange(() => setTheme(currentTheme(props.themeService)));
        return () => disposable.dispose();
    }, [props.themeService]);

    React.useEffect(() => {
        window.localStorage.setItem('arkcode.agents.sidebarWidth', String(sidebarWidth));
    }, [sidebarWidth]);

    const createSession = React.useCallback(() => {
        setShellError(undefined);
        setSettingsOpen(false);
        setBusy(true);
        void store.createSession()
            .then(sessionId => selectSessionRef.current(sessionId))
            .catch(reason => setShellError(describeError(reason)))
            .finally(() => setBusy(false));
    }, [store]);

    const beginSidebarResize = React.useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = sidebarWidth;
        setSidebarResizing(true);
        const move = (moveEvent: PointerEvent): void => {
            setSidebarWidth(Math.min(460, Math.max(220, startWidth + moveEvent.clientX - startX)));
        };
        const stop = (): void => {
            setSidebarResizing(false);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', stop);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
    }, [sidebarWidth]);

    const activeSession = activeSessionId ? clientState.sessions.find(session => session.id === activeSessionId) : undefined;
    const hasSessions = clientState.sessions.length > 0;
    const emptyTitle = !clientState.sessionsLoaded ? 'Loading sessions' : hasSessions ? 'Select a session' : 'No sessions yet';
    const emptyText = !clientState.sessionsLoaded
        ? 'Reading sessions from the agents host.'
        : hasSessions ? 'Pick a session in the left column or start a new one.' : 'Start a session to ask the agent about this workspace.';

    return <AgentsUiProvider runtime={{ service: props.service, platform }}>
        <div
            className={`arkcode-agents-shell ${theme} ${sidebarResizing ? 'sidebar-resizing' : ''}`}
            data-arkcode-agents-theme={theme}
            style={{ '--arkcode-agents-sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
        >
            <aside className="arkcode-agents-shell-sidebar">
                <div className="arkcode-agents-shell-sessions-header">
                    <span>Sessions</span>
                    <div className="arkcode-agents-shell-session-actions">
                        <button type="button" className={showArchived ? 'active' : undefined} title={showArchived ? 'Hide archived sessions' : 'Show archived sessions'} aria-label={showArchived ? 'Hide archived sessions' : 'Show archived sessions'} aria-pressed={showArchived} onClick={() => setShowArchived(current => !current)}>
                            <AgentsIcon name="archive" size={14} />
                        </button>
                        <button type="button" title="Open session link" aria-label="Open session link" onClick={() => setSessionLinkOpen(true)}>
                            <AgentsIcon name="link" size={14} />
                        </button>
                        <button type="button" title="New session group" aria-label="New session group" onClick={() => setGroupOpen(true)}>
                            <AgentsIcon name="folder-plus" size={14} />
                        </button>
                    </div>
                </div>
                <div className="arkcode-agents-shell-sessions">
                    <SessionList
                        client={store}
                        activeSessionId={activeSessionId}
                        onSelectSession={sessionId => void selectSession(sessionId)}
                        onCreateSession={createSession}
                        showArchived={showArchived}
                        onShowArchivedChange={setShowArchived}
                    />
                </div>
                <button type="button" className={`arkcode-agents-shell-settings-bar ${settingsOpen ? 'active' : ''}`} onClick={() => setSettingsOpen(current => !current)}>
                    <AgentsIcon name="wrench" size={15} />
                    <span>Settings</span>
                </button>
            </aside>
            <div className="arkcode-agents-shell-rail" role="separator" aria-label="Resize sidebar" aria-orientation="vertical" onPointerDown={beginSidebarResize} />
            <main className="arkcode-agents-shell-main">
                {shellError && <div className="arkcode-agents-shell-banner error" role="alert">
                    <AgentsIcon name="warning" size={14} />
                    <span>{shellError}</span>
                    <button type="button" title="Dismiss" aria-label="Dismiss" onClick={() => setShellError(undefined)}><AgentsIcon name="x" size={12} /></button>
                </div>}
                {settingsOpen
                    ? <AgentsSettingsDialog
                        service={props.service}
                        platform={platform}
                        client={store}
                        section={settingsSection}
                        onSectionChange={setSettingsSection}
                        onClose={() => setSettingsOpen(false)}
                        mode="page"
                    />
                    : activeSessionId
                        ? <AgentsSessionPane client={store} sessionId={activeSessionId} session={activeSession} />
                        : <div className="arkcode-agents-shell-empty">
                            <span className="arkcode-agents-shell-empty-mark"><AgentsIcon name="sparkles" size={26} /></span>
                            <h2>{emptyTitle}</h2>
                            <p>{emptyText}</p>
                            <button type="button" disabled={busy} onClick={createSession}><AgentsIcon name="plus" size={14} />New session</button>
                        </div>}
            </main>
            {sessionLinkOpen && <AgentsNameDialog
                title="Open session link"
                description="Paste an Ark Code session link or a session id. Workspace links switch to that registered workspace."
                label="Session link"
                initialValue=""
                submitLabel="Open session"
                icon="link"
                onClose={() => setSessionLinkOpen(false)}
                onSubmit={async value => {
                    const link = parseSessionLink(value);
                    if (!link) {
                        throw new Error('Enter an Ark Code session link or a session id.');
                    }
                    await openSessionLink(link);
                    setSessionLinkOpen(false);
                }}
            />}
            {groupOpen && <AgentsNameDialog
                title="Create session group"
                description="Use groups to organize related sessions. A session can belong to several groups."
                label="Group name"
                initialValue=""
                submitLabel="Create group"
                icon="folder-plus"
                onClose={() => setGroupOpen(false)}
                onSubmit={async value => {
                    await store.createSessionGroup(value);
                    setGroupOpen(false);
                }}
            />}
        </div>
    </AgentsUiProvider>;
}

interface AgentsSessionPaneProps {
    client: AgentsClientStore;
    sessionId: string;
    session?: SessionInfo;
}

function AgentsSessionPane(props: AgentsSessionPaneProps): React.ReactElement {
    const view = useAgentsSession(props.client, props.sessionId);
    const clientState = useAgentsClientState(props.client);
    const managed = Boolean(view.snapshot?.subagents?.managed);
    return <ConversationView
        client={props.client}
        sessionId={props.sessionId}
        session={props.session}
        targetMessageId={view.snapshot?.targetMessageId}
        hideReasoning={clientState.settings?.conversation.hideReasoning ?? false}
        markdownLineBreaks={clientState.settings?.conversation.markdownLineBreaks ?? true}
        composer={managed ? undefined : <AgentsComposer
            client={props.client}
            sessionId={props.sessionId}
            session={props.session}
        />}
    />;
}
