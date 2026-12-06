import * as React from 'react';
import type { AgentsService } from '../common/agents-api';
import type { OpenSessionOptions } from '../common/agents-api';
import type { SessionInfo, Workspace } from '../common/agents-types';
import {
    AgentsClientStore,
    AgentsComposer,
    AgentsIcon,
    AgentsSettingsDialog,
    AgentsUiProvider,
    ConversationView,
    SessionList,
    useAgentsClientState,
    type ParsedSessionLink,
    type AgentsSettingsSection
} from '../ui';
import { createWebClient } from './client';
import { createWebPlatform, webStorage } from './platform';

function describeError(reason: unknown): string {
    return reason instanceof Error ? reason.message : String(reason);
}

export function WebRoot(): React.ReactElement {
    const [authenticated, setAuthenticated] = React.useState<boolean>();
    React.useEffect(() => {
        void fetch('/api/auth/session', { credentials: 'same-origin' })
            .then(response => response.ok ? response.json() : { authenticated: false })
            .then(body => setAuthenticated(Boolean(body?.authenticated)))
            .catch(() => setAuthenticated(false));
    }, []);
    if (authenticated === undefined) {
        return <div className="arkcode-web-loading">Connecting to Ark Code…</div>;
    }
    if (!authenticated) {
        return <LoginPage onSuccess={() => setAuthenticated(true)} />;
    }
    return <AgentsWebApp />;
}

function LoginPage(props: { onSuccess: () => void }): React.ReactElement {
    const [username, setUsername] = React.useState('admin');
    const [password, setPassword] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const submit = (event: React.FormEvent): void => {
        event.preventDefault();
        setBusy(true);
        setError(undefined);
        void fetch('/api/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username, password })
        }).then(async response => {
            if (!response.ok) {
                const body = await response.json().catch(() => ({ error: 'Login failed' }));
                throw new Error(body.error || 'Login failed');
            }
            props.onSuccess();
        }).catch(reason => setError(describeError(reason))).finally(() => setBusy(false));
    };
    return <main className="arkcode-web-login">
        <form onSubmit={submit}>
            <div className="arkcode-web-login-mark"><AgentsIcon name="sparkles" size={24} /></div>
            <h1>Ark Code</h1>
            <p>Sign in to the agent runtime on this server.</p>
            <label>Username<input value={username} autoComplete="username" onChange={event => setUsername(event.target.value)} /></label>
            <label>Password<input type="password" value={password} autoComplete="current-password" autoFocus onChange={event => setPassword(event.target.value)} /></label>
            {error && <div className="arkcode-web-error" role="alert">{error}</div>}
            <button type="submit" disabled={busy || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
            <LoginQr />
        </form>
    </main>;
}

interface LoginQrData {
    url: string;
    dataUrl: string;
}

function LoginQr(): React.ReactElement | null {
    const [data, setData] = React.useState<LoginQrData>();
    React.useEffect(() => {
        const controller = new AbortController();
        void fetch('/api/qr', { credentials: 'same-origin', signal: controller.signal })
            .then(async response => {
                if (!response.ok) {
                    return undefined;
                }
                return await response.json() as LoginQrData;
            })
            .then(body => {
                if (body?.url && body?.dataUrl) {
                    setData(body);
                }
            })
            .catch(() => undefined);
        return () => controller.abort();
    }, []);
    if (!data) {
        return null;
    }
    let loopback = false;
    try {
        loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(data.url).hostname);
    } catch {
        loopback = false;
    }
    if (loopback) {
        return <div className="arkcode-web-login-qr arkcode-web-login-qr-note">
            <AgentsIcon name="info" size={18} />
            <div>
                <strong>Open on another device</strong>
                <span>This server is using a loopback address. Start it with a LAN address to get a QR code that another device can open.</span>
            </div>
        </div>;
    }
    return <div className="arkcode-web-login-qr">
        <img src={data.dataUrl} alt={`QR code for ${data.url}`} />
        <div>
            <strong>Open on another device</strong>
            <span>{data.url}</span>
        </div>
    </div>;
}

function AgentsWebApp(): React.ReactElement {
    const client = React.useMemo(() => createWebClient(), []);
    const service = client.service;
    const store = React.useMemo(() => new AgentsClientStore(service, webStorage), [service]);
    const clientState = useAgentsClientState(store);
    const [activeSessionId, setActiveSessionId] = React.useState<string>();
    const [settingsOpen, setSettingsOpen] = React.useState(false);
    const [settingsSection, setSettingsSection] = React.useState<AgentsSettingsSection>('providers');
    const [sidebarOpen, setSidebarOpen] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [ready, setReady] = React.useState(false);
    const [previewPath, setPreviewPath] = React.useState<string>();
    const [filesOpen, setFilesOpen] = React.useState(false);
    const [workspaces, setWorkspaces] = React.useState<Workspace[]>([]);
    const [currentWorkspace, setCurrentWorkspace] = React.useState<Workspace>();
    const [workspaceBusy, setWorkspaceBusy] = React.useState(false);

    React.useEffect(() => {
        if (!sidebarOpen) {
            return;
        }
        const closeOnEscape = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                setSidebarOpen(false);
            }
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [sidebarOpen]);

    const selectSession = React.useCallback((sessionId: string, options?: OpenSessionOptions): void => {
        setActiveSessionId(sessionId);
        store.setActiveSession(sessionId);
        setSidebarOpen(false);
        setSettingsOpen(false);
        void store.openSession(sessionId, options).catch(() => undefined);
    }, [store]);

    const recoverState = React.useCallback(async (): Promise<void> => {
        const state = await service.getState();
        setWorkspaces(state.workspaces);
        setCurrentWorkspace(state.runtime.workspace ?? undefined);
        await store.loadInitialState();
    }, [service, store]);

    React.useEffect(() => {
        let disposed = false;
        client.connection.onFrame = frame => store.onFrame(frame);
        client.onReconnect = () => {
            void (async () => {
                await recoverState();
                const active = store.getState().activeSessionId;
                if (active && store.getState().sessions.some(session => session.id === active)) {
                    await store.openSession(active).catch(() => undefined);
                }
                if (!disposed) {
                    setError(undefined);
                    setReady(true);
                }
            })().catch(reason => {
                if (!disposed) {
                    setError(describeError(reason));
                }
            });
        };
        void client.connect()
            .then(() => recoverState())
            .then(() => {
                if (!disposed) {
                    setReady(true);
                }
            })
            .catch(reason => {
                if (!disposed) {
                    setError(describeError(reason));
                }
            });
        return () => {
            disposed = true;
            client.onReconnect = undefined;
            client.close();
            store.dispose();
        };
    }, [client, recoverState, store]);

    const switchWorkspace = React.useCallback((path: string): void => {
        if (!path || path === currentWorkspace?.path) {
            return;
        }
        setWorkspaceBusy(true);
        setError(undefined);
        setSettingsOpen(false);
        void service.selectWorkspace(path).then(async state => {
            setWorkspaces(state.workspaces);
            setCurrentWorkspace(state.runtime.workspace ?? state.workspaces.find(item => item.path === path));
            // Load the new workspace's sessions before clearing the selection;
            // otherwise the auto-select effect can pick a stale session.
            await store.loadInitialState();
            setPreviewPath(undefined);
            setFilesOpen(false);
            setReady(true);
            // The auto-select effect opens this workspace's draft session or its first session.
            setActiveSessionId(undefined);
            store.setActiveSession(undefined);
        }).catch(reason => setError(describeError(reason))).finally(() => setWorkspaceBusy(false));
    }, [currentWorkspace?.path, service, store]);

    const openSessionLink = React.useCallback(async (link: ParsedSessionLink): Promise<void> => {
        let workspace = currentWorkspace;
        let sessions = clientState.sessions;
        if (link.workspaceId && workspace?.id !== link.workspaceId) {
            const target = workspaces.find(item => item.id === link.workspaceId);
            if (!target) {
                throw new Error('The linked workspace is not registered in this runtime. Open that folder first.');
            }
            const state = await service.selectWorkspace(target.path);
            setWorkspaces(state.workspaces);
            setCurrentWorkspace(state.runtime.workspace ?? target);
            await store.loadInitialState();
            workspace = state.runtime.workspace ?? target;
            sessions = state.sessions;
            if (!state.sessions.some(session => session.id === link.sessionId)) {
                throw new Error('The linked session is not present in this workspace.');
            }
        }
        if (!workspace || !sessions.some(session => session.id === link.sessionId)) {
            return;
        }
        selectSession(link.sessionId, {
            ...(link.message ? { message: link.message } : {}),
            ...(link.leafEntryId ? { leafEntryId: link.leafEntryId } : {})
        });
    }, [clientState.sessions, currentWorkspace, selectSession, service, store, workspaces]);
    const openSessionLinkRef = React.useRef(openSessionLink);
    openSessionLinkRef.current = openSessionLink;

    React.useEffect(() => {
        let cancelled = false;
        if (activeSessionId && clientState.sessions.some(session => session.id === activeSessionId)) {
            return;
        }
        // A draft session has no list row, so it is restored by id before falling back to the list.
        void store.getDraftSession().then(draft => {
            if (cancelled) {
                return;
            }
            const state = store.getState();
            if (state.activeSessionId && state.sessions.some(session => session.id === state.activeSessionId)) {
                return;
            }
            if (draft) {
                if (state.activeSessionId !== draft) {
                    selectSession(draft);
                }
                return;
            }
            const first = state.sessions.find(session => !session.archived);
            if (first) {
                selectSession(first.id);
                return;
            }
            setActiveSessionId(undefined);
            store.setActiveSession(undefined);
        });
        return () => {
            cancelled = true;
        };
    }, [activeSessionId, clientState.sessions, selectSession, store]);

    React.useEffect(() => {
        const listener = (event: Event): void => {
            const path = (event as CustomEvent<{ path?: string }>).detail?.path;
            if (path) {
                setPreviewPath(path);
            }
        };
        window.addEventListener('arkcode-agents-preview', listener);
        return () => window.removeEventListener('arkcode-agents-preview', listener);
    }, []);

    const platform = React.useMemo(() => createWebPlatform({
        service,
        openProviderSettings: () => setSettingsOpen(true),
        openSession: (sessionId, options, workspaceId) => workspaceId
            ? openSessionLinkRef.current({
                sessionId,
                workspaceId,
                ...(options?.message ? { message: options.message } : {}),
                ...(options?.leafEntryId ? { leafEntryId: options.leafEntryId } : {})
            })
            : Promise.resolve(selectSession(sessionId, options))
    }), [selectSession, service]);

    const activeSession: SessionInfo | undefined = clientState.sessions.find(session => session.id === activeSessionId);

    const newSession = (): void => {
        setError(undefined);
        setSettingsOpen(false);
        void store.createSession().then(sessionId => {
            selectSession(sessionId);
        }).catch(reason => setError(describeError(reason)));
    };

    return <AgentsUiProvider runtime={{ service, platform }}>
        <div className={`arkcode-web-shell arkcode-agents-conversation ${sidebarOpen ? 'sidebar-open' : ''}`}>
            {sidebarOpen && <button type="button" className="arkcode-web-sidebar-scrim" aria-label="Close sessions" onClick={() => setSidebarOpen(false)} />}
            <aside id="arkcode-web-sessions" className="arkcode-web-sidebar arkcode-agents-session-list">
                <div className="arkcode-web-brand">
                    <AgentsIcon name="sparkles" size={16} /><span>Agents</span>
                    <button type="button" className="arkcode-web-sidebar-close" aria-label="Close sessions" onClick={() => setSidebarOpen(false)}><AgentsIcon name="x" size={16} /></button>
                </div>
                <div className="arkcode-web-workspace">
                    <label htmlFor="arkcode-web-workspace">Workspace</label>
                    <select
                        id="arkcode-web-workspace"
                        value={currentWorkspace?.path ?? ''}
                        disabled={workspaceBusy || workspaces.length === 0}
                        onChange={event => switchWorkspace(event.target.value)}
                    >
                        {!currentWorkspace && <option value="">Select a workspace</option>}
                        {workspaces.map(item => <option key={item.id || item.path} value={item.path}>{item.name}</option>)}
                        {currentWorkspace && !workspaces.some(item => item.path === currentWorkspace.path)
                            && <option value={currentWorkspace.path}>{currentWorkspace.name}</option>}
                    </select>
                    <small title={currentWorkspace?.path}>{workspaceBusy ? 'Switching workspace…' : currentWorkspace?.path ?? 'No workspace selected'}</small>
                </div>
                <div className="arkcode-web-sessions">
                    <SessionList
                        client={store}
                        activeSessionId={activeSessionId}
                        onSelectSession={selectSession}
                        onCreateSession={newSession}
                    />
                </div>
                <button type="button" className={`arkcode-web-settings-bar ${settingsOpen ? 'active' : ''}`} onClick={() => {
                    setSettingsOpen(current => !current);
                    setSidebarOpen(false);
                }}>
                    <AgentsIcon name="wrench" size={15} />
                    <span>Settings</span>
                </button>
            </aside>
            <main className="arkcode-web-main">
                {settingsOpen ? <AgentsSettingsDialog
                    mode="page"
                    service={service}
                    platform={platform}
                    client={store}
                    section={settingsSection}
                    onSectionChange={setSettingsSection}
                    onClose={() => setSettingsOpen(false)}
                /> : <>
                <header className="arkcode-web-header">
                    <button type="button" className="arkcode-web-menu" aria-label={sidebarOpen ? 'Close sessions' : 'Open sessions'} aria-expanded={sidebarOpen} aria-controls="arkcode-web-sessions" onClick={() => setSidebarOpen(current => !current)}>
                        <AgentsIcon name="menu" size={16} />
                    </button>
                    <h1>{currentWorkspace?.name || 'Agents'}</h1>
                    <button type="button" className="arkcode-web-icon" title="Browse workspace files" aria-label="Browse workspace files" onClick={() => setFilesOpen(true)}><AgentsIcon name="file" size={15} /><span className="arkcode-web-header-icon-label">Files</span></button>
                    <button type="button" className="arkcode-web-new" onClick={newSession}><AgentsIcon name="plus" size={14} />New agent</button>
                </header>
                {error && <div className="arkcode-web-error" role="alert">{error}</div>}
                {!ready && !error && <div className="arkcode-web-loading">Loading sessions…</div>}
                {activeSessionId
                    ? <div className="arkcode-web-pane">
                        <ConversationView
                            client={store}
                            sessionId={activeSessionId}
                            session={activeSession}
                            hideReasoning={clientState.settings?.conversation.hideReasoning ?? false}
                            markdownLineBreaks={clientState.settings?.conversation.markdownLineBreaks ?? true}
                            composer={<AgentsComposer client={store} sessionId={activeSessionId} session={activeSession} />}
                        />
                    </div>
                    : ready && <div className="arkcode-web-empty">
                        <span><AgentsIcon name="sparkles" size={26} /></span>
                        <h2>{clientState.sessions.length ? 'Select a session' : 'No sessions yet'}</h2>
                        <p>{clientState.sessions.length ? 'Pick a session in the list or start a new one.' : 'Start a session to ask the agent about this workspace.'}</p>
                        <button type="button" onClick={newSession}><AgentsIcon name="plus" size={14} />New agent</button>
                    </div>}
                </>}
            </main>
            {filesOpen && <FilesDialog
                workspaceName={currentWorkspace?.name}
                previewOpen={Boolean(previewPath)}
                onOpenFile={path => setPreviewPath(path)}
                onClose={() => setFilesOpen(false)}
            />}
            {previewPath && <FilePreviewDialog path={previewPath} onClose={() => setPreviewPath(undefined)} />}
        </div>
    </AgentsUiProvider>;
}


interface FilePreviewData {
    path: string;
    name: string;
    kind: 'text' | 'image' | 'binary';
    content?: string;
    dataUrl?: string;
    truncated?: boolean;
}

function FilePreviewDialog(props: { path: string; onClose: () => void }): React.ReactElement {
    const [data, setData] = React.useState<FilePreviewData>();
    const [error, setError] = React.useState<string>();
    React.useEffect(() => {
        const controller = new AbortController();
        fetch(`/api/file?path=${encodeURIComponent(props.path)}`, { credentials: 'same-origin', signal: controller.signal })
            .then(async response => {
                const body = await response.json().catch(() => ({ error: 'Unable to read the file' }));
                if (!response.ok) {
                    throw new Error(body.error || 'Unable to read the file');
                }
                setData(body);
            })
            .catch(reason => {
                if (!controller.signal.aborted) {
                    setError(reason instanceof Error ? reason.message : String(reason));
                }
            });
        return () => controller.abort();
    }, [props.path]);
    React.useEffect(() => {
        const listener = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                props.onClose();
            }
        };
        window.addEventListener('keydown', listener);
        return () => window.removeEventListener('keydown', listener);
    }, [props]);
    return <div className="arkcode-web-preview-backdrop" role="presentation" onMouseDown={event => {
        if (event.target === event.currentTarget) {
            props.onClose();
        }
    }}>
        <div className="arkcode-web-preview" role="dialog" aria-modal="true" aria-label={data?.name || 'File preview'}>
            <header>
                <div>
                    <strong>{data?.name || props.path.split(/[\\/]/).pop()}</strong>
                    <small title={data?.path || props.path}>{data?.path || props.path}</small>
                </div>
                <button type="button" className="arkcode-web-icon" aria-label="Close preview" onClick={props.onClose}><AgentsIcon name="x" size={15} /></button>
            </header>
            <div className="arkcode-web-preview-body">
                {error && <div className="arkcode-web-error" role="alert">{error}</div>}
                {!data && !error && <div className="arkcode-web-loading">Loading file…</div>}
                {data?.kind === 'image' && data.dataUrl && <img src={data.dataUrl} alt={data.name} />}
                {data?.kind === 'text' && <pre>{data.content}</pre>}
                {data?.kind === 'binary' && <div className="arkcode-web-loading">{data.truncated ? 'The file is too large to preview.' : 'This file type has no preview.'}</div>}
            </div>
        </div>
    </div>;
}

interface DirectoryEntry {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size: number;
    mtime: string;
}

interface DirectoryListing {
    root: string;
    path: string;
    parent?: string;
    entries: DirectoryEntry[];
    truncated: boolean;
}

function buildBreadcrumbs(root: string, path: string, rootName?: string): Array<{ name: string; path: string }> {
    const separator = root.includes('\\') ? '\\' : '/';
    const fallbackName = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
    const crumbs = [{ name: rootName?.trim() || fallbackName, path: root }];
    const relation = path.startsWith(root) ? path.slice(root.length) : '';
    const segments = relation.split(/[\\/]/).filter(Boolean);
    let cursor = root;
    for (const segment of segments) {
        cursor = cursor.endsWith(separator) ? `${cursor}${segment}` : `${cursor}${separator}${segment}`;
        crumbs.push({ name: segment, path: cursor });
    }
    return crumbs;
}

function formatFileSize(size: number): string {
    if (size < 1024) {
        return `${size} B`;
    }
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = size / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function formatFileTime(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

function FilesDialog(props: {
    workspaceName?: string;
    previewOpen: boolean;
    onOpenFile(path: string): void;
    onClose(): void;
}): React.ReactElement {
    const { previewOpen, onClose } = props;
    const [listing, setListing] = React.useState<DirectoryListing>();
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState<string>();
    const [filter, setFilter] = React.useState('');
    const requestId = React.useRef(0);

    const navigate = React.useCallback((path?: string): void => {
        requestId.current += 1;
        setFilter('');
        const current = requestId.current;
        const query = path ? `?path=${encodeURIComponent(path)}` : '';
        setLoading(true);
        setError(undefined);
        void fetch(`/api/files${query}`, { credentials: 'same-origin' })
            .then(async response => {
                const body = await response.json().catch(() => ({ error: 'Unable to read the directory' }));
                if (!response.ok) {
                    throw new Error(body.error || 'Unable to read the directory');
                }
                return body as DirectoryListing;
            })
            .then(body => {
                if (requestId.current === current) {
                    setListing(body);
                    setLoading(false);
                }
            })
            .catch(reason => {
                if (requestId.current === current) {
                    setError(describeError(reason));
                    setLoading(false);
                }
            });
    }, []);

    React.useEffect(() => {
        navigate();
    }, [navigate]);

    React.useEffect(() => {
        const listener = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && !previewOpen) {
                onClose();
            }
        };
        window.addEventListener('keydown', listener);
        return () => window.removeEventListener('keydown', listener);
    }, [onClose, previewOpen]);

    const crumbs = listing ? buildBreadcrumbs(listing.root, listing.path, props.workspaceName) : [];
    const visibleEntries = listing ? listing.entries.filter(entry => !filter.trim() || entry.name.toLowerCase().includes(filter.trim().toLowerCase())) : [];

    return <div className="arkcode-web-preview-backdrop arkcode-web-files-backdrop" role="presentation" onMouseDown={event => {
        if (event.target === event.currentTarget) {
            onClose();
        }
    }}>
        <div className="arkcode-web-preview arkcode-web-files-preview" role="dialog" aria-modal="true" aria-label="Workspace files">
            <header>
                <div className="arkcode-web-files-heading">
                    <div className="arkcode-web-files-title">
                        <strong>Files</strong>
                        {loading && <span className="arkcode-web-files-loading">Loading…</span>}
                    </div>
                    <nav className="arkcode-web-files-crumbs" aria-label="Current directory">
                        {crumbs.map((crumb, index) => <React.Fragment key={crumb.path}>
                            {index > 0 && <span className="arkcode-web-files-separator">/</span>}
                            <button
                                type="button"
                                disabled={index === crumbs.length - 1}
                                onClick={() => navigate(crumb.path)}
                            >{crumb.name}</button>
                        </React.Fragment>)}
                    </nav>
                </div>
                <div className="arkcode-web-files-actions">
                    <button
                        type="button"
                        className="arkcode-web-icon"
                        title="Parent directory"
                        aria-label="Parent directory"
                        disabled={!listing?.parent || loading}
                        onClick={() => listing?.parent && navigate(listing.parent)}
                    ><AgentsIcon name="arrow-up" size={15} /></button>
                    <button type="button" className="arkcode-web-icon" title="Close files" aria-label="Close files" onClick={onClose}><AgentsIcon name="x" size={15} /></button>
                </div>
            </header>
            <div className="arkcode-web-preview-body arkcode-web-files-body">
                <input
                    className="arkcode-web-files-filter"
                    value={filter}
                    placeholder="Filter this folder"
                    aria-label="Filter this folder"
                    onChange={event => setFilter(event.target.value)}
                />
                {error && <div className="arkcode-web-error" role="alert">{error}</div>}
                {!error && !listing && <div className="arkcode-web-loading">Loading directory…</div>}
                {listing && !loading && listing.entries.length === 0 && <div className="arkcode-web-files-empty">This directory is empty.</div>}
                {listing && listing.entries.length > 0 && visibleEntries.length === 0 && <div className="arkcode-web-files-empty">No entries match “{filter.trim()}”.</div>}
                {listing && visibleEntries.length > 0 && <ul className="arkcode-web-files-list">
                    {visibleEntries.map(entry => <li key={entry.path}>
                        <button
                            type="button"
                            className="arkcode-web-file-row"
                            title={entry.path}
                            onClick={() => entry.type === 'directory' ? navigate(entry.path) : props.onOpenFile(entry.path)}
                        >
                            {entry.type === 'directory'
                                ? <span className="arkcode-web-file-folder" aria-hidden="true" />
                                : <AgentsIcon name="file" size={14} />}
                            <span className="arkcode-web-file-name">{entry.name}{entry.type === 'directory' ? '/' : ''}</span>
                            <span className="arkcode-web-file-meta">{entry.type === 'directory' ? '' : formatFileSize(entry.size)}</span>
                            <span className="arkcode-web-file-time">{formatFileTime(entry.mtime)}</span>
                        </button>
                    </li>)}
                </ul>}
                {listing?.truncated && <div className="arkcode-web-files-note">Showing the first 500 entries.</div>}
            </div>
        </div>
    </div>;
}
