import { Terminal as XTerminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { TerminalReplay, TERMINAL_SCROLLBACK_LINES } from "../../agents/src/ui/terminal/terminal-replay";
import { api, websocketUrl } from "./api";
import { IS_MAC_CLIENT, TERMINAL_PASTE_SHORTCUT } from "./keyboard";
import { effectiveFontSize, type TerminalAppearance } from "./terminal-preferences";
import type { TerminalInfo } from "./types";
import { fileLinkTokens } from "../../agents/src/common/file-link-rules";

export type TerminalConnection = "connecting" | "connected" | "reconnecting" | "disconnected" | "exited" | "closed";
export type TerminalClientState = { connection: TerminalConnection; hasSelection: boolean; message: string; mouseReporting: boolean };

export type TerminalShortcutAction = "newTab" | "closeTab" | "nextTab" | "prevTab" | "find" | "zoomIn" | "zoomOut" | "zoomReset";

export interface TerminalPasteConfirmation {
  text: string;
  lineCount: number;
  preview: string[];
}

export interface TerminalClientCallbacks {
  onState: (state: TerminalClientState) => void;
  onInfo: (info: TerminalInfo) => void;
  onClosed: () => void;
  onNotice: (message: string, error: boolean) => void;
  onAction?: (action: TerminalShortcutAction) => void;
  confirmPaste?: (request: TerminalPasteConfirmation) => Promise<boolean>;
  openFile?: (path: string) => Promise<void>;
}

const MAX_PASTE_LENGTH = 1048576;
const PASTE_CHUNK_SIZE = 8192;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const DEFAULT_WORD_SEPARATORS = ' ()[]{}\',"`';

interface LinkToken { start: number; end: number; text: string }

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function openExternalUrl(url: string): void {
  window.open(url, "_blank", "noopener;noreferrer");
}

function findLinkTokens(text: string): LinkToken[] {
  const tokens: LinkToken[] = [];
  const urlPattern = /https?:\/\/[^\s<>"'`]+/gi;
  for (const match of text.matchAll(urlPattern)) {
    const raw = match[0].replace(/[.,;:!?)\]}]+$/u, "");
    if (!raw) continue;
    const start = match.index ?? 0;
    tokens.push({ start, end: start + raw.length, text: raw });
  }
  for (const token of fileLinkTokens(text)) {
    if (tokens.some((candidate) => token.start < candidate.end && token.end > candidate.start)) continue;
    tokens.push({ start: token.start, end: token.end, text: token.input });
  }
  return tokens.sort((left, right) => left.start - right.start);
}

export class TerminalClient {
  private renderer?: XTerminal;
  private fitAddon?: FitAddon;
  private readonly replay = new TerminalReplay(() => {
    if (!this.composing && !this.active) this.releaseRenderer();
  }, () => this.renderer);

  get terminal(): XTerminal {
    if (!this.renderer) this.mountRenderer();
    return this.renderer!;
  }

  private set terminal(value: XTerminal) { this.renderer = value; }

  private readonly online = () => { if (!this.ready && !this.closing && !this.remotelyClosed) this.retry(); };
  private socket: WebSocket | null = null;
  private retryTimer: number | undefined;
  private fitFrame: number | undefined;
  private copySelectionTimer: number | undefined;
  private autoCopyFailed = false;
  private retries = 0;
  private offset = 0;
  private ready = false;
  private disposed = false;
  private closing = false;
  private remotelyClosed = false;
  private active = false;
  private composing = false;
  private lastSize = "";
  private appearance: TerminalAppearance;
  private searchQuery = "";
  private searchRow: number | undefined;
  private searchColumn: number | undefined;
  private state: TerminalClientState = { connection: "connecting", hasSelection: false, message: "", mouseReporting: false };
  private readonly disposers: Array<() => void> = [];

  constructor(private readonly host: HTMLDivElement, private readonly workspaceId: string, private info: TerminalInfo, appearance: TerminalAppearance, private readonly callbacks: TerminalClientCallbacks) {
    this.appearance = appearance;
    window.addEventListener("online", this.online);
    queueMicrotask(() => this.connect());
  }

  private mountRenderer() {
    if (this.disposed) throw new Error("Cannot open a disposed terminal");
    const { host, info, appearance } = this;
    const { cols, rows } = this.replay.dimensions(info);
    this.fitAddon = new FitAddon();
    this.terminal = new XTerminal({
      cols,
      rows,
      cursorBlink: true,
      fontFamily: appearance.fontFamily,
      fontSize: effectiveFontSize(appearance.fontSize, appearance.zoom ?? 100),
      lineHeight: 1.35,
      scrollback: TERMINAL_SCROLLBACK_LINES,
      allowTransparency: true,
      rightClickSelectsWord: false,
      macOptionClickForcesSelection: false,
      theme: this.theme(),
    });
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.open(host);
    this.terminal.textarea?.setAttribute("aria-label", `Terminal input: ${info.title}`);
    this.terminal.options.linkHandler = {
      allowNonHttpProtocols: true,
      activate: (event, text) => {
        const hasModifier = IS_MAC_CLIENT ? event.metaKey : event.ctrlKey;
        if (!hasModifier) return;
        event.preventDefault();
        void this.openLink(text);
      },
    };
    this.terminal.attachCustomKeyEventHandler((event) => this.handleKey(event));
    const linkProvider = this.terminal.registerLinkProvider({
      provideLinks: (lineNumber, callback) => {
        const line = this.terminal.buffer.active.getLine(lineNumber - 1);
        if (!line) { callback(undefined); return; }
        const text = line.translateToString(true);
        const tokens = findLinkTokens(text);
        if (!tokens.length) { callback(undefined); return; }
        callback(tokens.map((token) => ({
          range: {
            start: { x: token.start + 1, y: lineNumber },
            end: { x: Math.max(token.start + 1, token.end), y: lineNumber },
          },
          text: token.text,
          activate: (event, linkText) => {
            const hasModifier = IS_MAC_CLIENT ? event.metaKey : event.ctrlKey;
            if (!hasModifier) return;
            event.preventDefault();
            void this.openLink(linkText);
          },
        })));
      },
    });
    const input = this.terminal.onData((data) => {
      this.syncMouseReporting();
      this.sendInput(data);
      this.syncMouseReporting();
    });
    const selection = this.terminal.onSelectionChange(() => {
      this.updateState({ hasSelection: this.terminal.hasSelection() });
      this.queueCopyOnSelection();
    });
    const render = this.terminal.onRender(() => this.syncMouseReporting());
    const writeParsed = this.terminal.onWriteParsed(() => this.syncMouseReporting());
    const observer = new ResizeObserver(() => this.scheduleFit());
    observer.observe(host);
    const themeObserver = new MutationObserver(() => { this.terminal.options.theme = this.theme(); });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });
    const beginComposition = () => { this.composing = true; };
    const endComposition = () => { this.composing = false; };
    host.addEventListener("compositionstart", beginComposition, true);
    host.addEventListener("compositionend", endComposition, true);
    const fontsLoaded = () => this.scheduleFit();
    document.fonts.addEventListener("loadingdone", fontsLoaded);
    void document.fonts.ready.then(() => { if (!this.disposed) this.scheduleFit(); });
    const textarea = this.terminal.textarea;
    const nativePaste = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const text = (event as ClipboardEvent).clipboardData?.getData("text/plain") ?? "";
      void this.pasteText(text);
    };
    textarea?.addEventListener("paste", nativePaste, true);
    this.disposers.push(
      () => input.dispose(),
      () => selection.dispose(),
      () => render.dispose(),
      () => writeParsed.dispose(),
      () => linkProvider.dispose(),
      () => { if (textarea) textarea.removeEventListener("paste", nativePaste, true); },
      () => { if (this.copySelectionTimer !== undefined) window.clearTimeout(this.copySelectionTimer); },
      () => observer.disconnect(),
      () => themeObserver.disconnect(),
      () => host.removeEventListener("compositionstart", beginComposition, true),
      () => host.removeEventListener("compositionend", endComposition, true),
      () => document.fonts.removeEventListener("loadingdone", fontsLoaded),
    );
    this.replay.resume(this.terminal, () => this.scheduleFit());
    if (!this.active) this.replay.setActive(false);
  }

  private releaseRenderer() {
    if (this.fitFrame !== undefined) window.cancelAnimationFrame(this.fitFrame);
    this.fitFrame = undefined;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.renderer?.dispose();
    this.renderer = undefined;
    this.fitAddon = undefined;
  }

  private theme() {
    const style = getComputedStyle(this.host);
    const value = (name: string) => style.getPropertyValue(name).trim();
    return { background: value("--input"), foreground: value("--text-soft"), cursor: value("--accent"), selectionBackground: value("--hover"), selectionInactiveBackground: value("--surface-3") };
  }

  private updateState(update: Partial<TerminalClientState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...update };
    this.callbacks.onState(this.state);
  }

  private syncMouseReporting() {
    if (this.disposed || !this.renderer) return;
    const mouseReporting = this.renderer.modes.mouseTrackingMode !== "none";
    if (mouseReporting !== this.state.mouseReporting) this.updateState({ mouseReporting });
  }

  private notify(message: string, error: boolean) {
    if (!this.disposed) this.callbacks.onNotice(message, error);
  }

  private pasteUnavailableMessage(): string {
    if (this.info.status === "exited") return "This terminal has exited. Create a new terminal tab to paste text.";
    if (this.remotelyClosed || this.state.connection === "closed") return "This terminal was closed. Create a new terminal tab to paste text.";
    if (this.closing) return "This terminal is closing. Paste text is unavailable until the terminal reconnects.";
    return "Paste text was not sent because the terminal connection changed. Reconnect and paste again.";
  }

  private notifyPasteUnavailable() {
    this.notify(this.pasteUnavailableMessage(), true);
  }

  private shortcutEvent(event: KeyboardEvent, action: () => void): false {
    event.preventDefault();
    if (event.type === "keydown") action();
    return false;
  }

  private handleKey(event: KeyboardEvent): boolean {
    if (this.composing || event.isComposing || event.keyCode === 229) return true;
    if (event.altKey) return true;
    const key = event.key.toLowerCase();
    const code = event.code;
    const keyC = key === "c" || code === "KeyC";
    const keyV = key === "v" || code === "KeyV";
    const keyK = key === "k" || code === "KeyK";
    const keyT = key === "t" || code === "KeyT";
    const keyW = key === "w" || code === "KeyW";
    const keyF = key === "f" || code === "KeyF";
    const keyA = key === "a" || code === "KeyA";
    const insert = key === "insert" || code === "Insert";
    const tab = key === "tab" || code === "Tab";
    const zoomIn = key === "=" || key === "+" || code === "Equal" || code === "NumpadAdd";
    const zoomOut = key === "-" || key === "_" || code === "Minus" || code === "NumpadSubtract";
    const zoomReset = key === "0" || key === ")" || code === "Digit0" || code === "Numpad0";
    const bracketRight = key === "]" || key === "}" || code === "BracketRight";
    const bracketLeft = key === "[" || key === "{" || code === "BracketLeft";
    const controlTab = tab && event.ctrlKey && !event.metaKey;
    if (controlTab) return this.shortcutEvent(event, () => this.callbacks.onAction?.(event.shiftKey ? "prevTab" : "nextTab"));
    if (IS_MAC_CLIENT) {
      const command = event.metaKey && !event.ctrlKey;
      if (keyC && command && !event.shiftKey) return this.shortcutEvent(event, () => { void this.copy(); });
      if (keyC && event.ctrlKey && !event.metaKey && !event.shiftKey) return this.shortcutEvent(event, () => this.interrupt());
      if (keyV && command && !event.shiftKey) return this.shortcutEvent(event, () => { void this.paste(); });
      if (insert && event.shiftKey && !event.ctrlKey && !event.metaKey) return this.shortcutEvent(event, () => { void this.paste(); });
      if (keyK && command && !event.shiftKey) return this.shortcutEvent(event, () => this.clear());
      if (zoomIn && command) return this.shortcutEvent(event, () => this.callbacks.onAction?.("zoomIn"));
      if (zoomOut && command) return this.shortcutEvent(event, () => this.callbacks.onAction?.("zoomOut"));
      if (zoomReset && command) return this.shortcutEvent(event, () => this.callbacks.onAction?.("zoomReset"));
      if (keyT && command && !event.shiftKey) return this.shortcutEvent(event, () => this.callbacks.onAction?.("newTab"));
      if (keyW && command && !event.shiftKey) return this.shortcutEvent(event, () => this.callbacks.onAction?.("closeTab"));
      if (command && event.shiftKey && bracketRight) return this.shortcutEvent(event, () => this.callbacks.onAction?.("nextTab"));
      if (command && event.shiftKey && bracketLeft) return this.shortcutEvent(event, () => this.callbacks.onAction?.("prevTab"));
      if (keyF && command && !event.shiftKey) return this.shortcutEvent(event, () => this.callbacks.onAction?.("find"));
      if (keyA && command && !event.shiftKey) return this.shortcutEvent(event, () => this.selectAll());
      return true;
    }
    const control = event.ctrlKey && !event.metaKey;
    const controlShift = control && event.shiftKey;
    if (controlShift && keyC) return this.shortcutEvent(event, () => { void this.copy(); });
    if (control && !event.shiftKey && insert) return this.shortcutEvent(event, () => { void this.copy(); });
    if (control && !event.shiftKey && keyC) return this.shortcutEvent(event, () => { if (this.terminal.hasSelection()) void this.copy(); else this.interrupt(); });
    if (control && !event.shiftKey && keyV) return this.shortcutEvent(event, () => { void this.paste(); });
    if (insert && event.shiftKey && !event.ctrlKey && !event.metaKey) return this.shortcutEvent(event, () => { void this.paste(); });
    if (controlShift && keyK) return this.shortcutEvent(event, () => this.clear());
    if (controlShift && zoomIn) return this.shortcutEvent(event, () => this.callbacks.onAction?.("zoomIn"));
    if (controlShift && zoomOut) return this.shortcutEvent(event, () => this.callbacks.onAction?.("zoomOut"));
    if (controlShift && zoomReset) return this.shortcutEvent(event, () => this.callbacks.onAction?.("zoomReset"));
    if (controlShift && keyT) return this.shortcutEvent(event, () => this.callbacks.onAction?.("newTab"));
    if (controlShift && keyW) return this.shortcutEvent(event, () => this.callbacks.onAction?.("closeTab"));
    if (controlShift && keyF) return this.shortcutEvent(event, () => this.callbacks.onAction?.("find"));
    return true;
  }

  private canInput(): boolean {
    return !this.disposed && !this.closing && !this.remotelyClosed && this.ready && this.info.status === "running" && this.socket?.readyState === WebSocket.OPEN;
  }

  private sendInput(data: string): boolean {
    if (!this.canInput()) {
      this.notify(this.info.status === "exited" ? "This terminal has exited. Create a new tab to run commands." : "Input was not sent. Reconnect the terminal before typing or pasting.", true);
      return false;
    }
    try {
      this.socket!.send(JSON.stringify({ type: "input", data }));
      return true;
    } catch {
      this.notify("Input was not sent because the connection closed. Reconnect and enter the command again.", true);
      return false;
    }
  }

  private async writeClipboard(text: string): Promise<void> {
    let primaryError: unknown;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable");
      await navigator.clipboard.writeText(text);
      return;
    } catch (reason) {
      primaryError = reason;
    }
    if (this.copyWithHiddenTextarea(text)) return;
    throw primaryError;
  }

  private copyWithHiddenTextarea(text: string): boolean {
    if (typeof document === "undefined" || !document.body) return false;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.setAttribute("aria-hidden", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      return typeof document.execCommand === "function" && document.execCommand("copy");
    } catch {
      return false;
    } finally {
      textarea.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
    }
  }

  private async copySelection(automatic: boolean): Promise<void> {
    const text = this.terminal.getSelection();
    if (!text) {
      if (!automatic) this.notify("Select terminal text to copy.", true);
      return;
    }
    try {
      await this.writeClipboard(text);
      this.autoCopyFailed = false;
      if (!automatic && !this.disposed) this.callbacks.onNotice("Terminal selection copied.", false);
    } catch (reason) {
      const message = `Cannot copy terminal selection: ${reason instanceof Error ? reason.message : "Clipboard access is unavailable"}. Use the copy command in the system menu.`;
      if (!automatic) this.notify(message, true);
      else if (!this.autoCopyFailed) {
        this.autoCopyFailed = true;
        this.notify(message, true);
      }
    }
  }

  async copy(): Promise<void> {
    await this.copySelection(false);
  }

  async copyLink(target: string): Promise<void> {
    const value = target.trim();
    if (!value) return;
    try {
      await this.writeClipboard(value);
      this.notify("Link copied.", false);
    } catch (reason) {
      this.notify(`Cannot copy the link: ${reason instanceof Error ? reason.message : "Clipboard access is unavailable"}.`, true);
    }
  }

  private queueCopyOnSelection() {
    if (this.copySelectionTimer !== undefined) window.clearTimeout(this.copySelectionTimer);
    this.copySelectionTimer = undefined;
    if (this.disposed || !this.appearance.copyOnSelection) return;
    if (!this.terminal.hasSelection()) return;
    this.copySelectionTimer = window.setTimeout(() => {
      this.copySelectionTimer = undefined;
      if (this.disposed || !this.appearance.copyOnSelection || !this.terminal.hasSelection()) return;
      void this.copySelection(true);
    }, 100);
  }

  async paste(): Promise<void> {
    if (!this.canInput()) { this.notifyPasteUnavailable(); return; }
    try {
      const text = await navigator.clipboard.readText();
      if (this.disposed) return;
      if (!this.canInput()) { this.notifyPasteUnavailable(); return; }
      if (!text) return;
      await this.pasteText(text);
    } catch (reason) {
      this.notify(`Cannot read the clipboard: ${reason instanceof Error ? reason.message : "Clipboard access is unavailable"}. Use the browser or system Paste command (${TERMINAL_PASTE_SHORTCUT}).`, true);
    }
  }

  async pasteText(text: string): Promise<void> {
    if (this.disposed) return;
    if (!this.canInput()) { this.notifyPasteUnavailable(); return; }
    if (!text) return;
    if (text.length > MAX_PASTE_LENGTH) {
      this.notify(`Paste text is too large. The maximum paste length is ${MAX_PASTE_LENGTH} characters and the text was not sent.`, true);
      this.focus();
      return;
    }
    const lines = text.split(/\r\n|\r|\n/);
    const hasNewline = lines.length > 1 || text.includes("\n") || text.includes("\r");
    const bracketed = this.replay.bracketedPaste(this.terminal);
    const confirmation = this.appearance.pasteConfirmation ?? "multiline";
    const needsConfirmation = hasNewline && (confirmation === "always" || (confirmation === "multiline" && !bracketed));
    if (needsConfirmation) {
      if (!this.callbacks.confirmPaste) {
        this.notify("Paste text needs confirmation because it contains multiple lines, but paste confirmation is unavailable.", true);
        this.focus();
        return;
      }
      const request: TerminalPasteConfirmation = { text, lineCount: lines.length, preview: lines.slice(0, 5) };
      let confirmed = false;
      try { confirmed = await this.callbacks.confirmPaste(request); }
      catch (reason) {
        this.notify(`Paste confirmation failed: ${reason instanceof Error ? reason.message : "The confirmation could not be completed"}.`, true);
        this.focus();
        return;
      }
      if (this.disposed) return;
      if (!confirmed) { this.focus(); return; }
      if (!this.canInput()) { this.notifyPasteUnavailable(); this.focus(); return; }
    }
    const payload = bracketed ? `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}` : text;
    for (let offset = 0; offset < payload.length; offset += PASTE_CHUNK_SIZE) {
      if (this.disposed) return;
      if (!this.canInput()) {
        this.notifyPasteUnavailable();
        this.focus();
        return;
      }
      if (!this.sendInput(payload.slice(offset, offset + PASTE_CHUNK_SIZE))) return;
    }
    this.focus();
  }

  interrupt(): void {
    this.sendInput("\x03");
  }

  clear(): void {
    if (!this.disposed) this.replay.clearAfterWrites(this.terminal, this.offset);
  }

  selectAll(): void {
    this.terminal.selectAll();
  }

  focus(): void {
    if (!this.disposed && this.active) this.terminal.focus();
  }

  private cellAt(clientX: number, clientY: number): { column: number; row: number } | undefined {
    const element = this.terminal.element;
    if (!element) return undefined;
    const screen = element.querySelector<HTMLElement>(".xterm-screen") ?? element;
    const rect = screen.getBoundingClientRect();
    const cols = this.terminal.cols;
    const rows = this.terminal.rows;
    if (!rect.width || !rect.height || cols <= 0 || rows <= 0) return undefined;
    const relativeX = clientX - rect.left;
    const relativeY = clientY - rect.top;
    if (relativeX < 0 || relativeY < 0 || relativeX >= rect.width || relativeY >= rect.height) return undefined;
    const column = Math.floor(relativeX / (rect.width / cols));
    const viewportRow = Math.floor(relativeY / (rect.height / rows));
    if (column < 0 || column >= cols || viewportRow < 0 || viewportRow >= rows) return undefined;
    const buffer = this.terminal.buffer.active;
    const row = buffer.viewportY + viewportRow;
    if (row < 0 || row >= buffer.length) return undefined;
    return { column, row };
  }

  private lineText(row: number): string | undefined {
    const line = this.terminal.buffer.active.getLine(row);
    return line ? line.translateToString(true) : undefined;
  }

  selectWordAt(clientX: number, clientY: number): void {
    const cell = this.cellAt(clientX, clientY);
    if (!cell) return;
    const text = this.lineText(cell.row);
    if (text === undefined || cell.column >= text.length) return;
    const separators = new Set<string>(Array.from(this.terminal.options.wordSeparator ?? DEFAULT_WORD_SEPARATORS));
    const isSeparator = (character: string) => separators.has(character) || /\s/.test(character);
    if (isSeparator(text[cell.column])) return;
    let start = cell.column;
    let end = cell.column + 1;
    while (start > 0 && !isSeparator(text[start - 1])) start--;
    while (end < text.length && !isSeparator(text[end])) end++;
    this.terminal.select(start, cell.row, end - start);
  }

  linkAt(clientX: number, clientY: number): string | undefined {
    const cell = this.cellAt(clientX, clientY);
    if (!cell) return undefined;
    const text = this.lineText(cell.row);
    if (text === undefined) return undefined;
    const token = findLinkTokens(text).find((candidate) => cell.column >= candidate.start && cell.column < candidate.end);
    return token?.text;
  }

  async openLink(target: string): Promise<void> {
    const value = target.trim();
    if (!value) return;
    if (isHttpUrl(value)) {
      openExternalUrl(value);
      return;
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
      this.notify(`Cannot open link with an unsupported protocol: ${value}`, true);
      return;
    }
    try {
      const response = await api.resolveFileLinks(this.workspaceId, [value]);
      const link = response.links[0];
      if (!link) {
        this.notify(`Cannot open ${value}. The file was not found in this workspace.`, true);
        return;
      }
      if (this.callbacks.openFile) await this.callbacks.openFile(link.path);
    } catch (reason) {
      this.notify(`Cannot open ${value}: ${reason instanceof Error ? reason.message : "File resolution failed"}.`, true);
    }
  }

  findNext(query: string, backward = false): boolean {
    if (!query) { this.clearSearch(); return false; }
    const buffer = this.terminal.buffer.active;
    const total = buffer.length;
    if (total <= 0) return false;
    if (query !== this.searchQuery) {
      this.searchQuery = query;
      this.searchRow = undefined;
      this.searchColumn = undefined;
      const selection = this.terminal.getSelectionPosition();
      if (selection) {
        if (backward) {
          this.searchRow = Math.max(0, Math.min(total - 1, selection.start.y));
          this.searchColumn = selection.start.x;
        } else {
          this.searchRow = Math.max(0, Math.min(total - 1, selection.end.y));
          this.searchColumn = selection.end.x;
        }
      }
    }
    const needle = query.toLowerCase();
    const queryLength = query.length;
    const textAt = (row: number) => buffer.getLine(row)?.translateToString(true) ?? "";
    const findForward = (text: string, from: number, end = text.length) => {
      const index = text.toLowerCase().indexOf(needle, Math.max(0, from));
      return index >= 0 && index < end && index + queryLength <= end ? index : -1;
    };
    const findBackward = (text: string, before: number) => {
      const lower = text.toLowerCase();
      const limit = Math.min(before, lower.length);
      if (limit < queryLength) return -1;
      let index = lower.lastIndexOf(needle, limit - queryLength);
      while (index >= 0 && index + queryLength > limit) index = lower.lastIndexOf(needle, index - 1);
      return index;
    };
    const selectMatch = (row: number, index: number) => {
      this.terminal.select(index, row, queryLength);
      const viewportY = buffer.viewportY;
      if (row < viewportY) this.terminal.scrollToLine(row);
      else if (row >= viewportY + this.terminal.rows) this.terminal.scrollToLine(Math.max(0, row - this.terminal.rows + 1));
      this.searchRow = row;
      this.searchColumn = backward ? index : index + queryLength;
      return true;
    };
    const initialRow = this.searchRow ?? (backward ? Math.min(total - 1, buffer.viewportY + this.terminal.rows - 1) : Math.min(total - 1, Math.max(0, buffer.viewportY)));
    const initialColumn = this.searchColumn ?? (backward ? Number.POSITIVE_INFINITY : 0);
    const startRow = Math.max(0, Math.min(total - 1, initialRow));
    if (!backward) {
      const startColumn = Number.isFinite(initialColumn) ? Math.max(0, Math.floor(initialColumn)) : 0;
      for (let row = startRow; row < total; row++) {
        const index = findForward(textAt(row), row === startRow ? startColumn : 0);
        if (index >= 0) return selectMatch(row, index);
      }
      for (let row = 0; row < startRow; row++) {
        const index = findForward(textAt(row), 0);
        if (index >= 0) return selectMatch(row, index);
      }
      if (startColumn > 0) {
        const text = textAt(startRow);
        const index = findForward(text, 0, Math.min(text.length, startColumn));
        if (index >= 0) return selectMatch(startRow, index);
      }
      return false;
    }
    const startBoundary = Number.isFinite(initialColumn) ? Math.max(0, Math.floor(initialColumn)) : Number.POSITIVE_INFINITY;
    for (let row = startRow; row >= 0; row--) {
      const text = textAt(row);
      const before = row === startRow ? Math.min(text.length, startBoundary) : text.length;
      const index = findBackward(text, before);
      if (index >= 0) return selectMatch(row, index);
    }
    for (let row = total - 1; row > startRow; row--) {
      const text = textAt(row);
      const index = findBackward(text, text.length);
      if (index >= 0) return selectMatch(row, index);
    }
    {
      const text = textAt(startRow);
      const index = findBackward(text, text.length);
      if (index >= 0) return selectMatch(startRow, index);
    }
    return false;
  }

  clearSearch(): void {
    this.searchQuery = "";
    this.searchRow = undefined;
    this.searchColumn = undefined;
  }

  setActive(active: boolean) {
    if (this.disposed) return;
    this.active = active;
    this.replay.setActive(active);
    if (active) {
      this.terminal.options.theme = this.theme();
      if (!this.ready) this.fit();
      this.scheduleFit();
      if (document.activeElement === document.body) this.terminal.focus();
    } else this.renderer?.blur();
  }

  setAppearance(appearance: TerminalAppearance) {
    this.appearance = appearance;
    if (!appearance.copyOnSelection && this.copySelectionTimer !== undefined) {
      window.clearTimeout(this.copySelectionTimer);
      this.copySelectionTimer = undefined;
    }
    if (!this.renderer) return;
    const fontSize = effectiveFontSize(appearance.fontSize, appearance.zoom ?? 100);
    if (this.terminal.options.fontFamily === appearance.fontFamily && this.terminal.options.fontSize === fontSize) return;
    this.terminal.options.fontFamily = appearance.fontFamily;
    this.terminal.options.fontSize = fontSize;
    this.scheduleFit();
    void document.fonts.ready.then(() => { if (!this.disposed) this.scheduleFit(); });
  }

  setClosing(closing: boolean) {
    if (closing === this.closing) return;
    this.closing = closing;
    if (closing) window.clearTimeout(this.retryTimer);
    else if (!this.ready && !this.remotelyClosed) this.retry();
  }

  private scheduleFit() {
    if (this.disposed || !this.active || this.fitFrame !== undefined) return;
    this.fitFrame = window.requestAnimationFrame(() => { this.fitFrame = undefined; this.fit(); });
  }

  fit() {
    if (this.disposed || !this.active || !this.host.isConnected || this.host.clientWidth < 30 || this.host.clientHeight < 30 || !this.host.getClientRects().length) return;
    if (!this.fitAddon || this.replay.pending) return;
    const dimensions = this.fitAddon.proposeDimensions();
    if (!dimensions || !Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows) || dimensions.cols < 2 || dimensions.rows < 1) return;
    const buffer = this.terminal.buffer.active;
    const viewport = buffer.viewportY;
    const atBottom = viewport >= buffer.baseY;
    if (this.terminal.cols !== dimensions.cols || this.terminal.rows !== dimensions.rows) {
      this.replay.resized();
      this.fitAddon.fit();
      if (atBottom) this.terminal.scrollToBottom();
      else this.terminal.scrollToLine(viewport);
    }
    const size = `${this.terminal.cols}:${this.terminal.rows}`;
    if (this.canInput() && size !== this.lastSize) {
      this.socket!.send(JSON.stringify({ type: "resize", cols: this.terminal.cols, rows: this.terminal.rows }));
      this.lastSize = size;
    }
  }

  retry() {
    if (this.disposed || this.closing || this.remotelyClosed) return;
    window.clearTimeout(this.retryTimer);
    this.socket?.close();
    this.socket = null;
    this.retries = 0;
    this.connect();
  }

  private receive(data: string, offset: number, historyStart?: number) {
    const start = offset - data.length;
    if (start > this.offset) {
      if (historyStart !== start || !Number.isSafeInteger(historyStart) || historyStart < 0 || !Number.isSafeInteger(offset)) {
        this.updateState({ message: "Output connection interrupted. Recovering terminal history…" });
        this.socket?.close();
        return;
      }
      this.offset = historyStart;
      // Queue CAN and SGR reset after pending writes so an unfinished escape cannot hide the notice.
      const terminal = this.terminal;
      this.replay?.dispose();
      terminal.write("\x18\x1b[0m\r\n[Earlier terminal output is no longer available.]\r\n");
    }
    if (offset <= this.offset) return;
    const chunk = data.slice(Math.max(0, this.offset - start));
    if (!this.replay?.defer(chunk, () => this.mountRenderer())) {
      this.terminal.write(chunk, () => this.syncMouseReporting());
      this.syncMouseReporting();
    }
    this.offset = offset;
  }

  private connect() {
    if (this.disposed || this.closing || this.remotelyClosed) return;
    this.ready = false;
    this.lastSize = "";
    this.updateState({ connection: this.retries ? "reconnecting" : "connecting" });
    const socket = new WebSocket(websocketUrl(`/ws/terminal/${encodeURIComponent(this.workspaceId)}/${encodeURIComponent(this.info.id)}?offset=${this.offset}&history=window`));
    this.socket = socket;
    socket.onmessage = (event) => {
      if (this.disposed || socket !== this.socket) return;
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === "ready") {
          this.info = payload.terminal;
          this.receive(payload.data, payload.offset, payload.historyStart);
          if (socket.readyState !== WebSocket.OPEN) return;
          this.ready = true;
          this.retries = 0;
          this.callbacks.onInfo(this.info);
          this.updateState({ connection: this.info.status === "exited" ? "exited" : "connected", message: "" });
          this.scheduleFit();
        } else if (payload.type === "output") {
          this.receive(payload.data, payload.offset);
        } else if (payload.type === "exit") {
          this.info = { ...this.info, status: "exited", exitCode: payload.exitCode };
          this.callbacks.onInfo(this.info);
          this.updateState({ connection: "exited", message: "" });
        } else if (payload.type === "closed") {
          this.remotelyClosed = true;
          this.ready = false;
          window.clearTimeout(this.retryTimer);
          this.updateState({ connection: "closed", message: "This terminal was closed." });
          if (!this.closing) this.callbacks.onClosed();
        } else if (payload.type === "error") {
          this.updateState({ message: payload.message });
        }
      } catch {
        this.updateState({ message: "Cannot read the terminal response. Reconnecting…" });
        socket.close();
      }
    };
    socket.onerror = () => {
      if (socket !== this.socket || this.disposed) return;
      this.updateState({ message: "Terminal connection failed. Retrying automatically…" });
      socket.close();
    };
    socket.onclose = (event) => {
      if (socket !== this.socket || this.disposed) return;
      this.ready = false;
      if (this.remotelyClosed || this.closing) return;
      if (this.info.status === "exited") { this.updateState({ connection: "exited" }); return; }
      if (event.code === 1008) { this.updateState({ connection: "disconnected", message: this.state.message || "Terminal connection was rejected. Retry to reconnect." }); return; }
      this.updateState({ connection: "reconnecting", message: this.state.message || "Connection lost. Terminal history will resume after reconnecting." });
      const delay = Math.min(10000, 500 * 2 ** Math.min(this.retries++, 5));
      this.retryTimer = window.setTimeout(() => this.connect(), delay);
    };
  }

  dispose() {
    this.disposed = true;
    window.clearTimeout(this.retryTimer);
    window.removeEventListener("online", this.online);
    this.socket?.close();
    this.replay.dispose();
    this.releaseRenderer();
  }
}
