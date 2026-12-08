import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerminal } from '@xterm/xterm';
import type { AgentsFrame, AgentsService } from '../../common/agents-api';
import type { TerminalInfo } from '../../common/agent-terminals';

import type { TerminalAppearance } from './terminal-appearance';

export type TerminalConnection = 'connecting' | 'connected' | 'disconnected' | 'exited' | 'closed';

export interface TerminalClientState {
    connection: TerminalConnection;
    hasSelection: boolean;
    message: string;
}

interface TerminalClientCallbacks {
    onState(state: TerminalClientState): void;
    onInfo(info: TerminalInfo): void;
    onClosed(): void;
    onNotice(message: string, error: boolean): void;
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

/** Live panes; the desktop shell looks up the pane whose xterm input owns the focus. */
const liveClients = new Set<TerminalClient>();

/**
 * Returns the pane whose xterm input owns the focus.
 *
 * The Theia keybinding registry handles `ctrlcmd+c` in the capture phase, so xterm never receives
 * the key stroke. The desktop shell routes the copy command back into the focused pane.
 */
export function focusedTerminalClient(): TerminalClient | undefined {
    const active = document.activeElement;
    for (const client of liveClients) {
        if (active && client.terminal.textarea === active) {
            return client;
        }
    }
    return undefined;
}

/**
 * xterm pane connected to one host terminal.
 *
 * Output arrives as `terminal` frames pushed by the host; input, resizing and the initial
 * replay use the agents RPC. Offsets are UTF-16 lengths, so a pane that misses frames can
 * reattach and receive only the missing suffix.
 */
export class TerminalClient {
    readonly terminal: XTerminal;
    private readonly fitAddon = new FitAddon();
    private readonly disposers: Array<() => void> = [];
    private offset = 0;
    private ready = false;
    private disposed = false;
    private closing = false;
    private remotelyClosed = false;
    private active = false;
    private composing = false;
    private lastSize = '';
    private fitFrame: number | undefined;
    private state: TerminalClientState = { connection: 'connecting', hasSelection: false, message: '' };

    constructor(
        private readonly host: HTMLDivElement,
        private readonly service: AgentsService,
        private info: TerminalInfo,
        appearance: TerminalAppearance,
        private themeType: 'light' | 'dark',
        private readonly callbacks: TerminalClientCallbacks
    ) {
        this.terminal = new XTerminal({
            cols: info.cols,
            rows: info.rows,
            cursorBlink: true,
            fontFamily: appearance.fontFamily,
            fontSize: appearance.fontSize,
            lineHeight: 1.35,
            scrollback: 100000,
            allowTransparency: true,
            theme: this.theme()
        });
        this.terminal.loadAddon(this.fitAddon);
        this.terminal.open(host);
        this.terminal.textarea?.setAttribute('aria-label', `Terminal input: ${info.title}`);
        this.terminal.attachCustomKeyEventHandler(event => this.handleKey(event));

        const input = this.terminal.onData(data => this.sendInput(data));
        const selection = this.terminal.onSelectionChange(() => this.updateState({ hasSelection: this.terminal.hasSelection() }));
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
            () => observer.disconnect(),
            () => host.removeEventListener('compositionstart', beginComposition, true),
            () => host.removeEventListener('compositionend', endComposition, true),
            () => document.fonts.removeEventListener('loadingdone', fontsLoaded)
        );
        liveClients.add(this);
        this.disposers.push(() => liveClients.delete(this));
        queueMicrotask(() => this.attach());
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
        this.terminal.options.theme = this.theme();
    }

    private updateState(update: Partial<TerminalClientState>): void {
        if (this.disposed) {
            return;
        }
        this.state = { ...this.state, ...update };
        this.callbacks.onState(this.state);
    }

    private handleKey(event: KeyboardEvent): boolean {
        if (this.composing || event.isComposing || event.keyCode === 229) {
            return true;
        }
        const key = event.key.toLowerCase();
        const copy = key === 'c' && !event.altKey && ((event.ctrlKey && event.shiftKey && !event.metaKey) || (event.metaKey && !event.ctrlKey));
        if (copy) {
            event.preventDefault();
            if (event.type === 'keydown') {
                void this.copy();
            }
            return false;
        }
        return true;
    }

    private canInput(): boolean {
        return !this.disposed && !this.closing && !this.remotelyClosed && this.ready && this.info.status === 'running';
    }

    private sendInput(data: string): void {
        if (!this.canInput()) {
            this.callbacks.onNotice(this.info.status === 'exited'
                ? 'This terminal has exited. Create a new terminal to run commands.'
                : 'Input was not sent. Reconnect the terminal before typing or pasting.', true);
            return;
        }
        void this.service.writeTerminal(this.info.id, data).catch(() => {
            if (!this.disposed) {
                this.callbacks.onNotice('Input was not sent because the host rejected it. Reconnect and try again.', true);
            }
        });
    }

    async copy(): Promise<void> {
        const text = this.terminal.getSelection();
        if (!text) {
            this.callbacks.onNotice('Select terminal text to copy.', true);
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            if (!this.disposed) {
                this.callbacks.onNotice('Terminal selection copied.', false);
            }
        } catch (reason) {
            if (!this.disposed) {
                this.callbacks.onNotice(`Cannot copy terminal selection: ${reason instanceof Error ? reason.message : 'clipboard access is unavailable'}`, true);
            }
        }
    }

    /** Sends Ctrl+C to the shell, which interrupts the running command. */
    interrupt(): void {
        this.sendInput('\x03');
    }

    async paste(): Promise<void> {
        if (!this.canInput()) {
            this.callbacks.onNotice('Reconnect a running terminal before pasting.', true);
            return;
        }
        try {
            const text = await navigator.clipboard.readText();
            if (this.disposed || !text) {
                return;
            }
            this.terminal.paste(text);
            this.terminal.focus();
        } catch (reason) {
            if (!this.disposed) {
                this.callbacks.onNotice(`Cannot read the clipboard: ${reason instanceof Error ? reason.message : 'clipboard access is unavailable'}.`, true);
            }
        }
    }

    setActive(active: boolean): void {
        this.active = active;
        if (active) {
            this.refreshTheme(this.themeType);
            this.scheduleFit();
            if (document.activeElement === document.body) {
                this.terminal.focus();
            }
        } else {
            this.terminal.blur();
        }
    }

    setAppearance(appearance: TerminalAppearance): void {
        if (this.terminal.options.fontFamily === appearance.fontFamily && this.terminal.options.fontSize === appearance.fontSize) {
            return;
        }
        this.terminal.options.fontFamily = appearance.fontFamily;
        this.terminal.options.fontSize = appearance.fontSize;
        this.scheduleFit();
    }

    setClosing(closing: boolean): void {
        this.closing = closing;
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
        const dimensions = this.fitAddon.proposeDimensions();
        if (!dimensions || !Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows) || dimensions.cols < 2 || dimensions.rows < 1) {
            return;
        }
        const buffer = this.terminal.buffer.active;
        const viewport = buffer.viewportY;
        const atBottom = viewport >= buffer.baseY;
        if (this.terminal.cols !== dimensions.cols || this.terminal.rows !== dimensions.rows) {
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

    private receive(data: string, offset: number): void {
        const start = offset - data.length;
        if (start > this.offset) {
            this.updateState({ message: 'Output connection interrupted. Recovering terminal history.' });
            this.retry();
            return;
        }
        if (offset <= this.offset) {
            return;
        }
        this.terminal.write(data.slice(Math.max(0, this.offset - start)));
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
            this.receive(snapshot.data, snapshot.offset);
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
        if (this.fitFrame !== undefined) {
            window.cancelAnimationFrame(this.fitFrame);
        }
        for (const dispose of this.disposers) {
            dispose();
        }
        this.terminal.dispose();
    }
}
