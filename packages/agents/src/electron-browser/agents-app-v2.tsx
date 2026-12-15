import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { AppBarService } from '@arkcode/app-bar/lib/browser/app-bar-service';
import { NavigationHistoryService } from '@arkcode/app-bar/lib/browser/navigation-history-service';
import { ContributionProvider } from '@theia/core';
import { OpenerService } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { CommandService } from '@theia/core/lib/common/command';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import type { AgentServicePhase, AgentServiceStatus } from '../common/agent-service-api';
import type { AgentMessage, SessionInfo } from '../common/agents-types';
import { focusComposerEditingTarget } from '../ui/conversation/composer-editing';
import { pendingMemoryProposalId } from '../ui/conversation/tool-call';
import { AgentsMemoryPage } from '../ui/pages/memory-page';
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
import { AgentServiceFrontendStatus } from './agent-service-connection';
import { AGENT_SERVICE_COMMANDS, AGENT_SERVICE_STATUS_PROBE_ARGUMENT } from './agents-service-contribution';
import { AgentsConnection } from './agents-connection';
import { agentsStorageAdapter, AgentsPlatform, AgentsService } from './agents-platform';
import './agents-shell.css';

export { AgentsService };

/** Page the main column of the shell renders; the session pane keeps the state of the shell. */
export type AgentsShellPage = 'session' | 'settings' | 'memory';

/** Navigation state of the Agents app stored in one history entry. */
export interface AgentsNavigationState {
    workspaceId?: string;
    workspacePath?: string;
    sessionId?: string;
    message?: string;
    leafEntryId?: string;
    page?: AgentsShellPage;
    settingsSection?: AgentsSettingsSection;
    memoryProposalId?: string;
}

/** Shell state that stays in the Agents app contribution while the React tree is unmounted. */
interface AgentsShellNavigationState {
    page: AgentsShellPage;
    settingsSection: AgentsSettingsSection;
    memoryProposalId?: string;
    message?: string;
    leafEntryId?: string;
}

interface AgentsShellNavigationApi {
    applyNavigationState(state: AgentsNavigationState): Promise<void>;
}

interface AgentsNavigationBridge {
    reportState(state: AgentsShellNavigationState): void;
    register(api: AgentsShellNavigationApi): () => void;
}

/** Reads the state of an Agents history entry and drops malformed fields. */
export function readAgentsNavigationState(value: unknown): AgentsNavigationState | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const source = value as Record<string, unknown>;
    const page = source.page === 'settings' || source.page === 'memory' ? source.page : source.page === 'session' ? 'session' : undefined;
    const result: AgentsNavigationState = {};
    if (typeof source.workspaceId === 'string' && source.workspaceId) result.workspaceId = source.workspaceId;
    if (typeof source.workspacePath === 'string' && source.workspacePath) result.workspacePath = source.workspacePath;
    if (typeof source.sessionId === 'string' && source.sessionId) result.sessionId = source.sessionId;
    if (typeof source.message === 'string' && source.message) result.message = source.message;
    if (typeof source.leafEntryId === 'string' && source.leafEntryId) result.leafEntryId = source.leafEntryId;
    if (page) result.page = page;
    if (typeof source.settingsSection === 'string' && source.settingsSection) result.settingsSection = source.settingsSection as AgentsSettingsSection;
    if (typeof source.memoryProposalId === 'string' && source.memoryProposalId) result.memoryProposalId = source.memoryProposalId;
    return result;
}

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
 * Proposal of the last successful `memory_propose` result of a session snapshot.
 * The tool answers with JSON that holds the proposal id and its status; the tool row reads the same
 * fields, so both sides agree on which suggestions are still open.
 */
function lastPendingMemoryProposalId(messages: readonly AgentMessage[] | undefined): string | undefined {
    if (!messages) {
        return undefined;
    }
    for (let index = messages.length - 1; index >= 0; index--) {
        const result = messages[index];
        if (result.role !== 'toolResult' || result.isError || result.toolName !== 'memory_propose') {
            continue;
        }
        const id = pendingMemoryProposalId(result);
        if (id) {
            return id;
        }
    }
    return undefined;
}

/**
 * Holder of the interface store of the Agents app.
 * The shell unmounts the React tree of the app whenever another app (the Editor or the terminal,
 * for example) becomes current, so the store and its frame subscription live outside that tree and
 * survive the switch. Only the end of the frontend releases them.
 */
interface AgentsShellSession {
    readonly store: AgentsClientStore;
    /** Folder path already selected in the agents host, so an app switch does not select it again. */
    workspacePath?: string;
    dispose(): void;
}

function createShellSession(service: AgentsService, connection: AgentsConnection, storageService: StorageService): AgentsShellSession {
    const store = new AgentsClientStore(service, agentsStorageAdapter(storageService));
    // The subscription stays attached while another app owns the shell, so the store keeps the open
    // session and its transcript current and a later mount renders them without another request.
    const stopListening = connection.listen(frame => store.onFrame(frame));
    return {
        store,
        dispose: () => {
            stopListening();
            store.dispose();
        }
    };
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

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(NavigationHistoryService)
    protected readonly navigationHistory: NavigationHistoryService;

    @inject(ContributionProvider) @named(AppContribution)
    protected readonly apps: ContributionProvider<AppContribution>;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(AgentServiceFrontendStatus)
    protected readonly serviceStatus: AgentServiceFrontendStatus;

    @inject(CommandService)
    protected readonly commandService: CommandService;

    /** Store holder that outlives the React tree, because an app switch unmounts that tree. */
    protected shellSession: AgentsShellSession | undefined;

    /** Shell page state that outlives the React tree, so app switches and history entries keep it. */
    protected shellNavigationState: AgentsShellNavigationState = { page: 'session', settingsSection: 'providers' };

    /** Navigation API of the mounted AgentsShell, or undefined while another app is current. */
    protected mountedShellNavigation: AgentsShellNavigationApi | undefined;

    /** Restore request that arrived before the AgentsShell mounted or became ready. */
    protected pendingNavigationRestore: {
        state: AgentsNavigationState;
        resolve: () => void;
        reject: (reason?: unknown) => void;
    } | undefined;

    protected readonly navigationBridge: AgentsNavigationBridge = {
        reportState: state => {
            this.shellNavigationState = { ...state };
        },
        register: api => {
            this.mountedShellNavigation = api;
            const pending = this.pendingNavigationRestore;
            if (pending) {
                this.pendingNavigationRestore = undefined;
                void api.applyNavigationState(pending.state).then(pending.resolve, pending.reject);
            }
            return () => {
                if (this.mountedShellNavigation === api) {
                    this.mountedShellNavigation = undefined;
                }
            };
        }
    };

    /** Captures the current workspace, session, link target and page of the Agents app. */
    captureNavigationState(): AgentsNavigationState {
        const storeState = this.shellSession?.store.getState();
        const workspace = storeState?.workspace;
        const shell = this.shellNavigationState;
        return {
            ...(workspace ? { workspaceId: workspace.id, workspacePath: workspace.path } : {}),
            ...(storeState?.activeSessionId ? { sessionId: storeState.activeSessionId } : {}),
            ...(shell.message ? { message: shell.message } : {}),
            ...(shell.leafEntryId ? { leafEntryId: shell.leafEntryId } : {}),
            page: shell.page,
            settingsSection: shell.settingsSection,
            ...(shell.memoryProposalId ? { memoryProposalId: shell.memoryProposalId } : {})
        };
    }

    /** Applies a history entry after the React shell is ready, or waits for the shell to mount. */
    restoreNavigationState(state: unknown): Promise<void> | void {
        const request = readAgentsNavigationState(state);
        if (!request) {
            return;
        }
        if (this.mountedShellNavigation) {
            return this.mountedShellNavigation.applyNavigationState(request);
        }
        return new Promise<void>((resolve, reject) => {
            this.pendingNavigationRestore = { state: request, resolve, reject };
        });
    }

    /**
     * Shows the editor tab that the opener just created. The workbench shell is hidden while a
     * full-area app is current, so the editor stays invisible until the editor app becomes current.
     * The callback keeps its identity, because the platform of the React tree is memoized.
     */
    protected readonly showEditor = (): void => {
        const editor = this.apps.getContributions().find(app => app.id === 'editor');
        if (editor) {
            this.appBarService.setCurrentApp(editor);
        }
    };

    /** Releases the store and the frame subscription at the end of the frontend lifetime. */
    protected readonly releaseShellSession = (): void => {
        const session = this.shellSession;
        this.shellSession = undefined;
        window.removeEventListener('pagehide', this.releaseShellSession);
        session?.dispose();
    };

    protected getShellSession(): AgentsShellSession {
        if (!this.shellSession) {
            this.shellSession = createShellSession(this.service, this.connection, this.storageService);
            window.addEventListener('pagehide', this.releaseShellSession);
        }
        return this.shellSession;
    }

    /** Focuses the composer, so the clipboard shortcut and typing reach the draft on app switch. */
    activate(): void {
        focusComposerEditingTarget();
    }

    render(): React.ReactNode {
        return <AgentsShell
            session={this.getShellSession()}
            service={this.service}
            openerService={this.openerService}
            storageService={this.storageService}
            clipboardService={this.clipboardService}
            themeService={this.themeService}
            showEditor={this.showEditor}
            workspaceService={this.workspaceService}
            serviceStatus={this.serviceStatus}
            commandService={this.commandService}
            navigationHistory={this.navigationHistory}
            navigationBridge={this.navigationBridge}
            initialShellState={this.shellNavigationState}
        />;
    }
}

interface AgentsShellProps {
    session: AgentsShellSession;
    service: AgentsService;
    openerService: OpenerService;
    storageService: StorageService;
    clipboardService: ClipboardService;
    themeService: ThemeService;
    workspaceService: WorkspaceService;
    serviceStatus: AgentServiceFrontendStatus;
    commandService: CommandService;
    showEditor: () => void;
    navigationHistory: NavigationHistoryService;
    navigationBridge: AgentsNavigationBridge;
    initialShellState: AgentsShellNavigationState;
}

function AgentsShell(props: AgentsShellProps): React.ReactElement {
    const store = props.session.store;
    const clientState = useAgentsClientState(store);
    const activeSessionId = clientState.activeSessionId;
    const [shellError, setShellError] = React.useState<string>();
    const [busy, setBusy] = React.useState(false);
    const [shellState, setShellState] = React.useState<AgentsShellNavigationState>(() => ({
        page: props.initialShellState?.page ?? 'session',
        settingsSection: props.initialShellState?.settingsSection ?? 'providers',
        memoryProposalId: props.initialShellState?.memoryProposalId,
        message: props.initialShellState?.message,
        leafEntryId: props.initialShellState?.leafEntryId
    }));
    const shellStateRef = React.useRef(shellState);
    shellStateRef.current = shellState;
    const updateShellState = React.useCallback((patch: Partial<AgentsShellNavigationState>): void => {
        const next = { ...shellStateRef.current, ...patch };
        shellStateRef.current = next;
        setShellState(next);
    }, []);
    const page = shellState.page;
    const settingsSection = shellState.settingsSection;
    const memoryProposalId = shellState.memoryProposalId;
    const navigationMutationRef = React.useRef(0);
    const syncReadyRef = React.useRef<Promise<void> | undefined>(undefined);
    const [sessionLinkOpen, setSessionLinkOpen] = React.useState(false);
    const [groupOpen, setGroupOpen] = React.useState(false);
    const [sidebarWidth, setSidebarWidth] = React.useState(() => {
        const stored = Number(window.localStorage.getItem('arkcode.agents.sidebarWidth'));
        return Number.isFinite(stored) && stored >= 220 ? Math.min(460, stored) : 280;
    });
    const [sidebarResizing, setSidebarResizing] = React.useState(false);
    const [theme, setTheme] = React.useState<'light' | 'dark'>(() => currentTheme(props.themeService));
    const [serviceStatus, setServiceStatus] = React.useState<AgentServiceStatus>(() => props.serviceStatus.current);
    const serviceConnected = serviceStatus.phase === 'connected';
    // One banner above every page: a failure of the shell itself, otherwise a connection-level message.
    const banner = shellError ?? clientState.connectionError;
    const dismissBanner = React.useCallback((): void => {
        setShellError(undefined);
        store.dismissConnectionError();
    }, [store]);

    // The status poller of the shell is the only source of the connection phase.
    React.useEffect(() => {
        setServiceStatus(props.serviceStatus.current);
        const disposable = props.serviceStatus.onDidChange(status => setServiceStatus(status));
        return () => disposable.dispose();
    }, [props.serviceStatus]);

    const selectSession = React.useCallback(async (sessionId: string, options?: AgentsSessionOpenOptions): Promise<void> => {
        store.setActiveSession(sessionId);
        try {
            await store.openSession(sessionId, options);
        } catch {
            // AgentsClientStore keeps the service error in the session view.
        }
    }, [store]);

    const buildAgentNavigationState = React.useCallback((): AgentsNavigationState => {
        const storeState = store.getState();
        const shell = shellStateRef.current;
        const workspace = storeState.workspace;
        return {
            ...(workspace ? { workspaceId: workspace.id, workspacePath: workspace.path } : {}),
            ...(storeState.activeSessionId ? { sessionId: storeState.activeSessionId } : {}),
            ...(shell.message ? { message: shell.message } : {}),
            ...(shell.leafEntryId ? { leafEntryId: shell.leafEntryId } : {}),
            page: shell.page,
            settingsSection: shell.settingsSection,
            ...(shell.memoryProposalId ? { memoryProposalId: shell.memoryProposalId } : {})
        };
    }, [store]);

    const pushAgentHistory = React.useCallback((): void => {
        const history = props.navigationHistory;
        if (!history || history.isRestoring) {
            return;
        }
        props.navigationBridge.reportState({ ...shellStateRef.current });
        history.push({ appId: 'agents', state: buildAgentNavigationState() });
    }, [props.navigationHistory, props.navigationBridge, buildAgentNavigationState]);

    // A session row is a navigation to the session pane, so the page state follows the click.
    const selectSessionFromList = React.useCallback((sessionId: string): void => {
        const changed = store.getState().activeSessionId !== sessionId;
        updateShellState({ page: 'session', message: undefined, leafEntryId: undefined });
        const selection = selectSession(sessionId);
        if (changed) {
            pushAgentHistory();
        }
        void selection;
    }, [selectSession, store, updateShellState, pushAgentHistory]);

    // Session links arrive from rendered messages, so the platform callback reads the latest store.
    const selectSessionRef = React.useRef(selectSession);
    selectSessionRef.current = selectSession;
    const openSessionLink = React.useCallback(async (link: ParsedSessionLink): Promise<void> => {
        navigationMutationRef.current += 1;
        try {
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
            updateShellState({ page: 'session', message: link.message, leafEntryId: link.leafEntryId });
            await selectSession(link.sessionId, {
                ...(link.message ? { message: link.message } : {}),
                ...(link.leafEntryId ? { leafEntryId: link.leafEntryId } : {})
            });
            pushAgentHistory();
        } finally {
            navigationMutationRef.current -= 1;
        }
    }, [props.service, selectSession, store, updateShellState, pushAgentHistory]);
    const openSessionLinkRef = React.useRef(openSessionLink);
    openSessionLinkRef.current = openSessionLink;

    const openSessionFromPlatform = React.useCallback(async (sessionId: string, options?: AgentsSessionOpenOptions): Promise<void> => {
        navigationMutationRef.current += 1;
        try {
            updateShellState({ page: 'session', message: options?.message, leafEntryId: options?.leafEntryId });
            await selectSession(sessionId, options);
            pushAgentHistory();
        } finally {
            navigationMutationRef.current -= 1;
        }
    }, [selectSession, updateShellState, pushAgentHistory]);
    const openSessionFromPlatformRef = React.useRef(openSessionFromPlatform);
    openSessionFromPlatformRef.current = openSessionFromPlatform;

    const platform = React.useMemo(() => new AgentsPlatform({
        service: props.service,
        openerService: props.openerService,
        storageService: props.storageService,
        clipboardService: props.clipboardService,
        themeService: props.themeService,
        showEditor: props.showEditor,
        navigationHistory: props.navigationHistory,
        openProviderSettings: () => {
            updateShellState({ settingsSection: 'providers', page: 'settings' });
        },
        openSession: (sessionId, options, workspaceId) => workspaceId
            ? openSessionLinkRef.current({
                sessionId,
                workspaceId,
                ...(options?.message ? { message: options.message } : {}),
                ...(options?.leafEntryId ? { leafEntryId: options.leafEntryId } : {})
            })
            : openSessionFromPlatformRef.current(sessionId, options)
    }), [props.service, props.openerService, props.storageService, props.clipboardService, props.themeService, props.showEditor, props.navigationHistory, updateShellState]);

    /**
     * Reopens the session the workspace held before.
     * The in-memory selection is kept while the store lives, so an app switch only refreshes the list.
     * A fresh store falls back to the draft session of the workspace and then to the session recorded
     * by the previous run of the application.
     */
    const restoreSelection = React.useCallback(async (): Promise<void> => {
        const active = store.getState().activeSessionId;
        if (active && store.getState().sessions.some(session => session.id === active)) {
            return;
        }
        const draft = await store.getDraftSession();
        // A draft session has no list row, so it keeps its selection by id instead of a new request.
        if (active && draft === active) {
            return;
        }
        const sessionId = draft ?? await store.getLastActiveSession();
        if (sessionId) {
            await selectSessionRef.current(sessionId);
            return;
        }
        // A session of the previous workspace or of a deleted session leaves the view on the new session page.
        if (store.getState().activeSessionId) {
            store.setActiveSession(undefined);
        }
    }, [store]);

    // The service connection owns the workspace binding, so the shell syncs only while connected.
    // Leaving the connection drops the binding of the backend, which makes the next connected phase
    // select the folder again. Refreshes run one after another, because the restore selection reads
    // the sessions of the loaded workspace.
    React.useEffect(() => {
        if (!serviceConnected) {
            props.session.workspacePath = undefined;
            syncReadyRef.current = undefined;
            return;
        }
        setShellError(undefined);
        store.dismissConnectionError();
        let resolveReady: (() => void) | undefined;
        let readyResolved = false;
        const ready = new Promise<void>(resolve => {
            resolveReady = resolve;
        });
        const markReady = (): void => {
            if (readyResolved) {
                return;
            }
            readyResolved = true;
            resolveReady?.();
        };
        syncReadyRef.current = ready;
        let chain: Promise<void> = Promise.resolve();
        const sync = (): void => {
            chain = chain.then(async () => {
                const path = props.workspaceService.workspace?.resource.path.fsPath();
                if (props.session.workspacePath !== path) {
                    props.session.workspacePath = path;
                    if (path) {
                        try {
                            await props.service.selectWorkspace(path);
                        } catch (reason) {
                            props.session.workspacePath = undefined;
                            throw reason;
                        }
                    }
                }
                await store.loadInitialState();
                await restoreSelection();
            }).catch(reason => setShellError(describeError(reason)));
        };
        sync();
        void chain.then(markReady, markReady);
        const disposable = props.workspaceService.onWorkspaceChanged(() => sync());
        return () => {
            disposable.dispose();
            markReady();
        };
    }, [serviceConnected, props.service, props.session, props.workspaceService, restoreSelection, store]);

    // Every shell state change updates the current Agents history entry and the retained shell state.
    React.useEffect(() => {
        props.navigationBridge.reportState({ ...shellStateRef.current });
        if (navigationMutationRef.current > 0) {
            return;
        }
        const history = props.navigationHistory;
        if (!history || history.isRestoring) {
            return;
        }
        history.replaceCurrentState('agents', buildAgentNavigationState());
    }, [
        shellState,
        activeSessionId,
        clientState.workspace?.id,
        clientState.workspace?.path,
        props.navigationBridge,
        props.navigationHistory,
        buildAgentNavigationState
    ]);

    const applyNavigationStateRef = React.useRef<(state: AgentsNavigationState) => Promise<void>>(async () => undefined);
    applyNavigationStateRef.current = async (state: AgentsNavigationState): Promise<void> => {
        navigationMutationRef.current += 1;
        try {
            const applyLocalState = (): void => {
                const nextPage = state.page === 'settings' || state.page === 'memory' ? state.page : 'session';
                updateShellState({
                    page: nextPage,
                    ...(state.settingsSection ? { settingsSection: state.settingsSection } : {}),
                    memoryProposalId: state.memoryProposalId,
                    message: state.message,
                    leafEntryId: state.leafEntryId
                });
            };
            if (props.serviceStatus.current.phase !== 'connected') {
                applyLocalState();
                return;
            }
            const ready = syncReadyRef.current;
            if (ready) {
                await ready;
            }
            if (props.serviceStatus.current.phase !== 'connected') {
                applyLocalState();
                return;
            }
            try {
                if (state.workspaceId || state.workspacePath) {
                    const current = store.getState().workspace;
                    const sameWorkspace = Boolean(current && (
                        (state.workspaceId && current.id === state.workspaceId && (!state.workspacePath || current.path === state.workspacePath)) ||
                        (!state.workspaceId && state.workspacePath && current.path === state.workspacePath)
                    ));
                    if (!sameWorkspace) {
                        let path = state.workspacePath;
                        if (!path && state.workspaceId) {
                            const serviceState = await props.service.getState();
                            const target = serviceState.workspaces.find(workspace => workspace.id === state.workspaceId);
                            if (!target) {
                                throw new Error('The workspace of the history entry is not registered in this runtime. Open that folder first.');
                            }
                            path = target.path;
                            if (serviceState.runtime.workspace?.id === target.id) {
                                await store.loadInitialState();
                                path = undefined;
                            }
                        }
                        if (path) {
                            await props.service.selectWorkspace(path);
                            await store.loadInitialState();
                        }
                    }
                }
                if (state.sessionId) {
                    const currentStore = store.getState();
                    let known = currentStore.sessions.some(session => session.id === state.sessionId) || currentStore.activeSessionId === state.sessionId;
                    if (!known) {
                        const draft = await store.getDraftSession(currentStore.workspace?.id).catch(() => undefined);
                        known = draft === state.sessionId;
                    }
                    if (!known) {
                        setShellError('The session of the history entry is no longer present in this workspace.');
                    } else {
                        const options = state.message || state.leafEntryId ? {
                            ...(state.message ? { message: state.message } : {}),
                            ...(state.leafEntryId ? { leafEntryId: state.leafEntryId } : {})
                        } : undefined;
                        await selectSessionRef.current(state.sessionId, options);
                    }
                }
                applyLocalState();
            } catch (reason) {
                setShellError(describeError(reason));
            }
        } finally {
            navigationMutationRef.current -= 1;
            props.navigationBridge.reportState({ ...shellStateRef.current });
        }
    };

    React.useEffect(() => props.navigationBridge.register({
        applyNavigationState: state => applyNavigationStateRef.current(state)
    }), [props.navigationBridge]);

    React.useEffect(() => {
        const disposable = props.themeService.onDidColorThemeChange(() => setTheme(currentTheme(props.themeService)));
        return () => disposable.dispose();
    }, [props.themeService]);

    React.useEffect(() => {
        window.localStorage.setItem('arkcode.agents.sidebarWidth', String(sidebarWidth));
    }, [sidebarWidth]);

    const createSession = React.useCallback(() => {
        setShellError(undefined);
        updateShellState({ page: 'session', message: undefined, leafEntryId: undefined });
        setBusy(true);
        void store.createSession()
            .then(sessionId => {
                const selection = selectSessionRef.current(sessionId);
                pushAgentHistory();
                return selection;
            })
            .catch(reason => setShellError(describeError(reason)))
            .finally(() => setBusy(false));
    }, [store, updateShellState, pushAgentHistory]);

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
    const pendingMemoryCount = clientState.memory?.proposals.filter(proposal => proposal.status === 'pending').length ?? 0;
    const workspaceId = clientState.workspace?.id;

    // The Memory badge of the sidebar needs the snapshot before the page is opened; one load per
    // bound workspace is enough, because every Memory request of the page refreshes the snapshot.
    React.useEffect(() => {
        if (!serviceConnected || !workspaceId) {
            return;
        }
        void store.loadMemory().catch(() => undefined);
    }, [serviceConnected, store, workspaceId]);

    // The MCP probe takes seconds, so the shell reads the servers once the workspace is bound and the
    // initial state load has finished; the settings section and the composer `$` list read that copy.
    React.useEffect(() => {
        if (!serviceConnected || !workspaceId) {
            return;
        }
        if (store.getState().mcpServers) {
            return;
        }
        void store.refreshMcpServers().catch(() => undefined);
    }, [serviceConnected, store, workspaceId]);

    const openMemoryProposal = React.useCallback((proposalId: string): void => {
        updateShellState({ memoryProposalId: proposalId, page: 'memory' });
    }, [updateShellState]);

    const hasSessions = clientState.sessions.length > 0;
    const emptyTitle = !clientState.sessionsLoaded ? 'Loading sessions' : hasSessions ? 'Select a session' : 'No sessions yet';
    const emptyText = !clientState.sessionsLoaded
        ? 'Reading sessions from the agents host.'
        : hasSessions ? 'Pick a session in the left column or start a new one.' : 'Start a session to ask the agent about this workspace.';

    // The offline panel replaces the three-column layout while the service is not connected.
    // The store of the session stays alive, so a reconnect renders the loaded sessions again.
    if (!serviceConnected) {
        return <AgentsUiProvider runtime={{ service: props.service, platform }}>
            <AgentsServiceOfflineView
                status={serviceStatus}
                onExecuteCommand={(commandId, ...args) => void props.commandService.executeCommand(commandId, ...args)}
            />
        </AgentsUiProvider>;
    }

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
                        <button type="button" title="Open session link" aria-label="Open session link" onClick={() => setSessionLinkOpen(true)}>
                            <AgentsIcon name="link" size={14} />
                        </button>
                        <button type="button" title="New session group" aria-label="New session group" onClick={() => setGroupOpen(true)}>
                            <AgentsIcon name="folder-plus" size={14} />
                        </button>
                        <button type="button" title="New session" aria-label="New session" onClick={createSession}>
                            <AgentsIcon name="plus" size={14} />
                        </button>
                    </div>
                </div>
                <div className="arkcode-agents-shell-sessions">
                    <SessionList
                        client={store}
                        activeSessionId={activeSessionId}
                        onSelectSession={selectSessionFromList}
                        onCreateSession={createSession}
                    />
                </div>
                <nav className="arkcode-agents-shell-pages" aria-label="Agents pages">
                    <button
                        type="button"
                        className={`arkcode-agents-shell-page ${page === 'memory' ? 'active' : ''}`}
                        aria-current={page === 'memory' ? 'page' : undefined}
                        onClick={() => {
                            // Entering the page from another one shows the entries, not an old review.
                            const currentPage = shellStateRef.current.page;
                            updateShellState({
                                page: 'memory',
                                ...(currentPage !== 'memory' ? { memoryProposalId: undefined } : {})
                            });
                        }}
                    >
                        <AgentsIcon name="sparkles" size={14} />
                        <span>Memory</span>
                        {pendingMemoryCount > 0 && <span className="arkcode-agents-shell-page-badge" title={`${pendingMemoryCount} pending memory suggestions`}>{pendingMemoryCount}</span>}
                    </button>
                    <button
                        type="button"
                        className={`arkcode-agents-shell-page ${page === 'settings' ? 'active' : ''}`}
                        aria-current={page === 'settings' ? 'page' : undefined}
                        onClick={() => updateShellState({ page: shellStateRef.current.page === 'settings' ? 'session' : 'settings' })}
                    >
                        <AgentsIcon name="wrench" size={14} />
                        <span>Settings</span>
                    </button>
                </nav>
            </aside>
            <div className="arkcode-agents-shell-rail" role="separator" aria-label="Resize sidebar" aria-orientation="vertical" onPointerDown={beginSidebarResize} />
            <main className="arkcode-agents-shell-main">
                {banner && <div className="arkcode-agents-shell-banner error" role="alert">
                    <AgentsIcon name="warning" size={14} />
                    <span>{banner}</span>
                    <button type="button" title="Dismiss" aria-label="Dismiss" onClick={dismissBanner}><AgentsIcon name="x" size={12} /></button>
                </div>}
                {page === 'settings'
                    ? <AgentsSettingsDialog
                        service={props.service}
                        platform={platform}
                        client={store}
                        section={settingsSection}
                        onSectionChange={section => updateShellState({ settingsSection: section })}
                        onClose={() => updateShellState({ page: 'session' })}
                        mode="page"
                    />
                    : page === 'memory'
                        ? <AgentsMemoryPage
                            client={store}
                            proposalId={memoryProposalId}
                            onReviewProposal={proposalId => updateShellState({ memoryProposalId: proposalId })}
                            onShowSession={() => updateShellState({ page: 'session' })}
                        />
                        : activeSessionId
                            ? <AgentsSessionPane
                                client={store}
                                sessionId={activeSessionId}
                                session={activeSession}
                                onReviewMemory={openMemoryProposal}
                            />
                            : <div className="arkcode-agents-shell-empty">
                                <span className="arkcode-agents-shell-empty-mark"><AgentsIcon name="sparkles" size={20} /></span>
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

interface AgentsServiceOfflineViewProps {
    status: AgentServiceStatus;
    onExecuteCommand(commandId: string, ...args: unknown[]): void;
}

/**
 * Centered panel of the Agent page while the machine-level agent service is not connected.
 * The three buttons run the frontend service commands, so the panel needs no backend call of its own.
 */
function AgentsServiceOfflineView(props: AgentsServiceOfflineViewProps): React.ReactElement {
    if (props.status.phase === 'incompatible') {
        return <AgentsServiceIncompatibleView {...props} />;
    }
    return <div className="arkcode-agents-shell-offline" data-arkcode-agents-offline-phase={props.status.phase}>
        <div className="arkcode-agents-shell-offline-panel" role="status" aria-live="polite">
            <span className="arkcode-agents-shell-offline-mark" aria-hidden="true"><AgentsIcon name="warning" size={20} /></span>
            <h2>{offlineTitle(props.status.phase)}</h2>
            <p>{offlineDescription(props.status.phase)}</p>
            {props.status.url && <p className="arkcode-agents-shell-offline-url">{props.status.url}</p>}
            {props.status.error && <p className="arkcode-agents-shell-offline-error" role="alert">{props.status.error}</p>}
            <div className="arkcode-agents-shell-offline-actions">
                <button type="button" className="arkcode-agents-shell-offline-action" onClick={() => props.onExecuteCommand(AGENT_SERVICE_COMMANDS.connect.id)}>{AGENT_SERVICE_COMMANDS.connect.label}</button>
                <button type="button" className="arkcode-agents-shell-offline-action" onClick={() => props.onExecuteCommand(AGENT_SERVICE_COMMANDS.start.id)}>{AGENT_SERVICE_COMMANDS.start.label}</button>
                <button type="button" className="arkcode-agents-shell-offline-action" onClick={() => props.onExecuteCommand(AGENT_SERVICE_COMMANDS.status.id, AGENT_SERVICE_STATUS_PROBE_ARGUMENT)}>重试</button>
            </div>
        </div>
    </div>;
}

/**
 * Blocking panel of a service whose `serviceApi` this IDE does not speak.
 * Connecting cannot succeed, so the panel shows both versions and the supported range,
 * and the only action probes the service again after one of the two sides was updated.
 */
function AgentsServiceIncompatibleView(props: AgentsServiceOfflineViewProps): React.ReactElement {
    const status = props.status;
    return <div className="arkcode-agents-shell-offline" data-arkcode-agents-offline-phase={status.phase}>
        <div className="arkcode-agents-shell-offline-panel" role="alert" aria-live="assertive">
            <span className="arkcode-agents-shell-offline-mark" aria-hidden="true"><AgentsIcon name="warning" size={20} /></span>
            <h2>Agent 服务版本不兼容</h2>
            <p>This IDE and the running agent service use different service API versions. Update the IDE or the service to matching versions, then probe again.</p>
            {status.url && <p className="arkcode-agents-shell-offline-url">{status.url}</p>}
            <p>服务版本: {status.version || 'unknown'}</p>
            <p>服务 serviceApi: {formatServiceApi(status.serviceApi)}</p>
            <p>IDE 版本: {status.clientVersion || 'unknown'}</p>
            <p>IDE 支持的 serviceApi: {formatServiceApiRange(status.supportedServiceApi)}</p>
            {status.error && <p className="arkcode-agents-shell-offline-error" role="alert">{status.error}</p>}
            <div className="arkcode-agents-shell-offline-actions">
                <button type="button" className="arkcode-agents-shell-offline-action" onClick={() => props.onExecuteCommand(AGENT_SERVICE_COMMANDS.status.id, AGENT_SERVICE_STATUS_PROBE_ARGUMENT)}>重试探测</button>
            </div>
        </div>
    </div>;
}

function formatServiceApi(value: number | undefined): string {
    return value === undefined ? 'not reported' : String(value);
}

function formatServiceApiRange(value: number[] | undefined): string {
    return value?.length ? value.join(', ') : 'unknown';
}

function offlineTitle(phase: AgentServicePhase): string {
    switch (phase) {
        case 'unknown':
            return 'Agent 服务未连接';
        case 'unauthorized':
            return 'Agent 服务未登录';
        case 'stopped':
            return 'Agent 服务未运行';
        case 'incompatible':
            return 'Agent 服务版本不兼容';
        default:
            return 'Agent 服务不可用';
    }
}

function offlineDescription(phase: AgentServicePhase): string {
    switch (phase) {
        case 'unknown':
            return 'The IDE has not connected to the machine-level agent service yet. Start the service or connect to a running one.';
        case 'unauthorized':
            return 'Sign in to the machine-level agent service to load this workspace.';
        case 'stopped':
            return 'The agent service is not running. Start it, then connect.';
        case 'incompatible':
            return 'The running agent service uses a service API version that this IDE does not support. Update the IDE or the service.';
        default:
            return 'The IDE cannot reach the agent service. Check the URL and the service log, then retry.';
    }
}

interface AgentsSessionPaneProps {
    client: AgentsClientStore;
    sessionId: string;
    session?: SessionInfo;
    /** Opens the Memory page on the proposal of a `memory_propose` result. */
    onReviewMemory(proposalId: string): void;
}

function AgentsSessionPane(props: AgentsSessionPaneProps): React.ReactElement {
    const view = useAgentsSession(props.client, props.sessionId);
    const clientState = useAgentsClientState(props.client);
    const managed = Boolean(view.snapshot?.subagents?.managed);
    // The tool result row of a `memory_propose` call owns the review action, so the pane only reads the
    // proposal id to keep the pending badge of the sidebar current.
    const proposalId = lastPendingMemoryProposalId(view.snapshot?.messages);
    // A new proposal is not in the snapshot yet, so one load per proposal keeps the badge current.
    React.useEffect(() => {
        if (!proposalId) {
            return;
        }
        void props.client.loadMemory().catch(() => undefined);
    }, [props.client, proposalId]);
    return <div className="arkcode-agents-shell-session-pane">
        <ConversationView
            client={props.client}
            sessionId={props.sessionId}
            session={props.session}
            targetMessageId={view.snapshot?.targetMessageId}
            readOnly={Boolean(view.snapshot?.leafEntryId)}
            hideReasoning={clientState.settings?.conversation.hideReasoning ?? false}
            markdownLineBreaks={clientState.settings?.conversation.markdownLineBreaks ?? true}
            onReviewMemory={props.onReviewMemory}
            composer={managed ? undefined : <AgentsComposer
                client={props.client}
                sessionId={props.sessionId}
                session={props.session}
            />}
        />
    </div>;
}
