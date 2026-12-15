import * as React from 'react';
import type { AgentsService } from '../../common/agents-api';
import type { TerminalSettings, TerminalSettingsResponse, TerminalShell } from '../../common/agents-types';
import { PopoverSelect } from '../controls/popover-select';
import { AgentsDialog } from '../dialog';
import { AgentsIcon } from '../icons';
import {
    IS_MAC_CLIENT,
    TERMINAL_CLEAR_SHORTCUT,
    TERMINAL_CLOSE_TAB_SHORTCUT,
    TERMINAL_COPY_SHORTCUT,
    TERMINAL_FIND_SHORTCUT,
    TERMINAL_NEW_TAB_SHORTCUT,
    TERMINAL_PASTE_SHORTCUT,
    TERMINAL_SELECT_ALL_SHORTCUT,
    TERMINAL_ZOOM_IN_SHORTCUT,
    TERMINAL_ZOOM_OUT_SHORTCUT,
    TERMINAL_ZOOM_RESET_SHORTCUT
} from '../keyboard';
import {
    DEFAULT_TERMINAL_APPEARANCE,
    MAX_TERMINAL_FONT_SIZE,
    MAX_TERMINAL_ZOOM,
    MIN_TERMINAL_FONT_SIZE,
    MIN_TERMINAL_ZOOM,
    normalizeAppearance,
    type NormalizedTerminalAppearance,
    type PasteConfirmation,
    type RightClickBehavior,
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

const RIGHT_CLICK_OPTIONS: Array<{ value: RightClickBehavior; label: string; description: string }> = [
    { value: 'menu', label: 'Show context menu', description: 'Open the terminal menu at the pointer.' },
    { value: 'paste', label: 'Paste immediately', description: 'Paste clipboard text without opening the menu.' },
    { value: 'copyPaste', label: 'Copy selection or paste', description: 'Copy and clear a selection; paste when there is no selection.' },
    { value: 'none', label: 'Do nothing', description: 'Ignore right clicks in the terminal.' }
];

const PASTE_CONFIRMATION_OPTIONS: Array<{ value: PasteConfirmation; label: string; description: string }> = [
    { value: 'multiline', label: 'Confirm multi-line paste', description: 'Ask before pasting text with line breaks when bracketed paste is off.' },
    { value: 'always', label: 'Always confirm paste', description: 'Ask before pasting text with line breaks in every mode.' },
    { value: 'off', label: 'Never confirm paste', description: 'Paste text without a confirmation dialog.' }
];

export interface TerminalSettingsDialogProps {
    service: AgentsService;
    appearance: TerminalAppearance | Partial<TerminalAppearance>;
    onAppearanceChange(appearance: TerminalAppearance): void;
    onClose(): void;
}

/**
 * Terminal settings: the shell belongs to the agents host and applies to new terminals;
 * the font and interaction preferences are interface settings that apply to open panes immediately.
 */
export function TerminalSettingsDialog(props: TerminalSettingsDialogProps): React.ReactElement {
    const [response, setResponse] = React.useState<TerminalSettingsResponse>();
    const [draft, setDraft] = React.useState<Draft>();
    const [loading, setLoading] = React.useState(true);
    const [saving, setSaving] = React.useState(false);
    const [notice, setNotice] = React.useState<{ message: string; error: boolean }>();
    const current = normalizeAppearance(props.appearance);
    const currentRef = React.useRef<NormalizedTerminalAppearance>(current);
    currentRef.current = current;
    const [fontFamily, setFontFamily] = React.useState(current.fontFamily);
    const [fontSize, setFontSize] = React.useState(String(current.fontSize));
    const [zoom, setZoom] = React.useState(String(current.zoom));

    React.useEffect(() => {
        setFontFamily(current.fontFamily);
        setFontSize(String(current.fontSize));
        setZoom(String(current.zoom));
    }, [current.fontFamily, current.fontSize, current.zoom]);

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

    const updateAppearance = (patch: Partial<NormalizedTerminalAppearance>): void => {
        const normalized = normalizeAppearance({ ...currentRef.current, ...patch });
        currentRef.current = normalized;
        setFontFamily(normalized.fontFamily);
        setFontSize(String(normalized.fontSize));
        setZoom(String(normalized.zoom));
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
    const copyBehavior = IS_MAC_CLIENT
        ? 'Ctrl+C interrupts the running command.'
        : 'Ctrl+C copies the selection when text is selected; otherwise it interrupts the running command.';
    const selectAllText = TERMINAL_SELECT_ALL_SHORTCUT ? ` Select all: ${TERMINAL_SELECT_ALL_SHORTCUT}.` : '';

    return <AgentsDialog
        wide
        title="Terminal settings"
        description="The shell is used by the agents host for new terminals. Appearance and interaction preferences apply to open panes immediately."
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
                                onChange={event => {
                                    setFontFamily(event.target.value);
                                    if (event.target.value.trim()) {
                                        updateAppearance({ fontFamily: event.target.value });
                                    }
                                }}
                                onBlur={() => setFontFamily(currentRef.current.fontFamily)}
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
                                    setFontSize(event.target.value);
                                    const value = Number(event.target.value);
                                    if (Number.isFinite(value) && value >= MIN_TERMINAL_FONT_SIZE && value <= MAX_TERMINAL_FONT_SIZE) {
                                        updateAppearance({ fontSize: value });
                                    }
                                }}
                                onBlur={() => setFontSize(String(currentRef.current.fontSize))}
                            />
                            <small>{MIN_TERMINAL_FONT_SIZE}–{MAX_TERMINAL_FONT_SIZE} pixels.</small>
                        </label>
                    </div>
                    <div className="arkcode-terminal-settings-actions">
                        <button type="button" className="arkcode-agents-secondary-button" onClick={() => updateAppearance({
                            fontFamily: DEFAULT_TERMINAL_APPEARANCE.fontFamily,
                            fontSize: DEFAULT_TERMINAL_APPEARANCE.fontSize,
                            zoom: DEFAULT_TERMINAL_APPEARANCE.zoom
                        })}>
                            <AgentsIcon name="refresh" size={14} />Reset font defaults
                        </button>
                    </div>
                </section>
                <section className="arkcode-terminal-settings-section">
                    <h3>Interaction</h3>
                    <label className="arkcode-terminal-settings-check">
                        <input
                            type="checkbox"
                            checked={current.copyOnSelection}
                            onChange={event => updateAppearance({ copyOnSelection: event.target.checked })}
                        />
                        <span>Copy selection automatically</span>
                        <small>Write selected text to the clipboard after releasing the mouse.</small>
                    </label>
                    <div className="arkcode-terminal-settings-field">
                        <span>Right-click behavior</span>
                        <PopoverSelect
                            className="arkcode-terminal-settings-select"
                            ariaLabel="Right-click behavior"
                            value={current.rightClickBehavior}
                            menuWidth="auto"
                            options={RIGHT_CLICK_OPTIONS.map(option => ({ value: option.value, label: option.label, description: option.description }))}
                            onChange={value => updateAppearance({ rightClickBehavior: value as RightClickBehavior })}
                        />
                        <small>{RIGHT_CLICK_OPTIONS.find(option => option.value === current.rightClickBehavior)?.description}</small>
                    </div>
                    <div className="arkcode-terminal-settings-field">
                        <span>Paste confirmation</span>
                        <PopoverSelect
                            className="arkcode-terminal-settings-select"
                            ariaLabel="Paste confirmation"
                            value={current.pasteConfirmation}
                            menuWidth="auto"
                            options={PASTE_CONFIRMATION_OPTIONS.map(option => ({ value: option.value, label: option.label, description: option.description }))}
                            onChange={value => updateAppearance({ pasteConfirmation: value as PasteConfirmation })}
                        />
                        <small>{PASTE_CONFIRMATION_OPTIONS.find(option => option.value === current.pasteConfirmation)?.description}</small>
                    </div>
                    <label className="arkcode-terminal-settings-field">
                        <span>Zoom (%)</span>
                        <input
                            type="number"
                            min={MIN_TERMINAL_ZOOM}
                            max={MAX_TERMINAL_ZOOM}
                            step={10}
                            value={zoom}
                            onChange={event => {
                                setZoom(event.target.value);
                                const value = Number(event.target.value);
                                if (Number.isFinite(value) && value >= MIN_TERMINAL_ZOOM && value <= MAX_TERMINAL_ZOOM) {
                                    updateAppearance({ zoom: value });
                                }
                            }}
                            onBlur={() => setZoom(String(currentRef.current.zoom))}
                        />
                        <small>{MIN_TERMINAL_ZOOM}–{MAX_TERMINAL_ZOOM} percent. The default is {DEFAULT_TERMINAL_APPEARANCE.zoom}.</small>
                    </label>
                </section>
                <section className="arkcode-terminal-settings-section">
                    <h3>Keyboard</h3>
                    <p className="arkcode-terminal-settings-hint">
                        Copy: {TERMINAL_COPY_SHORTCUT}. Paste: {TERMINAL_PASTE_SHORTCUT}. Clear: {TERMINAL_CLEAR_SHORTCUT}. Find: {TERMINAL_FIND_SHORTCUT}. Zoom in: {TERMINAL_ZOOM_IN_SHORTCUT}. Zoom out: {TERMINAL_ZOOM_OUT_SHORTCUT}. Reset zoom: {TERMINAL_ZOOM_RESET_SHORTCUT}. New tab: {TERMINAL_NEW_TAB_SHORTCUT}. Close tab: {TERMINAL_CLOSE_TAB_SHORTCUT}.{selectAllText} {copyBehavior}
                    </p>
                </section>
            </>}
        </div>
    </AgentsDialog>;
}
