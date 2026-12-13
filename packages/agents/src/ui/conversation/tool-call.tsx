import * as React from 'react';
import type { AgentMessage, ContentBlock } from '../../common/agents-types';
import type { QuestionAnswer, QuestionGroupState } from '../../common/questions';
import type { SubagentRun } from '../../common/subagent-types';
import { AgentsIcon } from '../icons';
import { compactDuration, formatNumber, formatToolArgumentValue, formatMessageTime, toolCallPreview, toolResultPreview } from './conversation-format';
import { contentBlocks, toolCallLabel } from './conversation-segments';
import type { ParsedSessionLink } from './markdown';
import { Markdown, parseSessionLink } from './markdown';
import { QuestionCard } from './question-card';
import { useHasOpened } from './lazy-details';
import { SubagentClock, subagentCallTasks, subagentResultTasks, subagentStateLabel, type SubagentCallTask } from './subagent-badge';

export interface QuestionHandlers {
    groups: ReadonlyMap<string, QuestionGroupState>;
    busyId?: string;
    onAnswer: (toolCallId: string, answers: QuestionAnswer[]) => void;
    onDismiss: (toolCallId: string) => void;
}

export interface ToolCallRowProps {
    call?: ContentBlock;
    callTimestamp?: number;
    result?: AgentMessage;
    summaryMessage?: AgentMessage;
    messageId?: string;
    resultMessageId?: string;
    target: boolean;
    stateKey: string;
    disclosureOpen?: boolean;
    onDisclosureChange: (key: string, open: boolean) => void;
    onImageOpen: (source: string, alt: string) => void;
    onCopyMessageLink: (messageId: string) => void;
    onSessionLink: (link: ParsedSessionLink) => void;
    subagentRuns: readonly SubagentRun[];
    questions: QuestionHandlers;
    onFileOpen?: (path: string) => void;
    /** Directory that relative file links resolve against; the Session working directory. */
    fileBasePath?: string;
    /** Opens the pending suggestion of a `memory_propose` result; the row hides the action without it. */
    onReviewMemory?: (proposalId: string) => void;
}

/** One card of a `subagent` call: the delegated task and the argument block of that task. */
interface SubagentCard {
    task: SubagentCallTask;
    input?: Record<string, unknown>;
}

/**
 * Every task of one `subagent` call as its own card. The run record carries the child Session and its
 * state; the stored result supplies the task text when the run has not reached the snapshot yet.
 */
function subagentCards(call: ContentBlock | undefined, result: AgentMessage | undefined, run: SubagentRun | undefined): SubagentCard[] {
    const tasks = subagentCallTasks(call, run);
    const stored = subagentResultTasks(result);
    const inputs = Array.isArray(call?.arguments?.tasks) ? call.arguments.tasks as Array<Record<string, unknown>> : [];
    const cards = (tasks.length ? tasks : stored).map((task, index): SubagentCard => {
        const storedTask = stored[index];
        return {
            task: storedTask ? {
                ...task,
                state: task.state ?? storedTask.state,
                sessionLink: task.sessionLink || storedTask.sessionLink,
                resultLeafEntryId: task.resultLeafEntryId || storedTask.resultLeafEntryId,
                resultLink: task.resultLink || storedTask.resultLink,
                startedAt: task.startedAt || storedTask.startedAt,
                finishedAt: task.finishedAt || storedTask.finishedAt,
                result: task.result ?? storedTask.result,
                truncated: task.truncated ?? storedTask.truncated,
                error: task.error || storedTask.error
            } : task,
            input: inputs[index]
        };
    });
    return cards.length ? cards : [{ task: { title: 'Subagent' } }];
}

/** Raw `subagent` result, kept behind the secondary disclosure of the call. */
function subagentRawResult(result: AgentMessage | undefined): string | undefined {
    if (!result) return undefined;
    const details = (result as unknown as { details?: unknown }).details;
    if (details !== undefined) {
        try {
            return JSON.stringify(details, undefined, 2);
        } catch {
            return undefined;
        }
    }
    const text = contentBlocks(result.content).filter(block => block.type === 'text' && block.text).map(block => block.text).join('\n');
    return text.trim() ? text : undefined;
}

/** Proposal id and pending status of a `memory_propose` answer, as the tool records them. */
function memoryProposalId(value: unknown): string | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as { status?: unknown; proposalId?: unknown };
    if (record.status !== 'pending' || typeof record.proposalId !== 'string') return undefined;
    return record.proposalId.trim() || undefined;
}

/**
 * Proposal of a successful `memory_propose` result that still waits for a decision. The tool answers
 * with JSON that carries the proposal id and its status, which also sits in the recorded details.
 */
export function pendingMemoryProposalId(result: AgentMessage | undefined, callName?: string): string | undefined {
    if (result?.role !== 'toolResult' || result.isError || (result.toolName || callName) !== 'memory_propose') return undefined;
    const details = (result as unknown as { details?: unknown }).details;
    const fromDetails = memoryProposalId(details);
    if (fromDetails) return fromDetails;
    for (const block of contentBlocks(result.content)) {
        if (block.type !== 'text' || !block.text) continue;
        try {
            const id = memoryProposalId(JSON.parse(block.text));
            if (id) return id;
        } catch {
            // Normal tool output need not be JSON.
        }
    }
    return undefined;
}

/**
 * Action of a `memory_propose` row: the suggestion stays a suggestion until the reader confirms it.
 * A conversation without the handler renders no action, so the row works without the Memory page.
 */
export function MemoryReviewAction(props: { proposalId: string; onReviewMemory?: (proposalId: string) => void }): React.ReactElement | null {
    const review = props.onReviewMemory;
    if (!review) return null;
    return <div className="arkcode-agents-memory-review">
        <button
            type="button"
            className="arkcode-agents-subagent-action"
            title="Open the pending Memory suggestion"
            onClick={() => review(props.proposalId)}
        >
            <AgentsIcon name="sparkles" size={12} />Review memory
        </button>
    </div>;
}

export function CompactOverview(props: { message: AgentMessage }): React.ReactElement {
    const stats = props.message.compaction;
    const estimate = (tokens: number | undefined) => tokens === undefined ? '—' : `≈${Math.round(tokens)}`;
    return <div className="arkcode-agents-compact-overview">
        <div className="arkcode-agents-compact-title"><strong>Compact</strong><span>Duration {compactDuration(stats?.durationMs)}</span></div>
        <div className="arkcode-agents-compact-context">
            <span>Before <b>{props.message.tokensBefore === undefined ? '—' : formatNumber(Math.round(props.message.tokensBefore))}</b></span>
            <span aria-hidden="true">→</span>
            <span>After <b>{estimate(stats?.tokensAfter)}{stats && stats.systemPromptTokens === undefined ? ' + system' : ''}</b> tokens</span>
        </div>
        <div className="arkcode-agents-compact-breakdown">
            <span>System prompt <b>{estimate(stats?.systemPromptTokens)}</b></span>
            <span>Summary <b>{estimate(stats?.summaryTokens)}</b></span>
            <span>Retained <b>{estimate(stats?.retainedTokens)}</b></span>
        </div>
    </div>;
}

interface SubagentTaskCardProps {
    card: SubagentCard;
    status: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    target: boolean;
    timestamp?: number;
    messageId?: string;
    onCopyMessageLink: (messageId: string) => void;
    onSessionLink: (link: ParsedSessionLink) => void;
    onImageOpen: (source: string, alt: string) => void;
    onFileOpen?: (path: string) => void;
    fileBasePath?: string;
}

/** One delegated task: the row opens the child Session, the details hold its result, input and links. */
function SubagentTaskCard(props: SubagentTaskCardProps): React.ReactElement {
    const { task, input } = props.card;
    const contentMounted = useHasOpened(props.open);
    const sessionLink = task.sessionLink ? parseSessionLink(task.sessionLink) : undefined;
    const resultLink = task.resultLink ? parseSessionLink(task.resultLink) : undefined;
    const title = task.title || 'Subagent';
    return <details
        open={props.open}
        className={`arkcode-agents-tool-details is-subagent-tool status-${props.status.toLowerCase()} ${props.target ? 'arkcode-agents-permalink-target' : ''}`}
        onToggle={event => {
            if (event.currentTarget.open !== props.open) props.onOpenChange(event.currentTarget.open);
        }}
    >
        <summary>
            <span className="arkcode-agents-tool-split">
                <button
                    type="button"
                    className="arkcode-agents-tool-jump"
                    title={sessionLink ? `Open subagent session: ${title}` : title}
                    disabled={!sessionLink}
                    onClick={event => {
                        event.preventDefault();
                        if (sessionLink) props.onSessionLink(sessionLink);
                    }}
                >
                    <span className="arkcode-agents-tool-logo"><AgentsIcon name="fork" size={14} /></span>
                    <strong>subagent</strong>
                </button>
                <span className="arkcode-agents-tool-divider" aria-hidden="true" />
                <code className="arkcode-agents-tool-title" title={title}>{title}</code>
                <SubagentClock startedAt={task.startedAt} finishedAt={task.finishedAt} running={task.state === 'running'} className="arkcode-agents-tool-runtime" />
                <span className="arkcode-agents-tool-status">{props.status}</span>
            </span>
        </summary>
        <div className="arkcode-agents-tool-content">
            {contentMounted && <>
                <section className="arkcode-agents-subagent-result">
                    <strong>Result</strong>
                    {task.result && <Markdown source={task.result} className="arkcode-agents-message-markdown" fileBasePath={props.fileBasePath} onImageOpen={props.onImageOpen} onFileOpen={props.onFileOpen} onSessionLink={props.onSessionLink} />}
                    {task.truncated && <p className="arkcode-agents-tool-note">Result truncated</p>}
                    {task.error && <p className="arkcode-agents-tool-note arkcode-agents-tool-error">{task.error}</p>}
                    {!task.result && !task.error && <p className="arkcode-agents-tool-note">{task.state ? subagentStateLabel(task.state) : 'Waiting for the task result'}</p>}
                </section>
                {input && <section>
                    <strong>Arguments</strong>
                    <div className="arkcode-agents-tool-arguments">
                        {Object.entries(input).map(([key, value]) => <div key={key}><h5>{key}</h5><pre>{formatToolArgumentValue(value)}</pre></div>)}
                    </div>
                </section>}
                {(sessionLink || resultLink || props.messageId) && <section className="arkcode-agents-subagent-links">
                    <strong>Links</strong>
                    <div>
                        {sessionLink && <button type="button" className="arkcode-agents-subagent-action" onClick={() => props.onSessionLink(sessionLink)}>
                            <AgentsIcon name="fork" size={12} />Open task session
                        </button>}
                        {resultLink && <button type="button" className="arkcode-agents-subagent-action" onClick={() => props.onSessionLink(resultLink)}>
                            <AgentsIcon name="link" size={12} />Open full result
                        </button>}
                        {props.messageId && <button type="button" className="arkcode-agents-subagent-action" title={`Copy link to message ${props.messageId}`} onClick={() => props.onCopyMessageLink(props.messageId!)}>
                            <AgentsIcon name="link" size={12} />Copy message link
                        </button>}
                    </div>
                </section>}
                <MessageTime timestamp={props.timestamp} className="arkcode-agents-tool-time" />
            </>}
        </div>
    </details>;
}

/** A task card past the first one keeps its own disclosure, because the row owns a single state key. */
function SubagentTaskCardUncontrolled(props: Omit<SubagentTaskCardProps, 'open' | 'onOpenChange'>): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    return <SubagentTaskCard {...props} open={open} onOpenChange={setOpen} />;
}

function SubagentRawResult(props: { text: string }): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    const mounted = useHasOpened(open);
    return <details
        className="arkcode-agents-subagent-raw"
        open={open}
        onToggle={event => {
            if (event.currentTarget.open !== open) setOpen(event.currentTarget.open);
        }}
    >
        <summary>Raw result JSON</summary>
        {mounted && <pre>{props.text}</pre>}
    </details>;
}

export function ToolCallRowImpl(props: ToolCallRowProps): React.ReactElement | null {
    const { call, result, summaryMessage, target, stateKey, disclosureOpen, onDisclosureChange } = props;
    const previousRunningRef = React.useRef(Boolean(call && !result));
    const targetOpenedRef = React.useRef(false);
    const isSummary = Boolean(summaryMessage);
    const isCompaction = summaryMessage?.role === 'compactionSummary';
    const isSubagentTool = !isSummary && (call?.name === 'subagent' || result?.toolName === 'subagent');
    const subagentRun = isSubagentTool ? props.subagentRuns.find(run => run.toolCallId === (call?.id || result?.toolCallId)) : undefined;
    const rawName = call?.name || result?.toolName || 'Tool';
    const name = isSummary ? isCompaction ? 'Compact' : 'Branch summary' : toolCallLabel(call, result);
    const showsCodemodeTools = name.startsWith('[codemode] ');
    const labelClass = showsCodemodeTools ? 'arkcode-agents-codemode-label' : name.startsWith('mcp - ') ? 'arkcode-agents-mcp-label' : undefined;
    const preview = isSummary
        ? isCompaction && summaryMessage?.tokensBefore ? `${formatNumber(summaryMessage.tokensBefore)} tokens before compact` : 'Saved conversation context'
        : call ? toolCallPreview(call) : result ? toolResultPreview(result) : '{}';
    const status = isSummary ? 'Saved' : result?.isError ? 'Failed' : call ? result ? 'Completed' : 'Running' : 'Result';
    const statusClass = `status-${status.toLowerCase()}`;
    const running = Boolean(call && !result);
    const open = disclosureOpen ?? (target && !running);
    const contentMounted = useHasOpened(open);

    React.useLayoutEffect(() => {
        if (target && !running && !targetOpenedRef.current) {
            targetOpenedRef.current = true;
            if (disclosureOpen !== true) onDisclosureChange(stateKey, true);
        } else if (running && !previousRunningRef.current) {
            onDisclosureChange(stateKey, false);
        }
        previousRunningRef.current = running;
    }, [disclosureOpen, onDisclosureChange, running, stateKey, target]);

    const question = !isSummary && call?.id ? props.questions.groups.get(call.id) : undefined;
    const proposalId = pendingMemoryProposalId(result, call?.name);
    if (question) {
        return <div className={`arkcode-agents-tool-item arkcode-agents-question-tool-item ${target ? 'arkcode-agents-permalink-target' : ''}`}>
            {props.resultMessageId && <span id={`arkcode-agents-message-${props.resultMessageId}`} data-message-id={props.resultMessageId} className="arkcode-agents-message-anchor" />}
            <QuestionCard
                group={question}
                busy={props.questions.busyId === question.toolCallId}
                onSubmit={answers => props.questions.onAnswer(question.toolCallId, answers)}
                onDismiss={() => props.questions.onDismiss(question.toolCallId)}
            />
        </div>;
    }

    const messageId = props.messageId;
    const messageLink = messageId ? <button
        type="button"
        className="arkcode-agents-message-link-button"
        title={`Copy link to message ${messageId}`}
        aria-label={`Copy link to message ${messageId}`}
        onClick={() => props.onCopyMessageLink(messageId)}
    ><AgentsIcon name="link" size={12} /></button> : null;

    if (isSubagentTool) {
        const cards = subagentCards(call, result, subagentRun);
        const rawResult = subagentRawResult(result);
        return <div className="arkcode-agents-tool-item arkcode-agents-subagent-call">
            {props.resultMessageId && <span id={`arkcode-agents-message-${props.resultMessageId}`} data-message-id={props.resultMessageId} className="arkcode-agents-message-anchor" />}
            {cards.map((card, index) => {
                const cardStatus = card.task.state ? subagentStateLabel(card.task.state) : status;
                return index === 0
                    ? <SubagentTaskCard
                        key="subagent-task-0"
                        card={card}
                        status={cardStatus}
                        open={open}
                        onOpenChange={next => onDisclosureChange(stateKey, next)}
                        target={target}
                        timestamp={result?.timestamp ?? props.callTimestamp}
                        messageId={messageId}
                        onCopyMessageLink={props.onCopyMessageLink}
                        onSessionLink={props.onSessionLink}
                        onImageOpen={props.onImageOpen}
                        onFileOpen={props.onFileOpen}
                        fileBasePath={props.fileBasePath}
                    />
                    : <SubagentTaskCardUncontrolled
                        key={`subagent-task-${index}`}
                        card={card}
                        status={cardStatus}
                        target={false}
                        timestamp={result?.timestamp ?? props.callTimestamp}
                        onCopyMessageLink={props.onCopyMessageLink}
                        onSessionLink={props.onSessionLink}
                        onImageOpen={props.onImageOpen}
                        onFileOpen={props.onFileOpen}
                        fileBasePath={props.fileBasePath}
                    />;
            })}
            {rawResult && <SubagentRawResult text={rawResult} />}
        </div>;
    }

    return <div className="arkcode-agents-tool-item">
        {props.resultMessageId && <span id={`arkcode-agents-message-${props.resultMessageId}`} data-message-id={props.resultMessageId} className="arkcode-agents-message-anchor" />}
        <details
            open={open}
            className={`arkcode-agents-tool-details ${statusClass} ${isCompaction ? 'is-compaction' : ''} ${target ? 'arkcode-agents-permalink-target' : ''}`}
            onToggle={event => {
                if (event.currentTarget.open !== open) onDisclosureChange(stateKey, event.currentTarget.open);
            }}
        >
            <summary>
                <span className="arkcode-agents-tool-logo"><AgentsIcon name={isSummary ? 'archive' : 'wrench'} size={14} /></span>
                {isCompaction && summaryMessage
                    ? <CompactOverview message={summaryMessage} />
                    : <>
                        <strong className={labelClass} title={rawName}>{name}</strong>
                        {!showsCodemodeTools && <code title={preview}>{preview}</code>}
                    </>}
                <span className="arkcode-agents-tool-status">{status}</span>
            </summary>
            <div className="arkcode-agents-tool-content">
                {contentMounted && <>
                    {messageLink && <div className="arkcode-agents-source-links">{messageLink}</div>}
                    {!isSummary && <section className="arkcode-agents-tool-name">
                        <strong>Tool</strong>
                        <pre>{rawName}</pre>
                    </section>}
                    {call && <section>
                        <strong>Arguments</strong>
                        <div className="arkcode-agents-tool-arguments">
                            {Object.entries(call.arguments || {}).length > 0
                                ? Object.entries(call.arguments || {}).map(([key, value]) => <div key={key}><h5>{key}</h5><pre>{formatToolArgumentValue(value)}</pre></div>)
                                : <p>No arguments</p>}
                        </div>
                    </section>}
                    {result && <section>
                        <strong>Result</strong>
                        <div>{contentBlocks(result.content).map((block, index) => {
                            if (block.type === 'text') return block.text ? <Markdown source={block.text} className="arkcode-agents-message-markdown" fileBasePath={props.fileBasePath} onImageOpen={props.onImageOpen} onFileOpen={props.onFileOpen} onSessionLink={props.onSessionLink} key={index} /> : null;
                            if (block.type === 'image' && block.data && block.mimeType) {
                                const source = `data:${block.mimeType};base64,${block.data}`;
                                return <button type="button" className="arkcode-agents-message-image-button" onClick={() => props.onImageOpen(source, 'Tool result image')} key={index}>
                                    <img className="arkcode-agents-message-image" src={source} alt="Tool result" />
                                </button>;
                            }
                            return null;
                        })}</div>
                    </section>}
                    {isCompaction && summaryMessage?.compaction && <section className="arkcode-agents-compact-generation-details">
                        <strong>Compaction details</strong>
                        <dl>
                            <div><dt>Trigger</dt><dd>{summaryMessage.compaction.reason || '—'}</dd></div>
                            <div><dt>Duration</dt><dd>{compactDuration(summaryMessage.compaction.durationMs)}</dd></div>
                            {summaryMessage.compaction.summarizerInputTokens !== undefined && <div><dt>Summarizer input tokens</dt><dd>{summaryMessage.compaction.summarizerInputTokens}</dd></div>}
                            {summaryMessage.compaction.summarizerOutputTokens !== undefined && <div><dt>Summarizer output tokens</dt><dd>{summaryMessage.compaction.summarizerOutputTokens}</dd></div>}
                        </dl>
                        <p>≈ Token estimates from the pi SDK</p>
                    </section>}
                    {summaryMessage?.summary && <section>
                        <strong>Summary</strong>
                        <Markdown source={summaryMessage.summary} className="arkcode-agents-message-markdown" fileBasePath={props.fileBasePath} onImageOpen={props.onImageOpen} onFileOpen={props.onFileOpen} onSessionLink={props.onSessionLink} />
                    </section>}
                    {!isSummary && <MessageTime timestamp={result?.timestamp ?? props.callTimestamp} className="arkcode-agents-tool-time" />}
                </>}
            </div>
        </details>
        {proposalId && <MemoryReviewAction proposalId={proposalId} onReviewMemory={props.onReviewMemory} />}
    </div>;
}

export function MessageTime(props: { timestamp?: number; className?: string }): React.ReactElement | null {
    const time = formatMessageTime(props.timestamp);
    if (!time) return null;
    return <time className={['arkcode-agents-message-time', props.className].filter(Boolean).join(' ')} dateTime={time.dateTime}>{time.label}</time>;
}

export const ToolCallRow = React.memo(ToolCallRowImpl);
