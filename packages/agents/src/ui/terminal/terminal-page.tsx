import * as React from 'react';
import type { AgentsFrame, AgentsService } from '../../common/agents-api';
import type { TerminalInfo } from '../../common/agent-terminals';
import type { AgentsUiPlatform } from '../platform';
import { AgentsIcon } from '../icons';
import {
    TERMINAL_CLEAR_SHORTCUT,
    TERMINAL_CLOSE_TAB_SHORTCUT,
    TERMINAL_COPY_SHORTCUT,
    TERMINAL_FIND_SHORTCUT,
    TERMINAL_LINK_SHORTCUT,
    TERMINAL_NEW_TAB_SHORTCUT,
    TERMINAL_PASTE_SHORTCUT,
    TERMINAL_SELECT_ALL_SHORTCUT
} from '../keyboard';
import { TerminalClient, type TerminalClientState, type TerminalPasteConfirmation, type TerminalShortcutAction } from './terminal-client';
import {
    DEFAULT_TERMINAL_APPEARANCE,
    MAX_TERMINAL_ZOOM,
    MIN_TERMINAL_ZOOM,
    normalizeAppearance,
    type NormalizedTerminalAppearance,
    type TerminalAppearance
} from './terminal-appearance';
import { TerminalContextMenu, type TerminalContextMenuEntry } from './terminal-context-menu';
import { TerminalCloseDialog, TerminalPasteDialog } from './terminal-dialogs';
import { TerminalFindBar } from './terminal-find';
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

interface PasteDialogState {
    id: string;
    title: string;
    request: TerminalPasteConfirmation;
    resolve(confirmed: boolean): void;
}

interface CloseDialogState {
    id: string;
    title: string;
}

interface ContextMenuState {
    id: string;
    x: number;
    y: number;
    link?: string;
}

export interface TerminalPageProps {
    service: AgentsService;
    /** Local workspace directory the shell bound before mounting the page. */
    workspacePath: string;
    /** Subscribes to host frames; the shell owns the connection. */
    subscribeFrame(listener: (frame: AgentsFrame) => void): () => void;
    /** Palette of the surrounding host, used to refresh the xterm theme. */
    theme: 'light' | 'dark';
    storage?: AgentsUiPlatform['storage'];
    readClipboard?(): Promise<string>;
    writeClipboard?(text: string): Promise<void>;
    openFile?(path: string): Promise<void>;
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
    appearance: NormalizedTerminalAppearance;
    readClipboard?: () => Promise<string>;
    writeClipboard?: (text: string) => Promise<void>;
    openFile?: (path: string) => Promise<void>;
    onClient(id: string, client: TerminalClient | null): void;
    onInfo(info: TerminalInfo): void;
    onState(id: string, state: TerminalClientState): void;
    onClosed(id: string): void;
    onNotice(message: string, error: boolean): void;
    onAction(id: string, action: TerminalShortcutAction): void;
    onConfirmPaste(id: string, title: string, request: TerminalPasteConfirmation): Promise<boolean>;
    onContextMenu(id: string, clientX: number, clientY: number): void;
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
        const readClipboard = latest.current.readClipboard;
        const writeClipboard = latest.current.writeClipboard;
        const openFile = latest.current.openFile;
        const client = new TerminalClient(hostRef.current, props.service, latest.current.info, latest.current.appearance, latest.current.theme, {
            onState: state => latest.current.onState(props.info.id, state),
            onInfo: info => latest.current.onInfo(info),
            onClosed: () => latest.current.onClosed(props.info.id),
            onNotice: (message, error) => latest.current.onNotice(message, error),
            onAction: action => latest.current.onAction(props.info.id, action),
            confirmPaste: request => latest.current.onConfirmPaste(props.info.id, latest.current.info.title, request),
            readClipboard: readClipboard ? () => {
                const reader = latest.current.readClipboard;
                return reader ? reader() : Promise.reject(new Error('clipboard access is unavailable'));
            } : undefined,
            writeClipboard: writeClipboard ? text => {
                const writer = latest.current.writeClipboard;
                return writer ? writer(text) : Promise.reject(new Error('clipboard access is unavailable'));
            } : undefined,
            openFile: openFile ? path => {
                const opener = latest.current.openFile;
                return opener ? opener(path) : Promise.reject(new Error('the editor is unavailable'));
            } : undefined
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
        clientRef.current?.setTitle(props.info.title);
    }, [props.info.title]);

    React.useEffect(() => {
        clientRef.current?.setAppearance(props.appearance);
    }, [props.appearance]);

    React.useEffect(() => {
        clientRef.current?.refreshTheme(props.theme);
    }, [props.theme]);

    const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>): void => {
        event.preventDefault();
        const client = clientRef.current;
        if (!client) {
            return;
        }
        const behavior = latest.current.appearance.rightClickBehavior;
        if (behavior === 'menu') {
            latest.current.onContextMenu(props.info.id, event.clientX, event.clientY);
        } else if (behavior === 'paste') {
            void client.paste();
        } else if (behavior === 'copyPaste') {
            if (client.terminal.hasSelection()) {
                void client.copy();
                client.terminal.clearSelection();
            } else {
                void client.paste();
            }
        }
    };

    return <div
        className="arkcode-terminal-pane"
        role="tabpanel"
        hidden={!props.active}
        data-terminal-id={props.info.id}
        onContextMenu={handleContextMenu}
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
    const [selectionReady, setSelectionReady] = React.useState(false);
    const [states, setStates] = React.useState<Record<string, TerminalClientState>>({});
    const [messages, setMessages] = React.useState<Record<string, ClientMessage>>({});
    const [notice, setNotice] = React.useState<Notice | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [creating, setCreating] = React.useState(false);
    const [closing, setClosing] = React.useState<ReadonlySet<string>>(() => new Set());
    const [workspacePath, setWorkspacePath] = React.useState(props.workspacePath);
    const [settingsOpen, setSettingsOpen] = React.useState(false);
    const [appearance, setAppearance] = React.useState<NormalizedTerminalAppearance>(() => ({ ...DEFAULT_TERMINAL_APPEARANCE }));
    const [sidebarWidth, setSidebarWidth] = React.useState(260);
    const [resizing, setResizing] = React.useState(false);
    const [contextMenu, setContextMenu] = React.useState<ContextMenuState>();
    const [renamingId, setRenamingId] = React.useState<string | undefined>();
    const [renameDraft, setRenameDraft] = React.useState('');
    const renameDraftRef = React.useRef('');
    renameDraftRef.current = renameDraft;
    const renameActiveRef = React.useRef(false);
    const renameInputRef = React.useRef<HTMLInputElement | null>(null);
    const [pasteDialog, setPasteDialog] = React.useState<PasteDialogState>();
    const [closeDialog, setCloseDialog] = React.useState<CloseDialogState>();
    const [findOpen, setFindOpen] = React.useState(false);
    const [findQuery, setFindQuery] = React.useState('');
    const [findFocusToken, setFindFocusToken] = React.useState(0);
    const clients = React.useRef(new Map<string, TerminalClient>());
    const mounted = React.useRef(false);
    const workspaceKey = React.useRef('');
    const closingRef = React.useRef(new Set<string>());
    const activeIdRef = React.useRef('');
    activeIdRef.current = activeId;
    const tabsRef = React.useRef<TerminalInfo[]>([]);
    tabsRef.current = tabs;
    const appearanceRef = React.useRef(appearance);
    appearanceRef.current = appearance;
    const contextMenuRef = React.useRef<ContextMenuState>();
    contextMenuRef.current = contextMenu;
    const pasteDialogRef = React.useRef<PasteDialogState>();
    pasteDialogRef.current = pasteDialog;
    const pendingFocusRef = React.useRef<string | undefined>(undefined);
    const previousActiveRef = React.useRef('');
    const settingsWasOpenRef = React.useRef(false);
    const storageKey = React.useMemo(() => workspacePath ? `${ACTIVE_TAB_KEY}:${workspacePath}` : ACTIVE_TAB_KEY, [workspacePath]);

    const showNotice = React.useCallback((message: string, error: boolean): void => {
        if (mounted.current) {
            setNotice({ message, error });
        }
    }, []);

    const focusTerminal = React.useCallback((id?: string): void => {
        const targetId = id ?? activeIdRef.current;
        if (!targetId) {
            return;
        }
        window.requestAnimationFrame(() => {
            clients.current.get(targetId)?.focus();
        });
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
                const normalized = normalizeAppearance(value);
                appearanceRef.current = normalized;
                setAppearance(normalized);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [storage]);

    const persistAppearance = React.useCallback((normalized: NormalizedTerminalAppearance): void => {
        appearanceRef.current = normalized;
        setAppearance(normalized);
        if (storage) {
            void writeValue(storage, APPEARANCE_KEY, normalized);
        }
    }, [storage]);

    const changeAppearance = React.useCallback((next: TerminalAppearance): void => {
        persistAppearance(normalizeAppearance(next));
    }, [persistAppearance]);

    const updateAppearance = React.useCallback((update: (current: NormalizedTerminalAppearance) => TerminalAppearance): void => {
        persistAppearance(normalizeAppearance(update(appearanceRef.current)));
    }, [persistAppearance]);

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
                setSelectionReady(true);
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

    const createTab = React.useCallback(async (persistSelection = true): Promise<void> => {
        setCreating(true);
        setNotice(null);
        try {
            const reference = (clients.current.get(activeIdRef.current) ?? [...clients.current.values()][0])?.terminal;
            const info = await props.service.createTerminal(reference ? { cols: reference.cols, rows: reference.rows } : {});
            if (!mounted.current) {
                return;
            }
            pendingFocusRef.current = info.id;
            setTabs(current => current.some(tab => tab.id === info.id) ? current : [...current, info]);
            setActiveId(info.id);
            setSelectionReady(persistSelection);
        } catch (reason) {
            showNotice(`Cannot create terminal: ${describeError(reason)}`, true);
        } finally {
            if (mounted.current) {
                setCreating(false);
                setLoading(false);
            }
        }
    }, [props.service, showNotice]);

    const syncTabs = React.useCallback(async (restoreId: string | undefined): Promise<void> => {
        try {
            const list = await props.service.listTerminals();
            if (!mounted.current) {
                return;
            }
            if (list.length === 0 && !autoCreatedWorkspaces.has(workspaceKey.current)) {
                autoCreatedWorkspaces.add(workspaceKey.current);
                await createTab(restoreId !== undefined);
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
            setSelectionReady(restoreId !== undefined && list.length > 0);
        } catch (reason) {
            showNotice(`Cannot load terminals: ${describeError(reason)}`, true);
        } finally {
            if (mounted.current) {
                setLoading(false);
            }
        }
    }, [createTab, props.service, showNotice]);

    // Apply the bound workspace path, restore the selected tab, then read the terminal list.
    React.useEffect(() => {
        let cancelled = false;
        const path = props.workspacePath;
        workspaceKey.current = path;
        setWorkspacePath(path);
        setSelectionReady(false);
        void (async () => {
            let restore: string | undefined;
            try {
                restore = await storage?.get<string>(path ? `${ACTIVE_TAB_KEY}:${path}` : ACTIVE_TAB_KEY) ?? '';
            } catch {
                // Show a fallback tab without overwriting a selection we could not read.
            }
            if (!cancelled) {
                await syncTabs(restore);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [props.workspacePath, storage, syncTabs]);

    React.useEffect(() => props.subscribeFrame(frame => {
        for (const client of clients.current.values()) {
            client.handleFrame(frame);
        }
    }), [props.subscribeFrame]);

    React.useEffect(() => {
        if (storage && selectionReady) {
            void writeValue(storage, storageKey, activeId);
        }
    }, [activeId, selectionReady, storage, storageKey]);

    // The find bar belongs to the active terminal, so switching tabs closes it.
    React.useEffect(() => {
        const previous = previousActiveRef.current;
        if (previous && previous !== activeId) {
            clients.current.get(previous)?.clearSearch();
        }
        previousActiveRef.current = activeId;
        setFindOpen(false);
        setFindQuery('');
    }, [activeId]);

    // Arrow-key tab changes return focus to the terminal pane selected by the shortcut.
    React.useEffect(() => {
        const target = pendingFocusRef.current;
        if (!target || target !== activeId) {
            return;
        }
        pendingFocusRef.current = undefined;
        const frame = window.requestAnimationFrame(() => {
            clients.current.get(target)?.focus();
        });
        return () => window.cancelAnimationFrame(frame);
    }, [activeId]);

    // Hidden terminal panes keep their sessions; refit the visible pane after the settings page closes.
    React.useEffect(() => {
        const wasOpen = settingsWasOpenRef.current;
        settingsWasOpenRef.current = settingsOpen;
        if (!wasOpen || settingsOpen) {
            return;
        }
        const frame = window.requestAnimationFrame(() => {
            clients.current.get(activeIdRef.current)?.fit();
        });
        return () => window.cancelAnimationFrame(frame);
    }, [settingsOpen]);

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

    const requestCloseTab = React.useCallback((id: string): void => {
        if (closingRef.current.has(id)) {
            return;
        }
        const tab = tabsRef.current.find(entry => entry.id === id);
        if (!tab) {
            return;
        }
        if (tab.status === 'running') {
            setCloseDialog({ id: tab.id, title: tab.title });
            return;
        }
        void closeTab(id);
    }, [closeTab]);

    const cancelCloseDialog = React.useCallback((): void => {
        if (!closeDialog) {
            return;
        }
        const target = closeDialog.id;
        setCloseDialog(undefined);
        focusTerminal(activeIdRef.current || target);
    }, [closeDialog, focusTerminal]);

    const confirmCloseDialog = React.useCallback((): void => {
        if (!closeDialog) {
            return;
        }
        const target = closeDialog.id;
        setCloseDialog(undefined);
        void closeTab(target);
    }, [closeDialog, closeTab]);

    const confirmPaste = React.useCallback((id: string, title: string, request: TerminalPasteConfirmation): Promise<boolean> => {
        return new Promise<boolean>(resolve => {
            const next: PasteDialogState = { id, title, request, resolve };
            pasteDialogRef.current = next;
            setPasteDialog(next);
        });
    }, []);

    const resolvePasteDialog = React.useCallback((confirmed: boolean): void => {
        const dialog = pasteDialogRef.current;
        if (!dialog) {
            return;
        }
        pasteDialogRef.current = undefined;
        setPasteDialog(undefined);
        dialog.resolve(confirmed);
        focusTerminal(dialog.id);
    }, [focusTerminal]);

    const selectTab = React.useCallback((id: string): void => {
        setActiveId(id);
        setSelectionReady(true);
        setNotice(null);
    }, []);

    const focusTabButton = React.useCallback((id: string): void => {
        window.requestAnimationFrame(() => {
            document.getElementById(`arkcode-terminal-tab-${id}`)?.focus();
        });
    }, []);

    const startRename = React.useCallback((id: string): void => {
        const tab = tabsRef.current.find(entry => entry.id === id);
        if (!tab) {
            return;
        }
        if (activeIdRef.current !== id) {
            selectTab(id);
        }
        renameActiveRef.current = true;
        renameDraftRef.current = tab.title;
        setRenameDraft(tab.title);
        setRenamingId(id);
        setNotice(null);
    }, [selectTab]);

    const finishRename = React.useCallback((id: string): void => {
        renameActiveRef.current = false;
        setRenamingId(undefined);
        focusTabButton(id);
    }, [focusTabButton]);

    const cancelRename = React.useCallback((id: string): void => {
        finishRename(id);
    }, [finishRename]);

    const commitRename = React.useCallback(async (id: string): Promise<void> => {
        if (!renameActiveRef.current) {
            return;
        }
        const value = renameDraftRef.current.trim();
        const current = tabsRef.current.find(tab => tab.id === id);
        finishRename(id);
        if (!value || !current || value === current.title) {
            return;
        }
        try {
            const info = await props.service.renameTerminal(id, value);
            if (!mounted.current) {
                return;
            }
            setTabs(list => list.map(tab => tab.id === info.id ? info : tab));
        } catch (reason) {
            if (!mounted.current) {
                return;
            }
            showNotice(`Cannot rename terminal: ${describeError(reason)}`, true);
        }
    }, [finishRename, props.service, showNotice]);

    React.useEffect(() => {
        if (!renamingId) {
            return;
        }
        const input = renameInputRef.current;
        if (!input) {
            return;
        }
        input.focus();
        input.select();
    }, [renamingId]);

    const cycleTab = React.useCallback((step: 1 | -1): void => {
        const list = tabsRef.current;
        if (list.length === 0) {
            return;
        }
        const index = list.findIndex(tab => tab.id === activeIdRef.current);
        const nextIndex = index < 0
            ? (step > 0 ? 0 : list.length - 1)
            : (index + step + list.length) % list.length;
        const next = list[nextIndex];
        if (!next) {
            return;
        }
        pendingFocusRef.current = next.id;
        selectTab(next.id);
        focusTerminal(next.id);
    }, [focusTerminal, selectTab]);

    const openFind = React.useCallback((): void => {
        if (!activeIdRef.current) {
            return;
        }
        setFindOpen(true);
        setFindFocusToken(token => token + 1);
    }, []);

    const changeFindQuery = React.useCallback((query: string): void => {
        setFindQuery(query);
        clients.current.get(activeIdRef.current)?.clearSearch();
    }, []);

    const findInTerminal = React.useCallback((backward: boolean): void => {
        const query = findQuery;
        if (!query) {
            return;
        }
        clients.current.get(activeIdRef.current)?.findNext(query, backward);
    }, [findQuery]);

    const closeFind = React.useCallback((): void => {
        const id = activeIdRef.current;
        setFindOpen(false);
        setFindQuery('');
        clients.current.get(id)?.clearSearch();
        focusTerminal(id);
    }, [focusTerminal]);

    const adjustZoom = React.useCallback((delta: number): void => {
        updateAppearance(current => ({
            ...current,
            zoom: Math.min(MAX_TERMINAL_ZOOM, Math.max(MIN_TERMINAL_ZOOM, current.zoom + delta))
        }));
    }, [updateAppearance]);

    const openContextMenu = React.useCallback((id: string, clientX: number, clientY: number): void => {
        const client = clients.current.get(id);
        if (!client) {
            return;
        }
        setContextMenu({ id, x: clientX, y: clientY, link: client.linkAt(clientX, clientY) });
    }, []);

    const closeContextMenu = React.useCallback((restoreFocus = true): void => {
        const current = contextMenuRef.current;
        setContextMenu(undefined);
        if (!restoreFocus || !current) {
            return;
        }
        const target = current.id;
        window.requestAnimationFrame(() => {
            if (contextMenuRef.current) {
                return;
            }
            clients.current.get(target)?.focus();
        });
    }, []);

    const handleAction = React.useCallback((id: string, action: TerminalShortcutAction): void => {
        switch (action) {
            case 'newTab':
                void createTab();
                break;
            case 'closeTab':
                requestCloseTab(id);
                break;
            case 'nextTab':
                cycleTab(1);
                break;
            case 'prevTab':
                cycleTab(-1);
                break;
            case 'find':
                openFind();
                break;
            case 'zoomIn':
                adjustZoom(10);
                break;
            case 'zoomOut':
                adjustZoom(-10);
                break;
            case 'zoomReset':
                updateAppearance(current => ({ ...current, zoom: DEFAULT_TERMINAL_APPEARANCE.zoom }));
                break;
        }
    }, [adjustZoom, createTab, cycleTab, openFind, requestCloseTab, updateAppearance]);

    const navigate = React.useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
        if (event.key === 'F2') {
            const target = tabs[index];
            if (!target) {
                return;
            }
            event.preventDefault();
            startRename(target.id);
            return;
        }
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
    }, [selectTab, startRename, tabs]);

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

    const contextEntries: TerminalContextMenuEntry[] = [];
    if (contextMenu) {
        const contextClient = clients.current.get(contextMenu.id);
        const contextTab = tabs.find(tab => tab.id === contextMenu.id);
        const contextState = states[contextMenu.id];
        if (contextClient && contextTab) {
            const id = contextMenu.id;
            const hasSelection = contextClient.terminal.hasSelection();
            const hasBuffer = contextClient.terminal.buffer.active.length > 0;
            const canPasteHere = contextTab.status === 'running'
                && contextState?.connection === 'connected'
                && !closing.has(id);
            const canClose = !closing.has(id);
            if (contextMenu.link) {
                const target = contextMenu.link;
                contextEntries.push({
                    kind: 'item',
                    id: 'open-link',
                    label: 'Open Link',
                    shortcut: TERMINAL_LINK_SHORTCUT,
                    onSelect: () => {
                        closeContextMenu(true);
                        void contextClient.openLink(target);
                    }
                });
                contextEntries.push({
                    kind: 'item',
                    id: 'copy-link',
                    label: 'Copy Link',
                    onSelect: () => {
                        closeContextMenu(true);
                        void contextClient.copyLink(target);
                    }
                });
            }
            contextEntries.push({
                kind: 'item',
                id: 'copy',
                label: 'Copy',
                shortcut: TERMINAL_COPY_SHORTCUT,
                disabled: !hasSelection,
                onSelect: () => {
                    closeContextMenu(true);
                    void contextClient.copy();
                }
            });
            contextEntries.push({
                kind: 'item',
                id: 'paste',
                label: 'Paste',
                shortcut: TERMINAL_PASTE_SHORTCUT,
                disabled: !canPasteHere,
                onSelect: () => {
                    closeContextMenu(false);
                    void contextClient.paste().finally(() => {
                        if (document.activeElement === document.body) {
                            contextClient.focus();
                        }
                    });
                }
            });
            contextEntries.push({ kind: 'separator', id: 'separator-1' });
            contextEntries.push({
                kind: 'item',
                id: 'select-all',
                label: 'Select All',
                shortcut: TERMINAL_SELECT_ALL_SHORTCUT || undefined,
                disabled: !hasBuffer,
                onSelect: () => {
                    closeContextMenu(true);
                    contextClient.selectAll();
                }
            });
            contextEntries.push({
                kind: 'item',
                id: 'select-word',
                label: 'Select Word',
                onSelect: () => {
                    closeContextMenu(true);
                    contextClient.selectWordAt(contextMenu.x, contextMenu.y);
                }
            });
            contextEntries.push({
                kind: 'item',
                id: 'find',
                label: 'Find',
                shortcut: TERMINAL_FIND_SHORTCUT,
                onSelect: () => {
                    closeContextMenu(false);
                    openFind();
                }
            });
            contextEntries.push({
                kind: 'item',
                id: 'clear',
                label: 'Clear',
                shortcut: TERMINAL_CLEAR_SHORTCUT,
                disabled: !hasBuffer,
                onSelect: () => {
                    closeContextMenu(true);
                    contextClient.clear();
                }
            });
            contextEntries.push({ kind: 'separator', id: 'separator-2' });
            contextEntries.push({
                kind: 'item',
                id: 'new-terminal',
                label: 'New Terminal',
                shortcut: TERMINAL_NEW_TAB_SHORTCUT,
                disabled: creating || loading,
                onSelect: () => {
                    closeContextMenu(false);
                    void createTab();
                }
            });
            contextEntries.push({
                kind: 'item',
                id: 'rename-terminal',
                label: 'Rename Terminal',
                onSelect: () => {
                    closeContextMenu(false);
                    startRename(id);
                }
            });
            contextEntries.push({
                kind: 'item',
                id: 'close-terminal',
                label: 'Close Terminal',
                shortcut: TERMINAL_CLOSE_TAB_SHORTCUT,
                disabled: !canClose,
                danger: true,
                onSelect: () => {
                    closeContextMenu(false);
                    requestCloseTab(id);
                }
            });
        }
    }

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
                    <button
                        type="button"
                        className={settingsOpen ? 'active' : ''}
                        title="Settings"
                        aria-label="Settings"
                        aria-pressed={settingsOpen}
                        onClick={() => setSettingsOpen(current => !current)}
                    >
                        <AgentsIcon name="gear" size={14} />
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
                        {renamingId === tab.id
                            ? <span className="arkcode-terminal-tab-editing">
                                <span className={`arkcode-terminal-tab-dot ${tone}`} aria-hidden="true" />
                                <input
                                    ref={renameInputRef}
                                    type="text"
                                    className="arkcode-terminal-tab-rename"
                                    aria-label="Rename terminal"
                                    maxLength={80}
                                    value={renameDraft}
                                    onChange={event => {
                                        renameDraftRef.current = event.target.value;
                                        setRenameDraft(event.target.value);
                                    }}
                                    onKeyDown={event => {
                                        if (event.key === 'Enter') {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            void commitRename(tab.id);
                                        } else if (event.key === 'Escape') {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            cancelRename(tab.id);
                                        }
                                    }}
                                    onBlur={() => void commitRename(tab.id)}
                                />
                            </span>
                            : <button
                                id={`arkcode-terminal-tab-${tab.id}`}
                                type="button"
                                role="tab"
                                className="arkcode-terminal-tab-open"
                                aria-selected={tab.id === activeId}
                                tabIndex={tab.id === activeId ? 0 : -1}
                                title={tab.shell ? `${tab.title} — ${tab.shell}` : tab.title}
                                onClick={() => selectTab(tab.id)}
                                onDoubleClick={() => startRename(tab.id)}
                                onKeyDown={event => navigate(event, index)}
                            >
                                <span className={`arkcode-terminal-tab-dot ${tone}`} aria-hidden="true" />
                                <span className="arkcode-terminal-tab-title">{tab.title}</span>
                            </button>}
                        <button
                            type="button"
                            className="arkcode-terminal-tab-close"
                            title={`Close ${tab.title}`}
                            aria-label={`Close ${tab.title}`}
                            disabled={closing.has(tab.id)}
                            onClick={() => requestCloseTab(tab.id)}
                        >
                            <AgentsIcon name="x" size={12} />
                        </button>
                    </div>;
                })}
            </div>
        </aside>
        <div className="arkcode-terminal-rail" role="separator" aria-label="Resize sidebar" aria-orientation="vertical" onPointerDown={beginResize} />
        <main className="arkcode-terminal-main">
            {settingsOpen
                ? <TerminalSettingsDialog
                    service={props.service}
                    appearance={appearance}
                    onAppearanceChange={changeAppearance}
                    onClose={() => setSettingsOpen(false)}
                />
                : <>
                    <header className="arkcode-terminal-head">
                        <div className="arkcode-terminal-heading">
                            <AgentsIcon name="terminal" size={14} />
                            <h2>{selected?.title ?? 'Terminal'}</h2>
                            {selected && <span className={`arkcode-terminal-status ${statusTone}`} role="status">
                                <span className="arkcode-terminal-status-dot" aria-hidden="true" />
                                {statusText}
                            </span>}
                            {selected && <span className="arkcode-terminal-zoom" title="Terminal zoom" aria-label={`Terminal zoom ${appearance.zoom} percent`}>
                                {appearance.zoom}%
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
                                hint={`Paste from clipboard (${TERMINAL_PASTE_SHORTCUT})`}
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
                    {selected && selectedState?.mouseReporting && <div className="arkcode-terminal-mouse-hint" role="note">
                        Mouse reporting is on. Hold Shift to select text.
                    </div>}
                    {selected && <div className={`arkcode-terminal-statusbar ${statusTone}`} role="status" aria-live="polite">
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
                    {findOpen && selected && <TerminalFindBar
                        query={findQuery}
                        focusToken={findFocusToken}
                        onQueryChange={changeFindQuery}
                        onFind={findInTerminal}
                        onClose={closeFind}
                    />}
                </>}
            <div className="arkcode-terminal-panels" hidden={settingsOpen}>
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
                    readClipboard={props.readClipboard}
                    writeClipboard={props.writeClipboard}
                    openFile={props.openFile}
                    onClient={onClient}
                    onInfo={onInfo}
                    onState={onState}
                    onClosed={removeTab}
                    onNotice={showNotice}
                    onAction={handleAction}
                    onConfirmPaste={confirmPaste}
                    onContextMenu={openContextMenu}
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
        {contextMenu && contextEntries.length > 0 && <TerminalContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            label="Terminal actions"
            items={contextEntries}
            onClose={() => closeContextMenu(true)}
        />}
        {pasteDialog && <TerminalPasteDialog
            title={pasteDialog.title}
            request={pasteDialog.request}
            onCancel={() => resolvePasteDialog(false)}
            onConfirm={() => resolvePasteDialog(true)}
        />}
        {closeDialog && <TerminalCloseDialog
            title={closeDialog.title}
            onCancel={cancelCloseDialog}
            onConfirm={confirmCloseDialog}
        />}
    </div>;
}
