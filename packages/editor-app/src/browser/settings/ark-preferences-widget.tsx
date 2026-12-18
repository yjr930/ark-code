import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { createRoot, Root } from '@theia/core/shared/react-dom/client';
import { animationFrame, codicon, CompositeTreeNode, Message, TopDownTreeIterator } from '@theia/core/lib/browser';
import {
    CommandRegistry,
    Disposable,
    DisposableCollection,
    PreferenceProviderDataChanges,
    PreferenceProviderProvider,
    PreferenceSchemaService,
    PreferenceScope,
    PreferenceService
} from '@theia/core';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { PreferencesWidget } from '@theia/preferences/lib/browser/views/preference-widget';
import { PreferencesEditorWidget } from '@theia/preferences/lib/browser/views/preference-editor-widget';
import { PreferencesTreeWidget } from '@theia/preferences/lib/browser/views/preference-tree-widget';
import { PreferencesSearchbarWidget } from '@theia/preferences/lib/browser/views/preference-searchbar-widget';
import { PreferencesScopeTabBar } from '@theia/preferences/lib/browser/views/preference-scope-tabbar-widget';
import { PreferenceTreeModel } from '@theia/preferences/lib/browser/preference-tree-model';
import { PreferenceTreeLabelProvider } from '@theia/preferences/lib/browser/util/preference-tree-label-provider';
import { Preference, PreferencesCommands } from '@theia/preferences/lib/browser/util/preference-types';
import {
    GeneralPreferenceNodeRenderer,
    PreferenceNodeRendererFactory
} from '@theia/preferences/lib/browser/views/components/preference-node-renderer';
import {
    SettingsCategoryOption,
    SettingsPage,
    SettingsScopeOption
} from '@arkcode/app-bar/lib/browser/settings-page';

const GLOBAL_SCOPE_ID = 'global';
const WORKSPACE_SCOPE_ID = 'workspace';
type ArkPreferencesScopeId = typeof GLOBAL_SCOPE_ID | typeof WORKSPACE_SCOPE_ID;

const COMMONLY_USED_PREFIX = 'commonly-used@';
const SEARCH_ATTRIBUTE = 'data-settings-search-item';
const ZERO_WIDTH_SPACE = '\u200b';

/**
 * Lightweight replacement for the Theia preferences editor widget. The custom settings page renders the
 * preference rows itself, so the original widget must not build its own detached DOM tree and listeners.
 */
@injectable()
export class ArkPreferencesEditorWidgetStub extends PreferencesEditorWidget {
    @postConstruct()
    protected override init(): void {
        this.id = PreferencesEditorWidget.ID;
        this.title.label = PreferencesEditorWidget.LABEL;
    }
}

/**
 * Lightweight replacement for the Theia preferences tree widget. The custom settings page uses the tree model
 * data directly and only needs the base widget methods for layout bookkeeping.
 */
@injectable()
export class ArkPreferencesTreeWidgetStub extends PreferencesTreeWidget {
    @postConstruct()
    override init(): void {
        this.id = PreferencesTreeWidget.ID;
    }
}

function getSearchTerms(query: string): string[] {
    const trimmed = query.trim();
    return trimmed.length > 0 ? trimmed.toLowerCase().split(/\s+/) : [];
}

function matchesSearch(terms: string[], texts: Array<string | undefined>): boolean {
    if (terms.length === 0) {
        return true;
    }
    const haystack = texts
        .filter((text): text is string => typeof text === 'string' && text.length > 0)
        .join(' ')
        .toLowerCase();
    return terms.every(term => haystack.includes(term));
}

interface ArkPreferencesViewProps {
    searchQuery: string;
    categories: SettingsCategoryOption[];
    activeCategoryId: string;
    activeCategoryLabel: string;
    activeScopeId: ArkPreferencesScopeId;
    scopes: SettingsScopeOption[];
    syncVersion: number;
    onSearchChange: (value: string) => void;
    onSelectCategory: (id: string) => void;
    onSelectScope: (id: string) => void;
    onOpenSettingsJson: () => void;
    onContentHost: (host: HTMLDivElement | null) => void;
}

function ArkPreferencesView(props: ArkPreferencesViewProps): React.ReactElement {
    const hostRef = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        props.onContentHost(hostRef.current);
    }, [props.syncVersion, props.activeCategoryId, props.activeScopeId, props.searchQuery, props.categories]);

    return (
        <SettingsPage
            title='Settings'
            headerActions={
                <button
                    type='button'
                    className='arkcode-settings-header-button'
                    onClick={props.onOpenSettingsJson}
                >
                    <span className={codicon('json')} aria-hidden='true' />
                    <span>Open Settings (JSON)</span>
                </button>
            }
            scopes={props.scopes}
            activeScope={props.activeScopeId}
            onSelectScope={props.onSelectScope}
            searchValue={props.searchQuery}
            onSearchChange={props.onSearchChange}
            searchPlaceholder='Search settings'
            categories={props.categories}
            activeCategory={props.activeCategoryId}
            onSelectCategory={props.onSelectCategory}
            categoriesLabel='Settings categories'
            emptyMessage='No settings match your search.'
            className='ark-preferences-page'
        >
            {props.activeCategoryLabel.length > 0 && (
                <div className='arkcode-settings-section-head ark-preferences-category-head'>
                    <h3>{props.activeCategoryLabel}</h3>
                </div>
            )}
            <div className='ark-preferences-content theia-settings-container' ref={hostRef} />
        </SettingsPage>
    );
}

@injectable()
export class ArkPreferencesWidget extends PreferencesWidget {
    protected readonly model: PreferenceTreeModel;
    protected readonly preferenceLabelProvider: PreferenceTreeLabelProvider;
    protected readonly rendererFactory: PreferenceNodeRendererFactory;
    protected readonly schemaService: PreferenceSchemaService;
    protected readonly preferenceService: PreferenceService;
    protected readonly providerProvider: PreferenceProviderProvider;
    protected readonly workspaceService: WorkspaceService;
    protected readonly commandRegistry: CommandRegistry;

    protected rootElement: HTMLDivElement | undefined;
    protected reactRoot: Root | undefined;
    protected contentHost: HTMLDivElement | undefined;

    protected searchQuery = '';
    protected lastSearchbarSync = '';
    protected activeCategoryId = '';
    protected activeScopeId: ArkPreferencesScopeId = GLOBAL_SCOPE_ID;
    protected categories: SettingsCategoryOption[] = [];
    protected syncVersion = 0;
    protected lastRenderKey = '';

    protected renderers: GeneralPreferenceNodeRenderer[] = [];
    protected renderersByPreferenceId = new Map<string, GeneralPreferenceNodeRenderer[]>();
    protected readonly disposables = new DisposableCollection();

    constructor(
        @inject(PreferenceTreeModel) model: PreferenceTreeModel,
        @inject(PreferenceTreeLabelProvider) preferenceLabelProvider: PreferenceTreeLabelProvider,
        @inject(PreferenceNodeRendererFactory) rendererFactory: PreferenceNodeRendererFactory,
        @inject(PreferenceSchemaService) schemaService: PreferenceSchemaService,
        @inject(PreferenceService) preferenceService: PreferenceService,
        @inject(PreferenceProviderProvider) providerProvider: PreferenceProviderProvider,
        @inject(WorkspaceService) workspaceService: WorkspaceService,
        @inject(CommandRegistry) commandRegistry: CommandRegistry
    ) {
        super();
        this.model = model;
        this.preferenceLabelProvider = preferenceLabelProvider;
        this.rendererFactory = rendererFactory;
        this.schemaService = schemaService;
        this.preferenceService = preferenceService;
        this.providerProvider = providerProvider;
        this.workspaceService = workspaceService;
        this.commandRegistry = commandRegistry;
    }

    @postConstruct()
    protected init(): void {
        this.id = PreferencesWidget.ID;
        this.title.label = PreferencesWidget.LABEL;
        this.title.caption = PreferencesWidget.LABEL;
        this.title.closable = true;
        this.title.iconClass = codicon('settings');
        this.addClass('ark-preferences-widget');

        this.rootElement = document.createElement('div');
        this.rootElement.className = 'ark-preferences-root';
        this.node.appendChild(this.rootElement);
        this.reactRoot = createRoot(this.rootElement);

        this.disposables.pushAll([
            this.model.onSchemaChanged(() => this.handleSchemaChanged()),
            this.tabBarWidget.onScopeChanged(details => this.handleScopeChanged(details)),
            this.searchbarWidget.onFilterChanged(term => this.handleSearchbarFilterChanged(term)),
            this.subscribeToPreferenceProviderChanges(),
            this.workspaceService.onWorkspaceChanged(() => this.handleWorkspaceChanged())
        ]);

        this.activeScopeId = this.getScopeIdFromScope(this.tabBarWidget.currentScope.scope);
        this.bumpSync();
        void this.initialize();
    }

    protected async initialize(): Promise<void> {
        await this.preferenceService.ready;
        await this.waitForModelRoot();
        if (this.isDisposed) {
            return;
        }
        this.refreshCategories();
        this.activeScopeId = this.getScopeIdFromScope(this.tabBarWidget.currentScope.scope);
        this.bumpSync();
    }

    protected async waitForModelRoot(): Promise<void> {
        for (let attempt = 0; attempt < 20 && !this.model.root; attempt++) {
            await animationFrame();
        }
    }

    protected subscribeToPreferenceProviderChanges(): Disposable {
        const subscriptions = new DisposableCollection();
        for (const scope of this.schemaService.validScopes) {
            const provider = this.providerProvider(scope);
            if (!provider) {
                continue;
            }
            subscriptions.push(provider.onDidPreferencesChanged(changes => this.handlePreferenceChanges(changes)));
        }
        return subscriptions;
    }

    protected handlePreferenceChanges(changes: PreferenceProviderDataChanges): void {
        for (const preferenceId of Object.keys(changes)) {
            const renderers = this.renderersByPreferenceId.get(preferenceId);
            if (!renderers) {
                continue;
            }
            for (const renderer of renderers) {
                renderer.handleValueChange?.();
            }
        }
    }

    protected handleSchemaChanged(): void {
        this.refreshCategories();
        this.bumpSync();
    }

    protected handleWorkspaceChanged(): void {
        if (!this.workspaceService.workspace && this.activeScopeId === WORKSPACE_SCOPE_ID) {
            this.tabBarWidget.setScope(PreferenceScope.User);
        }
        this.bumpSync();
    }

    protected handleScopeChanged(details: Preference.SelectedScopeDetails): void {
        this.activeScopeId = this.getScopeIdFromScope(details.scope);
        this.bumpSync();
    }

    protected handleSearchbarFilterChanged(term: string): void {
        this.lastSearchbarSync = term;
        if (term === this.searchQuery) {
            return;
        }
        this.searchQuery = term;
        this.bumpSync();
    }

    protected refreshCategories(): void {
        const categories = this.buildCategoryTree();
        this.categories = categories;
        if (this.activeCategoryId && this.findCategoryOption(categories, this.activeCategoryId)) {
            return;
        }
        this.activeCategoryId = categories.length > 0 ? categories[0].id : '';
    }

    protected buildCategoryTree(): SettingsCategoryOption[] {
        return this.getCategoryNodes().map(node => this.createCategoryOption(node));
    }

    protected createCategoryOption(node: Preference.CompositeTreeNode): SettingsCategoryOption {
        const children = this.getSubcategoryNodes(node).map(child => this.createCategoryOption(child));
        const option: SettingsCategoryOption = {
            id: node.id,
            label: this.preferenceLabelProvider.getName(node) || node.name || node.id
        };
        if (children.length > 0) {
            option.children = children;
        }
        return option;
    }

    protected getSubcategoryNodes(node: Preference.CompositeTreeNode): Preference.CompositeTreeNode[] {
        const subcategories: Preference.CompositeTreeNode[] = [];
        for (const child of node.children) {
            if (
                Preference.TreeNode.is(child)
                && Preference.CompositeTreeNode.is(child)
                && child.children.length > 0
            ) {
                subcategories.push(child);
            }
        }
        return subcategories;
    }

    protected findCategoryOption(nodes: SettingsCategoryOption[], categoryId: string): SettingsCategoryOption | undefined {
        for (const node of nodes) {
            if (node.id === categoryId) {
                return node;
            }
            if (node.children) {
                const found = this.findCategoryOption(node.children, categoryId);
                if (found) {
                    return found;
                }
            }
        }
        return undefined;
    }

    protected getCategoryNodes(): Preference.CompositeTreeNode[] {
        const root = this.model.root;
        if (!root || !CompositeTreeNode.is(root)) {
            return [];
        }
        const categories: Preference.CompositeTreeNode[] = [];
        for (const child of root.children) {
            if (Preference.TreeNode.is(child) && Preference.CompositeTreeNode.is(child) && child.children.length > 0) {
                categories.push(child);
            }
        }
        return categories;
    }

    protected getActiveCategoryNode(): Preference.CompositeTreeNode | undefined {
        if (!this.activeCategoryId) {
            return undefined;
        }
        for (const category of this.getCategoryNodes()) {
            const found = this.findCompositeNodeById(category, this.activeCategoryId);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    protected findCompositeNodeById(node: Preference.CompositeTreeNode, categoryId: string): Preference.CompositeTreeNode | undefined {
        if (node.id === categoryId) {
            return node;
        }
        for (const child of this.getSubcategoryNodes(node)) {
            const found = this.findCompositeNodeById(child, categoryId);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    protected getScopeOptions(): SettingsScopeOption[] {
        const workspaceAvailable = Boolean(this.workspaceService.workspace);
        return [
            { id: GLOBAL_SCOPE_ID, label: 'Global' },
            { id: WORKSPACE_SCOPE_ID, label: 'Workspace', disabled: !workspaceAvailable }
        ];
    }

    protected getScopeNumber(scopeId: ArkPreferencesScopeId): PreferenceScope {
        return scopeId === WORKSPACE_SCOPE_ID ? PreferenceScope.Workspace : PreferenceScope.User;
    }

    protected getScopeIdFromScope(scope: number): ArkPreferencesScopeId {
        return scope === PreferenceScope.User ? GLOBAL_SCOPE_ID : WORKSPACE_SCOPE_ID;
    }

    protected handleSearchChange(value: string): void {
        if (value === this.searchQuery) {
            return;
        }
        this.searchQuery = value;
        this.bumpSync();
        this.syncSearchbarTerm(value);
    }

    protected syncSearchbarTerm(term: string): void {
        const input = this.getSearchInputElement();
        if (!input) {
            return;
        }
        this.lastSearchbarSync = term;
        if (input.value === term) {
            // PreferencesSearchbarWidget.updateSearchTerm ignores unchanged values, so nudge the input first
            // to keep the shared searchbar widget and the tree model filter state in sync.
            input.value = `${term}${ZERO_WIDTH_SPACE}`;
        }
        void this.searchbarWidget.updateSearchTerm(term);
    }

    protected handleSelectScope(scopeId: string): void {
        if (scopeId === WORKSPACE_SCOPE_ID && !this.workspaceService.workspace) {
            return;
        }
        const scope = scopeId === WORKSPACE_SCOPE_ID ? PreferenceScope.Workspace : PreferenceScope.User;
        this.tabBarWidget.setScope(scope);
    }

    protected handleSelectCategory(categoryId: string): void {
        if (categoryId === this.activeCategoryId) {
            return;
        }
        this.activeCategoryId = categoryId;
        this.bumpSync();
    }

    override setSearchTerm(query: string): Promise<void> {
        if (query !== this.searchQuery) {
            this.searchQuery = query;
            this.bumpSync();
        }
        return super.setSearchTerm(query);
    }

    protected openSettingsJson(): void {
        const scope = this.tabBarWidget.currentScope.scope;
        const command = scope === PreferenceScope.User || !this.workspaceService.workspace
            ? PreferencesCommands.OPEN_USER_PREFERENCES_JSON
            : PreferencesCommands.OPEN_WORKSPACE_PREFERENCES_JSON;
        void this.commandRegistry.executeCommand(command.id);
    }

    override restoreState(oldState: Parameters<PreferencesWidget['restoreState']>[0]): void {
        if (!oldState) {
            return;
        }
        const state = oldState as {
            scopeTabBarState?: Parameters<PreferencesScopeTabBar['restoreState']>[0];
        };
        if (state.scopeTabBarState) {
            this.tabBarWidget.restoreState(state.scopeTabBarState);
        }
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.getSearchInputElement()?.focus();
    }

    override dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.disposeRenderers();
        this.disposables.dispose();
        this.contentHost = undefined;
        const root = this.reactRoot;
        this.reactRoot = undefined;
        if (root) {
            root.unmount();
        }
        this.rootElement = undefined;
        super.dispose();
    }

    protected bumpSync(): void {
        this.syncVersion++;
        this.renderView();
    }

    protected renderView(): void {
        if (!this.reactRoot) {
            return;
        }
        const activeCategory = this.findCategoryOption(this.categories, this.activeCategoryId);
        this.reactRoot.render(
            <ArkPreferencesView
                searchQuery={this.searchQuery}
                categories={this.categories}
                activeCategoryId={this.activeCategoryId}
                activeCategoryLabel={activeCategory?.label ?? ''}
                activeScopeId={this.activeScopeId}
                scopes={this.getScopeOptions()}
                syncVersion={this.syncVersion}
                onSearchChange={value => this.handleSearchChange(value)}
                onSelectCategory={id => this.handleSelectCategory(id)}
                onSelectScope={id => this.handleSelectScope(id)}
                onOpenSettingsJson={() => this.openSettingsJson()}
                onContentHost={host => this.handleContentHost(host)}
            />
        );
    }

    protected handleContentHost(host: HTMLDivElement | null): void {
        if (!host) {
            this.contentHost = undefined;
            return;
        }
        this.contentHost = host;
        this.ensureSearchInputId();
        if (this.lastSearchbarSync !== this.searchQuery) {
            this.syncSearchbarTerm(this.searchQuery);
        }
        this.rebuildContent();
    }

    protected getSearchInputElement(): HTMLInputElement | null {
        return this.rootElement?.querySelector<HTMLInputElement>('input.arkcode-settings-search-input') ?? null;
    }

    protected ensureSearchInputId(): void {
        const input = this.getSearchInputElement();
        if (input && input.id !== PreferencesSearchbarWidget.SEARCHBAR_ID) {
            input.id = PreferencesSearchbarWidget.SEARCHBAR_ID;
        }
    }

    protected disposeRenderers(): void {
        for (const renderer of this.renderers) {
            renderer.dispose();
        }
        this.renderers = [];
        this.renderersByPreferenceId.clear();
    }

    protected rebuildContent(): void {
        this.disposeRenderers();
        const host = this.contentHost;
        if (host) {
            host.replaceChildren();
        }
        const category = this.getActiveCategoryNode();
        const renderKey = `${this.activeCategoryId}|${this.activeScopeId}|${this.searchQuery}`;
        if (!host || !category) {
            this.lastRenderKey = renderKey;
            return;
        }
        const scope = this.getScopeNumber(this.activeScopeId);
        const terms = getSearchTerms(this.searchQuery);
        const descendants: Preference.TreeNode[] = [];
        for (const node of new TopDownTreeIterator(category, { pruneCollapsed: false, pruneSiblings: true })) {
            if (node === category || !Preference.TreeNode.is(node)) {
                continue;
            }
            descendants.push(node);
        }
        const visibleLeafNodeIds = new Set<string>();
        const visibleCompositeIds = new Set<string>();
        const seenPreferenceIds = new Set<string>();
        for (const node of descendants) {
            if (!Preference.LeafNode.is(node) || !this.isLeafVisible(node, scope, terms)) {
                continue;
            }
            const preferenceId = this.getPreferenceId(node);
            if (seenPreferenceIds.has(preferenceId)) {
                continue;
            }
            seenPreferenceIds.add(preferenceId);
            visibleLeafNodeIds.add(node.id);
            // Composite headings render only when the composite owns at least one visible leaf directly.
            // Groups that contain only nested composites would otherwise emit an empty heading.
            const parent = node.parent;
            if (parent && parent !== category && Preference.TreeNode.is(parent) && Preference.CompositeTreeNode.is(parent)) {
                visibleCompositeIds.add(parent.id);
            }
        }
        const fragment = document.createDocumentFragment();
        for (const node of descendants) {
            if (Preference.LeafNode.is(node)) {
                if (!visibleLeafNodeIds.has(node.id)) {
                    continue;
                }
                const renderer = this.rendererFactory(node) as GeneralPreferenceNodeRenderer;
                renderer.handleSearchChange?.(terms.length > 0);
                renderer.node.setAttribute(SEARCH_ATTRIBUTE, '');
                fragment.appendChild(renderer.node);
                this.renderers.push(renderer);
                this.trackRenderer(node, renderer);
            } else {
                if (!visibleCompositeIds.has(node.id)) {
                    continue;
                }
                const renderer = this.rendererFactory(node);
                fragment.appendChild(renderer.node);
                this.renderers.push(renderer);
            }
        }
        host.appendChild(fragment);
        if (this.lastRenderKey !== renderKey) {
            this.lastRenderKey = renderKey;
            this.resetContentScroll();
        }
    }

    protected getPreferenceId(node: Preference.LeafNode): string {
        return node.preferenceId || Preference.TreeNode.getGroupAndIdFromNodeId(node.id).id;
    }

    protected isLeafVisible(node: Preference.LeafNode, scope: PreferenceScope, terms: string[]): boolean {
        const preferenceId = this.getPreferenceId(node);
        if (!this.schemaService.isValidInScope(preferenceId, scope)) {
            return false;
        }
        if (terms.length === 0) {
            return true;
        }
        const label = this.preferenceLabelProvider.getName(node);
        const data = node.preference.data;
        return matchesSearch(terms, [preferenceId, label, data.description, data.markdownDescription]);
    }

    protected trackRenderer(node: Preference.LeafNode, renderer: GeneralPreferenceNodeRenderer): void {
        const preferenceId = this.getPreferenceId(node);
        const list = this.renderersByPreferenceId.get(preferenceId);
        if (list) {
            list.push(renderer);
        } else {
            this.renderersByPreferenceId.set(preferenceId, [renderer]);
        }
    }

    protected resetContentScroll(): void {
        const scrollContainer = this.rootElement?.querySelector<HTMLElement>('.arkcode-settings-page-content');
        if (!scrollContainer) {
            return;
        }
        scrollContainer.scrollTop = 0;
        scrollContainer.scrollLeft = 0;
    }

    protected findCategoryForPreference(preferenceId: string): Preference.CompositeTreeNode | undefined {
        let commonlyUsed: Preference.CompositeTreeNode | undefined;
        for (const category of this.getCategoryNodes()) {
            if (category.id.startsWith(COMMONLY_USED_PREFIX)) {
                commonlyUsed = category;
                continue;
            }
            if (this.categoryContainsPreference(category, preferenceId)) {
                return category;
            }
        }
        if (commonlyUsed && this.categoryContainsPreference(commonlyUsed, preferenceId)) {
            return commonlyUsed;
        }
        return undefined;
    }

    protected categoryContainsPreference(category: Preference.CompositeTreeNode, preferenceId: string): boolean {
        for (const node of new TopDownTreeIterator(category, { pruneCollapsed: false, pruneSiblings: true })) {
            if (Preference.LeafNode.is(node) && this.getPreferenceId(node) === preferenceId) {
                return true;
            }
        }
        return false;
    }

    protected findMostSpecificCategoryForPreference(preferenceId: string): Preference.CompositeTreeNode | undefined {
        const topLevelCategory = this.findCategoryForPreference(preferenceId);
        if (!topLevelCategory) {
            return undefined;
        }
        let selected = topLevelCategory;
        let foundDeeper = true;
        while (foundDeeper) {
            foundDeeper = false;
            for (const subcategory of this.getSubcategoryNodes(selected)) {
                if (this.categoryContainsPreference(subcategory, preferenceId)) {
                    selected = subcategory;
                    foundDeeper = true;
                    break;
                }
            }
        }
        return selected;
    }

    /**
     * Selects the category containing the preference, clears the search filter and focuses the matching row.
     */
    async revealPreference(preferenceId: string): Promise<boolean> {
        if (!preferenceId) {
            return false;
        }
        await this.preferenceService.ready;
        await this.waitForModelRoot();
        if (this.isDisposed) {
            return false;
        }
        const category = this.findMostSpecificCategoryForPreference(preferenceId);
        if (category) {
            this.activeCategoryId = category.id;
            const currentScope = this.getScopeNumber(this.activeScopeId);
            if (!this.schemaService.isValidInScope(preferenceId, currentScope)
                && this.schemaService.isValidInScope(preferenceId, PreferenceScope.User)) {
                this.tabBarWidget.setScope(PreferenceScope.User);
            }
        }
        if (this.searchQuery !== '') {
            this.searchQuery = '';
            this.syncSearchbarTerm('');
        }
        this.bumpSync();
        const selector = `li[data-pref-id="${this.escapeAttributeValue(preferenceId)}"]`;
        for (let attempt = 0; attempt < 12; attempt++) {
            await animationFrame();
            if (this.isDisposed) {
                return false;
            }
            const element = this.contentHost?.querySelector<HTMLElement>(selector);
            if (element) {
                element.scrollIntoView({ block: 'center' });
                element.focus();
                return true;
            }
        }
        return false;
    }

    protected escapeAttributeValue(value: string): string {
        return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }
}
