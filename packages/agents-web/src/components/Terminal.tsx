import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { MoreHorizontal, Copy, Maximize2, Plus, RefreshCw, TerminalSquare, ClipboardPaste, X } from "lucide-react";
import { api } from "../api";
import {
  TERMINAL_CLEAR_SHORTCUT,
  TERMINAL_CLOSE_TAB_SHORTCUT,
  TERMINAL_COPY_SHORTCUT,
  TERMINAL_FIND_SHORTCUT,
  TERMINAL_LINK_SHORTCUT,
  TERMINAL_NEW_TAB_SHORTCUT,
  TERMINAL_PASTE_SHORTCUT,
  TERMINAL_SELECT_ALL_SHORTCUT,
} from "../keyboard";
import { readTerminalAppearance, saveTerminalAppearance, subscribeTerminalAppearance } from "../terminal-preferences";
import { TerminalClient, type TerminalClientState, type TerminalPasteConfirmation, type TerminalShortcutAction } from "../terminal-client";
import type { TerminalInfo, Workspace } from "../types";
import { TerminalContextMenu, type TerminalContextMenuEntry } from "./TerminalContextMenu";
import { TerminalFindBar } from "./TerminalFindBar";
import { TerminalPasteDialog } from "./TerminalPasteDialog";
import { TerminalTooltip } from "./TerminalTooltip";

type Appearance = ReturnType<typeof readTerminalAppearance>;
type Notice = { message: string; error: boolean };
type ContextMenuState = { x: number; y: number; link?: string; hasSelection: boolean; hasContent: boolean };
const connectionLabels = { connecting: "Connecting…", connected: "Connected", reconnecting: "Reconnecting…", disconnected: "Disconnected", exited: "Exited", closed: "Closed" };
const tabLabel = (tab: TerminalInfo) => tab.title.replace(/^Terminal (\d+)$/, "Tab $1");

function hasBufferContent(client: TerminalClient): boolean {
  const buffer = client.terminal.buffer.active;
  for (let row = buffer.length - 1; row >= 0; row--) {
    const line = buffer.getLine(row);
    if (line && line.translateToString(true).trim().length > 0) return true;
  }
  return false;
}

function CloseTerminalDialog({ title, onCancel, onConfirm }: { title: string; onCancel: () => void; onConfirm: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel]);

  return <div className="dialog-backdrop terminal-dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
    <div className="dialog-card terminal-dialog-card" role="dialog" aria-modal="true" aria-labelledby="terminal-close-title">
      <div className="dialog-header no-close">
        <div className="dialog-icon danger"><TerminalSquare size={18} /></div>
        <div>
          <h2 id="terminal-close-title">Close running terminal?</h2>
          <p>A command is running in {title}. Closing this terminal ends the running process.</p>
        </div>
      </div>
      <div className="dialog-actions">
        <button ref={cancelRef} type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
        <button type="button" className="danger-button" onClick={onConfirm}>Close terminal</button>
      </div>
    </div>
  </div>;
}

function TerminalPane({ workspaceId, info, active, closing, canCreate, connectionState, appearance, onClient, onInfo, onState, onClosed, onNotice, onAction }: {
  workspaceId: string;
  info: TerminalInfo;
  active: boolean;
  closing: boolean;
  canCreate: boolean;
  connectionState?: TerminalClientState;
  appearance: Appearance;
  onClient: (id: string, client: TerminalClient | null) => void;
  onInfo: (info: TerminalInfo) => void;
  onState: (id: string, state: TerminalClientState) => void;
  onClosed: (id: string) => void;
  onNotice: (message: string, error: boolean) => void;
  onAction: (action: TerminalShortcutAction) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<TerminalClient | null>(null);
  const pasteResolver = useRef<((confirmed: boolean) => void) | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [pasteRequest, setPasteRequest] = useState<TerminalPasteConfirmation | null>(null);
  const latest = useRef({ info, appearance, closing, canCreate, connectionState, onClient, onInfo, onState, onClosed, onNotice, onAction });
  latest.current = { info, appearance, closing, canCreate, connectionState, onClient, onInfo, onState, onClosed, onNotice, onAction };

  useEffect(() => {
    if (!hostRef.current) return;
    const client = new TerminalClient(hostRef.current, workspaceId, latest.current.info, latest.current.appearance, {
      onInfo: (updated) => latest.current.onInfo(updated),
      onState: (state) => latest.current.onState(info.id, state),
      onClosed: () => latest.current.onClosed(info.id),
      onNotice: (message, error) => latest.current.onNotice(message, error),
      onAction: (action) => latest.current.onAction(action),
      confirmPaste: (request) => new Promise<boolean>((resolve) => {
        if (pasteResolver.current) {
          const previous = pasteResolver.current;
          pasteResolver.current = null;
          previous(false);
        }
        pasteResolver.current = resolve;
        setPasteRequest(request);
      }),
    });
    clientRef.current = client;
    latest.current.onClient(info.id, client);
    return () => {
      latest.current.onClient(info.id, null);
      clientRef.current = null;
      client.dispose();
      if (pasteResolver.current) {
        const resolver = pasteResolver.current;
        pasteResolver.current = null;
        resolver(false);
      }
    };
  }, [workspaceId, info.id]);
  useEffect(() => { clientRef.current?.setActive(active); }, [active]);
  useEffect(() => { clientRef.current?.setClosing(closing); }, [closing]);
  useEffect(() => { clientRef.current?.setAppearance(appearance); }, [appearance]);
  useEffect(() => { if (!active) setMenu(null); }, [active]);

  function resolvePaste(confirmed: boolean) {
    const resolver = pasteResolver.current;
    pasteResolver.current = null;
    setPasteRequest(null);
    resolver?.(confirmed);
    window.setTimeout(() => clientRef.current?.focus(), 0);
  }

  function openMenu(x: number, y: number) {
    const client = clientRef.current;
    if (!client) return;
    setMenu({
      x,
      y,
      link: client.linkAt(x, y),
      hasSelection: client.terminal.hasSelection(),
      hasContent: hasBufferContent(client),
    });
  }

  function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    const client = clientRef.current;
    if (!client) return;
    const behavior = latest.current.appearance.rightClickBehavior;
    if (behavior === "none") return;
    if (behavior === "paste") {
      void client.paste();
      return;
    }
    if (behavior === "copyPaste") {
      if (client.terminal.hasSelection()) {
        void client.copy();
        client.terminal.clearSelection();
      } else {
        void client.paste();
      }
      return;
    }
    openMenu(event.clientX, event.clientY);
  }

  let menuEntries: TerminalContextMenuEntry[] = [];
  if (menu) {
    const pasteEnabled = info.status === "running" && connectionState?.connection === "connected" && !closing;
    menuEntries = [
      ...(menu.link ? [{ kind: "item" as const, id: "open-link", label: "Open Link", shortcut: TERMINAL_LINK_SHORTCUT, onSelect: () => { void clientRef.current?.openLink(menu.link!); } }] : []),
      ...(menu.link ? [{ kind: "item" as const, id: "copy-link", label: "Copy Link", onSelect: () => { void clientRef.current?.copyLink(menu.link!); } }] : []),
      { kind: "item", id: "copy", label: "Copy", shortcut: TERMINAL_COPY_SHORTCUT, disabled: !menu.hasSelection, onSelect: () => { void clientRef.current?.copy(); } },
      { kind: "item", id: "paste", label: "Paste", shortcut: TERMINAL_PASTE_SHORTCUT, disabled: !pasteEnabled, onSelect: () => { void clientRef.current?.paste(); } },
      { kind: "separator", id: "separator-1" },
      { kind: "item", id: "select-all", label: "Select All", shortcut: TERMINAL_SELECT_ALL_SHORTCUT || undefined, disabled: !menu.hasContent, onSelect: () => { clientRef.current?.selectAll(); } },
      { kind: "item", id: "select-word", label: "Select Word", onSelect: () => { clientRef.current?.selectWordAt(menu.x, menu.y); } },
      { kind: "item", id: "find", label: "Find", shortcut: TERMINAL_FIND_SHORTCUT, onSelect: () => { latest.current.onAction("find"); } },
      { kind: "item", id: "clear", label: "Clear", shortcut: TERMINAL_CLEAR_SHORTCUT, disabled: !menu.hasContent, onSelect: () => { clientRef.current?.clear(); } },
      { kind: "separator", id: "separator-2" },
      { kind: "item", id: "new-terminal", label: "New Terminal", shortcut: TERMINAL_NEW_TAB_SHORTCUT, disabled: !canCreate, onSelect: () => { latest.current.onAction("newTab"); } },
      { kind: "item", id: "close-terminal", label: "Close Terminal", shortcut: TERMINAL_CLOSE_TAB_SHORTCUT, danger: true, disabled: closing, onSelect: () => { latest.current.onAction("closeTab"); } },
    ];
  }

  return <div className="terminal-panel" id={`terminal-panel-${workspaceId}-${info.id}`} role="tabpanel" aria-labelledby={`terminal-tab-${workspaceId}-${info.id}`} hidden={!active} data-terminal-id={info.id}>
    <div className="terminal-host" ref={hostRef} onContextMenu={handleContextMenu} />
    {menu && active && <TerminalContextMenu x={menu.x} y={menu.y} entries={menuEntries} onClose={() => { setMenu(null); clientRef.current?.focus(); }} />}
    {pasteRequest && <TerminalPasteDialog title={info.title} request={pasteRequest} onCancel={() => resolvePaste(false)} onConfirm={() => resolvePaste(true)} />}
  </div>;
}

export function Terminal({ workspace, active }: { workspace: Workspace; active: boolean }) {
  const selectionKey = `arkcode-terminal-active:${window.location.pathname}:${workspace.id}`;
  const [tabs, setTabs] = useState<TerminalInfo[]>([]);
  const [activeId, setActiveId] = useState(() => { try { return localStorage.getItem(selectionKey) || ""; } catch { return ""; } });
  const [states, setStates] = useState<Record<string, TerminalClientState>>({});
  const [appearance, setAppearance] = useState(readTerminalAppearance);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [closing, setClosing] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findNoMatch, setFindNoMatch] = useState(false);
  const [closeTargetId, setCloseTargetId] = useState<string | null>(null);
  const clients = useRef(new Map<string, TerminalClient>());
  const mounted = useRef(false);
  const initialized = useRef(false);
  const creatingRef = useRef(false);
  const closingRef = useRef(new Set<string>());
  const listRequest = useRef<Promise<void> | null>(null);
  const mutationRevision = useRef(0);
  const selectedId = tabs.some((tab) => tab.id === activeId) ? activeId : tabs[0]?.id || "";
  const selected = tabs.find((tab) => tab.id === selectedId);
  const selectedState = states[selectedId];
  const tooltipKey = `${workspace.id}:${selectedId}:${active}`;
  const closeTarget = closeTargetId ? tabs.find((tab) => tab.id === closeTargetId) : undefined;

  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = window.setTimeout(() => setNotice(null), 2800);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => { if (!active) setNotice(null); }, [active]);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => subscribeTerminalAppearance(setAppearance), []);
  useEffect(() => {
    if (active && selectedId) document.getElementById(`terminal-tab-${workspace.id}-${selectedId}`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, selectedId, workspace.id]);
  useEffect(() => {
    if (!initialized.current || loading) return;
    if (selectedId !== activeId) setActiveId(selectedId);
    try { if (selectedId) localStorage.setItem(selectionKey, selectedId); else localStorage.removeItem(selectionKey); } catch { /* Keep the current selection in memory when browser storage is unavailable. */ }
  }, [activeId, selectedId, selectionKey, loading]);
  useEffect(() => {
    setFindOpen(false);
    setFindNoMatch(false);
  }, [selectedId]);
  useEffect(() => {
    if (closeTargetId && !tabs.some((tab) => tab.id === closeTargetId)) setCloseTargetId(null);
  }, [closeTargetId, tabs]);

  const showNotice = useCallback((message: string, error: boolean) => { if (mounted.current) setNotice({ message, error }); }, []);
  const removeTab = useCallback((id: string) => {
    if (!mounted.current) return;
    mutationRevision.current++;
    setTabs((current) => current.filter((tab) => tab.id !== id));
    setStates((current) => { const next = { ...current }; delete next[id]; return next; });
  }, []);
  const onInfo = useCallback((info: TerminalInfo) => { if (mounted.current) setTabs((current) => current.map((tab) => tab.id === info.id ? info : tab)); }, []);
  const onState = useCallback((id: string, state: TerminalClientState) => { if (mounted.current) setStates((current) => ({ ...current, [id]: state })); }, []);
  const onClient = useCallback((id: string, client: TerminalClient | null) => { if (client) clients.current.set(id, client); else clients.current.delete(id); }, []);

  const createTab = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    initialized.current = true;
    mutationRevision.current++;
    setCreating(true); setNotice(null);
    try {
      const dimensions = clients.current.values().next().value?.terminal;
      const info = await api.createTerminal(workspace.id, dimensions ? { cols: dimensions.cols, rows: dimensions.rows } : {});
      if (!mounted.current) return;
      setTabs((current) => current.some((tab) => tab.id === info.id) ? current : [...current, info]);
      setActiveId(info.id);
      window.setTimeout(() => clients.current.get(info.id)?.focus(), 0);
    } catch (reason) {
      showNotice(`Cannot create terminal: ${reason instanceof Error ? reason.message : "Request failed"}`, true);
    } finally {
      creatingRef.current = false;
      mutationRevision.current++;
      if (mounted.current) { setCreating(false); setLoading(false); }
    }
  }, [workspace.id, showNotice]);

  const syncTabs = useCallback(() => {
    if (listRequest.current) return listRequest.current;
    const revision = mutationRevision.current;
    const request = (async () => {
      try {
        const result = await api.terminals(workspace.id);
        if (!mounted.current || revision !== mutationRevision.current) return;
        const firstLoad = !initialized.current;
        initialized.current = true;
        const ids = new Set(result.terminals.map((tab) => tab.id));
        setTabs((current) => [...result.terminals, ...current.filter((tab) => closingRef.current.has(tab.id) && !ids.has(tab.id))]);
        setStates((current) => Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id) || closingRef.current.has(id))));
        if (firstLoad && result.terminals.length === 0) await createTab();
      } catch (reason) {
        showNotice(`Cannot load terminal tabs: ${reason instanceof Error ? reason.message : "Request failed"}`, true);
      } finally {
        if (mounted.current) setLoading(false);
      }
    })();
    listRequest.current = request;
    void request.finally(() => { if (listRequest.current === request) listRequest.current = null; });
    return request;
  }, [workspace.id, createTab, showNotice]);

  useEffect(() => {
    if (!active) return;
    void syncTabs();
    const refresh = () => { if (document.visibilityState === "visible") void syncTabs(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 10000);
    return () => { window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); window.clearInterval(timer); };
  }, [active, syncTabs]);

  async function closeTab(id: string) {
    if (closingRef.current.has(id)) return;
    closingRef.current.add(id);
    mutationRevision.current++;
    setClosing(new Set(closingRef.current));
    setNotice(null);
    const client = clients.current.get(id);
    client?.setClosing(true);
    try {
      await api.closeTerminal(workspace.id, id);
      removeTab(id);
    } catch (reason) {
      client?.setClosing(false);
      showNotice(`Cannot close terminal: ${reason instanceof Error ? reason.message : "Request failed"}`, true);
    } finally {
      mutationRevision.current++;
      closingRef.current.delete(id);
      if (mounted.current) setClosing(new Set(closingRef.current));
    }
  }

  function requestCloseTab(id: string) {
    if (!id || closingRef.current.has(id)) return;
    const tab = tabs.find((candidate) => candidate.id === id);
    if (tab?.status === "running") {
      setCloseTargetId(id);
      return;
    }
    void closeTab(id);
  }

  function cancelCloseDialog() {
    const id = closeTargetId;
    setCloseTargetId(null);
    if (id) window.setTimeout(() => clients.current.get(id)?.focus(), 0);
  }

  function confirmCloseDialog() {
    const id = closeTargetId;
    setCloseTargetId(null);
    if (id) void closeTab(id);
  }

  function selectTab(id: string) {
    setActiveId(id);
    setNotice(null);
  }

  function changeZoom(delta: number | "reset") {
    const current = readTerminalAppearance();
    const zoom = delta === "reset" ? 100 : Math.min(200, Math.max(50, current.zoom + delta));
    if (zoom === current.zoom) return;
    saveTerminalAppearance({ ...current, zoom });
  }

  function handleAction(id: string, action: TerminalShortcutAction) {
    switch (action) {
      case "newTab": void createTab(); return;
      case "closeTab": requestCloseTab(id); return;
      case "nextTab":
      case "prevTab": {
        if (!tabs.length) return;
        let index = tabs.findIndex((tab) => tab.id === id);
        if (index < 0) index = tabs.findIndex((tab) => tab.id === selectedId);
        if (index < 0) index = 0;
        const nextIndex = action === "nextTab" ? (index + 1) % tabs.length : (index - 1 + tabs.length) % tabs.length;
        const nextId = tabs[nextIndex].id;
        selectTab(nextId);
        window.setTimeout(() => clients.current.get(nextId)?.focus(), 0);
        return;
      }
      case "find":
        if (id !== selectedId) selectTab(id);
        setFindOpen(true);
        return;
      case "zoomIn": changeZoom(10); return;
      case "zoomOut": changeZoom(-10); return;
      case "zoomReset": changeZoom("reset"); return;
    }
  }

  function changeFindQuery(value: string) {
    setFindQuery(value);
    const client = clients.current.get(selectedId);
    client?.clearSearch();
    if (!value) {
      setFindNoMatch(false);
      return;
    }
    const found = client?.findNext(value, false) ?? false;
    setFindNoMatch(!found);
  }

  function stepFind(backward: boolean) {
    const client = clients.current.get(selectedId);
    if (!findQuery || !client) return;
    const found = client.findNext(findQuery, backward);
    setFindNoMatch(!found);
  }

  function closeFindBar() {
    setFindOpen(false);
    setFindNoMatch(false);
    const client = clients.current.get(selectedId);
    window.setTimeout(() => client?.focus(), 0);
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    selectTab(tabs[next].id);
    document.getElementById(`terminal-tab-${workspace.id}-${tabs[next].id}`)?.focus();
  }

  const connection = selected?.status === "exited" ? "exited" : selectedState?.connection || "connecting";
  const connectionText = closing.has(selectedId) ? "Closing terminal…" : selected?.status === "exited" ? `Exited${selected.exitCode === undefined ? "" : ` (${selected.exitCode})`}` : connectionLabels[connection];
  const retryVisible = selectedState && ["disconnected", "reconnecting"].includes(selectedState.connection);
  return <section className="terminal-page" data-testid="terminal-page" data-workspace-id={workspace.id}>
    <header className="page-header terminal-header">
      <div className="terminal-heading"><h2><TerminalSquare size={18} />Terminal</h2><p title={workspace.path}>{workspace.path}</p></div>
      <div className="terminal-toolbar" role="toolbar" aria-label="Terminal actions">
        <TerminalTooltip content={`Copy selection (${TERMINAL_COPY_SHORTCUT})`} resetKey={tooltipKey} enabled={active}><button type="button" aria-label="Copy terminal selection" disabled={!selectedState?.hasSelection} onClick={() => void clients.current.get(selectedId)?.copy()}><Copy size={15} /><span>Copy</span></button></TerminalTooltip>
        <TerminalTooltip content={`Paste (${TERMINAL_PASTE_SHORTCUT})`} resetKey={tooltipKey} enabled={active}><button type="button" aria-label="Paste into terminal" disabled={!selected || selected.status !== "running" || selectedState?.connection !== "connected" || closing.has(selectedId)} onClick={() => void clients.current.get(selectedId)?.paste()}><ClipboardPaste size={15} /><span>Paste</span></button></TerminalTooltip>
        <TerminalTooltip content="Fit terminal to available space" resetKey={tooltipKey} enabled={active}><button type="button" aria-label="Fit terminal" disabled={!selected} onClick={() => clients.current.get(selectedId)?.fit()}><Maximize2 size={15} /><span>Fit</span></button></TerminalTooltip>
      </div>
    </header>
    <div className="terminal-tabs-bar">
      <div className="terminal-tabs" role="tablist" aria-label="Terminal tabs" aria-orientation="horizontal">
        {tabs.map((tab, index) => <div className={`terminal-tab-item ${tab.id === selectedId ? "active" : ""}`} key={tab.id} role="presentation" data-terminal-id={tab.id}>
          <button className="terminal-tab" type="button" role="tab" id={`terminal-tab-${workspace.id}-${tab.id}`} aria-controls={`terminal-panel-${workspace.id}-${tab.id}`} aria-selected={tab.id === selectedId} tabIndex={tab.id === selectedId ? 0 : -1} onClick={() => selectTab(tab.id)} onKeyDown={(event) => navigateTabs(event, index)}>
            <span className="terminal-tab-title">{tabLabel(tab)}</span>
          </button>
          <TerminalTooltip content={`Close ${tabLabel(tab)}`} resetKey={tooltipKey} enabled={active}><button className="terminal-tab-close" type="button" aria-label={`Close terminal ${tabLabel(tab)}`} tabIndex={tab.id === selectedId ? 0 : -1} disabled={closing.has(tab.id)} onClick={() => requestCloseTab(tab.id)}><X size={13} /></button></TerminalTooltip>
        </div>)}
      </div>
      <TerminalTooltip content={`New terminal tab (${TERMINAL_NEW_TAB_SHORTCUT})`} resetKey={tooltipKey} enabled={active}><button className="terminal-add" type="button" aria-label="New terminal tab" disabled={loading || creating} onClick={() => void createTab()}><Plus size={16} /></button></TerminalTooltip>
      {selected && <span className="terminal-zoom" data-testid="terminal-zoom" title={`Terminal zoom ${appearance.zoom}%`}>{appearance.zoom}%</span>}
      {selected && <div className="terminal-connection-slot">
        <TerminalTooltip interactive label="Terminal connection details" resetKey={tooltipKey} enabled={active} content={<><strong>{connectionText}</strong><span className="terminal-tooltip-detail">{tabLabel(selected)}</span><span className="terminal-tooltip-detail">Zoom {appearance.zoom}%</span>{selectedState?.message && <p className="terminal-connection-message">{selectedState.message}</p>}{retryVisible && <button className="terminal-retry" type="button" aria-label="Reconnect terminal" onClick={() => clients.current.get(selectedId)?.retry()}><RefreshCw size={12} />Retry</button>}</>}>
          <button type="button" className={`terminal-connection ${connection}`} data-testid="terminal-connection" aria-label="Terminal details"><MoreHorizontal size={15} aria-hidden="true" /><span className="terminal-sr-only" role="status">{connectionText}</span></button>
        </TerminalTooltip>
      </div>}
    </div>
    {active && selectedState?.mouseReporting && <div className="terminal-mouse-hint" role="status">Mouse reporting is on. Hold Shift to select text.</div>}
    <div className="terminal-panels">
      {notice && <div className={`terminal-notice ${notice.error ? "error" : "success"}`} role={notice.error ? "alert" : "status"} aria-live={notice.error ? "assertive" : "polite"}><span>{notice.message}</span><TerminalTooltip content="Dismiss message" resetKey={tooltipKey} enabled={active}><button type="button" aria-label="Dismiss terminal message" onClick={() => setNotice(null)}><X size={13} /></button></TerminalTooltip></div>}
      {findOpen && selected && <TerminalFindBar query={findQuery} noMatch={findNoMatch} onChange={changeFindQuery} onNext={() => stepFind(false)} onPrev={() => stepFind(true)} onClose={closeFindBar} />}
      {tabs.map((tab) => <TerminalPane key={tab.id} workspaceId={workspace.id} info={tab} active={active && tab.id === selectedId} closing={closing.has(tab.id)} canCreate={!loading && !creating} connectionState={states[tab.id]} appearance={appearance} onClient={onClient} onInfo={onInfo} onState={onState} onClosed={removeTab} onNotice={showNotice} onAction={(action) => handleAction(tab.id, action)} />)}
      {tabs.length === 0 && <div className="terminal-empty" data-testid="terminal-empty"><TerminalSquare size={28} /><h3>{loading || creating ? "Opening terminal…" : "No terminal tabs"}</h3><p>{loading || creating ? "Restoring this workspace’s terminals." : "Create a terminal to run commands in this workspace."}</p>{!loading && !creating && <div><button className="primary-button" type="button" onClick={() => void createTab()}><Plus size={15} />New terminal</button><button className="secondary-button" type="button" onClick={() => void syncTabs()}><RefreshCw size={14} />Refresh tabs</button></div>}</div>}
    </div>
    {closeTarget && <CloseTerminalDialog title={closeTarget.title} onCancel={cancelCloseDialog} onConfirm={confirmCloseDialog} />}
  </section>;
}
