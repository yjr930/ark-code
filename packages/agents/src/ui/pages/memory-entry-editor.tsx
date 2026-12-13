import * as React from '@theia/core/shared/react';
import type { MemoryDraft, MemoryEntry, MemoryEntryPatch, MemoryStatus } from '../../common/agents-types';
import type { AgentsClientStore } from '../client/agents-client';
import { PopoverSelect } from '../controls/popover-select';
import { AgentsIcon } from '../icons';
import { cleanMemoryDraft, draftFromMemoryEntry, emptyMemoryDraft, MemoryDraftFields, memoryStatusLabels, readMemoryFailure, type MemoryFailure } from './memory-draft-fields';

/** Editor state of the Memory page: a blank draft, a Notebook draft or an existing entry. */
export type MemoryEditorTarget = { kind: 'create'; body?: string } | { kind: 'edit'; entry: MemoryEntry };

export interface MemoryEntryEditorProps {
    client: AgentsClientStore;
    target: MemoryEditorTarget;
    /** Memory of the workspace is enabled; a new entry needs it. */
    enabled: boolean;
    onSaved(entry: MemoryEntry): void;
    onClose(): void;
    /** Replaces a stale entry with the latest revision of the service. */
    onReload(entryId: string): void;
}

/** Create and edit form of a Memory entry; both use the draft fields of the Web form. */
export function MemoryEntryEditor(props: MemoryEntryEditorProps): React.ReactElement {
    const entry = props.target.kind === 'edit' ? props.target.entry : undefined;
    const fromNotebook = props.target.kind === 'create' && props.target.body !== undefined;
    const [draft, setDraft] = React.useState<MemoryDraft>(() => entry
        ? draftFromMemoryEntry(entry)
        : emptyMemoryDraft(props.target.kind === 'create' ? props.target.body : undefined));
    const [status, setStatus] = React.useState<MemoryStatus>(entry?.status ?? 'active');
    const [reverify, setReverify] = React.useState(false);
    const [reason, setReason] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const [failure, setFailure] = React.useState<MemoryFailure>();
    const canSave = !saving && (props.enabled || Boolean(entry)) && !failure?.conflict;

    const submit = async (event: React.FormEvent): Promise<void> => {
        event.preventDefault();
        if (!canSave) {
            return;
        }
        setSaving(true);
        setFailure(undefined);
        try {
            const clean = cleanMemoryDraft(draft);
            if (entry) {
                const patch: MemoryEntryPatch = {
                    ...clean,
                    revision: entry.revision,
                    status: status === entry.status ? undefined : status,
                    reverify: reverify || undefined,
                    changeReason: reason.trim() || undefined
                };
                props.onSaved(await props.client.updateMemoryEntry(entry.id, patch));
            } else {
                props.onSaved(await props.client.createMemoryEntry(clean));
            }
        } catch (error) {
            setFailure(readMemoryFailure(error, 'Load the latest entry before saving again.'));
            setSaving(false);
        }
    };

    return <form className="arkcode-agents-memory-panel arkcode-agents-memory-form" onSubmit={event => void submit(event)} aria-busy={saving}>
        <div className="arkcode-agents-memory-panel-head">
            <div>
                <h3>{entry ? 'Edit memory entry' : fromNotebook ? 'Save selection to Memory' : 'New memory entry'}</h3>
                {fromNotebook && <p>The draft contains the text you selected in Notebook. Review it and save when ready.</p>}
                {!props.enabled && !entry && <p>Open the Memory settings below and enable Memory before saving this draft.</p>}
            </div>
        </div>
        <fieldset disabled={saving}>
            <MemoryDraftFields draft={draft} onChange={setDraft} showSourceNote={!fromNotebook} source={entry?.source} />
            {entry && <>
                <div className="arkcode-agents-settings-field">
                    <span>Status</span>
                    {/* The trigger sits in the disabled fieldset, so the browser keeps it inert while the form saves. */}
                    <PopoverSelect
                        className="arkcode-agents-memory-select"
                        ariaLabel="Status"
                        value={status}
                        menuWidth="auto"
                        options={Object.entries(memoryStatusLabels).map(([value, label]) => ({ value, label }))}
                        onChange={value => setStatus(value as MemoryStatus)}
                    />
                </div>
                <label className="arkcode-agents-settings-field">
                    <span>Reason for this change (optional)</span>
                    <input value={reason} onChange={event => setReason(event.target.value)} />
                </label>
                <label className="arkcode-agents-memory-check">
                    <input type="checkbox" checked={reverify} onChange={event => setReverify(event.target.checked)} />
                    <span>Mark as verified today</span>
                </label>
            </>}
        </fieldset>
        {failure && <div className="arkcode-agents-memory-failure" role="alert">
            <AgentsIcon name="warning" size={14} />
            <span>{failure.text}</span>
            {failure.conflict && entry && <button type="button" className="arkcode-agents-secondary-button" disabled={saving} onClick={() => props.onReload(entry.id)}>Discard edits and load latest</button>}
        </div>}
        <div className="arkcode-agents-memory-actions">
            <button type="button" className="arkcode-agents-secondary-button" disabled={saving} onClick={props.onClose}>Cancel</button>
            <button type="submit" className="arkcode-agents-primary-button" disabled={!canSave}>{saving ? 'Saving' : entry ? 'Save changes' : 'Save to Memory'}</button>
        </div>
    </form>;
}
