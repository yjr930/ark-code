import * as React from '@theia/core/shared/react';
import { stripReferencesSection } from '@arkcode/references';
import type { QueuedMessage } from '../../common/agents-types';
import type { OutboxMessage } from '../../common/outbox';
import { AgentsIcon } from '../icons';
import { appendAttachments, type PendingAttachment } from './attachments';
import { mergeTextSegments, type ComposerSegment } from './composer-segments';
import { userMessageParts } from './user-message-text';

/** Inline marker that the composer leaves at the position of an attachment or reference chip. */
const OUTBOX_INLINE_MARKER = /\[(Attachment|Reference) (\d+): ([^\]\n]*)\]/g;

/**
 * Display text of an outbox record. The record keeps the prompt text with the internal attachment
 * markers, reference markers and references note, so the display reads the rewrite that the
 * conversation body uses; an attachment-only prompt shows the names of its files.
 */
export function outboxDisplayText(record: OutboxMessage): string {
    const text = userMessageParts(record.text).text.trim();
    if (text) return text;
    const names = (record.attachments || []).map(attachment => attachment.name).filter(Boolean);
    if (names.length > 0) return `Attachments: ${names.join(', ')}`;
    return record.text.trim();
}

/** Decodes the base64 payload of one outbox attachment. */
function decodeOutboxAttachment(data: string): Uint8Array<ArrayBuffer> {
    const binary = atob(data);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

/**
 * Rebuilds composer attachments from the encoded payload of an outbox record. The result keeps the
 * payload order, so the attachment marker of number n refers to entry n; an attachment whose payload
 * cannot be decoded leaves an undefined entry.
 */
export function outboxAttachments(record: OutboxMessage): Array<PendingAttachment | undefined> {
    return (record.attachments || []).map((attachment, index) => {
        try {
            const file = new File([decodeOutboxAttachment(attachment.data)], attachment.name || `attachment-${index + 1}`, {
                type: attachment.mimeType || 'application/octet-stream',
                lastModified: record.createdAt || Date.now()
            });
            return appendAttachments([], [file]).attachments[0];
        } catch {
            return undefined;
        }
    });
}

export interface OutboxDraft {
    attachments: PendingAttachment[];
    segments: ComposerSegment[];
}

/**
 * Draft of an outbox record for the composer: the user text without the internal markers, an
 * attachment chip at each marker whose payload survives and the restored attachments in payload
 * order. A reference marker and the references note carry no stored reference object, so they leave
 * the draft.
 */
export function outboxDraft(record: OutboxMessage): OutboxDraft {
    const restored = outboxAttachments(record);
    const attachments = restored.filter((attachment): attachment is PendingAttachment => attachment !== undefined);
    const text = stripReferencesSection(record.text).text.replace(/\s+$/, '');
    const segments: ComposerSegment[] = [];
    const pattern = new RegExp(OUTBOX_INLINE_MARKER.source, 'g');
    let cursor = 0;
    let match = pattern.exec(text);
    while (match) {
        const start = match.index;
        if (start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, start) });
        if (match[1] === 'Attachment') {
            const number = Number(match[2]);
            const attachment = Number.isInteger(number) ? restored[number - 1] : undefined;
            if (attachment) segments.push({ kind: 'attachment', id: attachment.id });
            else if (match[3]) segments.push({ kind: 'text', text: match[3] });
        }
        cursor = start + match[0].length;
        match = pattern.exec(text);
    }
    if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
    return { attachments, segments: mergeTextSegments(segments) };
}

/** Attachments decoded from an outbox record that the next composer mount of a Session loads. */
const stagedOutboxAttachments = new Map<string, PendingAttachment[]>();

/** Hands the attachments of an edited outbox record to the composer that the view remounts. */
export function stageOutboxAttachments(sessionId: string, attachments: readonly PendingAttachment[]): void {
    if (attachments.length === 0) return;
    stagedOutboxAttachments.set(sessionId, [...attachments]);
}

/** Reads and clears the attachments staged for the next composer mount of a Session. */
export function takeStagedOutboxAttachments(sessionId: string): PendingAttachment[] {
    const attachments = stagedOutboxAttachments.get(sessionId);
    stagedOutboxAttachments.delete(sessionId);
    return attachments ? [...attachments] : [];
}

/** Clamps long outbox text to three lines and offers an expand toggle when it overflows. */
export function OutboxText(props: { text: string }): React.ReactElement {
    const [expanded, setExpanded] = React.useState(false);
    const [overflowing, setOverflowing] = React.useState(false);
    const textRef = React.useRef<HTMLParagraphElement>(null);
    React.useLayoutEffect(() => {
        const element = textRef.current;
        if (!element) return undefined;
        const measure = (): void => {
            if (expanded) return;
            setOverflowing(element.scrollHeight > element.clientHeight + 1);
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [props.text, expanded]);
    return <div className="arkcode-agents-outbox-text-wrap">
        <p ref={textRef} className={`arkcode-agents-outbox-text ${expanded ? 'expanded' : 'collapsed'}`} title={props.text}>{props.text}</p>
        {overflowing && <button
            type="button"
            className="arkcode-agents-outbox-expand"
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}
        >{expanded ? 'Show less' : 'Show more'}</button>}
    </div>;
}

/** Status line of an outbox record with its icon and inline error message. */
export function OutboxStatus(props: { record: OutboxMessage }): React.ReactElement {
    const { record } = props;
    return <div className={`arkcode-agents-outbox-status ${record.status}`}>
        <span className="arkcode-agents-outbox-status-text">
            {record.status === 'scheduling'
                ? <><AgentsIcon name="loader" size={12} className="arkcode-agents-outbox-spinner" />Scheduling</>
                : <><AgentsIcon name="warning" size={12} />{record.status === 'failed' ? 'Failed' : 'Rejected'}</>}
        </span>
        {record.status !== 'scheduling' && record.error && <span className="arkcode-agents-outbox-error">{record.error}</span>}
    </div>;
}

export interface OutboxActionHandlers {
    onCopy: (record: OutboxMessage) => void;
    onEdit: (record: OutboxMessage) => void;
    onResend: (record: OutboxMessage) => void;
    onDismiss: (record: OutboxMessage) => void;
}

/** Copy, edit, resend and dismiss buttons shared by the queue rows and the transcript bubbles. */
export function OutboxActionButtons(props: { record: OutboxMessage } & OutboxActionHandlers): React.ReactElement {
    const { record } = props;
    return <div className="arkcode-agents-outbox-actions">
        <button type="button" title="Copy message" aria-label="Copy message" onClick={() => props.onCopy(record)}>
            <AgentsIcon name="copy" size={12} />
        </button>
        <button type="button" title="Edit message" aria-label="Edit message" onClick={() => props.onEdit(record)}>
            <AgentsIcon name="pencil" size={12} />
        </button>
        {(record.status === 'failed' || record.status === 'rejected') && <button type="button" title="Resend message" aria-label="Resend message" onClick={() => props.onResend(record)}>
            <AgentsIcon name="refresh" size={12} />
        </button>}
        <button type="button" title="Dismiss message" aria-label="Dismiss message" onClick={() => props.onDismiss(record)}>
            <AgentsIcon name="x" size={12} />
        </button>
    </div>;
}

export interface ComposerQueueProps {
    queue: readonly QueuedMessage[];
    /** Outbox records that have not reached the authoritative queue yet. */
    outbox?: readonly OutboxMessage[];
    busy: boolean;
    onMove: (item: QueuedMessage, direction: 'up' | 'down') => void;
    onToggleMode: (item: QueuedMessage) => void;
    onTake: (item: QueuedMessage) => void;
    onMergeFollowUps: () => void;
    onCopyOutbox: (record: OutboxMessage) => void;
    onEditOutbox: (record: OutboxMessage) => void;
    onResendOutbox: (record: OutboxMessage) => void;
    onDismissOutbox: (record: OutboxMessage) => void;
}

/** Steering, follow-up and outbox queue shown above the composer. */
export function ComposerQueue(props: ComposerQueueProps): React.ReactElement | null {
    const { queue, outbox = [], busy } = props;
    const followUps = queue.filter(item => item.mode === 'followUp');
    if (queue.length === 0 && outbox.length === 0) return null;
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
        {outbox.map(record => <div className={`arkcode-agents-queued-message outbox ${record.status}`} key={record.clientId}>
            <span className="arkcode-agents-queue-mode followUp">Follow-up</span>
            <div className="arkcode-agents-outbox-body">
                <OutboxText text={outboxDisplayText(record)} />
                <OutboxStatus record={record} />
            </div>
            <OutboxActionButtons
                record={record}
                onCopy={props.onCopyOutbox}
                onEdit={props.onEditOutbox}
                onResend={props.onResendOutbox}
                onDismiss={props.onDismissOutbox}
            />
        </div>)}
    </div>;
}
