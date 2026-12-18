import * as React from 'react';
import type { ProviderOption } from '../../common/agents-types';
import { useAgentsClientState } from '../client/agents-client';
import { PopoverSelect, type PopoverSelectOption } from '../controls/popover-select';
import { AgentsDialog } from '../dialog';
import { AgentsIcon } from '../icons';
import { Field, SettingsBlockGroup, errorText } from './sections';
import { SettingsSearchRow, SettingsSearchUnfiltered } from './settings-search';
import type { AgentsSettingsSectionProps } from './settings-types';

/** The service reports the plugin of a custom Provider with the Provider row; the shared type omits the fields. */
type ProviderWithPlugin = ProviderOption & {
    custom?: boolean;
    plugin?: string;
    pluginName?: string;
    pluginAvailable?: boolean;
};

/** Provider plugins and the custom Provider instances created from them, embedded in the Global block. */
export function ProviderPluginsBlock(props: AgentsSettingsSectionProps): React.ReactElement {
    const clientState = useAgentsClientState(props.client);
    const plugins = clientState.providerPlugins;
    const providers = (clientState.settings?.providers ?? []) as ProviderWithPlugin[];
    const instances = providers.filter(provider => provider.custom);
    const [reloading, setReloading] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();
    const [createOpen, setCreateOpen] = React.useState(false);
    const [pluginId, setPluginId] = React.useState('');
    const [name, setName] = React.useState('');
    const [apiKey, setApiKey] = React.useState('');
    const [creating, setCreating] = React.useState(false);
    const [createError, setCreateError] = React.useState<string>();
    const [deleting, setDeleting] = React.useState<ProviderWithPlugin>();
    const [deletingBusy, setDeletingBusy] = React.useState(false);
    const formId = React.useId();

    const load = React.useCallback(async (): Promise<void> => {
        setError(undefined);
        try {
            await props.client.loadProviderPlugins();
        } catch (reason) {
            setError(errorText(reason));
        }
    }, [props.client]);

    React.useEffect(() => {
        void load();
    }, [load]);

    const openCreate = (): void => {
        setCreateOpen(true);
        setPluginId(plugins?.plugins[0]?.id ?? '');
        setName('');
        setApiKey('');
        setCreateError(undefined);
        setNotice(undefined);
    };

    const closeCreate = (): void => {
        if (creating) {
            return;
        }
        setCreateOpen(false);
        setCreateError(undefined);
    };

    const reload = (): void => {
        setReloading(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.reloadProviderPlugins().then(() => {
            const warnings = props.client.getState().providerPlugins?.errors.length ?? 0;
            setNotice(warnings > 0 ? `Provider plugins reloaded with ${warnings} warnings.` : 'Provider plugins reloaded.');
        }, reason => setError(errorText(reason))).finally(() => setReloading(false));
    };

    const create = (): void => {
        const trimmed = name.trim();
        if (!pluginId || !trimmed) {
            return;
        }
        setCreating(true);
        setCreateError(undefined);
        setNotice(undefined);
        void props.client.createProviderInstance({ pluginId, name: trimmed, apiKey: apiKey.trim() || undefined }).then(result => {
            const created = result.global.providers.find(provider => provider.id === result.providerId)?.name ?? trimmed;
            setCreateOpen(false);
            setPluginId('');
            setName('');
            setApiKey('');
            setNotice(`Custom provider ${created} added. Loading its model catalog…`);
            const needsRefresh = `Custom provider ${created} added. Refresh its models in Models & providers before selecting it.`;
            // The Models & providers section loads a catalog through this same request.
            void props.service.refreshModels({ providerId: result.providerId, force: true, allowNetwork: true }).then(
                response => setNotice(response.errors.some(entry => entry.providerId === result.providerId)
                    ? needsRefresh
                    : `Custom provider ${created} added and its model catalog is loaded. Select it in Models & providers.`),
                () => setNotice(needsRefresh)
            );
        }, reason => setCreateError(errorText(reason))).finally(() => setCreating(false));
    };

    const remove = (instance: ProviderWithPlugin): void => {
        setDeletingBusy(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.deleteProviderInstance(instance.id).then(
            () => {
                setDeleting(undefined);
                setNotice(`Custom provider ${instance.name} deleted.`);
            },
            reason => setError(errorText(reason))
        ).finally(() => setDeletingBusy(false));
    };

    // An installed plugin is one row of the dialog control. Without a plugin the single disabled row
    // keeps the wording visible on the closed trigger and keeps `pluginId` empty for the submit gate.
    const hasPlugins = Boolean(plugins?.plugins.length);
    const pluginOptions: PopoverSelectOption[] = hasPlugins
        ? (plugins?.plugins ?? []).map(plugin => ({
            value: plugin.id,
            label: plugin.description ? `${plugin.name} · ${plugin.description}` : plugin.name
        }))
        : [{ value: '', label: 'No provider plugins installed', disabled: true }];

    return <>
        <SettingsBlockGroup
            title="Provider plugins"
            description="Plugins in the runtime plugin directory. A plugin declares the base URL and the model catalog of a custom Provider."
            action={<button type="button" className="arkcode-agents-settings-secondary" disabled={reloading} onClick={reload}>
                <AgentsIcon name="refresh" size={14} />{reloading ? 'Reloading…' : 'Reload plugins'}
            </button>}
        >
            {!plugins && !error && <div className="arkcode-agents-settings-loading">Loading provider plugins…</div>}
            {plugins && <div className="arkcode-agents-settings-form">
                <Field label="Plugin directory" plain>
                    <div className="arkcode-agents-settings-static">
                        <code>{plugins.directory}</code>
                    </div>
                </Field>
                {plugins.plugins.length > 0
                    ? <div className="arkcode-agents-parity-list">{plugins.plugins.map(plugin => <SettingsSearchRow
                        className="arkcode-agents-parity-row"
                        key={plugin.id}
                        texts={[plugin.name, plugin.id, plugin.description, plugin.baseUrl, plugin.path, 'provider plugin', 'plugin']}
                    >
                        <div className="arkcode-agents-parity-row-main">
                            <div className="arkcode-agents-parity-row-title">
                                <strong>{plugin.name}</strong>
                                <code>{plugin.id}</code>
                            </div>
                            {plugin.description && <span>{plugin.description}</span>}
                            <span><em>Base URL</em><code>{plugin.baseUrl}</code></span>
                            <code className="arkcode-agents-parity-path" title={plugin.path}>{plugin.path}</code>
                        </div>
                    </SettingsSearchRow>)}</div>
                    : <p className="arkcode-agents-settings-muted">No provider plugins are installed. Add a plugin file to the directory above, then reload the plugin list.</p>}
                {plugins.errors.length > 0 && <SettingsSearchRow
                    className="arkcode-agents-settings-error"
                    role="alert"
                    texts={['Plugin diagnostics', ...plugins.errors.map(diagnostic => `${diagnostic.path} ${diagnostic.message}`)]}
                >
                    <strong>Plugin diagnostics</strong>
                    {plugins.errors.map((diagnostic, index) => <p key={`${diagnostic.path}:${index}`}><code>{diagnostic.path}</code> {diagnostic.message}</p>)}
                </SettingsSearchRow>}
            </div>}
        </SettingsBlockGroup>
        <SettingsBlockGroup
            title="Provider instances"
            description="Custom Providers created from an installed plugin. Each instance keeps its own name, credential and model selections."
            action={<button type="button" className="arkcode-agents-settings-secondary" disabled={!plugins?.plugins.length} onClick={openCreate}>
                <AgentsIcon name="plus" size={14} />Add instance
            </button>}
        >
            {instances.length > 0
                ? <div className="arkcode-agents-parity-list">{instances.map(instance => <SettingsSearchRow
                    className="arkcode-agents-parity-row"
                    key={instance.id}
                    texts={[
                        instance.name,
                        instance.pluginName,
                        instance.plugin,
                        instance.id,
                        instance.configured ? 'Authenticated' : 'Credential required',
                        instance.pluginAvailable === false ? 'Plugin missing' : '',
                        'provider instance',
                        'custom provider'
                    ]}
                >
                    <div className="arkcode-agents-parity-row-main">
                        <div className="arkcode-agents-parity-row-title">
                            <strong>{instance.name}</strong>
                            <span className={`arkcode-agents-settings-status ${instance.configured ? 'enabled' : 'disabled'}`}>{instance.configured ? 'Authenticated' : 'Credential required'}</span>
                            {instance.pluginAvailable === false && <span className="arkcode-agents-parity-badge incompatible">Plugin missing</span>}
                        </div>
                        <span><em>Plugin</em>{instance.pluginName || instance.plugin || 'Unknown plugin'}</span>
                        <code className="arkcode-agents-parity-path">{instance.id}</code>
                    </div>
                    <div className="arkcode-agents-parity-row-actions">
                        <button type="button" className="arkcode-agents-settings-secondary" title="Delete provider" aria-label={`Delete provider ${instance.name}`} disabled={deletingBusy} onClick={() => setDeleting(instance)}>
                            <AgentsIcon name="trash" size={14} />Delete
                        </button>
                    </div>
                </SettingsSearchRow>)}</div>
                : <p className="arkcode-agents-settings-muted">No custom Provider instances exist. Add an instance to use a provider plugin in this runtime.</p>}
        </SettingsBlockGroup>
        {notice && <div className="arkcode-agents-settings-notice">{notice}</div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
        {createOpen && <SettingsSearchUnfiltered><AgentsDialog
            title="Add provider instance"
            description="Choose an installed provider plugin, name the channel, and save its API key."
            icon="plus"
            onClose={closeCreate}
            actions={<>
                <button type="button" className="arkcode-agents-secondary-button" disabled={creating} onClick={closeCreate}>Cancel</button>
                <button type="submit" form={formId} className="arkcode-agents-primary-button" disabled={creating || !pluginId || !name.trim()}>{creating ? 'Adding…' : 'Add instance'}</button>
            </>}
        >
            <form id={formId} className="arkcode-agents-parity-dialog-form" onSubmit={event => {
                event.preventDefault();
                create();
            }}>
                <Field label="Provider plugin">
                    <PopoverSelect
                        ariaLabel="Provider plugin"
                        value={pluginId}
                        options={pluginOptions}
                        disabled={creating || !hasPlugins}
                        onChange={setPluginId}
                    />
                </Field>
                <Field label="Provider name">
                    <input autoFocus value={name} maxLength={80} placeholder="For example RightCode Claude" disabled={creating} onChange={event => setName(event.target.value)} />
                </Field>
                <Field label="API key" hint="Write-only. The runtime stores the key in its global credential store.">
                    <input type="password" autoComplete="off" value={apiKey} placeholder="Enter an API key" disabled={creating} onChange={event => setApiKey(event.target.value)} />
                </Field>
                {createError && <div className="arkcode-agents-settings-error" role="alert">{createError}</div>}
            </form>
        </AgentsDialog></SettingsSearchUnfiltered>}
        {deleting && <SettingsSearchUnfiltered><AgentsDialog
            title={`Delete ${deleting.name}?`}
            description="Ark Code removes this custom Provider, its saved credential and its model selections. The provider plugin stays installed."
            icon="trash"
            danger
            onClose={() => setDeleting(undefined)}
            actions={<>
                <button type="button" className="arkcode-agents-secondary-button" disabled={deletingBusy} onClick={() => setDeleting(undefined)}>Cancel</button>
                <button type="button" className="arkcode-agents-danger-button" disabled={deletingBusy} onClick={() => remove(deleting)}>{deletingBusy ? 'Deleting…' : 'Delete provider'}</button>
            </>}
        /></SettingsSearchUnfiltered>}
    </>;
}
