import * as React from 'react';
import type { ProjectInstructionsMode, ProjectInstructionsSettings } from '../../common/agents-types';
import { useAgentsClientState } from '../client/agents-client';
import { PopoverSelect } from '../controls/popover-select';
import { AgentsIcon } from '../icons';
import { Field, SectionShell, errorText } from './sections';
import { SettingsSearchRow } from './settings-search';
import type { AgentsSettingsSectionProps } from './settings-types';

/**
 * Project instruction files a new Session receives: inside the system prompt or as one hidden
 * Session message, plus the user text appended in message mode.
 */
export function ProjectInstructionsSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const clientState = useAgentsClientState(props.client);
    const response = clientState.projectInstructions;
    const [draft, setDraft] = React.useState<ProjectInstructionsSettings>();
    const [loading, setLoading] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();

    const load = React.useCallback(async (): Promise<void> => {
        setLoading(true);
        setError(undefined);
        try {
            await props.client.loadProjectInstructions();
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
        if (response) {
            setDraft(response.settings);
        }
    }, [response]);

    const saved = response?.settings;
    const busy = loading || saving;
    const messageMode = draft?.mode === 'message';
    const changed = Boolean(draft && saved && (draft.mode !== saved.mode || draft.append !== saved.append));

    const save = (): void => {
        if (!draft) {
            return;
        }
        setSaving(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.saveProjectInstructions({ mode: draft.mode, append: draft.append }).then(
            () => setNotice(draft.mode === 'message'
                ? 'Project instructions saved. New sessions receive the instruction message.'
                : 'Project instructions saved. New sessions read the instruction files from the system prompt.'),
            reason => setError(errorText(reason))
        ).finally(() => setSaving(false));
    };

    if (props.scope === 'global') {
        return <></>;
    }

    return <SectionShell
        icon="file"
        title="Project instructions"
        description="Instruction files passed to the Agent in each session. Ark Code reads the AGENTS.md, AGENTS.override.md and CLAUDE.md family files from the workspace and its parent directories."
        action={<button type="button" className="arkcode-agents-settings-secondary" disabled={busy} onClick={() => void load()}>
            <AgentsIcon name="refresh" size={14} />{loading ? 'Loading…' : 'Reload'}
        </button>}
    >
        {!draft && !error && <div className="arkcode-agents-settings-loading">Loading project instructions…</div>}
        {draft && response && <div className="arkcode-agents-settings-form">
            <Field
                label="Delivery mode"
                hint={messageMode
                    ? 'Each new session receives one hidden message built from the detected files and your additional instructions.'
                    : 'The instruction files are part of the system prompt. Read the result in the effective system prompt preview in Agent behavior.'}
            >
                <PopoverSelect
                    ariaLabel="Delivery mode"
                    value={draft.mode}
                    options={[
                        { value: 'system', label: 'System prompt' },
                        { value: 'message', label: 'Session message' }
                    ]}
                    disabled={busy}
                    onChange={value => setDraft({ ...draft, mode: value as ProjectInstructionsMode })}
                />
            </Field>
            <SettingsSearchRow
                className="arkcode-agents-parity-files"
                texts={['Detected files', ...response.files.map(file => file.path), 'AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md']}
            >
                <span>Detected files</span>
                {response.files.length === 0
                    ? <p className="arkcode-agents-settings-muted">No project instruction files were found in the workspace or its parent directories.</p>
                    : <ul>
                        {response.files.map(file => <li key={file.path}>
                            <code title={file.path}>{file.path}</code>
                            <span>{file.characters} characters</span>
                            {file.empty && <em>empty</em>}
                        </li>)}
                    </ul>}
            </SettingsSearchRow>
            <Field
                label="Additional instructions after the generated text"
                hint={messageMode
                    ? 'Placed after the generated text that lists the detected files. New sessions include it at the end of the instruction message.'
                    : 'This text applies to the session message mode only. In system prompt mode, add text to the system prompt in Agent behavior.'}
            >
                <textarea
                    rows={6}
                    value={draft.append}
                    disabled={busy || !messageMode}
                    placeholder="Add your own instructions for the Agent"
                    onChange={event => setDraft({ ...draft, append: event.target.value })}
                />
            </Field>
            <SettingsSearchRow
                className="arkcode-agents-settings-actions"
                mark={false}
                texts={['Delivery mode', 'Additional instructions after the generated text', 'Save project instructions', 'Cancel', 'project instructions']}
            >
                <button type="button" disabled={busy || !changed} onClick={() => {
                    if (saved) {
                        setDraft(saved);
                    }
                    setError(undefined);
                    setNotice(undefined);
                }}>Cancel</button>
                <button type="button" className="primary" disabled={busy || !changed} onClick={save}>{saving ? 'Saving…' : 'Save project instructions'}</button>
                {notice && <span className="arkcode-agents-settings-notice">{notice}</span>}
            </SettingsSearchRow>
            {messageMode
                ? <div className="arkcode-agents-parity-preview">
                    <span>Injected message text</span>
                    <pre className="arkcode-agents-parity-pre">{response.preview || 'Save the project instructions to load the text of the instruction message.'}</pre>
                </div>
                : <p className="arkcode-agents-settings-muted">In this mode the instruction files travel in the system prompt. Open Agent behavior and preview the effective system prompt to read them.</p>}
        </div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </SectionShell>;
}
