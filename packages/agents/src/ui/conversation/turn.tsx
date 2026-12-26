import * as React from 'react';
import type { AgentMessage, ContentBlock } from '../../common/agents-types';
import { AgentsIcon } from '../icons';
import { ConversationWindow, conversationTurns } from './conversation-window';
import { buildConversationSegments, buildToolCallGroups, contentBlocks, toolSequenceToggleAnchor, type ConversationSegment, type ToolCallGroup } from './conversation-segments';
import { MessageView, type MessageViewProps } from './message';
import type { ParsedSessionLink } from './markdown';
import { MemoryReviewAction, ToolCallRow, pendingMemoryProposalId, type QuestionHandlers } from './tool-call';

const SLOW_TOOL_RUNNING_MS = 5000;

type SharedProps = Omit<MessageViewProps, 'message' | 'messageId' | 'target' | 'hiddenCalls' | 'sequenceToggle' | 'resultByCall' | 'idByMessage'> & {
    onSessionLink: (link: ParsedSessionLink) => void;
};

export interface TurnViewProps extends SharedProps {
    sessionId: string;
    revealHistory: boolean;
    restorePosition?: number;
    onWindowChange: (element: HTMLDivElement) => void;
    messages: AgentMessage[];
    active: boolean;
}

function matchesToolResult(call: ContentBlock, result: AgentMessage | undefined): result is AgentMessage {
    if (result?.role !== 'toolResult') return false;
    return call.id && result.toolCallId ? call.id === result.toolCallId : true;
}

function messageIdentity(message: AgentMessage, messageId: string | undefined): string {
    return message.entryId || messageId || `${message.role}-${message.timestamp || 'pending'}`;
}

/** A steering message joined the running reply; the card marks it as a steering marker. */
function isSteeringUser(message: AgentMessage): boolean {
    return message.role === 'user' && message.steering === true;
}

interface TranscriptModel {
    idByMessage: Map<AgentMessage, string | undefined>;
    resultByCall: Map<ContentBlock, AgentMessage>;
    callNameByResult: Map<AgentMessage, string | undefined>;
    pairedToolResults: Set<AgentMessage>;
    segments: ConversationSegment[];
    groupsBySegment: Map<string, ToolCallGroup[]>;
}

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
    if (left === right) return true;
    if (left.length !== right.length) return false;
    for (let index = 0; index < right.length; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

function sameMapEntries<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
    if (left === right) return true;
    if (left.size !== right.size) return false;
    for (const [key, value] of right) {
        if (!left.has(key) || left.get(key) !== value) return false;
    }
    return true;
}

function sameSetValues<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
    if (left === right) return true;
    if (left.size !== right.size) return false;
    for (const value of right) {
        if (!left.has(value)) return false;
    }
    return true;
}

function sameConversationSegment(previous: ConversationSegment | undefined, next: ConversationSegment): boolean {
    if (!previous || previous.type !== next.type || previous.key !== next.key) return false;
    if (previous.type === 'warning' && next.type === 'warning') {
        return previous.title === next.title && previous.detail === next.detail;
    }
    if (previous.type === 'message' && next.type === 'message') {
        return previous.message === next.message && previous.aiStart === next.aiStart;
    }
    if (previous.type === 'collapsed' && next.type === 'collapsed') {
        return previous.active === next.active
            && previous.aiStart === next.aiStart
            && previous.toolMessages === next.toolMessages
            && previous.duration === next.duration
            && previous.finalMessage === next.finalMessage
            && sameItems(previous.messages, next.messages);
    }
    return false;
}

function sameToolGroup(previous: ToolCallGroup | undefined, next: ToolCallGroup): boolean {
    if (!previous || previous.type !== next.type) return false;
    if (previous.type === 'message' && next.type === 'message') return previous.message === next.message;
    if (previous.type === 'tools' && next.type === 'tools') {
        return sameItems(previous.messages, next.messages) && sameItems(previous.calls, next.calls);
    }
    return false;
}

/** Pairing, segmentation and tool grouping are derived once per snapshot instead of per render. */
function buildTranscriptModel(messages: AgentMessage[], active: boolean, previous?: TranscriptModel): TranscriptModel {
    const nextIdByMessage = new Map(messages.map(message => [message, message.messageId]));
    const idByMessage = previous && sameMapEntries(previous.idByMessage, nextIdByMessage) ? previous.idByMessage : nextIdByMessage;
    const resultByToolCallId = new Map<string, AgentMessage>();
    for (const message of messages) {
        if (message.role === 'toolResult' && message.toolCallId) resultByToolCallId.set(message.toolCallId, message);
    }
    const nextResultByCall = new Map<ContentBlock, AgentMessage>();
    const nextCallNameByResult = new Map<AgentMessage, string | undefined>();
    const nextPairedToolResults = new Set<AgentMessage>();
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (message.role !== 'assistant') continue;
        const calls = contentBlocks(message.content).filter(block => block.type === 'toolCall');
        for (const call of calls) {
            const result = call.id ? resultByToolCallId.get(call.id) : calls.length === 1 && matchesToolResult(call, messages[index + 1]) ? messages[index + 1] : undefined;
            if (result) {
                nextResultByCall.set(call, result);
                nextCallNameByResult.set(result, call.name);
                nextPairedToolResults.add(result);
            }
        }
    }
    const resultByCall = previous && sameMapEntries(previous.resultByCall, nextResultByCall) ? previous.resultByCall : nextResultByCall;
    const callNameByResult = previous && sameMapEntries(previous.callNameByResult, nextCallNameByResult) ? previous.callNameByResult : nextCallNameByResult;
    const pairedToolResults = previous && sameSetValues(previous.pairedToolResults, nextPairedToolResults) ? previous.pairedToolResults : nextPairedToolResults;
    const nextSegments = buildConversationSegments(messages, active);
    const previousSegmentsByKey = previous ? new Map(previous.segments.map(segment => [segment.key, segment] as const)) : undefined;
    const segments = nextSegments.map(segment => {
        const previousSegment = previousSegmentsByKey?.get(segment.key);
        return previousSegment && sameConversationSegment(previousSegment, segment) ? previousSegment : segment;
    });
    const groupsBySegment = new Map<string, ToolCallGroup[]>();
    for (const segment of segments) {
        if (segment.type !== 'collapsed') continue;
        const cachedGroups = previous && segment === previousSegmentsByKey?.get(segment.key) && pairedToolResults === previous.pairedToolResults
            ? previous.groupsBySegment.get(segment.key)
            : undefined;
        if (cachedGroups) {
            groupsBySegment.set(segment.key, cachedGroups);
            continue;
        }
        const nextGroups = buildToolCallGroups(segment.messages, pairedToolResults, resultByCall);
        const previousGroups = previous?.groupsBySegment.get(segment.key);
        const groups = previousGroups && previousGroups.length === nextGroups.length
            ? nextGroups.map((group, index) => {
                const previousGroup = previousGroups[index];
                return sameToolGroup(previousGroup, group) ? previousGroup : group;
            })
            : nextGroups;
        groupsBySegment.set(segment.key, groups);
    }
    return { idByMessage, resultByCall, callNameByResult, pairedToolResults, segments, groupsBySegment };
}

/** Pending memory suggestions of a run, so a closed run keeps the action of its tool rows. */
function runProposalIds(messages: AgentMessage[], callNameByResult: ReadonlyMap<AgentMessage, string | undefined>): string[] {
    const ids = new Set<string>();
    for (const message of messages) {
        const proposalId = pendingMemoryProposalId(message, callNameByResult.get(message));
        if (proposalId) ids.add(proposalId);
    }
    return [...ids];
}

function RunCollapse(props: {
    active: boolean;
    duration: string;
    toolMessages: number;
    target: boolean;
    stateKey: string;
    disclosureOpen?: boolean;
    onDisclosureChange: (key: string, open: boolean) => void;
    /** Pending memory suggestions of this run, kept visible while the run is closed. */
    proposalIds: readonly string[];
    onReviewMemory?: (proposalId: string) => void;
    children: React.ReactNode;
}): React.ReactElement {
    const previousActiveRef = React.useRef(props.active);
    const targetOpenedRef = React.useRef(false);
    React.useLayoutEffect(() => {
        if (props.target && !targetOpenedRef.current) {
            targetOpenedRef.current = true;
            if (props.disclosureOpen !== true) props.onDisclosureChange(props.stateKey, true);
        } else if (previousActiveRef.current && !props.active) {
            props.onDisclosureChange(props.stateKey, false);
        } else if (props.active && props.disclosureOpen === undefined) {
            props.onDisclosureChange(props.stateKey, true);
        }
        previousActiveRef.current = props.active;
    }, [props.active, props.disclosureOpen, props.onDisclosureChange, props.stateKey, props.target]);
    const open = props.disclosureOpen ?? (props.active || props.target);
    return <>
        <details
            open={open}
            className={`arkcode-agents-run-collapse ${props.active ? 'active' : ''}`}
            onToggle={event => {
                if (event.currentTarget.open !== open) props.onDisclosureChange(props.stateKey, event.currentTarget.open);
            }}
        >
            <summary>
                <AgentsIcon name="clock" size={12} />
                {props.active ? 'Running' : props.duration}
                <span>{props.toolMessages} {props.toolMessages === 1 ? 'tool message' : 'tool messages'}</span>
            </summary>
            <div>{props.children}</div>
        </details>
        {!open && props.proposalIds.map(proposalId => <MemoryReviewAction
            proposalId={proposalId}
            onReviewMemory={props.onReviewMemory}
            key={proposalId}
        />)}
    </>;
}

function ToolCallSequence(props: {
    group: Extract<ToolCallGroup, { type: 'tools' }>;
    resultByCall: ReadonlyMap<ContentBlock, AgentMessage>;
    questions: QuestionHandlers;
    hideReasoning: boolean;
    target: boolean;
    stateKey: string;
    disclosureOpen?: boolean;
    onDisclosureChange: (key: string, open: boolean) => void;
    children: (hiddenCalls?: ReadonlySet<ContentBlock>, sequenceToggle?: { call: ContentBlock; node: React.ReactNode }) => React.ReactNode;
}): React.ReactElement {
    const expanded = props.disclosureOpen ?? props.target;
    const targetOpenedRef = React.useRef(false);
    React.useLayoutEffect(() => {
        if (props.target && !targetOpenedRef.current) {
            targetOpenedRef.current = true;
            if (props.disclosureOpen !== true) props.onDisclosureChange(props.stateKey, true);
        }
    }, [props.disclosureOpen, props.onDisclosureChange, props.stateKey, props.target]);
    const { group, resultByCall, questions } = props;
    const callKey = React.useCallback((call: ContentBlock): string => call.id || `#${group.calls.indexOf(call)}`, [group.calls]);
    const isSubagentCall = React.useCallback((call: ContentBlock): boolean => {
        const result = resultByCall.get(call);
        const name = call.name;
        const toolName = result?.toolName;
        return name === 'subagent' || name === 'question' || toolName === 'subagent' || toolName === 'question';
    }, [resultByCall]);
    const isAlwaysVisible = React.useCallback((call: ContentBlock): boolean =>
        isSubagentCall(call) || Boolean(call.id && questions.groups.get(call.id)?.status === 'pending'), [isSubagentCall, questions.groups]);
    const isRunning = React.useCallback((call: ContentBlock): boolean => Boolean(!resultByCall.get(call)), [resultByCall]);
    const collapsibleCalls = React.useMemo(() => group.calls.filter(call => !isAlwaysVisible(call)), [group.calls, isAlwaysVisible]);
    const runningCalls = React.useMemo(() => collapsibleCalls.filter(isRunning), [collapsibleCalls, isRunning]);
    const runningKeys = React.useMemo(() => runningCalls.map(callKey), [runningCalls, callKey]);
    const runningKeySignature = runningKeys.join('|');
    const startTimesRef = React.useRef<Map<string, number>>(new Map());
    const [slowKeys, setSlowKeys] = React.useState<ReadonlySet<string>>(() => new Set());
    React.useEffect(() => {
        const runningKeySet = new Set(runningKeys);
        const startTimes = startTimesRef.current;
        for (const key of [...startTimes.keys()]) {
            if (!runningKeySet.has(key)) startTimes.delete(key);
        }
        setSlowKeys(previous => {
            let changed = false;
            for (const key of previous) {
                if (!runningKeySet.has(key)) {
                    changed = true;
                    break;
                }
            }
            if (!changed) return previous;
            const next = new Set(previous);
            for (const key of [...next]) {
                if (!runningKeySet.has(key)) next.delete(key);
            }
            return next;
        });
        const now = Date.now();
        const timers: number[] = [];
        for (const key of runningKeys) {
            let startedAt = startTimes.get(key);
            if (startedAt === undefined) {
                startedAt = now;
                startTimes.set(key, startedAt);
            }
            const remaining = SLOW_TOOL_RUNNING_MS - (now - startedAt);
            if (remaining <= 0) {
                setSlowKeys(previous => previous.has(key) ? previous : new Set(previous).add(key));
                continue;
            }
            const timer = window.setTimeout(() => {
                setSlowKeys(previous => previous.has(key) ? previous : new Set(previous).add(key));
            }, remaining);
            timers.push(timer);
        }
        return () => {
            for (const timer of timers) window.clearTimeout(timer);
        };
    }, [runningKeySignature]);
    const hiddenCallKeys = React.useMemo(() => {
        if (expanded) return undefined;
        return JSON.stringify(collapsibleCalls
            .filter(call => !(isRunning(call) && slowKeys.has(callKey(call))))
            .map(callKey));
    }, [expanded, collapsibleCalls, isRunning, slowKeys, callKey]);
    const hiddenCalls = React.useMemo(() => {
        if (hiddenCallKeys === undefined) return undefined;
        const keys = new Set<string>(JSON.parse(hiddenCallKeys) as string[]);
        return new Set(collapsibleCalls.filter(call => keys.has(callKey(call))));
    }, [hiddenCallKeys, collapsibleCalls, callKey]);
    const hasReasoning = !props.hideReasoning && group.messages.some(message =>
        contentBlocks(message.content).some(block => block.type === 'thinking' && block.thinking?.trim()));
    const showToggle = collapsibleCalls.length > 0 || hasReasoning;
    const toggle = React.useMemo(() => showToggle ? <button
        type="button"
        className="arkcode-agents-tool-sequence-toggle"
        aria-expanded={expanded}
        onClick={() => props.onDisclosureChange(props.stateKey, !expanded)}
    >
        <AgentsIcon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
        {collapsibleCalls.length
            ? `Ran Commands (${collapsibleCalls.length})`
            : expanded ? 'Hide reasoning' : 'Show reasoning'}
    </button> : null, [showToggle, expanded, collapsibleCalls.length, props.onDisclosureChange, props.stateKey]);
    const anchorCall = React.useMemo(
        () => showToggle && collapsibleCalls.length > 0 ? toolSequenceToggleAnchor(group.messages, group.calls) : undefined,
        [showToggle, collapsibleCalls.length, group.messages, group.calls]
    );
    const sequenceToggle = React.useMemo(
        () => anchorCall ? { call: anchorCall, node: toggle } : undefined,
        [anchorCall, toggle]
    );
    return <div className="arkcode-agents-tool-sequence">
        {showToggle && !anchorCall && toggle}
        {props.children(hiddenCalls, sequenceToggle)}
    </div>;
}

export function TurnViewImpl(props: TurnViewProps): React.ReactElement {
    const { messages, targetMessageId, hideReasoning, disclosures, onDisclosureChange } = props;
    const previousModelRef = React.useRef<TranscriptModel | undefined>(undefined);
    const model = React.useMemo(() => {
        const next = buildTranscriptModel(messages, props.active, previousModelRef.current);
        previousModelRef.current = next;
        return next;
    }, [messages, props.active]);
    const { idByMessage, resultByCall, pairedToolResults } = model;
    const turns = React.useMemo(() => conversationTurns(model.segments), [model.segments]);

    const renderMessage = (message: AgentMessage, key: string, hiddenCalls?: ReadonlySet<ContentBlock>, sequenceToggle?: { call: ContentBlock; node: React.ReactNode }) => {
        if (pairedToolResults.has(message)) return null;
        const messageId = idByMessage.get(message);
        const target = Boolean(messageId && messageId === targetMessageId);
        if (message.role === 'toolResult' || message.role === 'compactionSummary' || message.role === 'branchSummary') {
            const stateKey = `tool:${messageIdentity(message, messageId)}`;
            return <article
                id={messageId ? `arkcode-agents-message-${messageId}` : undefined}
                data-message-id={messageId}
                data-message-role={message.role}
                className={`arkcode-agents-source-message ${target ? 'arkcode-agents-permalink-target' : ''}`}
                key={key}
            >
                <ToolCallRow
                    metaMessage={message}
                    result={message.role === 'toolResult' ? message : undefined}
                    summaryMessage={message.role === 'toolResult' ? undefined : message}
                    messageId={messageId}
                    target={target}
                    stateKey={stateKey}
                    disclosureOpen={disclosures[stateKey]}
                    onDisclosureChange={onDisclosureChange}
                    onImageOpen={props.onImageOpen}
                    onCopyMessageLink={props.onCopyMessageLink}
                    onSessionLink={props.onSessionLink}
                    onFileOpen={props.onFileOpen}
                    fileBasePath={props.fileBasePath}
                    subagentRuns={props.subagentRuns}
                    questions={props.questions}
                    onReviewMemory={props.onReviewMemory}
                />
            </article>;
        }
        const view = <MessageView
            {...props}
            message={message}
            messageId={messageId}
            target={target}
            hiddenCalls={hiddenCalls}
            sequenceToggle={sequenceToggle}
            hideReasoning={hideReasoning || hiddenCalls !== undefined}
            resultByCall={resultByCall}
            idByMessage={idByMessage}
            key={key}
        />;
        if (!isSteeringUser(message)) return view;
        return <div className="arkcode-agents-steering-message" data-steering="true" key={key}>
            <div className="arkcode-agents-steering-marker" title="This message steered the running reply">
                <AgentsIcon name="sparkles" size={12} />Steering
            </div>
            {view}
        </div>;
    };

    const renderToolGroups = (items: AgentMessage[], segmentKey: string) => (model.groupsBySegment.get(segmentKey) ?? buildToolCallGroups(items, pairedToolResults, resultByCall)).map((group, groupIndex) => {
        if (group.type === 'message') return renderMessage(group.message, `message-${groupIndex}`);
        const first = group.messages[0];
        const firstCallId = group.calls[0]?.id || 0;
        const stateKey = `tool-sequence:${first.entryId || first.messageId || groupIndex}:${firstCallId}`;
        const target = Boolean(targetMessageId && (group.messages.some(message => message.messageId === targetMessageId) || group.calls.some(call => resultByCall.get(call)?.messageId === targetMessageId)));
        return <ToolCallSequence
            group={group}
            resultByCall={resultByCall}
            questions={props.questions}
            hideReasoning={hideReasoning}
            target={target}
            stateKey={stateKey}
            disclosureOpen={disclosures[stateKey]}
            onDisclosureChange={onDisclosureChange}
            key={stateKey}
        >{(hiddenCalls, sequenceToggle) => group.messages.map((message, index) => renderMessage(message, `${stateKey}-${index}`, hiddenCalls, sequenceToggle))}</ToolCallSequence>;
    });

    return <ConversationWindow
        key={props.sessionId}
        sessionId={props.sessionId}
        turns={turns}
        reveal={props.revealHistory || Boolean(targetMessageId)}
        restore={props.restorePosition}
        onChange={props.onWindowChange}
    >
        {(segment, index) => {
            // Segment keys contain transcript offsets; local keys survive an earlier page insertion.
            const key = `${segment.type}-${index}`;
            if (segment.type === 'message' && segment.message.role === 'user') return renderMessage(segment.message, key);
            const turnHeader = segment.type !== 'warning' && segment.aiStart
                ? <div className="arkcode-agents-ai-turn-header">
                    <div className="arkcode-agents-ai-turn-avatar"><AgentsIcon name="sparkles" size={16} /></div>
                    <div className="arkcode-agents-ai-turn-label">{props.roles.assistant}</div>
                </div>
                : null;
            if (segment.type === 'message') {
                return <div className={`arkcode-agents-feed-segment ${segment.aiStart ? 'start' : ''}`} key={key}>
                    {turnHeader}
                    <div className="arkcode-agents-feed-content">{renderMessage(segment.message, key)}</div>
                </div>;
            }
            if (segment.type === 'collapsed') {
                const firstMessage = segment.messages[0];
                const stateKey = `run:${firstMessage?.entryId || firstMessage?.messageId || segment.key}`;
                return <div className={`arkcode-agents-feed-segment ${segment.aiStart ? 'start' : ''}`} key={key}>
                    {turnHeader}
                    <div className="arkcode-agents-feed-content">
                        <RunCollapse
                            active={segment.active}
                            duration={segment.duration}
                            toolMessages={segment.toolMessages}
                            target={segment.messages.some(message => message.messageId === targetMessageId)}
                            stateKey={stateKey}
                            disclosureOpen={disclosures[stateKey]}
                            onDisclosureChange={onDisclosureChange}
                            proposalIds={runProposalIds(segment.messages, model.callNameByResult)}
                            onReviewMemory={props.onReviewMemory}
                        >{renderToolGroups(segment.messages, segment.key)}</RunCollapse>
                    </div>
                </div>;
            }
            return <div className="arkcode-agents-feed-segment" key={key}>
                <div className="arkcode-agents-feed-content">
                    <div className="arkcode-agents-turn-warning" role="status">
                        <AgentsIcon name="warning" size={14} />
                        <div className="arkcode-agents-turn-warning-copy">
                            <strong>{segment.title}</strong>
                            {segment.detail && <span>{segment.detail}</span>}
                        </div>
                    </div>
                </div>
            </div>;
        }}
    </ConversationWindow>;
}

export const TurnView = React.memo(TurnViewImpl);
