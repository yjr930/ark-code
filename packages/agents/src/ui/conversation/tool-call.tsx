import * as React from 'react';
import type { AgentMessage, ContentBlock } from '../../common/agents-types';
import type { QuestionAnswer, QuestionGroupState } from '../../common/questions';
import type { SubagentRun } from '../../common/subagent-types';
import { AgentsIcon } from '../icons';
import { compactDuration, formatNumber, formatToolArgumentValue, formatMessageTime, toolCallPreview, toolResultPreview } from './conversation-format';
import { contentBlocks } from './conversation-segments';
import type { ParsedSessionLink } from './markdown';
import { Markdown, parseSessionLink } from './markdown';
import { QuestionCard } from './question-card';
import { useHasOpened } from './lazy-details';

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
}

function subagentCallTitle(call: ContentBlock | undefined): string | undefined {
    const tasks = call?.arguments?.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) return undefined;
    const first = tasks[0];
    return first && typeof first === 'object' && typeof (first as { title?: unknown }).title === 'string' ? (first as { title: string }).title : undefined;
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

export function ToolCallRowImpl(props: ToolCallRowProps): React.ReactElement | null {
    const { call, result, summaryMessage, target, stateKey, disclosureOpen, onDisclosureChange } = props;
    const previousRunningRef = React.useRef(Boolean(call && !result));
    const targetOpenedRef = React.useRef(false);
    const isSummary = Boolean(summaryMessage);
    const isCompaction = summaryMessage?.role === 'compactionSummary';
    const isSubagentTool = call?.name === 'subagent' || result?.toolName === 'subagent';
    const subagentRun = isSubagentTool && call ? props.subagentRuns.find(run => run.toolCallId === call.id) : undefined;
    const subagentTask = subagentRun?.tasks[0];
    const subagentTitle = subagentTask?.title || subagentCallTitle(call) || 'Subagent';
    const name = isSummary ? isCompaction ? 'Compact' : 'Branch summary' : call?.name || result?.toolName || 'Tool';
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

    const subagentLink = subagentTask?.sessionLink ? parseSessionLink(subagentTask.sessionLink) : undefined;
    const messageId = props.messageId;
    const messageLink = messageId ? <button
        type="button"
        className="arkcode-agents-message-link-button"
        title={`Copy link to message ${messageId}`}
        aria-label={`Copy link to message ${messageId}`}
        onClick={() => props.onCopyMessageLink(messageId)}
    ><AgentsIcon name="link" size={12} /></button> : null;

    return <div className="arkcode-agents-tool-item">
        {props.resultMessageId && <span id={`arkcode-agents-message-${props.resultMessageId}`} data-message-id={props.resultMessageId} className="arkcode-agents-message-anchor" />}
        <details
            open={open}
            className={`arkcode-agents-tool-details ${statusClass} ${isCompaction ? 'is-compaction' : ''} ${isSubagentTool ? 'is-subagent-tool' : ''} ${target ? 'arkcode-agents-permalink-target' : ''}`}
            onToggle={event => {
                if (event.currentTarget.open !== open) onDisclosureChange(stateKey, event.currentTarget.open);
            }}
        >
            <summary>
                {isSubagentTool && !isSummary
                    ? <span className="arkcode-agents-tool-split">
                        <button
                            type="button"
                            className="arkcode-agents-tool-jump"
                            title={subagentTask?.sessionLink ? `Open subagent session: ${subagentTitle}` : subagentTitle}
                            disabled={!subagentLink}
                            onClick={event => {
                                event.preventDefault();
                                if (subagentLink) props.onSessionLink(subagentLink);
                            }}
                        >
                            <span className="arkcode-agents-tool-logo"><AgentsIcon name="fork" size={15} /></span>
                            <strong>subagent</strong>
                        </button>
                        <span className="arkcode-agents-tool-divider" aria-hidden="true" />
                        <code className="arkcode-agents-tool-title" title={subagentTitle}>{subagentTitle}</code>
                        <span className="arkcode-agents-tool-status">{status}</span>
                    </span>
                    : <>
                        <span className="arkcode-agents-tool-logo"><AgentsIcon name={isSummary ? 'archive' : 'wrench'} size={15} /></span>
                        {isCompaction && summaryMessage
                            ? <CompactOverview message={summaryMessage} />
                            : <><strong>{name}</strong><code title={preview}>{preview}</code></>}
                        <span className="arkcode-agents-tool-status">{status}</span>
                    </>}
            </summary>
            <div className="arkcode-agents-tool-content">
                {contentMounted && <>
                    {messageLink && <div className="arkcode-agents-source-links">{messageLink}</div>}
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
                            if (block.type === 'text') return block.text ? <Markdown source={block.text} className="arkcode-agents-message-markdown" onImageOpen={props.onImageOpen} onFileOpen={props.onFileOpen} onSessionLink={props.onSessionLink} key={index} /> : null;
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
                        <Markdown source={summaryMessage.summary} className="arkcode-agents-message-markdown" onImageOpen={props.onImageOpen} onFileOpen={props.onFileOpen} onSessionLink={props.onSessionLink} />
                    </section>}
                    {!isSummary && <MessageTime timestamp={result?.timestamp ?? props.callTimestamp} className="arkcode-agents-tool-time" />}
                </>}
            </div>
        </details>
    </div>;
}

export function MessageTime(props: { timestamp?: number; className?: string }): React.ReactElement | null {
    const time = formatMessageTime(props.timestamp);
    if (!time) return null;
    return <time className={['arkcode-agents-message-time', props.className].filter(Boolean).join(' ')} dateTime={time.dateTime}>{time.label}</time>;
}

export const ToolCallRow = React.memo(ToolCallRowImpl);
