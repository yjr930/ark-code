import * as React from 'react';
import type { AgentsFrame, AgentsService } from '../../common/agents-api';
import type { TerminalInfo } from '../../common/agent-terminals';
import type { AgentsUiPlatform } from '../platform';
import { AgentsIcon } from '../icons';
import { TERMINAL_COPY_SHORTCUT } from '../keyboard';
import { TerminalClient, type TerminalClientState } from './terminal-client';
import { DEFAULT_TERMINAL_APPEARANCE, normalizeAppearance, type TerminalAppearance } from './terminal-appearance';
import { TerminalSettingsDialog } from './terminal-settings';

const SIDEBAR_WIDTH_KEY = 'terminal.sidebarWidth';
const ACTIVE_TAB_KEY = 'terminal.active';
const APPEARANCE_KEY = 'terminal.appearance';
const MIN_SIDEBAR = 180;
const MAX_SIDEBAR = 420;

/**
 * Workspaces that already opened their first terminal in this frontend session.
 * The host keeps terminals across page mounts, so a remount must not start another shell.
 */
const autoCreatedWorkspaces = new Set<string>();

const connectionLabels: Record<TerminalClientState['connection'], string> = {
    connecting: 'Connecting…',
    connected: 'Connected',
    disconnected: 'Disconnected',
    exited: 'Exited',
    closed: 'Closed'
};

interface Notice {
    message: string;
    error: boolean;
}

/** Last message the terminal client reported, kept with the time it arrived. */
interface ClientMessage {
    text: string;
    at: number;
    /** Connection of that state; a new connection while the text repeats refreshes the time. */
    connection: TerminalClientState['connection'];
}

export interface TerminalPageProps {
    service: AgentsService;
    /** Subscribes to host frames; the shell owns the connection. */
    subscribeFrame(listener: (frame: AgentsFrame) => void): () => void;
    /** Palette of the surrounding host, used to refresh the xterm theme. */
    theme: 'light' | 'dark';
    storage?: AgentsUiPlatform['storage'];
}

type TerminalStorage = AgentsUiPlatform['storage'];

/** Storage failures must not stop the page; the value simply falls back. */
async function readValue<T>(storage: TerminalStorage, key: string, fallback: T): Promise<T> {
    try {
        const value = await storage.get<T>(key);
        return value === undefined ? fallback : value;
    } catch {
        return fallback;
    }
}

async function writeValue(storage: TerminalStorage, key: string, value: unknown): Promise<void> {
    try {
        await storage.set(key, value);
    } catch {
        // Best effort: the page keeps working with in-memory state.
    }
}

function describeError(reason: unknown): string {
    return reason instanceof Error && reason.message ? reason.message : 'The terminal host rejected the request.';
}

function messageTime(value: number): string {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

interface TerminalToolbarTipProps {
    label: string;
    hint: string;
    disabled?: boolean;
    onClick: () => void;
    children: React.ReactNode;
}

/** Toolbar button with a tooltip that opens on hover and focus and closes on Escape or blur. */
function TerminalToolbarTip(props: TerminalToolbarTipProps): React.ReactElement {
    const id = React.useId();
    const [open, setOpen] = React.useState(false);
    return <span
        className="arkcode-terminal-tip-anchor"
        onPointerEnter={event => {
            if (event.pointerType !== 'touch' && !props.disabled) setOpen(true);
        }}
        onPointerLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={event => {
            if (event.key !== 'Escape' || !open) return;
            event.stopPropagation();
            setOpen(false);
        }}
    >
        <button
            type="button"
            aria-label={props.label}
            aria-describedby={open ? id : undefined}
            disabled={props.disabled}
            onClick={props.onClick}
        >{props.children}</button>
        {open && <span className="arkcode-terminal-tooltip" role="tooltip" id={id}>{props.hint}</span>}
    </span>;
}

interface TerminalPaneProps {
    service: AgentsService;
    info: TerminalInfo;
    active: boolean;
    closing: boolean;
    theme: 'light' | 'dark';
    appearance: TerminalAppearance;
    onClient(id: string, client: TerminalClient | null): void;
    onInfo(info: TerminalInfo): void;
    onState(id: string, state: TerminalClientState): void;
    onClosed(id: string): void;
    onNotice(message: string, error: boolean): void;
}

/** One xterm instance; panes stay mounted while hidden so their buffers survive tab switches. */
function TerminalPane(props: TerminalPaneProps): React.ReactElement {
    const hostRef = React.useRef<HTMLDivElement>(null);
    const clientRef = React.useRef<TerminalClient | null>(null);
    const latest = React.useRef(props);
    latest.current = props;

    React.useEffect(() => {
        if (!hostRef.current) {
            return;
        }
        const client = new TerminalClient(hostRef.current, props.service, latest.current.info, latest.current.appearance, latest.current.theme, {
            onState: state => latest.current.onState(props.info.id, state),
            onInfo: info => latest.current.onInfo(info),
            onClosed: () => latest.current.onClosed(props.info.id),
            onNotice: (message, error) => latest.current.onNotice(message, error)
        });
        clientRef.current = client;
        latest.current.onClient(props.info.id, client);
        return () => {
            latest.current.onClient(props.info.id, null);
            clientRef.current = null;
            client.dispose();
        };
    }, [props.service, props.info.id]);

    React.useEffect(() => {
        clientRef.current?.setActive(props.active);
    }, [props.active]);

    React.useEffect(() => {
        clientRef.current?.setClosing(props.closing);
    }, [props.closing]);

    React.useEffect(() => {
        clientRef.current?.setAppearance(props.appearance);
    }, [props.appearance]);

    React.useEffect(() => {
        clientRef.current?.refreshTheme(props.theme);
    }, [props.theme]);

    return <div
        className="arkcode-terminal-pane"
        role="tabpanel"
        hidden={!props.active}
        data-terminal-id={props.info.id}
    >
        <div className="arkcode-terminal-host" ref={hostRef} />
    </div>;
}

/**
 * Standalone terminal page.
 *
 * pi-ark lists terminals in a horizontal tab bar; this page keeps the same host model and
 * puts the terminal list in the left column, mirroring the sessions column of the Agents app.
 */
export function TerminalPage(props: TerminalPageProps): React.ReactElement {
    const storage = props.storage;
    const [tabs, setTabs] = React.useState<TerminalInfo[]>([]);
    const [activeId, setActiveId] = React.useState('');
    const [states, setStates] = React.useState<Record<string, TerminalClientState>>({});
    const [messages, setMessages] = React.useState<Record<string, ClientMessage>>({});
    const [notice, setNotice] = React.useState<Notice | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [creating, setCreating] = React.useState(false);
    const [closing, setClosing] = React.useState<ReadonlySet<string>>(() => new Set());
    const [workspacePath, setWorkspacePath] = React.useState('');
    const [settingsOpen, setSettingsOpen] = React.useState(false);
    const [appearance, setAppearance] = React.useState<TerminalAppearance>(DEFAULT_TERMINAL_APPEARANCE);
    const [sidebarWidth, setSidebarWidth] = React.useState(260);
    const [resizing, setResizing] = React.useState(false);
    const clients = React.useRef(new Map<string, TerminalClient>());
    const mounted = React.useRef(false);
    const workspaceKey = React.useRef('');
    const closingRef = React.useRef(new Set<string>());
    const activeIdRef = React.useRef('');
    activeIdRef.current = activeId;
    const tabsRef = React.useRef<TerminalInfo[]>([]);
    tabsRef.current = tabs;
    const storageKey = React.useMemo(() => workspacePath ? `${ACTIVE_TAB_KEY}:${workspacePath}` : ACTIVE_TAB_KEY, [workspacePath]);

    const showNotice = React.useCallback((message: string, error: boolean): void => {
        if (mounted.current) {
            setNotice({ message, error });
        }
    }, []);

    React.useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    React.useEffect(() => {
        if (!notice || notice.error) {
            return;
        }
        const timer = window.setTimeout(() => setNotice(null), 2800);
        return () => window.clearTimeout(timer);
    }, [notice]);

    React.useEffect(() => {
        if (!storage) {
            return;
        }
        let cancelled = false;
        void readValue(storage, SIDEBAR_WIDTH_KEY, 260).then(width => {
            if (!cancelled && Number.isFinite(width)) {
                setSidebarWidth(Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, width)));
            }
        });
        void readValue(storage, APPEARANCE_KEY, DEFAULT_TERMINAL_APPEARANCE).then(value => {
            if (!cancelled) {
                setAppearance(normalizeAppearance(value));
            }
        });
        return () => {
            cancelled = true;
        };
    }, [storage]);

    const changeAppearance = React.useCallback((next: TerminalAppearance): void => {
        const normalized = normalizeAppearance(next);
        setAppearance(normalized);
        if (storage) {
            void writeValue(storage, APPEARANCE_KEY, normalized);
        }
    }, [storage]);

    const removeTab = React.useCallback((id: string): void => {
        if (!mounted.current) {
            return;
        }
        setNotice(null);
        setTabs(current => {
            const next = current.filter(tab => tab.id !== id);
            if (activeIdRef.current === id) {
                const index = current.findIndex(tab => tab.id === id);
                setActiveId(next[Math.min(index, next.length - 1)]?.id ?? '');
            }
            return next;
        });
        setStates(current => {
            const next = { ...current };
            delete next[id];
            return next;
        });
        setMessages(current => {
            if (!Object.prototype.hasOwnProperty.call(current, id)) return current;
            const next = { ...current };
            delete next[id];
            return next;
        });
    }, []);

    const createTab = React.useCallback(async (): Promise<void> => {
        setCreating(true);
        setNotice(null);
        try {
            const reference = [...clients.current.values()][0]?.terminal;
            const info = await props.service.createTerminal(reference ? { cols: reference.cols, rows: reference.rows } : {});
            if (!mounted.current) {
                return;
            }
            setTabs(current => current.some(tab => tab.id === info.id) ? current : [...current, info]);
            setActiveId(info.id);
        } catch (reason) {
            showNotice(`Cannot create terminal: ${describeError(reason)}`, true);
        } finally {
            if (mounted.current) {
                setCreating(false);
                setLoading(false);
            }
        }
    }, [props.service, showNotice]);

    const syncTabs = React.useCallback(async (restoreId: string): Promise<void> => {
        try {
            const list = await props.service.listTerminals();
            if (!mounted.current) {
                return;
            }
            if (list.length === 0 && !autoCreatedWorkspaces.has(workspaceKey.current)) {
                autoCreatedWorkspaces.add(workspaceKey.current);
                await createTab();
                return;
            }
            setTabs(list);
            setStates(current => Object.fromEntries(Object.entries(current).filter(([id]) => list.some(tab => tab.id === id))));
            setActiveId(current => {
                if (list.some(tab => tab.id === current)) {
                    return current;
                }
                if (restoreId && list.some(tab => tab.id === restoreId)) {
                    return restoreId;
                }
                return list[0]?.id ?? '';
            });
        } catch (reason) {
            showNotice(`Cannot load terminals: ${describeError(reason)}`, true);
        } finally {
            if (mounted.current) {
                setLoading(false);
            }
        }
    }, [createTab, props.service, showNotice]);

    // Load the workspace path, restore the selected tab, then read the terminal list.
    React.useEffect(() => {
        let cancelled = false;
        void (async () => {
            let path = '';
            try {
                const state = await props.service.getState();
                path = state.runtime.workspace?.path ?? '';
            } catch {
                // The terminal list still loads; the active tab simply falls back to the first one.
            }
            if (cancelled) {
                return;
            }
            workspaceKey.current = path;
            setWorkspacePath(path);
            const restore = storage ? await readValue(storage, path ? `${ACTIVE_TAB_KEY}:${path}` : ACTIVE_TAB_KEY, '') : '';
            if (!cancelled) {
                await syncTabs(restore);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [props.service, storage, syncTabs]);

    React.useEffect(() => props.subscribeFrame(frame => {
        for (const client of clients.current.values()) {
            client.handleFrame(frame);
        }
    }), [props.subscribeFrame]);

    React.useEffect(() => {
        if (!storage || !activeId) {
            if (storage && !activeId) {
                void writeValue(storage, storageKey, '');
            }
            return;
        }
        void writeValue(storage, storageKey, activeId);
    }, [activeId, storage, storageKey]);

    const onClient = React.useCallback((id: string, client: TerminalClient | null): void => {
        if (client) {
            clients.current.set(id, client);
        } else {
            clients.current.delete(id);
        }
    }, []);

    const onInfo = React.useCallback((info: TerminalInfo): void => {
        if (mounted.current) {
            setTabs(current => current.map(tab => tab.id === info.id ? info : tab));
        }
    }, []);

    const onState = React.useCallback((id: string, next: TerminalClientState): void => {
        if (!mounted.current) {
            return;
        }
        setStates(current => ({ ...current, [id]: next }));
        if (!next.message) {
            return;
        }
        setMessages(current => {
            const previous = current[id];
            return previous?.text === next.message && previous.connection === next.connection
                ? current
                : { ...current, [id]: { text: next.message, at: Date.now(), connection: next.connection } };
        });
    }, []);

    const closeTab = React.useCallback(async (id: string): Promise<void> => {
        if (closingRef.current.has(id)) {
            return;
        }
        closingRef.current.add(id);
        setClosing(new Set(closingRef.current));
        setNotice(null);
        const client = clients.current.get(id);
        client?.setClosing(true);
        try {
            await props.service.closeTerminal(id);
            removeTab(id);
        } catch (reason) {
            client?.setClosing(false);
            showNotice(`Cannot close terminal: ${describeError(reason)}`, true);
        } finally {
            closingRef.current.delete(id);
            if (mounted.current) {
                setClosing(new Set(closingRef.current));
            }
        }
    }, [props.service, removeTab, showNotice]);

    const selectTab = React.useCallback((id: string): void => {
        setActiveId(id);
        setNotice(null);
    }, []);

    const navigate = React.useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
        let next = index;
        if (event.key === 'ArrowDown') {
            next = (index + 1) % tabs.length;
        } else if (event.key === 'ArrowUp') {
            next = (index + tabs.length - 1) % tabs.length;
        } else if (event.key === 'Home') {
            next = 0;
        } else if (event.key === 'End') {
            next = tabs.length - 1;
        } else {
            return;
        }
        event.preventDefault();
        const target = tabs[next];
        if (!target) {
            return;
        }
        selectTab(target.id);
        document.getElementById(`arkcode-terminal-tab-${target.id}`)?.focus();
    }, [selectTab, tabs]);

    const beginResize = React.useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = sidebarWidth;
        setResizing(true);
        const move = (moveEvent: PointerEvent): void => {
            setSidebarWidth(Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, startWidth + moveEvent.clientX - startX)));
        };
        const stop = (): void => {
            setResizing(false);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', stop);
            setSidebarWidth(current => {
                if (storage) {
                    void writeValue(storage, SIDEBAR_WIDTH_KEY, current);
                }
                return current;
            });
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
    }, [sidebarWidth, storage]);

    const selected = tabs.find(tab => tab.id === activeId);
    const selectedState = selected ? states[selected.id] : undefined;
    const connection: TerminalClientState['connection'] = selected?.status === 'exited'
        ? 'exited'
        : selectedState?.connection ?? 'connecting';
    const statusTone = selected?.status === 'exited'
        ? 'exited'
        : connection === 'connected' ? 'ready' : connection === 'connecting' ? 'pending' : 'error';
    const statusText = closing.has(activeId)
        ? 'Closing terminal'
        : selected?.status === 'exited'
            ? `Exited${selected.exitCode === undefined ? '' : ` (${selected.exitCode})`}`
            : connectionLabels[connection];
    const canPaste = selected?.status === 'running' && connection === 'connected' && !closing.has(activeId);
    const lastMessage = selected ? messages[selected.id] : undefined;

    return <div
        className={`arkcode-terminal-shell ${props.theme} ${resizing ? 'sidebar-resizing' : ''}`}
        data-arkcode-agents-theme={props.theme}
        style={{ '--arkcode-terminal-sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
    >
        <aside className="arkcode-terminal-sidebar">
            <div className="arkcode-terminal-sidebar-head">
                <span>Terminal</span>
                <div className="arkcode-terminal-sidebar-actions">
                    <button type="button" title="New terminal" aria-label="New terminal" disabled={creating || loading} onClick={() => void createTab()}>
                        <AgentsIcon name="plus" size={14} />
                    </button>
                    <button type="button" title="Refresh terminals" aria-label="Refresh terminals" disabled={loading} onClick={() => void syncTabs(activeIdRef.current)}>
                        <AgentsIcon name="refresh" size={14} />
                    </button>
                </div>
            </div>
            <div className="arkcode-terminal-list" role="tablist" aria-label="Terminal tabs" aria-orientation="vertical">
                <div className="arkcode-terminal-new">
                    <button type="button" title="New terminal" aria-label="New terminal" disabled={creating || loading} onClick={() => void createTab()}>
                        <AgentsIcon name="plus" size={14} />
                        <span>New terminal</span>
                    </button>
                </div>
                {tabs.map((tab, index) => {
                    const state = states[tab.id];
                    const tone = tab.status === 'exited'
                        ? 'exited'
                        : state?.connection === 'connected' ? 'ready' : state?.connection === 'connecting' || !state ? 'pending' : 'error';
                    return <div key={tab.id} className={`arkcode-terminal-tab-row ${tab.id === activeId ? 'active' : ''}`}>
                        <button
                            id={`arkcode-terminal-tab-${tab.id}`}
                            type="button"
                            role="tab"
                            className="arkcode-terminal-tab-open"
                            aria-selected={tab.id === activeId}
                            tabIndex={tab.id === activeId ? 0 : -1}
                            title={tab.shell ? `${tab.title} — ${tab.shell}` : tab.title}
                            onClick={() => selectTab(tab.id)}
                            onKeyDown={event => navigate(event, index)}
                        >
                            <span className={`arkcode-terminal-tab-dot ${tone}`} aria-hidden="true" />
                            <span className="arkcode-terminal-tab-title">{tab.title}</span>
                        </button>
                        <button
                            type="button"
                            className="arkcode-terminal-tab-close"
                            title={`Close ${tab.title}`}
                            aria-label={`Close ${tab.title}`}
                            disabled={closing.has(tab.id)}
                            onClick={() => void closeTab(tab.id)}
                        >
                            <AgentsIcon name="x" size={12} />
                        </button>
                    </div>;
                })}
            </div>
            <button type="button" className={`arkcode-terminal-sidebar-settings ${settingsOpen ? 'active' : ''}`} onClick={() => setSettingsOpen(current => !current)}>
                <AgentsIcon name="wrench" size={14} />
                <span>Settings</span>
            </button>
        </aside>
        <div className="arkcode-terminal-rail" role="separator" aria-label="Resize sidebar" aria-orientation="vertical" onPointerDown={beginResize} />
        <main className="arkcode-terminal-main">
            <header className="arkcode-terminal-head">
                <div className="arkcode-terminal-heading">
                    <AgentsIcon name="terminal" size={14} />
                    <h2>{selected?.title ?? 'Terminal'}</h2>
                    {selected && <span className={`arkcode-terminal-status ${statusTone}`} role="status">
                        <span className="arkcode-terminal-status-dot" aria-hidden="true" />
                        {statusText}
                    </span>}
                    {workspacePath && <span className="arkcode-terminal-path" title={workspacePath}>{workspacePath}</span>}
                </div>
                <div className="arkcode-terminal-toolbar" role="toolbar" aria-label="Terminal actions">
                    <TerminalToolbarTip
                        label="Copy terminal selection"
                        hint={`Copy selection (${TERMINAL_COPY_SHORTCUT})`}
                        disabled={!selectedState?.hasSelection}
                        onClick={() => void clients.current.get(activeId)?.copy()}
                    ><AgentsIcon name="copy" size={14} /></TerminalToolbarTip>
                    <TerminalToolbarTip
                        label="Paste into terminal"
                        hint="Paste from clipboard"
                        disabled={!canPaste}
                        onClick={() => void clients.current.get(activeId)?.paste()}
                    ><AgentsIcon name="clipboard" size={14} /></TerminalToolbarTip>
                    <TerminalToolbarTip
                        label="Fit terminal"
                        hint="Fit terminal to the window"
                        disabled={!selected}
                        onClick={() => clients.current.get(activeId)?.fit()}
                    ><AgentsIcon name="expand" size={14} /></TerminalToolbarTip>
                </div>
            </header>
            {selected && <div className={`arkcode-terminal-statusbar ${statusTone}`} role="status" aria-live="polite">
                <span className={`arkcode-terminal-statusbar-state ${statusTone}`}>
                    <span className="arkcode-terminal-status-dot" aria-hidden="true" />
                    {statusText}
                </span>
                <span className="arkcode-terminal-statusbar-message">
                    {lastMessage
                        ? <>
                            <span className="arkcode-terminal-statusbar-label">Last message</span>
                            <span className="arkcode-terminal-statusbar-message-text">{lastMessage.text}</span>
                            <span className="arkcode-terminal-statusbar-time">{messageTime(lastMessage.at)}</span>
                        </>
                        : <span className="arkcode-terminal-statusbar-message-text">No client messages yet</span>}
                </span>
                <button
                    type="button"
                    className="arkcode-terminal-statusbar-retry"
                    aria-label="Reconnect terminal"
                    disabled={closing.has(selected.id)}
                    onClick={() => clients.current.get(selected.id)?.retry()}
                ><AgentsIcon name="refresh" size={12} />Retry</button>
            </div>}
            <div className="arkcode-terminal-panels">
                {notice && <div className={`arkcode-terminal-notice ${notice.error ? 'error' : ''}`} role={notice.error ? 'alert' : 'status'}>
                    <span>{notice.message}</span>
                    <button type="button" title="Dismiss message" aria-label="Dismiss message" onClick={() => setNotice(null)}>
                        <AgentsIcon name="x" size={12} />
                    </button>
                </div>}
                {tabs.map(tab => <TerminalPane
                    key={tab.id}
                    service={props.service}
                    info={tab}
                    active={tab.id === activeId}
                    closing={closing.has(tab.id)}
                    theme={props.theme}
                    appearance={appearance}
                    onClient={onClient}
                    onInfo={onInfo}
                    onState={onState}
                    onClosed={removeTab}
                    onNotice={showNotice}
                />)}
                {tabs.length === 0 && <div className="arkcode-terminal-empty">
                    <span className="arkcode-terminal-empty-mark"><AgentsIcon name="terminal" size={20} /></span>
                    <h3>{loading || creating ? 'Opening terminal' : 'No terminal tabs'}</h3>
                    <p>{loading || creating ? 'Starting a shell in this workspace.' : 'Create a terminal to run commands in this workspace.'}</p>
                    {!loading && !creating && <button type="button" onClick={() => void createTab()}>
                        <AgentsIcon name="plus" size={14} />
                        New terminal
                    </button>}
                </div>}
            </div>
        </main>
        {settingsOpen && <TerminalSettingsDialog
            service={props.service}
            appearance={appearance}
            onAppearanceChange={changeAppearance}
            onClose={() => setSettingsOpen(false)}
        />}
    </div>;
}
