import { ApplicationShell, Layout, TheiaSplitPanel, ViewContainer } from '@theia/core/lib/browser';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { ContextKey } from '@theia/core/lib/browser/context-key-service';
import { KeybindingContribution, KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import { SideTabBar } from '@theia/core/lib/browser/shell/tab-bars';
import { ViewContainerPart } from '@theia/core/lib/browser/view-container';
import { TheiaDockPanel } from '@theia/core/lib/browser/shell/theia-dock-panel';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { MenuModelRegistry } from '@theia/core/lib/common/menu';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { BoxPanel, Panel, TabBar, Widget } from '@theia/core/shared/@lumino/widgets';
import { inject, injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { AppBarWidget, AppBarWidgetFactory } from './app-bar-widget';
import { AppBarService } from './app-bar-service';
import { AppContribution } from './app-bar-contribution';
import { AppHostWidget } from './app-host-widget';
import { WorkbenchModeService } from './workbench-mode-service';

/** Left view container opened when the Editor has no usable active view. */
const EDITOR_DEFAULT_LEFT_VIEW = 'explorer-view-container';

/**
 * Left view containers of the Editor with the rank of their Theia contribution, in activity bar order.
 *
 * The ranks come from the `defaultWidgetOptions` of `@theia/navigator/lib/browser/navigator-contribution.js`
 * (line 93), `@theia/search-in-workspace/lib/browser/search-in-workspace-frontend-contribution.js` (line 128) and
 * `@theia/scm/lib/browser/scm-contribution.js` (line 123) of the installed Theia version, so a container docked here
 * takes the same tab position as the container that `AbstractViewContribution.openView` docks.
 */
export const EDITOR_DEFAULT_LEFT_VIEWS: readonly { id: string; rank: number }[] = Object.freeze([
    { id: 'explorer-view-container', rank: 100 },
    { id: 'search-view-container', rank: 200 },
    { id: 'scm-view-container', rank: 300 }
]);

/** View container id of the Source Control view. */
const SCM_VIEW_CONTAINER_ID = 'scm-view-container';

/** Widget id of the repositories bar of the Source Control view. */
const SCM_REPOSITORIES_WIDGET_ID = 'scm-repositories-widget';

/** View container id of the Explorer view. */
const EXPLORER_VIEW_CONTAINER_ID = 'explorer-view-container';

/** Widget ids of the Explorer parts that stay present and visible. */
const EXPLORER_FIXED_PART_WIDGET_IDS: ReadonlySet<string> = new Set(['files', 'theia-open-editors-widget']);

/** Shape of the protected members of `SideTabBar` that the shell overrides. */
interface LeftActivityBarOverrides {
    tabsMovable: boolean;
    mouseData?: { pressX: number; pressY: number; mouseDownTabIndex: number };
    onMouseUp(event: MouseEvent): void;
    hideOverflowingTabs(): number;
    revealTab(index: number): Promise<void>;
}

/** A `ViewContainerPart` whose visibility the shell keeps fixed. */
type FixedVisibleViewContainerPart = ViewContainerPart & { fixedVisible?: boolean };

/** A Source Control `ViewContainer` whose `restoreState` method the shell wraps. */
type FixedVisibleScmContainer = ViewContainer & { restoreStateWrapped?: boolean };

/** Protected members of the Explorer `ViewContainer` that the shell accesses. */
interface ExplorerContainerInternals {
    explorerVisibilityWrapped?: boolean;
    updateTitle(): void;
    updateToolbarItems(allParts: ViewContainerPart[]): void;
    refreshMenu(part: ViewContainerPart): void;
    toggleVisibilityCommandId(part: ViewContainerPart): string;
    readonly globalHideCommandId: string;
    restoreState(state: ViewContainer.State): void;
}

/** Class name that `SidePanelHandler` gives to the activity bar container. */
const ACTIVITY_BAR_CONTAINER_CLASS = 'theia-app-sidebar-container';

/** Class name that marks the activity bar as the horizontal strip of the side panel header row. */
const ACTIVITY_BAR_STRIP_CLASS = 'arkcode-activity-bar-strip';

const WORKSPACE_RAIL_WIDTH = 48;

/** Local storage key of the width of the Editor left panel. */
const EDITOR_LEFT_PANEL_WIDTH_KEY = 'arkcode.editorLeftPanelWidth';

/** Default width of the Editor left panel in pixels. */
const DEFAULT_LEFT_PANEL_WIDTH = 320;

/** Smallest width of the Editor left panel in pixels. */
const MIN_LEFT_PANEL_WIDTH = 160;

/** Largest width of the Editor left panel in pixels. */
const MAX_LEFT_PANEL_WIDTH = 1200;

/** Width in pixels that the Editor main area keeps next to the left panel. */
const MAIN_AREA_MIN_WIDTH = 200;

/** Delay in milliseconds before a resized left panel writes its width to local storage. */
const LEFT_PANEL_WIDTH_PERSIST_DELAY = 250;

/** Reads the stored width of the Editor left panel, falling back to the default width. */
function readEditorLeftPanelWidth(key: string): number {
    try {
        const saved = Number(localStorage.getItem(key));
        if (Number.isFinite(saved) && saved >= MIN_LEFT_PANEL_WIDTH && saved <= MAX_LEFT_PANEL_WIDTH) {
            return Math.round(saved);
        }
    } catch (error) {
        console.warn('Could not read the Editor left panel width.', error);
    }
    return DEFAULT_LEFT_PANEL_WIDTH;
}

/** Id of the horizontal band below the title row that holds the workspace rail and the body column. */
const BODY_BAND_ID = 'arkcode-body-band';

/** Id of the vertical column that holds the app host and the side areas. */
const BODY_COLUMN_ID = 'arkcode-body-column';

/** Id of the title row, which holds the menus, the app switcher and the window controls. */
const TITLE_ROW_ID = 'arkcode-title-row';

/** Id of the host element that holds the window controls of the custom title bar. */
const WINDOW_CONTROLS_HOST_ID = 'arkcode-window-controls-host';

/** Id that the Electron menu contribution gives to the controls of the custom title bar. */
const WINDOW_CONTROLS_ID = 'window-controls';

/** Id of the accounts menu that `CommonFrontendContribution` adds to the sidebar bottom menu. */
const ACCOUNTS_MENU_ID = 'accounts-menu';

@injectable()
export class ApplicationShellWithAppBar extends ApplicationShell implements KeybindingContribution {
    @inject(AppBarWidgetFactory)
    protected readonly appBarFactory: AppBarWidgetFactory;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(AppHostWidget)
    protected readonly appHostWidget: AppHostWidget;

    @inject(WorkbenchModeService)
    protected readonly workbenchMode: WorkbenchModeService;

    @inject(WidgetManager)
    protected readonly widgetManager: WidgetManager;

    @inject(MenuModelRegistry)
    protected readonly menuRegistry: MenuModelRegistry;

    protected appBar: AppBarWidget;
    protected readonly workspaceRail = new Widget();
    protected titleRow: Panel;
    /** Host of the window controls, moved out of the top panel into the title row. */
    protected windowControlsHost: HTMLDivElement;
    /** The activity bar, moved out of the left column into the header row of the left panel. */
    protected activityBar: Widget | undefined;
    protected panelForSideAreas: TheiaSplitPanel;
    /** View containers that are already watched for plugin view parts. */
    protected readonly watchedViewContainers = new Set<ViewContainer>();
    /** Guards the part removal against the change event that the removal itself fires. */
    protected removingViewParts = false;
    /** Guards the default left views against a second call while an earlier one is still docking. */
    protected ensuringDefaultLeftViews = false;
    /** The workspace identity is available only after layout initialization. */
    protected editorLeftPanelWidthKey: string | undefined;
    /** Width of the Editor left panel, kept while another app hides the side areas. */
    protected editorLeftPanelWidth = DEFAULT_LEFT_PANEL_WIDTH;
    protected editorLeftPanelRestorePending = false;
    /** Pending timer that writes the resized left panel width to local storage. */
    protected editorLeftPanelWidthTimer: number | undefined;
    /** Context key that is true while the Editor (shell app) is active. */
    protected editorAppActiveKey: ContextKey<boolean> | undefined;
    /** Placeholder tab bar row shown in the main area while no file tabs are open. */
    protected editorTabBarPlaceholder: HTMLDivElement;
    /** Sidebar toggle buttons installed in the main panel tab bars and the placeholder. */
    protected readonly editorLayoutToggleButtons = new Set<HTMLButtonElement>();

    @postConstruct()
    protected override init(): void {
        this.appBar = this.appBarFactory();
        this.workspaceRail.id = 'arkcode-workspace-rail';
        this.titleRow = new Panel();
        this.titleRow.id = TITLE_ROW_ID;
        this.titleRow.addWidget(this.appBar);
        this.windowControlsHost = document.createElement('div');
        this.windowControlsHost.id = WINDOW_CONTROLS_HOST_ID;
        this.titleRow.node.appendChild(this.windowControlsHost);
        super.init();
        this.editorAppActiveKey = this.contextKeyService.createKey('arkcodeEditorAppActive', false);
        this.hideAccountsMenu();
        this.watchTopPanelForWindowControls();
        this.watchTitleRowHeight();
        this.watchEditorLeftPanelWidth();
        // The app host sits in the body column and the shell does not track it on its own. Without this call the
        // previously tracked widget stays current, so the command handlers of that widget (for example paste on the
        // Explorer) consume key strokes meant for the app content.
        this.track(this.appHostWidget);
        // The strip is moved into the header row after the shell is attached: a widget can only be attached to a host
        // node that is part of the document.
        this.leftPanelHandler.tabBar.orientation = 'horizontal';
        this.configureLeftActivityBar();
        this.widgetManager.onWillCreateWidget(event => this.onWillCreateWidget(event.widget));
        this.leftPanelHandler.dockPanel.widgetAdded.connect((_, widget) => this.onLeftViewAdded(widget));
        this.leftPanelHandler.tabBar.currentChanged.connect(() => {
            this.ensureAllowedLeftView();
            this.updateLeftPanelCollapse();
            this.updateEditorLayoutToggleButtons();
        });
        this.rightPanelHandler.dockPanel.widgetAdded.connect((_, widget) => this.onRightViewAdded(widget));
        this.updateAppAreaVisibility(this.appBarService.currentApp);
        this.appBarService.onDidChangeCurrentApp(app => this.updateAppAreaVisibility(app));
        this.appBar.update();
        this.appHostWidget.update();
        this.editorTabBarPlaceholder = document.createElement('div');
        this.editorTabBarPlaceholder.classList.add('arkcode-editor-tab-bar-placeholder');
        this.editorTabBarPlaceholder.appendChild(this.createEditorLayoutToggleButton());
        this.mainPanel.node.insertBefore(this.editorTabBarPlaceholder, this.mainPanel.node.firstChild);
        this.mainPanel.widgetAdded.connect(() => this.syncEditorTabBarChrome());
        this.mainPanel.widgetRemoved.connect(() => this.syncEditorTabBarChrome());
        this.mainPanel.layoutModified.connect(() => this.syncEditorTabBarChrome());
        this.syncEditorTabBarChrome();
    }

    protected createEditorLayoutToggleButton(): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'arkcode-editor-layout-toggle';
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-layout-sidebar-left';
        button.appendChild(icon);
        const expanded = !!this.leftPanelHandler.tabBar.currentTitle;
        const label = expanded ? 'Collapse Left Sidebar' : 'Expand Left Sidebar';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-pressed', String(expanded));
        button.addEventListener('pointerdown', event => event.stopPropagation());
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.toggleEditorLeftPanel();
        });
        this.editorLayoutToggleButtons.add(button);
        return button;
    }

    protected toggleEditorLeftPanel(): void {
        if (this.isExpanded('left')) {
            void this.collapsePanel('left');
        } else {
            this.expandPanel('left');
        }
    }

    protected updateEditorLayoutToggleButtons(): void {
        const expanded = !!this.leftPanelHandler.tabBar.currentTitle;
        const label = expanded ? 'Collapse Left Sidebar' : 'Expand Left Sidebar';
        const iconClass = expanded ? 'codicon codicon-layout-sidebar-left' : 'codicon codicon-layout-sidebar-left-off';
        for (const button of this.editorLayoutToggleButtons) {
            button.title = label;
            button.setAttribute('aria-label', label);
            button.setAttribute('aria-pressed', String(expanded));
            const icon = button.querySelector<HTMLSpanElement>('.codicon');
            if (icon) {
                icon.className = iconClass;
            }
        }
    }

    protected decorateMainTabBar(tabBar: TabBar<Widget>): void {
        const row = tabBar.node.querySelector<HTMLElement>(':scope > .theia-tabBar-tab-row');
        if (!row || row.querySelector(':scope > .arkcode-editor-layout-toggle')) {
            return;
        }
        const button = this.createEditorLayoutToggleButton();
        const contentContainer = row.querySelector<HTMLElement>(':scope > .lm-TabBar-content-container');
        if (contentContainer) {
            row.insertBefore(button, contentContainer);
        } else {
            row.prepend(button);
        }
        tabBar.disposed.connect(() => {
            this.editorLayoutToggleButtons.delete(button);
            button.remove();
        });
    }

    protected syncEditorTabBarChrome(): void {
        const tabBars = [...this.mainPanel.tabBars()];
        tabBars.forEach(tabBar => this.decorateMainTabBar(tabBar));
        this.editorTabBarPlaceholder?.classList.toggle('lm-mod-hidden', tabBars.length > 0);
        this.updateEditorLayoutToggleButtons();
    }

    registerKeybindings(keybindings: KeybindingRegistry): void {
        keybindings.registerKeybinding({
            command: CommonCommands.TOGGLE_LEFT_PANEL.id,
            keybinding: 'ctrlcmd+b',
            when: 'arkcodeEditorAppActive'
        });
    }

    /**
     * Keeps the left activity strip fixed.
     *
     * The strip shows the three Editor views at fixed positions, so dragging a tab or moving an overflowing tab is
     * disabled. Clicking the selected tab normally emits `collapseRequested` and collapses the left panel, so the
     * mouse-up handling of the strip drops the mouse state without emitting that signal. Programmatic collapse through
     * the side panel handler is unchanged.
     */
    protected configureLeftActivityBar(): void {
        const tabBar: SideTabBar = this.leftPanelHandler.tabBar;
        const overrides = tabBar as unknown as LeftActivityBarOverrides;
        overrides.tabsMovable = false;
        overrides.hideOverflowingTabs = () => -1;
        overrides.revealTab = () => Promise.resolve();
        overrides.onMouseUp = () => {
            overrides.mouseData = undefined;
        };
    }

    /**
     * Keeps the accounts icon out of the header row of the left panel.
     *
     * `CommonFrontendContribution` adds the accounts menu to the bottom menu when an authentication provider registers,
     * and the Editor header row holds only the three view icons and the settings gear. The instance method is wrapped so
     * a menu that arrives later is refused, and the entry is removed in case a provider registered before this shell
     * was initialized.
     */
    protected hideAccountsMenu(): void {
        const bottomMenu = this.leftPanelHandler.bottomMenu;
        const addMenu = bottomMenu.addMenu.bind(bottomMenu);
        bottomMenu.addMenu = menu => {
            if (menu.id === ACCOUNTS_MENU_ID) {
                return;
            }
            addMenu(menu);
        };
        bottomMenu.removeMenu(ACCOUNTS_MENU_ID);
    }

    /**
     * Moves the activity bar into the header row once the shell is attached.
     *
     * A layout restored with a collapsed left panel reaches this point with the class of the collapsed panel already
     * set, so the collapsed layout is applied here as well.
     */
    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.moveActivityBarToHeaderRow();
        this.updateLeftPanelCollapse();
        this.syncEditorTabBarChrome();
    }

    /**
     * The title row spans the window so that the app switcher stays centered across apps. The body band holds the
     * workspace rail at the left edge and the body column at its right, above the status bar.
     *
     * The band is not one of the panels that `updateAppAreaVisibility` hides, so the rail and the title row stay visible
     * in every app. The app host and the side areas are never visible at the same time, and the visible one fills the
     * column, because both take stretch 1.
     *
     * The top panel stays out of the layout. It only held the stock browser menu bar, which the title row holds now, and
     * a row in the layout would leave a blank band above the title row. The panel keeps its widget list, so the stock
     * menu bar is still removed from it, and the layout restore does not read the panel.
     */
    protected override createLayout(): Layout {
        const bottomSplitLayout = this.createSplitLayout(
            [this.mainPanel, this.bottomPanel],
            [1, 0],
            { orientation: 'vertical', spacing: 0 }
        );
        const panelForBottomArea = new TheiaSplitPanel({ layout: bottomSplitLayout });
        panelForBottomArea.id = 'theia-bottom-split-panel';

        const leftRightSplitLayout = this.createSplitLayout(
            [this.leftPanelHandler.container, panelForBottomArea, this.rightPanelHandler.container],
            [0, 1, 0],
            { orientation: 'horizontal', spacing: 0 }
        );
        const panelForSideAreas = new TheiaSplitPanel({ layout: leftRightSplitLayout });
        panelForSideAreas.id = 'theia-left-right-split-panel';
        this.panelForSideAreas = panelForSideAreas;

        const bodyColumn = new BoxPanel({ direction: 'top-to-bottom', spacing: 0 });
        bodyColumn.id = BODY_COLUMN_ID;
        BoxPanel.setStretch(this.appHostWidget, 1);
        BoxPanel.setStretch(panelForSideAreas, 1);
        bodyColumn.addWidget(this.appHostWidget);
        bodyColumn.addWidget(panelForSideAreas);

        const bodyBand = new BoxPanel({ direction: 'left-to-right', spacing: 0 });
        bodyBand.id = BODY_BAND_ID;
        BoxPanel.setStretch(this.workspaceRail, 0);
        BoxPanel.setSizeBasis(this.workspaceRail, WORKSPACE_RAIL_WIDTH);
        BoxPanel.setStretch(bodyColumn, 1);
        bodyBand.addWidget(this.workspaceRail);
        bodyBand.addWidget(bodyColumn);

        return this.createBoxLayout(
            [this.titleRow, bodyBand, this.statusBar],
            [0, 1, 0],
            { direction: 'top-to-bottom', spacing: 0 }
        );
    }

    /**
     * Activates the app host widget for its own id. The app host is a child of the root box layout and not of a
     * panel, so the base implementation cannot find it.
     */
    protected override doActivateWidget(id: string): Widget | undefined {
        if (id === AppHostWidget.ID) {
            this.appHostWidget.activate();
            return this.appHostWidget;
        }
        return super.doActivateWidget(id);
    }

    /**
     * Moves the activity bar out of the left column and into the header row of the left panel, as a horizontal strip.
     *
     * The left column then only holds the side panel content. The header row keeps the view title hidden, because the
     * icons name the views, and the view actions stay at its right end. The strip stays the wrapper of the tab bar and
     * of the two menus, so the tab bar keeps its parent and the additional views menu keeps its sibling lookup.
     */
    protected moveActivityBarToHeaderRow(): void {
        const container = this.leftPanelHandler.container;
        const activityBar = container.widgets.find(widget => widget.node.classList.contains(ACTIVITY_BAR_CONTAINER_CLASS));
        if (!activityBar) {
            return;
        }
        // Clearing the parent removes the widget from the left column. The strip is a root widget afterwards, so the
        // header row owns its DOM node and the CSS lays it out as the first item of that row.
        activityBar.parent = null;
        activityBar.addClass(ACTIVITY_BAR_STRIP_CLASS);
        const toolbar = this.leftPanelHandler.toolBar;
        Widget.attach(activityBar, toolbar.node, toolbar.node.firstElementChild as HTMLElement | null);
        this.activityBar = activityBar;
        // The renderer reads the orientation while it renders a tab, so the existing tabs are rendered again to drop the
        // inline height and the vertical layout that the side panel rendering left on them.
        this.leftPanelHandler.tabBar.update();
    }

    protected updateAppAreaVisibility(app: AppContribution | undefined): void {
        const showOriginalShell = !app || app.area === 'shell';
        this.editorAppActiveKey?.set(showOriginalShell);
        this.appHostWidget.setHidden(showOriginalShell);
        this.panelForSideAreas.setHidden(!showOriginalShell);
        this.applyEditorLayout();
        if (showOriginalShell) {
            // The split that holds the side areas was hidden, so the width of the left panel is restored after it is
            // shown and laid out again.
            this.scheduleLeftPanelWidthRestore();
        }
        if (showOriginalShell || !this.isAttached) {
            return;
        }
        // The visibility changes and the Editor layout run first, because the app host is displayed only after them.
        // `init` calls this method before the shell is attached, so no activation happens while the widget is missing in the DOM.
        void this.activateWidget(AppHostWidget.ID);
    }

    /**
     * Moves the window controls of the custom title bar out of the top panel.
     *
     * `ElectronMenuContribution.createCustomTitleBar` appends the controls to the node of the top panel. The top panel is
     * not part of the layout of this shell, so the node is detached from the document and the controls would have no size
     * and no position. The contribution creates the controls when the frontend application starts, so the top panel node
     * stays under watch. A second set of controls replaces the first one, because the contribution creates the cluster
     * again when the title bar style changes.
     */
    protected watchTopPanelForWindowControls(): void {
        const observer = new MutationObserver(() => this.adoptWindowControls());
        observer.observe(this.topPanel.node, { childList: true, subtree: true });
        this.adoptWindowControls();
    }

    /** Moves the controls of the custom title bar into the host of the title row. */
    protected adoptWindowControls(): void {
        const controls = this.topPanel.node.querySelector<HTMLElement>(`#${WINDOW_CONTROLS_ID}`);
        if (!controls) {
            return;
        }
        for (const stale of [...this.windowControlsHost.querySelectorAll(`#${WINDOW_CONTROLS_ID}`)]) {
            if (stale !== controls) {
                stale.remove();
            }
        }
        if (controls.parentElement !== this.windowControlsHost) {
            this.windowControlsHost.append(controls);
        }
    }

    /** The Editor keeps the left panel, hides the right and bottom panels and limits the activity bar. */
    protected applyEditorLayout(): void {
        this.node.classList.add('arkcode-workbench-mode-editor');
        this.rightPanelHandler.container.setHidden(true);
        this.bottomPanel.setHidden(true);
        this.hideRightViews();
        this.ensureLeftView();
    }

    /** The right panel holds no Editor views, so every widget opened there is removed again. */
    protected hideRightViews(): void {
        [...this.rightPanelHandler.dockPanel.widgets()].forEach(widget => {
            widget.parent = null;
        });
    }

    protected onRightViewAdded(_widget: Widget): void {
        window.setTimeout(() => this.hideRightViews(), 0);
    }

    /**
     * Installs the part filter before a left view container receives its first part.
     *
     * A container receives parts before it is docked: the Timeline view is added to the Explorer while the container
     * itself is created, and the layout restore adds the restored parts right afterwards. Filtering at creation time
     * keeps the blocked parts out from the start, and a container that is restored with its stored part sizes keeps
     * those sizes: removing a part while the restore applies the sizes makes the container distribute the space
     * evenly.
     */
    protected onWillCreateWidget(widget: Widget): void {
        if (widget instanceof ViewContainer && this.workbenchMode.isLeftViewAllowed(widget.id)) {
            this.watchViewParts(widget);
        }
    }

    protected onLeftViewAdded(widget: Widget): void {
        if (!this.workbenchMode.isLeftViewAllowed(widget.id)) {
            // Plugins contribute extra views such as NPM Scripts and Timeline; the Editor keeps three views.
            window.setTimeout(() => {
                if (!this.workbenchMode.isLeftViewAllowed(widget.id)) {
                    widget.parent = null;
                }
            }, 0);
            return;
        }
        this.watchViewParts(widget);
        this.enforceLeftViewOrder();
        this.ensureLeftView();
    }

    /**
     * Keeps the tabs of the left activity strip in the order of `EDITOR_DEFAULT_LEFT_VIEWS`.
     *
     * A restored layout stores its tab order, and a view docked later is appended after the current tabs. Moving each
     * existing title to the index of its view in `EDITOR_DEFAULT_LEFT_VIEWS` restores the fixed order.
     */
    protected enforceLeftViewOrder(): void {
        const tabBar = this.leftPanelHandler.tabBar;
        EDITOR_DEFAULT_LEFT_VIEWS.forEach(({ id }, desiredIndex) => {
            const title = tabBar.titles.find(candidate => candidate.owner.id === id);
            if (!title || tabBar.titles.indexOf(title) === desiredIndex) {
                return;
            }
            tabBar.insertTab(desiredIndex, title);
        });
    }

    /**
     * Keeps blocked view parts out of a left view container.
     *
     * A kept container also receives Theia views of blocked features as parts, for example the Timeline view of the
     * Explorer and the Outline view. The plugin host adds its own views the same way, and it does that after the
     * container itself exists: both the layout restore and `PluginViewRegistry` call `addWidget` later. The addition is
     * refused here, so no part, no DOM node, no toggle command and no menu entry for a blocked view is ever created.
     */
    protected watchViewParts(widget: Widget): void {
        if (!(widget instanceof ViewContainer) || this.watchedViewContainers.has(widget)) {
            return;
        }
        this.watchedViewContainers.add(widget);
        const addWidget = widget.addWidget.bind(widget);
        widget.addWidget = (toAdd, options, originalContainerId, originalContainerTitle) => {
            if (this.workbenchMode.isViewPartBlocked(toAdd.id)) {
                return new DisposableCollection();
            }
            const disposable = addWidget(toAdd, options, originalContainerId, originalContainerTitle);
            this.ensureScmRepositoriesVisible(widget);
            this.ensureExplorerPartsVisible(widget);
            return disposable;
        };
        const toDispose = widget.onDidChangeTrackableWidgets(() => {
            this.removeViewParts(widget);
            this.ensureScmRepositoriesVisible(widget);
            this.ensureExplorerPartsVisible(widget);
        });
        widget.disposed.connect(() => {
            toDispose.dispose();
            this.watchedViewContainers.delete(widget);
        });
        this.ensureScmRepositoriesVisible(widget);
        this.ensureExplorerPartsVisible(widget);
        // The parts of a restored container receive their sizes in an asynchronous split move, so the cleanup runs
        // after that move instead of interrupting it.
        window.setTimeout(() => {
            this.removeViewParts(widget);
            this.ensureScmRepositoriesVisible(widget);
            this.ensureExplorerPartsVisible(widget);
        }, 0);
    }

    /**
     * Keeps the repositories bar of the Source Control view visible and expanded.
     *
     * `ScmFrontendModule` adds the repositories widget with `initiallyHidden: true` and shows it only when the workspace
     * has at least two repositories, and the layout restore applies the stored hidden and collapsed states after adding
     * the parts. The `setHidden` method of the part is wrapped to show the part on every call, a hidden part is shown as
     * soon as it exists, and a collapsed part is expanded again. The `restoreState` method of the container is wrapped
     * to run the same enforcement after a layout restore. The boolean flags stop a second wrap of either method.
     */
    protected ensureScmRepositoriesVisible(container: ViewContainer): void {
        if (container.id !== SCM_VIEW_CONTAINER_ID) {
            return;
        }
        const scmContainer = container as unknown as FixedVisibleScmContainer;
        if (!scmContainer.restoreStateWrapped) {
            scmContainer.restoreStateWrapped = true;
            const restoreState = container.restoreState.bind(container);
            container.restoreState = (state: ViewContainer.State) => {
                restoreState(state);
                this.ensureScmRepositoriesVisible(container);
            };
        }
        const part = container
            .getParts()
            .find(candidate => candidate.wrapped.id === SCM_REPOSITORIES_WIDGET_ID) as
            | FixedVisibleViewContainerPart
            | undefined;
        if (!part) {
            return;
        }
        if (!part.fixedVisible) {
            part.fixedVisible = true;
            const setHidden = part.setHidden.bind(part);
            part.setHidden = () => setHidden(false);
        }
        if (part.isHidden) {
            part.setHidden(false);
        }
        if (part.collapsed) {
            part.collapsed = false;
        }
    }

    /**
     * Keeps the Open Editors and Folders parts of the Explorer present and visible.
     *
     * The Explorer parts stay in place, so the container toolbar no longer gets the Views submenu and the part header
     * context menu no longer gets visibility toggle actions or the global Hide action. The `updateToolbarItems`,
     * `refreshMenu` and `restoreState` methods are wrapped once, and the existing Views toolbar item is dropped by
     * resetting the title. The `setHidden` method of the fixed parts shows the part on every call. Collapsed state is
     * left to the user.
     */
    protected ensureExplorerPartsVisible(container: ViewContainer): void {
        if (container.id !== EXPLORER_VIEW_CONTAINER_ID) {
            return;
        }
        const explorer = container as unknown as ExplorerContainerInternals;
        if (!explorer.explorerVisibilityWrapped) {
            explorer.explorerVisibilityWrapped = true;
            const restoreState = container.restoreState.bind(container);
            explorer.restoreState = (state: ViewContainer.State) => {
                restoreState(state);
                this.ensureExplorerPartsVisible(container);
            };
            explorer.updateToolbarItems = () => undefined;
            explorer.refreshMenu = (part: ViewContainerPart) => {
                this.menuRegistry.unregisterMenuAction(explorer.toggleVisibilityCommandId(part));
            };
            this.menuRegistry.unregisterMenuAction(explorer.globalHideCommandId);
            // The title reset disposes the existing Views toolbar item registration and registers no replacement.
            explorer.updateTitle();
        }
        for (const part of container.getParts()) {
            this.menuRegistry.unregisterMenuAction(explorer.toggleVisibilityCommandId(part));
            if (!EXPLORER_FIXED_PART_WIDGET_IDS.has(part.wrapped.id)) {
                continue;
            }
            const fixedPart = part as FixedVisibleViewContainerPart;
            if (!fixedPart.fixedVisible) {
                fixedPart.fixedVisible = true;
                const setHidden = part.setHidden.bind(part);
                part.setHidden = () => setHidden(false);
            }
            if (part.isHidden) {
                part.setHidden(false);
            }
        }
    }

    /**
     * Removes blocked view parts that a container already holds when it starts to be watched.
     *
     * `ViewContainer.removeWidget` disposes the part registration, which also unregisters the part's
     * `toggle-visibility` command and its menu entry. Disposing a part fires `onDidChangeTrackableWidgets`
     * again, so the guard stops that nested call.
     */
    protected removeViewParts(container: ViewContainer): void {
        if (this.removingViewParts || container.isDisposed) {
            return;
        }
        this.removingViewParts = true;
        try {
            const blocked = container
                .getParts()
                .filter(part => this.workbenchMode.isViewPartBlocked(part.wrapped.id));
            blocked.forEach(part => container.removeWidget(part.wrapped));
        } finally {
            this.removingViewParts = false;
        }
    }

    /** Re-applies the Editor layout after the layout restore re-expands the saved panels. */
    refreshEditorLayout(remoteScope: string | undefined, workspace: string | undefined): void {
        this.editorLeftPanelWidthKey = remoteScope === undefined
            ? EDITOR_LEFT_PANEL_WIDTH_KEY
            : `${EDITOR_LEFT_PANEL_WIDTH_KEY}:${remoteScope}:${workspace ?? ''}`;
        this.editorLeftPanelWidth = readEditorLeftPanelWidth(this.editorLeftPanelWidthKey);
        this.applyEditorLayout();
        this.syncEditorTabBarChrome();
        this.scheduleLeftPanelWidthRestore();
        void this.ensureDefaultLeftViews();
    }

    /**
     * Docks the Editor left views that the restored layout does not hold.
     *
     * `restoreLayout()` returns true for a stored layout, so `createDefaultLayout()` adds no view container, and a
     * container that the stored layout lost stays absent: the activity bar renders tabs from the dock panel only, so
     * its icon is missing from the strip as well. Each missing container of `EDITOR_DEFAULT_LEFT_VIEWS` is created
     * through the widget manager and docked on the same path that `AbstractViewContribution.openView` uses, with the
     * rank of its Theia contribution.
     *
     * The docking keeps the selected view, because the container is added without activation. The collapsed state is
     * applied afterwards, so a panel restored in its collapsed state keeps its hidden layout.
     */
    protected async ensureDefaultLeftViews(): Promise<void> {
        if (this.ensuringDefaultLeftViews) {
            return;
        }
        this.ensuringDefaultLeftViews = true;
        try {
            for (const { id, rank } of EDITOR_DEFAULT_LEFT_VIEWS) {
                if (this.holdsLeftView(id)) {
                    continue;
                }
                let container: ViewContainer;
                try {
                    container = await this.widgetManager.getOrCreateWidget<ViewContainer>(id);
                } catch (error) {
                    this.logger.warn(`Cannot create the Editor left view '${id}'.`, error);
                    continue;
                }
                // The container is disposed while the layout restore replaces the left views, and a container that the
                // restore docked during the await is already in the panel.
                if (container.isDisposed || this.holdsLeftView(id)) {
                    continue;
                }
                await this.addWidget(container, { area: 'left', rank });
            }
        } finally {
            this.ensuringDefaultLeftViews = false;
        }
        this.enforceLeftViewOrder();
        this.updateLeftPanelCollapse();
    }

    /** Whether the left dock panel already holds the view container of the given id. */
    protected holdsLeftView(id: string): boolean {
        return [...this.leftPanelHandler.dockPanel.widgets()].some(widget => widget.id === id);
    }

    /** Opens Explorer when the Editor would otherwise show a hidden or empty left view. */
    protected ensureLeftView(): void {
        const current = this.leftPanelHandler.tabBar.currentTitle?.owner;
        if (current && this.workbenchMode.isLeftViewAllowed(current.id)) {
            return;
        }
        if ([...this.leftPanelHandler.dockPanel.widgets()].some(widget => widget.id === EDITOR_DEFAULT_LEFT_VIEW)) {
            this.leftPanelHandler.activate(EDITOR_DEFAULT_LEFT_VIEW);
        }
    }

    /**
     * Fully collapses the left panel and restores its saved width when it expands again.
     *
     * The collapsed class hides the panel with zero width, so the split layout is fit again before the side panel size
     * moves to zero. The fit lets the split layout measure the collapsed minimum and maximum width of the container and
     * lets the main area take the space. On expansion the fit measures the normal width limits again before the saved
     * width is restored.
     */
    protected updateLeftPanelCollapse(): void {
        const handler = this.leftPanelHandler;
        const collapsed = !handler.tabBar.currentTitle;
        // The split layout measures the width limits of its widgets during a fit, so the fit runs while the collapsed
        // class is present on collapse and after it is removed on expansion.
        this.panelForSideAreas?.fit();
        if (collapsed) {
            void this.splitPositionHandler
                .setSidePanelSize(handler.container, 0, { side: 'left', duration: 0 })
                .catch(() => undefined);
            return;
        }
        this.scheduleLeftPanelWidthRestore();
    }

    /** Coalesce layout and visibility changes and ignore intermediate measurements until the split move ends. */
    protected scheduleLeftPanelWidthRestore(): void {
        if (!this.editorLeftPanelWidthKey || this.editorLeftPanelRestorePending || this.panelForSideAreas.isHidden) {
            return;
        }
        this.editorLeftPanelRestorePending = true;
        window.requestAnimationFrame(() => {
            void this.restoreLeftPanelWidth().finally(() => {
                this.editorLeftPanelRestorePending = false;
            });
        });
    }

    protected async restoreLeftPanelWidth(): Promise<void> {
        const handler = this.leftPanelHandler;
        await handler.state.pendingUpdate;
        if (!handler.tabBar.currentTitle || handler.container.isHidden || this.panelForSideAreas.isHidden) {
            return;
        }
        let width = this.editorLeftPanelWidth;
        const parent = handler.container.node.parentElement;
        if (parent && parent.clientWidth > 0) {
            width = Math.max(MIN_LEFT_PANEL_WIDTH, Math.min(width, parent.clientWidth - MAIN_AREA_MIN_WIDTH));
        }
        handler.state.lastPanelSize = width;
        if (handler.container.node.clientWidth === width) {
            return;
        }
        // Switching apps may hide the split before Theia runs the queued move.
        await this.splitPositionHandler.setSidePanelSize(handler.container, width, { side: 'left', duration: 0 })
            .catch(() => undefined);
    }

    /**
     * Switches a selected view that the Editor does not allow back to the Explorer.
     *
     * A cleared selection means that the user collapsed the left panel by clicking the icon of the current view, and
     * the collapsed panel stays collapsed.
     */
    protected ensureAllowedLeftView(): void {
        const current = this.leftPanelHandler.tabBar.currentTitle?.owner;
        if (!current || this.workbenchMode.isLeftViewAllowed(current.id)) {
            return;
        }
        if ([...this.leftPanelHandler.dockPanel.widgets()].some(widget => widget.id === EDITOR_DEFAULT_LEFT_VIEW)) {
            this.leftPanelHandler.activate(EDITOR_DEFAULT_LEFT_VIEW);
        }
    }

    /** Mount point for the workspace selector, shared by all apps. */
    getWorkspaceRail(): Widget {
        return this.workspaceRail;
    }

    /** Refit the body when the app switcher wraps onto its own line in a narrow window. */
    protected watchTitleRowHeight(): void {
        let height = 0;
        const observer = new ResizeObserver(([entry]) => {
            if (entry.contentRect.height !== height) {
                height = entry.contentRect.height;
                this.fit();
                this.updateMaximizedOverlayBounds();
            }
        });
        observer.observe(this.titleRow.node);
        this.titleRow.disposed.connect(() => observer.disconnect());
    }

    /**
     * Records the width of the expanded Editor left panel while the shell app is visible.
     *
     * The side areas are hidden while Agent or Terminal covers them, so the width of the hidden container is zero.
     * Only a visible, expanded panel changes the stored width. The write is debounced because a drag fires a resize
     * entry for every pixel.
     */
    protected watchEditorLeftPanelWidth(): void {
        const container = this.leftPanelHandler.container;
        const observer = new ResizeObserver(() => {
            if (!this.editorLeftPanelWidthKey || this.editorLeftPanelRestorePending) {
                return;
            }
            const width = container.node.clientWidth;
            const shellApp = !!this.panelForSideAreas && !this.panelForSideAreas.isHidden && this.appHostWidget.isHidden;
            if (!shellApp || !this.leftPanelHandler.tabBar.currentTitle || width < MIN_LEFT_PANEL_WIDTH) {
                return;
            }
            const clamped = Math.min(MAX_LEFT_PANEL_WIDTH, Math.max(MIN_LEFT_PANEL_WIDTH, Math.round(width)));
            this.editorLeftPanelWidth = clamped;
            this.leftPanelHandler.state.lastPanelSize = clamped;
            this.scheduleEditorLeftPanelWidthPersist();
        });
        observer.observe(container.node);
        container.disposed.connect(() => {
            observer.disconnect();
            if (this.editorLeftPanelWidthTimer !== undefined) {
                window.clearTimeout(this.editorLeftPanelWidthTimer);
                this.editorLeftPanelWidthTimer = undefined;
            }
        });
    }

    /** Restarts the debounce timer of the local storage write of the left panel width. */
    protected scheduleEditorLeftPanelWidthPersist(): void {
        if (this.editorLeftPanelWidthTimer !== undefined) {
            window.clearTimeout(this.editorLeftPanelWidthTimer);
        }
        this.editorLeftPanelWidthTimer = window.setTimeout(() => {
            this.editorLeftPanelWidthTimer = undefined;
            this.persistEditorLeftPanelWidth(this.editorLeftPanelWidth);
        }, LEFT_PANEL_WIDTH_PERSIST_DELAY);
    }

    /** Stores the clamped width of the Editor left panel in local storage. */
    protected persistEditorLeftPanelWidth(width: number): void {
        if (!this.editorLeftPanelWidthKey || !Number.isFinite(width) || width < MIN_LEFT_PANEL_WIDTH) {
            return;
        }
        const clamped = Math.round(Math.min(MAX_LEFT_PANEL_WIDTH, Math.max(MIN_LEFT_PANEL_WIDTH, width)));
        this.editorLeftPanelWidth = clamped;
        try {
            localStorage.setItem(this.editorLeftPanelWidthKey, String(clamped));
        } catch (error) {
            console.warn('Could not save the Editor left panel width.', error);
        }
    }

    getTitleRow(): Panel {
        return this.titleRow;
    }

    /**
     * Maximizes the given panel over the workbench.
     *
     * The base implementation sets the top of the overlay to the bottom edge of the top panel. The top panel is not part of
     * the layout of this shell, so that edge is 0 and the overlay would cover the title row, workspace rail and status bar.
     * The overlay takes the rectangle of the panel: below the title row, right of the workspace rail
     * and above the status bar. The bands are read from their layout rectangles, so a collapsed or hidden band gives the
     * same edge as the band that is visible.
     */
    override doToggleMaximized(area: TheiaDockPanel): void {
        super.doToggleMaximized(area);
        if (this.maximizedElement.style.display === 'none') {
            return;
        }
        this.updateMaximizedOverlayBounds();
        area.fit();
    }

    /** Keeps the bounds of a visible overlay in step with a menu row that the preference shows or hides. */
    protected override handleMenuBarVisibility(newValue: string): void {
        super.handleMenuBarVisibility(newValue);
        this.updateMaximizedOverlayBounds();
    }

    /** Places the overlay of a maximized panel over the area that the panel covers. */
    protected updateMaximizedOverlayBounds(): void {
        const style = this.maximizedElement.style;
        // The preference listener of the base constructor reaches this method before the shell is initialized, and the
        // overlay is hidden at that point.
        if (style.display === 'none') {
            return;
        }
        style.top = `${Math.round(this.getTitleBandBottom())}px`;
        style.left = `${Math.round(this.workspaceRail.node.getBoundingClientRect().right)}px`;
        const statusBarTop = this.statusBar.node.getBoundingClientRect().top;
        style.bottom = `${Math.max(0, Math.round(window.innerHeight - statusBarTop))}px`;
    }

    /** Bottom edge of the title row, which is the top edge of the app area in every app. */
    protected getTitleBandBottom(): number {
        return this.titleRow.node.getBoundingClientRect().bottom;
    }

    /**
     * The app host is tracked and activatable, so the shell would persist it as the active widget. The next start
     * restores that id before the app bar selects a full-area app, so the app host id is dropped from the layout data.
     * The width of the Editor left panel is written as well, because the side panel handler reports no width while
     * another app hides the side areas.
     */
    getLayoutData(): ApplicationShell.LayoutData {
        const data = super.getLayoutData();
        if (data.leftPanel && (!data.leftPanel.size || this.panelForSideAreas?.isHidden)) {
            data.leftPanel.size = this.editorLeftPanelWidth;
        }
        if (data.activeWidgetId === AppHostWidget.ID) {
            data.activeWidgetId = undefined;
        }
        return data;
    }
}

export const bindAppBarApplicationShell = (bind: interfaces.Bind, rebind: interfaces.Rebind): void => {
    bind(ApplicationShellWithAppBar).toSelf().inSingletonScope();
    bind(KeybindingContribution).toService(ApplicationShellWithAppBar);
    rebind(ApplicationShell).toService(ApplicationShellWithAppBar);
};
