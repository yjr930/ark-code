import * as React from 'react';
import type { ModelPreferences, SessionAutomationSettings } from '../../common/agents-types';
import { useAgentsClientState } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import { Field, SectionShell, SettingsModelSelect, ToggleRow, errorText } from './sections';
import { SettingsSearchRow } from './settings-search';
import { enabledModelOptions, modelReferenceValue, parseModelReference, type AgentsSettingsSectionProps } from './settings-types';

const MAX_NAMING_PROMPT_LENGTH = 4000;
const MIN_IDLE_COMPACT_MINUTES = 5;
const MAX_IDLE_COMPACT_MINUTES = 1440;
const DEFAULT_IDLE_COMPACT: SessionAutomationSettings['idleCompact'] = { enabled: false, minutes: 50, maxMinutes: 59 };

function idleCompactOf(settings: SessionAutomationSettings): SessionAutomationSettings['idleCompact'] {
    return { ...DEFAULT_IDLE_COMPACT, ...settings.idleCompact };
}

/**
 * Session titles, grouping, idle compaction and the naming prompt, shared by all workspaces.
 * Every change saves immediately, matching the Web settings page.
 */
export function SessionAutomationSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const clientState = useAgentsClientState(props.client);
    const response = clientState.sessionAutomation;
    const [draft, setDraft] = React.useState<SessionAutomationSettings>();
    const [preferences, setPreferences] = React.useState<ModelPreferences>();
    const [namingPrompt, setNamingPrompt] = React.useState('');
    const [minutesDraft, setMinutesDraft] = React.useState('');
    const [maxMinutesDraft, setMaxMinutesDraft] = React.useState('');
    const [minutesError, setMinutesError] = React.useState<string>();
    const [maxMinutesError, setMaxMinutesError] = React.useState<string>();
    const [loading, setLoading] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();

    const load = React.useCallback(async (): Promise<void> => {
        setLoading(true);
        setError(undefined);
        try {
            const [, modelPreferences] = await Promise.all([
                props.client.loadSessionAutomation(),
                props.service.getModelPreferences()
            ]);
            setPreferences(modelPreferences);
        } catch (reason) {
            setError(errorText(reason));
        } finally {
            setLoading(false);
        }
    }, [props.client, props.service]);

    React.useEffect(() => {
        void load();
    }, [load]);

    React.useEffect(() => {
        if (!response) {
            return;
        }
        const next = { ...response.settings, idleCompact: idleCompactOf(response.settings) };
        setDraft(next);
        setNamingPrompt(response.settings.autoName.prompt);
        setMinutesDraft(String(next.idleCompact.minutes));
        setMaxMinutesDraft(String(next.idleCompact.maxMinutes));
        setMinutesError(undefined);
        setMaxMinutesError(undefined);
    }, [response]);

    const busy = loading || saving;

    const save = (next: SessionAutomationSettings, message: string): void => {
        setSaving(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.saveSessionAutomation(next).then(
            () => setNotice(message),
            reason => setError(errorText(reason))
        ).finally(() => setSaving(false));
    };

    const commitMinutes = (): void => {
        if (!draft) {
            return;
        }
        const idleCompact = idleCompactOf(draft);
        const minutes = Number(minutesDraft.trim());
        if (!Number.isInteger(minutes) || minutes < MIN_IDLE_COMPACT_MINUTES || minutes > MAX_IDLE_COMPACT_MINUTES) {
            setMinutesError(`Enter a whole number of minutes from ${MIN_IDLE_COMPACT_MINUTES} to ${MAX_IDLE_COMPACT_MINUTES}.`);
            setMinutesDraft(String(idleCompact.minutes));
            return;
        }
        if (minutes >= idleCompact.maxMinutes) {
            setMinutesError(`The value must be less than the upper limit for inactive time (${idleCompact.maxMinutes} minutes).`);
            setMinutesDraft(String(idleCompact.minutes));
            return;
        }
        setMinutesError(undefined);
        setMinutesDraft(String(minutes));
        if (minutes === idleCompact.minutes) {
            return;
        }
        save({ ...draft, idleCompact: { ...idleCompact, minutes } }, 'Idle compaction time saved.');
    };

    const commitMaxMinutes = (): void => {
        if (!draft) {
            return;
        }
        const idleCompact = idleCompactOf(draft);
        const maxMinutes = Number(maxMinutesDraft.trim());
        if (!Number.isInteger(maxMinutes) || maxMinutes < MIN_IDLE_COMPACT_MINUTES || maxMinutes > MAX_IDLE_COMPACT_MINUTES) {
            setMaxMinutesError(`Enter a whole number of minutes from ${MIN_IDLE_COMPACT_MINUTES} to ${MAX_IDLE_COMPACT_MINUTES}.`);
            setMaxMinutesDraft(String(idleCompact.maxMinutes));
            return;
        }
        if (maxMinutes <= idleCompact.minutes) {
            setMaxMinutesError(`The value must be greater than the inactive time before compaction (${idleCompact.minutes} minutes).`);
            setMaxMinutesDraft(String(idleCompact.maxMinutes));
            return;
        }
        setMaxMinutesError(undefined);
        setMaxMinutesDraft(String(maxMinutes));
        if (maxMinutes === idleCompact.maxMinutes) {
            return;
        }
        save({ ...draft, idleCompact: { ...idleCompact, maxMinutes } }, 'Idle compaction upper limit saved.');
    };

    const namingPromptChanged = Boolean(draft && namingPrompt !== draft.autoName.prompt);
    const namingPromptValid = namingPrompt.trim().length > 0 && namingPrompt.length <= MAX_NAMING_PROMPT_LENGTH;
    const idleCompact = draft ? idleCompactOf(draft) : undefined;
    const modelOptions = enabledModelOptions(preferences?.models ?? []);
    if (props.scope === 'workspace') {
        return <></>;
    }

    return <SectionShell
        icon="clock"
        title="Session automation"
        description="Model generated titles, session grouping, and idle compaction of inactive sessions."
        action={<button type="button" className="arkcode-agents-settings-secondary" disabled={busy} onClick={() => void load()}>
            <AgentsIcon name="refresh" size={14} />{loading ? 'Loading…' : 'Reload'}
        </button>}
    >
        {!draft && !error && <div className="arkcode-agents-settings-loading">Loading session automation…</div>}
        {draft && idleCompact && <div className="arkcode-agents-settings-form">
            <Field label="Utility model" plain hint="Used for naming and grouping requests. Same as the session reuses the session model.">
                <SettingsModelSelect
                    models={modelOptions}
                    value={modelReferenceValue(draft.utilityModel)}
                    ariaLabel="Utility model"
                    inheritLabel="Same as the session"
                    disabled={busy}
                    onChange={value => save(
                        { ...draft, utilityModel: parseModelReference(value) },
                        value ? 'Utility model saved.' : 'Utility model follows the session model.'
                    )}
                />
            </Field>
            <div className="arkcode-agents-settings-toggle-list">
                <ToggleRow title="Automatic session titles" description="Generate a title after the first, second and third turn. Sessions you rename keep your title." checked={draft.autoName.enabled} disabled={busy} onChange={enabled => save({ ...draft, autoName: { ...draft.autoName, enabled } }, enabled ? 'Automatic session titles enabled.' : 'Automatic session titles disabled.')} />
                <ToggleRow title="Automatic session grouping" description="Move an ungrouped session into one existing group when the model finds a fitting group." checked={draft.autoGroup.enabled} disabled={busy} onChange={enabled => save({ ...draft, autoGroup: { enabled } }, enabled ? 'Automatic session grouping enabled.' : 'Automatic session grouping disabled.')} />
                <ToggleRow title="Compact inactive sessions" description="Compact a session that has been inactive for at least the inactive time before compaction and less than the upper limit. Compaction runs as background work, including for sessions that are not open." checked={idleCompact.enabled} disabled={busy} onChange={enabled => save({ ...draft, idleCompact: { ...idleCompact, enabled } }, enabled ? 'Idle compaction enabled.' : 'Idle compaction disabled.')} />
            </div>
            <div className="arkcode-agents-settings-row">
                <Field label="Inactive time before compaction" hint={`Minutes without activity before Ark Code summarizes the session context. Range: ${MIN_IDLE_COMPACT_MINUTES}–${MAX_IDLE_COMPACT_MINUTES} minutes. Default: ${DEFAULT_IDLE_COMPACT.minutes} minutes.`}>
                    <input
                        type="number"
                        aria-label="Inactive time before compaction in minutes"
                        min={MIN_IDLE_COMPACT_MINUTES}
                        max={MAX_IDLE_COMPACT_MINUTES}
                        step={1}
                        value={minutesDraft}
                        disabled={busy}
                        aria-invalid={minutesError ? true : undefined}
                        onChange={event => {
                            setMinutesDraft(event.target.value);
                            setMinutesError(undefined);
                        }}
                        onBlur={commitMinutes}
                        onKeyDown={event => {
                            if (event.key === 'Enter') {
                                event.currentTarget.blur();
                            }
                        }}
                    />
                </Field>
                <Field label="Upper limit for inactive time" hint={`Sessions whose inactivity reaches this limit are not compacted, because the provider prompt cache has expired. Must be greater than the inactive time before compaction. Range: ${MIN_IDLE_COMPACT_MINUTES}–${MAX_IDLE_COMPACT_MINUTES} minutes. Default: ${DEFAULT_IDLE_COMPACT.maxMinutes} minutes.`}>
                    <input
                        type="number"
                        aria-label="Upper limit for inactive time in minutes"
                        min={MIN_IDLE_COMPACT_MINUTES}
                        max={MAX_IDLE_COMPACT_MINUTES}
                        step={1}
                        value={maxMinutesDraft}
                        disabled={busy}
                        aria-invalid={maxMinutesError ? true : undefined}
                        onChange={event => {
                            setMaxMinutesDraft(event.target.value);
                            setMaxMinutesError(undefined);
                        }}
                        onBlur={commitMaxMinutes}
                        onKeyDown={event => {
                            if (event.key === 'Enter') {
                                event.currentTarget.blur();
                            }
                        }}
                    />
                </Field>
            </div>
            {minutesError && <div className="arkcode-agents-settings-error" role="alert">{minutesError}</div>}
            {maxMinutesError && <div className="arkcode-agents-settings-error" role="alert">{maxMinutesError}</div>}
            <Field label="Naming prompt" hint="The instruction is sent as an extra user message after the conversation. The session does not store it, and later requests do not include it.">
                <textarea rows={6} value={namingPrompt} disabled={busy} onChange={event => setNamingPrompt(event.target.value)} />
            </Field>
            <SettingsSearchRow
                className="arkcode-agents-settings-actions"
                mark={false}
                texts={['Naming prompt', 'Reset to default', 'Save naming prompt', 'Cancel']}
            >
                <button type="button" className="arkcode-agents-settings-secondary" disabled={busy || !response?.defaultPrompt || namingPrompt === response.defaultPrompt} onClick={() => setNamingPrompt(response?.defaultPrompt ?? '')}>Reset to default</button>
                <button type="button" disabled={busy || !namingPromptChanged} onClick={() => {
                    if (draft) {
                        setNamingPrompt(draft.autoName.prompt);
                    }
                    setNotice(undefined);
                }}>Cancel</button>
                <button type="button" className="primary" disabled={busy || !namingPromptChanged || !namingPromptValid} onClick={() => save({ ...draft, autoName: { ...draft.autoName, prompt: namingPrompt } }, 'Naming prompt saved.')}>{saving ? 'Saving…' : 'Save naming prompt'}</button>
                {notice && <span className="arkcode-agents-settings-notice">{notice}</span>}
            </SettingsSearchRow>
            {namingPrompt.length > MAX_NAMING_PROMPT_LENGTH && <div className="arkcode-agents-settings-error">The naming prompt must be {MAX_NAMING_PROMPT_LENGTH} characters or fewer.</div>}
        </div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </SectionShell>;
}
