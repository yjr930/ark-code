import * as React from 'react';
import { SettingsPage, useSettingsSearch, type SettingsCategoryOption, type SettingsScopeOption } from '@arkcode/app-bar/lib/browser/settings-page';
import type { AgentsService } from '../../common/agents-api';
import type { TerminalSettings, TerminalSettingsResponse, TerminalShell } from '../../common/agents-types';
import { PopoverSelect } from '../controls/popover-select';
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

type TerminalSettingsCategory = 'shell' | 'appearance' | 'interaction';

const TERMINAL_SETTINGS_CATEGORIES: SettingsCategoryOption[] = [
    { id: 'shell', label: 'Shell' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'interaction', label: 'Interaction' }
];

const TERMINAL_SETTINGS_SCOPES: SettingsScopeOption[] = [
    { id: 'global', label: 'Global' }
];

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

const COPY_BEHAVIOR = IS_MAC_CLIENT
    ? 'Ctrl+C interrupts the running command.'
    : 'Ctrl+C copies the selection when text is selected; otherwise it interrupts the running command.';

const KEYBOARD_SHORTCUTS: Array<{ label: string; keys: string }> = [
    { label: 'Copy', keys: TERMINAL_COPY_SHORTCUT },
    { label: 'Paste', keys: TERMINAL_PASTE_SHORTCUT },
    { label: 'Clear', keys: TERMINAL_CLEAR_SHORTCUT },
    { label: 'Find', keys: TERMINAL_FIND_SHORTCUT },
    { label: 'Zoom in', keys: TERMINAL_ZOOM_IN_SHORTCUT },
    { label: 'Zoom out', keys: TERMINAL_ZOOM_OUT_SHORTCUT },
    { label: 'Reset zoom', keys: TERMINAL_ZOOM_RESET_SHORTCUT },
    { label: 'New tab', keys: TERMINAL_NEW_TAB_SHORTCUT },
    { label: 'Close tab', keys: TERMINAL_CLOSE_TAB_SHORTCUT },
    ...(TERMINAL_SELECT_ALL_SHORTCUT ? [{ label: 'Select all', keys: TERMINAL_SELECT_ALL_SHORTCUT }] : [])
];

interface TerminalSettingsRowProps {
    label: string;
    description?: React.ReactNode;
    htmlFor?: string;
    topAligned?: boolean;
    className?: string;
    children?: React.ReactNode;
}

function TerminalSettingsRow(props: TerminalSettingsRowProps): React.ReactElement {
    const copy = <>
        <strong>{props.label}</strong>
        {props.description !== undefined && <span>{props.description}</span>}
    </>;
    const baseClassName = props.topAligned
        ? 'arkcode-settings-item arkcode-terminal-settings-row-top'
        : 'arkcode-settings-item';
    const className = props.className ? `${baseClassName} ${props.className}` : baseClassName;
    return <div className={className} data-settings-search-item>
        {props.htmlFor
            ? <label className='arkcode-settings-item-copy' htmlFor={props.htmlFor}>{copy}</label>
            : <div className='arkcode-settings-item-copy'>{copy}</div>}
        {props.children !== undefined && <div className='arkcode-settings-item-control'>{props.children}</div>}
    </div>;
}

function TerminalSettingsSection(props: { title: string; hasMatch: boolean; children?: React.ReactNode }): React.ReactElement | null {
    const search = useSettingsSearch();
    const headingMatches = search.matches(props.title);
    if (!props.hasMatch && !headingMatches) {
        return null;
    }
    return <section className='arkcode-settings-section'>
        <div className='arkcode-settings-section-head'>
            <h3>{props.title}</h3>
        </div>
        {props.children}
    </section>;
}

interface TerminalSettingsContentProps {
    response?: TerminalSettingsResponse;
    draft?: Draft;
    loading: boolean;
    saving: boolean;
    dirty: boolean;
    notice?: { message: string; error: boolean };
    current: NormalizedTerminalAppearance;
    fontFamily: string;
    fontSize: string;
    zoom: string;
    activeCategory: TerminalSettingsCategory;
    onDraftChange(draft: Draft): void;
    onSave(): Promise<void>;
    onFontFamilyChange(value: string): void;
    onFontFamilyBlur(): void;
    onFontSizeChange(value: string): void;
    onFontSizeBlur(): void;
    onZoomChange(value: string): void;
    onZoomBlur(): void;
    onUpdateAppearance(patch: Partial<NormalizedTerminalAppearance>): void;
}

function TerminalSettingsContent(props: TerminalSettingsContentProps): React.ReactElement {
    const { response, draft, current } = props;
    const search = useSettingsSearch();
    const profiles = (response?.profiles ?? []).filter(profile => profile.available && profile.id !== 'auto' && profile.id !== 'custom');
    const options: Array<{ value: TerminalShell; label: string; description: string }> = [
        { value: 'auto', label: 'Auto', description: 'Windows: PowerShell. macOS and Linux: $SHELL, then zsh or bash.' },
        ...profiles.map(profile => ({ value: profile.id, label: profile.label, description: profile.executable })),
        { value: 'custom', label: 'Custom executable', description: 'Enter a shell that is installed on this machine.' }
    ];
    const profileDescription = draft
        ? options.find(option => option.value === draft.shell)?.description ?? `Current shell: ${draft.shell}`
        : '';
    const rightClickDescription = RIGHT_CLICK_OPTIONS.find(option => option.value === current.rightClickBehavior)?.description;
    const pasteConfirmationDescription = PASTE_CONFIRMATION_OPTIONS.find(option => option.value === current.pasteConfirmation)?.description;
    const keyboardText = `${KEYBOARD_SHORTCUTS.map(shortcut => `${shortcut.label}: ${shortcut.keys}`).join('. ')}. ${COPY_BEHAVIOR}`;

    const shellProfileMatches = search.matches('Shell profile', profileDescription, draft?.shell);
    const customShellMatches = draft?.shell === 'custom'
        && search.matches('Custom shell executable', 'Absolute path of the executable on this machine.');
    const argsMatches = search.matches('Additional arguments (JSON array)', 'Use a JSON array of strings, such as ["-l"]. [] keeps the profile arguments.');
    const envMatches = search.matches('Environment variables', 'One KEY=VALUE per line. Values are literal text.');
    const shellRowsMatch = Boolean(shellProfileMatches || customShellMatches || argsMatches || envMatches);

    const fontFamilyMatches = search.matches('Font family', 'Installed font names separated by commas, for example Consolas, monospace.');
    const fontSizeMatches = search.matches('Font size', `${MIN_TERMINAL_FONT_SIZE}–${MAX_TERMINAL_FONT_SIZE} pixels.`);
    const resetFontMatches = search.matches('Reset font defaults', 'Restore the default font family, font size and zoom.');
    const fontRowsMatch = fontFamilyMatches || fontSizeMatches || resetFontMatches;
    const zoomMatches = search.matches('Zoom (%)', `${MIN_TERMINAL_ZOOM}–${MAX_TERMINAL_ZOOM} percent. The default is ${DEFAULT_TERMINAL_APPEARANCE.zoom}.`);

    const copySelectionMatches = search.matches('Copy selection automatically', 'Write selected text to the clipboard after releasing the mouse.');
    const rightClickMatches = search.matches('Right-click behavior', rightClickDescription);
    const pasteConfirmationMatches = search.matches('Paste confirmation', pasteConfirmationDescription);
    const mouseRowsMatch = copySelectionMatches || rightClickMatches || pasteConfirmationMatches;
    const keyboardMatches = search.matches('Keyboard shortcuts', keyboardText);

    return <>
        {props.notice && <div className={`arkcode-terminal-settings-notice ${props.notice.error ? 'error' : ''}`} role={props.notice.error ? 'alert' : 'status'}>
            <AgentsIcon name={props.notice.error ? 'warning' : 'check'} size={14} />
            <span>{props.notice.message}</span>
        </div>}
        {props.loading && <p className='arkcode-terminal-settings-loading'><AgentsIcon name='loader' size={14} className='arkcode-terminal-spin' />Loading terminal settings</p>}
        {!props.loading && !draft && <p className='arkcode-terminal-settings-loading'>The terminal settings are unavailable.</p>}
        {draft && response && <>
            {props.activeCategory === 'shell' && <>
                <TerminalSettingsSection title='Shell' hasMatch={shellRowsMatch}>
                    {shellProfileMatches && <TerminalSettingsRow label='Shell profile' description={profileDescription}>
                        <PopoverSelect
                            className='arkcode-terminal-settings-select'
                            ariaLabel='Shell profile'
                            value={draft.shell}
                            disabled={props.saving}
                            menuWidth='auto'
                            options={[
                                ...options.map(option => ({ value: option.value, label: option.label })),
                                ...(options.some(option => option.value === draft.shell) ? [] : [{ value: draft.shell, label: `${draft.shell} (unavailable)` }])
                            ]}
                            onChange={value => props.onDraftChange({ ...draft, shell: value as TerminalShell })}
                        />
                    </TerminalSettingsRow>}
                    {customShellMatches && <TerminalSettingsRow label='Custom shell executable' description='Absolute path of the executable on this machine.' htmlFor='arkcode-terminal-settings-executable'>
                        <input
                            id='arkcode-terminal-settings-executable'
                            className='arkcode-terminal-settings-input arkcode-terminal-settings-input-wide'
                            value={draft.executable}
                            spellCheck={false}
                            autoComplete='off'
                            placeholder={response.platform === 'win32' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : response.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'}
                            disabled={props.saving}
                            onChange={event => props.onDraftChange({ ...draft, executable: event.target.value })}
                        />
                    </TerminalSettingsRow>}
                    {argsMatches && <TerminalSettingsRow label='Additional arguments (JSON array)' description='Use a JSON array of strings, such as ["-l"]. [] keeps the profile arguments.' htmlFor='arkcode-terminal-settings-args' topAligned>
                        <textarea
                            id='arkcode-terminal-settings-args'
                            rows={2}
                            className='arkcode-terminal-settings-textarea arkcode-terminal-settings-textarea-args'
                            value={draft.args}
                            spellCheck={false}
                            disabled={props.saving}
                            onChange={event => props.onDraftChange({ ...draft, args: event.target.value })}
                        />
                    </TerminalSettingsRow>}
                    {envMatches && <TerminalSettingsRow label='Environment variables' description='One KEY=VALUE per line. Values are literal text.' htmlFor='arkcode-terminal-settings-env' topAligned>
                        <textarea
                            id='arkcode-terminal-settings-env'
                            rows={4}
                            className='arkcode-terminal-settings-textarea arkcode-terminal-settings-textarea-env'
                            value={draft.env}
                            spellCheck={false}
                            autoComplete='off'
                            placeholder={'LANG=en_US.UTF-8\nMY_VARIABLE=value'}
                            disabled={props.saving}
                            onChange={event => props.onDraftChange({ ...draft, env: event.target.value })}
                        />
                    </TerminalSettingsRow>}
                    {shellRowsMatch && <p className='arkcode-terminal-settings-hint'>Host platform: {response.platform}. Existing terminals keep their shell; new terminals use the saved profile.</p>}
                    <div className='arkcode-terminal-settings-actions'>
                        <button
                            type='button'
                            className='arkcode-terminal-settings-save'
                            disabled={!props.dirty || props.saving || props.loading}
                            onClick={() => void props.onSave()}
                        >
                            {props.saving ? 'Saving' : 'Save shell settings'}
                        </button>
                    </div>
                </TerminalSettingsSection>
            </>}
            {props.activeCategory === 'appearance' && <>
                <TerminalSettingsSection title='Font' hasMatch={fontRowsMatch}>
                    {fontFamilyMatches && <TerminalSettingsRow className='arkcode-terminal-settings-font-family-row' label='Font family' description='Installed font names separated by commas, for example Consolas, monospace.' htmlFor='arkcode-terminal-settings-font-family'>
                        <input
                            id='arkcode-terminal-settings-font-family'
                            className='arkcode-terminal-settings-input arkcode-terminal-settings-input-wide'
                            value={props.fontFamily}
                            spellCheck={false}
                            onChange={event => props.onFontFamilyChange(event.target.value)}
                            onBlur={props.onFontFamilyBlur}
                        />
                    </TerminalSettingsRow>}
                    {fontSizeMatches && <TerminalSettingsRow label='Font size' description={`${MIN_TERMINAL_FONT_SIZE}–${MAX_TERMINAL_FONT_SIZE} pixels.`} htmlFor='arkcode-terminal-settings-font-size'>
                        <input
                            id='arkcode-terminal-settings-font-size'
                            className='arkcode-terminal-settings-input arkcode-terminal-settings-input-number'
                            type='number'
                            min={MIN_TERMINAL_FONT_SIZE}
                            max={MAX_TERMINAL_FONT_SIZE}
                            step={1}
                            value={props.fontSize}
                            onChange={event => props.onFontSizeChange(event.target.value)}
                            onBlur={props.onFontSizeBlur}
                        />
                    </TerminalSettingsRow>}
                    {resetFontMatches && <TerminalSettingsRow label='Reset font defaults' description='Restore the default font family, font size and zoom.'>
                        <button type='button' className='arkcode-terminal-settings-secondary' onClick={() => props.onUpdateAppearance({
                            fontFamily: DEFAULT_TERMINAL_APPEARANCE.fontFamily,
                            fontSize: DEFAULT_TERMINAL_APPEARANCE.fontSize,
                            zoom: DEFAULT_TERMINAL_APPEARANCE.zoom
                        })}>
                            <AgentsIcon name='refresh' size={14} />Reset font defaults
                        </button>
                    </TerminalSettingsRow>}
                </TerminalSettingsSection>
                <TerminalSettingsSection title='Zoom' hasMatch={zoomMatches}>
                    {zoomMatches && <TerminalSettingsRow label='Zoom (%)' description={`${MIN_TERMINAL_ZOOM}–${MAX_TERMINAL_ZOOM} percent. The default is ${DEFAULT_TERMINAL_APPEARANCE.zoom}.`} htmlFor='arkcode-terminal-settings-zoom'>
                        <input
                            id='arkcode-terminal-settings-zoom'
                            className='arkcode-terminal-settings-input arkcode-terminal-settings-input-number'
                            type='number'
                            min={MIN_TERMINAL_ZOOM}
                            max={MAX_TERMINAL_ZOOM}
                            step={10}
                            value={props.zoom}
                            onChange={event => props.onZoomChange(event.target.value)}
                            onBlur={props.onZoomBlur}
                        />
                    </TerminalSettingsRow>}
                </TerminalSettingsSection>
            </>}
            {props.activeCategory === 'interaction' && <>
                <TerminalSettingsSection title='Mouse and paste' hasMatch={mouseRowsMatch}>
                    {copySelectionMatches && <TerminalSettingsRow label='Copy selection automatically' description='Write selected text to the clipboard after releasing the mouse.' htmlFor='arkcode-terminal-settings-copy-selection'>
                        <input
                            id='arkcode-terminal-settings-copy-selection'
                            type='checkbox'
                            checked={current.copyOnSelection}
                            onChange={event => props.onUpdateAppearance({ copyOnSelection: event.target.checked })}
                        />
                    </TerminalSettingsRow>}
                    {rightClickMatches && <TerminalSettingsRow label='Right-click behavior' description={rightClickDescription}>
                        <PopoverSelect
                            className='arkcode-terminal-settings-select'
                            ariaLabel='Right-click behavior'
                            value={current.rightClickBehavior}
                            menuWidth='auto'
                            options={RIGHT_CLICK_OPTIONS.map(option => ({ value: option.value, label: option.label, description: option.description }))}
                            onChange={value => props.onUpdateAppearance({ rightClickBehavior: value as RightClickBehavior })}
                        />
                    </TerminalSettingsRow>}
                    {pasteConfirmationMatches && <TerminalSettingsRow label='Paste confirmation' description={pasteConfirmationDescription}>
                        <PopoverSelect
                            className='arkcode-terminal-settings-select'
                            ariaLabel='Paste confirmation'
                            value={current.pasteConfirmation}
                            menuWidth='auto'
                            options={PASTE_CONFIRMATION_OPTIONS.map(option => ({ value: option.value, label: option.label, description: option.description }))}
                            onChange={value => props.onUpdateAppearance({ pasteConfirmation: value as PasteConfirmation })}
                        />
                    </TerminalSettingsRow>}
                </TerminalSettingsSection>
                <TerminalSettingsSection title='Keyboard' hasMatch={keyboardMatches}>
                    {keyboardMatches && <div className='arkcode-settings-item arkcode-terminal-settings-keyboard-row' data-settings-search-item>
                        <div className='arkcode-settings-item-copy'>
                            <strong>Keyboard shortcuts</strong>
                            <span>{COPY_BEHAVIOR}</span>
                            <dl className='arkcode-terminal-settings-shortcuts'>
                                {KEYBOARD_SHORTCUTS.map(shortcut => <div className='arkcode-terminal-settings-shortcut' key={shortcut.label}>
                                    <dt>{shortcut.label}</dt>
                                    <dd>{shortcut.keys}</dd>
                                </div>)}
                            </dl>
                        </div>
                    </div>}
                </TerminalSettingsSection>
            </>}
        </>}
    </>;
}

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
    const [searchValue, setSearchValue] = React.useState('');
    const [activeCategory, setActiveCategory] = React.useState<TerminalSettingsCategory>('shell');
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

    const changeFontFamily = (value: string): void => {
        setFontFamily(value);
        if (value.trim()) {
            updateAppearance({ fontFamily: value });
        }
    };

    const changeFontSize = (value: string): void => {
        setFontSize(value);
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= MIN_TERMINAL_FONT_SIZE && parsed <= MAX_TERMINAL_FONT_SIZE) {
            updateAppearance({ fontSize: parsed });
        }
    };

    const changeZoom = (value: string): void => {
        setZoom(value);
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= MIN_TERMINAL_ZOOM && parsed <= MAX_TERMINAL_ZOOM) {
            updateAppearance({ zoom: parsed });
        }
    };

    return <SettingsPage
        title='Settings'
        className='arkcode-terminal-settings-page'
        headerActions={
            <button
                type='button'
                className='arkcode-settings-header-button is-icon'
                title='Close settings'
                aria-label='Close settings'
                onClick={props.onClose}
            >
                <AgentsIcon name='x' size={16} />
            </button>
        }
        scopes={TERMINAL_SETTINGS_SCOPES}
        activeScope='global'
        searchValue={searchValue}
        onSearchChange={setSearchValue}
        searchPlaceholder='Search settings'
        categories={TERMINAL_SETTINGS_CATEGORIES}
        activeCategory={activeCategory}
        onSelectCategory={id => setActiveCategory(id as TerminalSettingsCategory)}
        categoriesLabel='Settings categories'
        emptyMessage='No settings match your search.'
    >
        <TerminalSettingsContent
            response={response}
            draft={draft}
            loading={loading}
            saving={saving}
            dirty={dirty}
            notice={notice}
            current={current}
            fontFamily={fontFamily}
            fontSize={fontSize}
            zoom={zoom}
            activeCategory={activeCategory}
            onDraftChange={setDraft}
            onSave={save}
            onFontFamilyChange={changeFontFamily}
            onFontFamilyBlur={() => setFontFamily(currentRef.current.fontFamily)}
            onFontSizeChange={changeFontSize}
            onFontSizeBlur={() => setFontSize(String(currentRef.current.fontSize))}
            onZoomChange={changeZoom}
            onZoomBlur={() => setZoom(String(currentRef.current.zoom))}
            onUpdateAppearance={updateAppearance}
        />
    </SettingsPage>;
}
