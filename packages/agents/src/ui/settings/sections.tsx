import * as React from 'react';
import type { CacheRetentionValue, ExtensionsResponse, GlobalSettings, McpBrowserStatus, McpServerView, ModelOption, ModelPreferences, ProviderOption, SkillSelection, SkillsResponse, SkillView, SubscriptionAuthFlow } from '../../common/agents-types';
import { useAgentsClientState } from '../client/agents-client';
import { thinkingLevelLabel } from '../controls/level-labels';
import { PopoverSelect, type PopoverSelectOption } from '../controls/popover-select';
import { AgentsIcon, type AgentsIconName } from '../icons';
import type { AgentsSettingsSectionProps } from './settings-types';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The queue modes of steering and follow-up messages; the two Agent default controls share them. */
const QUEUE_MODE_OPTIONS: PopoverSelectOption[] = [
    { value: 'all', label: 'All queued' },
    { value: 'one-at-a-time', label: 'One at a time' }
];

/** The placeholder row keeps the wording of the unset state; the trigger repeats it while no retention is stored. */
const CACHE_RETENTION_OPTIONS: PopoverSelectOption[] = [
    { value: '', label: 'Select a retention…', disabled: true },
    { value: 'short', label: 'short' },
    { value: 'long', label: 'long' }
];

export function closestThinkingLevel(levels: readonly GlobalSettings['thinkingLevel'][] | undefined, requested: GlobalSettings['thinkingLevel']): GlobalSettings['thinkingLevel'] {
    const supported = levels?.length ? levels : THINKING_LEVELS;
    if (supported.includes(requested)) {
        return requested;
    }
    const index = THINKING_LEVELS.indexOf(requested);
    return THINKING_LEVELS.slice(index).find(level => supported.includes(level))
        ?? [...THINKING_LEVELS.slice(0, index)].reverse().find(level => supported.includes(level))
        ?? supported[0]
        ?? 'off';
}

const pendingNote = 'This section is a placeholder for the settings phase; the runtime commands already exist in AgentsService.';

export function SectionShell(props: { title: string; description?: string; icon?: AgentsIconName; action?: React.ReactNode; children?: React.ReactNode }): React.ReactElement {
    return <section className="arkcode-agents-settings-section">
        <div className="arkcode-agents-settings-section-title">
            <AgentsIcon name={props.icon ?? 'info'} size={16} />
            <div><h3>{props.title}</h3><p>{props.description ?? pendingNote}</p></div>
            {props.action && <div className="arkcode-agents-settings-section-action">{props.action}</div>}
        </div>
        {props.children}
    </section>;
}

function describeError(reason: unknown): string {
    return reason instanceof Error ? reason.message : String(reason);
}

export function errorText(reason: unknown): string {
    return describeError(reason) || 'The agents service rejected the request.';
}

export function SettingsToggle(props: { checked: boolean; label: string; disabled?: boolean; onChange: (checked: boolean) => void }): React.ReactElement {
    return <button type="button" role="switch" aria-label={props.label} aria-checked={props.checked} disabled={props.disabled} className={`arkcode-agents-settings-toggle ${props.checked ? 'enabled' : ''}`} onClick={() => props.onChange(!props.checked)}><span /></button>;
}

export function ToggleRow(props: { title: string; description: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }): React.ReactElement {
    return <div className="arkcode-agents-settings-toggle-row">
        <div><strong>{props.title}</strong><span>{props.description}</span></div>
        <SettingsToggle checked={props.checked} disabled={props.disabled} label={props.title} onChange={props.onChange} />
    </div>;
}

export function Field(props: { label: string; children: React.ReactNode; hint?: string; plain?: boolean }): React.ReactElement {
    const content = <>
        <span>{props.label}</span>
        {props.children}
        {props.hint && <small>{props.hint}</small>}
    </>;
    return props.plain
        ? <div className="arkcode-agents-settings-field">{content}</div>
        : <label className="arkcode-agents-settings-field">{content}</label>;
}

/**
 * Model picker shared by the settings sections. `inheritLabel` adds a first entry that clears the
 * selection, for settings where an empty value follows the Session model.
 */
export function SettingsModelSelect(props: { models: ModelOption[]; value: string; disabled?: boolean; ariaLabel?: string; inheritLabel?: string; onChange: (value: string) => void }): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    const [query, setQuery] = React.useState('');
    const rootRef = React.useRef<HTMLDivElement>(null);
    const selected = props.models.find(model => model.id === props.value);
    const matches = props.models.filter(model => {
        const term = query.trim().toLowerCase();
        return !term || model.name.toLowerCase().includes(term) || model.id.toLowerCase().includes(term);
    });

    React.useEffect(() => {
        if (!open) {
            return;
        }
        const close = (event: MouseEvent | KeyboardEvent): void => {
            if (event instanceof KeyboardEvent) {
                if (event.key === 'Escape') setOpen(false);
                return;
            }
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
        };
        window.addEventListener('mousedown', close);
        window.addEventListener('keydown', close);
        return () => {
            window.removeEventListener('mousedown', close);
            window.removeEventListener('keydown', close);
        };
    }, [open]);

    return <div className="arkcode-agents-model-picker arkcode-agents-settings-model-picker" ref={rootRef}>
        <button
            type="button"
            className="arkcode-agents-model-trigger"
            disabled={props.disabled}
            aria-label={props.ariaLabel ?? 'Model'}
            aria-haspopup="listbox"
            aria-expanded={open}
            onClick={() => setOpen(current => !current)}
        >
            <span>{selected?.name || (props.inheritLabel && !props.value ? props.inheritLabel : props.value || 'Select model…')}</span>
            <AgentsIcon name="chevron-down" size={12} />
        </button>
        {open && <div className="arkcode-agents-model-popover">
            <input autoFocus type="search" value={query} placeholder="Search models" aria-label="Search models" onChange={event => setQuery(event.target.value)} />
            <div className="arkcode-agents-model-list" role="listbox" aria-label="Models">
                {props.inheritLabel && !query.trim() && <button
                    type="button"
                    role="option"
                    aria-selected={!props.value}
                    className={!props.value ? 'active' : undefined}
                    onClick={() => {
                        props.onChange('');
                        setOpen(false);
                        setQuery('');
                    }}
                >
                    <span>{props.inheritLabel}</span>
                    <small>Use the session model and thinking level</small>
                </button>}
                {matches.map(model => <button
                    type="button"
                    role="option"
                    aria-selected={model.id === props.value}
                    className={model.id === props.value ? 'active' : undefined}
                    key={model.id}
                    onClick={() => {
                        props.onChange(model.id);
                        setOpen(false);
                        setQuery('');
                    }}
                >
                    <span>{model.name || model.id}</span>
                    <small>{Math.round(model.contextWindow / 1000)}k context{model.reasoning ? ' · reasoning' : ''}</small>
                </button>)}
                {matches.length === 0 && <div className="arkcode-agents-model-empty">No model matches this search.</div>}
            </div>
        </div>}
    </div>;
}

function SettingsProviderSelect(props: { providers: ProviderOption[]; value: string; onChange: (value: string) => void }): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    const [query, setQuery] = React.useState('');
    const rootRef = React.useRef<HTMLDivElement>(null);
    const selected = props.providers.find(provider => provider.id === props.value);
    const matches = props.providers.filter(provider => {
        const term = query.trim().toLowerCase();
        return !term || provider.name.toLowerCase().includes(term) || provider.id.toLowerCase().includes(term);
    });

    React.useEffect(() => {
        if (!open) {
            return;
        }
        const close = (event: MouseEvent | KeyboardEvent): void => {
            if (event instanceof KeyboardEvent) {
                if (event.key === 'Escape') setOpen(false);
                return;
            }
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
        };
        window.addEventListener('mousedown', close);
        window.addEventListener('keydown', close);
        return () => {
            window.removeEventListener('mousedown', close);
            window.removeEventListener('keydown', close);
        };
    }, [open]);

    return <div className="arkcode-agents-model-picker arkcode-agents-settings-model-picker" ref={rootRef}>
        <button
            type="button"
            className="arkcode-agents-model-trigger"
            aria-label="Manage provider"
            aria-haspopup="listbox"
            aria-expanded={open}
            onClick={() => setOpen(current => !current)}
        >
            <span>{selected?.name || 'Select provider…'}</span>
            <AgentsIcon name="chevron-down" size={12} />
        </button>
        {open && <div className="arkcode-agents-model-popover">
            <input autoFocus type="search" value={query} placeholder="Search providers" aria-label="Search providers" onChange={event => setQuery(event.target.value)} />
            <div className="arkcode-agents-model-list" role="listbox" aria-label="Providers">
                {matches.map(provider => <button
                    type="button"
                    role="option"
                    aria-selected={provider.id === props.value}
                    className={provider.id === props.value ? 'active' : undefined}
                    key={provider.id}
                    onClick={() => {
                        props.onChange(provider.id);
                        setOpen(false);
                        setQuery('');
                    }}
                >
                    <span>{provider.name}</span>
                    <small>{provider.id} · {provider.configured ? (provider.authLabel || 'Configured') : 'Not configured'}</small>
                </button>)}
                {matches.length === 0 && <div className="arkcode-agents-model-empty">No provider matches this search.</div>}
            </div>
        </div>}
    </div>;
}

function cacheRetentionDefault(settings: GlobalSettings | undefined): CacheRetentionValue | undefined {
    // The service sends the saved default with the global settings; the shared type omits the field.
    const value = (settings as (GlobalSettings & { cacheRetention?: unknown }) | undefined)?.cacheRetention;
    return value === 'short' || value === 'long' ? value : undefined;
}

export function GeneralSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const clientState = useAgentsClientState(props.client);
    const [settings, setSettings] = React.useState<GlobalSettings>();
    const [systemPrompt, setSystemPrompt] = React.useState('');
    const [savedPrompt, setSavedPrompt] = React.useState('');
    const [steeringMode, setSteeringMode] = React.useState<'all' | 'one-at-a-time'>('all');
    const [followUpMode, setFollowUpMode] = React.useState<'all' | 'one-at-a-time'>('all');
    const [compactionEnabled, setCompactionEnabled] = React.useState(true);
    const [retryEnabled, setRetryEnabled] = React.useState(true);
    const [hideReasoning, setHideReasoning] = React.useState(false);
    const [markdownLineBreaks, setMarkdownLineBreaks] = React.useState(true);
    const [promptBusy, setPromptBusy] = React.useState(false);
    const [defaultsBusy, setDefaultsBusy] = React.useState(false);
    const [promptError, setPromptError] = React.useState<string>();
    const [defaultsError, setDefaultsError] = React.useState<string>();
    const [promptNotice, setPromptNotice] = React.useState<string>();
    const [defaultsNotice, setDefaultsNotice] = React.useState<string>();
    const [conversationNotice, setConversationNotice] = React.useState<string>();
    const [conversationError, setConversationError] = React.useState<string>();
    const [promptPreviewOpen, setPromptPreviewOpen] = React.useState(false);
    const [promptPreviewBusy, setPromptPreviewBusy] = React.useState(false);
    const [promptPreviewError, setPromptPreviewError] = React.useState<string>();
    const [retentionBusy, setRetentionBusy] = React.useState(false);
    const [retentionNotice, setRetentionNotice] = React.useState<string>();
    const [retentionError, setRetentionError] = React.useState<string>();
    const cacheRetention = clientState.cacheRetentionDefault ?? cacheRetentionDefault(settings);

    const applySettings = React.useCallback((value: GlobalSettings) => {
        setSettings(value);
        setSystemPrompt(value.agent.systemPrompt.append);
        setSavedPrompt(value.agent.systemPrompt.append);
        setSteeringMode(value.steeringMode);
        setFollowUpMode(value.followUpMode);
        setCompactionEnabled(value.compactionEnabled);
        setRetryEnabled(value.retryEnabled);
        setHideReasoning(value.conversation.hideReasoning);
        setMarkdownLineBreaks(value.conversation.markdownLineBreaks);
    }, []);

    React.useEffect(() => {
        let cancelled = false;
        setPromptError(undefined);
        setDefaultsError(undefined);
        void props.service.getState().then(state => {
            if (!cancelled) {
                applySettings(state.settings);
            }
        }, reason => {
            if (!cancelled) {
                setPromptError(errorText(reason));
            }
        });
        return () => {
            cancelled = true;
        };
    }, [applySettings, props.service]);

    const savePrompt = (): void => {
        if (!settings || systemPrompt === savedPrompt) {
            return;
        }
        const { providers: _providers, ...input } = settings;
        setPromptBusy(true);
        setPromptError(undefined);
        setPromptNotice(undefined);
        void props.service.saveSettings({
            ...input,
            agent: { systemPrompt: { append: systemPrompt } }
        }).then(saved => {
            applySettings(saved);
            setPromptNotice('System prompt saved.');
        }, reason => setPromptError(errorText(reason))).finally(() => setPromptBusy(false));
    };

    const saveDefaults = (patch: Partial<Pick<GlobalSettings, 'steeringMode' | 'followUpMode' | 'compactionEnabled' | 'retryEnabled' | 'conversation'>>, success: string, target: 'defaults' | 'conversation' = 'defaults'): void => {
        if (!settings) {
            return;
        }
        const { providers: _providers, ...input } = settings;
        setDefaultsBusy(true);
        if (target === 'conversation') {
            setConversationError(undefined);
            setConversationNotice(undefined);
        } else {
            setDefaultsError(undefined);
            setDefaultsNotice(undefined);
        }
        void props.service.saveSettings({
            ...input,
            ...patch,
            agent: { systemPrompt: { append: savedPrompt } }
        }).then(saved => {
            setSettings(saved);
            setHideReasoning(saved.conversation.hideReasoning);
            setMarkdownLineBreaks(saved.conversation.markdownLineBreaks);
            props.client.updateSettings(saved);
            if (target === 'conversation') {
                setConversationNotice(success);
            } else {
                setDefaultsNotice(success);
            }
        }, reason => {
            if (target === 'conversation') {
                setConversationError(errorText(reason));
            } else {
                setDefaultsError(errorText(reason));
            }
        }).finally(() => setDefaultsBusy(false));
    };

    const loadSystemPromptPreview = (): void => {
        setPromptPreviewBusy(true);
        setPromptPreviewError(undefined);
        void props.client.loadSystemPrompt()
            .catch(reason => setPromptPreviewError(errorText(reason)))
            .finally(() => setPromptPreviewBusy(false));
    };

    const togglePromptPreview = (): void => {
        const next = !promptPreviewOpen;
        setPromptPreviewOpen(next);
        if (next && !clientState.systemPrompt && !promptPreviewBusy) {
            loadSystemPromptPreview();
        }
    };

    const saveCacheRetention = (value: CacheRetentionValue): void => {
        setRetentionBusy(true);
        setRetentionError(undefined);
        setRetentionNotice(undefined);
        void props.client.saveCacheRetentionDefault(value).then(
            () => setRetentionNotice('Prompt cache retention saved. Sessions using the default pick it up on their next request.'),
            reason => setRetentionError(errorText(reason))
        ).finally(() => setRetentionBusy(false));
    };

    return <>
        <SectionShell icon="wrench" title="System prompt" description="Additional instructions shared by every workspace. Changes apply to newly opened sessions.">
            {!settings && !promptError && <div className="arkcode-agents-settings-loading">Loading settings…</div>}
            {settings && <div className="arkcode-agents-settings-form">
                <Field label="Global append content">
                    <textarea rows={6} className="arkcode-agents-settings-system-prompt" value={systemPrompt} placeholder="Add shared instructions for your Agent" onChange={event => setSystemPrompt(event.target.value)} />
                </Field>
                <div className="arkcode-agents-settings-actions">
                    <button type="button" disabled={promptBusy || systemPrompt === savedPrompt} onClick={() => {
                        setSystemPrompt(savedPrompt);
                        setPromptError(undefined);
                        setPromptNotice(undefined);
                    }}>Cancel</button>
                    <button type="button" className="primary" disabled={promptBusy || systemPrompt === savedPrompt} onClick={savePrompt}>{promptBusy ? 'Saving…' : 'Save system prompt'}</button>
                    {promptNotice && <span className="arkcode-agents-settings-notice">{promptNotice}</span>}
                </div>
            </div>}
            {promptError && <div className="arkcode-agents-settings-error" role="alert">{promptError}</div>}
            <div className="arkcode-agents-parity-inline">
                <button type="button" className="arkcode-agents-settings-secondary" aria-expanded={promptPreviewOpen} onClick={togglePromptPreview}>
                    <AgentsIcon name={promptPreviewOpen ? 'chevron-up' : 'chevron-down'} size={14} />{promptPreviewOpen ? 'Hide the effective system prompt' : 'Preview the effective system prompt'}
                </button>
                {promptPreviewOpen && <button type="button" className="arkcode-agents-settings-secondary" disabled={promptPreviewBusy} onClick={loadSystemPromptPreview}>
                    <AgentsIcon name="refresh" size={14} />{promptPreviewBusy ? 'Loading…' : 'Reload preview'}
                </button>}
            </div>
            {promptPreviewOpen && <div className="arkcode-agents-parity-preview">
                <p className="arkcode-agents-settings-muted">The preview contains the runtime instructions, the tool list, the context files and the shared append content a new session receives.</p>
                <div className="arkcode-agents-parity-files">
                    <span>Optional replacement file</span>
                    <code>{clientState.systemPrompt?.systemPromptPath || 'None'}</code>
                    <span>Optional append file</span>
                    <code>{clientState.systemPrompt?.appendSystemPromptPath || 'None'}</code>
                </div>
                <pre className="arkcode-agents-parity-pre">{promptPreviewBusy ? 'Loading the effective prompt…' : clientState.systemPrompt?.content || 'Reload the preview to read the effective prompt.'}</pre>
            </div>}
            {promptPreviewError && <div className="arkcode-agents-settings-error" role="alert">{promptPreviewError}</div>}
        </SectionShell>
        <SectionShell icon="wrench" title="Agent defaults" description="Conversation behavior shared by all workspaces.">
            {!settings && !defaultsError && <div className="arkcode-agents-settings-loading">Loading settings…</div>}
            {settings && <div className="arkcode-agents-settings-form">
                <div className="arkcode-agents-settings-row">
                    <Field label="Steering messages">
                        <PopoverSelect
                            ariaLabel="Steering messages"
                            value={steeringMode}
                            options={QUEUE_MODE_OPTIONS}
                            disabled={defaultsBusy}
                            onChange={value => {
                                const next = value as typeof steeringMode;
                                setSteeringMode(next);
                                void saveDefaults({ steeringMode: next }, 'Steering mode saved.');
                            }}
                        />
                    </Field>
                    <Field label="Follow-up messages">
                        <PopoverSelect
                            ariaLabel="Follow-up messages"
                            value={followUpMode}
                            options={QUEUE_MODE_OPTIONS}
                            disabled={defaultsBusy}
                            onChange={value => {
                                const next = value as typeof followUpMode;
                                setFollowUpMode(next);
                                void saveDefaults({ followUpMode: next }, 'Follow-up mode saved.');
                            }}
                        />
                    </Field>
                </div>
                <div className="arkcode-agents-settings-toggle-list">
                    <ToggleRow title="Automatic compaction" description="Summarize older context when the model context approaches its limit." checked={compactionEnabled} disabled={defaultsBusy} onChange={value => {
                        setCompactionEnabled(value);
                        void saveDefaults({ compactionEnabled: value }, 'Automatic compaction setting saved.');
                    }} />
                    <ToggleRow title="Automatic retry" description="Retry transient provider failures with the runtime defaults." checked={retryEnabled} disabled={defaultsBusy} onChange={value => {
                        setRetryEnabled(value);
                        void saveDefaults({ retryEnabled: value }, 'Automatic retry setting saved.');
                    }} />
                </div>
                <div className="arkcode-agents-settings-actions">
                    {defaultsNotice && <span className="arkcode-agents-settings-notice">{defaultsNotice}</span>}
                </div>
            </div>}
            {defaultsError && <div className="arkcode-agents-settings-error" role="alert">{defaultsError}</div>}
        </SectionShell>
        <SectionShell icon="clock" title="Prompt cache retention" description="How long a provider keeps the prompt cache entry each model request writes. A session can override this value in its information panel.">
            <div className="arkcode-agents-settings-form">
                <Field label="Default retention" hint="Sent with every model request that has no session override.">
                    <PopoverSelect
                        ariaLabel="Default retention"
                        value={cacheRetention ?? ''}
                        options={CACHE_RETENTION_OPTIONS}
                        placeholder="Select a retention…"
                        disabled={retentionBusy}
                        onChange={value => saveCacheRetention(value as CacheRetentionValue)}
                    />
                </Field>
                <div className="arkcode-agents-settings-actions">
                    {retentionBusy && <span className="arkcode-agents-settings-muted">Saving…</span>}
                    {retentionNotice && <span className="arkcode-agents-settings-notice">{retentionNotice}</span>}
                </div>
            </div>
            {retentionError && <div className="arkcode-agents-settings-error" role="alert">{retentionError}</div>}
        </SectionShell>
        <SectionShell icon="eye" title="Conversation display" description="How conversations and Markdown render in Ark Code.">
            {!settings && !conversationError && <div className="arkcode-agents-settings-loading">Loading settings…</div>}
            {settings && <div className="arkcode-agents-settings-form">
                <div className="arkcode-agents-settings-toggle-list">
                    <ToggleRow title="Hide reasoning" description="Hide reasoning content in every conversation while preserving it in session history." checked={hideReasoning} disabled={defaultsBusy} onChange={value => {
                        setHideReasoning(value);
                        void saveDefaults({ conversation: { hideReasoning: value, markdownLineBreaks } }, 'Reasoning display saved.', 'conversation');
                    }} />
                    <ToggleRow title="Keep line breaks" description="Show each new line in conversations and Markdown on a new line. Turn off to join lines within a paragraph." checked={markdownLineBreaks} disabled={defaultsBusy} onChange={value => {
                        setMarkdownLineBreaks(value);
                        void saveDefaults({ conversation: { hideReasoning, markdownLineBreaks: value } }, 'Line break setting saved.', 'conversation');
                    }} />
                </div>
                <div className="arkcode-agents-settings-actions">
                    {conversationNotice && <span className="arkcode-agents-settings-notice">{conversationNotice}</span>}
                </div>
            </div>}
            {conversationError && <div className="arkcode-agents-settings-error" role="alert">{conversationError}</div>}
        </SectionShell>
    </>;
}

type AuthPrompt = NonNullable<SubscriptionAuthFlow['prompt']>;

function isRedirectPrompt(prompt: AuthPrompt): boolean {
    return prompt.type !== 'select' && (prompt.type === 'manual_code' || /redirect|callback/i.test(prompt.message));
}

function validateAuthPrompt(prompt: AuthPrompt, value: string): string | undefined {
    if (!isRedirectPrompt(prompt) || !/^https?:\/\//i.test(value)) {
        return undefined;
    }
    try {
        const url = new URL(value);
        if (!url.searchParams.get('code')) {
            return 'The redirect URL must include the authorization code. Paste the full URL from the browser address bar.';
        }
    } catch {
        return 'Enter a valid authorization code or redirect URL.';
    }
    return undefined;
}

function AuthFlowView(props: { flow: SubscriptionAuthFlow; service: AgentsSettingsSectionProps['service']; onDone: () => void }): React.ReactElement {
    const { flow } = props;
    const [value, setValue] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [copied, setCopied] = React.useState<number>();
    const prompt = flow.prompt;
    const redirectPrompt = Boolean(prompt && isRedirectPrompt(prompt));

    React.useEffect(() => {
        if (flow.status === 'success') {
            props.onDone();
        }
        // Only the terminal states trigger a refresh.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [flow.status]);

    return <div className="arkcode-agents-auth-flow" role="status">
        <header>
            <strong>{flow.providerId} login</strong>
            <span className={`arkcode-agents-auth-status ${flow.status}`}>
                {flow.status === 'pending' && <AgentsIcon name="loader" size={12} className="arkcode-agents-auth-spinner" />}
                {flow.status}
            </span>
        </header>
        {flow.status === 'pending' && flow.events.map(event => <div key={event.id} className="arkcode-agents-auth-event">
            {event.message && <p>{event.message}</p>}
            {event.url && <div className="arkcode-agents-auth-link-row">
                <p>{event.instructions || 'Use the provider sign-in page to complete the login.'}</p>
                <div className="arkcode-agents-auth-link-actions">
                    <button type="button" className="arkcode-agents-auth-open" title={event.url} onClick={() => void props.service.openExternal(event.url!).catch(() => undefined)}>
                        <AgentsIcon name="link" size={14} />Open sign-in page
                    </button>
                    <button type="button" className="arkcode-agents-auth-copy" onClick={() => {
                        if (!navigator.clipboard) {
                            return;
                        }
                        void navigator.clipboard.writeText(event.url!).then(() => {
                            setCopied(event.id);
                            window.setTimeout(() => setCopied(current => current === event.id ? undefined : current), 1500);
                        }, () => undefined);
                    }}>
                        <AgentsIcon name={copied === event.id ? 'check' : 'copy'} size={14} />{copied === event.id ? 'Copied' : 'Copy link'}
                    </button>
                </div>
            </div>}
            {event.userCode && <p><code>{event.userCode}</code>{event.verificationUri ? ` at ${event.verificationUri}` : ''}</p>}
        </div>)}
        {prompt && <form onSubmit={event => {
            event.preventDefault();
            const trimmed = value.trim();
            if (!trimmed) {
                return;
            }
            const invalid = validateAuthPrompt(prompt, trimmed);
            if (invalid) {
                setError(invalid);
                return;
            }
            setBusy(true);
            setError(undefined);
            void props.service.respondToAuthPrompt(flow.id, prompt.id, trimmed)
                .then(() => setValue(''), reason => setError(errorText(reason)))
                .finally(() => setBusy(false));
        }}>
            {prompt.type === 'select'
                ? <div className="arkcode-agents-auth-select-prompt">
                    <span>{prompt.message}</span>
                    <PopoverSelect
                        ariaLabel={prompt.message}
                        value={value}
                        menuWidth="trigger"
                        placeholder="Select…"
                        options={[
                            { value: '', label: 'Select…' },
                            ...(prompt.options ?? []).map(option => ({ value: option.id, label: option.label }))
                        ]}
                        onChange={next => {
                            setValue(next);
                            setError(undefined);
                        }}
                    />
                </div>
                : <label>{prompt.message}
                    <input type={prompt.type === 'secret' ? 'password' : 'text'} placeholder={prompt.placeholder} value={value} onChange={event => {
                        setValue(event.target.value);
                        setError(undefined);
                    }} />
                </label>}
            {redirectPrompt && <small className="arkcode-agents-auth-hint">Paste the full URL from the browser address bar, including the code and state parameters.</small>}
            <div className="arkcode-agents-auth-actions">
                <button type="submit" disabled={busy || !value.trim()}>Continue</button>
                {flow.status === 'pending' && <button type="button" onClick={() => void props.service.cancelProviderLogin(flow.id)}>Cancel login</button>}
            </div>
        </form>}
        {flow.error && <div className="arkcode-agents-settings-error" role="alert">{flow.error}</div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
        {!prompt && flow.status === 'pending' && <div className="arkcode-agents-auth-actions">
            <button type="button" onClick={() => void props.service.cancelProviderLogin(flow.id)}>Cancel login</button>
        </div>}
    </div>;
}

export function ProvidersSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const [settings, setSettings] = React.useState<GlobalSettings>();
    const [models, setModels] = React.useState<ModelOption[]>([]);
    const [preferences, setPreferences] = React.useState<ModelPreferences>();
    const [provider, setProvider] = React.useState('');
    const [manageProvider, setManageProvider] = React.useState('');
    const [model, setModel] = React.useState('');
    const [thinkingLevel, setThinkingLevel] = React.useState<GlobalSettings['thinkingLevel']>('medium');
    const [subscriptionMode, setSubscriptionMode] = React.useState(false);
    const [apiKey, setApiKey] = React.useState('');
    const [modelSearch, setModelSearch] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [refreshing, setRefreshing] = React.useState(false);
    const [preferencesBusy, setPreferencesBusy] = React.useState(false);
    const [initialLoaded, setInitialLoaded] = React.useState(false);
    const [notice, setNotice] = React.useState<string>();
    const [error, setError] = React.useState<string>();
    const modelRequest = React.useRef(0);
    const stateRequest = React.useRef(0);
    const activeRefreshed = React.useRef(false);
    const clientState = useAgentsClientState(props.client);

    const applySettings = React.useCallback((value: GlobalSettings) => {
        setSettings(value);
        setProvider(value.provider);
        setModel(value.model);
        setThinkingLevel(value.thinkingLevel);
        setManageProvider(current => value.providers.some(item => item.id === current) ? current : (value.provider || value.providers[0]?.id || ''));
    }, []);

    const refresh = React.useCallback(async (): Promise<void> => {
        const request = ++stateRequest.current;
        try {
            const [state, nextPreferences] = await Promise.all([
                props.service.getState(),
                props.service.getModelPreferences()
            ]);
            if (request === stateRequest.current) {
                applySettings(state.settings);
                setPreferences(nextPreferences);
                setError(undefined);
            }
        } catch (reason) {
            if (request === stateRequest.current) {
                setError(errorText(reason));
            }
        }
    }, [applySettings, props.service]);

    React.useEffect(() => {
        void refresh().finally(() => setInitialLoaded(true));
    }, [refresh]);

    const loadModels = React.useCallback(async (providerId: string): Promise<void> => {
        const request = ++modelRequest.current;
        if (!providerId) {
            setModels([]);
            return;
        }
        try {
            const result = await props.service.listModels(providerId);
            if (request === modelRequest.current) {
                setModels(result.models);
            }
        } catch (reason) {
            if (request === modelRequest.current) {
                setError(errorText(reason));
            }
        }
    }, [props.service]);

    React.useEffect(() => {
        void loadModels(manageProvider);
    }, [loadModels, manageProvider]);

    const refreshCatalog = React.useCallback(async (providerId: string, force: boolean): Promise<void> => {
        if (!providerId) {
            return;
        }
        const request = ++stateRequest.current;
        setRefreshing(true);
        setError(undefined);
        try {
            const result = await props.service.refreshModels({ providerId, force, allowNetwork: true });
            const [state, nextPreferences] = await Promise.all([
                props.service.getState(),
                props.service.getModelPreferences()
            ]);
            if (request !== stateRequest.current) {
                return;
            }
            applySettings(state.settings);
            setPreferences(nextPreferences);
            const nextProvider = state.settings.providers.some(item => item.id === providerId)
                ? providerId
                : (state.settings.provider || state.settings.providers[0]?.id || '');
            await loadModels(nextProvider);
            const failure = result.errors.find(entry => entry.providerId === providerId) ?? result.errors[0];
            if (failure) {
                setError(`Model catalog refresh failed for ${failure.providerId}: ${failure.message}`);
            } else if (force) {
                setNotice('Model catalog refreshed.');
            }
        } catch (reason) {
            if (request === stateRequest.current) {
                setError(errorText(reason));
            }
        } finally {
            setRefreshing(false);
        }
    }, [applySettings, loadModels, props.service]);

    React.useEffect(() => {
        if (!props.active) {
            activeRefreshed.current = false;
            return;
        }
        if (!initialLoaded || activeRefreshed.current || !manageProvider) {
            return;
        }
        activeRefreshed.current = true;
        void refreshCatalog(manageProvider, false);
    }, [initialLoaded, manageProvider, props.active, refreshCatalog]);

    const credentialProvider = settings?.providers.find(item => item.id === manageProvider) ?? settings?.providers[0];

    React.useEffect(() => {
        setSubscriptionMode(Boolean(credentialProvider?.usingSubscription));
    }, [credentialProvider?.usingSubscription, manageProvider]);

    const completedFlow = React.useRef<string>();
    React.useEffect(() => {
        const flow = clientState.authFlow;
        if (!flow || flow.status !== 'success' || flow.providerId !== manageProvider || completedFlow.current === flow.id) {
            return;
        }
        completedFlow.current = flow.id;
        void refresh();
    }, [clientState.authFlow, manageProvider, refresh]);

    const selectManageProvider = (nextProvider: string): void => {
        const pending = clientState.authFlow;
        if (pending?.status === 'pending' && pending.providerId !== nextProvider) {
            void props.service.cancelProviderLogin(pending.id).catch(() => undefined);
        }
        setManageProvider(nextProvider);
        setApiKey('');
        setModelSearch('');
        setNotice(undefined);
        setError(undefined);
    };

    const modelEnabled = (modelId: string): boolean => {
        const reference = `${manageProvider}/${modelId}`;
        return preferences?.models.find(model => `${model.provider}/${model.id}` === reference)?.enabled ?? true;
    };

    const persistModelPreferences = (next: ModelPreferences, success: string): void => {
        setPreferences(next);
        setPreferencesBusy(true);
        setError(undefined);
        setNotice(undefined);
        void props.service.saveModelPreferences({
            enabledModels: next.models.filter(model => model.enabled).map(model => `${model.provider}/${model.id}`),
            defaultProvider: next.defaultProvider,
            defaultModel: next.defaultModel,
            thinkingLevel: next.thinkingLevel
        }).then(saved => {
            setPreferences(saved);
            setNotice(success);
            return refresh();
        }, reason => {
            setError(errorText(reason));
            return props.service.getModelPreferences().then(setPreferences, () => undefined);
        }).finally(() => setPreferencesBusy(false));
    };

    const toggleModelVisibility = (item: ModelOption): void => {
        if (!preferences || !manageProvider) {
            return;
        }
        const reference = `${manageProvider}/${item.id}`;
        const selected = preferences.models.find(model => `${model.provider}/${model.id}` === reference);
        if (!selected) {
            setError('Connect this Provider before choosing models.');
            return;
        }
        const enabled = !selected.enabled;
        const models = preferences.models.map(model => `${model.provider}/${model.id}` === reference ? { ...model, enabled } : model);
        const remaining = models.filter(model => model.enabled);
        if (remaining.length === 0) {
            setError('Select at least one model.');
            return;
        }
        const wasDefault = preferences.defaultProvider === manageProvider && preferences.defaultModel === item.id;
        const replacement = wasDefault && !enabled ? remaining[0] : undefined;
        const next: ModelPreferences = {
            ...preferences,
            models,
            ...(replacement ? {
                defaultProvider: replacement.provider,
                defaultModel: replacement.id,
                thinkingLevel: closestThinkingLevel(replacement.thinkingLevels, preferences.thinkingLevel)
            } : {})
        };
        persistModelPreferences(next, 'Model visibility saved.');
    };

    const saveModelDefaults = (nextProvider: string, nextModel: string, nextThinking: GlobalSettings['thinkingLevel'], success: string): void => {
        if (!settings || !nextProvider || !nextModel) {
            return;
        }
        const { providers: _providers, ...input } = settings;
        setBusy(true);
        setError(undefined);
        setNotice(undefined);
        void props.service.saveSettings({ ...input, provider: nextProvider, model: nextModel, thinkingLevel: nextThinking })
            .then(saved => {
                setSettings(saved);
                setProvider(saved.provider);
                setModel(saved.model);
                setThinkingLevel(saved.thinkingLevel);
                setNotice(success);
            }, reason => setError(errorText(reason)))
            .finally(() => setBusy(false));
    };

    const selectDefaultModel = (item: ModelOption): void => {
        if (!manageProvider || (provider === manageProvider && model === item.id)) {
            return;
        }
        const preference = preferences?.models.find(model => model.provider === manageProvider && model.id === item.id);
        if (preference) {
            const nextThinking = closestThinkingLevel(preference.thinkingLevels, thinkingLevel);
            persistModelPreferences({
                ...preferences!,
                models: preferences!.models.map(model => model === preference ? { ...model, enabled: true } : model),
                defaultProvider: manageProvider,
                defaultModel: item.id,
                thinkingLevel: nextThinking
            }, 'Default model saved.');
            return;
        }
        const nextThinking = item.thinkingLevels?.includes(thinkingLevel) ? thinkingLevel : (item.thinkingLevels?.[0] ?? 'off');
        setProvider(manageProvider);
        setModel(item.id);
        setThinkingLevel(nextThinking);
        saveModelDefaults(manageProvider, item.id, nextThinking, 'Default model saved.');
    };

    const saveApiKey = (): void => {
        if (!credentialProvider || !apiKey.trim()) {
            return;
        }
        setBusy(true);
        setError(undefined);
        setNotice(undefined);
        void props.service.loginProvider(credentialProvider.id, apiKey.trim())
            .then(() => {
                setApiKey('');
                setNotice('API key saved.');
                return refresh();
            }, reason => setError(errorText(reason)))
            .finally(() => setBusy(false));
    };

    const disconnect = (): void => {
        if (!credentialProvider) {
            return;
        }
        setBusy(true);
        setError(undefined);
        setNotice(undefined);
        void props.service.logoutProvider(credentialProvider.id)
            .then(() => {
                setNotice('Provider disconnected.');
                return refresh();
            }, reason => setError(errorText(reason)))
            .finally(() => setBusy(false));
    };

    const toggleSubscription = (enabled: boolean): void => {
        setSubscriptionMode(enabled);
        setError(undefined);
        setNotice(undefined);
        if (!credentialProvider) {
            return;
        }
        if (!enabled) {
            const flow = clientState.authFlow;
            if (flow?.providerId === credentialProvider.id && flow.status === 'pending') {
                void props.service.cancelProviderLogin(flow.id).catch(() => undefined);
            }
            return;
        }
        if (!credentialProvider.usingSubscription) {
            setBusy(true);
            void props.service.loginProvider(credentialProvider.id)
                .then(() => setNotice('Subscription login started.'))
                .catch(reason => setError(errorText(reason)))
                .finally(() => setBusy(false));
        }
    };

    const selectedDefaultModel = provider === manageProvider ? models.find(item => item.id === model) : undefined;
    const thinkingLevels = selectedDefaultModel?.thinkingLevels?.length ? selectedDefaultModel.thinkingLevels : THINKING_LEVELS;
    const matches = models.filter(item => {
        const term = modelSearch.trim().toLowerCase();
        return !term || item.name.toLowerCase().includes(term) || item.id.toLowerCase().includes(term);
    });
    const activeFlow = clientState.authFlow?.providerId === credentialProvider?.id ? clientState.authFlow : undefined;
    const showSubscription = Boolean(credentialProvider?.supportsSubscription && subscriptionMode);

    return <SectionShell
        icon="cpu"
        title="Provider and model"
        description="Manage Provider credentials and set the default model for new sessions."
    >
        {settings && <>
            <div className="arkcode-agents-settings-row">
                <Field label="Manage Provider" plain>
                    <SettingsProviderSelect providers={settings.providers} value={manageProvider} onChange={selectManageProvider} />
                </Field>
                <Field label="Default thinking level">
                    <PopoverSelect
                        ariaLabel="Default thinking level"
                        value={thinkingLevel}
                        options={thinkingLevels.map(level => ({ value: level, label: thinkingLevelLabel(level) }))}
                        disabled={busy || !provider || !model || !models.some(item => item.id === model)}
                        onChange={value => {
                            const next = value as GlobalSettings['thinkingLevel'];
                            setThinkingLevel(next);
                            saveModelDefaults(provider, model, next, 'Default thinking level saved.');
                        }}
                    />
                </Field>
            </div>
            {credentialProvider && <div className="arkcode-agents-provider-status-row">
                <div className={`arkcode-agents-provider-status-inline ${credentialProvider.configured ? 'configured' : 'missing'}`}>
                    <i />
                    <span>{credentialProvider.configured
                        ? `Authenticated${credentialProvider.authLabel ? ` · ${credentialProvider.authLabel}` : credentialProvider.authSource ? ` · ${credentialProvider.authSource}` : ''}`
                        : 'Authentication required'}</span>
                </div>
                {credentialProvider.canDisconnect && <button type="button" className="arkcode-agents-settings-secondary" disabled={busy} onClick={disconnect}>Disconnect</button>}
            </div>}
            {credentialProvider?.supportsSubscription && <div className="arkcode-agents-subscription-row">
                <div>
                    <strong>Use subscription account</strong>
                    <span>{credentialProvider.subscriptionName}</span>
                </div>
                <SettingsToggle checked={subscriptionMode} disabled={busy} label="Use subscription account" onChange={toggleSubscription} />
            </div>}
            {showSubscription && activeFlow && activeFlow.status !== 'success' && <AuthFlowView flow={activeFlow} service={props.service} onDone={() => void refresh()} />}
            {showSubscription && activeFlow?.status === 'success' && <p className="arkcode-agents-settings-muted">Subscription connected.</p>}
            {showSubscription && !activeFlow && credentialProvider?.usingSubscription && <p className="arkcode-agents-settings-muted">This provider is authenticated with a subscription.</p>}
            {!showSubscription && credentialProvider && <div className="arkcode-agents-settings-confirm-field">
                <Field label="API key" hint="Write-only. Stored by the runtime in its global credential store and never returned to the client.">
                    <input type="password" autoComplete="off" value={apiKey} placeholder={credentialProvider.configured ? 'Leave empty to keep the current credential' : 'Enter an API key'} onChange={event => setApiKey(event.target.value)} onKeyDown={event => {
                        if (event.key === 'Enter' && apiKey.trim()) {
                            event.preventDefault();
                            saveApiKey();
                        }
                    }} />
                </Field>
                {(apiKey || !credentialProvider.configured) && <div className="arkcode-agents-settings-actions">
                    <button type="button" disabled={busy} onClick={() => setApiKey('')}>Cancel</button>
                    <button type="button" className="primary" disabled={busy || !apiKey.trim()} onClick={saveApiKey}>Save API key</button>
                </div>}
            </div>}
            <div className="arkcode-agents-model-preferences">
                <div className="arkcode-agents-model-preferences-heading">
                    <div>
                        <strong>Models shown in Ark Code</strong>
                        <span>Checked models appear in new and existing session model menus. The starred model is the default for new sessions.</span>
                    </div>
                    <div className="arkcode-agents-model-preferences-actions">
                        <label className="arkcode-agents-model-search">
                            <AgentsIcon name="search" size={12} />
                            <input type="search" value={modelSearch} placeholder="Search models" aria-label="Search models" onChange={event => setModelSearch(event.target.value)} />
                        </label>
                        <button
                            type="button"
                            className="arkcode-agents-settings-secondary arkcode-agents-model-refresh"
                            aria-label="Refresh models"
                            title="Refresh the model catalog"
                            disabled={busy || refreshing || !manageProvider}
                            onClick={() => void refreshCatalog(manageProvider, true)}
                        >
                            <AgentsIcon name="refresh" size={14} className={refreshing ? 'arkcode-agents-auth-spinner' : undefined} />
                            {refreshing ? 'Refreshing…' : 'Refresh models'}
                        </button>
                    </div>
                </div>
                <div className="arkcode-agents-model-preferences-list">
                    {matches.length > 0 ? <div className="arkcode-agents-model-provider-group">
                        <div className="arkcode-agents-model-provider-heading">
                            <strong>{credentialProvider?.name || 'Models'}</strong>
                            <span>{matches.filter(item => modelEnabled(item.id)).length} selected</span>
                        </div>
                        {matches.map(item => {
                            const isDefault = provider === manageProvider && model === item.id;
                            const enabled = modelEnabled(item.id);
                            const selectable = Boolean(preferences?.models.some(model => model.provider === manageProvider && model.id === item.id));
                            return <div className={`arkcode-agents-model-preference-row ${isDefault ? 'default' : ''} ${enabled ? 'enabled' : ''}`} key={item.id}>
                                <label className="arkcode-agents-model-visibility" title={selectable ? undefined : 'Connect this Provider before choosing models.'}>
                                    <input
                                        type="checkbox"
                                        checked={enabled}
                                        disabled={!selectable || busy || preferencesBusy}
                                        aria-label={`${enabled ? 'Hide' : 'Show'} ${item.name || item.id} in model menus`}
                                        onChange={() => toggleModelVisibility(item)}
                                    />
                                </label>
                                <div>
                                    <strong>{item.name || item.id}</strong>
                                    <small>{manageProvider}/{item.id} · {Math.round(item.contextWindow / 1000)}k context{item.reasoning ? ' · reasoning' : ''}</small>
                                </div>
                                <button
                                    type="button"
                                    className={`arkcode-agents-model-default ${isDefault ? 'selected' : ''}`}
                                    aria-label={isDefault ? `${item.name || item.id} is the default model` : `Use ${item.name || item.id} as default`}
                                    aria-pressed={isDefault}
                                    disabled={busy || preferencesBusy}
                                    onClick={() => selectDefaultModel(item)}
                                ><AgentsIcon name="star" size={14} /></button>
                            </div>;
                        })}
                    </div> : <div className="arkcode-agents-model-preferences-empty">
                        {models.length ? 'No models match this search.' : 'Configure this Provider to load its models.'}
                    </div>}
                </div>
            </div>
        </>}
        {!settings && !error && <div className="arkcode-agents-settings-loading">Loading providers…</div>}
        {notice && <div className="arkcode-agents-settings-notice">{notice}</div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </SectionShell>;
}

export function SkillsSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const [data, setData] = React.useState<SkillsResponse>();
    const [selection, setSelection] = React.useState<SkillSelection>();
    const [expanded, setExpanded] = React.useState<string>();
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();
    const [busy, setBusy] = React.useState(false);
    const [refreshing, setRefreshing] = React.useState(false);
    const [preferencesBusy, setPreferencesBusy] = React.useState(false);
    const clientState = useAgentsClientState(props.client);
    const workspace = clientState.workspace;

    const load = React.useCallback(async (): Promise<void> => {
        try {
            const response = await props.service.listSkills();
            setData(response);
            setSelection(response.selection);
            setError(undefined);
        } catch (reason) {
            setError(errorText(reason));
        }
    }, [props.service]);

    React.useEffect(() => {
        void load();
    }, [load]);

    const disabledFor = (scope: SkillView['scope'], name: string): boolean => {
        if (!selection) {
            return true;
        }
        if (scope === 'builtin') {
            return selection.disabledBuiltin.includes(name);
        }
        if (scope === 'global') {
            return selection.disabledGlobal.includes(name);
        }
        return (selection.disabledWorkspace[data?.workspaceId ?? ''] ?? []).includes(name);
    };

    const toggle = (scope: SkillView['scope'], name: string): void => {
        if (!selection || !data) {
            return;
        }
        const next: SkillSelection = { disabledBuiltin: [...selection.disabledBuiltin], disabledGlobal: [...selection.disabledGlobal], disabledWorkspace: { ...selection.disabledWorkspace } };
        const toggleList = (list: string[]): string[] => list.includes(name) ? list.filter(item => item !== name) : [...list, name];
        if (scope === 'builtin') {
            next.disabledBuiltin = toggleList(next.disabledBuiltin);
        } else if (scope === 'global') {
            next.disabledGlobal = toggleList(next.disabledGlobal);
        } else {
            next.disabledWorkspace[data.workspaceId] = toggleList(next.disabledWorkspace[data.workspaceId] ?? []);
        }
        setSelection(next);
        setNotice(undefined);
        save(next);
    };

    const save = (next: SkillSelection): void => {
        setBusy(true);
        setError(undefined);
        void props.service.saveSkillSelection(next).then(response => {
            setData(response);
            setSelection(response.selection);
            setNotice('Skill selection saved. New sessions use the updated set.');
        }, reason => {
            setError(errorText(reason));
            return load();
        }).finally(() => setBusy(false));
    };

    const refresh = (): void => {
        setRefreshing(true);
        setError(undefined);
        setNotice(undefined);
        void props.service.reloadSkills().then(result => {
            setNotice(result.reloaded > 0
                ? `Skills reloaded. ${result.reloaded} idle ${result.reloaded === 1 ? 'session uses' : 'sessions use'} the updated set.`
                : 'Skills reloaded. New sessions use the updated set.');
            return load();
        }, reason => setError(errorText(reason))).finally(() => setRefreshing(false));
    };

    const enabledSkills = data ? [...data.builtin, ...data.global, ...data.workspace].filter(skill => skill.enabled) : [];
    const descriptionLength = enabledSkills.filter(skill => !skill.explicitOnly).reduce((total, skill) => total + skill.description.length, 0);
    const estimatedTokens = Math.ceil(descriptionLength / 4);

    const groups: Array<{ title: string; description: string; scope: SkillView['scope']; icon: AgentsIconName; skills: SkillView[] }> = data ? [
        { title: 'Built-in skills', description: 'Skills shipped with Ark Code. They update with each release.', scope: 'builtin', icon: 'sparkles', skills: data.builtin },
        { title: 'Global skills', description: 'Skills in the global agent directory. Available in every workspace.', scope: 'global', icon: 'globe', skills: data.global },
        { title: 'Workspace skills', description: 'Skills in the selected workspace: .pi/skills and .agents/skills.', scope: 'workspace', icon: 'folder', skills: data.workspace }
    ] : [];

    const renderRows = (skills: SkillView[], scope: SkillView['scope']): React.ReactNode => {
        if (skills.length === 0) {
            return <p className="arkcode-agents-settings-muted">{scope === 'builtin' ? 'No built-in skills found.' : scope === 'global' ? 'No global skills found.' : 'No workspace skills found.'}</p>;
        }
        return <div className="arkcode-agents-skill-list">{skills.map(skill => {
            const key = `${scope}:${skill.name}`;
            const open = expanded === key;
            const isBrowser = scope === 'builtin' && skill.name === 'browser';
            const enabled = !disabledFor(scope, skill.name);
            const status = enabled ? (skill.explicitOnly ? 'Explicit only' : 'Enabled') : 'Disabled';
            return <div className="arkcode-agents-skill-row" key={key}>
                <input
                    className="arkcode-agents-skill-check"
                    type="checkbox"
                    checked={enabled}
                    disabled={busy || isBrowser}
                    aria-label={`${enabled ? 'Disable' : 'Enable'} ${skill.name}`}
                    onChange={() => toggle(scope, skill.name)}
                />
                <div className="arkcode-agents-skill-copy">
                    <div className="arkcode-agents-skill-title">
                        <strong>{skill.name}</strong>
                        <span className={`arkcode-agents-settings-badge ${skill.source === 'built-in' ? 'builtin' : 'managed'}`}>{skill.source === 'built-in' ? 'Built-in' : 'Managed'}</span>
                        <span className={`arkcode-agents-settings-status ${enabled ? (skill.explicitOnly ? 'explicit' : 'enabled') : 'disabled'}`}>{status}</span>
                    </div>
                    <p>{skill.description || 'No description.'}</p>
                    {isBrowser && !enabled && <p className="arkcode-agents-settings-muted">Enable playwright in MCP to use this skill.</p>}
                    <code className="arkcode-agents-skill-path" title={skill.location}>{skill.location}</code>
                </div>
                <button type="button" className="arkcode-agents-settings-secondary arkcode-agents-skill-view" aria-expanded={open} onClick={() => setExpanded(open ? undefined : key)}>
                    <AgentsIcon name={open ? 'eye-off' : 'eye'} size={14} />{open ? 'Hide' : 'View'}
                </button>
                {open && <div className="arkcode-agents-skill-details">
                    <dl>
                        <div><dt>Source</dt><dd>{skill.source === 'built-in' ? 'Built-in' : 'Managed'}</dd></div>
                        <div><dt>Scope</dt><dd>{scope}</dd></div>
                        <div><dt>Origin</dt><dd>{skill.origin}</dd></div>
                        <div><dt>Mode</dt><dd>{skill.explicitOnly ? 'Explicit invocation only' : 'Model list and explicit invocation'}</dd></div>
                        <div><dt>Location</dt><dd><code>{skill.location}</code></dd></div>
                    </dl>
                </div>}
            </div>;
        })}</div>;
    };

    return <>
        <div className="arkcode-agents-settings-overview">
            <div className="arkcode-agents-settings-summary">
                {data ? <>
                    <span><strong>{enabledSkills.length}</strong> skills enabled</span>
                    <span>Model-visible descriptions <strong>{descriptionLength.toLocaleString()}</strong> characters</span>
                    <span>Estimated context <strong>~{estimatedTokens.toLocaleString()}</strong> tokens</span>
                </> : <span>{refreshing ? 'Loading skills' : 'Skills unavailable'}</span>}
            </div>
            <button type="button" className="arkcode-agents-settings-secondary" title="Reload skill files and refresh the idle sessions that use them" disabled={busy || refreshing} onClick={refresh}>
                <AgentsIcon name="refresh" size={14} />{refreshing ? 'Reloading…' : 'Reload skills'}
            </button>
        </div>
        {notice && <div className="arkcode-agents-settings-notice">{notice}</div>}
        {groups.map(group => <SectionShell icon={group.icon} title={group.title} description={group.description} key={group.scope}>
            {group.scope === 'workspace' && <Field label="Workspace" plain>
                <div className="arkcode-agents-settings-static">
                    <strong>{workspace?.name || 'Current workspace'}</strong>
                    <small>{workspace?.path}</small>
                </div>
            </Field>}
            {renderRows(group.skills, group.scope)}
        </SectionShell>)}
        {data && data.diagnostics.length > 0 && <SectionShell icon="warning" title="Diagnostics" description="Problems found while scanning skill directories.">
            {data.diagnostics.map((diagnostic, index) => <p className="arkcode-agents-settings-diagnostic" key={`${diagnostic.path}:${index}`}><code>{diagnostic.path}</code> {diagnostic.message}</p>)}
        </SectionShell>}
        {!data && !error && <div className="arkcode-agents-settings-loading">Loading skills…</div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </>;
}

export function McpSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const clientState = useAgentsClientState(props.client);
    const data = clientState.mcpServers;
    const [busy, setBusy] = React.useState<string>();
    const [refreshing, setRefreshing] = React.useState(false);
    const [preferencesBusy, setPreferencesBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();
    const [browserBusy, setBrowserBusy] = React.useState(false);
    const browserPolls = React.useRef(0);
    const browser = clientState.mcpBrowser;

    const load = React.useCallback(async (): Promise<void> => {
        try {
            await props.client.refreshMcpServers();
            setError(undefined);
        } catch (reason) {
            setError(errorText(reason));
        }
    }, [props.client]);

    // The shell prefetches the servers at startup, so the section reads only when the store has none.
    React.useEffect(() => {
        if (props.client.getState().mcpServers) {
            return;
        }
        void load();
    }, [load, props.client]);

    React.useEffect(() => {
        void props.client.loadMcpBrowserStatus().catch(reason => setError(errorText(reason)));
    }, [props.client]);

    // The installer runs inside the service; the status poll ends when it reports a terminal state.
    React.useEffect(() => {
        if (props.active === false || browser?.state !== 'installing') {
            return;
        }
        const timer = window.setInterval(() => {
            if (browserPolls.current >= 200) {
                window.clearInterval(timer);
                setNotice('Status polling stopped. Use Check status to read the installer state.');
                return;
            }
            browserPolls.current += 1;
            void props.client.loadMcpBrowserStatus().catch(() => undefined);
        }, 3000);
        return () => window.clearInterval(timer);
    }, [browser?.state, props.active, props.client]);

    const refresh = (): void => {
        setRefreshing(true);
        setNotice(undefined);
        void load().finally(() => setRefreshing(false));
    };

    const toggle = (name: string, enabled: boolean): void => {
        setBusy(name);
        setError(undefined);
        setNotice(undefined);
        void props.service.setMcpEnabled(name, enabled).then(() => load(), reason => setError(errorText(reason))).finally(() => setBusy(undefined));
    };

    const toggleAdvanced = (name: string, enabled: boolean): void => {
        setBusy(name);
        setError(undefined);
        setNotice(undefined);
        void props.client.setMcpAdvanced(name, enabled).then(() => {
            setNotice(`${name} advanced capabilities ${enabled ? 'enabled' : 'disabled'}.`);
            return load();
        }, reason => setError(errorText(reason))).finally(() => setBusy(undefined));
    };

    const installBrowser = (): void => {
        browserPolls.current = 0;
        setBrowserBusy(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.installMcpBrowser().then(
            () => setNotice('Browser runtime installation started. The status updates while this section is open.'),
            reason => setError(errorText(reason))
        ).finally(() => setBrowserBusy(false));
    };

    const stateLabel = (server: McpServerView): string => {
        if (!server.enabled) return 'Disabled';
        if (server.state === 'starting') return 'Checking connection';
        if (server.state === 'connected') return 'Connected';
        if (server.state === 'needs-sign-in') return 'Sign-in required';
        if (server.state === 'failed') return 'Failed';
        return server.state;
    };

    const sourceLabel = (source: McpServerView['source']): string => source === 'built-in' ? 'Built-in' : source === 'project' ? 'Project (.pi/mcp.json)' : 'User';

    return <SectionShell
        icon="link"
        title="MCP servers"
        description="Servers available to the Agent. Server definitions are managed in the runtime MCP configuration."
        action={<button type="button" className="arkcode-agents-settings-secondary" disabled={refreshing || Boolean(busy)} onClick={refresh}>
            <AgentsIcon name="refresh" size={14} />{refreshing ? 'Refreshing…' : 'Refresh'}
        </button>}
    >
        {data && <>
            {data.errors.length > 0 && <div className="arkcode-agents-settings-error" role="alert">
                <strong>Configuration errors</strong>
                {data.errors.map((message, index) => <p key={index}>{message}</p>)}
            </div>}
            {data.servers.length > 0 ? <div className="arkcode-agents-mcp-list">{data.servers.map(server => <div className="arkcode-agents-mcp-row" key={server.name}>
                <div className="arkcode-agents-mcp-head">
                    <div className="arkcode-agents-mcp-title">
                        <strong>{server.name}</strong>
                        {server.name === 'playwright' && <span className="arkcode-agents-settings-badge recommended">Recommended</span>}
                        <span className={`arkcode-agents-settings-status ${!server.enabled ? 'disabled' : server.state === 'connected' ? 'enabled' : server.state === 'failed' ? 'failed' : 'explicit'}`} title={server.diagnostics[0] || undefined}>{stateLabel(server)}</span>
                    </div>
                    <SettingsToggle checked={server.enabled} disabled={refreshing || Boolean(busy)} label={`${server.enabled ? 'Disable' : 'Enable'} ${server.name}`} onChange={checked => toggle(server.name, checked)} />
                </div>
                <div className="arkcode-agents-mcp-meta">
                    <span><em>Source</em><strong>{sourceLabel(server.source)}</strong></span>
                    <span className="arkcode-agents-mcp-transport"><em>Transport</em><strong>{server.transport || '—'}</strong></span>
                    <span><em>Exposure</em><strong>{server.exposure || '—'}</strong></span>
                    <span><em>Registered actions</em><strong>{server.tools.length}</strong></span>
                </div>
                {server.name === 'playwright' && <div className="arkcode-agents-mcp-advanced">
                    <div><strong>Advanced capabilities</strong><span>{server.enabled ? 'Storage, network, DevTools, vision and configuration actions.' : 'Enable playwright to change advanced capabilities.'}</span></div>
                    <SettingsToggle checked={server.advanced} disabled={!server.enabled || refreshing || Boolean(busy)} label={`${server.advanced ? 'Disable' : 'Enable'} advanced capabilities of ${server.name}`} onChange={checked => toggleAdvanced(server.name, checked)} />
                </div>}
                {server.tools.length > 0 && <p className="arkcode-agents-settings-muted">Tools: {server.tools.join(', ')}</p>}
                {server.diagnostics.map((message, index) => <div className="arkcode-agents-settings-error" key={index}>{message}</div>)}
            </div>)}</div> : <p className="arkcode-agents-settings-muted">No MCP servers are configured. Add entries to <code>~/.arkcode/mcp.json</code> or the workspace <code>.pi/mcp.json</code>.</p>}
            {data.servers.some(server => server.name === 'playwright') && <div className="arkcode-agents-parity-browser">
                <div className="arkcode-agents-parity-row">
                    <div className="arkcode-agents-parity-row-main">
                        <strong>Browser runtime</strong>
                        <span>{browserLabel(browser)}{browser?.version ? ` · ${browser.version}` : ''}</span>
                        {browser?.directory && <code className="arkcode-agents-parity-path">{browser.directory}</code>}
                    </div>
                    <div className="arkcode-agents-parity-row-actions">
                        <button type="button" className="arkcode-agents-settings-secondary" disabled={browserBusy || refreshing || Boolean(busy)} onClick={() => void props.client.loadMcpBrowserStatus().catch(reason => setError(errorText(reason)))}>
                            <AgentsIcon name="refresh" size={14} />Check status
                        </button>
                        <button type="button" className="arkcode-agents-settings-secondary" disabled={browserBusy || browser?.state === 'installed' || browser?.state === 'installing'} onClick={installBrowser}>
                            <AgentsIcon name="package" size={14} />{browserBusy || browser?.state === 'installing' ? 'Installing…' : 'Install browser runtime'}
                        </button>
                    </div>
                </div>
                {browser?.state === 'failed' && browser.log && <pre className="arkcode-agents-parity-pre">{browser.log.slice(-1200)}</pre>}
                {browser?.state !== 'installed' && browser?.state !== 'installing' && <p className="arkcode-agents-settings-muted">The playwright server needs the Chromium headless shell that the install action places in this directory. Enabling playwright before the runtime is installed leaves the server in a failed state.</p>}
            </div>}
        </>}
        {notice && <div className="arkcode-agents-settings-notice">{notice}</div>}
        {!data && !error && <div className="arkcode-agents-settings-loading">Loading MCP servers…</div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </SectionShell>;
}

function browserLabel(status: McpBrowserStatus | undefined): string {
    if (!status) return 'Status unavailable';
    if (status.state === 'installed') return 'Installed';
    if (status.state === 'installing') return 'Installing';
    if (status.state === 'failed') return 'Installation failed';
    return 'Not installed';
}

export function ExtensionsSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const [data, setData] = React.useState<ExtensionsResponse>();
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();

    const load = React.useCallback(async (): Promise<void> => {
        try {
            setData(await props.service.listExtensions());
            setError(undefined);
        } catch (reason) {
            setError(errorText(reason));
        }
    }, [props.service]);

    React.useEffect(() => {
        void load();
    }, [load]);

    const refresh = (): void => {
        setBusy(true);
        setError(undefined);
        setNotice(undefined);
        void props.service.reloadExtensions().then(result => {
            setNotice(result.reloaded > 0 ? `Extensions reloaded. ${result.reloaded} idle session${result.reloaded === 1 ? ' uses' : 's use'} the updated set.` : 'Extensions reloaded. New sessions use the updated set.');
            return load();
        }, reason => setError(errorText(reason))).finally(() => setBusy(false));
    };

    const loadedCount = data ? data.extensions.filter(extension => extension.status === 'loaded').length : 0;
    const toolCount = data ? data.extensions.reduce((total, extension) => total + extension.tools.length, 0) : 0;

    return <>
        <div className="arkcode-agents-settings-overview">
            <div className="arkcode-agents-settings-summary">
                {data ? <>
                    <span><strong>{loadedCount}</strong> extensions loaded</span>
                    <span><strong>{toolCount}</strong> registered tools</span>
                </> : <span>{busy ? 'Loading extensions' : 'Extensions unavailable'}</span>}
            </div>
            <button type="button" className="arkcode-agents-settings-secondary" title="Reload extension files and refresh the idle sessions that use them" disabled={busy} onClick={refresh}>
                <AgentsIcon name="refresh" size={14} />{busy ? 'Reloading…' : 'Reload extensions'}
            </button>
        </div>
        {notice && <div className="arkcode-agents-settings-notice">{notice}</div>}
        {data && <SectionShell icon="puzzle" title="Installed extensions" description="Extensions in the user extension directory. Extension tools become available to the Agent in new sessions.">
            {data.extensions.length > 0 ? <div className="arkcode-agents-extension-list">{data.extensions.map(extension => <div className="arkcode-agents-extension-row" key={extension.path}>
                <span className="arkcode-agents-extension-icon" title="User extension"><AgentsIcon name="puzzle" size={16} /></span>
                <div className="arkcode-agents-extension-copy">
                    <div className="arkcode-agents-skill-title">
                        <strong>{extension.name}</strong>
                        <span className={`arkcode-agents-settings-status ${extension.status === 'loaded' ? 'enabled' : 'failed'}`}>{extension.status === 'loaded' ? 'Loaded' : 'Failed'}</span>
                    </div>
                    <p>{extension.tools.length > 0 ? `${extension.tools.length} registered ${extension.tools.length === 1 ? 'tool' : 'tools'}` : 'No tools registered'}{extension.commands.length > 0 ? ` · ${extension.commands.length} ${extension.commands.length === 1 ? 'command' : 'commands'}` : ''}</p>
                    <code className="arkcode-agents-skill-path" title={extension.path}>{extension.path}</code>
                    {(extension.tools.length > 0 || extension.commands.length > 0) && <div className="arkcode-agents-extension-details">
                        {extension.tools.length > 0 && <div><span>Tools</span>{extension.tools.map(tool => <code key={tool.name} title={tool.active ? 'Model can call this tool directly' : 'Registered without automatic activation'}>{tool.name}{tool.active ? '' : ' · on demand'}</code>)}</div>}
                        {extension.commands.length > 0 && <div><span>Commands</span>{extension.commands.map(command => <code key={command.name}>/{command.name}</code>)}</div>}
                    </div>}
                    {extension.diagnostics.map((message, index) => <div className="arkcode-agents-settings-error" key={index}>{message}</div>)}
                </div>
            </div>)}</div> : <div className="arkcode-agents-settings-empty">
                <strong>No extensions are installed</strong>
                <p>Add a <code>.ts</code> or <code>.js</code> file to the extension directory to install one.</p>
            </div>}
        </SectionShell>}
        {data && <SectionShell icon="package" title="Install directory" description="Ark Code loads one level of files and folders from this directory. A folder uses index.ts or a package.json with an extensions entry.">
            <div className="arkcode-agents-extension-row">
                <span className="arkcode-agents-extension-icon" title="Install directory"><AgentsIcon name="package" size={16} /></span>
                <div className="arkcode-agents-extension-copy">
                    <code className="arkcode-agents-skill-path arkcode-agents-extension-install-path" title={data.directory}>{data.directory}</code>
                    <p>Place a TypeScript file here, then create a new session. Use Refresh after changing files to reload idle sessions.</p>
                </div>
            </div>
        </SectionShell>}
        {data && data.diagnostics.length > 0 && <SectionShell icon="warning" title="Diagnostics" description="Problems reported while loading extensions.">
            {data.diagnostics.map((diagnostic, index) => <p className="arkcode-agents-settings-diagnostic" key={`${diagnostic.path}:${index}`}><code>{diagnostic.path}</code> {diagnostic.message}</p>)}
        </SectionShell>}
        {!data && !error && <div className="arkcode-agents-settings-loading">Loading extensions…</div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </>;
}

