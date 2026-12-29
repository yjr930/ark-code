import * as React from 'react';
import { parseReferenceLocator, type Reference } from '@arkcode/references';
import './session-parity.css';
import type {
    AgentSnapshot,
    CacheRetentionValue,
    ModelPresetSettings,
    ModelSpeed,
    SessionActivity,
    SessionInfo,
    ToolApprovalRequest
} from '../../common/agents-types';
import type { OutboxMessage } from '../../common/outbox';
import type { QuestionAnswer } from '../../common/questions';
import { isSubagentActive } from '../../common/subagent-types';
import { AgentsClientStore, useAgentsClientState, useAgentsSession } from '../client/agents-client';
import { PopoverSelect } from '../controls/popover-select';
import { AgentsIcon } from '../icons';
import { SESSION_FIND_SHORTCUT } from '../keyboard';
import { AgentsNameDialog } from '../dialog';
import { sessionDisplayTitle } from '../session-list';
import { readStored, useAgentsUi, writeStored } from '../platform';
import { ApprovalCard } from './approval-card';
import { BackgroundQuestions } from './background-questions';
import { compactDuration, errorText, formatNumber, messageMarkdown } from './conversation-format';
import { ConversationContextMenu, type ConversationContextMenuItem } from './conversation-context-menu';
import { quoteFromSelection, writeReferenceClipboard } from './conversation-reference';
import { readConversationViewState, writeConversationViewState, type ConversationViewState } from './conversation-view-state';
import { clearPendingReferenceHighlight, peekPendingReferenceHighlight } from './reference-highlight';
import { rangesForQuote } from './rendered-text';
import { FILE_LINK_PATH_ATTRIBUTE, type FileLinkResolution } from './file-links';
import { Markdown, MarkdownLineBreaksProvider, parseSessionLink, sessionLinkFor, type ParsedSessionLink } from './markdown';
import { SubagentBadge, SubagentClock, SubagentList, subagentListItems, subagentStateLabel } from './subagent-badge';
import { TurnView } from './turn';
import { rememberTurnPosition, restoredTurnTop } from './conversation-window';
import { registerConversationFindTarget } from './conversation-find';
import { ConversationFindToolContentContext } from './conversation-find-context';
import { SessionFindBar } from './session-find-bar';
import { userMessageText } from './user-message-text';
import { OutboxActionButtons, OutboxStatus, OutboxText, outboxDisplayText, outboxDraft, stageOutboxAttachments } from './composer-queue';
import { serializeDraft } from './composer-segments';
import { copyOutboxText, removeOutboxMessage, resendOutboxMessage, useOutboxMessages } from './outbox-store';

/**
 * A Session without a generated name falls back to the stored first prompt, and the stored prompt
 * keeps the attachment markers of the composer and the attachment list of the service. The title
 * inputs pass the same rewrite the message body uses, so the header never shows an internal note. A
 * title the user chose passes unchanged, because it carries no marker and no note.
 */
function titleInput(raw?: string): string | undefined {
    return raw ? userMessageText(raw).text : raw;
}

export interface ConversationViewProps {
    client: AgentsClientStore;
    sessionId: string;
    session?: SessionInfo;
    hideReasoning?: boolean;
    markdownLineBreaks?: boolean;
    readOnly?: boolean;
    targetMessageId?: string;
    showHeader?: boolean;
    composer?: React.ReactNode;
    emptyTitle?: string;
    emptyDescription?: React.ReactNode;
    /** Opens the pending suggestion of a `memory_propose` result; the row hides the action without it. */
    onReviewMemory?: (proposalId: string) => void;
    /** Returns from a search result session to the cached search results page. */
    onBackToSearch?: () => void;
}

/** Matches the draft storage key of AgentsComposer so a rolled back message can be edited again. */
const composerDraftKey = (sessionId: string): string => `arkcode.agents.draft.${sessionId}`;

/** Distance in pixels from the bottom that still counts as the bottom of the transcript. */
const bottomThreshold = 96;

/** Name of the CSS Custom Highlight that marks the quote a reference opened. */
const referenceHighlightName = 'arkcode-agents-reference';

interface ConversationContextMenuState {
    reference?: Reference;
    link?: string;
    left: number;
    top: number;
    anchorTop: number;
    range?: Range;
    focusTarget?: HTMLElement;
}

/** Reads the destination of a rendered link, falling back to the path of a file link. */
function linkTargetOf(anchor: Element | null | undefined): string | undefined {
    if (!anchor) return undefined;
    const href = anchor.getAttribute('href');
    if (href) return href;
    return anchor.getAttribute(FILE_LINK_PATH_ATTRIBUTE) ?? undefined;
}

/** Keys that scroll the transcript when the transcript or one of its descendants has the focus. */
const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/** Storage key of the Session information rail; the expanded state survives session switches. */
const sessionRailStorageKey = 'arkcode.agents.sessionInfoRail';

/** Storage key of the conversation width; the reading width survives session switches. */
const conversationWidthStorageKey = 'arkcode.agents.chatWidth';

/** Reading widths of the message column: the content column never grows past the selected width. */
type ConversationWidth = 'compact' | 'wide' | 'full';

const conversationWidths: readonly ConversationWidth[] = ['compact', 'wide', 'full'];

const conversationWidthLabels: Record<ConversationWidth, string> = { compact: 'Compact', wide: 'Wide', full: 'Full' };

function readConversationWidth(value: unknown): ConversationWidth {
    return conversationWidths.includes(value as ConversationWidth) ? value as ConversationWidth : 'wide';
}

/**
 * One name per header status state. The dot and the label span carry the same name, so the light
 * and the text cannot disagree; `ready` is the default look and adds no class.
 */
type StatusTone = 'ready' | 'working' | 'waiting-answer' | 'waiting-approval' | 'error';

function statusToneClass(tone: StatusTone): string {
    return tone === 'ready' ? '' : tone;
}

/** Width of the conversation pane below which the rail starts collapsed. */
const narrowPaneWidth = 720;

/** Duration the model spent in one direction of a request, shown next to the token totals. */
function ModelCallTime(props: { milliseconds?: number; description: string }): React.ReactElement | null {
    if (!props.milliseconds || props.milliseconds <= 0) return null;
    return <span className="arkcode-agents-model-call-time" title={props.description}> / {compactDuration(props.milliseconds)}</span>;
}

function modelSpeedValue(speed: ModelSpeed | undefined): string | undefined {
    if (!speed || speed.ttftMs === undefined || speed.tokensPerSecond === undefined) return undefined;
    const requests = speed.requests === 1 ? '1 request' : `${speed.requests} requests`;
    return `${compactDuration(speed.ttftMs)} · ${speed.live ? '≈' : ''}${speed.tokensPerSecond.toFixed(1)} tok/s · ${requests}${speed.live ? ' · live' : ''}`;
}

/** Compaction or resource reload at the end of the conversation, with its stage and duration. */
function SessionActivityRow(props: { activity: SessionActivity }): React.ReactElement {
    const { activity } = props;
    const running = activity.status === 'running';
    const failed = activity.status === 'error';
    const label = activity.kind === 'reload'
        ? running ? 'Reloading session resources' : failed ? 'Reload failed' : 'Session resources reloaded'
        : running ? 'Compacting context' : failed ? 'Compaction failed' : 'Context compacted';
    return <div className={`arkcode-agents-activity ${activity.kind} ${activity.status}`} role="status" aria-live="polite">
        <span className="arkcode-agents-activity-icon">
            <AgentsIcon name={running ? 'loader' : failed ? 'warning' : activity.kind === 'reload' ? 'refresh' : 'check'} size={14} />
        </span>
        <div className="arkcode-agents-activity-copy">
            <strong>{label}</strong>
            {activity.detail && <span>{activity.detail}</span>}
        </div>
        {!running && activity.durationMs !== undefined && <span className="arkcode-agents-activity-duration">{compactDuration(activity.durationMs)}</span>}
    </div>;
}

interface SessionInfoRailProps {
    sessionInfo?: SessionInfo;
    snapshot?: AgentSnapshot;
    contextPercent: number | null | undefined;
    sessionLink: string;
    linkCopied: boolean;
    /** A run holds the Session, or the reader sees a historical branch. */
    disabled: boolean;
    width: ConversationWidth;
    presets?: ModelPresetSettings;
    onClose: () => void;
    onCopyLink: () => void;
    onSelectWidth: (width: ConversationWidth) => void;
    onSetRetention: (value: CacheRetentionValue) => void;
    onSetPreset: (presetId: string | null) => void;
}

/** Right-hand rail of the conversation: Session facts, the controls a Run does not change, and the link. */
export function SessionInfoRail(props: SessionInfoRailProps): React.ReactElement {
    const { snapshot, sessionInfo, contextPercent, presets } = props;
    const pageStats = snapshot?.stats.scope === 'displayPage';
    const retention = snapshot?.cacheRetention;
    const speed = snapshot?.modelSpeed;
    const speedText = modelSpeedValue(speed);
    const speedTitle = speed && speedText
        ? speed.live
            ? 'Time to first token and output tokens per second of the streaming request; output tokens are estimated'
            : `Median time to first token and total output tokens per second over the last ${speed.requests === 1 ? 'model request' : `${speed.requests} model requests`}`
        : 'No model request measured by this service process';
    const presetsKnown = presets !== undefined;
    const availablePresets = presets?.presets ?? [];
    const defaultPreset = availablePresets.find(preset => preset.id === presets?.defaultPresetId);
    const selectedPreset = snapshot?.modelPresetId ?? '';
    const presetValue = availablePresets.some(preset => preset.id === selectedPreset) ? selectedPreset : '';
    return <aside className="arkcode-agents-session-rail" aria-label="Session information">
        <header className="arkcode-agents-session-rail-head">
            <h3>Session information</h3>
            <button type="button" className="arkcode-agents-title-action" title="Hide session information" aria-label="Hide session information" onClick={props.onClose}>
                <AgentsIcon name="x" size={14} />
            </button>
        </header>
        <div className="arkcode-agents-session-rail-body">
            <dl>
                <div><dt>Created</dt><dd>{sessionInfo?.created ? new Date(sessionInfo.created).toLocaleString() : 'Unknown'}</dd></div>
                <div><dt>Updated</dt><dd>{sessionInfo?.modified ? new Date(sessionInfo.modified).toLocaleString() : 'Unknown'}</dd></div>
                <div><dt>{pageStats ? 'Page messages' : 'Messages'}</dt><dd>{formatNumber(snapshot?.stats.totalMessages ?? sessionInfo?.messageCount ?? 0)}</dd></div>
                <div><dt>Context</dt><dd>{contextPercent === undefined || contextPercent === null ? 'Unknown' : `${contextPercent.toFixed(1)}% · ${formatNumber(snapshot?.stats.contextUsage?.tokens ?? 0)} / ${formatNumber(snapshot?.stats.contextUsage?.contextWindow ?? 0)}`}</dd></div>
                <div>
                    <dt>Cache retention</dt>
                    <dd className="arkcode-agents-rail-control">
                        <span className="arkcode-agents-rail-source">{`${retention?.source === 'session' ? 'Session override' : retention ? 'Default' : 'Unknown'}${retention ? ` · ${retention.value}` : ''}`}</span>
                        <span className="arkcode-agents-rail-toggle-group" role="group" aria-label="Cache retention">
                            {(['short', 'long'] as const).map(value => <button
                                type="button"
                                className={retention?.value === value ? 'active' : ''}
                                aria-pressed={retention?.value === value}
                                disabled={props.disabled || !snapshot}
                                title={`Use ${value} prompt cache retention for this session`}
                                onClick={() => props.onSetRetention(value)}
                                key={value}
                            >{value === 'short' ? 'Short' : 'Long'}</button>)}
                        </span>
                    </dd>
                </div>
                {/* A subagent session delegates with the tier of its parent, so the preset stays hidden. */}
                {!snapshot?.subagents?.managed && <div>
                    <dt>Model preset</dt>
                    <dd className="arkcode-agents-rail-control arkcode-agents-rail-preset-row">
                        <PopoverSelect
                            className="arkcode-agents-rail-preset"
                            ariaLabel="Session model preset"
                            value={presetValue}
                            disabled={props.disabled || !presetsKnown}
                            title={presetsKnown ? undefined : 'Loading the model presets'}
                            direction="down"
                            options={[
                                { value: '', label: defaultPreset ? `Default · ${defaultPreset.name}` : 'Default' },
                                ...availablePresets.map(preset => ({ value: preset.id, label: preset.name }))
                            ]}
                            onChange={value => props.onSetPreset(value || null)}
                        />
                    </dd>
                </div>}
                <div>
                    <dt>{pageStats ? 'Page input tokens' : 'Input total'}</dt>
                    <dd>
                        {formatNumber(snapshot?.stats.tokens.input ?? 0)}
                        <ModelCallTime milliseconds={speed?.inputMs} description="Time spent in model requests before the first token; tool execution, waiting and idle time are excluded" />
                    </dd>
                </div>
                <div>
                    <dt>{pageStats ? 'Page output tokens' : 'Output total'}</dt>
                    <dd>
                        {formatNumber(snapshot?.stats.tokens.output ?? 0)}
                        <ModelCallTime milliseconds={speed?.outputMs} description="Time spent in model requests after the first token; tool execution, waiting and idle time are excluded" />
                    </dd>
                </div>
                <div><dt>Model speed</dt><dd className="arkcode-agents-rail-speed" title={speedTitle}>{speedText ?? '—'}</dd></div>
                <div><dt>{pageStats ? 'Page cost' : 'Cost'}</dt><dd>{snapshot ? `$${formatNumber(snapshot.stats.cost)}` : 'Unknown'}</dd></div>
            </dl>
            <code className="arkcode-agents-session-info-link" title={props.sessionLink}>{props.sessionLink}</code>
            <div className="arkcode-agents-session-rail-actions">
                <span className="arkcode-agents-rail-toggle-group" role="group" aria-label="Conversation width">
                    {conversationWidths.map(width => <button
                        type="button"
                        className={width === props.width ? 'active' : ''}
                        aria-pressed={width === props.width}
                        title={`${conversationWidthLabels[width]} conversation width`}
                        onClick={() => props.onSelectWidth(width)}
                        key={width}
                    >{conversationWidthLabels[width]}</button>)}
                </span>
                <button type="button" onClick={props.onCopyLink}>
                    <AgentsIcon name={props.linkCopied ? 'check' : 'link'} size={14} />
                    {props.linkCopied ? 'Session URL copied' : 'Copy session URL'}
                </button>
            </div>
        </div>
    </aside>;
}

export function ConversationView(props: ConversationViewProps): React.ReactElement {
    const { client, sessionId, session, hideReasoning = false, markdownLineBreaks = true, readOnly = false, targetMessageId } = props;
    const { platform } = useAgentsUi();
    const view = useAgentsSession(client, sessionId);
    const clientState = useAgentsClientState(client);
    const outboxMessages = useOutboxMessages(sessionId);
    const initialViewState = React.useMemo<ConversationViewState | undefined>(() => readConversationViewState(sessionId), [sessionId]);
    const [disclosures, setDisclosures] = React.useState<Record<string, boolean>>(() => initialViewState ? { ...initialViewState.disclosures } : {});
    const [image, setImage] = React.useState<{ source: string; alt: string }>();
    const [renameOpen, setRenameOpen] = React.useState(false);
    const [sessionLinkCopied, setSessionLinkCopied] = React.useState(false);
    /** `null` means the reader made no choice yet, so the pane width decides. */
    const [railChoice, setRailChoice] = React.useState<boolean | null>(null);
    const [chatWidth, setChatWidth] = React.useState<ConversationWidth>('wide');
    const [paneNarrow, setPaneNarrow] = React.useState(false);
    const [stickyUserId, setStickyUserId] = React.useState<string>();
    const [approvalBusyId, setApprovalBusyId] = React.useState<string>();
    const [railBusy, setRailBusy] = React.useState(false);
    const [loadingEarlier, setLoadingEarlier] = React.useState(false);
    const [actionError, setActionError] = React.useState<string>();
    const [questionBusyId, setQuestionBusyId] = React.useState<string>();
    const [subagentOpen, setSubagentOpen] = React.useState(initialViewState?.subagentOpen ?? false);
    const [branchBusy, setBranchBusy] = React.useState<string>();
    const [findOpen, setFindOpen] = React.useState(false);
    const [findRequestKey, setFindRequestKey] = React.useState(0);
    const [findToolContentActive, setFindToolContentActive] = React.useState(false);
    const [composerRevision, setComposerRevision] = React.useState(0);
    const [outboxEdit, setOutboxEdit] = React.useState<OutboxMessage>();
    const [atBottom, setAtBottom] = React.useState(initialViewState?.follow ?? true);
    const [contextMenu, setContextMenu] = React.useState<ConversationContextMenuState>();
    const [contextMenuIndex, setContextMenuIndex] = React.useState(0);
    const pendingReference = peekPendingReferenceHighlight(sessionId);
    const [highlightActive, setHighlightActive] = React.useState(false);
    const highlightTimerRef = React.useRef<number>();
    const sectionRef = React.useRef<HTMLElement>(null);
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const followRef = React.useRef(initialViewState?.follow ?? true);
    const pendingScrollRestoreRef = React.useRef<number | null>(
        initialViewState && !initialViewState.follow && !targetMessageId
            ? initialViewState.scrollTop
            : null
    );
    /** Visible child of the transcript content that keeps its place while the reader is scrolled up. */
    const scrollAnchorRef = React.useRef<{ element: Element; offset: number } | null>(null);
    /** Direction and time of the last wheel, touch, key or scrollbar drag input, in milliseconds. */
    const userScrollIntentRef = React.useRef<{ direction: 'up' | 'down'; at: number } | null>(null);
    /** Offset reported by the last scroll event, used to read the movement direction of a drag. */
    const lastScrollTopRef = React.useRef(0);
    /** Last touch and scrollbar pointer positions, used to detect the direction of a drag. */
    const touchYRef = React.useRef<number>();
    const pointerYRef = React.useRef<number>();
    /** Set while the pointer holds the transcript scrollbar, so a drag keeps owning the scroll. */
    const scrollPointerRef = React.useRef(false);
    /**
     * One frame after a send in which a scroll event must not cancel the follow. A late wheel, a
     * layout adjustment or scroll anchoring can report an upward position before the frame that
     * writes the new bottom, and that report would otherwise stop the follow before it runs.
     */
    const pinScrollRef = React.useRef(false);
    const pinScrollFrameRef = React.useRef<number>();
    const scrolledTargetRef = React.useRef<string>();
    const earlierAnchorRef = React.useRef<{ height: number; top: number; offset: number; messages: unknown } | null>(null);
    const lightboxRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        setRenameOpen(false);
        setSessionLinkCopied(false);
        setFindOpen(false);
        setFindRequestKey(0);
        setHighlightActive(false);
        setOutboxEdit(undefined);
    }, [sessionId]);

    React.useEffect(() => registerConversationFindTarget({
        revealFind: () => {
            setFindOpen(true);
            setFindRequestKey(key => key + 1);
        }
    }), []);

    React.useEffect(() => {
        let cancelled = false;
        void readStored<boolean | null>(platform, sessionRailStorageKey, null).then(value => {
            if (!cancelled) setRailChoice(value);
        });
        return () => {
            cancelled = true;
        };
    }, [platform]);

    React.useEffect(() => {
        let cancelled = false;
        void readStored<unknown>(platform, conversationWidthStorageKey, null).then(value => {
            if (!cancelled) setChatWidth(readConversationWidth(value));
        });
        return () => {
            cancelled = true;
        };
    }, [platform]);

    React.useLayoutEffect(() => {
        const element = sectionRef.current;
        if (!element) return;
        const measure = (): void => setPaneNarrow(element.clientWidth < narrowPaneWidth);
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    const railOpen = railChoice === null ? !paneNarrow : railChoice;
    const toggleRail = (): void => {
        const next = !railOpen;
        setRailChoice(next);
        void writeStored(platform, sessionRailStorageKey, next);
    };
    /** Stores the reading width so the message column keeps the chosen size across sessions. */
    const selectWidth = (width: ConversationWidth): void => {
        setChatWidth(width);
        void writeStored(platform, conversationWidthStorageKey, width);
    };

    React.useEffect(() => {
        // Presets belong to the bound workspace; the rail selector offers the list of that workspace.
        if (!railOpen || clientState.modelPresets) return;
        void client.loadModelPresets(clientState.workspace?.id).catch(failure => setActionError(errorText(failure, 'Cannot load the model presets.')));
    }, [client, clientState.modelPresets, clientState.workspace?.id, railOpen]);

    const snapshot = view.snapshot;
    const messages = React.useMemo(() => snapshot?.messages.filter(message => message.role !== 'system') ?? [], [snapshot?.messages]);
    const subagentRuns = React.useMemo(
        () => (snapshot?.subagents?.origin ? snapshot.subagents.parentRuns : snapshot?.subagents?.runs) || [],
        [snapshot?.subagents]
    );
    const subagentItems = React.useMemo(() => subagentListItems(subagentRuns), [subagentRuns]);
    const notices = clientState.notices.filter(notice => notice.sessionId === undefined || notice.sessionId === sessionId);
    const projectMode = readOnly || Boolean(snapshot?.subagents?.managed);
    const sessionInfo = session || clientState.sessions.find(item => item.id === sessionId);
    const cwd = sessionInfo?.cwd;
    const cwdRef = React.useRef<string | undefined>(cwd);
    cwdRef.current = cwd;

    React.useEffect(() => {
        client.setReasoningHidden(sessionId, hideReasoning);
        return () => client.setReasoningHidden(sessionId, false);
    }, [client, sessionId, hideReasoning]);

    React.useLayoutEffect(() => () => {
        writeConversationViewState(sessionId, {
            scrollTop: lastScrollTopRef.current,
            follow: followRef.current
        });
    }, [sessionId]);

    React.useLayoutEffect(() => {
        const saved = readConversationViewState(sessionId);
        setDisclosures(saved ? { ...saved.disclosures } : {});
        setActionError(undefined);
        setQuestionBusyId(undefined);
        setSubagentOpen(saved?.subagentOpen ?? false);
        setImage(undefined);
        setLoadingEarlier(false);
        setAtBottom(saved ? saved.follow : true);
        setBranchBusy(undefined);
        setComposerRevision(0);
        setStickyUserId(undefined);
        setApprovalBusyId(undefined);
        setRailBusy(false);
        setContextMenu(undefined);
        setContextMenuIndex(0);
        followRef.current = saved ? saved.follow : true;
        pendingScrollRestoreRef.current = saved && !saved.follow && !targetMessageId
            ? saved.scrollTop
            : null;
        userScrollIntentRef.current = null;
        lastScrollTopRef.current = 0;
        touchYRef.current = undefined;
        pointerYRef.current = undefined;
        scrollPointerRef.current = false;
        scrolledTargetRef.current = undefined;
        earlierAnchorRef.current = null;
        scrollAnchorRef.current = null;
        pinScrollRef.current = false;
        if (pinScrollFrameRef.current !== undefined) {
            cancelAnimationFrame(pinScrollFrameRef.current);
            pinScrollFrameRef.current = undefined;
        }
    }, [sessionId]);

    /**
     * Writes the bottom position within the current layout, so content that grew no longer shows a
     * frame at the old position. The write reports the same position as the last scroll report, so
     * the resulting scroll event keeps the follow mode intact.
     */
    const pinToBottomNow = React.useCallback((element: HTMLDivElement) => {
        if (!followRef.current || scrollPointerRef.current) return;
        const target = element.scrollHeight - element.clientHeight;
        if (element.scrollTop >= target - 1) return;
        lastScrollTopRef.current = target;
        element.scrollTop = target;
        writeConversationViewState(sessionId, { scrollTop: target, follow: true });
    }, [sessionId]);

    /**
     * Records the visible segment within its turn and its distance from the transcript top.
     * Height changes while the reader is scrolled up keep
     * that distance, so the visible content stays where the reader left it. A following transcript
     * clears the anchor.
     */
    const captureScrollAnchor = React.useCallback((element: HTMLDivElement) => {
        if (followRef.current) {
            scrollAnchorRef.current = null;
            return;
        }
        scrollAnchorRef.current = null;
        const content = element.querySelector<HTMLElement>('.arkcode-agents-transcript-content');
        if (!content) return;
        const containerTop = element.getBoundingClientRect().top;
        for (const child of content.querySelectorAll(':scope > :not([data-conversation-window]), :scope > [data-conversation-window] > *')) {
            const rect = child.getBoundingClientRect();
            if (rect.height === 0 || rect.bottom <= containerTop + 1) continue;
            // A scrollbar jump can land in a spacer. The window captures the real row after mount.
            if (child.hasAttribute('data-end')) return;
            const segment = child.hasAttribute('data-turn-key')
                ? Array.from(child.children).find(item => item.getBoundingClientRect().bottom > containerTop + 1) ?? child
                : child;
            scrollAnchorRef.current = { element: segment, offset: segment.getBoundingClientRect().top - containerTop };
            rememberTurnPosition(sessionId, child, containerTop);
            return;
        }
    }, [sessionId]);

    React.useEffect(() => () => {
        if (pinScrollFrameRef.current !== undefined) cancelAnimationFrame(pinScrollFrameRef.current);
    }, []);

    React.useEffect(() => () => {
        if (highlightTimerRef.current !== undefined) {
            window.clearTimeout(highlightTimerRef.current);
            highlightTimerRef.current = undefined;
        }
        const highlights = (globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
        highlights?.delete(referenceHighlightName);
    }, [sessionId]);

    /**
     * A quote carried by a reference arrival becomes a CSS Custom Highlight for three seconds. The
     * effect waits until the snapshot and its messages are rendered, so the target message or the
     * transcript content is in the DOM; browsers without the Highlight API skip the range step.
     */
    React.useEffect(() => {
        if (!snapshot || !pendingReference || peekPendingReferenceHighlight(sessionId) !== pendingReference) return;
        const pending = pendingReference;
        const element = scrollRef.current;
        if (!element) return;
        let root: HTMLElement | null;
        if (pending.messageId) {
            const article = Array.from(element.querySelectorAll<HTMLElement>('.arkcode-agents-transcript-content [data-message-id]'))
                .find(item => item.getAttribute('data-message-id') === pending.messageId);
            if (!article) return;
            root = article.querySelector<HTMLElement>('.arkcode-agents-message-content') ?? article;
        } else {
            root = element.querySelector<HTMLElement>('.arkcode-agents-transcript-content');
            if (!root) return;
        }
        const highlightGlobal = globalThis as unknown as {
            CSS?: { highlights?: Map<string, unknown> };
            Highlight?: new (...ranges: Range[]) => unknown;
        };
        const highlights = highlightGlobal.CSS?.highlights;
        if (highlights && typeof highlightGlobal.Highlight === 'function') {
            const ranges = rangesForQuote(root, pending.quote);
            if (ranges.length > 0) {
                const highlight = new highlightGlobal.Highlight(...ranges);
                highlights.set(referenceHighlightName, highlight);
            }
        }
        clearPendingReferenceHighlight(sessionId);
        // End full-history mode even if the browser cannot highlight or the quote no longer matches.
        setHighlightActive(true);
        if (highlightTimerRef.current !== undefined) window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = window.setTimeout(() => {
            highlights?.delete(referenceHighlightName);
            setHighlightActive(false);
            highlightTimerRef.current = undefined;
        }, 3000);
    }, [sessionId, snapshot, messages, pendingReference]);

    /**
     * Keeps a following transcript at the bottom while its content grows. Content grows without a
     * snapshot change (async markdown rendering, image loads, highlighting, expanded disclosures),
     * so the growth is read from the size of the transcript children instead of from the snapshot.
     * A reader who is scrolled up keeps the visible child in place instead.
     */
    React.useLayoutEffect(() => {
        const element = scrollRef.current;
        if (!element || typeof ResizeObserver === 'undefined') return;
        const resize = new ResizeObserver(() => {
            if (followRef.current) {
                pinToBottomNow(element);
                return;
            }
            if (pendingScrollRestoreRef.current !== null || earlierAnchorRef.current || scrollPointerRef.current) return;
            const anchor = scrollAnchorRef.current;
            if (!anchor || !anchor.element.isConnected || !element.contains(anchor.element)) {
                captureScrollAnchor(element);
                return;
            }
            const currentOffset = anchor.element.getBoundingClientRect().top - element.getBoundingClientRect().top;
            const delta = currentOffset - anchor.offset;
            if (Math.abs(delta) > 0.5) {
                const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
                const target = Math.min(Math.max(element.scrollTop + delta, 0), maxTop);
                if (Math.abs(target - element.scrollTop) > 0.5) {
                    lastScrollTopRef.current = target;
                    element.scrollTop = target;
                    writeConversationViewState(sessionId, { scrollTop: target, follow: false });
                    anchor.offset = anchor.element.getBoundingClientRect().top - element.getBoundingClientRect().top;
                    captureScrollAnchor(element);
                    return;
                }
            }
            anchor.offset = currentOffset;
        });
        const observed = new Set<Element>();
        const syncChildren = (): void => {
            for (const child of Array.from(element.children)) {
                if (observed.has(child)) continue;
                observed.add(child);
                resize.observe(child);
            }
            for (const child of Array.from(observed)) {
                if (child.parentElement === element) continue;
                observed.delete(child);
                resize.unobserve(child);
            }
        };
        const mutation = new MutationObserver(syncChildren);
        resize.observe(element);
        syncChildren();
        mutation.observe(element, { childList: true });
        return () => {
            mutation.disconnect();
            resize.disconnect();
            observed.clear();
        };
    }, [captureScrollAnchor, pinToBottomNow, sessionId]);

    /**
     * Mirrors the chat page: the bar names the last user card whose top has passed the transcript
     * top, so a card that is only partly scrolled out still keeps the bar visible. The loop walks
     * the rendered cards in order and stops at the first card below the top edge; when every card
     * is below it the bar is hidden.
     */
    const updateStickyUser = React.useCallback((element: HTMLDivElement) => {
        const containerTop = element.getBoundingClientRect().top;
        let nextMessageId: string | undefined;
        for (const card of element.querySelectorAll<HTMLElement>('.arkcode-agents-user-message[data-message-id]')) {
            if (card.getClientRects().length === 0) continue;
            if (card.getBoundingClientRect().top > containerTop + 1) break;
            nextMessageId = card.dataset.messageId;
        }
        setStickyUserId(current => current === nextMessageId ? current : nextMessageId);
    }, []);

    /*
     * The bar must follow every layout change, not only scrolling. The transcript resizes with the
     * rail or the width mode, the snapshot replaces the message list, new content grows the list,
     * and the window can change its size. A ResizeObserver covers the transcript and its content; a
     * resize listener covers the window; the dependencies cover each replaced or extended list.
     */
    React.useEffect(() => {
        const element = scrollRef.current;
        if (!element) {
            setStickyUserId(undefined);
            return;
        }
        const update = () => updateStickyUser(element);
        update();
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : undefined;
        observer?.observe(element);
        const content = element.querySelector<HTMLElement>('.arkcode-agents-transcript-content');
        if (content) observer?.observe(content);
        window.addEventListener('resize', update);
        return () => {
            observer?.disconnect();
            window.removeEventListener('resize', update);
        };
    }, [updateStickyUser, snapshot, messages, railOpen, chatWidth, sessionId, targetMessageId, loadingEarlier]);

    /** A spacer replacement may move the viewport without changing the overall content height. */
    const handleWindowChange = React.useCallback((element: HTMLDivElement) => {
        if (pendingScrollRestoreRef.current !== null || earlierAnchorRef.current) return;
        if (followRef.current) pinToBottomNow(element);
        else captureScrollAnchor(element);
        lastScrollTopRef.current = element.scrollTop;
        updateStickyUser(element);
    }, [captureScrollAnchor, pinToBottomNow, updateStickyUser]);

    /** Stops the follow of new output and cancels a send pin. */
    const stopFollowing = React.useCallback(() => {
        followRef.current = false;
        if (pinScrollFrameRef.current !== undefined) {
            cancelAnimationFrame(pinScrollFrameRef.current);
            pinScrollFrameRef.current = undefined;
        }
        pinScrollRef.current = false;
        setAtBottom(false);
        writeConversationViewState(sessionId, { follow: false, scrollTop: lastScrollTopRef.current });
    }, [sessionId]);

    /** Stops follow mode before a find navigation scrolls the transcript to a match. */
    const stopFollowingForFind = React.useCallback(() => {
        followRef.current = false;
        userScrollIntentRef.current = null;
        if (pinScrollFrameRef.current !== undefined) {
            cancelAnimationFrame(pinScrollFrameRef.current);
            pinScrollFrameRef.current = undefined;
        }
        pinScrollRef.current = false;
        setAtBottom(false);
        writeConversationViewState(sessionId, { follow: false });
    }, [sessionId]);

    /**
     * Records an explicit reader scroll direction and stops following an upward scroll at once,
     * before the browser reports the position and before a pending frame can write the bottom.
     */
    const noteUserScroll = React.useCallback((direction: 'up' | 'down', element: HTMLDivElement | null) => {
        if (direction === 'up' && (!element || element.scrollTop <= 0.5)) return;
        userScrollIntentRef.current = { direction, at: performance.now() };
        if (direction === 'up') stopFollowing();
    }, [stopFollowing]);

    /**
     * Follow mode changes only on reader input or an explicit action. A following transcript
     * re-pins itself on layout or scripted scroll reports, and a reader scroll upward always wins
     * over a pending bottom write, even while content grows or within the bottom threshold. A
     * reader who scrolls back down near the bottom resumes following.
     */
    const handleTranscriptScroll = React.useCallback((element: HTMLDivElement) => {
        updateStickyUser(element);
        const previousTop = lastScrollTopRef.current;
        const currentTop = element.scrollTop;
        lastScrollTopRef.current = currentTop;
        const now = performance.now();
        const intent = userScrollIntentRef.current;
        if (intent && now - intent.at >= 400) userScrollIntentRef.current = null;
        const activeIntent = userScrollIntentRef.current;
        const movedUp = currentTop < previousTop - 0.5;
        const movedDown = currentTop > previousTop + 0.5;
        const persist = (): void => writeConversationViewState(sessionId, { scrollTop: lastScrollTopRef.current, follow: followRef.current });
        if (pinScrollRef.current) {
            // A send pins the transcript; a scroll report from before its frame cannot cancel it.
            followRef.current = true;
            userScrollIntentRef.current = null;
            setAtBottom(true);
            persist();
            return;
        }
        const distance = element.scrollHeight - currentTop - element.clientHeight;
        const nearBottom = distance <= bottomThreshold;
        if (followRef.current) {
            if (movedUp && (scrollPointerRef.current || activeIntent?.direction === 'up')) {
                stopFollowing();
                captureScrollAnchor(element);
                return;
            }
            setAtBottom(true);
            // Content growth, reflow or scroll clamping can report a position without reader input;
            // a following transcript returns to the bottom instead of leaving the follow mode.
            pinToBottomNow(element);
            persist();
            return;
        }
        if (movedDown && nearBottom && (scrollPointerRef.current || activeIntent?.direction === 'down')) {
            // The reader scrolled back to the latest output; resume following from here.
            followRef.current = true;
            userScrollIntentRef.current = null;
            setAtBottom(true);
            persist();
            return;
        }
        setAtBottom(false);
        persist();
        // A programmatic restore already recorded its anchor. The rail can change width before
        // the matching scroll event arrives; retain that anchor for the pending ResizeObserver.
        if (movedUp || movedDown || !scrollAnchorRef.current) captureScrollAnchor(element);
    }, [captureScrollAnchor, pinToBottomNow, sessionId, stopFollowing, updateStickyUser]);

    React.useEffect(() => {
        const release = (): void => {
            scrollPointerRef.current = false;
            pointerYRef.current = undefined;
        };
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
        window.addEventListener('blur', release);
        return () => {
            window.removeEventListener('pointerup', release);
            window.removeEventListener('pointercancel', release);
            window.removeEventListener('blur', release);
        };
    }, []);

    React.useLayoutEffect(() => {
        const element = scrollRef.current;
        if (!element || targetMessageId) return;
        const anchor = earlierAnchorRef.current;
        if (!snapshot) {
            earlierAnchorRef.current = null;
            return;
        }
        if (anchor) {
            if (snapshot.messages !== anchor.messages) {
                if (snapshot.messageNumberOffset !== anchor.offset) {
                    element.scrollTop = anchor.top + Math.max(0, element.scrollHeight - anchor.height);
                    lastScrollTopRef.current = element.scrollTop;
                    captureScrollAnchor(element);
                    writeConversationViewState(sessionId, { scrollTop: element.scrollTop, follow: followRef.current });
                    earlierAnchorRef.current = null;
                } else {
                    anchor.height = element.scrollHeight;
                    anchor.top = element.scrollTop;
                    anchor.messages = snapshot.messages;
                }
            }
            return;
        }
        const pendingRestore = pendingScrollRestoreRef.current;
        if (pendingRestore !== null) {
            pendingScrollRestoreRef.current = null;
            const max = Math.max(0, element.scrollHeight - element.clientHeight);
            const restored = pendingRestore === 0 ? 0 : restoredTurnTop(sessionId, element) ?? pendingRestore;
            const top = Math.min(Math.max(restored, 0), max);
            lastScrollTopRef.current = top;
            element.scrollTop = top;
            followRef.current = false;
            setAtBottom(false);
            writeConversationViewState(sessionId, { scrollTop: top, follow: false });
            captureScrollAnchor(element);
            return;
        }
        if (followRef.current) {
            pinToBottomNow(element);
        }
    }, [captureScrollAnchor, pinToBottomNow, sessionId, snapshot, targetMessageId]);

    React.useEffect(() => {
        if (image) lightboxRef.current?.focus();
    }, [image]);

    React.useEffect(() => {
        const element = scrollRef.current;
        if (!element || !targetMessageId || !snapshot) return;
        const key = `${sessionId}:${targetMessageId}`;
        if (scrolledTargetRef.current === key) return;
        const targetSelector = `#arkcode-agents-message-${targetMessageId}`;
        const initialTarget = element.querySelector<HTMLElement>(targetSelector);
        if (!initialTarget) return;
        let frame: number | undefined;
        let cancelled = false;

        const applyTargetScroll = (allowRetry: boolean): void => {
            if (cancelled || scrolledTargetRef.current === key) return;
            const target = element.querySelector<HTMLElement>(targetSelector);
            if (!target) return;
            const targetRect = target.getBoundingClientRect();
            const containerRect = element.getBoundingClientRect();
            const unmeasured = targetRect.height <= 0 || element.clientHeight <= 0;
            if (unmeasured && allowRetry) {
                frame = requestAnimationFrame(() => {
                    frame = undefined;
                    applyTargetScroll(false);
                });
                return;
            }
            scrolledTargetRef.current = key;
            followRef.current = false;
            userScrollIntentRef.current = null;
            setAtBottom(false);
            if (unmeasured) return;
            const stickyHeight = element.querySelector<HTMLElement>('.arkcode-agents-sticky-user')?.getBoundingClientRect().height ?? 0;
            const topMargin = 12;
            const availableHeight = Math.max(0, element.clientHeight - stickyHeight - topMargin);
            const targetTop = targetRect.top - containerRect.top + element.scrollTop;
            const alignedTop = targetTop - stickyHeight - topMargin;
            const centeredTop = alignedTop - Math.max(0, (availableHeight - targetRect.height) / 2);
            const desiredTop = targetRect.height <= availableHeight ? centeredTop : alignedTop;
            const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
            element.scrollTop = Math.min(Math.max(desiredTop, 0), maxTop);
        };

        applyTargetScroll(true);
        return () => {
            cancelled = true;
            if (frame !== undefined) cancelAnimationFrame(frame);
        };
    }, [sessionId, snapshot, targetMessageId]);

    const changeDisclosure = React.useCallback((key: string, open: boolean) => {
        setDisclosures(current => {
            if (current[key] === open) return current;
            const next = { ...current, [key]: open };
            writeConversationViewState(sessionId, { disclosures: next });
            return next;
        });
    }, [sessionId]);

    const copyText = React.useCallback((text: string) => {
        void platform.copyText(text).catch(reason => setActionError(errorText(reason, 'Cannot copy to the clipboard.')));
    }, [platform]);

    /**
     * A resolved link carries the host path of the file, so the click opens that path instead of
     * resolving the Workspace-relative path again. An unresolved call, made from inline code or an
     * enhanced anchor before the host answered, asks the host once with the Session directory.
     */
    const openFile = React.useCallback((path: string, resolved?: FileLinkResolution) => {
        const open = (link: { path: string; absolutePath?: string }) => platform.openFile(link.absolutePath ?? link.path);
        if (resolved) {
            void open(resolved).catch(reason => setActionError(errorText(reason, `Cannot open ${path}.`)));
            return;
        }
        void platform.resolveFileLinks([path], cwdRef.current)
            .then(result => {
                const link = result.links[0];
                // The host resolved no path for the link, so the click would leave the view unchanged.
                if (!link) {
                    setActionError(errorText(undefined, `Cannot open ${path}.`));
                    return;
                }
                return open(link);
            })
            .catch(reason => setActionError(errorText(reason, `Cannot open ${path}.`)));
    }, [platform]);

    const openSessionLink = React.useCallback((link: ParsedSessionLink) => {
        void platform.openSession(link.sessionId, {
            ...(link.message ? { message: link.message } : {}),
            ...(link.leafEntryId ? { leafEntryId: link.leafEntryId } : {})
        }, link.workspaceId).catch(reason => setActionError(errorText(reason, 'Cannot open the session.')));
    }, [platform]);

    const openReference = React.useCallback((locator: string, quote: string) => {
        const parsed = parseReferenceLocator(locator);
        if (!parsed) {
            setActionError('Cannot open the reference source.');
            return;
        }
        if (parsed.kind === 'conversation') {
            const link = parsed.link;
            void platform.openSession(link.sessionId, {
                ...(link.message ? { message: link.message } : {}),
                ...(link.leafEntryId ? { leafEntryId: link.leafEntryId } : {}),
                highlight: quote
            }, link.workspaceId).catch(reason => setActionError(errorText(reason, 'Cannot open the reference source.')));
            return;
        }
        void platform.openFile(parsed.path, { range: parsed.range, quote })
            .catch(reason => setActionError(errorText(reason, 'Cannot open the reference source.')));
    }, [platform]);

    const openImage = React.useCallback((source: string, alt: string) => setImage({ source, alt }), []);

    const answerQuestion = React.useCallback((toolCallId: string, answers: QuestionAnswer[]) => {
        setQuestionBusyId(toolCallId);
        void client.answerQuestion(sessionId, toolCallId, answers)
            .catch(() => undefined)
            .finally(() => setQuestionBusyId(undefined));
    }, [client, sessionId]);

    const dismissQuestion = React.useCallback((toolCallId: string) => {
        setQuestionBusyId(toolCallId);
        void client.dismissQuestion(sessionId, toolCallId)
            .catch(failure => setActionError(errorText(failure, 'Cannot dismiss the question.')))
            .finally(() => setQuestionBusyId(undefined));
    }, [client, sessionId]);

    const approveApproval = React.useCallback((approval: ToolApprovalRequest) => {
        setApprovalBusyId(approval.approvalId);
        void client.approveTool(sessionId, approval.approvalId)
            .catch(failure => setActionError(errorText(failure, 'Cannot approve the command.')))
            .finally(() => setApprovalBusyId(undefined));
    }, [client, sessionId]);

    const denyApproval = React.useCallback((approval: ToolApprovalRequest) => {
        setApprovalBusyId(approval.approvalId);
        void client.denyTool(sessionId, approval.approvalId)
            .catch(failure => setActionError(errorText(failure, 'Cannot deny the command.')))
            .finally(() => setApprovalBusyId(undefined));
    }, [client, sessionId]);

    const setCacheRetention = React.useCallback((value: CacheRetentionValue) => {
        if (railBusy) return;
        setRailBusy(true);
        void client.setCacheRetention(sessionId, value)
            .catch(failure => setActionError(errorText(failure, 'Cannot change the cache retention.')))
            .finally(() => setRailBusy(false));
    }, [client, railBusy, sessionId]);

    const setModelPreset = React.useCallback((presetId: string | null) => {
        if (railBusy) return;
        setRailBusy(true);
        void client.setModelPreset(sessionId, presetId)
            .catch(failure => setActionError(errorText(failure, 'Cannot change the model preset.')))
            .finally(() => setRailBusy(false));
    }, [client, railBusy, sessionId]);

    const restoreComposerDraft = React.useCallback(async (draft: string) => {
        await writeStored(platform, composerDraftKey(sessionId), draft);
        setComposerRevision(revision => revision + 1);
    }, [platform, sessionId]);

    const applyOutboxEdit = React.useCallback((record: OutboxMessage) => {
        removeOutboxMessage(sessionId, record.clientId);
        const draft = outboxDraft(record);
        // The stored draft carries the text and attachment chips; the attachments themselves live
        // only in memory, so the remounted composer takes them from the staged outbox draft.
        stageOutboxAttachments(sessionId, draft.attachments);
        void restoreComposerDraft(serializeDraft(draft.segments));
    }, [restoreComposerDraft, sessionId]);

    const editOutbox = React.useCallback((record: OutboxMessage) => {
        void readStored(platform, composerDraftKey(sessionId), '').then(existing => {
            if (typeof existing === 'string' && existing.trim()) {
                setOutboxEdit(record);
                return;
            }
            applyOutboxEdit(record);
        });
    }, [applyOutboxEdit, platform, sessionId]);

    const copyOutbox = React.useCallback((record: OutboxMessage) => {
        void copyOutboxText(outboxDisplayText(record)).catch(reason => setActionError(errorText(reason, 'Cannot copy to the clipboard.')));
    }, []);

    const resendOutbox = React.useCallback((record: OutboxMessage) => {
        resendOutboxMessage(sessionId, record.clientId);
    }, [sessionId]);

    const dismissOutbox = React.useCallback((record: OutboxMessage) => {
        removeOutboxMessage(sessionId, record.clientId);
    }, [sessionId]);

    const forkFromHere = React.useCallback((entryId: string) => {
        if (branchBusy) return;
        setBranchBusy(entryId);
        void client.forkSession(sessionId, entryId)
            .then(created => platform.openSession(created).catch(reason => setActionError(errorText(reason, 'Cannot open the forked session.'))))
            .catch(() => undefined)
            .finally(() => setBranchBusy(undefined));
    }, [branchBusy, client, platform, sessionId]);

    const rollbackToHere = React.useCallback((entryId: string) => {
        if (branchBusy) return;
        setBranchBusy(entryId);
        void client.rollbackSession(sessionId, entryId)
            .then(async rollback => {
                if (!rollback.draft.trim()) return;
                const existing = await readStored(platform, composerDraftKey(sessionId), '');
                if (existing.trim()) return;
                await restoreComposerDraft(rollback.draft);
                client.notify('The rolled back message is back in the composer.', sessionId);
            })
            .catch(() => undefined)
            .finally(() => setBranchBusy(undefined));
    }, [branchBusy, client, platform, restoreComposerDraft, sessionId]);

    const restoreRolledBackMessage = () => {
        if (branchBusy) return;
        setBranchBusy('restore');
        void client.restoreRollback(sessionId)
            .then(() => client.notify('Restored the rolled back message.', sessionId))
            .catch(() => undefined)
            .finally(() => setBranchBusy(undefined));
    };

    const showEarlier = () => {
        if (loadingEarlier) return;
        const element = scrollRef.current;
        earlierAnchorRef.current = element && snapshot
            ? { height: element.scrollHeight, top: element.scrollTop, offset: snapshot.messageNumberOffset, messages: snapshot.messages }
            : null;
        followRef.current = false;
        userScrollIntentRef.current = null;
        writeConversationViewState(sessionId, { follow: false });
        setLoadingEarlier(true);
        void client.loadEarlier(sessionId)
            .catch(() => {
                earlierAnchorRef.current = null;
            })
            .finally(() => setLoadingEarlier(false));
    };

    const origin = snapshot?.subagents?.origin || sessionInfo?.subagentOrigin;
    /** Delegated tasks of this Session that still wait or run, deduplicated per subagent Session. */
    const activeSubagents = React.useMemo(() => subagentItems.filter(item => isSubagentActive(item.state)), [subagentItems]);
    /**
     * The main turn of a parent Session can end while a delegated task still runs. The header and
     * the end of the transcript then follow the delegated tasks, so the Session never reads as
     * ready while work of its own is in flight.
     */
    const delegatedWork = !origin && Boolean(snapshot?.isIdle) && activeSubagents.length > 0;
    const working = Boolean(snapshot && !snapshot.isIdle) || delegatedWork;
    const waitingForAnswer = view.status?.waitingForAnswer ?? snapshot?.waitingForAnswer;
    const waitingForApproval = view.status?.waitingForApproval ?? snapshot?.waitingForApproval;
    const status = !snapshot
        ? view.loading ? 'Loading conversation' : 'No snapshot'
        : view.error ? 'Error'
            : waitingForApproval ? 'Waiting for approval'
                : waitingForAnswer ? 'Waiting for answer'
                    : working ? 'AI is working' : 'Ready';
    const statusError = Boolean(view.error) || clientState.statuses[sessionId]?.state === 'error';
    /* The tone follows the label chain, so the light marks the state the reader reads in the header. */
    const statusTone: StatusTone = statusError ? 'error'
        : waitingForApproval ? 'waiting-approval'
            : waitingForAnswer ? 'waiting-answer'
                : working ? 'working' : 'ready';
    const title = sessionDisplayTitle({
        name: titleInput(snapshot?.name || sessionInfo?.name),
        firstMessage: titleInput(sessionInfo?.firstMessage)
    });
    const sessionUri = sessionLinkFor(clientState.workspace?.id, sessionId);
    const sessionShareLink = sessionLinkFor(clientState.workspace?.id, sessionId, targetMessageId || snapshot?.targetMessageId, snapshot?.leafEntryId);
    const contextPercent = snapshot?.stats?.contextUsage?.percent;
    const rollback = snapshot?.rollback;
    const approvals = snapshot?.approvals ?? [];
    const parentSession = origin ? clientState.sessions.find(item => item.id === origin.parentSessionId) : undefined;
    const parentStatus = origin ? clientState.statuses[origin.parentSessionId] : undefined;
    const parentTitle = parentSession ? sessionDisplayTitle({ name: parentSession.name, firstMessage: parentSession.firstMessage }) : origin?.title;
    const parentStateError = parentStatus?.state === 'error';
    const parentStateLabel = !parentStatus
        ? 'ready'
        : parentStatus.waitingForApproval ? 'waiting for approval'
            : parentStatus.waitingForAnswer ? 'waiting for answer'
                : parentStatus.state;
    const parentStateTone: StatusTone = parentStateError ? 'error'
        : parentStatus?.waitingForApproval ? 'waiting-approval'
            : parentStatus?.waitingForAnswer ? 'waiting-answer'
                : parentStatus?.state === 'running' ? 'working' : 'ready';
    const parentRequestLink = React.useMemo(() => {
        if (!origin) return undefined;
        const parsed = origin.parentLink ? parseSessionLink(origin.parentLink) : undefined;
        const message = parsed?.message;
        const leafEntryId = origin.parentLeafEntryId || parsed?.leafEntryId;
        return {
            sessionId: origin.parentSessionId,
            ...(parsed?.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
            ...(message ? { message } : {}),
            ...(leafEntryId ? { leafEntryId } : {})
        };
    }, [origin]);
    const parentRequestTargeted = Boolean(parentRequestLink && (parentRequestLink.message || parentRequestLink.leafEntryId));
    const backgroundGroups = React.useMemo(
        () => (snapshot?.backgroundQuestions ?? view.questions.filter(group => group.mode === 'background')).filter(group => group.status === 'pending'),
        [snapshot?.backgroundQuestions, view.questions]
    );
    const closeAllBackgroundQuestions = React.useCallback((): Promise<void> => {
        if (backgroundGroups.length === 0) return Promise.resolve();
        return Promise.all(backgroundGroups.map(group => client.dismissQuestion(sessionId, group.toolCallId)
            .catch(failure => setActionError(errorText(failure, 'Cannot close the open questions.')))))
            .then(() => undefined);
    }, [backgroundGroups, client, sessionId]);
    /**
     * A send always returns the transcript to the bottom. A manual scroll may have stopped the
     * follow mode earlier, so the callback clears that state before the new turn renders; the
     * snapshot layout effect and the ResizeObserver keep following from there. The write runs now,
     * so a frame delayed by rendering cannot leave the old position in place, and the next frame
     * ignores scroll reports from the same send.
     */
    const followNewPrompt = React.useCallback(() => {
        followRef.current = true;
        userScrollIntentRef.current = null;
        scrollAnchorRef.current = null;
        setAtBottom(true);
        writeConversationViewState(sessionId, { follow: true });
        const element = scrollRef.current;
        if (element) {
            pinScrollRef.current = true;
            pinToBottomNow(element);
            if (pinScrollFrameRef.current !== undefined) cancelAnimationFrame(pinScrollFrameRef.current);
            pinScrollFrameRef.current = requestAnimationFrame(() => {
                pinScrollFrameRef.current = undefined;
                pinScrollRef.current = false;
            });
        }
    }, [pinToBottomNow, sessionId]);

    const composer = React.useMemo(() => {
        if (!props.composer || !React.isValidElement(props.composer)) return props.composer;
        // A new key remounts the composer so it reloads the draft written for a rolled back message.
        return React.cloneElement(props.composer as React.ReactElement<{ onSend?: () => void }>, {
            key: `arkcode-agents-composer-${composerRevision}`,
            onSend: followNewPrompt
        });
    }, [props.composer, composerRevision, followNewPrompt]);
    const roles = React.useMemo(
        () => ({ user: origin ? 'Parent Agent' : 'User', assistant: origin ? 'SubAgent' : 'AI' }),
        [Boolean(origin)]
    );
    const stickyUserMessage = React.useMemo(
        () => stickyUserId ? messages.find(message => message.messageId === stickyUserId) : undefined,
        [messages, stickyUserId]
    );
    /* The sticky bar shows the words of the user message, so the markers of the composer and the
     * attachment list of the service leave through the rewrite the message body uses. */
    const stickyUserText = React.useMemo(() => {
        if (!stickyUserMessage) return '';
        const first = userMessageText(messageMarkdown(stickyUserMessage)).text.split('\n').find(line => line.trim() !== '');
        return first?.trim() || `${roles.user} message`;
    }, [stickyUserMessage, roles.user]);
    const questionGroups = React.useMemo(() => new Map(view.questions.map(group => [group.toolCallId, group])), [view.questions]);
    const questions = React.useMemo(
        () => ({ groups: questionGroups, busyId: questionBusyId, onAnswer: answerQuestion, onDismiss: dismissQuestion }),
        [questionGroups, questionBusyId, answerQuestion, dismissQuestion]
    );
    const copyMessageLink = React.useCallback(
        (messageId: string) => copyText(`${sessionUri}?message=${encodeURIComponent(messageId)}`),
        [copyText, sessionUri]
    );
    const copySessionLink = () => {
        void platform.copyText(sessionShareLink).then(() => {
            setSessionLinkCopied(true);
            window.setTimeout(() => setSessionLinkCopied(false), 1200);
        }).catch(failure => setActionError(errorText(failure, 'Cannot copy the session link.')));
    };
    const scrollToStickyUser = () => {
        const element = scrollRef.current;
        if (!element || !stickyUserId) return;
        const node = Array.from(element.querySelectorAll<HTMLElement>('.arkcode-agents-user-message[data-message-id]'))
            .find(item => item.dataset.messageId === stickyUserId);
        if (!node) return;
        followRef.current = false;
        userScrollIntentRef.current = null;
        setAtBottom(false);
        writeConversationViewState(sessionId, { follow: false });
        const containerTop = element.getBoundingClientRect().top;
        const barHeight = element.querySelector<HTMLElement>('.arkcode-agents-sticky-user')?.getBoundingClientRect().height ?? 0;
        element.scrollTop = Math.max(0, element.scrollTop + node.getBoundingClientRect().top - containerTop - barHeight - 8);
        node.classList.remove('arkcode-agents-sticky-flash');
        void node.offsetWidth;
        node.classList.add('arkcode-agents-sticky-flash');
        window.setTimeout(() => node.classList.remove('arkcode-agents-sticky-flash'), 1200);
    };
    const openProviderSettings = React.useMemo(
        () => platform.openProviderSettings ? () => platform.openProviderSettings?.() : undefined,
        [platform]
    );
    const handleTranscriptPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        // The scrollbar shares the container as its event target.
        if (event.target !== event.currentTarget) return;
        scrollPointerRef.current = true;
        pointerYRef.current = event.clientY;
    };
    const handleTranscriptPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
        if (!scrollPointerRef.current) return;
        const previousY = pointerYRef.current;
        pointerYRef.current = event.clientY;
        if (previousY === undefined || event.clientY === previousY) return;
        noteUserScroll(event.clientY < previousY ? 'up' : 'down', event.currentTarget);
    };
    const handleTranscriptWheel = (event: React.WheelEvent<HTMLDivElement>) => {
        if (event.deltaY < 0) noteUserScroll('up', event.currentTarget);
        else if (event.deltaY > 0) noteUserScroll('down', event.currentTarget);
    };
    const handleTranscriptTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
        touchYRef.current = event.touches[0]?.clientY;
    };
    const handleTranscriptTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
        const currentY = event.touches[0]?.clientY;
        if (currentY === undefined) return;
        const previousY = touchYRef.current;
        touchYRef.current = currentY;
        if (previousY === undefined || currentY === previousY) return;
        // Dragging the content down reveals earlier output; dragging it up reveals later output.
        noteUserScroll(currentY > previousY ? 'up' : 'down', event.currentTarget);
    };
    const handleTranscriptKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget || !scrollKeys.has(event.key)) return;
        const upward = event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home'
            || (event.key === ' ' && event.shiftKey);
        noteUserScroll(upward ? 'up' : 'down', event.currentTarget);
    };
    const handleTranscriptContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
        const content = event.currentTarget.querySelector<HTMLElement>('.arkcode-agents-transcript-content');
        if (!content) return;
        const targetElement = event.target instanceof Element ? event.target : undefined;
        const anchor = targetElement?.closest('a');
        const link = anchor && content.contains(anchor) ? linkTargetOf(anchor) : undefined;
        let reference: Reference | undefined;
        let range: Range | undefined;
        const selection = window.getSelection();
        if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
            const selected = selection.getRangeAt(0);
            if (!selected.collapsed && content.contains(selected.commonAncestorContainer)) {
                reference = quoteFromSelection(content, {
                    workspaceId: clientState.workspace?.id,
                    sessionId,
                    leafEntryId: snapshot?.leafEntryId
                });
                if (reference) range = selected.cloneRange();
            }
        }
        if (!reference && !link) return;
        event.preventDefault();
        setContextMenu({
            ...(reference ? { reference } : {}),
            ...(link ? { link } : {}),
            left: event.clientX,
            top: event.clientY,
            anchorTop: event.clientY,
            ...(range ? { range } : {}),
            focusTarget: document.activeElement instanceof HTMLElement ? document.activeElement : undefined
        });
        setContextMenuIndex(0);
    };
    const closeContextMenu = React.useCallback(() => setContextMenu(undefined), []);
    const contextMenuItems = React.useMemo<ConversationContextMenuItem[]>(() => {
        if (!contextMenu) return [];
        const items: ConversationContextMenuItem[] = [];
        if (contextMenu.reference) items.push({ id: 'copy', label: 'Copy' });
        if (contextMenu.link) items.push({ id: 'copyLink', label: 'Copy Link' });
        if (contextMenu.reference) items.push({ id: 'copyReference', label: 'Copy Reference' });
        return items;
    }, [contextMenu]);
    const selectContextMenuItem = (item: ConversationContextMenuItem) => {
        const menu = contextMenu;
        if (!menu) return;
        const restoreSelection = (): void => {
            if (!menu.range) return;
            if (menu.focusTarget && menu.focusTarget.isConnected) menu.focusTarget.focus();
            const selection = window.getSelection();
            if (!selection) return;
            selection.removeAllRanges();
            selection.addRange(menu.range);
        };
        setContextMenu(undefined);
        if (item.id === 'copyLink') {
            restoreSelection();
            if (menu.link) copyText(menu.link);
            return;
        }
        if (!menu.reference) return;
        if (item.id === 'copy') {
            restoreSelection();
            try {
                document.execCommand('copy');
            } catch {
                // The browser default copy stays the recovery path when the command is rejected.
            }
            return;
        }
        restoreSelection();
        void writeReferenceClipboard(menu.reference).then(copied => {
            if (!copied) setActionError('Cannot copy the reference to the clipboard.');
        });
    };

    const viewingBranch = Boolean(snapshot?.leafEntryId);
    const railControlsDisabled = !snapshot || !snapshot.isIdle || Boolean(viewingBranch) || readOnly;
    const hasSnapshot = Boolean(snapshot);
    const rollbackEntryId = snapshot?.rollbackEntryId;
    const rollbackPending = Boolean(snapshot?.rollback);
    const branches = React.useMemo(() => projectMode || !hasSnapshot || viewingBranch ? undefined : {
        rollbackEntryId,
        rollbackPending,
        busy: Boolean(branchBusy),
        onFork: forkFromHere,
        onRollback: rollbackToHere
    }, [projectMode, hasSnapshot, viewingBranch, rollbackEntryId, rollbackPending, branchBusy, forkFromHere, rollbackToHere]);

    return <MarkdownLineBreaksProvider lineBreaks={markdownLineBreaks}><section ref={sectionRef} className={`arkcode-agents-conversation arkcode-agents-width-${chatWidth} ${railOpen ? 'arkcode-agents-session-rail-open' : ''} ${readOnly ? 'historical-branch' : ''}`} data-arkcode-agents-theme={platform.getTheme()} aria-busy={!snapshot && view.loading}>
        {origin && <div className="arkcode-agents-parent-bar" aria-label="Parent Agent status">
            <AgentsIcon name="sparkles" size={14} />
            <span>Parent Agent</span>
            {origin.parentDeleted
                ? <strong>Session deleted</strong>
                : <button type="button" className="arkcode-agents-parent-link" title="Open parent session" onClick={() => openSessionLink({ sessionId: origin.parentSessionId })}>
                    {parentTitle || 'Parent session'}
                </button>}
            <span className={`arkcode-agents-status arkcode-agents-parent-status ${statusToneClass(parentStateTone)}`} title={parentStatus?.errorMessage}>
                <i className={statusToneClass(parentStateTone)} />
                <span>{parentStateLabel}</span>
            </span>
            {!origin.parentDeleted && parentRequestTargeted && parentRequestLink && <button type="button" className="arkcode-agents-parent-request" title="Open the request message in the parent session" onClick={() => openSessionLink(parentRequestLink)}>Open parent request</button>}
        </div>}
        {props.showHeader !== false && <header className="arkcode-agents-conversation-head">
            <div className="arkcode-agents-conversation-head-inner">
                <div className="arkcode-agents-conversation-title">
                    {props.onBackToSearch && <button
                        type="button"
                        className="arkcode-agents-title-action arkcode-agents-conversation-back"
                        title="Back to search results"
                        aria-label="Back to search results"
                        onClick={props.onBackToSearch}
                    >
                        <AgentsIcon name="chevron-left" size={14} />
                    </button>}
                    <h2>{title}</h2>
                    {!readOnly && <button type="button" className="arkcode-agents-title-action" title="Rename session" aria-label="Rename session" disabled={!snapshot} onClick={() => setRenameOpen(true)}>
                        <AgentsIcon name="pencil" size={14} />
                    </button>}
                    <SubagentBadge items={subagentItems} open={subagentOpen} onToggle={() => setSubagentOpen(open => {
                        const next = !open;
                        writeConversationViewState(sessionId, { subagentOpen: next });
                        return next;
                    })} />
                    <span className={`arkcode-agents-status ${statusToneClass(statusTone)}`} title={view.error}>
                        <i className={statusToneClass(statusTone)} />
                        <span>{status}</span>
                    </span>
                    {approvals.length > 0 && <span className="arkcode-agents-approval-badge" title={`${approvals.length === 1 ? 'One delete command waits' : `${approvals.length} delete commands wait`} for approval`}>
                        <AgentsIcon name="warning" size={12} />
                        {approvals.length === 1 ? 'Approval waiting' : `${approvals.length} approvals waiting`}
                    </span>}
                </div>
                <div className="arkcode-agents-conversation-actions">
                    <button
                        type="button"
                        className={`arkcode-agents-title-action ${findOpen ? 'active' : ''}`}
                        title={`Search in session (${SESSION_FIND_SHORTCUT})`}
                        aria-label={`Search in session (${SESSION_FIND_SHORTCUT})`}
                        aria-pressed={findOpen}
                        onClick={() => {
                            if (findOpen) {
                                setFindOpen(false);
                            } else {
                                setFindOpen(true);
                                setFindRequestKey(key => key + 1);
                            }
                        }}
                    >
                        <AgentsIcon name="search" size={14} />
                    </button>
                    <span className="arkcode-agents-context-usage" title="Context usage">{contextPercent === undefined || contextPercent === null ? '—' : `${contextPercent.toFixed(1)}%`}</span>
                    <button
                        type="button"
                        className={`arkcode-agents-title-action ${railOpen ? 'active' : ''}`}
                        title={railOpen ? 'Hide session information' : 'Show session information'}
                        aria-label="Session information"
                        aria-expanded={railOpen}
                        onClick={toggleRail}
                    >
                        <AgentsIcon name="info" size={14} />
                    </button>
                </div>
            </div>
            <SessionFindBar
                open={findOpen}
                requestKey={findRequestKey}
                sessionId={sessionId}
                scrollRef={scrollRef}
                onBeforeScroll={stopFollowingForFind}
                onToolCallsFilterChange={setFindToolContentActive}
                onClose={() => setFindOpen(false)}
            />
        </header>}
        {readOnly && <div className="arkcode-agents-branch-banner">
            <span>Historical conversation branch</span>
            <button type="button" className="arkcode-agents-link-button" onClick={() => openSessionLink({ sessionId })}>Open current conversation</button>
        </div>}
        {rollback && !readOnly && <div className="arkcode-agents-rollback-bar">
            <div className="arkcode-agents-rollback-copy">
                <strong>Rolled back</strong>
                <p title={rollback.draft || undefined}>{rollback.draft.trim() ? rollback.draft : 'The latest message was removed from this conversation.'}</p>
            </div>
            <div className="arkcode-agents-rollback-actions">
                <button type="button" className="arkcode-agents-secondary-button" disabled={Boolean(branchBusy)} onClick={restoreRolledBackMessage}>Restore message</button>
            </div>
        </div>}
        <div className="arkcode-agents-conversation-main">
            <div className="arkcode-agents-conversation-column">
                {subagentOpen && subagentItems.length > 0 && <SubagentList items={subagentItems} sessionId={sessionId} onOpenSession={id => openSessionLink({ sessionId: id })} />}
                <ConversationFindToolContentContext.Provider value={findToolContentActive}>
                <div
                    ref={scrollRef}
                    className={`arkcode-agents-transcript ${!snapshot && view.loading ? 'loading' : messages.length === 0 && outboxMessages.length === 0 ? 'empty' : ''}`}
                    onScroll={event => handleTranscriptScroll(event.currentTarget)}
                    onContextMenu={handleTranscriptContextMenu}
                    onPointerDown={handleTranscriptPointerDown}
                    onPointerMove={handleTranscriptPointerMove}
                    onWheel={handleTranscriptWheel}
                    onTouchStart={handleTranscriptTouchStart}
                    onTouchMove={handleTranscriptTouchMove}
                    onKeyDown={handleTranscriptKeyDown}
                >
                    {stickyUserId && stickyUserText && <div className="arkcode-agents-sticky-user" data-message-id={stickyUserId}>
                        <button type="button" title="Go to this user message" aria-label={`Go to ${roles.user} message ${stickyUserId}`} onClick={scrollToStickyUser}>
                            <span className="arkcode-agents-sticky-user-avatar"><AgentsIcon name="user" size={14} /></span>
                            <span className="arkcode-agents-sticky-user-label">{roles.user}</span>
                            <span className="arkcode-agents-sticky-user-text" title={stickyUserText}>{stickyUserText}</span>
                        </button>
                    </div>}
                    {!snapshot && view.loading
                        ? <div className="arkcode-agents-session-loading" role="status" aria-live="polite">
                            <div className="arkcode-agents-session-loading-icon"><AgentsIcon name="loader" size={20} /></div>
                            <div><strong>Loading conversation</strong><span>{status}</span></div>
                        </div>
                        : messages.length === 0 && outboxMessages.length === 0
                            ? <div className="arkcode-agents-empty-chat">
                                <div className="arkcode-agents-empty-orb"><AgentsIcon name="sparkles" size={20} /></div>
                                <h1>{props.emptyTitle || (origin ? 'SubAgent conversation' : 'What are we building?')}</h1>
                                <p>{props.emptyDescription || (origin ? 'The parent agent manages this conversation.' : 'Ask the agent to inspect, explain, or change files in this workspace.')}</p>
                            </div>
                            : <div className="arkcode-agents-transcript-content">
                                {snapshot?.hasEarlierMessages && <div className="arkcode-agents-history-page">
                                    <button type="button" disabled={loadingEarlier} onClick={showEarlier}>
                                        {loadingEarlier ? 'Loading earlier messages' : 'Show earlier messages'} ({formatNumber(snapshot.messageNumberOffset)})
                                    </button>
                                </div>}
                                <TurnView
                                    sessionId={sessionId}
                                    revealHistory={findOpen || findToolContentActive || highlightActive || Boolean(contextMenu?.range || pendingReference)}
                                    restorePosition={initialViewState?.follow === false && !targetMessageId ? initialViewState.scrollTop : undefined}
                                    onWindowChange={handleWindowChange}
                                    messages={messages}
                                    active={Boolean(snapshot && !snapshot.isIdle)}
                                    targetMessageId={targetMessageId}
                                    hideReasoning={hideReasoning}
                                    roles={roles}
                                    disclosures={disclosures}
                                    onDisclosureChange={changeDisclosure}
                                    onImageOpen={openImage}
                                    onCopyMarkdown={copyText}
                                    onCopyMessageLink={copyMessageLink}
                                    onSessionLink={openSessionLink}
                                    onReferenceOpen={openReference}
                                    onOpenProviderSettings={openProviderSettings}
                                    onFileOpen={openFile}
                                    fileBasePath={cwd}
                                    subagentRuns={subagentRuns}
                                    branches={branches}
                                    questions={questions}
                                    onReviewMemory={props.onReviewMemory}
                                />
                                {snapshot && !snapshot.isIdle && <div className="arkcode-agents-working-row" aria-label="Agent is working"><span /><span /><span /></div>}
                                {delegatedWork && <section className="arkcode-agents-subagent-group" aria-label="Subagents still running">
                                    <div className="arkcode-agents-subagent-group-head">
                                        <AgentsIcon name="fork" size={14} />
                                        <strong>Subagents still running</strong>
                                    </div>
                                    <p className="arkcode-agents-subagent-group-note">Started in an earlier turn. Each result arrives as a new message.</p>
                                    <div className="arkcode-agents-subagent-group-rows">
                                        {activeSubagents.map(item => <button
                                            type="button"
                                            className="arkcode-agents-subagent-row"
                                            title={item.error || item.title}
                                            onClick={() => openSessionLink({ sessionId: item.sessionId })}
                                            key={item.sessionId}
                                        >
                                            <strong>{item.title}</strong>
                                            <span className={`arkcode-agents-subagent-state state-${item.state}`}>{subagentStateLabel(item.state)}</span>
                                            <SubagentClock startedAt={item.startedAt} finishedAt={item.finishedAt} running={item.state === 'running'} />
                                        </button>)}
                                    </div>
                                </section>}
                                {snapshot?.activity && <SessionActivityRow activity={snapshot.activity} />}
                                {outboxMessages.map(record => <article
                                    className="arkcode-agents-source-message arkcode-agents-user-message arkcode-agents-outbox-message"
                                    data-outbox-client-id={record.clientId}
                                    key={record.clientId}
                                >
                                    <div className="arkcode-agents-user-header">
                                        <div className="arkcode-agents-user-identity">
                                            <div className="arkcode-agents-user-avatar"><AgentsIcon name="user" size={16} /></div>
                                            <div className="arkcode-agents-user-label">{roles.user}</div>
                                        </div>
                                    </div>
                                    <div className="arkcode-agents-message-content">
                                        <OutboxText text={outboxDisplayText(record)} />
                                        <OutboxStatus record={record} />
                                        <OutboxActionButtons
                                            record={record}
                                            onCopy={copyOutbox}
                                            onEdit={editOutbox}
                                            onResend={resendOutbox}
                                            onDismiss={dismissOutbox}
                                        />
                                    </div>
                                </article>)}
                            </div>}
                    {!atBottom && messages.length > 0 && <button type="button" className="arkcode-agents-jump-latest" title="Jump to the latest message" onClick={() => {
                        const element = scrollRef.current;
                        if (!element) return;
                        followRef.current = true;
                        userScrollIntentRef.current = null;
                        setAtBottom(true);
                        writeConversationViewState(sessionId, { follow: true });
                        element.scrollTop = element.scrollHeight;
                    }}><AgentsIcon name="arrow-down" size={14} />Latest</button>}
                </div>
                </ConversationFindToolContentContext.Provider>
                {view.error && <div className="arkcode-agents-inline-error" role="status">
                    <span>{view.error}</span>
                    <button type="button" title="Dismiss" aria-label="Dismiss" onClick={() => client.clearError(sessionId)}><AgentsIcon name="x" size={12} /></button>
                </div>}
                {actionError && <div className="arkcode-agents-inline-error" role="status">
                    <span>{actionError}</span>
                    <button type="button" title="Dismiss" aria-label="Dismiss" onClick={() => setActionError(undefined)}><AgentsIcon name="x" size={12} /></button>
                </div>}
                {notices.map(notice => <div className="arkcode-agents-notice-row" role="status" key={notice.id}>
                    <Markdown source={notice.message} className="arkcode-agents-notice-markdown" fileBasePath={cwd} onImageOpen={openImage} onSessionLink={openSessionLink} onFileOpen={openFile} />
                    <button type="button" title="Dismiss notice" aria-label="Dismiss notice" onClick={() => client.dismissNotice(notice.id)}><AgentsIcon name="x" size={12} /></button>
                </div>)}
                {!readOnly && <BackgroundQuestions
                    groups={backgroundGroups}
                    busyId={questionBusyId}
                    onAnswer={answerQuestion}
                    onDismiss={dismissQuestion}
                    onCloseAll={closeAllBackgroundQuestions}
                />}
                {!readOnly && approvals.length > 0 && <div className="arkcode-agents-approval-block" role="region" aria-label="Commands waiting for approval">
                    {approvals.map(approval => <ApprovalCard
                        request={approval}
                        busy={approvalBusyId === approval.approvalId}
                        currentSessionTitle={title}
                        onApprove={approveApproval}
                        onDeny={denyApproval}
                        key={approval.approvalId}
                    />)}
                </div>}
                {outboxEdit && <div className="arkcode-agents-composer-confirm" role="alertdialog" aria-label="Replace composer draft">
                    <span>The composer already contains content. Replace it with the queued message?</span>
                    <div>
                        <button type="button" className="arkcode-agents-secondary-button" onClick={() => setOutboxEdit(undefined)}>Cancel</button>
                        <button type="button" className="arkcode-agents-secondary-button" onClick={() => { applyOutboxEdit(outboxEdit); setOutboxEdit(undefined); }}>Replace draft</button>
                    </div>
                </div>}
                {!projectMode && !origin && composer}
                {projectMode && <div className="arkcode-agents-managed-notice">
                    <span>{readOnly ? 'This branch is read only.' : 'The parent agent manages this conversation.'}</span>
                    {!readOnly && <button type="button" className="arkcode-agents-stop-button" title="Stop" aria-label="Stop" onClick={() => {
                        void client.abort(sessionId).catch(reason => setActionError(errorText(reason, 'Cannot stop the run.')));
                    }}>
                        <AgentsIcon name="stop" size={14} />
                    </button>}
                </div>}
            </div>
            {railOpen && <SessionInfoRail
                sessionInfo={sessionInfo}
                snapshot={snapshot}
                contextPercent={contextPercent}
                sessionLink={sessionShareLink}
                linkCopied={sessionLinkCopied}
                disabled={railControlsDisabled || railBusy}
                width={chatWidth}
                presets={clientState.modelPresets}
                onClose={toggleRail}
                onCopyLink={copySessionLink}
                onSelectWidth={selectWidth}
                onSetRetention={setCacheRetention}
                onSetPreset={setModelPreset}
            />}
        </div>
        {image && <div ref={lightboxRef} tabIndex={-1} className="arkcode-agents-image-lightbox" role="dialog" aria-modal="true" aria-label="Image preview" onKeyDown={event => {
            if (event.key === 'Escape') setImage(undefined);
        }} onMouseDown={event => {
            if (event.target === event.currentTarget) setImage(undefined);
        }}>
            <button type="button" title="Close image preview" aria-label="Close image preview" onClick={() => setImage(undefined)}><AgentsIcon name="x" size={20} /></button>
            <img src={image.source} alt={image.alt} />
        </div>}
        {contextMenu && <ConversationContextMenu
            left={contextMenu.left}
            top={contextMenu.top}
            anchorTop={contextMenu.anchorTop}
            items={contextMenuItems}
            index={Math.max(0, Math.min(contextMenuIndex, contextMenuItems.length - 1))}
            onSelect={selectContextMenuItem}
            onHover={setContextMenuIndex}
            onClose={closeContextMenu}
        />}
        {renameOpen && <AgentsNameDialog
            title="Rename session"
            description="Set a title that is easy to find in the session list."
            label="Session title"
            initialValue={title}
            submitLabel="Rename session"
            icon="pencil"
            onClose={() => setRenameOpen(false)}
            onSubmit={async name => {
                await client.renameSession(sessionId, name);
                setRenameOpen(false);
            }}
        />}
    </section></MarkdownLineBreaksProvider>;
}
