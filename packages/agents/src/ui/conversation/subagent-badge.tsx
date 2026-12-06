import * as React from 'react';
import { isSubagentActive, type SubagentRun, type SubagentTaskState } from '../../common/subagent-types';
import { AgentsIcon } from '../icons';

export interface SubagentListItem {
    runId: string;
    sessionId: string;
    sessionLink: string;
    title: string;
    state: SubagentTaskState;
    updatedAt: string;
    error?: string;
}

/** One row per subagent session, keeping the latest task of each run. */
export function subagentListItems(runs: readonly SubagentRun[]): SubagentListItem[] {
    const latest = new Map<string, SubagentListItem & { deleted?: boolean }>();
    for (const run of [...runs].sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
        for (const task of run.tasks) {
            latest.set(task.sessionId, {
                runId: run.id,
                sessionId: task.sessionId,
                sessionLink: task.sessionLink,
                title: task.title,
                state: task.state,
                updatedAt: task.updatedAt || task.finishedAt || task.startedAt || run.createdAt,
                error: task.error,
                deleted: task.deleted
            });
        }
    }
    return [...latest.values()]
        .filter(item => !item.deleted)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.sessionId.localeCompare(right.sessionId));
}

export function subagentCounts(items: readonly SubagentListItem[]): { running: number; complete: number; total: number } {
    return {
        running: items.filter(item => item.state === 'running').length,
        complete: items.filter(item => item.state === 'completed').length,
        total: items.length
    };
}

export interface SubagentBadgeProps {
    items: readonly SubagentListItem[];
    open: boolean;
    onToggle: () => void;
}

export function SubagentBadge(props: SubagentBadgeProps): React.ReactElement | null {
    const counts = subagentCounts(props.items);
    if (!counts.total) return null;
    return <button
        type="button"
        className="arkcode-agents-subagent-badge"
        aria-label={`Subagents: ${counts.running} running, ${counts.complete} complete, ${counts.total} total`}
        title="Subagents · running / complete / total"
        aria-expanded={props.open}
        onClick={props.onToggle}
    >
        <AgentsIcon name="fork" size={14} />
        <span>{counts.running}/{counts.complete}/{counts.total}</span>
    </button>;
}

function formatUpdatedAt(value: string): string {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return value;
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export interface SubagentListProps {
    items: readonly SubagentListItem[];
    sessionId: string;
    onOpenSession: (sessionId: string) => void;
}

export function SubagentList(props: SubagentListProps): React.ReactElement {
    const [completedOpen, setCompletedOpen] = React.useState(false);
    const active = props.items.filter(item => isSubagentActive(item.state));
    const completed = props.items.filter(item => !isSubagentActive(item.state));
    const renderRow = (item: SubagentListItem) => <button
        type="button"
        className={`arkcode-agents-subagent-row ${item.sessionId === props.sessionId ? 'selected' : ''}`}
        title={item.error || item.title}
        onClick={() => props.onOpenSession(item.sessionId)}
        key={item.sessionId}
    >
        <strong>{item.title}</strong>
        <span className={`arkcode-agents-subagent-state state-${item.state}`}>{item.state}</span>
        <time dateTime={item.updatedAt}>{formatUpdatedAt(item.updatedAt)}</time>
    </button>;
    return <nav className="arkcode-agents-subagent-list" aria-label="Subagent list">
        <div className="arkcode-agents-subagent-columns"><span>Title</span><span>Status</span><span>Last updated</span></div>
        {active.map(renderRow)}
        {completed.length > 0 && <details className="arkcode-agents-subagent-completed" open={completedOpen} onToggle={event => {
            if (event.currentTarget.open !== completedOpen) setCompletedOpen(event.currentTarget.open);
        }}>
            <summary>Completed <span>{completed.length}</span></summary>
            <div>{completed.map(renderRow)}</div>
        </details>}
    </nav>;
}
