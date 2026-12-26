import { FitAddon } from '@xterm/addon-fit';
import { TerminalReplay, TERMINAL_SCROLLBACK_LINES } from './terminal-replay';
import { Terminal as XTerminal } from '@xterm/xterm';
import type { AgentsFrame, AgentsService } from '../../common/agents-api';
import type { TerminalInfo } from '../../common/agent-terminals';
import { fileLinkTokens } from '../../common/file-link-rules';
import { IS_MAC_CLIENT, TERMINAL_PASTE_SHORTCUT } from '../keyboard';

import {
    effectiveFontSize,
    normalizeAppearance,
    type NormalizedTerminalAppearance,
    type TerminalAppearance
} from './terminal-appearance';

export type TerminalConnection = 'connecting' | 'connected' | 'disconnected' | 'exited' | 'closed';

export type TerminalShortcutAction = 'newTab' | 'closeTab' | 'nextTab' | 'prevTab' | 'find' | 'zoomIn' | 'zoomOut' | 'zoomReset';

export interface TerminalPasteConfirmation {
    text: string;
    lineCount: number;
    preview: string[];
}

export interface TerminalClientState {
    connection: TerminalConnection;
    hasSelection: boolean;
    message: string;
    mouseReporting: boolean;
}

export interface TerminalClientCallbacks {
    onState(state: TerminalClientState): void;
    onInfo(info: TerminalInfo): void;
    onClosed(): void;
    onNotice(message: string, error: boolean): void;
    onAction?(action: TerminalShortcutAction): void;
    confirmPaste?(request: TerminalPasteConfirmation): Promise<boolean>;
    readClipboard?(): Promise<string>;
    writeClipboard?(text: string): Promise<void>;
    openFile?(path: string): Promise<void>;
}

/** Palette xterm copies from the interface variables so the pane follows the active theme. */
const THEME_VARIABLES = {
    background: '--arkcode-agents-input',
    foreground: '--arkcode-agents-text-soft',
    cursor: '--arkcode-agents-accent',
    selectionBackground: '--arkcode-agents-hover',
    selectionInactiveBackground: '--arkcode-agents-surface-3'
} as const;

/**
 * ANSI colors for light backgrounds.
 *
 * xterm's built-in palette targets dark terminals: its white is nearly white and its yellow is
 * pale, so output that relies on those colors fades into a white page. These values match the
 * light terminal colors of VS Code.
 */
const LIGHT_ANSI_COLORS: Record<string, string> = {
    black: '#000000',
    red: '#cd3131',
    green: '#00bc00',
    yellow: '#949800',
    blue: '#0451a5',
    magenta: '#bc05bc',
    cyan: '#0598bc',
    white: '#555555',
    brightBlack: '#666666',
    brightRed: '#cd3131',
    brightGreen: '#14ce14',
    brightYellow: '#b5ba00',
    brightBlue: '#0451a5',
    brightMagenta: '#bc05bc',
    brightCyan: '#0598bc',
    brightWhite: '#a5a5a5'
};

/** Maximum pasted text length in UTF-16 code units. */
const MAX_PASTE_LENGTH = 1048576;

/** Number of UTF-16 code units sent per paste chunk. */
const PASTE_CHUNK_SIZE = 8192;

/** Bracketed paste markers defined by xterm. */
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

const COPY_ON_SELECTION_DELAY = 100;

const WORD_CHARACTER = /[\w./\\~:@%+-]/;

const LINK_URL = /https?:\/\/[^\s<>"'\x60]+/gi;
const LINK_TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

interface TerminalLineLink {
    start: number;
    end: number;
    text: string;
}

/** Live panes; the desktop shell looks up the pane whose xterm input owns the focus. */
const liveClients = new Set<TerminalClient>();

/** Pane currently marked active by the terminal view. */
let activeClient: TerminalClient | undefined;

/**
 * Returns the pane whose xterm input owns the focus.
 *
 * The Theia keybinding registry handles `ctrlcmd+c` in the capture phase, so xterm never receives
 * the key stroke. The desktop shell routes the copy command back into the focused pane.
 */
export function focusedTerminalClient(): TerminalClient | undefined {
    const active = document.activeElement;
    for (const client of liveClients) {
        if (active && client.ownsFocus(active)) {
            return client;
        }
    }
    return undefined;
}

/**
 * Returns the pane that should receive desktop shell actions.
 *
 * The focused pane wins so pasted text lands where the user is typing; otherwise the pane marked
 * active in the terminal view is used, since focus may sit on a dialog or the window itself when
 * a file is dropped on the Terminal app.
 */
export function activeTerminalClient(): TerminalClient | undefined {
    return focusedTerminalClient() ?? activeClient;
}

function describeError(reason: unknown, fallback: string): string {
    return reason instanceof Error && reason.message ? reason.message : fallback;
}

function isMacLike(event: MouseEvent): boolean {
    return IS_MAC_CLIENT ? event.metaKey : event.ctrlKey;
}

/**
 * xterm pane connected to one host terminal.
 *
 * Output arrives as `terminal` frames pushed by the host; input, resizing and the initial
 * replay use the agents RPC. Offsets are UTF-16 lengths, so a pane that misses frames can
 * reattach and receive only the missing suffix.
 */
export class TerminalClient {
    private renderer?: XTerminal;
    private fitAddon?: FitAddon;
    private readonly replay = new TerminalReplay(() => {
        if (!this.composing && !this.active) this.releaseRenderer();
    }, () => this.renderer);

    ownsFocus(element: Element): boolean { return this.renderer?.textarea === element; }

    get terminal(): XTerminal {
        if (!this.renderer) this.mountRenderer();
        return this.renderer!;
    }

    private set terminal(value: XTerminal) { this.renderer = value; }

    private readonly disposers: Array<() => void> = [];
    private appearance: NormalizedTerminalAppearance;
    private offset = 0;
    private ready = false;
    private disposed = false;
    private closing = false;
    private remotelyClosed = false;
    private active = false;
    private composing = false;
    private lastSize = '';
    private fitFrame: number | undefined;
    private copyOnSelectionTimer: number | undefined;
    private lastAutoCopyError: string | undefined;
    private search: { query: string; row: number; column: number } | undefined;
    private state: TerminalClientState = { connection: 'connecting', hasSelection: false, message: '', mouseReporting: false };

    constructor(
        private readonly host: HTMLDivElement,
        private readonly service: AgentsService,
        private info: TerminalInfo,
        appearance: TerminalAppearance,
        private themeType: 'light' | 'dark',
        private readonly callbacks: TerminalClientCallbacks
    ) {
        this.appearance = normalizeAppearance(appearance);
        queueMicrotask(() => { if (!this.disposed) this.attach(); });
    }

    private mountRenderer(): void {
        if (this.disposed) throw new Error('Cannot open a disposed terminal');
        const { host, info } = this;
        const { cols, rows } = this.replay.dimensions(info);
        this.fitAddon = new FitAddon();
        this.terminal = new XTerminal({
            cols,
            rows,
            cursorBlink: true,
            fontFamily: this.appearance.fontFamily,
            fontSize: effectiveFontSize(this.appearance.fontSize, this.appearance.zoom),
            lineHeight: 1.35,
            scrollback: TERMINAL_SCROLLBACK_LINES,
            allowTransparency: true,
            rightClickSelectsWord: false,
            macOptionClickForcesSelection: false,
            linkHandler: {
                activate: (event, text) => {
                    if (!isMacLike(event)) {
                        return;
                    }
                    void this.openLink(text);
                }
            },
            theme: this.theme()
        });
        this.terminal.loadAddon(this.fitAddon);
        this.terminal.open(host);
        this.terminal.textarea?.setAttribute('aria-label', `Terminal input: ${info.title}`);
        this.terminal.attachCustomKeyEventHandler(event => this.handleKey(event));

        const input = this.terminal.onData(data => { void this.sendInput(data); });
        const selection = this.terminal.onSelectionChange(() => {
            const hasSelection = this.terminal.hasSelection();
            this.updateState({ hasSelection });
            this.scheduleCopyOnSelection(hasSelection);
        });
        const writeParsed = this.terminal.onWriteParsed(() => this.updateMouseReporting());
        const render = this.terminal.onRender(() => this.updateMouseReporting());
        const linkProvider = this.terminal.registerLinkProvider({
            provideLinks: (bufferLineNumber, callback) => {
                const links = this.linksForLine(bufferLineNumber).map(link => ({
                    range: {
                        start: { x: link.start + 1, y: bufferLineNumber },
                        end: { x: link.end, y: bufferLineNumber }
                    },
                    text: link.text,
                    activate: (event: MouseEvent, text: string) => {
                        if (!isMacLike(event)) {
                            return;
                        }
                        void this.openLink(text);
                    }
                }));
                callback(links.length > 0 ? links : undefined);
            }
        });
        const observer = new ResizeObserver(() => this.scheduleFit());
        observer.observe(host);
        const beginComposition = (): void => { this.composing = true; };
        const endComposition = (): void => { this.composing = false; };
        host.addEventListener('compositionstart', beginComposition, true);
        host.addEventListener('compositionend', endComposition, true);
        const fontsLoaded = (): void => this.scheduleFit();
        document.fonts.addEventListener('loadingdone', fontsLoaded);
        void document.fonts.ready.then(() => {
            if (!this.disposed) {
                this.scheduleFit();
            }
        });
        this.disposers.push(
            () => input.dispose(),
            () => selection.dispose(),
            () => writeParsed.dispose(),
            () => render.dispose(),
            () => linkProvider.dispose(),
            () => observer.disconnect(),
            () => host.removeEventListener('compositionstart', beginComposition, true),
            () => host.removeEventListener('compositionend', endComposition, true),
            () => document.fonts.removeEventListener('loadingdone', fontsLoaded)
        );
        liveClients.add(this);
        this.disposers.push(() => liveClients.delete(this));
        this.replay.resume(this.terminal, () => this.scheduleFit());
        if (!this.active) this.replay.setActive(false);
    }

    private releaseRenderer(): void {
        this.cancelCopyOnSelection();
        if (this.fitFrame !== undefined) window.cancelAnimationFrame(this.fitFrame);
        this.fitFrame = undefined;
        for (const dispose of this.disposers.splice(0)) dispose();
        this.renderer?.dispose();
        this.renderer = undefined;
        this.fitAddon = undefined;
    }

    private theme(): Record<string, string> {
        const style = getComputedStyle(this.host);
        const palette: Record<string, string> = this.themeType === 'light' ? { ...LIGHT_ANSI_COLORS } : {};
        for (const [key, variable] of Object.entries(THEME_VARIABLES)) {
            const value = style.getPropertyValue(variable).trim();
            if (value) {
                palette[key] = value;
            }
        }
        return palette;
    }

    /** Re-read the palette after the host theme changed. */
    refreshTheme(themeType: 'light' | 'dark'): void {
        if (this.disposed) {
            return;
        }
        this.themeType = themeType;
        if (this.renderer) this.renderer.options.theme = this.theme();
    }

    private updateState(update: Partial<TerminalClientState>): void {
        if (this.disposed) {
            return;
        }
        this.state = { ...this.state, ...update };
        this.callbacks.onState(this.state);
    }

    private notify(message: string, error: boolean): void {
        if (!this.disposed) {
            this.callbacks.onNotice(message, error);
        }
    }

    private updateMouseReporting(): void {
        if (this.disposed || !this.renderer) {
            return;
        }
        const mouseReporting = this.renderer.modes.mouseTrackingMode !== 'none';
        if (mouseReporting !== this.state.mouseReporting) {
            this.updateState({ mouseReporting });
        }
    }

    private handleKey(event: KeyboardEvent): boolean {
        if (this.composing || event.isComposing || event.keyCode === 229) {
            return true;
        }
        // Alt combinations always reach the application.
        if (event.altKey) {
            return true;
        }
        const key = event.key.toLowerCase();
        const code = event.code;
        let action: (() => void) | undefined;

        if (IS_MAC_CLIENT) {
            const metaOnly = event.metaKey && !event.ctrlKey;
            const ctrlOnly = event.ctrlKey && !event.metaKey;
            if (key === 'insert' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
                action = () => { void this.paste(); };
            } else if (ctrlOnly && !event.shiftKey && key === 'c') {
                action = () => this.interrupt();
            } else if (ctrlOnly && event.shiftKey && key === 'tab') {
                action = () => this.dispatchAction('prevTab');
            } else if (ctrlOnly && !event.shiftKey && key === 'tab') {
                action = () => this.dispatchAction('nextTab');
            } else if (metaOnly && event.shiftKey && (key === ']' || key === '}' || code === 'BracketRight')) {
                action = () => this.dispatchAction('nextTab');
            } else if (metaOnly && event.shiftKey && (key === '[' || key === '{' || code === 'BracketLeft')) {
                action = () => this.dispatchAction('prevTab');
            } else if (metaOnly && !event.shiftKey && key === 'c') {
                action = () => { void this.copy(); };
            } else if (metaOnly && !event.shiftKey && key === 'v') {
                action = () => { void this.paste(); };
            } else if (metaOnly && !event.shiftKey && key === 'k') {
                action = () => this.clear();
            } else if (metaOnly && !event.shiftKey && key === 't') {
                action = () => this.dispatchAction('newTab');
            } else if (metaOnly && !event.shiftKey && key === 'w') {
                action = () => this.dispatchAction('closeTab');
            } else if (metaOnly && !event.shiftKey && key === 'f') {
                action = () => this.dispatchAction('find');
            } else if (metaOnly && !event.shiftKey && key === 'a') {
                action = () => this.selectAll();
            } else if (metaOnly && (key === '=' || key === '+' || code === 'Equal')) {
                action = () => this.dispatchAction('zoomIn');
            } else if (metaOnly && (key === '-' || key === '_' || code === 'Minus')) {
                action = () => this.dispatchAction('zoomOut');
            } else if (metaOnly && (key === '0' || code === 'Digit0')) {
                action = () => this.dispatchAction('zoomReset');
            }
        } else {
            const ctrlOnly = event.ctrlKey && !event.metaKey;
            const ctrlShift = ctrlOnly && event.shiftKey;
            if (key === 'insert' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
                action = () => { void this.paste(); };
            } else if (ctrlOnly && key === 'insert' && !event.shiftKey) {
                action = () => { void this.copy(); };
            } else if (ctrlOnly && !event.shiftKey && key === 'tab') {
                action = () => this.dispatchAction('nextTab');
            } else if (ctrlShift && key === 'tab') {
                action = () => this.dispatchAction('prevTab');
            } else if (ctrlShift && key === 'c') {
                action = () => { void this.copy(); };
            } else if (ctrlOnly && !event.shiftKey && key === 'c') {
                action = this.terminal.hasSelection() ? () => { void this.copy(); } : () => this.interrupt();
            } else if (ctrlOnly && !event.shiftKey && key === 'v') {
                action = () => { void this.paste(); };
            } else if (ctrlShift && key === 'k') {
                action = () => this.clear();
            } else if (ctrlShift && key === 't') {
                action = () => this.dispatchAction('newTab');
            } else if (ctrlShift && key === 'w') {
                action = () => this.dispatchAction('closeTab');
            } else if (ctrlShift && key === 'f') {
                action = () => this.dispatchAction('find');
            } else if (ctrlShift && (key === '=' || key === '+' || code === 'Equal')) {
                action = () => this.dispatchAction('zoomIn');
            } else if (ctrlShift && (key === '-' || key === '_' || code === 'Minus')) {
                action = () => this.dispatchAction('zoomOut');
            } else if (ctrlShift && (key === '0' || code === 'Digit0')) {
                action = () => this.dispatchAction('zoomReset');
            }
        }

        if (!action) {
            return true;
        }
        event.preventDefault();
        if (event.type === 'keydown') {
            action();
        }
        return false;
    }

    private dispatchAction(action: TerminalShortcutAction): void {
        this.callbacks.onAction?.(action);
    }

    private canInput(): boolean {
        return !this.disposed && !this.closing && !this.remotelyClosed && this.ready && this.info.status === 'running';
    }

    private noticePasteUnavailable(): void {
        this.notify(this.info.status === 'exited'
            ? 'This terminal has exited. Create a new terminal to paste.'
            : 'Reconnect a running terminal before pasting.', true);
    }

    private async sendInput(data: string, paste = false): Promise<boolean> {
        if (!this.canInput()) {
            if (paste) {
                this.noticePasteUnavailable();
            } else {
                this.notify(this.info.status === 'exited'
                    ? 'This terminal has exited. Create a new terminal to run commands.'
                    : 'Input was not sent. Reconnect the terminal before typing or pasting.', true);
            }
            return false;
        }
        try {
            await this.service.writeTerminal(this.info.id, data);
            return true;
        } catch {
            this.notify('Input was not sent because the host rejected it. Reconnect and try again.', true);
            return false;
        }
    }

    private async writeClipboardText(text: string): Promise<void> {
        let lastError: unknown;
        if (this.callbacks.writeClipboard) {
            try {
                await this.callbacks.writeClipboard(text);
                return;
            } catch (reason) {
                lastError = reason;
            }
        }
        try {
            if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(text);
                return;
            }
        } catch (reason) {
            lastError = reason;
        }
        if (copyWithTextarea(text)) {
            return;
        }
        throw lastError instanceof Error ? lastError : new Error('clipboard access is unavailable');
    }

    private async readClipboardText(): Promise<string> {
        let lastError: unknown;
        if (this.callbacks.readClipboard) {
            try {
                return await this.callbacks.readClipboard();
            } catch (reason) {
                lastError = reason;
            }
        }
        try {
            if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
                return await navigator.clipboard.readText();
            }
        } catch (reason) {
            lastError = reason;
        }
        if (lastError instanceof Error) {
            throw lastError;
        }
        throw new Error('clipboard access is unavailable');
    }

    private async copyText(text: string, automatic: boolean): Promise<void> {
        try {
            await this.writeClipboardText(text);
            this.lastAutoCopyError = undefined;
            if (!automatic) {
                this.notify('Terminal selection copied.', false);
            }
        } catch (reason) {
            const message = `Cannot copy terminal selection: ${describeError(reason, 'clipboard access is unavailable')}`;
            if (automatic) {
                const key = `${text}\n${message}`;
                if (this.lastAutoCopyError === key) {
                    return;
                }
                this.lastAutoCopyError = key;
            }
            this.notify(message, true);
        }
    }

    async copy(): Promise<void> {
        const text = this.terminal.getSelection();
        if (!text) {
            this.lastAutoCopyError = undefined;
            this.notify('Select terminal text to copy.', true);
            return;
        }
        await this.copyText(text, false);
    }

    async copyLink(target: string): Promise<void> {
        const value = target.trim();
        if (!value) {
            return;
        }
        try {
            await this.writeClipboardText(value);
            this.notify('Link copied.', false);
        } catch (reason) {
            this.notify(`Cannot copy the link: ${describeError(reason, 'clipboard access is unavailable')}`, true);
        }
    }

    private scheduleCopyOnSelection(hasSelection: boolean): void {
        this.cancelCopyOnSelection();
        if (!hasSelection) {
            this.lastAutoCopyError = undefined;
            return;
        }
        if (!this.appearance.copyOnSelection) {
            return;
        }
        this.copyOnSelectionTimer = window.setTimeout(() => {
            this.copyOnSelectionTimer = undefined;
            if (this.disposed || !this.appearance.copyOnSelection) {
                return;
            }
            const text = this.terminal.getSelection();
            if (!text) {
                return;
            }
            void this.copyText(text, true);
        }, COPY_ON_SELECTION_DELAY);
    }

    private cancelCopyOnSelection(): void {
        if (this.copyOnSelectionTimer !== undefined) {
            window.clearTimeout(this.copyOnSelectionTimer);
            this.copyOnSelectionTimer = undefined;
        }
    }

    /** Sends Ctrl+C to the shell, which interrupts the running command. */
    interrupt(): void {
        void this.sendInput('\x03');
    }

    async paste(): Promise<void> {
        if (!this.canInput()) {
            this.noticePasteUnavailable();
            return;
        }
        let text: string;
        try {
            text = await this.readClipboardText();
        } catch (reason) {
            this.notify(`Cannot read the clipboard: ${describeError(reason, 'clipboard access is unavailable')}. Use ${TERMINAL_PASTE_SHORTCUT} or the system paste command.`, true);
            return;
        }
        if (this.disposed) {
            return;
        }
        if (!this.canInput()) {
            this.noticePasteUnavailable();
            return;
        }
        if (!text) {
            return;
        }
        await this.pasteText(text);
    }

    async pasteText(text: string): Promise<void> {
        if (!this.canInput()) {
            this.noticePasteUnavailable();
            return;
        }
        if (!text) {
            return;
        }
        if (text.length > MAX_PASTE_LENGTH) {
            this.notify(`Pasted text is too long. The maximum is ${MAX_PASTE_LENGTH} characters.`, true);
            return;
        }
        const bracketedBeforeConfirm = this.replay.bracketedPaste(this.terminal);
        const hasNewline = /\r|\n/.test(text);
        const needsConfirmation = hasNewline && (
            this.appearance.pasteConfirmation === 'always'
            || (this.appearance.pasteConfirmation === 'multiline' && !bracketedBeforeConfirm)
        );
        if (needsConfirmation) {
            const confirm = this.callbacks.confirmPaste;
            if (!confirm) {
                this.notify('Multi-line paste confirmation is required, but the confirmation dialog is unavailable.', true);
                return;
            }
            const lines = text.split(/\r\n|\r|\n/);
            const request: TerminalPasteConfirmation = {
                text,
                lineCount: lines.length,
                preview: lines.slice(0, 5)
            };
            let confirmed = false;
            try {
                confirmed = await confirm.call(this.callbacks, request);
            } catch (reason) {
                this.notify(`Cannot confirm the paste: ${describeError(reason, 'the confirmation failed')}`, true);
                return;
            }
            if (this.disposed) {
                return;
            }
            if (!confirmed) {
                this.terminal.focus();
                return;
            }
        }
        if (!this.canInput()) {
            this.noticePasteUnavailable();
            return;
        }
        const chunks = pasteChunks(text, this.replay.bracketedPaste(this.terminal));
        for (const chunk of chunks) {
            if (!this.canInput()) {
                this.noticePasteUnavailable();
                return;
            }
            const sent = await this.sendInput(chunk, true);
            if (!sent) {
                return;
            }
        }
        if (!this.disposed) {
            this.terminal.focus();
        }
    }

    clear(): void {
        if (!this.disposed) {
            this.replay.clearAfterWrites(this.terminal, this.offset);
        }
    }

    selectAll(): void {
        if (!this.disposed) {
            this.terminal.selectAll();
        }
    }

    focus(): void {
        if (!this.disposed) {
            this.terminal.focus();
        }
    }

    private cellAt(clientX: number, clientY: number): { column: number; row: number } | undefined {
        const element = this.terminal.element;
        if (!element) {
            return undefined;
        }
        const screen = element.querySelector<HTMLElement>('.xterm-screen') ?? element;
        const rect = screen.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || this.terminal.cols <= 0 || this.terminal.rows <= 0) {
            return undefined;
        }
        const column = Math.max(0, Math.min(this.terminal.cols - 1, Math.floor((clientX - rect.left) / (rect.width / this.terminal.cols))));
        const viewportRow = Math.max(0, Math.min(this.terminal.rows - 1, Math.floor((clientY - rect.top) / (rect.height / this.terminal.rows))));
        return { column, row: this.terminal.buffer.active.viewportY + viewportRow };
    }

    selectWordAt(clientX: number, clientY: number): void {
        if (this.disposed) {
            return;
        }
        const cell = this.cellAt(clientX, clientY);
        if (!cell) {
            return;
        }
        const line = this.terminal.buffer.active.getLine(cell.row);
        if (!line) {
            return;
        }
        const text = line.translateToString(true);
        const index = Math.min(cell.column, text.length - 1);
        if (index < 0 || !WORD_CHARACTER.test(text[index])) {
            return;
        }
        let start = index;
        while (start > 0 && WORD_CHARACTER.test(text[start - 1])) {
            start -= 1;
        }
        let end = index + 1;
        while (end < text.length && WORD_CHARACTER.test(text[end])) {
            end += 1;
        }
        this.terminal.select(start, cell.row, end - start);
    }

    private linksForLine(lineNumber: number): TerminalLineLink[] {
        const line = this.terminal.buffer.active.getLine(lineNumber - 1);
        if (!line) {
            return [];
        }
        const text = line.translateToString(true);
        if (!text) {
            return [];
        }
        const links: TerminalLineLink[] = [];
        const urlRanges: Array<{ start: number; end: number }> = [];
        LINK_URL.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = LINK_URL.exec(text)) !== null) {
            const raw = match[0];
            const trimmed = raw.replace(LINK_TRAILING_PUNCTUATION, '');
            if (!trimmed) {
                continue;
            }
            const start = match.index;
            const end = start + trimmed.length;
            urlRanges.push({ start, end });
            links.push({ start, end, text: trimmed });
        }
        for (const token of fileLinkTokens(text)) {
            if (urlRanges.some(range => token.start < range.end && token.end > range.start)) {
                continue;
            }
            links.push({ start: token.start, end: token.end, text: token.input });
        }
        links.sort((left, right) => left.start - right.start);
        return links;
    }

    linkAt(clientX: number, clientY: number): string | undefined {
        if (this.disposed) {
            return undefined;
        }
        const cell = this.cellAt(clientX, clientY);
        if (!cell) {
            return undefined;
        }
        const link = this.linksForLine(cell.row + 1).find(entry => cell.column >= entry.start && cell.column < entry.end);
        return link?.text;
    }

    async openLink(target: string): Promise<void> {
        const value = target.trim();
        if (!value) {
            return;
        }
        if (/^https?:\/\//i.test(value)) {
            try {
                await this.service.openExternal(value);
            } catch (reason) {
                this.notify(`Cannot open link ${value}: ${describeError(reason, 'the browser could not be opened')}`, true);
            }
            return;
        }
        if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
            this.notify(`Cannot open link ${value}: the link scheme is not supported.`, true);
            return;
        }
        try {
            const result = await this.service.resolveFileLinks([value]);
            const resolved = result.links[0];
            if (!resolved) {
                this.notify(`Cannot resolve the file link ${value}.`, true);
                return;
            }
            const path = resolved.absolutePath ?? resolved.path;
            if (!this.callbacks.openFile) {
                this.notify('Cannot open the file link because the editor is unavailable.', true);
                return;
            }
            await this.callbacks.openFile(path);
        } catch (reason) {
            this.notify(`Cannot open the file link ${value}: ${describeError(reason, 'the file could not be opened')}`, true);
        }
    }

    private scrollBufferRowIntoView(row: number): void {
        const buffer = this.terminal.buffer.active;
        const viewport = buffer.viewportY;
        const rows = this.terminal.rows;
        if (row < viewport) {
            this.terminal.scrollToLine(row);
        } else if (row >= viewport + rows) {
            this.terminal.scrollToLine(Math.max(0, row - rows + 1));
        }
    }

    findNext(query: string, backward = false): boolean {
        if (!query || this.disposed) {
            return false;
        }
        const needle = query.toLowerCase();
        const buffer = this.terminal.buffer.active;
        const lineCount = buffer.length;
        if (lineCount <= 0) {
            return false;
        }
        if (!this.search || this.search.query !== query) {
            const position = this.terminal.getSelectionPosition();
            if (position) {
                this.search = {
                    query,
                    row: backward ? position.end.y : position.start.y,
                    column: backward ? position.end.x : position.start.x
                };
            } else {
                this.search = backward
                    ? { query, row: Math.min(lineCount - 1, buffer.viewportY + this.terminal.rows - 1), column: this.terminal.cols }
                    : { query, row: buffer.viewportY, column: 0 };
            }
        }
        const startRow = Math.max(0, Math.min(lineCount - 1, this.search.row));
        for (let step = 0; step < lineCount; step += 1) {
            const row = backward
                ? (startRow - step + lineCount * 2) % lineCount
                : (startRow + step) % lineCount;
            const line = buffer.getLine(row);
            if (!line) {
                continue;
            }
            const text = line.translateToString(true).toLowerCase();
            let index = -1;
            if (backward) {
                const to = step === 0 ? Math.max(0, Math.min(text.length, this.search.column)) : text.length;
                index = text.slice(0, to).lastIndexOf(needle);
            } else {
                const from = step === 0 ? Math.max(0, Math.min(text.length, this.search.column)) : 0;
                index = text.indexOf(needle, from);
            }
            if (index >= 0) {
                this.terminal.select(index, row, query.length);
                this.scrollBufferRowIntoView(row);
                this.search = backward
                    ? { query, row, column: index }
                    : { query, row, column: index + query.length };
                return true;
            }
        }
        return false;
    }

    clearSearch(): void {
        this.search = undefined;
    }

    setActive(active: boolean): void {
        if (this.disposed) return;
        this.active = active;
        this.replay.setActive(active);
        if (active) {
            activeClient = this;
            if (!this.renderer) this.mountRenderer();
            this.refreshTheme(this.themeType);
            if (!this.ready) this.fit();
            this.scheduleFit();
            if (document.activeElement === document.body) {
                this.terminal.focus();
            }
        } else {
            if (activeClient === this) {
                activeClient = undefined;
            }
            this.renderer?.blur();
        }
    }

    setAppearance(appearance: TerminalAppearance): void {
        const normalized = normalizeAppearance(appearance);
        const previous = this.appearance;
        this.appearance = normalized;
        if (!this.renderer) return;
        const fontSize = effectiveFontSize(normalized.fontSize, normalized.zoom);
        if (this.terminal.options.fontFamily !== normalized.fontFamily || this.terminal.options.fontSize !== fontSize) {
            this.terminal.options.fontFamily = normalized.fontFamily;
            this.terminal.options.fontSize = fontSize;
            this.scheduleFit();
        }
        if (!previous.copyOnSelection && normalized.copyOnSelection && this.terminal.hasSelection()) {
            this.scheduleCopyOnSelection(true);
        } else if (previous.copyOnSelection && !normalized.copyOnSelection) {
            this.cancelCopyOnSelection();
        }
    }

    setClosing(closing: boolean): void {
        this.closing = closing;
    }

    setTitle(title: string): void {
        this.info = { ...this.info, title };
        this.renderer?.textarea?.setAttribute('aria-label', `Terminal input: ${title}`);
    }

    /** Hands a pushed frame to the pane when it belongs to this terminal. */
    handleFrame(frame: AgentsFrame): void {
        if (frame.type !== 'terminal' || frame.terminalId !== this.info.id || this.disposed) {
            return;
        }
        if (frame.event === 'data') {
            this.receive(frame.data, frame.offset);
        } else if (frame.event === 'exit') {
            this.info = { ...this.info, status: 'exited', exitCode: frame.exitCode };
            this.callbacks.onInfo(this.info);
            this.updateState({ connection: 'exited', message: '' });
        } else if (frame.event === 'closed') {
            this.remotelyClosed = true;
            this.ready = false;
            this.updateState({ connection: 'closed', message: 'This terminal was closed.' });
            if (!this.closing) {
                this.callbacks.onClosed();
            }
        }
    }

    private scheduleFit(): void {
        if (this.disposed || !this.active || this.fitFrame !== undefined) {
            return;
        }
        this.fitFrame = window.requestAnimationFrame(() => {
            this.fitFrame = undefined;
            this.fit();
        });
    }

    fit(): void {
        if (this.disposed || !this.active || !this.host.isConnected || this.host.clientWidth < 30 || this.host.clientHeight < 30 || !this.host.getClientRects().length) {
            return;
        }
        if (!this.fitAddon || this.replay.pending) return;
        const dimensions = this.fitAddon.proposeDimensions();
        if (!dimensions || !Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows) || dimensions.cols < 2 || dimensions.rows < 1) {
            return;
        }
        const buffer = this.terminal.buffer.active;
        const viewport = buffer.viewportY;
        const atBottom = viewport >= buffer.baseY;
        if (this.terminal.cols !== dimensions.cols || this.terminal.rows !== dimensions.rows) {
            this.replay.resized();
            this.fitAddon.fit();
            if (atBottom) {
                this.terminal.scrollToBottom();
            } else {
                this.terminal.scrollToLine(viewport);
            }
        }
        const size = `${this.terminal.cols}:${this.terminal.rows}`;
        if (this.canInput() && size !== this.lastSize) {
            this.lastSize = size;
            void this.service.resizeTerminal(this.info.id, this.terminal.cols, this.terminal.rows).then(info => {
                if (!this.disposed) {
                    this.info = info;
                }
            }, () => undefined);
        }
    }

    private receive(data: string, offset: number, historyStart?: number): void {
        const start = offset - data.length;
        if (start > this.offset) {
            if (historyStart !== start || !Number.isSafeInteger(historyStart) || historyStart < 0 || !Number.isSafeInteger(offset)) {
                this.updateState({ message: 'Output connection interrupted. Recovering terminal history.' });
                this.retry();
                return;
            }
            this.offset = historyStart;
            // Queue CAN and SGR reset after pending writes so an unfinished escape cannot hide the notice.
            const terminal = this.terminal;
            this.replay?.dispose();
            terminal.write('\x18\x1b[0m\r\n[Earlier terminal output is no longer available.]\r\n');
        }
        if (offset <= this.offset) {
            return;
        }
        const chunk = data.slice(Math.max(0, this.offset - start));
        if (!this.replay?.defer(chunk, () => this.mountRenderer())) {
            this.terminal.write(chunk, () => this.updateMouseReporting());
        }
        this.offset = offset;
    }

    /** Replays the host output after the last received offset. */
    retry(): void {
        if (this.disposed || this.closing || this.remotelyClosed) {
            return;
        }
        this.attach();
    }

    private attach(): void {
        this.updateState({ connection: 'connecting' });
        void this.service.attachTerminal(this.info.id, this.offset).then(snapshot => {
            if (this.disposed) {
                return;
            }
            this.info = snapshot.terminal;
            this.receive(snapshot.data, snapshot.offset, snapshot.historyStart);
            this.ready = true;
            this.callbacks.onInfo(this.info);
            this.updateState({ connection: this.info.status === 'exited' ? 'exited' : 'connected', message: '' });
            this.scheduleFit();
        }, reason => {
            if (this.disposed) {
                return;
            }
            this.ready = false;
            this.updateState({ connection: 'disconnected', message: reason instanceof Error ? reason.message : 'The terminal could not be opened.' });
        });
    }

    dispose(): void {
        this.disposed = true;
        if (activeClient === this) {
            activeClient = undefined;
        }
        this.replay.dispose();
        this.releaseRenderer();
    }
}

/** Wraps the clipboard write in a temporary textarea when the async clipboard API is unavailable. */
function copyWithTextarea(text: string): boolean {
    if (typeof document === 'undefined') {
        return false;
    }
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.width = '1px';
    textarea.style.height = '1px';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    try {
        textarea.select();
        return document.execCommand('copy');
    } catch {
        return false;
    } finally {
        textarea.remove();
        if (previous?.isConnected) {
            previous.focus({ preventScroll: true });
        }
    }
}

/** Splits pasted text into chunks, keeping bracketed paste markers at the first and last chunk. */
function pasteChunks(text: string, bracketed: boolean): string[] {
    const chunks: string[] = [];
    for (let offset = 0; offset < text.length; offset += PASTE_CHUNK_SIZE) {
        chunks.push(text.slice(offset, offset + PASTE_CHUNK_SIZE));
    }
    if (chunks.length === 0) {
        chunks.push('');
    }
    if (bracketed) {
        chunks[0] = BRACKETED_PASTE_START + chunks[0];
        chunks[chunks.length - 1] = chunks[chunks.length - 1] + BRACKETED_PASTE_END;
    }
    return chunks;
}
