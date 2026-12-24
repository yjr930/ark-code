/** Terminal types shared by the agents host, the RPC bridge and the interface layer. */

/** Dimensions requested by the client; missing values fall back to the host defaults. */
export interface TerminalDimensions {
    cols?: number;
    rows?: number;
}

export type TerminalStatus = 'running' | 'exited';

export interface TerminalInfo {
    id: string;
    title: string;
    createdAt: string;
    status: TerminalStatus;
    exitCode?: number;
    shell: string;
    cols: number;
    rows: number;
}

/** Buffered output for a client that attaches, or reattaches, to a terminal. */
export interface TerminalSnapshot {
    terminal: TerminalInfo;
    data: string;
    offset: number;
    /** Absolute UTF-16 offset of the first replayed code unit, present only when truncation skipped requested output. */
    historyStart?: number;
}
