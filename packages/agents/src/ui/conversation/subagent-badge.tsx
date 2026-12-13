import * as React from 'react';
import type { AgentMessage } from '../../common/agents-types';
import { isSubagentActive, type SubagentRun, type SubagentTask, type SubagentTaskState } from '../../common/subagent-types';
import { AgentsIcon } from '../icons';

export interface SubagentListItem {
    runId: string;
    sessionId: string;
    sessionLink: string;
    title: string;
    state: SubagentTaskState;
    updatedAt: string;
    /** Start of the current attempt, when the task has started. */
    startedAt?: string;
    finishedAt?: string;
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
                startedAt: task.startedAt,
                finishedAt: task.finishedAt,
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

/** One delegated task of a `subagent` call, taken from the run record, the call arguments or the result. */
export interface SubagentCallTask {
    title: string;
    state?: SubagentTaskState;
    sessionLink?: string;
    resultLeafEntryId?: string;
    resultLink?: string;
    startedAt?: string;
    finishedAt?: string;
    result?: string;
    truncated?: boolean;
    error?: string;
}

function toCallTask(task: SubagentTask): SubagentCallTask {
    return {
        title: task.title,
        state: task.state,
        sessionLink: task.sessionLink,
        resultLeafEntryId: task.resultLeafEntryId,
        resultLink: task.resultLink,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
        result: task.result,
        truncated: task.truncated,
        error: task.error
    };
}

function textField(record: Record<string, unknown>, key: string): string | undefined {
    return typeof record[key] === 'string' ? record[key] as string : undefined;
}

/** Task records stored in a `subagent` result, either as a structured value or as JSON text. */
function storedTasks(record: unknown): SubagentCallTask[] {
    if (!record || typeof record !== 'object' || !Array.isArray((record as { tasks?: unknown }).tasks)) return [];
    return (record as { tasks: unknown[] }).tasks.flatMap(task => {
        if (!task || typeof task !== 'object') return [];
        const value = task as Record<string, unknown>;
        return [{
            title: textField(value, 'title') || 'Subagent',
            state: typeof value.state === 'string' ? value.state as SubagentTaskState : undefined,
            sessionLink: textField(value, 'sessionLink'),
            resultLeafEntryId: textField(value, 'resultLeafEntryId'),
            resultLink: textField(value, 'resultLink'),
            startedAt: textField(value, 'startedAt'),
            finishedAt: textField(value, 'finishedAt'),
            result: textField(value, 'result'),
            truncated: value.truncated === true ? true : undefined,
            error: textField(value, 'error')
        }];
    });
}

/**
 * Every task of one `subagent` tool call. The run record knows the child Sessions and their states;
 * before the record reaches the IDE the call arguments still name all tasks, so a delegation of
 * several tasks never collapses into its first task.
 */
export function subagentCallTasks(call: { arguments?: Record<string, unknown> } | undefined, run: SubagentRun | undefined): SubagentCallTask[] {
    if (run?.tasks.length) return run.tasks.map(toCallTask);
    const tasks = call?.arguments?.tasks;
    if (!Array.isArray(tasks)) return [];
    return tasks.flatMap(task => {
        const title = task && typeof task === 'object' ? (task as { title?: unknown }).title : undefined;
        return typeof title === 'string' && title ? [{ title }] : [];
    });
}

/**
 * Task records carried by one `subagent` tool result. The tool stores the run in `details`; older
 * records only carry the JSON text, which has the same shape.
 */
export function subagentResultTasks(result: AgentMessage | undefined): SubagentCallTask[] {
    if (!result) return [];
    const details = (result as unknown as { details?: unknown }).details;
    const fromDetails = storedTasks(details);
    if (fromDetails.length) return fromDetails;
    const text = typeof result.content === 'string'
        ? result.content
        : (result.content || []).filter(block => block.type === 'text' && block.text).map(block => block.text).join('\n');
    if (!text.trim()) return [];
    try {
        return storedTasks(JSON.parse(text));
    } catch {
        return [];
    }
}

/**
 * How long one delegated task has been running. A finished task reports the time from its start to
 * its end; a running task reports the time from its start to `now`; a task that never started
 * reports nothing.
 */
export function subagentElapsedMs(task: { startedAt?: string; finishedAt?: string }, now: number): number | undefined {
    if (!task.startedAt) return undefined;
    const startedAt = Date.parse(task.startedAt);
    if (!Number.isFinite(startedAt)) return undefined;
    const finishedAt = task.finishedAt ? Date.parse(task.finishedAt) : Number.NaN;
    return Number.isFinite(finishedAt) ? finishedAt - startedAt : now - startedAt;
}

export function formatSubagentElapsed(milliseconds: number): string {
    const seconds = milliseconds / 1000;
    if (seconds < 10) return `${seconds.toFixed(1)}s`;
    if (seconds < 3600) return `${Math.round(seconds)}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.round(seconds % 3600 / 60)}m`;
}

/** Card label for one delegated task state, for example `running` becomes `Running`. */
export function subagentStateLabel(state: SubagentTaskState): string {
    return state.charAt(0).toUpperCase() + state.slice(1);
}

function clockLabel(started: Date): string {
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${pad(started.getHours())}:${pad(started.getMinutes())}:${pad(started.getSeconds())}`;
}

export interface SubagentClockProps {
    startedAt?: string;
    finishedAt?: string;
    running: boolean;
    className?: string;
}

/**
 * Start clock and elapsed time of one delegated task. Only this element re-renders on each tick, and
 * the tick stops as soon as the task leaves the running state or the conversation unmounts.
 */
export function SubagentClock(props: SubagentClockProps): React.ReactElement | null {
    const [now, setNow] = React.useState(() => Date.now());
    const ticking = props.running && Boolean(props.startedAt) && !props.finishedAt;
    React.useEffect(() => {
        if (!ticking) return undefined;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [ticking, props.startedAt]);
    const started = props.startedAt ? new Date(props.startedAt) : undefined;
    if (!started || !Number.isFinite(started.getTime())) return null;
    const elapsed = subagentElapsedMs(props, now);
    if (elapsed === undefined) return null;
    return <span className={['arkcode-agents-subagent-clock', props.className].filter(Boolean).join(' ')}>
        <time dateTime={props.startedAt} title={started.toLocaleString()}>{clockLabel(started)}</time>
        <span className="arkcode-agents-subagent-clock-elapsed">{formatSubagentElapsed(Math.max(0, elapsed))}</span>
    </span>;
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
        {item.startedAt
            ? <SubagentClock startedAt={item.startedAt} finishedAt={item.finishedAt} running={item.state === 'running'} />
            : <time dateTime={item.updatedAt} title="Last updated">{formatUpdatedAt(item.updatedAt)}</time>}
    </button>;
    return <nav className="arkcode-agents-subagent-list" aria-label="Subagent list">
        <div className="arkcode-agents-subagent-columns"><span>Title</span><span>Status</span><span>Started</span></div>
        {active.map(renderRow)}
        {completed.length > 0 && <details className="arkcode-agents-subagent-completed" open={completedOpen} onToggle={event => {
            if (event.currentTarget.open !== completedOpen) setCompletedOpen(event.currentTarget.open);
        }}>
            <summary>Completed <span>{completed.length}</span></summary>
            <div>{completed.map(renderRow)}</div>
        </details>}
    </nav>;
}
