import * as React from 'react';
import type { QueuedMessage } from '../../common/agents-types';
import { AgentsIcon } from '../icons';

export interface ComposerQueueProps {
    queue: readonly QueuedMessage[];
    busy: boolean;
    onMove: (item: QueuedMessage, direction: 'up' | 'down') => void;
    onToggleMode: (item: QueuedMessage) => void;
    onTake: (item: QueuedMessage) => void;
    onMergeFollowUps: () => void;
}

/** Steering and follow-up queue shown above the composer. */
export function ComposerQueue(props: ComposerQueueProps): React.ReactElement | null {
    const { queue, busy } = props;
    const followUps = queue.filter(item => item.mode === 'followUp');
    if (queue.length === 0) return null;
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
                        <AgentsIcon name="arrow-up" size={13} />
                    </button>
                    <button type="button" title="Move queued message down" aria-label="Move queued message down" disabled={busy || position === sameMode.length - 1} onClick={() => props.onMove(item, 'down')}>
                        <AgentsIcon name="arrow-down" size={13} />
                    </button>
                    <button type="button" title="Switch queue mode" disabled={busy} onClick={() => props.onToggleMode(item)}>
                        {item.mode === 'steering' ? 'Make follow-up' : 'Make steering'}
                    </button>
                </div>
            </div>;
        })}
    </div>;
}
