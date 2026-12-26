import * as React from 'react';
import type { AgentMessage, ContentBlock } from '../../common/agents-types';
import { AgentsIcon } from '../icons';
import { contentBlocks } from './conversation-segments';
import { formatNumber, hasAssistantFooterContent, hasTextFeedContent, messageMarkdown } from './conversation-format';
import { Markdown } from './markdown';
import { PreviewImage } from './preview-image';
import type { ParsedSessionLink } from './markdown';
import { isImageAttachmentName, userMessageParts, type UserMessageAttachment, type UserMessagePart } from './user-message-text';
import { ReferenceCard } from './reference-card';
import { MemoryReviewAction, MessageTime, ToolCallRow, pendingMemoryProposalId, type QuestionHandlers } from './tool-call';
import { useHasOpened } from './lazy-details';
import type { SubagentRun } from '../../common/subagent-types';

/** Branch operations offered on messages that carry a session entry id. */
export interface MessageBranchActions {
    /** Entry id of the latest user message that the service currently allows to roll back, if any. */
    rollbackEntryId?: string;
    /** A rolled back message is waiting to be restored or replaced. */
    rollbackPending: boolean;
    busy: boolean;
    onFork: (entryId: string) => void;
    onRollback: (entryId: string) => void;
}

export interface MessageViewProps {
    message: AgentMessage;
    messageId?: string;
    target: boolean;
    targetMessageId?: string;
    hideReasoning: boolean;
    roles: { user: string; assistant: string };
    branches?: MessageBranchActions;
    hiddenCalls?: ReadonlySet<ContentBlock>;
    /** Toggle of the surrounding tool sequence, rendered before the call that owns it. */
    sequenceToggle?: { call: ContentBlock; node: React.ReactNode };
    resultByCall: ReadonlyMap<ContentBlock, AgentMessage>;
    idByMessage: ReadonlyMap<AgentMessage, string | undefined>;
    disclosures: Record<string, boolean>;
    onDisclosureChange: (key: string, open: boolean) => void;
    onImageOpen: (source: string, alt: string) => void;
    onCopyMarkdown: (text: string) => void;
    onCopyMessageLink: (messageId: string) => void;
    onSessionLink: (link: ParsedSessionLink) => void;
    onFileOpen: (path: string) => void;
    /** Opens the source of a reference part from its card. */
    onReferenceOpen: (locator: string, quote: string) => void;
    /** Directory that relative file links resolve against; the Session working directory. */
    fileBasePath?: string;
    /** Present when the host can open provider credentials from a failed response. */
    onOpenProviderSettings?: () => void;
    /** Opens the pending suggestion of a `memory_propose` result; the row hides the action without it. */
    onReviewMemory?: (proposalId: string) => void;
    subagentRuns: readonly SubagentRun[];
    questions: QuestionHandlers;
}

function messageIdentity(message: AgentMessage, messageId: string | undefined): string {
    return message.entryId || messageId || `${message.role}-${message.timestamp || 'pending'}`;
}

function ThinkingBlock(props: {
    source: string;
    open: boolean;
    stateKey: string;
    onDisclosureChange: (key: string, open: boolean) => void;
    onImageOpen: (source: string, alt: string) => void;
    onFileOpen: (path: string) => void;
    fileBasePath?: string;
    onSessionLink: (link: ParsedSessionLink) => void;
    streaming: boolean;
}): React.ReactElement {
    const opened = useHasOpened(props.open);
    return <details open={props.open} className="arkcode-agents-thinking arkcode-agents-text-block" onToggle={event => {
        if (event.currentTarget.open !== props.open) props.onDisclosureChange(props.stateKey, event.currentTarget.open);
    }}>
        <summary>Reasoning</summary>
        {opened && <Markdown source={props.source} className="arkcode-agents-message-markdown arkcode-agents-thinking-markdown" fileBasePath={props.fileBasePath} onImageOpen={props.onImageOpen} onFileOpen={props.onFileOpen} onSessionLink={props.onSessionLink} streaming={props.streaming} />}
    </details>;
}

/**
 * Synthetic project instruction message. The text is injected by the service, so the card keeps it
 * out of the reading flow and shows its size in the header.
 */
function ProjectInstructionsBlock(props: {
    text: string;
    open: boolean;
    stateKey: string;
    onDisclosureChange: (key: string, open: boolean) => void;
}): React.ReactElement {
    const opened = useHasOpened(props.open);
    return <details className="arkcode-agents-instructions" open={props.open} onToggle={event => {
        if (event.currentTarget.open !== props.open) props.onDisclosureChange(props.stateKey, event.currentTarget.open);
    }}>
        <summary>
            <AgentsIcon name="file" size={14} />
            <span>Project instructions added to this session</span>
            <small>{props.text.length} characters</small>
        </summary>
        {opened && <pre>{props.text || 'No instruction text was recorded.'}</pre>}
    </details>;
}

/** Ignore the transcript-wide lookup maps while this message's own pairing is unchanged. */
function pairingUnchanged(previous: MessageViewProps, next: MessageViewProps): boolean {
    if (previous.resultByCall === next.resultByCall && previous.idByMessage === next.idByMessage) return true;
    const blocks = contentBlocks(next.message.content);
    for (const block of blocks) {
        if (block.type !== 'toolCall') continue;
        const before = previous.resultByCall.get(block);
        const after = next.resultByCall.get(block);
        if (before !== after) return false;
        if (after && previous.idByMessage.get(after) !== next.idByMessage.get(after)) return false;
    }
    return true;
}

function sameMessageViewProps(previous: MessageViewProps, next: MessageViewProps): boolean {
    return previous.message === next.message
        && previous.messageId === next.messageId
        && previous.target === next.target
        && previous.targetMessageId === next.targetMessageId
        && previous.hideReasoning === next.hideReasoning
        && previous.roles === next.roles
        && previous.branches === next.branches
        && previous.hiddenCalls === next.hiddenCalls
        && previous.sequenceToggle === next.sequenceToggle
        && previous.disclosures === next.disclosures
        && previous.subagentRuns === next.subagentRuns
        && previous.questions === next.questions
        && previous.onDisclosureChange === next.onDisclosureChange
        && previous.onImageOpen === next.onImageOpen
        && previous.onCopyMarkdown === next.onCopyMarkdown
        && previous.onCopyMessageLink === next.onCopyMessageLink
        && previous.onSessionLink === next.onSessionLink
        && previous.onFileOpen === next.onFileOpen
        && previous.onReferenceOpen === next.onReferenceOpen
        && previous.fileBasePath === next.fileBasePath
        && previous.onOpenProviderSettings === next.onOpenProviderSettings
        && pairingUnchanged(previous, next);
}

function FeedTextMeta(props: { message: AgentMessage; messageId?: string; assistantLabel: string; onCopyMessageLink: (messageId: string) => void }): React.ReactElement {
    const { message } = props;
    const completed = message.role !== 'assistant' || Boolean(message.stopReason && message.stopReason !== 'pending');
    const usedTokens = message.usage?.totalTokens || (message.usage ? message.usage.input + message.usage.output + message.usage.cacheRead + message.usage.cacheWrite : 0);
    const contextPercent = message.contextWindow && usedTokens ? usedTokens / message.contextWindow * 100 : undefined;
    return <div className="arkcode-agents-text-meta">
        {props.messageId && <div className="arkcode-agents-source-links">
            <button
                type="button"
                className="arkcode-agents-message-link-button"
                title={`Copy link to message ${props.messageId}`}
                onClick={() => props.onCopyMessageLink(props.messageId!)}
            ><code>{props.assistantLabel}</code><AgentsIcon name="link" size={12} /></button>
        </div>}
        {completed && <div className="arkcode-agents-text-metrics">
            <span>{message.responseModel || message.model || 'Unknown model'}</span>
            {message.contextWindow && <span>Context {contextPercent?.toFixed(1) || '0.0'}%</span>}
            {message.usage && <span>I/{formatNumber(message.usage.input)} O/{formatNumber(message.usage.output)}</span>}
        </div>}
    </div>;
}

/**
 * Five-line clamp of the text blocks of a user message. The clamp is a visual limit: the text keeps
 * its place in the document, so it stays selectable and copyable. The toggle renders only when the
 * text is taller than the clamp, and the height is measured after layout together with a hidden
 * limit element, so a short message never flashes a toggle.
 */
function UserMessageClamp(props: {
    expanded: boolean;
    onExpandedChange: (expanded: boolean) => void;
    children: React.ReactNode;
}): React.ReactElement {
    const clampRef = React.useRef<HTMLDivElement>(null);
    const contentRef = React.useRef<HTMLDivElement>(null);
    const limitRef = React.useRef<HTMLDivElement>(null);
    const [overflowing, setOverflowing] = React.useState(false);
    React.useLayoutEffect(() => {
        const clamp = clampRef.current;
        const content = contentRef.current;
        const limit = limitRef.current;
        if (!clamp || !content || !limit) return undefined;
        /* The limit element carries the collapsed height as one styled box, so the measurement
         * holds in both states and does not depend on the current max-height. */
        const measure = (): void => {
            const height = limit.offsetHeight;
            if (!height) return;
            setOverflowing(content.scrollHeight > height + 1);
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(clamp);
        observer.observe(content);
        return () => observer.disconnect();
    }, []);
    return <>
        <div ref={clampRef} className={`arkcode-agents-user-clamp ${props.expanded ? 'expanded' : 'collapsed'} ${overflowing ? 'arkcode-agents-user-clamp-overflow' : ''}`}>
            <div ref={contentRef} className="arkcode-agents-user-clamp-content">{props.children}</div>
            <div ref={limitRef} className="arkcode-agents-user-clamp-limit" aria-hidden="true" />
        </div>
        {overflowing && <button
            type="button"
            className="arkcode-agents-user-clamp-toggle"
            aria-expanded={props.expanded}
            onClick={() => props.onExpandedChange(!props.expanded)}
        >{props.expanded ? 'Show less' : 'Show more'}</button>}
    </>;
}

/**
 * An attached image of a user message. A click expands the image in place, so the reading position
 * stays in the conversation; the lightbox stays reserved for images that a tool call produced.
 */
function UserMessageImage(props: { source: string; number?: number }): React.ReactElement {
    const [expanded, setExpanded] = React.useState(false);
    const alt = props.number ? `Attached image ${props.number}` : 'Attached image';
    return <button
        type="button"
        className={`arkcode-agents-message-image-button arkcode-agents-user-message-image ${expanded ? 'arkcode-agents-user-message-image-expanded' : ''}`}
        aria-expanded={expanded}
        title={expanded ? 'Collapse image' : 'Expand image'}
        onClick={() => setExpanded(value => !value)}
    >
        <PreviewImage className="arkcode-agents-message-image" source={props.source} alt={alt} />
        {props.number ? <span className="arkcode-agents-message-image-index" aria-hidden="true">{props.number}</span> : undefined}
    </button>;
}

/** Assistant fork button for one session entry; nothing renders without a branch handler. */
export function ForkAction(props: { entryId?: string; branches?: MessageBranchActions }): React.ReactElement | null {
    const { entryId, branches } = props;
    if (!branches || !entryId) return null;
    return <button
        type="button"
        className="arkcode-agents-branch-button"
        title="Fork from here"
        aria-label="Fork from here"
        disabled={branches.busy}
        onClick={() => branches.onFork(entryId)}
    ><AgentsIcon name="fork" size={14} /></button>;
}

/** User rollback button for one session entry; nothing renders without a branch handler. */
export function RollbackAction(props: { entryId?: string; branches?: MessageBranchActions }): React.ReactElement | null {
    const { entryId, branches } = props;
    if (!branches || !entryId) return null;
    const rollbackAllowed = !branches.rollbackPending && branches.rollbackEntryId === entryId;
    const rollbackTitle = branches.rollbackPending
        ? 'Restore the rolled back message before rolling back again'
        : branches.rollbackEntryId === undefined
            ? 'Wait for the session to finish before rolling back'
            : rollbackAllowed ? 'Roll back to here' : 'Only the latest user message can be rolled back';
    return <button
        type="button"
        className="arkcode-agents-branch-button"
        title={rollbackTitle}
        aria-label="Roll back to here"
        disabled={branches.busy || !rollbackAllowed}
        onClick={() => branches.onRollback(entryId)}
    ><AgentsIcon name="rotate-ccw" size={14} /></button>;
}

export function MessageViewImpl(props: MessageViewProps): React.ReactElement {
    const { message, messageId, target, hideReasoning, roles, disclosures, onDisclosureChange } = props;
    const identity = messageIdentity(message, messageId);
    if (message.instructions === true) {
        const instructionsKey = `instructions:${identity}`;
        return <article
            id={messageId ? `arkcode-agents-message-${messageId}` : undefined}
            data-message-id={messageId}
            data-message-role="instructions"
            className={`arkcode-agents-source-message arkcode-agents-instructions-message ${target ? 'arkcode-agents-permalink-target' : ''}`}
        >
            <ProjectInstructionsBlock
                text={messageMarkdown(message)}
                open={disclosures[instructionsKey] ?? false}
                stateKey={instructionsKey}
                onDisclosureChange={onDisclosureChange}
            />
        </article>;
    }
    const infoKey = `info:${identity}`;
    const infoOpen = disclosures[infoKey] ?? false;
    const contentBlocksOfMessage = contentBlocks(message.content);
    // A user message numbers its images in block order, so the numbers match the composer chips of
    // the draft that sent them. Results of a tool call are not part of that draft and stay unnumbered.
    const imageNumbers = new Map<number, number>();
    if (message.role === 'user') {
        let imageNumber = 0;
        contentBlocksOfMessage.forEach((block, index) => {
            if (block.type === 'image' && block.data && block.mimeType) imageNumbers.set(index, ++imageNumber);
        });
    }
    const streaming = message.role === 'assistant' && (!message.stopReason || message.stopReason === 'pending');
    const assistantError = message.role === 'assistant' && message.stopReason === 'error' ? message.errorMessage || 'Unknown response error' : undefined;
    const credentialError = Boolean(assistantError && /invalid_grant|oauth|refresh token|refresh failed|unauthorized|authentication|credentials?|401/i.test(assistantError));

    const renderBlock = (block: ContentBlock, index: number) => {
        if (block.type === 'text') {
            return block.text?.trim()
                ? <Markdown source={block.text} className="arkcode-agents-message-markdown arkcode-agents-text-block" fileBasePath={props.fileBasePath} onImageOpen={props.onImageOpen} onFileOpen={props.onFileOpen} onSessionLink={props.onSessionLink} streaming={streaming} key={index} />
                : null;
        }
        if (block.type === 'image' && block.data && block.mimeType) {
            const source = `data:${block.mimeType};base64,${block.data}`;
            const number = imageNumbers.get(index);
            return <button type="button" className="arkcode-agents-message-image-button arkcode-agents-text-block" onClick={() => props.onImageOpen(source, 'Attached image')} key={index}>
                <PreviewImage className="arkcode-agents-message-image" source={source} alt={number ? `Attached image ${number}` : 'Attached image'} />
                {number ? <span className="arkcode-agents-message-image-index" aria-hidden="true">{number}</span> : undefined}
            </button>;
        }
        if (block.type === 'thinking') {
            if (hideReasoning || !block.thinking?.trim()) return null;
            const stateKey = `reasoning:${identity}:${index}`;
            return <ThinkingBlock
                key={index}
                source={block.thinking}
                open={disclosures[stateKey] ?? false}
                stateKey={stateKey}
                onDisclosureChange={onDisclosureChange}
                onImageOpen={props.onImageOpen}
                onFileOpen={props.onFileOpen}
                fileBasePath={props.fileBasePath}
                onSessionLink={props.onSessionLink}
                streaming={streaming}
            />;
        }
        if (block.type === 'toolCall') {
            const result = props.resultByCall.get(block);
            const resultMessageId = result ? props.idByMessage.get(result) : undefined;
            const stateKey = `tool:${block.id || `${identity}:${index}`}`;
            const hidden = props.hiddenCalls?.has(block);
            return <React.Fragment key={index}>
                {props.sequenceToggle?.call === block && props.sequenceToggle.node}
                <div hidden={hidden} className="arkcode-agents-tool-call-slot">
                    <ToolCallRow
                        call={block}
                        callTimestamp={message.timestamp}
                        metaMessage={message}
                        result={result}
                        messageId={messageId}
                        resultMessageId={resultMessageId}
                        target={target || Boolean(resultMessageId && resultMessageId === props.targetMessageId)}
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
                        onReviewMemory={hidden ? undefined : props.onReviewMemory}
                    />
                </div>
            </React.Fragment>;
        }
        return null;
    };

    if (message.role === 'user') {
        const clampKey = `clamp:${identity}`;
        // A permalink target starts expanded, so the linked message shows its whole text.
        const clampExpanded = disclosures[clampKey] ?? target;
        const textBlocks: { block: ContentBlock; index: number }[] = [];
        const otherBlocks: { block: ContentBlock; index: number }[] = [];
        contentBlocksOfMessage.forEach((block, index) => {
            const text = block.type === 'text' && Boolean(block.text);
            (text ? textBlocks : otherBlocks).push({ block, index });
        });
        /* The service appends the saved attachment paths, the composer leaves a marker at every
         * chip and the provider adds an image note. A user message keeps every attachment at the
         * marker position, so text and attachments follow the order of the draft that sent them; an
         * image block without a marker follows the parts, so an old message keeps its images. */
        const parsedBlocks = textBlocks.flatMap(entry => entry.block.type === 'text'
            ? [{ index: entry.index, parsed: userMessageParts(entry.block.text || '') }]
            : []);
        const attachments: UserMessageAttachment[] = [];
        const seenAttachments = new Set<string>();
        for (const entry of parsedBlocks) {
            for (const attachment of entry.parsed.attachments) {
                const key = `${attachment.name}\n${attachment.path}`;
                if (seenAttachments.has(key)) continue;
                seenAttachments.add(key);
                attachments.push(attachment);
            }
        }
        const hasMarkers = parsedBlocks.some(entry => entry.parsed.parts.some(part => part.kind === 'attachment' || part.kind === 'reference'));
        const imageBlocks = otherBlocks.filter(entry => entry.block.type === 'image' && entry.block.data && entry.block.mimeType);
        /* The note lists the payload in send order and the composer numbered the markers in the same
         * order, so the i-th image entry of the note owns the i-th image block. */
        const imageEntryIndex = new Map<number, number>();
        let imageEntryCount = 0;
        attachments.forEach((attachment, index) => {
            if (isImageAttachmentName(attachment.name)) imageEntryIndex.set(index + 1, imageEntryCount++);
        });
        const imageBlockByNumber = new Map<number, { block: ContentBlock; index: number }>();
        const inlineImageBlocks = new Set<number>();
        if (hasMarkers) {
            for (const [number, entryIndex] of imageEntryIndex) {
                const entry = imageBlocks[entryIndex];
                if (!entry) continue;
                imageBlockByNumber.set(number, entry);
                inlineImageBlocks.add(entry.index);
            }
        }
        const extraImageBlocks = imageBlocks.filter(entry => !inlineImageBlocks.has(entry.index));
        /* The deduplicated file row stays for messages that carry no markers, so a historical message
         * keeps its non-image attachments visible; a new message already shows every chip inline. */
        const fileReferences = attachments.filter(attachment => !isImageAttachmentName(attachment.name));
        const renderUserImage = (entry: { block: ContentBlock; index: number }): React.ReactNode => {
            if (entry.block.type !== 'image' || !entry.block.data || !entry.block.mimeType) return null;
            return <UserMessageImage
                key={`image-${entry.index}`}
                source={`data:${entry.block.mimeType};base64,${entry.block.data}`}
                number={imageNumbers.get(entry.index)}
            />;
        };
        const renderPart = (blockIndex: number, part: UserMessagePart, partIndex: number): React.ReactNode => {
            if (part.kind === 'text') {
                if (!part.text.trim()) return null;
                return <Markdown
                    source={part.text}
                    className="arkcode-agents-message-markdown arkcode-agents-text-block"
                    fileBasePath={props.fileBasePath}
                    onImageOpen={props.onImageOpen}
                    onFileOpen={props.onFileOpen}
                    onSessionLink={props.onSessionLink}
                    key={`${blockIndex}-${partIndex}`}
                />;
            }
            if (part.kind === 'reference') {
                return <ReferenceCard
                    key={`${blockIndex}-${partIndex}`}
                    part={part}
                    onOpen={props.onReferenceOpen}
                />;
            }
            const image = imageBlockByNumber.get(part.number);
            if (image) return renderUserImage(image);
            return <span
                key={`${blockIndex}-${partIndex}`}
                className="arkcode-agents-user-file"
                title={part.name}
                aria-label={part.name}
            >
                <AgentsIcon name="file" size={12} />
                <span className="arkcode-agents-user-file-name">{part.name}</span>
            </span>;
        };
        const parts = parsedBlocks
            .flatMap(entry => entry.parsed.parts.map((part, partIndex) => renderPart(entry.index, part, partIndex)))
            .filter((node): node is React.ReactElement => Boolean(node));
        const textFlow = parts.length ? <div className="arkcode-agents-user-parts">{parts}</div> : null;
        /* An inline attachment or an image breaks the reading height, so the five-line clamp applies
         * only to a message that has neither. */
        const clampable = !hasMarkers && imageBlocks.length === 0;
        return <article
            id={messageId ? `arkcode-agents-message-${messageId}` : undefined}
            data-message-id={messageId}
            data-message-role={message.role}
            className={`arkcode-agents-source-message arkcode-agents-user-message ${target ? 'arkcode-agents-permalink-target' : ''}`}
        >
            <div className="arkcode-agents-user-header">
                <div className="arkcode-agents-user-identity">
                    <div className="arkcode-agents-user-avatar"><AgentsIcon name="user" size={16} /></div>
                    <div className="arkcode-agents-user-label">{roles.user}</div>
                </div>
                {Boolean(messageId || (message.entryId && props.branches)) && <div className="arkcode-agents-user-actions">
                    {messageId && <button type="button" title={`Copy link to message ${messageId}`} aria-label={`Copy link to message ${messageId}`} onClick={() => props.onCopyMessageLink(messageId)}>
                        <AgentsIcon name="link" size={12} />
                    </button>}
                    <RollbackAction entryId={message.entryId} branches={props.branches} />
                </div>}
            </div>
            <div className="arkcode-agents-message-content">
                {clampable && textFlow
                    ? <UserMessageClamp
                        expanded={clampExpanded}
                        onExpandedChange={expanded => onDisclosureChange(clampKey, expanded)}
                    >{textFlow}</UserMessageClamp>
                    : textFlow}
                {!hasMarkers && fileReferences.length > 0 && <div className="arkcode-agents-user-files" role="list">
                    {fileReferences.map(file => <span
                        key={`${file.name}\n${file.path}`}
                        className="arkcode-agents-user-file"
                        role="listitem"
                        title={file.name}
                        aria-label={file.name}
                    >
                        <AgentsIcon name="file" size={12} />
                        <span className="arkcode-agents-user-file-name">{file.name}</span>
                    </span>)}
                </div>}
                {extraImageBlocks.map(renderUserImage)}
            </div>
        </article>;
    }

    const hasText = hasTextFeedContent(message);
    const showFooter = hasAssistantFooterContent(message);
    const hasVisibleBlock = contentBlocksOfMessage.some(block => {
        if (block.type === 'toolCall') return !props.hiddenCalls?.has(block);
        if (block.type === 'text') return Boolean(block.text?.trim());
        if (block.type === 'image') return Boolean(block.data && block.mimeType);
        return block.type === 'thinking' && !hideReasoning && Boolean(block.thinking?.trim());
    });
    // Keep pending actions accessible outside the hidden slots of their completed calls.
    const proposalIds = props.hiddenCalls?.size && props.onReviewMemory ? contentBlocksOfMessage.flatMap(block => {
        if (!props.hiddenCalls?.has(block)) return [];
        const id = pendingMemoryProposalId(props.resultByCall.get(block), block.name);
        return id ? [id] : [];
    }) : [];
    const toggleInMessage = Boolean(props.sequenceToggle && contentBlocksOfMessage.includes(props.sequenceToggle.call));
    const forkAction = message.role === 'assistant' && message.entryId && props.branches
        ? <ForkAction entryId={message.entryId} branches={props.branches} />
        : null;
    const body = <div className="arkcode-agents-message-content">
        {contentBlocksOfMessage.map(renderBlock)}
        {proposalIds.map(id => <MemoryReviewAction key={id} proposalId={id} onReviewMemory={props.onReviewMemory} />)}
        {assistantError && <div className="arkcode-agents-assistant-error" role="status"><AgentsIcon name="warning" size={14} /><span>{assistantError}</span>{credentialError && props.onOpenProviderSettings && <button type="button" className="arkcode-agents-error-action" onClick={props.onOpenProviderSettings}>Provider settings</button>}</div>}
    </div>;
    return <article
        hidden={!hasVisibleBlock && !assistantError && proposalIds.length === 0 && !toggleInMessage}
        id={messageId ? `arkcode-agents-message-${messageId}` : undefined}
        data-message-id={messageId}
        data-message-role={message.role}
        className={`arkcode-agents-source-message arkcode-agents-ai-message ${target ? 'arkcode-agents-permalink-target' : ''}`}
    >
        {hasText
            ? <div className="arkcode-agents-ai-text-body">
                {body}
                {showFooter && <div className="arkcode-agents-text-footer">
                    {infoOpen && <FeedTextMeta message={message} messageId={messageId} assistantLabel={roles.assistant} onCopyMessageLink={props.onCopyMessageLink} />}
                    <div className="arkcode-agents-text-actions">
                        <MessageTime timestamp={message.timestamp} />
                        {forkAction}
                        {message.entryId && <button type="button" title="Copy Markdown" aria-label="Copy Markdown" disabled={!contentBlocksOfMessage.some(block => block.type === 'text' && block.text)} onClick={() => props.onCopyMarkdown(messageMarkdown(message))}>
                            <AgentsIcon name="copy" size={14} />
                        </button>}
                        <button
                            type="button"
                            title={infoOpen ? 'Hide message information' : 'Show message information'}
                            aria-label={infoOpen ? 'Hide message information' : 'Show message information'}
                            aria-expanded={infoOpen}
                            onClick={() => onDisclosureChange(infoKey, !infoOpen)}
                        ><AgentsIcon name="info" size={14} /></button>
                    </div>
                </div>}
            </div>
            : <>{body}</>}
    </article>;
}

export const MessageView = React.memo(MessageViewImpl, sameMessageViewProps);
