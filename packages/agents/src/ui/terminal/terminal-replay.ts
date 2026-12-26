import type { Terminal } from '@xterm/xterm';

export const TERMINAL_SCROLLBACK_LINES = 5000;
const MAX_REPLAY_UNITS = 1024 * 1024;
const IDLE_MS = 30_000;

// A replay must never send a second device reply to the shell. Only accept complete,
// display sequences, shell markers, and the bracketed-paste switch tracked below.
// Interactive modes, device queries and split escape sequences keep the original xterm.
const passiveOutput = /^(?:[^\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]|\x1b\[(?:[\d;:]*[ABCDEFGHJKSTXdfm]|\?(?:25|2004)[hl])|\x1b\](?:[012]|133|633);[^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\))*$/u;

/**
 * Preserve the transport and absolute offset while an idle pane has no renderer. Keep a
 * complete replay or none: dropping a prefix can lose mode changes and earlier output.
 * Once a pane is ineligible it uses ordinary bounded xterm scrollback exclusively.
 */
export class TerminalReplay {
    private chunks: string[] = [];
    private batch: string[] = [];
    private units = 0;
    private timer?: number;
    private eligible = true;
    private size?: { cols: number; rows: number };
    private restoring = false;
    private bracketed = false;
    private clearOffset?: number;

    constructor(private readonly release: () => void, private readonly current: () => Terminal | undefined) {}

    setActive(active: boolean): void {
        this.cancel();
        if (!active && this.eligible && this.current()) {
            this.timer = window.setTimeout(() => {
                this.timer = undefined;
                const terminal = this.current();
                if (!terminal || this.restoring || terminal.hasSelection() || terminal.textarea === document.activeElement) return;
                const buffer = terminal.buffer.active;
                if (buffer.type !== 'normal' || buffer.viewportY !== buffer.baseY || terminal.modes.mouseTrackingMode !== 'none') return;
                this.size = { cols: terminal.cols, rows: terminal.rows };
                this.release();
            }, IDLE_MS);
        }
    }

    private cancel(): void {
        if (this.timer !== undefined) window.clearTimeout(this.timer);
        this.timer = undefined;
    }

    /** True means the caller can skip the write: empty frame or queued for the next mount. */
    defer(data: string, wake: () => void): boolean {
        if (!data) return true;
        if (!this.eligible) return false;
        if (data.length > MAX_REPLAY_UNITS - this.units || !passiveOutput.test(data)) {
            if (!this.current()) wake();
            this.dispose();
            return false;
        }
        if (data.includes('\x1b[?2004')) {
            this.bracketed = data.lastIndexOf('\x1b[?2004h') > data.lastIndexOf('\x1b[?2004l');
        }
        this.units += data.length;
        // Merge small writes once per batch, without copying the growing prefix each time.
        this.batch.push(data);
        if (this.batch.length === 512) {
            this.chunks.push(this.batch.join(''));
            this.batch = [];
        }
        return !this.current();
    }

    dimensions(fallback: { cols: number; rows: number }): { cols: number; rows: number } {
        return this.size ?? fallback;
    }

    resume(terminal: Terminal, fit: () => void): void {
        this.size = undefined;
        if (!this.units) return;
        this.restoring = true;
        const text = this.chunks.concat(this.batch).join('');
        this.chunks = [text];
        this.batch = [];
        terminal.write(text, () => {
            this.restoring = false;
            fit();
        });
    }

    get pending(): boolean { return this.restoring; }

    // A paste can arrive between mounting the input and xterm parsing its first write.
    bracketedPaste(terminal: Terminal): boolean {
        return this.restoring ? this.bracketed : terminal.modes.bracketedPasteMode;
    }

    /** Drop the replay immediately. Order clear after already submitted writes and before
     * subsequent output using xterm's own write callbacks. Coalesce repeats at the same offset. */
    clearAfterWrites(terminal: Terminal, offset: number): void {
        if (this.clearOffset === offset) return;
        this.dispose();
        this.clearOffset = offset;
        terminal.write('', () => {
            if (this.clearOffset === offset) this.clearOffset = undefined;
            if (this.current() === terminal) terminal.clear();
        });
    }

    /** Replaying at a new size can change wrapping and scrollback. Keep this pane live. */
    resized(): void {
        if (this.units) this.dispose();
    }

    dispose(): void {
        this.cancel();
        this.eligible = false;
        this.units = 0;
        this.chunks = [];
        this.batch = [];
        this.size = undefined;
    }
}
