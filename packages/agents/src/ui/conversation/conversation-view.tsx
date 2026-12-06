import * as React from 'react';
import type { SessionInfo } from '../../common/agents-types';
import type { QuestionAnswer } from '../../common/questions';
import { AgentsClientStore, useAgentsClientState, useAgentsSession } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import { sessionLinkFor } from './markdown';
import { AgentsNameDialog } from '../dialog';
import { sessionDisplayTitle } from '../session-list';
import { readStored, useAgentsUi, writeStored } from '../platform';
import { errorText, formatNumber } from './conversation-format';
import { Markdown, MarkdownLineBreaksProvider, type ParsedSessionLink } from './markdown';
import { SubagentBadge, SubagentList, subagentListItems } from './subagent-badge';
import { TurnView } from './turn';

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
}

/** Matches the draft storage key of AgentsComposer so a rolled back message can be edited again. */
const composerDraftKey = (sessionId: string): string => `arkcode.agents.draft.${sessionId}`;

/** Distance in pixels from the bottom that still counts as the bottom of the transcript. */
const bottomThreshold = 96;

/** Keys that scroll the transcript when the transcript or one of its descendants has the focus. */
const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export function ConversationView(props: ConversationViewProps): React.ReactElement {
    const { client, sessionId, session, hideReasoning = false, markdownLineBreaks = true, readOnly = false, targetMessageId } = props;
    const { platform } = useAgentsUi();
    const view = useAgentsSession(client, sessionId);
    const clientState = useAgentsClientState(client);
    const [disclosures, setDisclosures] = React.useState<Record<string, boolean>>({});
    const [image, setImage] = React.useState<{ source: string; alt: string }>();
    const [renameOpen, setRenameOpen] = React.useState(false);
    const [infoOpen, setInfoOpen] = React.useState(false);
    const [sessionLinkCopied, setSessionLinkCopied] = React.useState(false);
    const infoRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        setRenameOpen(false);
        setInfoOpen(false);
        setSessionLinkCopied(false);
    }, [sessionId]);

    React.useEffect(() => {
        if (!infoOpen) {
            return;
        }
        const close = (event: MouseEvent | KeyboardEvent): void => {
            if (event instanceof KeyboardEvent) {
                if (event.key === 'Escape') setInfoOpen(false);
                return;
            }
            if (infoRef.current && !infoRef.current.contains(event.target as Node)) setInfoOpen(false);
        };
        window.addEventListener('mousedown', close);
        window.addEventListener('keydown', close);
        return () => {
            window.removeEventListener('mousedown', close);
            window.removeEventListener('keydown', close);
        };
    }, [infoOpen]);
    const [loadingEarlier, setLoadingEarlier] = React.useState(false);
    const [actionError, setActionError] = React.useState<string>();
    const [questionBusyId, setQuestionBusyId] = React.useState<string>();
    const [subagentOpen, setSubagentOpen] = React.useState(false);
    const [branchBusy, setBranchBusy] = React.useState<string>();
    const [composerRevision, setComposerRevision] = React.useState(0);
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const followRef = React.useRef(true);
    const initialScrollRef = React.useRef(false);
    const scrollFrameRef = React.useRef<number>();
    /** Scroll offset seen at the last scroll event, used to tell an upward move from content growth. */
    const lastScrollTopRef = React.useRef(0);
    /** Time of the last wheel, touch or key input, in milliseconds, used for one scroll event. */
    const scrollInputAtRef = React.useRef(0);
    const [atBottom, setAtBottom] = React.useState(true);
    const scrolledTargetRef = React.useRef<string>();
    const earlierAnchorRef = React.useRef<{ height: number; top: number; offset: number; messages: unknown } | null>(null);
    const lightboxRef = React.useRef<HTMLDivElement>(null);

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

    React.useEffect(() => {
        setDisclosures({});
        setActionError(undefined);
        setQuestionBusyId(undefined);
        setSubagentOpen(false);
        setImage(undefined);
        setLoadingEarlier(false);
        setAtBottom(true);
        setBranchBusy(undefined);
        setComposerRevision(0);
        followRef.current = true;
        initialScrollRef.current = false;
        lastScrollTopRef.current = 0;
        scrollInputAtRef.current = 0;
        scrolledTargetRef.current = undefined;
        earlierAnchorRef.current = null;
        if (scrollFrameRef.current !== undefined) {
            cancelAnimationFrame(scrollFrameRef.current);
            scrollFrameRef.current = undefined;
        }
    }, [sessionId]);

    /** Writes the bottom position in the next frame. Calls made in the same frame are merged. */
    const scheduleScrollToBottom = React.useCallback(() => {
        if (scrollFrameRef.current !== undefined) return;
        scrollFrameRef.current = requestAnimationFrame(() => {
            scrollFrameRef.current = undefined;
            const element = scrollRef.current;
            if (!element || !followRef.current) return;
            // Skip the write while the transcript already sits at the bottom, so growth of a followed
            // transcript does not emit a scroll event for every frame that only changes layout.
            if (element.scrollHeight - element.clientHeight - element.scrollTop <= 1) return;
            element.scrollTop = element.scrollHeight;
        });
    }, []);

    React.useEffect(() => () => {
        if (scrollFrameRef.current !== undefined) cancelAnimationFrame(scrollFrameRef.current);
    }, []);

    /**
     * Keeps a following transcript at the bottom while its content grows. Content grows without a
     * snapshot change (async markdown rendering, image loads, highlighting, expanded disclosures),
     * so the growth is read from the size of the transcript children instead of from the snapshot.
     */
    React.useLayoutEffect(() => {
        const element = scrollRef.current;
        if (!element) return;
        const resize = new ResizeObserver(() => {
            if (followRef.current) scheduleScrollToBottom();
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
    }, [sessionId, scheduleScrollToBottom]);

    /**
     * Decides whether a scroll event moves the transcript away from the bottom on purpose. Content
     * growth and programmatic writes leave the offset untouched or move it down, so only a smaller
     * offset or a pending wheel, touch or key input stops the follow behaviour.
     */
    const handleTranscriptScroll = React.useCallback((element: HTMLDivElement) => {
        const previousTop = lastScrollTopRef.current;
        const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
        const nearBottom = distance <= bottomThreshold;
        lastScrollTopRef.current = element.scrollTop;
        const userInput = scrollInputAtRef.current > 0 && performance.now() - scrollInputAtRef.current < 400;
        scrollInputAtRef.current = 0;
        if (nearBottom) {
            followRef.current = true;
            setAtBottom(true);
            return;
        }
        if (userInput || element.scrollTop < previousTop - 0.5) {
            followRef.current = false;
            setAtBottom(false);
            return;
        }
        if (followRef.current) {
            // The transcript grew under a following view. Pin it again and keep following.
            scheduleScrollToBottom();
            return;
        }
        setAtBottom(false);
    }, [scheduleScrollToBottom]);

    const markScrollInput = React.useCallback(() => {
        scrollInputAtRef.current = performance.now();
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
                    earlierAnchorRef.current = null;
                } else {
                    anchor.height = element.scrollHeight;
                    anchor.top = element.scrollTop;
                    anchor.messages = snapshot.messages;
                }
            }
            return;
        }
        if (followRef.current) {
            if (!initialScrollRef.current) {
                initialScrollRef.current = true;
                element.scrollTop = element.scrollHeight;
            } else {
                scheduleScrollToBottom();
            }
        }
    }, [snapshot, targetMessageId, scheduleScrollToBottom]);

    React.useEffect(() => {
        if (image) lightboxRef.current?.focus();
    }, [image]);

    React.useEffect(() => {
        const element = scrollRef.current;
        if (!element || !targetMessageId || !snapshot) return;
        const key = `${sessionId}:${targetMessageId}`;
        if (scrolledTargetRef.current === key) return;
        const target = element.querySelector<HTMLElement>(`#arkcode-agents-message-${targetMessageId}`);
        if (!target) return;
        scrolledTargetRef.current = key;
        followRef.current = false;
        setAtBottom(false);
        target.scrollIntoView({ block: 'center' });
    }, [sessionId, snapshot, targetMessageId]);

    const changeDisclosure = React.useCallback((key: string, open: boolean) => {
        setDisclosures(current => current[key] === open ? current : { ...current, [key]: open });
    }, []);

    const copyText = React.useCallback((text: string) => {
        void platform.copyText(text).catch(reason => setActionError(errorText(reason, 'Cannot copy to the clipboard.')));
    }, [platform]);

    const openFile = React.useCallback((path: string) => {
        void platform.resolveFileLinks([path], cwdRef.current)
            .then(result => result.links[0])
            .then(link => link ? platform.openFile(link.path) : undefined)
            .catch(reason => setActionError(errorText(reason, `Cannot open ${path}.`)));
    }, [platform]);

    const openSessionLink = React.useCallback((link: ParsedSessionLink) => {
        void platform.openSession(link.sessionId, {
            ...(link.message ? { message: link.message } : {}),
            ...(link.leafEntryId ? { leafEntryId: link.leafEntryId } : {})
        }, link.workspaceId).catch(reason => setActionError(errorText(reason, 'Cannot open the session.')));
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
            .catch(() => undefined)
            .finally(() => setQuestionBusyId(undefined));
    }, [client, sessionId]);

    const restoreComposerDraft = React.useCallback(async (draft: string) => {
        await writeStored(platform, composerDraftKey(sessionId), draft);
        setComposerRevision(revision => revision + 1);
    }, [platform, sessionId]);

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
        setLoadingEarlier(true);
        void client.loadEarlier(sessionId)
            .catch(() => {
                earlierAnchorRef.current = null;
            })
            .finally(() => setLoadingEarlier(false));
    };

    const waitingForAnswer = view.status?.waitingForAnswer ?? snapshot?.waitingForAnswer;
    const status = !snapshot
        ? view.loading ? 'Loading conversation' : 'No snapshot'
        : view.error ? 'Error'
            : waitingForAnswer ? 'Waiting for answer'
                : snapshot.isIdle ? 'Ready' : 'Working';
    const statusError = Boolean(view.error) || clientState.statuses[sessionId]?.state === 'error';
    const title = sessionDisplayTitle({ name: snapshot?.name || sessionInfo?.name, firstMessage: sessionInfo?.firstMessage });
    const sessionUri = sessionLinkFor(clientState.workspace?.id, sessionId);
    const contextPercent = snapshot?.stats?.contextUsage?.percent;
    const origin = snapshot?.subagents?.origin || sessionInfo?.subagentOrigin;
    const rollback = snapshot?.rollback;
    const composer = React.useMemo(() => {
        if (!props.composer || !React.isValidElement(props.composer)) return props.composer;
        // A new key remounts the composer so it reloads the draft written for a rolled back message.
        return React.cloneElement(props.composer, { key: `arkcode-agents-composer-${composerRevision}` });
    }, [props.composer, composerRevision]);
    const roles = React.useMemo(
        () => ({ user: origin ? 'Parent Agent' : 'User', assistant: origin ? 'SubAgent' : 'AI' }),
        [Boolean(origin)]
    );
    const questionGroups = React.useMemo(() => new Map(view.questions.map(group => [group.toolCallId, group])), [view.questions]);
    const questions = React.useMemo(
        () => ({ groups: questionGroups, busyId: questionBusyId, onAnswer: answerQuestion, onDismiss: dismissQuestion }),
        [questionGroups, questionBusyId, answerQuestion, dismissQuestion]
    );
    const copyMessageLink = React.useCallback(
        (messageId: string) => copyText(`${sessionUri}?message=${encodeURIComponent(messageId)}`),
        [copyText, sessionUri]
    );
    const openProviderSettings = React.useMemo(
        () => platform.openProviderSettings ? () => platform.openProviderSettings?.() : undefined,
        [platform]
    );
    const viewingBranch = Boolean(snapshot?.leafEntryId);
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

    return <MarkdownLineBreaksProvider lineBreaks={markdownLineBreaks}><section className={`arkcode-agents-conversation ${readOnly ? 'historical-branch' : ''}`} data-arkcode-agents-theme={platform.getTheme()} aria-busy={!snapshot && view.loading}>
        {origin && <div className="arkcode-agents-parent-bar">
            <AgentsIcon name="sparkles" size={14} />
            <span>Parent Agent</span>
            {origin.parentDeleted
                ? <strong>Session deleted</strong>
                : <button type="button" className="arkcode-agents-parent-link" title="Open parent session" onClick={() => openSessionLink({ sessionId: origin.parentSessionId })}>
                    {origin.title || 'Parent session'}
                </button>}
        </div>}
        {props.showHeader !== false && <header className="arkcode-agents-conversation-head">
            <div className="arkcode-agents-conversation-title">
                <h2>{title}</h2>
                {!readOnly && <button type="button" className="arkcode-agents-title-action" title="Rename session" aria-label="Rename session" disabled={!snapshot} onClick={() => setRenameOpen(true)}>
                    <AgentsIcon name="pencil" size={13} />
                </button>}
                <SubagentBadge items={subagentItems} open={subagentOpen} onToggle={() => setSubagentOpen(open => !open)} />
                <span className={`arkcode-agents-status ${statusError ? 'error' : ''}`} title={view.error}>
                    <i className={statusError ? 'error' : snapshot && !snapshot.isIdle ? 'working' : ''} />
                    <span>{status}</span>
                </span>
            </div>
            <div className="arkcode-agents-conversation-actions">
                <span className="arkcode-agents-context-usage" title="Context usage">{contextPercent === undefined || contextPercent === null ? '—' : `${contextPercent.toFixed(1)}%`}</span>
                <div className="arkcode-agents-session-info-root" ref={infoRef}>
                    <button type="button" className="arkcode-agents-title-action" title="Session information" aria-label="Session information" aria-expanded={infoOpen} onClick={() => setInfoOpen(open => !open)}>
                        <AgentsIcon name="info" size={16} />
                    </button>
                    {infoOpen && <div className="arkcode-agents-session-info-panel" role="dialog" aria-label="Session information">
                        <h3>Session information</h3>
                        <dl>
                            <div><dt>Created</dt><dd>{sessionInfo?.created ? new Date(sessionInfo.created).toLocaleString() : 'Unknown'}</dd></div>
                            <div><dt>Updated</dt><dd>{sessionInfo?.modified ? new Date(sessionInfo.modified).toLocaleString() : 'Unknown'}</dd></div>
                            <div><dt>Messages</dt><dd>{formatNumber(snapshot?.stats.totalMessages ?? sessionInfo?.messageCount ?? 0)}</dd></div>
                            <div><dt>Context</dt><dd>{contextPercent === undefined || contextPercent === null ? 'Unknown' : `${contextPercent.toFixed(1)}% · ${formatNumber(snapshot?.stats.contextUsage?.tokens ?? 0)} / ${formatNumber(snapshot?.stats.contextUsage?.contextWindow ?? 0)}`}</dd></div>
                            <div><dt>Input total</dt><dd>{formatNumber(snapshot?.stats.tokens.input ?? 0)}</dd></div>
                            <div><dt>Output total</dt><dd>{formatNumber(snapshot?.stats.tokens.output ?? 0)}</dd></div>
                            <div><dt>Cost</dt><dd>{snapshot ? `$${formatNumber(snapshot.stats.cost)}` : 'Unknown'}</dd></div>
                        </dl>
                        <code className="arkcode-agents-session-info-link">{sessionUri}</code>
                        <div className="arkcode-agents-session-info-actions">
                            <button type="button" onClick={() => void platform.copyText(sessionUri).then(() => {
                                setSessionLinkCopied(true);
                                window.setTimeout(() => setSessionLinkCopied(false), 1200);
                            }).catch(() => undefined)}>
                                <AgentsIcon name={sessionLinkCopied ? 'check' : 'link'} size={14} />
                                {sessionLinkCopied ? 'Session URL copied' : 'Copy session URL'}
                            </button>
                        </div>
                    </div>}
                </div>
            </div>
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
                {Boolean(rollback.draft.trim()) && <button
                    type="button"
                    className="arkcode-agents-secondary-button"
                    disabled={Boolean(branchBusy)}
                    onClick={() => {
                        void restoreComposerDraft(rollback.draft)
                            .then(() => client.notify('The rolled back message is back in the composer.', sessionId));
                    }}
                >Use draft</button>}
                <button type="button" className="arkcode-agents-secondary-button" disabled={Boolean(branchBusy)} onClick={restoreRolledBackMessage}>Restore message</button>
            </div>
        </div>}
        {subagentOpen && subagentItems.length > 0 && <SubagentList items={subagentItems} sessionId={sessionId} onOpenSession={id => openSessionLink({ sessionId: id })} />}
        <div
            ref={scrollRef}
            className={`arkcode-agents-transcript ${!snapshot && view.loading ? 'loading' : messages.length === 0 ? 'empty' : ''}`}
            onScroll={event => handleTranscriptScroll(event.currentTarget)}
            onWheel={event => {
                if (event.deltaY < 0) markScrollInput();
            }}
            onTouchMove={markScrollInput}
            onKeyDown={event => {
                if (event.target === event.currentTarget && scrollKeys.has(event.key)) markScrollInput();
            }}
        >
            {!snapshot && view.loading
                ? <div className="arkcode-agents-session-loading" role="status" aria-live="polite">
                    <div className="arkcode-agents-session-loading-icon"><AgentsIcon name="loader" size={20} /></div>
                    <div><strong>Loading conversation</strong><span>{status}</span></div>
                </div>
                : messages.length === 0
                    ? <div className="arkcode-agents-empty-chat">
                        <div className="arkcode-agents-empty-orb"><AgentsIcon name="sparkles" size={28} /></div>
                        <h1>{props.emptyTitle || (origin ? 'SubAgent conversation' : 'What are we building?')}</h1>
                        <p>{props.emptyDescription || (origin ? 'The parent agent manages this conversation.' : 'Ask the agent to inspect, explain, or change files in this workspace.')}</p>
                    </div>
                    : <div className="arkcode-agents-transcript-content">
                        {snapshot?.hasEarlierMessages && <div className="arkcode-agents-history-page">
                            <button type="button" disabled={loadingEarlier} onClick={showEarlier}>
                                {loadingEarlier ? 'Loading earlier messages' : 'Show earlier messages'}
                            </button>
                            <span>{formatNumber(snapshot.messageNumberOffset)} earlier messages</span>
                        </div>}
                        <TurnView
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
                            onOpenProviderSettings={openProviderSettings}
                            onFileOpen={openFile}
                            subagentRuns={subagentRuns}
                            branches={branches}
                            questions={questions}
                        />
                        {snapshot && !snapshot.isIdle && <div className="arkcode-agents-working-row" aria-label="Agent is working"><span /><span /><span /></div>}
                    </div>}
            {!atBottom && messages.length > 0 && <button type="button" className="arkcode-agents-jump-latest" title="Jump to the latest message" onClick={() => {
                const element = scrollRef.current;
                if (!element) return;
                followRef.current = true;
                scrollInputAtRef.current = 0;
                setAtBottom(true);
                element.scrollTop = element.scrollHeight;
                lastScrollTopRef.current = element.scrollTop;
            }}><AgentsIcon name="arrow-down" size={14} />Latest</button>}
        </div>
        {view.error && <div className="arkcode-agents-inline-error" role="status">
            <span>{view.error}</span>
            <button type="button" title="Dismiss" aria-label="Dismiss" onClick={() => client.clearError(sessionId)}><AgentsIcon name="x" size={12} /></button>
        </div>}
        {actionError && <div className="arkcode-agents-inline-error" role="status">
            <span>{actionError}</span>
            <button type="button" title="Dismiss" aria-label="Dismiss" onClick={() => setActionError(undefined)}><AgentsIcon name="x" size={12} /></button>
        </div>}
        {notices.map(notice => <div className="arkcode-agents-notice-row" role="status" key={notice.id}>
            <Markdown source={notice.message} className="arkcode-agents-notice-markdown" onImageOpen={openImage} onSessionLink={openSessionLink} onFileOpen={openFile} />
            <button type="button" title="Dismiss notice" aria-label="Dismiss notice" onClick={() => client.dismissNotice(notice.id)}><AgentsIcon name="x" size={12} /></button>
        </div>)}
        {!projectMode && !origin && composer}
        {projectMode && <div className="arkcode-agents-managed-notice">
            <span>{readOnly ? 'This branch is read only.' : 'The parent agent manages this conversation.'}</span>
            {!readOnly && <button type="button" className="arkcode-agents-stop-button" title="Stop" aria-label="Stop" onClick={() => {
                void client.abort(sessionId).catch(reason => setActionError(errorText(reason, 'Cannot stop the run.')));
            }}>
                <AgentsIcon name="stop" size={18} />
            </button>}
        </div>}
        {image && <div ref={lightboxRef} tabIndex={-1} className="arkcode-agents-image-lightbox" role="dialog" aria-modal="true" aria-label="Image preview" onKeyDown={event => {
            if (event.key === 'Escape') setImage(undefined);
        }} onMouseDown={event => {
            if (event.target === event.currentTarget) setImage(undefined);
        }}>
            <button type="button" title="Close image preview" aria-label="Close image preview" onClick={() => setImage(undefined)}><AgentsIcon name="x" size={19} /></button>
            <img src={image.source} alt={image.alt} />
        </div>}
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
