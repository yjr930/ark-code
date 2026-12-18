import * as React from 'react';
import type { DeleteCommandApprovalMode, DeleteCommandApprovalSettings, WorkspaceApprovalSettingsInput } from '../../common/agents-types';
import { useAgentsClientState } from '../client/agents-client';
import { PopoverSelect, type PopoverSelectOption } from '../controls/popover-select';
import { AgentsIcon } from '../icons';
import { Field, SectionShell, errorText } from './sections';
import { SettingsSearchRow } from './settings-search';
import type { AgentsSettingsSectionProps } from './settings-types';

const MODES: Array<{ value: DeleteCommandApprovalMode; label: string; description: string }> = [
    { value: 'on', label: 'Ask for approval', description: 'Wait for the approval card before running the command.' },
    { value: 'off', label: 'Allow', description: 'Run delete commands without asking.' },
    { value: 'deny', label: 'Auto-deny', description: 'Block the command and send the message below to the model.' }
];

function modeLabel(mode: DeleteCommandApprovalMode): string {
    return MODES.find(item => item.value === mode)?.label ?? mode;
}

/** The mode rows of both controls; a control carries the label and the `Field` hint carries the description. */
const MODE_OPTIONS: PopoverSelectOption[] = MODES.map(mode => ({ value: mode.value, label: mode.label }));

/** Delete command approval: the global mode, the auto-deny message, and the bound workspace override. */
export function ApprovalSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const clientState = useAgentsClientState(props.client);
    const view = clientState.approvalSettings;
    const workspace = clientState.workspace;
    const [globalMessage, setGlobalMessage] = React.useState('');
    const [workspaceMessage, setWorkspaceMessage] = React.useState('');
    const [loading, setLoading] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();

    const load = React.useCallback(async (): Promise<void> => {
        setLoading(true);
        setError(undefined);
        try {
            await props.client.loadApprovalSettings();
        } catch (reason) {
            setError(errorText(reason));
        } finally {
            setLoading(false);
        }
    }, [props.client]);

    React.useEffect(() => {
        void load();
    }, [load]);

    React.useEffect(() => {
        if (!view) {
            return;
        }
        setGlobalMessage(view.global.deleteCommandsDenyMessage);
        setWorkspaceMessage((view.override ?? view.global).deleteCommandsDenyMessage);
    }, [view]);

    const busy = loading || saving;
    const override = view?.override ?? null;
    const globalMode = view?.global.deleteCommands;
    const overrideMode = override?.deleteCommands;

    const saveGlobal = (next: DeleteCommandApprovalSettings, message: string): void => {
        setSaving(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.saveApprovalSettings(next).then(
            () => setNotice(message),
            reason => setError(errorText(reason))
        ).finally(() => setSaving(false));
    };

    const saveWorkspace = (input: WorkspaceApprovalSettingsInput, message: string): void => {
        setSaving(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.saveWorkspaceApprovalSettings(input).then(
            () => setNotice(message),
            reason => setError(errorText(reason))
        ).finally(() => setSaving(false));
    };

    const globalMessageChanged = Boolean(view && globalMessage.trim() !== view.global.deleteCommandsDenyMessage);
    const workspaceMessageChanged = Boolean(override && workspaceMessage.trim() !== override.deleteCommandsDenyMessage);
    const showGlobal = props.scope === undefined || props.scope === 'global';
    const showWorkspace = props.scope === undefined || props.scope === 'workspace';

    return <>
        {showGlobal && <SectionShell
            title="Delete command approval"
            description="Delete commands can wait for approval, run without asking, or be denied automatically. Each workspace inherits this global default unless it has an override."
            action={<button type="button" className="arkcode-agents-settings-secondary" disabled={busy} onClick={() => void load()}>
                <AgentsIcon name="refresh" size={14} />{loading ? 'Loading…' : 'Reload'}
            </button>}
        >
            {!view && !error && <div className="arkcode-agents-settings-loading">Loading command approval…</div>}
            {view && <div className="arkcode-agents-settings-form">
                <Field label="Global mode" hint={MODES.find(item => item.value === view.global.deleteCommands)?.description}>
                    <PopoverSelect
                        ariaLabel="Global delete command approval"
                        value={view.global.deleteCommands}
                        options={MODE_OPTIONS}
                        disabled={busy}
                        onChange={value => saveGlobal({ ...view.global, deleteCommands: value as DeleteCommandApprovalMode }, 'Global command approval saved.')}
                    />
                </Field>
                {globalMode === 'deny' && <>
                    <Field label="Auto-deny message" wide hint="The model receives this message followed by the blocked command.">
                        <textarea
                            className="arkcode-agents-approval-message"
                            rows={3}
                            maxLength={2000}
                            value={globalMessage}
                            placeholder="Explain why the delete command was blocked"
                            disabled={busy}
                            onChange={event => setGlobalMessage(event.target.value)}
                        />
                    </Field>
                    <SettingsSearchRow
                        className="arkcode-agents-settings-actions arkcode-agents-approval-message-actions"
                        mark={false}
                        texts={['Auto-deny message', 'The model receives this message followed by the blocked command.', 'Save message', 'Cancel']}
                    >
                        <button type="button" disabled={busy || !globalMessageChanged} onClick={() => setGlobalMessage(view.global.deleteCommandsDenyMessage)}>Cancel</button>
                        <button type="button" className="primary" disabled={busy || !globalMessageChanged || !globalMessage.trim()} onClick={() => saveGlobal({ ...view.global, deleteCommandsDenyMessage: globalMessage.trim() }, 'Auto-deny message saved.')}>Save message</button>
                    </SettingsSearchRow>
                </>}
                <p className="arkcode-agents-settings-muted arkcode-agents-approval-note">Current global mode: {modeLabel(view.global.deleteCommands)}. The effective mode for {workspace?.name || 'this workspace'} is {modeLabel(view.effective.deleteCommands)}.</p>
            </div>}
        </SectionShell>}
        {showWorkspace && <SectionShell title="Workspace override" description="Inherit the global default or keep a mode and auto-deny message for the selected workspace.">
            {!workspace && <p className="arkcode-agents-settings-muted">Open a workspace to configure an override.</p>}
            {workspace && !view && !error && <div className="arkcode-agents-settings-loading">Loading command approval…</div>}
            {workspace && view && <div className="arkcode-agents-settings-form">
                <Field label="Workspace" plain searchTexts={[workspace.name, workspace.path]}>
                    <div className="arkcode-agents-settings-static">
                        <strong>{workspace.name}</strong>
                        <small>{workspace.path}</small>
                    </div>
                </Field>
                <Field label="Configuration" hint={`Global default: ${modeLabel(view.global.deleteCommands)}. Effective: ${modeLabel(view.effective.deleteCommands)}.`}>
                    <PopoverSelect
                        ariaLabel="Workspace command approval scope"
                        value={override ? 'custom' : 'inherit'}
                        options={[
                            { value: 'inherit', label: 'Use global default' },
                            { value: 'custom', label: 'Custom' }
                        ]}
                        disabled={busy}
                        onChange={value => {
                            if (value === 'inherit') {
                                if (override) {
                                    saveWorkspace({ useGlobal: true }, 'The workspace now uses the global default.');
                                }
                                return;
                            }
                            if (!override) {
                                saveWorkspace({
                                    useGlobal: false,
                                    deleteCommands: view.global.deleteCommands,
                                    deleteCommandsDenyMessage: view.global.deleteCommandsDenyMessage
                                }, 'Workspace command approval saved.');
                            }
                        }}
                    />
                </Field>
                {override && <>
                    <Field label="Delete commands" hint={`Applies only to ${workspace.name}.`}>
                        <PopoverSelect
                            ariaLabel="Workspace delete command approval"
                            value={override.deleteCommands}
                            options={MODE_OPTIONS}
                            disabled={busy}
                            onChange={value => saveWorkspace({
                                useGlobal: false,
                                deleteCommands: value as DeleteCommandApprovalMode,
                                deleteCommandsDenyMessage: override.deleteCommandsDenyMessage
                            }, 'Workspace command approval saved.')}
                        />
                    </Field>
                    {overrideMode === 'deny' && <>
                        <Field label="Workspace auto-deny message" wide hint="The model receives this message for commands blocked in this workspace.">
                            <textarea
                                className="arkcode-agents-approval-message"
                                rows={3}
                                maxLength={2000}
                                value={workspaceMessage}
                                placeholder="Explain why the delete command was blocked"
                                disabled={busy}
                                onChange={event => setWorkspaceMessage(event.target.value)}
                            />
                        </Field>
                        <SettingsSearchRow
                            className="arkcode-agents-settings-actions arkcode-agents-approval-message-actions"
                            mark={false}
                            texts={['Workspace auto-deny message', 'The model receives this message for commands blocked in this workspace.', 'Save message', 'Cancel']}
                        >
                            <button type="button" disabled={busy || !workspaceMessageChanged} onClick={() => setWorkspaceMessage(override.deleteCommandsDenyMessage)}>Cancel</button>
                            <button type="button" className="primary" disabled={busy || !workspaceMessageChanged || !workspaceMessage.trim()} onClick={() => saveWorkspace({
                                useGlobal: false,
                                deleteCommands: 'deny',
                                deleteCommandsDenyMessage: workspaceMessage.trim()
                            }, 'Workspace auto-deny message saved.')}>Save message</button>
                        </SettingsSearchRow>
                    </>}
                </>}
            </div>}
        </SectionShell>}
        {notice && <div className="arkcode-agents-settings-notice">{notice}</div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </>;
}
