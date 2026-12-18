import * as React from 'react';
import type { ModelPreferences, ModelPreset, ModelPresetSettings, ModelPresetTier, ModelPresetsResponse, PresetThinkingLevel } from '../../common/agents-types';
import { thinkingLevelLabel } from '../controls/level-labels';
import { PopoverSelect } from '../controls/popover-select';
import { AgentsIcon } from '../icons';
import { SettingsBlockGroup, SettingsModelSelect, THINKING_LEVELS, closestThinkingLevel, errorText } from './sections';
import { SettingsSearchRow, useSettingsSearch } from './settings-search';
import { enabledModelOptions, modelReferenceValue, parseModelReference, type AgentsSettingsSectionProps } from './settings-types';

function newId(): string {
    return crypto.randomUUID();
}

/** Problems that block the save; the service rejects the same conditions. */
function presetProblems(settings: ModelPresetSettings, levelsByModel: Map<string, PresetThinkingLevel[]>): string[] {
    const problems: string[] = [];
    for (const preset of settings.presets) {
        const name = preset.name.trim();
        if (!name) {
            problems.push('Each preset needs a name.');
        }
        if (preset.tiers.length === 0) {
            problems.push(`Preset ${name || 'unnamed'} needs at least one tier.`);
        }
        const tierNames = new Set<string>();
        for (const tier of preset.tiers) {
            const tierName = tier.name.trim();
            if (!tierName) {
                problems.push(`A tier in ${name || 'an unnamed preset'} needs a name.`);
            } else if (tierNames.has(tierName.toLowerCase())) {
                problems.push(`Preset ${name || 'unnamed'} has two tiers named ${tierName}.`);
            }
            tierNames.add(tierName.toLowerCase());
            if (!tier.description.trim()) {
                problems.push(`Tier ${tierName || 'unnamed'} needs a description.`);
            }
            if (tier.model) {
                if (!tier.thinkingLevel) {
                    problems.push(`Tier ${tierName || 'unnamed'} needs a thinking level.`);
                } else if (!(levelsByModel.get(modelReferenceValue(tier.model)) ?? [...THINKING_LEVELS]).includes(tier.thinkingLevel)) {
                    problems.push(`Tier ${tierName || 'unnamed'} uses a thinking level this model does not support.`);
                }
            }
        }
    }
    return problems;
}

interface PresetTabProps {
    preset: ModelPreset;
    selected: boolean;
    isDefault: boolean;
    disabled: boolean;
    onSelect: () => void;
}

/** One preset tab hides when the search query does not name the preset. */
function PresetTab(props: PresetTabProps): React.ReactElement | null {
    const search = useSettingsSearch();
    if (!search.matches(props.preset.name, props.preset.id, 'preset')) {
        return null;
    }
    return <button
        type="button"
        role="tab"
        aria-selected={props.selected}
        className={props.selected ? 'active' : undefined}
        disabled={props.disabled}
        onClick={props.onSelect}
        data-settings-search-item=""
    >
        <span>{props.preset.name.trim() || 'Untitled preset'}</span>
        <em>{props.preset.tiers.length}</em>
        {props.isDefault && <AgentsIcon name="star" size={12} />}
    </button>;
}

export interface ModelPresetsBlockProps extends AgentsSettingsSectionProps {
    /** Bound workspace whose preset file the editor reads and writes. */
    workspaceId: string;
    /** Model preferences of the same workspace; the tiers offer the models this workspace enables. */
    preferences?: ModelPreferences;
}

/** Model presets of the bound workspace: a list selects one preset, the editor below edits it and every tier it holds. */
export function ModelPresetsBlock(props: ModelPresetsBlockProps): React.ReactElement {
    const [stored, setStored] = React.useState<ModelPresetsResponse>();
    const [draft, setDraft] = React.useState<ModelPresetSettings>();
    const [selectedId, setSelectedId] = React.useState('');
    const [dirty, setDirty] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();

    const load = React.useCallback(async (): Promise<void> => {
        setLoading(true);
        setError(undefined);
        try {
            setStored(await props.client.loadModelPresets(props.workspaceId));
        } catch (reason) {
            setError(errorText(reason));
        } finally {
            setLoading(false);
        }
    }, [props.client, props.workspaceId]);

    React.useEffect(() => {
        void load();
    }, [load]);

    React.useEffect(() => {
        if (!stored) {
            return;
        }
        setDraft({ defaultPresetId: stored.defaultPresetId, presets: stored.presets });
        setDirty(false);
        setSelectedId(current => stored.presets.some(preset => preset.id === current) ? current : stored.presets[0]?.id ?? '');
    }, [stored]);

    // The parent block loads the workspace preferences; the preset tiers offer the models this workspace enables.
    const preferences = props.preferences;
    const busy = loading || saving;
    const selected = draft?.presets.find(preset => preset.id === selectedId) ?? draft?.presets[0];
    const defaultPreset = draft?.presets.find(preset => preset.id === draft.defaultPresetId);
    const modelOptions = enabledModelOptions(preferences?.models ?? []);
    const levelsByModel = new Map<string, PresetThinkingLevel[]>();
    for (const model of preferences?.models ?? []) {
        levelsByModel.set(modelReferenceValue({ provider: model.provider, id: model.id }), model.thinkingLevels);
    }
    const problems = draft ? presetProblems(draft, levelsByModel) : [];
    const levelsFor = (tier: ModelPresetTier): readonly PresetThinkingLevel[] => tier.model
        ? levelsByModel.get(modelReferenceValue(tier.model)) ?? [...THINKING_LEVELS]
        : [...THINKING_LEVELS];

    const change = (next: ModelPresetSettings): void => {
        setDraft(next);
        setDirty(true);
        setError(undefined);
        setNotice(undefined);
    };

    const updatePreset = (update: (preset: ModelPreset) => ModelPreset): void => {
        if (!draft || !selected) {
            return;
        }
        change({ ...draft, presets: draft.presets.map(preset => preset.id === selected.id ? update(preset) : preset) });
    };

    const updateTier = (tierId: string, update: (tier: ModelPresetTier) => ModelPresetTier): void => {
        updatePreset(preset => ({ ...preset, tiers: preset.tiers.map(tier => tier.id === tierId ? update(tier) : tier) }));
    };

    const addTier = (): void => {
        updatePreset(preset => ({ ...preset, tiers: [...preset.tiers, { id: newId(), name: `tier-${preset.tiers.length + 1}`, description: '', model: null }] }));
    };

    const removeTier = (tierId: string): void => {
        updatePreset(preset => ({ ...preset, tiers: preset.tiers.filter(tier => tier.id !== tierId) }));
    };

    const addPreset = (): void => {
        if (!draft) {
            return;
        }
        const id = newId();
        change({
            ...draft,
            presets: [...draft.presets, { id, name: `Preset ${draft.presets.length + 1}`, tiers: [{ id: newId(), name: 'tier-1', description: '', model: null }] }]
        });
        setSelectedId(id);
    };

    const removePreset = (): void => {
        if (!draft || !selected) {
            return;
        }
        const remaining = draft.presets.filter(preset => preset.id !== selected.id);
        change({
            presets: remaining,
            defaultPresetId: draft.defaultPresetId === selected.id ? remaining[0]?.id ?? '' : draft.defaultPresetId
        });
        setSelectedId(remaining[0]?.id ?? '');
    };

    const makeDefault = (): void => {
        if (!draft || !selected || selected.id === draft.defaultPresetId) {
            return;
        }
        change({ ...draft, defaultPresetId: selected.id });
    };

    const save = (): void => {
        if (!draft || problems.length > 0) {
            return;
        }
        setSaving(true);
        setError(undefined);
        setNotice(undefined);
        void props.client.saveModelPresets(draft, props.workspaceId).then(
            () => {
                setDirty(false);
                setNotice('Model presets saved. Open sessions reload their delegation tier menu.');
            },
            reason => setError(errorText(reason))
        ).finally(() => setSaving(false));
    };

    return <SettingsBlockGroup
        title="Model presets"
        description="Named sets of model tiers. A session picks a preset, and the Agent picks a tier for every subagent task; the tier sets the child session model and thinking level."
        action={<button type="button" className="arkcode-agents-settings-secondary" disabled={busy} onClick={() => void load()}>
            <AgentsIcon name="refresh" size={14} />{loading ? 'Loading…' : 'Reload'}
        </button>}
    >
        {stored?.source === 'global' && <p className="arkcode-agents-settings-inherited">These presets come from the installation default. Saving writes the list to this workspace.</p>}
        {!draft && !error && <div className="arkcode-agents-settings-loading">Loading model presets…</div>}
        {draft && <div className="arkcode-agents-settings-form">
            <SettingsSearchRow
                className="arkcode-settings-item arkcode-agents-parity-preset-bar"
                texts={['Default preset', "New sessions of this workspace start with this preset. Use the star beside another preset to change it.", 'Add preset', defaultPreset?.name]}
            >
                <div className="arkcode-settings-item-copy">
                    <strong>Default preset</strong>
                    <span>New sessions of this workspace start with this preset. Use the star beside another preset to change it.</span>
                </div>
                <div className="arkcode-settings-item-control arkcode-agents-parity-preset-bar-control">
                    <div className="arkcode-agents-settings-static">
                        <strong title={defaultPreset?.name}>{defaultPreset?.name || 'None'}</strong>
                    </div>
                    <button type="button" className="arkcode-agents-settings-secondary" disabled={busy} onClick={addPreset}>
                        <AgentsIcon name="plus" size={14} />Add preset
                    </button>
                </div>
            </SettingsSearchRow>
            {draft.presets.length > 0
                ? <div className="arkcode-agents-parity-preset-tabs" role="tablist" aria-label="Model presets">
                    {draft.presets.map(preset => <PresetTab
                        key={preset.id}
                        preset={preset}
                        selected={preset.id === selected?.id}
                        isDefault={preset.id === draft.defaultPresetId}
                        disabled={busy}
                        onSelect={() => setSelectedId(preset.id)}
                    />)}
                </div>
                : <p className="arkcode-agents-settings-muted">This preset list is empty. Add a preset to configure a delegation tier.</p>}
            {selected && <div className="arkcode-agents-parity-preset">
                <SettingsSearchRow
                    className="arkcode-settings-item arkcode-agents-parity-preset-head"
                    texts={['Preset name', selected.name, selected.id, 'preset']}
                >
                    <div className="arkcode-settings-item-copy">
                        <strong>Preset name</strong>
                        <span>{selected.name || 'Untitled preset'}</span>
                    </div>
                    <div className="arkcode-settings-item-control arkcode-agents-parity-preset-actions">
                        <input aria-label="Preset name" value={selected.name} disabled={busy} onChange={event => updatePreset(preset => ({ ...preset, name: event.target.value }))} />
                        <button
                            type="button"
                            className={`arkcode-agents-parity-star ${selected.id === draft.defaultPresetId ? 'selected' : ''}`}
                            aria-pressed={selected.id === draft.defaultPresetId}
                            aria-label={selected.id === draft.defaultPresetId ? `${selected.name || 'This preset'} is the default preset` : `Use ${selected.name || 'this preset'} as the default preset`}
                            title={selected.id === draft.defaultPresetId ? 'Default preset' : 'Set as default preset'}
                            disabled={busy}
                            onClick={makeDefault}
                        ><AgentsIcon name="star" size={16} /></button>
                        <button
                            type="button"
                            className="arkcode-agents-settings-icon-button"
                            title="Delete preset"
                            aria-label={`Delete preset ${selected.name || 'unnamed'}`}
                            disabled={busy || draft.presets.length === 1}
                            onClick={removePreset}
                        ><AgentsIcon name="trash" size={14} /></button>
                    </div>
                </SettingsSearchRow>
                <div className="arkcode-agents-parity-tiers">
                    <div className="arkcode-agents-parity-tier head" aria-hidden="true">
                        <span>Tier</span><span>Model</span><span>Thinking level</span><span />
                    </div>
                    {selected.tiers.map(tier => <SettingsSearchRow
                        className="arkcode-agents-parity-tier"
                        key={tier.id}
                        texts={[
                            selected.name,
                            tier.name,
                            tier.description,
                            tier.model ? `${tier.model.provider}/${tier.model.id}` : 'Same as the main session',
                            tier.thinkingLevel,
                            'tier'
                        ]}
                    >
                        <input
                            aria-label={`Tier name in ${selected.name || 'this preset'}`}
                            value={tier.name}
                            disabled={busy}
                            onChange={event => updateTier(tier.id, current => ({ ...current, name: event.target.value }))}
                        />
                        <SettingsModelSelect
                            models={modelOptions}
                            value={modelReferenceValue(tier.model)}
                            ariaLabel={`Tier model in ${selected.name || 'this preset'}`}
                            inheritLabel="Same as the main session"
                            disabled={busy}
                            onChange={value => updateTier(tier.id, current => {
                                const model = parseModelReference(value);
                                if (!model) {
                                    return { ...current, model: null, thinkingLevel: undefined };
                                }
                                const levels = levelsByModel.get(value) ?? [...THINKING_LEVELS];
                                return { ...current, model, thinkingLevel: closestThinkingLevel(levels, current.thinkingLevel ?? 'medium') };
                            })}
                        />
                        {tier.model
                            ? <PopoverSelect
                                ariaLabel={`Tier thinking level in ${selected.name || 'this preset'}`}
                                value={tier.thinkingLevel ?? ''}
                                menuWidth="auto"
                                options={[
                                    { value: '', label: 'Select level…', disabled: true },
                                    ...levelsFor(tier).map(level => ({ value: level, label: thinkingLevelLabel(level) }))
                                ]}
                                disabled={busy}
                                onChange={value => updateTier(tier.id, current => ({ ...current, thinkingLevel: value as PresetThinkingLevel }))}
                            />
                            : <span className="arkcode-agents-settings-muted">Inherits the main session</span>}
                        <button
                            type="button"
                            className="arkcode-agents-settings-icon-button"
                            title="Delete tier"
                            aria-label={`Delete tier ${tier.name || 'unnamed'} in ${selected.name || 'this preset'}`}
                            disabled={busy || selected.tiers.length === 1}
                            onClick={() => removeTier(tier.id)}
                        ><AgentsIcon name="trash" size={14} /></button>
                        <div className="arkcode-agents-parity-tier-description">
                            <span>Description for the Agent</span>
                            <input
                                aria-label={`Tier description in ${selected.name || 'this preset'}`}
                                title={tier.description}
                                placeholder="When the Agent should choose this tier"
                                value={tier.description}
                                disabled={busy}
                                onChange={event => updateTier(tier.id, current => ({ ...current, description: event.target.value }))}
                            />
                        </div>
                    </SettingsSearchRow>)}
                </div>
                <SettingsSearchRow className="arkcode-agents-parity-inline" texts={['Add tier', ...problems]}>
                    <button type="button" className="arkcode-agents-settings-secondary" disabled={busy} onClick={addTier}>
                        <AgentsIcon name="plus" size={14} />Add tier
                    </button>
                    {problems.length > 0 && <span className="arkcode-agents-parity-problem">{problems[0]}</span>}
                </SettingsSearchRow>
            </div>}
            <SettingsSearchRow
                className="arkcode-agents-settings-actions"
                mark={false}
                texts={['Save presets', 'Cancel', 'Model presets', 'preset name', 'Add preset', 'preset', selected?.name]}
            >
                <button type="button" disabled={busy || !dirty} onClick={() => {
                    if (stored) {
                        setDraft({ defaultPresetId: stored.defaultPresetId, presets: stored.presets });
                        setSelectedId(current => stored.presets.some(preset => preset.id === current) ? current : stored.presets[0]?.id ?? '');
                    }
                    setDirty(false);
                    setError(undefined);
                    setNotice(undefined);
                }}>Cancel</button>
                <button type="button" className="primary" disabled={busy || !dirty || problems.length > 0} onClick={save}>{saving ? 'Saving…' : 'Save presets'}</button>
                {notice && <span className="arkcode-agents-settings-notice">{notice}</span>}
            </SettingsSearchRow>
        </div>}
        {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
    </SettingsBlockGroup>;
}
