import * as React from 'react';
import type { AgentsService } from '../../common/agents-api';
import type { TerminalSettings, TerminalSettingsResponse, TerminalShell } from '../../common/agents-types';
import { PopoverSelect } from '../controls/popover-select';
import { AgentsDialog } from '../dialog';
import { AgentsIcon } from '../icons';
import { TERMINAL_COPY_SHORTCUT } from '../keyboard';
import {
    DEFAULT_TERMINAL_APPEARANCE,
    MAX_TERMINAL_FONT_SIZE,
    MIN_TERMINAL_FONT_SIZE,
    normalizeAppearance,
    type TerminalAppearance
} from './terminal-appearance';

interface Draft {
    shell: TerminalShell;
    executable: string;
    args: string;
    env: string;
}

function toDraft(settings: TerminalSettings): Draft {
    return {
        shell: settings.shell,
        executable: settings.executable,
        args: JSON.stringify(settings.args),
        env: Object.entries(settings.env).map(([key, value]) => `${key}=${value}`).join('\n')
    };
}

function sameDraft(left: Draft, right: Draft): boolean {
    return left.shell === right.shell && left.executable === right.executable && left.args === right.args && left.env === right.env;
}

function parseDraft(draft: Draft): TerminalSettings {
    let args: unknown;
    try {
        args = JSON.parse(draft.args);
    } catch {
        throw new Error('Shell arguments must be a JSON array of strings, for example ["-l"].');
    }
    if (!Array.isArray(args) || !args.every(value => typeof value === 'string')) {
        throw new Error('Shell arguments must be a JSON array of strings, for example ["-l"].');
    }
    const env: Record<string, string> = {};
    for (const [index, line] of draft.env.split(/\r?\n/).entries()) {
        if (!line.trim()) {
            continue;
        }
        const separator = line.indexOf('=');
        const key = line.slice(0, separator).trim();
        if (separator < 1 || !/^[^=\0]+$/.test(key)) {
            throw new Error(`Environment variable on line ${index + 1} must use KEY=VALUE, for example LANG=en_US.UTF-8.`);
        }
        if (Object.hasOwn(env, key)) {
            throw new Error(`Environment variable ${key} is listed more than once.`);
        }
        env[key] = line.slice(separator + 1);
    }
    if (draft.shell === 'custom' && !draft.executable.trim()) {
        throw new Error('Enter the custom shell executable path before saving.');
    }
    return { shell: draft.shell, executable: draft.executable.trim(), args: args as string[], env };
}

export interface TerminalSettingsDialogProps {
    service: AgentsService;
    appearance: TerminalAppearance;
    onAppearanceChange(appearance: TerminalAppearance): void;
    onClose(): void;
}

/**
 * Terminal settings: the shell belongs to the agents host and applies to new terminals;
 * the font is an interface preference that applies to open panes immediately.
 */
export function TerminalSettingsDialog(props: TerminalSettingsDialogProps): React.ReactElement {
    const [response, setResponse] = React.useState<TerminalSettingsResponse>();
    const [draft, setDraft] = React.useState<Draft>();
    const [loading, setLoading] = React.useState(true);
    const [saving, setSaving] = React.useState(false);
    const [notice, setNotice] = React.useState<{ message: string; error: boolean }>();
    const [fontFamily, setFontFamily] = React.useState(props.appearance.fontFamily);
    const [fontSize, setFontSize] = React.useState(String(props.appearance.fontSize));

    React.useEffect(() => {
        let cancelled = false;
        void props.service.getTerminalSettings().then(result => {
            if (cancelled) {
                return;
            }
            setResponse(result);
            setDraft(toDraft(result.settings));
        }, reason => {
            if (!cancelled) {
                setNotice({ message: reason instanceof Error ? reason.message : 'Cannot load the terminal settings.', error: true });
            }
        }).finally(() => {
            if (!cancelled) {
                setLoading(false);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [props.service]);

    const dirty = Boolean(response && draft && !sameDraft(draft, toDraft(response.settings)));

    const updateAppearance = (next: TerminalAppearance): void => {
        const normalized = normalizeAppearance(next);
        setFontFamily(normalized.fontFamily);
        setFontSize(String(normalized.fontSize));
        props.onAppearanceChange(normalized);
    };

    const save = async (): Promise<void> => {
        if (!draft || !response) {
            return;
        }
        let settings: TerminalSettings;
        try {
            settings = parseDraft(draft);
        } catch (reason) {
            setNotice({ message: reason instanceof Error ? reason.message : 'Check the shell settings.', error: true });
            return;
        }
        setSaving(true);
        setNotice(undefined);
        try {
            const result = await props.service.saveTerminalSettings(settings);
            setResponse(result);
            setDraft(toDraft(result.settings));
            setNotice({ message: 'Shell settings saved. New terminals use this profile.', error: false });
        } catch (reason) {
            setNotice({ message: reason instanceof Error ? reason.message : 'Cannot save the terminal settings.', error: true });
        } finally {
            setSaving(false);
        }
    };

    const profiles = (response?.profiles ?? []).filter(profile => profile.available && profile.id !== 'auto' && profile.id !== 'custom');
    const options: Array<{ value: TerminalShell; label: string; description: string }> = [
        { value: 'auto', label: 'Auto', description: 'Windows: PowerShell. macOS and Linux: $SHELL, then zsh or bash.' },
        ...profiles.map(profile => ({ value: profile.id, label: profile.label, description: profile.executable })),
        { value: 'custom', label: 'Custom executable', description: 'Enter a shell that is installed on this machine.' }
    ];

    return <AgentsDialog
        wide
        title="Terminal settings"
        description="The shell is used by the agents host for new terminals. Font preferences apply to the open panes immediately."
        icon="terminal"
        onClose={props.onClose}
        actions={<>
            <button type="button" className="arkcode-agents-secondary-button" onClick={props.onClose}>Close</button>
            <button type="button" className="arkcode-agents-primary-button" disabled={!dirty || saving || loading} onClick={() => void save()}>
                {saving ? 'Saving' : 'Save shell settings'}
            </button>
        </>}
    >
        <div className="arkcode-terminal-settings">
            {notice && <div className={`arkcode-terminal-settings-notice ${notice.error ? 'error' : ''}`} role={notice.error ? 'alert' : 'status'}>
                <AgentsIcon name={notice.error ? 'warning' : 'check'} size={14} />
                <span>{notice.message}</span>
            </div>}
            {loading && <p className="arkcode-terminal-settings-loading"><AgentsIcon name="loader" size={14} className="arkcode-terminal-spin" />Loading terminal settings</p>}
            {!loading && !draft && <p className="arkcode-terminal-settings-loading">The terminal settings are unavailable.</p>}
            {draft && response && <>
                <section className="arkcode-terminal-settings-section">
                    <h3>Shell</h3>
                    <div className="arkcode-terminal-settings-field">
                        <span>Shell profile</span>
                        <PopoverSelect
                            className="arkcode-terminal-settings-select"
                            ariaLabel="Shell profile"
                            value={draft.shell}
                            disabled={saving}
                            menuWidth="auto"
                            options={[
                                ...options.map(option => ({ value: option.value, label: option.label })),
                                ...(options.some(option => option.value === draft.shell) ? [] : [{ value: draft.shell, label: `${draft.shell} (unavailable)` }])
                            ]}
                            onChange={value => setDraft({ ...draft, shell: value as TerminalShell })}
                        />
                        <small>{options.find(option => option.value === draft.shell)?.description ?? `Current shell: ${draft.shell}`}</small>
                    </div>
                    {draft.shell === 'custom' && <label className="arkcode-terminal-settings-field">
                        <span>Custom shell executable</span>
                        <input
                            value={draft.executable}
                            spellCheck={false}
                            autoComplete="off"
                            placeholder={response?.platform === 'win32' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : response?.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'}
                            disabled={saving}
                            onChange={event => setDraft({ ...draft, executable: event.target.value })}
                        />
                        <small>Absolute path of the executable on this machine.</small>
                    </label>}
                    <label className="arkcode-terminal-settings-field">
                        <span>Additional arguments (JSON array)</span>
                        <textarea
                            rows={2}
                            className="arkcode-terminal-settings-textarea"
                            value={draft.args}
                            spellCheck={false}
                            disabled={saving}
                            onChange={event => setDraft({ ...draft, args: event.target.value })}
                        />
                        <small>{'Use a JSON array of strings, such as ["-l"]. [] keeps the profile arguments.'}</small>
                    </label>
                    <label className="arkcode-terminal-settings-field">
                        <span>Environment variables</span>
                        <textarea
                            rows={4}
                            className="arkcode-terminal-settings-textarea"
                            value={draft.env}
                            spellCheck={false}
                            autoComplete="off"
                            placeholder={'LANG=en_US.UTF-8\nMY_VARIABLE=value'}
                            disabled={saving}
                            onChange={event => setDraft({ ...draft, env: event.target.value })}
                        />
                        <small>One KEY=VALUE per line. Values are literal text.</small>
                    </label>
                    <p className="arkcode-terminal-settings-hint">Host platform: {response.platform}. Existing terminals keep their shell; new terminals use the saved profile.</p>
                </section>
                <section className="arkcode-terminal-settings-section">
                    <h3>Appearance</h3>
                    <div className="arkcode-terminal-settings-grid">
                        <label className="arkcode-terminal-settings-field">
                            <span>Font family</span>
                            <input
                                value={fontFamily}
                                spellCheck={false}
                                onChange={event => { if (event.target.value.trim()) updateAppearance({ fontFamily: event.target.value, fontSize: props.appearance.fontSize }); }}
                                onBlur={() => setFontFamily(props.appearance.fontFamily)}
                            />
                            <small>Installed font names separated by commas, for example Consolas, monospace.</small>
                        </label>
                        <label className="arkcode-terminal-settings-field">
                            <span>Font size</span>
                            <input
                                type="number"
                                min={MIN_TERMINAL_FONT_SIZE}
                                max={MAX_TERMINAL_FONT_SIZE}
                                step={1}
                                value={fontSize}
                                onChange={event => {
                                    const value = Number(event.target.value);
                                    if (Number.isFinite(value) && value >= MIN_TERMINAL_FONT_SIZE && value <= MAX_TERMINAL_FONT_SIZE) {
                                        updateAppearance({ fontFamily: props.appearance.fontFamily, fontSize: value });
                                    } else {
                                        setFontSize(event.target.value);
                                    }
                                }}
                                onBlur={() => setFontSize(String(props.appearance.fontSize))}
                            />
                            <small>{MIN_TERMINAL_FONT_SIZE}–{MAX_TERMINAL_FONT_SIZE} pixels.</small>
                        </label>
                    </div>
                    <div className="arkcode-terminal-settings-actions">
                        <button type="button" className="arkcode-agents-secondary-button" onClick={() => updateAppearance(DEFAULT_TERMINAL_APPEARANCE)}>
                            <AgentsIcon name="refresh" size={14} />Reset font defaults
                        </button>
                    </div>
                </section>
                <section className="arkcode-terminal-settings-section">
                    <h3>Keyboard</h3>
                    <p className="arkcode-terminal-settings-hint">{TERMINAL_COPY_SHORTCUT} copies the selection, the toolbar provides Copy, Paste and Fit. Ctrl+C interrupts the running command.</p>
                </section>
            </>}
        </div>
    </AgentsDialog>;
}
