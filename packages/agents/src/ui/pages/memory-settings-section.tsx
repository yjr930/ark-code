import * as React from '@theia/core/shared/react';
import type { GlobalMemorySettingsResponse, MemoryOverridesPatch, MemorySettings, WorkspaceMemorySettingsResponse } from '../../common/agents-types';
import type { AgentsClientStore } from '../client/agents-client';
import { AgentsIcon } from '../icons';

export interface MemorySettingsSectionProps {
    client: AgentsClientStore;
    global?: GlobalMemorySettingsResponse;
    workspace?: WorkspaceMemorySettingsResponse;
    /** A page request is running; the switches wait for it. */
    disabled?: boolean;
    onRefresh(): void;
}

const settingsFields = [
    { key: 'enabled', label: 'Enable Memory', description: 'Give the main Session access to Workspace Memory.' },
    { key: 'autoIndex', label: 'Include short index', description: 'Attach a short index of relevant entries to model requests.' },
    { key: 'reviewEntries', label: 'Use entries needing review', description: 'Let the main Session search, index and read entries that need review.' },
    { key: 'proactive', label: 'Proactive suggestions', description: 'Include the built-in prompt that encourages the agent to suggest useful memories.' }
] as const satisfies ReadonlyArray<{ key: keyof MemorySettings; label: string; description: string }>;

type OverrideChoice = 'inherit' | 'on' | 'off';

const overrideOptions: ReadonlyArray<{ value: OverrideChoice; label: string }> = [
    { value: 'inherit', label: 'Use global default' },
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' }
];

function settingsPatch(key: keyof MemorySettings, value: boolean): Partial<MemorySettings> {
    const patch: Partial<MemorySettings> = {};
    patch[key] = value;
    return patch;
}

function overridesPatch(key: keyof MemorySettings, value: boolean | null): MemoryOverridesPatch {
    const patch: MemoryOverridesPatch = {};
    patch[key] = value;
    return patch;
}

/**
 * Global defaults and the workspace override in the shape of the Web settings section.
 * The desktop shell shows one workspace, so the override always belongs to the bound workspace.
 */
export function MemorySettingsSection(props: MemorySettingsSectionProps): React.ReactElement {
    const [saving, setSaving] = React.useState<keyof MemorySettings>();
    const [failure, setFailure] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();
    const defaults = props.global?.defaults;
    const overrides = props.workspace?.overrides;
    const effective = props.workspace?.effective;
    const busy = Boolean(props.disabled || saving);

    const saveGlobal = async (key: keyof MemorySettings, value: boolean): Promise<void> => {
        setSaving(key);
        setFailure(undefined);
        setNotice(undefined);
        try {
            await props.client.saveMemorySettings(settingsPatch(key, value));
            setNotice('Global Memory default saved.');
        } catch (reason) {
            setFailure(reason instanceof Error && reason.message ? reason.message : 'The global Memory setting could not be saved.');
        } finally {
            setSaving(undefined);
        }
    };

    const saveOverride = async (key: keyof MemorySettings, choice: OverrideChoice): Promise<void> => {
        setSaving(key);
        setFailure(undefined);
        setNotice(undefined);
        try {
            await props.client.saveWorkspaceMemorySettings(overridesPatch(key, choice === 'inherit' ? null : choice === 'on'));
            setNotice('Workspace Memory override saved.');
        } catch (reason) {
            setFailure(reason instanceof Error && reason.message ? reason.message : 'The workspace Memory override could not be saved.');
        } finally {
            setSaving(undefined);
        }
    };

    return <div className="arkcode-agents-memory-settings">
        <section className="arkcode-agents-settings-section" aria-labelledby="arkcode-agents-memory-defaults">
            <div className="arkcode-agents-settings-section-title">
                <AgentsIcon name="sparkles" size={17} />
                <div>
                    <h3 id="arkcode-agents-memory-defaults">Global defaults</h3>
                    <p>Workspaces inherit these settings unless they have an override.</p>
                </div>
            </div>
            {!defaults
                ? <div className="arkcode-agents-memory-message" role="status"><AgentsIcon name="loader" size={14} className="arkcode-agents-memory-spinner" />Loading global defaults…</div>
                : <div className="arkcode-agents-settings-toggle-list">
                    {settingsFields.map(field => <div className="arkcode-agents-settings-toggle-row" key={field.key}>
                        <div>
                            <strong>{field.label}</strong>
                            <span>{field.description}</span>
                        </div>
                        <button
                            type="button"
                            role="switch"
                            aria-label={field.label}
                            aria-checked={defaults[field.key]}
                            disabled={busy}
                            className={`arkcode-agents-settings-toggle ${defaults[field.key] ? 'enabled' : ''}`}
                            onClick={() => void saveGlobal(field.key, !defaults[field.key])}
                        ><span /></button>
                    </div>)}
                </div>}
        </section>

        <section className="arkcode-agents-settings-section" aria-labelledby="arkcode-agents-memory-overrides">
            <div className="arkcode-agents-settings-section-title">
                <AgentsIcon name="folder" size={17} />
                <div>
                    <h3 id="arkcode-agents-memory-overrides">Workspace overrides</h3>
                    <p>You can configure the short index, review entries and proactive suggestions at any time. They take effect when Memory is on for the Workspace.</p>
                </div>
            </div>
            {!overrides || !effective
                ? <div className="arkcode-agents-memory-message" role="status"><AgentsIcon name="loader" size={14} className="arkcode-agents-memory-spinner" />Loading the workspace override…</div>
                : <div className="arkcode-agents-settings-toggle-list">
                    {settingsFields.map(field => {
                        const value = overrides[field.key];
                        const choice: OverrideChoice = value === undefined ? 'inherit' : value ? 'on' : 'off';
                        const statusId = `arkcode-agents-memory-override-${field.key}`;
                        return <div className="arkcode-agents-settings-toggle-row" key={field.key}>
                            <div>
                                <strong>{field.label}</strong>
                                <span id={statusId}>Global default: {defaults?.[field.key] ? 'On' : 'Off'} · Effective: {effective[field.key] ? 'On' : 'Off'}</span>
                            </div>
                            <select
                                className="arkcode-agents-memory-override-select"
                                aria-label={field.label}
                                aria-describedby={statusId}
                                value={choice}
                                disabled={busy}
                                onChange={event => {
                                    const next = event.target.value as OverrideChoice;
                                    if (next !== choice) {
                                        void saveOverride(field.key, next);
                                    }
                                }}
                            >
                                {overrideOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                            </select>
                        </div>;
                    })}
                </div>}
            {failure && <div className="arkcode-agents-memory-failure" role="alert">
                <AgentsIcon name="warning" size={14} />
                <span>{failure}</span>
                <button type="button" className="arkcode-agents-secondary-button" onClick={props.onRefresh}>Reload settings</button>
            </div>}
            {notice && !failure && <p className="arkcode-agents-memory-message" role="status"><AgentsIcon name="check" size={14} />{notice}</p>}
        </section>

        <details className="arkcode-agents-memory-prompt">
            <summary>Proactive suggestion prompt</summary>
            {props.global?.prompt
                ? <pre>{props.global.prompt}</pre>
                : <p className="arkcode-agents-memory-note">{props.global ? 'The service sends no proactive suggestion prompt.' : 'Loading prompt…'}</p>}
            <p className="arkcode-agents-memory-note">You still confirm each suggestion before it is saved to Memory.</p>
        </details>
    </div>;
}
