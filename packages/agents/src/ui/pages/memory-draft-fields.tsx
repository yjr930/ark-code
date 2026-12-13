import * as React from '@theia/core/shared/react';
import type { MemoryDraft, MemoryEntry, MemorySource, MemoryStatus, MemoryType } from '../../common/agents-types';
import { parseSessionLink } from '../conversation/markdown';
import { PopoverSelect } from '../controls/popover-select';
import { useAgentsUi } from '../platform';

/** Scope labels of a Memory entry; the badge and the draft form share them. */
export const memoryTypeLabels: Record<MemoryType, string> = {
    user: 'Preference',
    feedback: 'Feedback',
    project: 'Project fact',
    reference: 'Reference'
};

export const memoryStatusLabels: Record<MemoryStatus, string> = {
    active: 'Active',
    review: 'Needs review',
    archived: 'Archived'
};

/** Failure text of one Memory request, with the reload hint the page shows for a stale revision. */
export interface MemoryFailure {
    text: string;
    conflict: boolean;
}

/**
 * Messages the service answers with status 409.
 * The desktop service proxy carries the message text of the service error and drops the HTTP status,
 * so the pages recognise a revision or proposal conflict by the message the service sends.
 */
const conflictText = /has changed|reload and try again|already confirmed|was dismissed|source message is unavailable|historical branch source|needs a source message/i;

export function readMemoryFailure(reason: unknown, hint: string): MemoryFailure {
    const text = reason instanceof Error && reason.message
        ? reason.message
        : typeof reason === 'string' && reason.trim() ? reason : 'The Memory request failed.';
    const conflict = conflictText.test(text);
    return { text: conflict ? `${text} ${hint}` : text, conflict };
}

function httpUrl(value: string): string | undefined {
    if (!/^https?:\/\//i.test(value.trim())) {
        return undefined;
    }
    try {
        const url = new URL(value.trim());
        if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
            return url.href;
        }
    } catch {
        // The value is not a URL; the caller reports it.
    }
    return undefined;
}

/** A new draft; a Notebook selection becomes the body and marks its origin. */
export function emptyMemoryDraft(body?: string): MemoryDraft {
    return {
        type: 'project',
        title: '',
        summary: '',
        body: body ?? '',
        tags: [],
        pinned: false,
        ...(body !== undefined ? { fromNotebook: true } : {})
    };
}

export function draftFromMemoryEntry(entry: MemoryEntry): MemoryDraft {
    return {
        type: entry.type,
        title: entry.title,
        summary: entry.summary,
        body: entry.body,
        tags: entry.tags,
        pinned: entry.pinned,
        reviewAfter: entry.reviewAfter,
        ...(entry.source.kind === 'external' ? { sourceUrl: entry.source.url } : {})
    };
}

export function reviewDateText(value: string | null | undefined): string {
    const day = value?.slice(0, 10) ?? '';
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day.replace(/-/g, '/') : value ?? '';
}

function parseReviewDate(value: string): string | null | undefined {
    const input = value.trim();
    if (!input) {
        return null;
    }
    const match = /^(\d{4})([/-])(\d{1,2})\2(\d{1,2})(?:T.*)?$/.exec(input);
    if (!match) {
        return undefined;
    }
    const day = `${match[1]}-${match[3].padStart(2, '0')}-${match[4].padStart(2, '0')}`;
    const date = new Date(`${day}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? day : undefined;
}

/** Validates a draft before a request; a failed check throws the text the form shows. */
export function cleanMemoryDraft(draft: MemoryDraft): MemoryDraft {
    const sourceUrl = draft.sourceUrl ? httpUrl(draft.sourceUrl) : draft.sourceUrl;
    if (draft.sourceUrl && !sourceUrl) {
        throw new Error('Enter an HTTP or HTTPS source URL without credentials.');
    }
    const title = draft.title.trim();
    const summary = draft.summary.trim();
    if (!title || !summary || !draft.body.trim()) {
        throw new Error('Enter a title, summary and text before saving.');
    }
    let reviewAfter: string | null | undefined;
    if (draft.reviewAfter !== undefined) {
        reviewAfter = parseReviewDate(draft.reviewAfter ?? '');
        if (reviewAfter === undefined) {
            throw new Error('Enter the review date as yyyy/mm/dd.');
        }
    }
    return {
        ...draft,
        title,
        summary,
        tags: [...new Set(draft.tags.map(tag => tag.trim()).filter(Boolean))],
        sourceUrl,
        ...(reviewAfter !== undefined ? { reviewAfter } : {})
    };
}

export function memorySourceLabel(source: MemorySource): string {
    switch (source.kind) {
        case 'message':
            return 'Session message';
        case 'external':
            return source.url;
        case 'notebook':
            return 'Notebook selection';
        default:
            return 'Entered by hand';
    }
}

export interface MemorySourceNoteProps {
    source: MemorySource;
    /** Runs after the source session was opened, so the shell can show the session pane. */
    onShowSession?: () => void;
    /** Shows the Notebook page for an entry whose source is a Notebook selection. */
    onOpenNotebook?: () => void;
}

/** One line that names the origin of an entry or a proposal. */
export function MemorySourceNote(props: MemorySourceNoteProps): React.ReactElement {
    const { platform } = useAgentsUi();
    const source = props.source;
    const link = source.kind === 'message' ? parseSessionLink(source.link) : undefined;
    return <div className="arkcode-agents-memory-source">
        <span className="arkcode-agents-memory-source-label">Source</span>
        <span className="arkcode-agents-memory-source-value" title={memorySourceLabel(source)}>{memorySourceLabel(source)}</span>
        {link && <button type="button" className="arkcode-agents-memory-source-action" onClick={() => {
            void platform.openSession(
                link.sessionId,
                {
                    ...(link.message ? { message: link.message } : {}),
                    ...(link.leafEntryId ? { leafEntryId: link.leafEntryId } : {})
                },
                link.workspaceId
            ).then(() => props.onShowSession?.());
        }}>Open source message</button>}
        {source.kind === 'external' && <button type="button" className="arkcode-agents-memory-source-action" onClick={() => void platform.copyText(source.url)}>Copy URL</button>}
        {source.kind === 'notebook' && props.onOpenNotebook && <button type="button" className="arkcode-agents-memory-source-action" onClick={props.onOpenNotebook}>Open Notebook</button>}
    </div>;
}

export interface MemoryDraftFieldsProps {
    draft: MemoryDraft;
    onChange: (draft: MemoryDraft) => void;
    /** A Notebook draft keeps its own source, so the URL field stays hidden. */
    showSourceNote?: boolean;
    source?: MemorySource;
}

/** The draft form shared by the entry editor and the proposal review. */
export function MemoryDraftFields(props: MemoryDraftFieldsProps): React.ReactElement {
    const { draft, onChange } = props;
    const [tags, setTags] = React.useState(draft.tags.join(', '));
    const reviewNoteId = React.useId();
    const update = (change: Partial<MemoryDraft>): void => onChange({ ...draft, ...change });
    return <div className="arkcode-agents-memory-fields">
        <div className="arkcode-agents-memory-field-row">
            <div className="arkcode-agents-settings-field">
                <span>Scope</span>
                <PopoverSelect
                    className="arkcode-agents-memory-select"
                    ariaLabel="Scope"
                    value={draft.type}
                    menuWidth="auto"
                    options={Object.entries(memoryTypeLabels).map(([value, label]) => ({ value, label }))}
                    onChange={value => update({ type: value as MemoryType })}
                />
            </div>
            <label className="arkcode-agents-settings-field">
                <span>Review after</span>
                <input value={reviewDateText(draft.reviewAfter)} placeholder="yyyy/mm/dd" inputMode="numeric" autoComplete="off" aria-describedby={reviewNoteId} onChange={event => update({ reviewAfter: event.target.value })} />
            </label>
        </div>
        <p className="arkcode-agents-memory-note" id={reviewNoteId}>After this date the entry shows Needs review and stays in Memory. Clearing the field removes the date; a new project fact saved without a date gets one 90 days later.</p>
        <label className="arkcode-agents-settings-field">
            <span>Title</span>
            <input value={draft.title} onChange={event => update({ title: event.target.value })} required />
        </label>
        <label className="arkcode-agents-settings-field">
            <span>Summary</span>
            <input value={draft.summary} onChange={event => update({ summary: event.target.value })} required />
        </label>
        <label className="arkcode-agents-settings-field">
            <span>Text (Markdown)</span>
            <textarea rows={6} value={draft.body} onChange={event => update({ body: event.target.value })} required />
        </label>
        <label className="arkcode-agents-settings-field">
            <span>Tags</span>
            <input value={tags} placeholder="Separate tags with commas" onChange={event => {
                setTags(event.target.value);
                update({ tags: event.target.value.split(',').map(tag => tag.trim()).filter(Boolean) });
            }} />
        </label>
        {props.showSourceNote !== false && <label className="arkcode-agents-settings-field">
            <span>{props.source && props.source.kind !== 'external' ? 'Source note (replaces the current source, optional URL)' : 'Source note (optional URL)'}</span>
            <input type="url" placeholder="https://…" value={draft.sourceUrl ?? ''} onChange={event => update({
                sourceUrl: event.target.value || (props.source?.kind === 'external' ? null : undefined)
            })} />
        </label>}
        <label className="arkcode-agents-memory-check">
            <input type="checkbox" checked={draft.pinned} onChange={event => update({ pinned: event.target.checked })} />
            <span>Pin entry</span>
        </label>
    </div>;
}
