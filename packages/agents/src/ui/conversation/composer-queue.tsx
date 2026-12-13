import * as React from '@theia/core/shared/react';
import type { QueuedMessage } from '../../common/agents-types';
import { AgentsIcon } from '../icons';

/**
 * A message the composer sent while the session was running. It appears before the authoritative
 * queue frame arrives, and goes away when that frame carries the matching text.
 */
export interface PendingQueuedMessage {
    id: string;
    /** Line shown in the row. */
    text: string;
    /** Text that identifies the matching authoritative queue item. */
    matchText: string;
    /** Number of authoritative items with this text that must exist before the row goes away. */
    expectedMatchCount: number;
    /** Time the composer created the row, so a user message appears only once it can be the answer. */
    createdAt: number;
    status: 'scheduling' | 'failed';
    error?: string;
}

/** Compare queued text the way the Web UI does, ignoring line-ending and trailing-space noise. */
export function normalizeQueuedText(text: string): string {
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

/**
 * A queue item matches a sent prompt when the text is equal, or when the service appended its
 * attachment summary to the same text. Both sides are normalized first.
 */
export function queuedTextMatches(queuedText: string, matchText: string): boolean {
    const queued = normalizeQueuedText(queuedText);
    const expected = normalizeQueuedText(matchText);
    if (!expected) return false;
    return queued === expected || queued.startsWith(`${expected}\n\nAttached files:\n`);
}

export interface ComposerQueueProps {
    queue: readonly QueuedMessage[];
    /** Placeholders of prompts that are still on their way into the queue. */
    pending?: readonly PendingQueuedMessage[];
    busy: boolean;
    onMove: (item: QueuedMessage, direction: 'up' | 'down') => void;
    onToggleMode: (item: QueuedMessage) => void;
    onTake: (item: QueuedMessage) => void;
    onMergeFollowUps: () => void;
    onDismissPending?: (id: string) => void;
}

/** Steering and follow-up queue shown above the composer. */
export function ComposerQueue(props: ComposerQueueProps): React.ReactElement | null {
    const { queue, pending = [], busy } = props;
    const followUps = queue.filter(item => item.mode === 'followUp');
    if (queue.length === 0 && pending.length === 0) return null;
    return <div className="arkcode-agents-message-queue">
        <div className="arkcode-agents-queue-title">
            <div><strong>Queue</strong><span>Steering runs before follow-up</span></div>
            <button type="button" className="arkcode-agents-queue-merge" disabled={busy || followUps.length < 2} onClick={props.onMergeFollowUps}>Merge follow-ups</button>
        </div>
        {queue.map(item => {
            const sameMode = queue.filter(queued => queued.mode === item.mode);
            const position = sameMode.findIndex(queued => queued.id === item.id);
            return <div className="arkcode-agents-queued-message" key={item.id}>
                <span className={`arkcode-agents-queue-mode ${item.mode}`}>{item.mode === 'steering' ? 'Steering' : 'Follow-up'}</span>
                <strong title={item.text}>{item.text.split('\n')[0]}</strong>
                <div>
                    <button type="button" title="Edit queued message" aria-label="Edit queued message" disabled={busy} onClick={() => props.onTake(item)}>
                        <AgentsIcon name="pencil" size={12} />
                    </button>
                    <button type="button" title="Move queued message up" aria-label="Move queued message up" disabled={busy || position === 0} onClick={() => props.onMove(item, 'up')}>
                        <AgentsIcon name="arrow-up" size={12} />
                    </button>
                    <button type="button" title="Move queued message down" aria-label="Move queued message down" disabled={busy || position === sameMode.length - 1} onClick={() => props.onMove(item, 'down')}>
                        <AgentsIcon name="arrow-down" size={12} />
                    </button>
                    <button type="button" title="Switch queue mode" disabled={busy} onClick={() => props.onToggleMode(item)}>
                        {item.mode === 'steering' ? 'Make follow-up' : 'Make steering'}
                    </button>
                </div>
            </div>;
        })}
        {pending.map(item => <div className={`arkcode-agents-queued-message pending ${item.status}`} key={item.id}>
            <span className="arkcode-agents-queue-mode followUp">Follow-up</span>
            <strong title={item.text}>{item.text.split('\n')[0]}</strong>
            <div className="arkcode-agents-queue-pending" title={item.error}>
                <span>
                    {item.status === 'scheduling'
                        ? <><AgentsIcon name="loader" size={12} className="arkcode-agents-queue-pending-spinner" />Scheduling</>
                        : <><AgentsIcon name="warning" size={12} />Failed</>}
                </span>
                {item.status === 'failed' && props.onDismissPending && <button type="button" title="Dismiss failed queued message" aria-label="Dismiss failed queued message" onClick={() => props.onDismissPending?.(item.id)}>
                    <AgentsIcon name="x" size={12} />
                </button>}
            </div>
        </div>)}
    </div>;
}
