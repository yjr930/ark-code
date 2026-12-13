import * as React from '@theia/core/shared/react';
import type { MemoryDraft, MemoryEntry, MemoryProposal, MemoryProposalReview as MemoryProposalDetail } from '../../common/agents-types';
import type { AgentsClientStore } from '../client/agents-client';
import { PopoverSelect, type PopoverSelectGroup } from '../controls/popover-select';
import { AgentsIcon } from '../icons';
import { cleanMemoryDraft, MemoryDraftFields, MemorySourceNote, memoryStatusLabels, readMemoryFailure, type MemoryFailure } from './memory-draft-fields';

export interface MemoryProposalReviewProps {
    client: AgentsClientStore;
    proposalId: string;
    /** Entries of the current snapshot, used to compare duplicates and to update one entry. */
    entries: readonly MemoryEntry[];
    /** Workspace Memory is enabled; a confirmation needs it. */
    enabled: boolean;
    /** Reloads the Memory snapshot of the shell after a confirmation or a dismissal. */
    onChanged(): void;
    onClose(): void;
    onOpenNotebook(): void;
    onShowSession?(): void;
}

interface TargetChoice {
    id: string;
    revision: number;
}

/**
 * Review of one pending proposal.
 * The panel shows the proposed entry next to the closest existing entry, accepts edits and saves
 * either a new entry or a new revision of an existing one; a stale revision asks for a reload.
 */
export function MemoryProposalReview(props: MemoryProposalReviewProps): React.ReactElement {
    const [detail, setDetail] = React.useState<MemoryProposalDetail>();
    const [draft, setDraft] = React.useState<MemoryDraft>();
    const [target, setTarget] = React.useState<TargetChoice | null>();
    const [historicalReviewed, setHistoricalReviewed] = React.useState(false);
    const [reason, setReason] = React.useState('');
    const [loading, setLoading] = React.useState(true);
    const [loadError, setLoadError] = React.useState<string>();
    const [saving, setSaving] = React.useState(false);
    const [failure, setFailure] = React.useState<MemoryFailure>();
    const [reloadToken, setReloadToken] = React.useState(0);

    React.useEffect(() => {
        const controller = { active: true };
        setLoading(true);
        setLoadError(undefined);
        void props.client.loadMemoryProposal(props.proposalId).then(result => {
            if (!controller.active) {
                return;
            }
            setDetail(result);
            setDraft(result.proposal.draft);
            setTarget(result.matches.length > 0 ? undefined : null);
            setHistoricalReviewed(false);
            setFailure(undefined);
        }).catch(error => {
            if (controller.active) {
                setLoadError(readMemoryFailure(error, 'Reload the suggestion to see its latest status.').text);
            }
        }).finally(() => {
            if (controller.active) {
                setLoading(false);
            }
        });
        return () => {
            controller.active = false;
        };
    }, [props.client, props.proposalId, reloadToken]);

    const reloadDetails = (): void => {
        setFailure(undefined);
        setLoadError(undefined);
        setReloadToken(current => current + 1);
        props.onChanged();
    };

    const latestEntries = new Map(props.entries.map(entry => [entry.id, entry]));
    const matches = (detail?.matches ?? []).map(match => {
        const latest = latestEntries.get(match.id);
        return latest && latest.revision > match.revision ? latest : match;
    });
    const otherEntries = props.entries.filter(entry => !matches.some(match => match.id === entry.id));
    const candidates = [...matches, ...otherEntries];
    const selected = target ? candidates.find(entry => entry.id === target.id) : undefined;
    const compared = selected ?? matches[0];
    const pending = detail?.proposal.status === 'pending';
    // `target !== undefined` is the gate that replaces the native `required` attribute of the old
    // select: the suggestion cannot be confirmed before the user picks a save target, and the disabled
    // submit button and the check in `confirm` both read this flag.
    const canConfirm = Boolean(
        draft
        && detail
        && props.enabled
        && pending
        && detail.sourceAvailable
        && (!detail.historical || historicalReviewed)
        && target !== undefined
        && !failure?.conflict
        && !loadError
        && !saving
        && !loading
    );

    const apply = async (task: () => Promise<MemoryProposal>): Promise<void> => {
        setSaving(true);
        setFailure(undefined);
        try {
            const proposal = await task();
            setDetail(current => current && { ...current, proposal });
            props.onChanged();
        } catch (error) {
            setFailure(readMemoryFailure(error, 'Reload the suggestion and review the latest source and entries before confirming again.'));
        } finally {
            setSaving(false);
        }
    };

    const confirm = (event: React.FormEvent): void => {
        event.preventDefault();
        // The save target replaces the native `required` gate: an Enter key in a field of this form
        // reaches here without a native validation pass, so the model value decides.
        if (target === undefined) {
            return;
        }
        if (!canConfirm || !draft || !detail) {
            return;
        }
        void apply(() => props.client.confirmMemoryProposal(props.proposalId, {
            draft: cleanMemoryDraft(draft),
            target: target ? { id: target.id, revision: target.revision } : undefined,
            reviewHistorical: detail.historical && historicalReviewed ? true : undefined,
            reason: reason.trim() || undefined
        }));
    };

    /*
     * The save target menu keeps the row order of the native `<optgroup>` markup: the disabled
     * placeholder, the new record, the duplicates block and the other entries block. The shared
     * control reads one form for the whole menu, so the leading rows sit in a first group.
     */
    const targetGroups: PopoverSelectGroup[] = [
        {
            label: 'Save as',
            options: [
                { value: '', label: 'Choose how to save', disabled: true },
                { value: 'new', label: 'Create a new entry' }
            ]
        },
        ...(matches.length > 0 ? [{
            label: 'Possible duplicates or conflicts',
            options: matches.map(entry => ({ value: entry.id, label: `${entry.title} · ${memoryStatusLabels[entry.status]}` }))
        }] : []),
        ...(otherEntries.length > 0 ? [{
            label: 'Other existing entries',
            options: otherEntries.map(entry => ({ value: entry.id, label: `${entry.title} · ${memoryStatusLabels[entry.status]}` }))
        }] : [])
    ];

    return <section className="arkcode-agents-memory-panel arkcode-agents-memory-form" aria-busy={loading || saving}>
        <div className="arkcode-agents-memory-panel-head">
            <div>
                <h3>Review memory suggestion</h3>
                <p>Confirm the suggestion to save it as a new entry or as a new revision of an existing one.</p>
            </div>
            <button type="button" className="arkcode-agents-secondary-button" disabled={saving} onClick={props.onClose}>Back to entries</button>
        </div>
        {loading && <p className="arkcode-agents-memory-message" role="status">
            <AgentsIcon name="loader" size={14} className="arkcode-agents-memory-spinner" />
            Loading suggestion…
        </p>}
        {loadError && <div className="arkcode-agents-memory-failure" role="alert">
            <AgentsIcon name="warning" size={14} />
            <span>{loadError}</span>
            <button type="button" className="arkcode-agents-secondary-button" onClick={reloadDetails}>Retry</button>
        </div>}
        {detail && <>
            <MemorySourceNote source={detail.proposal.source} onShowSession={props.onShowSession} onOpenNotebook={props.onOpenNotebook} />
            {detail.proposal.status !== 'pending'
                ? <p className="arkcode-agents-memory-message" role="status">
                    <AgentsIcon name="check" size={14} />
                    {detail.proposal.status === 'confirmed' ? 'This suggestion has been saved to Memory.' : 'This suggestion has been dismissed.'}
                </p>
                : draft && <form className="arkcode-agents-memory-form" onSubmit={confirm}>
                    <p className="arkcode-agents-memory-note">Review the content before saving. Memory entries may be sent to the configured model.</p>
                    {detail.historical && <p className="arkcode-agents-memory-warning">
                        <AgentsIcon name="warning" size={14} />
                        This suggestion comes from a historical Session branch. Check the original message before using it.
                    </p>}
                    {!detail.sourceAvailable && <p className="arkcode-agents-memory-warning">The source cannot be found. You can dismiss this suggestion.</p>}
                    {!props.enabled && <p className="arkcode-agents-memory-note">Enable Memory for this Workspace in the settings below to confirm the suggestion.</p>}
                    <div className="arkcode-agents-memory-compare">
                        <article>
                            <h4>Proposed entry</h4>
                            <strong>{draft.title || 'Untitled'}</strong>
                            <p>{draft.summary || 'No summary yet.'}</p>
                            <pre>{draft.body || 'No text yet.'}</pre>
                        </article>
                        <article>
                            <h4>{compared ? 'Similar existing entry' : 'No similar entry'}</h4>
                            {compared ? <>
                                <strong>{compared.title}</strong>
                                <p>{compared.summary}</p>
                                <pre>{compared.body}</pre>
                                <span className="arkcode-agents-memory-badge">{memoryStatusLabels[compared.status]}</span>
                            </> : <p>Memory holds no entry with a similar title or text.</p>}
                        </article>
                    </div>
                    <fieldset disabled={saving || loading}>
                        <MemoryDraftFields draft={draft} onChange={setDraft} />
                        <div className="arkcode-agents-settings-field">
                            <span>Save suggestion as</span>
                            <PopoverSelect
                                className="arkcode-agents-memory-select"
                                ariaLabel="Save suggestion as"
                                value={target === null ? 'new' : target?.id ?? ''}
                                placeholder="Choose how to save"
                                menuWidth="auto"
                                groups={targetGroups}
                                onChange={value => {
                                    setTarget(value === 'new' ? null : candidates.find(entry => entry.id === value));
                                }}
                            />
                        </div>
                        {matches.length > 0 && <p className="arkcode-agents-memory-warning">
                            Possible duplicates or conflicts: {matches.map(entry => entry.title).join(', ')}. Choose an entry to review and update it.
                        </p>}
                        <label className="arkcode-agents-settings-field">
                            <span>Reason for this change (optional)</span>
                            <input value={reason} onChange={event => setReason(event.target.value)} />
                        </label>
                        {detail.historical && detail.sourceAvailable && <label className="arkcode-agents-memory-check">
                            <input type="checkbox" checked={historicalReviewed} onChange={event => setHistoricalReviewed(event.target.checked)} />
                            <span>I reviewed the original message and want to use this historical source.</span>
                        </label>}
                    </fieldset>
                    {failure && <div className="arkcode-agents-memory-failure" role="alert">
                        <AgentsIcon name="warning" size={14} />
                        <span>{failure.text}</span>
                        {failure.conflict && <button type="button" className="arkcode-agents-secondary-button" disabled={saving || loading} onClick={reloadDetails}>Reload suggestion</button>}
                    </div>}
                    <div className="arkcode-agents-memory-actions">
                        <button type="button" className="arkcode-agents-secondary-button" disabled={saving || loading} onClick={() => void apply(() => props.client.dismissMemoryProposal(props.proposalId))}>Dismiss suggestion</button>
                        <button type="submit" className="arkcode-agents-primary-button" disabled={!canConfirm}>
                            <AgentsIcon name="check" size={14} />
                            {target ? 'Update existing entry' : 'Create entry'}
                        </button>
                    </div>
                </form>}
        </>}
        {!loading && !detail && !loadError && <p className="arkcode-agents-memory-note">The suggestion is no longer available. Reload Memory to read the pending proposals.</p>}
    </section>;
}
