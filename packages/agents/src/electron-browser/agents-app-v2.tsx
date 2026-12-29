import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { AppBarService } from '@arkcode/app-bar/lib/browser/app-bar-service';
import { FileRevealService } from '@arkcode/app-bar/lib/browser/file-reveal-service';
import { NavigationHistoryService } from '@arkcode/app-bar/lib/browser/navigation-history-service';
import { ContributionProvider } from '@theia/core';
import { ApplicationShell, OpenerService } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { CommandService } from '@theia/core/lib/common/command';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import type { AgentServicePhase, AgentServiceStatus } from '../common/agent-service-api';
import type { AgentMessage, SessionInfo, SessionSearchFilters, Workspace } from '../common/agents-types';
import { focusComposerEditingTarget } from '../ui/conversation/composer-editing';
import { pendingMemoryProposalId } from '../ui/conversation/tool-call';
import { AgentsMemoryPage } from '../ui/pages/memory-page';
import { normalizeSessionSearchQuery, sessionSearchFiltersKey } from '../ui/session-search-cache';
import { normalizeAgentsSettingsSection } from '../ui/settings/settings-types';
import {
    AgentsClientStore,
    AgentsComposer,
    AgentsIcon,
    AgentsNameDialog,
    AgentsSettingsDialog,
    AgentsUiProvider,
    ConversationView,
    DEFAULT_SESSION_SEARCH_FILTERS,
    SessionList,
    SessionSearchInputRow,
    SessionSearchPage,
    useAgentsClientState,
    useAgentsSession,
    type AgentsSessionOpenOptions,
    type ParsedSessionLink,
    type AgentsSettingsSection
} from '../ui';
import { AgentServiceFrontendStatus } from './agent-service-connection';
import { AGENT_SERVICE_COMMANDS, AGENT_SERVICE_STATUS_PROBE_ARGUMENT } from './agents-service-contribution';
import { AgentsConnection } from './agents-connection';
import { agentsStorageAdapter, AgentsPlatform, AgentsService, selectRendererWorkspace } from './agents-platform';
import './agents-shell.css';

export { AgentsService };

/** Page the main column of the shell renders; the session pane keeps the state of the shell. */
export type AgentsShellPage = 'session' | 'settings' | 'memory';

/** Main view inside the session page while a session search is active. */
export type AgentsSessionSearchView = 'results' | 'session';

/** Active session search state stored in one history entry. */
export interface AgentsSessionSearchNavigationState {
    query: string;
    filters: SessionSearchFilters;
    view: AgentsSessionSearchView;
}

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
    searchState?: AgentsSessionSearchNavigationState;
}

/** Shell state that stays in the Agents app contribution while the React tree is unmounted. */
interface AgentsShellNavigationState {
    page: AgentsShellPage;
    settingsSection: AgentsSettingsSection;
    memoryProposalId?: string;
    message?: string;
    leafEntryId?: string;
    sessionSearchOpen: boolean;
    sessionSearchQuery: string;
    sessionSearchFilters: SessionSearchFilters;
    sessionSearchView: AgentsSessionSearchView;
}

interface AgentsShellNavigationApi {
    applyNavigationState(state: AgentsNavigationState): Promise<void>;
}

interface AgentsNavigationBridge {
    reportState(state: AgentsShellNavigationState): void;
    register(api: AgentsShellNavigationApi): () => void;
}

function normalizeSessionSearchFilters(value: unknown): SessionSearchFilters {
    if (!value || typeof value !== 'object') {
        return { ...DEFAULT_SESSION_SEARCH_FILTERS };
    }
    const source = value as Record<string, unknown>;
    return {
        includeAssistant: typeof source.includeAssistant === 'boolean'
            ? source.includeAssistant
            : DEFAULT_SESSION_SEARCH_FILTERS.includeAssistant,
        includeUser: typeof source.includeUser === 'boolean'
            ? source.includeUser
            : DEFAULT_SESSION_SEARCH_FILTERS.includeUser,
        includeToolCalls: typeof source.includeToolCalls === 'boolean'
            ? source.includeToolCalls
            : DEFAULT_SESSION_SEARCH_FILTERS.includeToolCalls,
        includeSubagent: typeof source.includeSubagent === 'boolean'
            ? source.includeSubagent
            : DEFAULT_SESSION_SEARCH_FILTERS.includeSubagent
    };
}

function readSessionSearchNavigationState(value: unknown): AgentsSessionSearchNavigationState | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const source = value as Record<string, unknown>;
    if (typeof source.query !== 'string' || source.query.trim().length === 0) {
        return undefined;
    }
    return {
        query: source.query,
        filters: normalizeSessionSearchFilters(source.filters),
        view: source.view === 'session' ? 'session' : 'results'
    };
}

function buildSessionSearchNavigationState(
    state: Pick<AgentsShellNavigationState, 'sessionSearchOpen' | 'sessionSearchQuery' | 'sessionSearchFilters' | 'sessionSearchView'>
): AgentsSessionSearchNavigationState | undefined {
    if (!state.sessionSearchOpen || state.sessionSearchQuery.trim().length === 0) {
        return undefined;
    }
    return {
        query: state.sessionSearchQuery,
        filters: { ...state.sessionSearchFilters },
        view: state.sessionSearchView === 'session' ? 'session' : 'results'
    };
}

function isSearchResultsVisible(state: AgentsShellNavigationState): boolean {
    return state.page === 'session'
        && state.sessionSearchOpen
        && state.sessionSearchQuery.trim().length > 0
        && state.sessionSearchView === 'results';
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
    if (typeof source.settingsSection === 'string' && source.settingsSection) result.settingsSection = normalizeAgentsSettingsSection(source.settingsSection);
    if (typeof source.memoryProposalId === 'string' && source.memoryProposalId) result.memoryProposalId = source.memoryProposalId;
    const searchState = readSessionSearchNavigationState(source.searchState);
    if (searchState) result.searchState = searchState;
    return result;
}

function checkNavigationWorkspace(target: AgentsNavigationState, workspace: Workspace | undefined): void {
    if ((target.workspaceId && target.workspaceId !== workspace?.id) ||
        (target.workspacePath && target.workspacePath !== workspace?.path)) {
        throw new Error('Open the target workspace before following this session link or history entry.');
    }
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
    readonly remote: boolean;
    /** Returns false when the connection changed before initialization finished. */
    syncWorkspace(source: 'warmup' | 'shell'): Promise<boolean>;
    dispose(): void;
}

interface WorkspaceBinding {
    readonly url: string;
    readonly controller: AbortController;
    initialized: boolean;
    hasMounted: boolean;
    inFlight?: Promise<boolean>;
}

const REMOTE_WORKSPACE_TIMEOUT_MS = 30_000;

function createShellSession(
    service: AgentsService, connection: AgentsConnection, storageService: StorageService,
    workspaceService: WorkspaceService, serviceStatus: AgentServiceFrontendStatus
): AgentsShellSession {
    const remote = new URLSearchParams(window.location.search).has('localPort');
    const store = new AgentsClientStore(service, agentsStorageAdapter(storageService), { remote });
    store.setServiceApi(serviceStatus.current.serviceApi);
    const stopServiceApiWatch = serviceStatus.onDidChange(status => store.setServiceApi(status.serviceApi));
    let binding: WorkspaceBinding | undefined;
    let disposed = false;

    const loadWorkspace = async (current: WorkspaceBinding): Promise<boolean> => {
        const { signal } = current.controller;
        try {
            const initialState = current.initialized
                ? await service.getState()
                : await selectRendererWorkspace(service, workspaceService, signal);
            if (signal.aborted) return false;
            if (remote && !initialState.runtime.workspace?.id) {
                throw new Error('The agent service could not bind the remote workspace directory.');
            }
            await store.loadInitialState(initialState);
            if (signal.aborted) return false;
            current.initialized = true;
            return true;
        } catch (error) {
            if (signal.aborted) return false;
            throw error;
        }
    };

    // The RPC can outlive its renderer binding. Stop waiting on disconnect, and invalidate only
    // this attempt on failure so a late response cannot initialize the store after a retry.
    const loadRemoteWorkspace = (current: WorkspaceBinding): Promise<boolean> => {
        const { signal } = current.controller;
        let timer: ReturnType<typeof setTimeout>;
        let cancel: () => void;
        const interrupted = new Promise<boolean>((resolve, reject) => {
            cancel = () => resolve(false);
            signal.addEventListener('abort', cancel);
            timer = setTimeout(() => reject(new Error(
                'Loading the remote workspace timed out after 30 seconds.'
            )), REMOTE_WORKSPACE_TIMEOUT_MS);
        });
        return Promise.race([loadWorkspace(current), interrupted]).catch(reason => {
            if (binding !== current || signal.aborted) return false;
            binding = undefined;
            current.controller.abort();
            throw reason;
        }).finally(() => {
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
        });
    };

    // The subscription stays attached while another app owns the shell, so the store keeps the open
    // session and its transcript current and a later mount renders them without another request.
    const stopListening = connection.listen(frame => store.onFrame(frame));
    return {
        store,
        remote,
        syncWorkspace(source) {
            const { phase, url } = serviceStatus.current;
            if (phase !== 'connected' || binding?.url !== url) {
                binding?.controller.abort();
                binding = undefined;
            }
            if (disposed || phase !== 'connected') return Promise.resolve(false);
            binding ??= { url, controller: new AbortController(), initialized: false, hasMounted: false };
            const current = binding;

            // The first mount can consume a completed warmup. Later mounts refresh the session list.
            const refresh = source === 'shell' && current.hasMounted;
            if (source === 'shell') current.hasMounted = true;
            if (current.inFlight) return current.inFlight;
            if (current.initialized && !refresh) return Promise.resolve(true);
            const loading = remote ? loadRemoteWorkspace(current) : loadWorkspace(current);
            current.inFlight = loading.finally(() => { current.inFlight = undefined; });
            return current.inFlight;
        },
        dispose: () => {
            disposed = true;
            binding?.controller.abort();
            stopListening();
            stopServiceApiWatch.dispose();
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

    @inject(ApplicationShell)
    protected readonly applicationShell: ApplicationShell;

    @inject(FileRevealService)
    protected readonly fileReveal: FileRevealService;

    @inject(ContributionProvider) @named(AppContribution)
    protected readonly apps: ContributionProvider<AppContribution>;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(AgentServiceFrontendStatus)
    protected readonly serviceStatus: AgentServiceFrontendStatus;

    @inject(CommandService)
    protected readonly commandService: CommandService;

    protected readonly toDispose = new DisposableCollection();

    /** Store holder that outlives the React tree, because an app switch unmounts that tree. */
    protected shellSession: AgentsShellSession | undefined;

    /** Shell page state that outlives the React tree, so app switches and history entries keep it. */
    protected shellNavigationState: AgentsShellNavigationState = {
        page: 'session',
        settingsSection: 'providers',
        sessionSearchOpen: false,
        sessionSearchQuery: '',
        sessionSearchFilters: { ...DEFAULT_SESSION_SEARCH_FILTERS },
        sessionSearchView: 'results'
    };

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
        const searchState = buildSessionSearchNavigationState(shell);
        return {
            ...(workspace ? { workspaceId: workspace.id, workspacePath: workspace.path } : {}),
            ...(storeState?.activeSessionId ? { sessionId: storeState.activeSessionId } : {}),
            ...(shell.message ? { message: shell.message } : {}),
            ...(shell.leafEntryId ? { leafEntryId: shell.leafEntryId } : {}),
            page: shell.page,
            settingsSection: shell.settingsSection,
            ...(shell.memoryProposalId ? { memoryProposalId: shell.memoryProposalId } : {}),
            ...(searchState ? { searchState } : {})
        };
    }

    /** Applies a history entry after the React shell is ready, or waits for the shell to mount. */
    restoreNavigationState(state: unknown): Promise<void> | void {
        const request = readAgentsNavigationState(state);
        if (!request) {
            return;
        }
        const workspace = this.shellSession?.store.getState().workspace;
        if (workspace) {
            checkNavigationWorkspace(request, workspace);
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
            this.shellSession = createShellSession(
                this.service, this.connection, this.storageService, this.workspaceService, this.serviceStatus
            );
            window.addEventListener('pagehide', this.releaseShellSession);
        }
        return this.shellSession;
    }

    /**
     * Warms the shared Agents store at frontend start, so status bar counts work before the Agent
     * page is opened. Errors stay silent, because the React shell reports workspace and connection
     * errors when it mounts.
     */
    onStart(): void {
        const session = this.getShellSession();
        const sync = (): void => {
            void session.syncWorkspace('warmup').catch(() => undefined);
        };
        this.toDispose.push(this.serviceStatus.onDidChange(sync));
        sync();
    }

    onStop(): void {
        this.toDispose.dispose();
        this.releaseShellSession();
    }

    /** Counts running sessions and unread finished sessions across visible active sessions in the shared store. */
    getSessionStatusCounts(): { running: number; finished: number } {
        const state = this.shellSession?.store.getState();
        if (!state) {
            return { running: 0, finished: 0 };
        }
        let running = 0;
        let finished = 0;
        for (const session of state.sessions) {
            if (session.subagentOrigin || session.archived) {
                continue;
            }
            const status = state.statuses[session.id];
            if (!status) {
                continue;
            }
            if (status.state === 'running') {
                running += 1;
            } else if (status.state === 'ready' && status.unread) {
                finished += 1;
            }
        }
        return { running, finished };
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
            serviceStatus={this.serviceStatus}
            commandService={this.commandService}
            navigationHistory={this.navigationHistory}
            applicationShell={this.applicationShell}
            fileReveal={this.fileReveal}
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
    serviceStatus: AgentServiceFrontendStatus;
    commandService: CommandService;
    showEditor: () => void;
    navigationHistory: NavigationHistoryService;
    applicationShell: ApplicationShell;
    fileReveal: FileRevealService;
    navigationBridge: AgentsNavigationBridge;
    initialShellState: AgentsShellNavigationState;
}

const SIDEBAR_WIDTH_KEY = 'arkcode.agents.sidebarWidth';

function restoredSidebarWidth(value: unknown): number {
    const width = Number(value);
    return Number.isFinite(width) && width >= 220 ? Math.min(460, width) : 280;
}

function AgentsShell(props: AgentsShellProps): React.ReactElement {
    const { store, remote } = props.session;
    const clientState = useAgentsClientState(store);
    const workspaceId = clientState.workspace?.id;
    const [syncAttempt, retryWorkspace] = React.useReducer((attempt: number) => attempt + 1, 0);
    const activeSessionId = clientState.activeSessionId;
    const [shellError, setShellError] = React.useState<string>();
    const [busy, setBusy] = React.useState(false);
    const [shellState, setShellState] = React.useState<AgentsShellNavigationState>(() => ({
        page: props.initialShellState?.page ?? 'session',
        settingsSection: normalizeAgentsSettingsSection(props.initialShellState?.settingsSection),
        memoryProposalId: props.initialShellState?.memoryProposalId,
        message: props.initialShellState?.message,
        leafEntryId: props.initialShellState?.leafEntryId,
        sessionSearchOpen: props.initialShellState?.sessionSearchOpen ?? false,
        sessionSearchQuery: props.initialShellState?.sessionSearchQuery ?? '',
        sessionSearchFilters: normalizeSessionSearchFilters(props.initialShellState?.sessionSearchFilters),
        sessionSearchView: props.initialShellState?.sessionSearchView === 'session' ? 'session' : 'results'
    }));
    const shellStateRef = React.useRef(shellState);
    shellStateRef.current = shellState;
    const page = shellState.page;
    const settingsSection = shellState.settingsSection;
    const memoryProposalId = shellState.memoryProposalId;
    const navigationMutationRef = React.useRef(0);
    const syncReadyRef = React.useRef<Promise<void> | undefined>(undefined);
    const [groupOpen, setGroupOpen] = React.useState(false);
    const [sidebar, setSidebar] = React.useState<{ width: number; workspaceId?: string }>(() => ({
        width: remote ? 280 : restoredSidebarWidth(window.localStorage.getItem(SIDEBAR_WIDTH_KEY))
    }));
    const sidebarWidth = sidebar.width;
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
        const searchState = buildSessionSearchNavigationState(shell);
        return {
            ...(workspace ? { workspaceId: workspace.id, workspacePath: workspace.path } : {}),
            ...(storeState.activeSessionId ? { sessionId: storeState.activeSessionId } : {}),
            ...(shell.message ? { message: shell.message } : {}),
            ...(shell.leafEntryId ? { leafEntryId: shell.leafEntryId } : {}),
            page: shell.page,
            settingsSection: shell.settingsSection,
            ...(shell.memoryProposalId ? { memoryProposalId: shell.memoryProposalId } : {}),
            ...(searchState ? { searchState } : {})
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

    /** Updates the shell state and records the search results page when it becomes the visible main view. */
    const updateShellState = React.useCallback((patch: Partial<AgentsShellNavigationState>): void => {
        const previous = shellStateRef.current;
        const next = { ...previous, ...patch };
        shellStateRef.current = next;
        setShellState(next);
        if (navigationMutationRef.current > 0) {
            return;
        }
        if (!isSearchResultsVisible(previous) && isSearchResultsVisible(next)) {
            navigationMutationRef.current += 1;
            try {
                pushAgentHistory();
            } finally {
                navigationMutationRef.current -= 1;
            }
        }
    }, [pushAgentHistory]);

    const previousEntryMatchesSearchResults = React.useCallback((state: AgentsShellNavigationState): boolean => {
        const history = props.navigationHistory;
        if (!history || history.index <= 0) {
            return false;
        }
        const previous = history.entries[history.index - 1];
        if (!previous || previous.appId !== 'agents') {
            return false;
        }
        const parsed = readAgentsNavigationState(previous.state);
        const searchState = parsed?.searchState;
        if (!parsed || !searchState || searchState.view !== 'results') {
            return false;
        }
        if ((parsed.page ?? 'session') !== 'session') {
            return false;
        }
        if (normalizeSessionSearchQuery(searchState.query) !== normalizeSessionSearchQuery(state.sessionSearchQuery)) {
            return false;
        }
        return sessionSearchFiltersKey(searchState.filters) === sessionSearchFiltersKey(state.sessionSearchFilters);
    }, [props.navigationHistory]);

    /** Shows the kept results page and records a history entry when it was hidden behind a session. */
    const showSearchResultsPage = React.useCallback((): void => {
        updateShellState({ page: 'session', sessionSearchView: 'results' });
    }, [updateShellState]);

    const backToSearchResults = React.useCallback((): void => {
        const history = props.navigationHistory;
        if (history && !history.isRestoring && previousEntryMatchesSearchResults(shellStateRef.current)) {
            void history.back().then(moved => {
                if (!moved) {
                    showSearchResultsPage();
                }
            }, () => showSearchResultsPage());
            return;
        }
        showSearchResultsPage();
    }, [props.navigationHistory, previousEntryMatchesSearchResults, showSearchResultsPage]);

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

    const openSessionSearch = React.useCallback((): void => {
        updateShellState({
            sessionSearchOpen: true,
            sessionSearchQuery: '',
            sessionSearchFilters: { ...DEFAULT_SESSION_SEARCH_FILTERS },
            sessionSearchView: 'results'
        });
    }, [updateShellState]);

    const closeSessionSearch = React.useCallback((): void => {
        updateShellState({
            sessionSearchOpen: false,
            sessionSearchQuery: '',
            sessionSearchView: 'results'
        });
    }, [updateShellState]);

    const changeSessionSearchQuery = React.useCallback((query: string): void => {
        updateShellState({
            sessionSearchOpen: true,
            sessionSearchQuery: query,
            sessionSearchView: 'results'
        });
    }, [updateShellState]);

    const changeSessionSearchFilters = React.useCallback((filters: SessionSearchFilters): void => {
        updateShellState({ sessionSearchFilters: filters, sessionSearchView: 'results' });
    }, [updateShellState]);

    const openSessionSearchResult = React.useCallback((sessionId: string, messageId: string): void => {
        navigationMutationRef.current += 1;
        try {
            updateShellState({ page: 'session', message: messageId || undefined, leafEntryId: undefined, sessionSearchView: 'session' });
            const selection = selectSession(sessionId, messageId ? { message: messageId } : undefined);
            pushAgentHistory();
            void selection;
        } finally {
            navigationMutationRef.current -= 1;
        }
    }, [selectSession, updateShellState, pushAgentHistory]);

    // Session links arrive from rendered messages, so the platform callback reads the latest store.
    const selectSessionRef = React.useRef(selectSession);
    selectSessionRef.current = selectSession;
    const openSessionLink = React.useCallback(async (link: ParsedSessionLink): Promise<void> => {
        const workspace = store.getState().workspace;
        checkNavigationWorkspace(link, workspace);
        const state = await props.service.getState();
        if (!workspace || state.runtime.workspace?.id !== workspace.id || state.runtime.workspace?.path !== workspace.path ||
            !state.sessions.some(session => session.id === link.sessionId)) {
            throw new Error('The linked session is not present in this workspace.');
        }
        navigationMutationRef.current += 1;
        try {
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

    const platform = React.useMemo(() => new AgentsPlatform({
        service: props.service,
        openerService: props.openerService,
        storageService: props.storageService,
        clipboardService: props.clipboardService,
        themeService: props.themeService,
        showEditor: props.showEditor,
        navigationHistory: props.navigationHistory,
        applicationShell: props.applicationShell,
        fileReveal: props.fileReveal,
        openProviderSettings: () => {
            updateShellState({ settingsSection: 'providers', page: 'settings' });
        },
        openSession: (sessionId, options, workspaceId) => openSessionLinkRef.current({ sessionId, workspaceId, ...options })
    }), [props.service, props.openerService, props.storageService, props.clipboardService, props.themeService, props.showEditor, props.navigationHistory, props.applicationShell, props.fileReveal, updateShellState]);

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
        if (sessionId && (sessionId === draft || store.getState().sessions.some(session => session.id === sessionId))) {
            await selectSessionRef.current(sessionId);
            return;
        }
        // A session of the previous workspace or of a deleted session leaves the view on the new session page.
        if (store.getState().activeSessionId) {
            store.setActiveSession(undefined);
        }
    }, [store]);

    // A renderer keeps one directory across app switches and rebinds it after a reconnect.
    React.useEffect(() => {
        if (!serviceConnected) {
            syncReadyRef.current = undefined;
            return;
        }
        setShellError(undefined);
        store.dismissConnectionError();
        let cancelled = false;
        const sync = async (): Promise<void> => {
            const ready = await props.session.syncWorkspace('shell');
            if (ready && !cancelled) await restoreSelection();
        };
        syncReadyRef.current = sync().catch(reason => {
            if (!cancelled) setShellError(describeError(reason));
        });
        return () => { cancelled = true; };
    }, [serviceConnected, serviceStatus.url, props.session, restoreSelection, store, syncAttempt]);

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
        if (props.serviceStatus.current.phase === 'connected') {
            await syncReadyRef.current;
        }
        // Offline history also carries page and message state. Validate before applying any of it.
        const current = store.getState();
        checkNavigationWorkspace(state, current.workspace);
        if (state.sessionId) {
            const known = current.workspace && (current.sessions.some(session => session.id === state.sessionId) ||
                await store.getDraftSession(current.workspace.id) === state.sessionId);
            if (!known) {
                throw new Error('The session of the history entry is no longer present in this workspace.');
            }
        }

        navigationMutationRef.current += 1;
        try {
            if (state.sessionId && props.serviceStatus.current.phase === 'connected') {
                const options = state.message || state.leafEntryId ? {
                    ...(state.message ? { message: state.message } : {}),
                    ...(state.leafEntryId ? { leafEntryId: state.leafEntryId } : {})
                } : undefined;
                await selectSessionRef.current(state.sessionId, options);
            }
            const searchState = state.searchState;
            updateShellState({
                page: state.page ?? 'session',
                ...(state.settingsSection ? { settingsSection: state.settingsSection } : {}),
                memoryProposalId: state.memoryProposalId,
                message: state.message,
                leafEntryId: state.leafEntryId,
                sessionSearchOpen: Boolean(searchState),
                sessionSearchQuery: searchState?.query ?? '',
                sessionSearchFilters: searchState ? { ...searchState.filters } : { ...DEFAULT_SESSION_SEARCH_FILTERS },
                sessionSearchView: searchState?.view ?? 'results'
            });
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

    // DirectoryWorkspaceStorageService scopes the key by remote and directory. Mark the
    // width ready for resizing only after the read for this workspace has settled.
    React.useEffect(() => {
        if (!remote || !workspaceId) return;
        let cancelled = false;
        void props.storageService.getData<number>(SIDEBAR_WIDTH_KEY).catch(() => undefined).then(value => {
            if (!cancelled) setSidebar({ workspaceId, width: restoredSidebarWidth(value) });
        });
        return () => { cancelled = true; };
    }, [remote, workspaceId, props.storageService]);

    React.useEffect(() => {
        if (!remote) window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    }, [remote, sidebarWidth]);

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
        if (remote && (!workspaceId || sidebar.workspaceId !== workspaceId)) return;
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = sidebarWidth;
        let width = startWidth;
        setSidebarResizing(true);
        const move = (moveEvent: PointerEvent): void => {
            width = Math.min(460, Math.max(220, startWidth + moveEvent.clientX - startX));
            setSidebar({ workspaceId, width });
        };
        const stop = (): void => {
            if (remote && width !== startWidth && store.getState().workspace?.id === workspaceId) {
                void props.storageService.setData(SIDEBAR_WIDTH_KEY, width).catch(() => undefined);
            }
            setSidebarResizing(false);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', stop);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
    }, [remote, workspaceId, sidebar.workspaceId, sidebarWidth, store, props.storageService]);

    const activeSession = activeSessionId ? clientState.sessions.find(session => session.id === activeSessionId) : undefined;
    const pendingMemoryCount = clientState.memory?.proposals.filter(proposal => proposal.status === 'pending').length ?? 0;
    const searchActive = shellState.sessionSearchOpen && shellState.sessionSearchQuery.trim().length > 0;
    const resultsVisible = searchActive && shellState.sessionSearchView === 'results';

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

    if (!workspaceId) {
        if (remote && shellError) {
            return <div className="arkcode-agents-shell-offline">
                <div className="arkcode-agents-shell-offline-panel" role="alert">
                    <p className="arkcode-agents-shell-offline-error">{shellError}</p>
                    <button type="button" className="arkcode-agents-shell-offline-action" onClick={() => retryWorkspace()}>Retry</button>
                </div>
            </div>;
        }
        return <div role={banner ? 'alert' : 'status'}>{banner ?? 'Loading workspace…'}</div>;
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
                        <button
                            type="button"
                            className={shellState.sessionSearchOpen ? 'active' : ''}
                            title="Search sessions"
                            aria-label="Search sessions"
                            aria-pressed={shellState.sessionSearchOpen}
                            onClick={() => shellState.sessionSearchOpen ? closeSessionSearch() : openSessionSearch()}
                        >
                            <AgentsIcon name="search" size={14} />
                        </button>
                        <button type="button" title="New session group" aria-label="New session group" onClick={() => setGroupOpen(true)}>
                            <AgentsIcon name="folder-plus" size={14} />
                        </button>
                        <button type="button" title="New session" aria-label="New session" onClick={createSession}>
                            <AgentsIcon name="plus" size={14} />
                        </button>
                        <button
                            type="button"
                            className={page === 'settings' ? 'active' : ''}
                            title="Settings"
                            aria-label="Settings"
                            aria-pressed={page === 'settings'}
                            onClick={() => updateShellState({ page: shellStateRef.current.page === 'settings' ? 'session' : 'settings' })}
                        >
                            <AgentsIcon name="gear" size={14} />
                        </button>
                    </div>
                </div>
                <div className="arkcode-agents-shell-sessions">
                    {shellState.sessionSearchOpen && <SessionSearchInputRow
                        query={shellState.sessionSearchQuery}
                        filters={shellState.sessionSearchFilters}
                        onQueryChange={changeSessionSearchQuery}
                        onFiltersChange={changeSessionSearchFilters}
                        onClose={closeSessionSearch}
                    />}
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
                        : <div className="arkcode-agents-shell-session-area">
                            {searchActive && <div className="arkcode-agents-shell-search-results" hidden={!resultsVisible}>
                                <SessionSearchPage
                                    client={store}
                                    query={shellState.sessionSearchQuery}
                                    filters={shellState.sessionSearchFilters}
                                    visible={resultsVisible}
                                    onOpenResult={openSessionSearchResult}
                                />
                            </div>}
                            {!resultsVisible && (activeSessionId
                                ? <AgentsSessionPane
                                    client={store}
                                    sessionId={activeSessionId}
                                    session={activeSession}
                                    onReviewMemory={openMemoryProposal}
                                    onBackToSearch={searchActive && shellState.sessionSearchView === 'session' ? backToSearchResults : undefined}
                                />
                                : <div className="arkcode-agents-shell-empty">
                                <span className="arkcode-agents-shell-empty-mark"><AgentsIcon name="sparkles" size={20} /></span>
                                <h2>{emptyTitle}</h2>
                                <p>{emptyText}</p>
                                <button type="button" disabled={busy} onClick={createSession}><AgentsIcon name="plus" size={14} />New session</button>
                            </div>)}
                        </div>}
            </main>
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
    /** Returns from a search result session to the cached search results page. */
    onBackToSearch?: () => void;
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
            onBackToSearch={props.onBackToSearch}
            composer={managed ? undefined : <AgentsComposer
                client={props.client}
                sessionId={props.sessionId}
                session={props.session}
            />}
        />
    </div>;
}
