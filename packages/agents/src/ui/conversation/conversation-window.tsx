import * as React from 'react';
import { flushSync } from 'react-dom';
import type { ConversationSegment } from './conversation-segments';
import { conversationViewStateCapacity } from './conversation-view-state';

const minimumTurns = 24;
const overscan = 4;
const initialCount = 12;
const estimatedHeight = 320;
const heightCapacity = 256;

export interface ConversationTurn {
    key: string;
    segments: ConversationSegment[];
}

/** Keep pairing and segmentation global. A steering card, warning or tool group belongs to its reply. */
export function conversationTurns(segments: ConversationSegment[]): ConversationTurn[] {
    const turns: ConversationTurn[] = [];
    const keys = new Set<string>();
    for (const segment of segments) {
        const message = segment.type === 'message' ? segment.message : segment.type === 'collapsed' ? segment.messages[0] : undefined;
        if (!turns.length || (message?.role === 'user' && !message.steering && !message.instructions)) {
            const identity = message?.entryId || message?.messageId;
            const key = identity && !keys.has(identity) ? identity : `segment:${segment.key}`;
            keys.add(key);
            turns.push({ key, segments: [] });
        }
        turns[turns.length - 1].segments.push(segment);
    }
    return turns;
}

interface Position {
    key: string;
    offset: number;
}

// A pixel offset alone points at a different turn once old measurements have been discarded.
// Retain one logical position per recent view, without retaining any DOM or message objects.
const positions = new Map<string, Position>();

export function rememberTurnPosition(sessionId: string, anchor: Element, viewportTop: number): void {
    const row = anchor.closest<HTMLElement>('[data-turn-key]');
    positions.delete(sessionId);
    if (!row?.dataset.turnKey) return;
    positions.set(sessionId, { key: row.dataset.turnKey, offset: row.getBoundingClientRect().top - viewportTop });
    if (positions.size > conversationViewStateCapacity) positions.delete(positions.keys().next().value!);
}

export function restoredTurnTop(sessionId: string, transcript: HTMLElement): number | undefined {
    const position = positions.get(sessionId);
    if (!position) return undefined;
    const row = Array.from(transcript.querySelectorAll<HTMLElement>('[data-turn-key]')).find(item => item.dataset.turnKey === position.key);
    return row && transcript.scrollTop + row.getBoundingClientRect().top - transcript.getBoundingClientRect().top - position.offset;
}

interface WindowProps {
    sessionId: string;
    turns: ConversationTurn[];
    reveal: boolean;
    restore?: number;
    onChange: (transcript: HTMLDivElement) => void;
    children: (segment: ConversationSegment, index: number) => React.ReactNode;
}

interface WindowState {
    keys: string[];
    full: boolean;
    heights: Map<string, number>;
}

function initialWindow(props: WindowProps): WindowState {
    const saved = props.restore ? positions.get(props.sessionId) : undefined;
    const index = saved ? props.turns.findIndex(turn => turn.key === saved.key) : -1;
    const center = index >= 0 ? index : props.restore === undefined ? props.turns.length : Math.floor(props.restore / estimatedHeight);
    const start = Math.max(0, Math.min(props.turns.length - initialCount, center - overscan));
    return { keys: props.turns.slice(start, start + initialCount).map(turn => turn.key), heights: new Map(), full: false };
}

// These controls own local React state. Other disclosures already live in ConversationView.
const interactive = '.arkcode-agents-question-card.pending, .arkcode-agents-user-message-image[aria-expanded="true"], .arkcode-agents-reference-card-toggle[aria-expanded="true"]';

/**
 * Render a single spacer per omitted range, including gaps around pinned interactions. Use the
 * committed DOM to locate variable-height turns and the estimates only inside a spacer. Taking a
 * snapshot before React mutates the DOM also covers scrollbar jumps and leaving full-history find.
 */
export class ConversationWindow extends React.Component<WindowProps, WindowState, Position | null> {
    state = initialWindow(this.props);
    private readonly list = React.createRef<HTMLDivElement>();
    private transcript?: HTMLDivElement;
    private resize?: ResizeObserver;
    private intersection?: IntersectionObserver;
    private frame?: number;

    // Leave full history through refresh(), which measures the newly visible range before pruning.
    static getDerivedStateFromProps(props: WindowProps, state: WindowState): Partial<WindowState> | null {
        return !state.full && (props.reveal || props.turns.length < minimumTurns) ? { full: true } : null;
    }

    componentDidMount(): void {
        const list = this.list.current!;
        const transcript = list.closest<HTMLDivElement>('.arkcode-agents-transcript');
        if (!transcript) return;
        this.transcript = transcript;
        transcript.addEventListener('scroll', this.schedule, { passive: true });
        transcript.ownerDocument.addEventListener('keydown', this.selectAll, true);
        transcript.addEventListener('focusout', this.schedule);
        transcript.ownerDocument.addEventListener('selectionchange', this.schedule);
        window.addEventListener('resize', this.schedule);
        if (typeof ResizeObserver !== 'undefined') {
            this.resize = new ResizeObserver(this.schedule);
            this.resize.observe(transcript);
            this.resize.observe(list);
        }
        // An adjacent panel can move a gap into view without a scroll event or list resize.
        if (typeof IntersectionObserver !== 'undefined') {
            this.intersection = new IntersectionObserver(entries => {
                if (entries.some(entry => entry.isIntersecting)) this.schedule();
            }, { root: transcript });
            this.observeGaps();
        }
        this.schedule();
    }

    private observeGaps(): void {
        if (!this.intersection) return;
        this.intersection.disconnect();
        for (const gap of this.list.current!.querySelectorAll(':scope > [data-end]')) this.intersection.observe(gap);
    }

    componentWillUnmount(): void {
        this.resize?.disconnect();
        this.intersection?.disconnect();
        this.transcript?.removeEventListener('scroll', this.schedule);
        this.transcript?.ownerDocument.removeEventListener('keydown', this.selectAll, true);
        this.transcript?.removeEventListener('focusout', this.schedule);
        this.transcript?.ownerDocument.removeEventListener('selectionchange', this.schedule);
        window.removeEventListener('resize', this.schedule);
        this.transcript = undefined;
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.frame = undefined;
    }

    private readonly selectAll = (event: KeyboardEvent): void => {
        if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'a' || this.state.full) return;
        if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable]')) return;
        const transcript = this.transcript!;
        if (!transcript.contains(event.target as Node) && !transcript.contains(transcript.ownerDocument.getSelection()?.anchorNode ?? null)) return;
        // Native Select All examines the DOM immediately after the keyboard event.
        flushSync(() => this.setState({ full: true }));
    };

    private readonly schedule = (): void => {
        if (!this.transcript || this.frame !== undefined) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = undefined;
            this.refresh();
        });
    };

    /** Locate a point within either a rendered turn or an aggregate spacer in the committed list. */
    private locate(y: number, turns: ConversationTurn[], heights: Map<string, number>): { index: number; offset: number } {
        for (const child of this.list.current!.children) {
            const rect = child.getBoundingClientRect();
            if (rect.bottom <= y) continue;
            const { start, end } = (child as HTMLElement).dataset;
            let index = Number(start);
            let offset = rect.top - y;
            const limit = end === undefined ? index + 1 : Number(end);
            while (index + 1 < limit) {
                const height = heights.get(turns[index].key) ?? estimatedHeight;
                if (offset + height > 0) break;
                offset += height;
                index++;
            }
            return { index, offset };
        }
        return { index: turns.length - 1, offset: 0 };
    }

    private refresh(): void {
        const transcript = this.transcript;
        const { turns, reveal } = this.props;
        if (!transcript || !transcript.clientHeight || turns.length < minimumTurns) return;
        const list = this.list.current!;
        const doc = transcript.ownerDocument;
        const selection = doc.getSelection();
        // Keep a native selection and its complete contents alive through drag, keyboard and copy.
        if (reveal || (selection && !selection.isCollapsed && selection.containsNode(list, true))) {
            if (!this.state.full) this.setState({ full: true });
            return;
        }
        const top = transcript.getBoundingClientRect().top;
        const first = this.locate(top, turns, this.state.heights).index;
        const last = this.locate(top + transcript.clientHeight, turns, this.state.heights).index;
        const keys = turns.slice(Math.max(0, first - overscan), last + overscan + 1).map(turn => turn.key);
        const rows = list.querySelectorAll<HTMLElement>('[data-turn-key]');
        for (const row of rows) {
            const key = row.dataset.turnKey!;
            if (!keys.includes(key) && (row.contains(doc.activeElement) || row.querySelector(interactive))) keys.push(key);
        }
        if (!this.state.full && keys.length === this.state.keys.length && keys.every((key, i) => this.state.keys[i] === key)) return;
        const heights = new Map(this.state.heights);
        for (const row of rows) {
            const height = row.getBoundingClientRect().height;
            if (height <= 0) continue;
            const key = row.dataset.turnKey!;
            heights.delete(key);
            heights.set(key, height);
            if (heights.size > heightCapacity) heights.delete(heights.keys().next().value!);
        }
        this.setState({ full: false, keys, heights });
    }

    getSnapshotBeforeUpdate(previous: WindowProps, state: WindowState): Position | null {
        const transcript = this.transcript;
        if (!transcript || !previous.turns.length || (state === this.state && previous.reveal === this.props.reveal)) return null;
        const top = transcript.getBoundingClientRect().top;
        if (this.list.current!.getBoundingClientRect().bottom <= top) return null;
        const { index, offset } = this.locate(top, previous.turns, state.heights);
        return { key: previous.turns[index].key, offset };
    }

    componentDidUpdate(previous: WindowProps, state: WindowState, anchor?: Position | null): void {
        const transcript = this.transcript;
        if (state !== this.state || previous.turns.length !== this.props.turns.length) this.observeGaps();
        if (transcript && (state !== this.state || previous.reveal !== this.props.reveal)) {
            if (anchor) {
                const rows = this.list.current!.querySelectorAll<HTMLElement>('[data-turn-key]');
                const row = Array.from(rows).find(item => item.dataset.turnKey === anchor.key);
                if (row) {
                    const offset = Math.max(anchor.offset, 1 - row.getBoundingClientRect().height);
                    const delta = row.getBoundingClientRect().top - transcript.getBoundingClientRect().top - offset;
                    if (Math.abs(delta) > 0.5) transcript.scrollTop += delta;
                }
            }
            this.props.onChange(transcript);
        }
        this.schedule();
    }

    render(): React.ReactNode {
        const { turns, children } = this.props;
        const { keys, heights, full } = this.state;
        const mounted = new Set(keys);
        const nodes: React.ReactNode[] = [];
        let gap = 0;
        let start = 0;
        turns.forEach((turn, index) => {
            // Keep the live turn and its predecessor through a send so run completion effects fire.
            if (!full && index < turns.length - 2 && !mounted.has(turn.key)) {
                if (!gap) start = index;
                gap += heights.get(turn.key) ?? estimatedHeight;
                return;
            }
            if (gap) {
                nodes.push(<div key={`gap:${start}`} data-start={start} data-end={index} aria-hidden="true" style={{ height: gap }} />);
                gap = 0;
            }
            nodes.push(<div key={`turn:${turn.key}`} data-turn-key={turn.key} data-start={index} style={{ display: 'flow-root' }}>
                {turn.segments.map(children)}
            </div>);
        });
        return <div ref={this.list} data-conversation-window="">{nodes}</div>;
    }
}
