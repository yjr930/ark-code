import * as React from '@theia/core/shared/react';
import type { MemoryEntry, MemoryEntryPatch, MemoryStatus, MemoryType } from '../../common/agents-types';
import type { AgentsClientStore } from '../client/agents-client';
import { useAgentsClientState } from '../client/agents-client';
import { PopoverSelect } from '../controls/popover-select';
import { AgentsDialog } from '../dialog';
import { AgentsIcon } from '../icons';
import { useAgentsUi } from '../platform';
import { draftFromMemoryEntry, memoryStatusLabels, memoryTypeLabels, MemorySourceNote, readMemoryFailure, type MemoryFailure } from './memory-draft-fields';
import { MemoryEntryEditor, type MemoryEditorTarget } from './memory-entry-editor';
import { MemoryProposalReview } from './memory-proposal-review';
import { MemorySettingsSection } from './memory-settings-section';

export interface AgentsMemoryPageProps {
    client: AgentsClientStore;
    /** Proposal the shell asks to review, for example from a `memory_propose` result. */
    proposalId?: string;
    /** Notebook selection the user saved; the draft form starts with this text. */
    draftText?: string;
    onReviewProposal(proposalId?: string): void;
    /** The draft form adopted the Notebook text, so the shell clears it. */
    onDraftTextUsed(): void;
    onOpenNotebook(): void;
    /** The Memory page opened a session message as the source of an entry. */
    onShowSession?(): void;
}

type MemoryEditorState = MemoryEditorTarget | { kind: 'delete'; entry: MemoryEntry };

type FailureScope = 'page' | 'delete';

interface PageFailure extends MemoryFailure {
    scope: FailureScope;
}

function entryDate(value: string): string {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) {
        return value.slice(0, 10);
    }
    const pad = (part: number): string => String(part).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sortEntries(entries: readonly MemoryEntry[]): MemoryEntry[] {
    return [...entries].sort((left, right) => Number(right.pinned) - Number(left.pinned) || right.updatedAt.localeCompare(left.updatedAt));
}

/**
 * Memory workspace of the desktop shell.
 * The page lists entries, edits them with the revision of the entry, reviews pending proposals,
 * exports the Markdown of the workspace, and edits the global and workspace Memory settings.
 */
export function AgentsMemoryPage(props: AgentsMemoryPageProps): React.ReactElement {
    const { platform } = useAgentsUi();
    const state = useAgentsClientState(props.client);
    const memory = state.memory;
    const enabled = memory?.enabled ?? false;
    const [loading, setLoading] = React.useState(true);
    const [busy, setBusy] = React.useState(false);
    const [exporting, setExporting] = React.useState(false);
    const [deleting, setDeleting] = React.useState(false);
    const [notice, setNotice] = React.useState<string>();
    const [failure, setFailure] = React.useState<PageFailure>();
    const [editor, setEditor] = React.useState<MemoryEditorState>();
    const [query, setQuery] = React.useState('');
    const [typeFilter, setTypeFilter] = React.useState<MemoryType | ''>('');
    const [statusFilter, setStatusFilter] = React.useState<MemoryStatus | ''>('');
    const editorRef = React.useRef<HTMLDivElement>(null);
    const reviewVisible = props.proposalId !== undefined;

    const loadAll = React.useCallback(async (): Promise<void> => {
        await Promise.all([props.client.loadMemory(), props.client.loadMemorySettings()]);
    }, [props.client]);

    React.useEffect(() => {
        let active = true;
        setLoading(true);
        void loadAll().catch(reason => {
            if (active) {
                setFailure({ scope: 'page', ...readMemoryFailure(reason, 'Load the latest Memory data before trying again.') });
            }
        }).finally(() => {
            if (active) {
                setLoading(false);
            }
        });
        return () => {
            active = false;
        };
    }, [loadAll]);

    // A Notebook selection arrives as text and becomes a new draft; the shell clears the text after use.
    React.useEffect(() => {
        if (props.draftText === undefined) {
            return;
        }
        setEditor({ kind: 'create', body: props.draftText });
        setFailure(undefined);
        setNotice(undefined);
        props.onDraftTextUsed();
    }, [props.draftText]);

    // The shell asks for a proposal review, which replaces an open form.
    React.useEffect(() => {
        if (props.proposalId !== undefined) {
            setEditor(undefined);
        }
    }, [props.proposalId]);

    React.useLayoutEffect(() => {
        if (editor || reviewVisible) {
            editorRef.current?.scrollIntoView({ block: 'nearest' });
        }
    }, [editor, reviewVisible]);

    const refresh = async (): Promise<void> => {
        setFailure(undefined);
        setNotice(undefined);
        setLoading(true);
        try {
            await loadAll();
        } catch (reason) {
            setFailure({ scope: 'page', ...readMemoryFailure(reason, 'Load the latest Memory data before trying again.') });
        } finally {
            setLoading(false);
        }
    };

    const changeStatus = async (entry: MemoryEntry, status: MemoryStatus): Promise<void> => {
        setBusy(true);
        setFailure(undefined);
        setNotice(undefined);
        try {
            const patch: MemoryEntryPatch = { ...draftFromMemoryEntry(entry), revision: entry.revision, status };
            await props.client.updateMemoryEntry(entry.id, patch);
            setNotice(status === 'archived' ? 'Memory entry archived.' : 'Memory entry restored.');
        } catch (reason) {
            setFailure({ scope: 'page', ...readMemoryFailure(reason, 'Reload Memory before changing this entry again.') });
        } finally {
            setBusy(false);
        }
    };

    const confirmDelete = async (entry: MemoryEntry): Promise<void> => {
        setDeleting(true);
        setFailure(undefined);
        try {
            await props.client.deleteMemoryEntry(entry.id, entry.revision);
            setEditor(undefined);
            setNotice('Memory entry deleted.');
        } catch (reason) {
            setFailure({ scope: 'delete', ...readMemoryFailure(reason, 'Reload the entries before deleting this one.') });
        } finally {
            setDeleting(false);
        }
    };

    const exportMarkdown = async (): Promise<void> => {
        setExporting(true);
        setFailure(undefined);
        setNotice(undefined);
        try {
            const markdown = await props.client.exportMemory();
            await platform.copyText(markdown);
            setNotice(`Copied the Memory export of ${markdown.split('\n').length} lines to the clipboard.`);
        } catch (reason) {
            setFailure({ scope: 'page', ...readMemoryFailure(reason, 'Reload Memory before exporting again.') });
        } finally {
            setExporting(false);
        }
    };

    const reloadEntry = async (entryId: string): Promise<void> => {
        setFailure(undefined);
        setNotice(undefined);
        setLoading(true);
        try {
            await props.client.loadMemory();
            const latest = props.client.getState().memory?.entries.find(entry => entry.id === entryId);
            setEditor(latest ? { kind: 'edit', entry: latest } : undefined);
            if (!latest) {
                setNotice('This entry was deleted in another view.');
            }
        } catch (reason) {
            setFailure({ scope: 'page', ...readMemoryFailure(reason, 'Load the latest Memory data before trying again.') });
        } finally {
            setLoading(false);
        }
    };

    const pending = (memory?.proposals ?? []).filter(proposal => proposal.status === 'pending');
    const allEntries = sortEntries(memory?.entries ?? []);
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const entries = allEntries.filter(entry => {
        if ((typeFilter && entry.type !== typeFilter) || (statusFilter && entry.status !== statusFilter)) {
            return false;
        }
        const text = [entry.title, entry.summary, entry.body, ...entry.tags].join('\n').toLowerCase();
        return terms.every(term => text.includes(term));
    });
    const workspaceName = state.workspace?.name ?? 'This workspace';
    const formOpen = editor !== undefined || reviewVisible;
    const pageFailure = failure?.scope === 'page' ? failure : undefined;
    const deleteFailure = failure?.scope === 'delete' ? failure : undefined;

    return <section className="arkcode-agents-settings-page arkcode-agents-memory-page" data-arkcode-agents-theme={platform.getTheme()} aria-label="Memory">
        <header className="arkcode-agents-page-head">
            <div className="arkcode-agents-page-head-title">
                <h2><AgentsIcon name="book-open" size={18} />Memory</h2>
                <p title={state.workspace?.path}>{workspaceName}</p>
            </div>
            <div className="arkcode-agents-page-actions">
                <button type="button" className="arkcode-agents-secondary-button" title="Reload Memory entries and settings" aria-label="Refresh Memory" disabled={loading || busy} onClick={() => void refresh()}>
                    <AgentsIcon name="refresh" size={14} />
                    <span>Refresh</span>
                </button>
                <button type="button" className="arkcode-agents-secondary-button" title="Copies the Memory export Markdown to the clipboard" disabled={exporting} onClick={() => void exportMarkdown()}>
                    <AgentsIcon name="clipboard" size={14} />
                    <span>{exporting ? 'Exporting' : 'Export Markdown'}</span>
                </button>
            </div>
        </header>
        <div className="arkcode-agents-memory-scroll">
            <div className="arkcode-agents-memory-content">
                {loading && !memory && <p className="arkcode-agents-memory-message" role="status">
                    <AgentsIcon name="loader" size={14} className="arkcode-agents-memory-spinner" />
                    Loading Memory…
                </p>}
                {pageFailure && <div className="arkcode-agents-memory-failure" role="alert">
                    <AgentsIcon name="warning" size={14} />
                    <span>{pageFailure.text}</span>
                    <button type="button" className="arkcode-agents-secondary-button" disabled={loading} onClick={() => void refresh()}>Reload Memory</button>
                </div>}
                {notice && <p className="arkcode-agents-memory-message" role="status"><AgentsIcon name="check" size={14} />{notice}</p>}

                <div className="arkcode-agents-memory-editor-slot" ref={editorRef}>
                    {props.proposalId !== undefined
                        ? <MemoryProposalReview
                            client={props.client}
                            proposalId={props.proposalId}
                            entries={allEntries}
                            enabled={enabled}
                            onChanged={() => void props.client.loadMemory().catch(() => undefined)}
                            onClose={() => props.onReviewProposal(undefined)}
                            onOpenNotebook={props.onOpenNotebook}
                            onShowSession={props.onShowSession}
                        />
                        : editor && editor.kind !== 'delete' && <MemoryEntryEditor
                            key={editor.kind === 'edit' ? `${editor.entry.id}:${editor.entry.revision}` : 'create'}
                            client={props.client}
                            target={editor}
                            enabled={enabled}
                            onSaved={() => {
                                setEditor(undefined);
                                setNotice('Memory entry saved.');
                            }}
                            onClose={() => setEditor(undefined)}
                            onReload={entryId => void reloadEntry(entryId)}
                        />}
                </div>

                {memory && props.proposalId === undefined && <>
                    <section className={`arkcode-agents-memory-panel arkcode-agents-memory-suggestions${pending.length === 0 ? ' is-empty' : ''}`} aria-labelledby="arkcode-agents-memory-suggestions">
                        <div className="arkcode-agents-memory-panel-head">
                            <h3 id="arkcode-agents-memory-suggestions">Pending suggestions</h3>
                            {pending.length === 0
                                ? <p>No suggestions waiting for review.</p>
                                : <span className="arkcode-agents-memory-badge is-count">{pending.length} to review</span>}
                        </div>
                        {pending.map(proposal => <div className="arkcode-agents-memory-suggestion" key={proposal.id}>
                            <div>
                                <h4>{proposal.draft.title}</h4>
                                <p>{proposal.draft.summary}</p>
                                <span className="arkcode-agents-memory-note">Proposed {entryDate(proposal.createdAt)}</span>
                            </div>
                            <button type="button" className="arkcode-agents-secondary-button" disabled={busy} onClick={() => props.onReviewProposal(proposal.id)}>Review memory</button>
                        </div>)}
                    </section>

                    <section className="arkcode-agents-memory-entries" aria-labelledby="arkcode-agents-memory-entry-list" aria-busy={busy}>
                        <div className="arkcode-agents-memory-panel-head">
                            <h3 id="arkcode-agents-memory-entry-list">Entries</h3>
                            <button type="button" className="arkcode-agents-primary-button" disabled={!memory.enabled || busy || formOpen} onClick={() => {
                                setFailure(undefined);
                                setNotice(undefined);
                                setEditor({ kind: 'create' });
                            }}>
                                <AgentsIcon name="plus" size={14} />
                                New entry
                            </button>
                        </div>
                        {!memory.enabled && !editor && <p className="arkcode-agents-memory-note">Memory is off for this workspace. Enable it in the settings below to add entries.</p>}
                        <div className="arkcode-agents-memory-filters">
                            <label className="arkcode-agents-settings-field">
                                <span>Search entries</span>
                                <input type="search" value={query} placeholder="Search Memory…" onChange={event => setQuery(event.target.value)} />
                            </label>
                            <div className="arkcode-agents-settings-field">
                                <span>Type</span>
                                <PopoverSelect
                                    className="arkcode-agents-memory-select"
                                    ariaLabel="Type"
                                    value={typeFilter}
                                    menuWidth="trigger"
                                    options={[
                                        { value: '', label: 'All types' },
                                        ...Object.entries(memoryTypeLabels).map(([value, label]) => ({ value, label }))
                                    ]}
                                    onChange={value => setTypeFilter(value as MemoryType | '')}
                                />
                            </div>
                            <div className="arkcode-agents-settings-field">
                                <span>Status</span>
                                <PopoverSelect
                                    className="arkcode-agents-memory-select"
                                    ariaLabel="Status"
                                    value={statusFilter}
                                    menuWidth="trigger"
                                    options={[
                                        { value: '', label: 'All statuses' },
                                        ...Object.entries(memoryStatusLabels).map(([value, label]) => ({ value, label }))
                                    ]}
                                    onChange={value => setStatusFilter(value as MemoryStatus | '')}
                                />
                            </div>
                        </div>
                        {entries.length === 0
                            ? <p className="arkcode-agents-memory-empty">{allEntries.length > 0 ? 'No entries match these filters.' : 'No Memory entries yet.'}</p>
                            : <div className="arkcode-agents-memory-entry-list">
                                {entries.map(entry => <article className="arkcode-agents-memory-entry" key={entry.id}>
                                    <div className="arkcode-agents-memory-entry-head">
                                        <h4>
                                            {entry.pinned && <AgentsIcon name="pin" size={12} />}
                                            <span>{entry.title}</span>
                                        </h4>
                                        <span className="arkcode-agents-memory-badge" title="Scope">{memoryTypeLabels[entry.type]}</span>
                                        <span className={`arkcode-agents-memory-badge status-${entry.status}`}>{memoryStatusLabels[entry.status]}</span>
                                    </div>
                                    <p className="arkcode-agents-memory-entry-summary">{entry.summary}</p>
                                    <details className="arkcode-agents-memory-entry-body">
                                        <summary>View body and details</summary>
                                        <pre className="arkcode-agents-memory-entry-text">{entry.body}</pre>
                                        <div className="arkcode-agents-memory-entry-meta">
                                            <span>Updated <time dateTime={entry.updatedAt} title={entry.updatedAt}>{entryDate(entry.updatedAt)}</time></span>
                                            {entry.verifiedAt && <span>Verified {entryDate(entry.verifiedAt)}</span>}
                                            {entry.reviewAfter && <span>Review after {entry.reviewAfter.slice(0, 10)}</span>}
                                            {entry.changeReason && <span title={entry.changeReason}>Last change: {entry.changeReason}</span>}
                                        </div>
                                    </details>
                                    <MemorySourceNote source={entry.source} onShowSession={props.onShowSession} onOpenNotebook={props.onOpenNotebook} />
                                    <div className="arkcode-agents-memory-entry-actions">
                                        <button type="button" className="arkcode-agents-secondary-button" disabled={busy || formOpen} onClick={() => {
                                            setFailure(undefined);
                                            setNotice(undefined);
                                            setEditor({ kind: 'edit', entry });
                                        }}>
                                            <AgentsIcon name="pencil" size={14} />
                                            Edit
                                        </button>
                                        {entry.status === 'archived'
                                            ? <button type="button" className="arkcode-agents-secondary-button" disabled={busy || formOpen} onClick={() => void changeStatus(entry, 'active')}>
                                                <AgentsIcon name="archive-restore" size={14} />
                                                Restore
                                            </button>
                                            : <button type="button" className="arkcode-agents-secondary-button" disabled={busy || formOpen} onClick={() => void changeStatus(entry, 'archived')}>
                                                <AgentsIcon name="archive" size={14} />
                                                Archive
                                            </button>}
                                        <button type="button" className="arkcode-agents-secondary-button is-danger" disabled={busy || formOpen} onClick={() => {
                                            setFailure(undefined);
                                            setNotice(undefined);
                                            setEditor({ kind: 'delete', entry });
                                        }}>
                                            <AgentsIcon name="trash" size={14} />
                                            Delete
                                        </button>
                                    </div>
                                </article>)}
                            </div>}
                    </section>
                </>}

                <MemorySettingsSection
                    client={props.client}
                    global={state.memorySettings}
                    workspace={state.workspaceMemorySettings}
                    disabled={loading || busy || exporting}
                    onRefresh={() => void refresh()}
                />
            </div>
        </div>
        {editor?.kind === 'delete' && <AgentsDialog
            title="Delete memory entry?"
            description="This permanently removes the entry from this workspace."
            icon="trash"
            danger
            onClose={() => {
                setEditor(undefined);
                setFailure(undefined);
            }}
            actions={<>
                <button type="button" className="arkcode-agents-secondary-button" disabled={deleting} onClick={() => {
                    setEditor(undefined);
                    setFailure(undefined);
                }}>Cancel</button>
                <button type="button" className="arkcode-agents-danger-button" disabled={deleting || deleteFailure?.conflict} onClick={() => void confirmDelete(editor.entry)}>
                    <AgentsIcon name="trash" size={14} />
                    {deleting ? 'Deleting' : 'Delete entry'}
                </button>
            </>}
        >
            <div className="arkcode-agents-memory-delete-name">{editor.entry.title}</div>
            <p className="arkcode-agents-memory-note">The request sends revision {editor.entry.revision}, so a changed entry is not deleted.</p>
            {deleteFailure && <div className="arkcode-agents-memory-failure" role="alert">
                <AgentsIcon name="warning" size={14} />
                <span>{deleteFailure.text}</span>
                {deleteFailure.conflict && <button type="button" className="arkcode-agents-secondary-button" disabled={deleting} onClick={() => void reloadEntry(editor.entry.id)}>Reload entries</button>}
            </div>}
        </AgentsDialog>}
    </section>;
}
