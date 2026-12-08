import { ApplicationShell, Layout, TheiaSplitPanel, ViewContainer } from '@theia/core/lib/browser';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { Panel, Widget } from '@theia/core/shared/@lumino/widgets';
import { inject, injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import { AppBarWidget, AppBarWidgetFactory } from './app-bar-widget';
import { AppBarService } from './app-bar-service';
import { AppContribution } from './app-bar-contribution';
import { AppHostWidget } from './app-host-widget';
import { WorkbenchModeService } from './workbench-mode-service';

/** Left view container opened when the Editor has no usable active view. */
const EDITOR_DEFAULT_LEFT_VIEW = 'explorer-view-container';

@injectable()
export class ApplicationShellWithAppBar extends ApplicationShell {
    @inject(AppBarWidgetFactory)
    protected readonly appBarFactory: AppBarWidgetFactory;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(AppHostWidget)
    protected readonly appHostWidget: AppHostWidget;

    @inject(WorkbenchModeService)
    protected readonly workbenchMode: WorkbenchModeService;

    protected appBar: AppBarWidget;
    protected panelForSideAreas: TheiaSplitPanel;
    protected editorMenuPanel: Panel;
    /** View containers that are already watched for plugin view parts. */
    protected readonly watchedViewContainers = new Set<ViewContainer>();
    /** Guards the part removal against the change event that the removal itself fires. */
    protected removingViewParts = false;

    @postConstruct()
    protected override init(): void {
        this.appBar = this.appBarFactory();
        this.appBar.id = AppBarWidget.ID;
        this.editorMenuPanel = new Panel();
        this.editorMenuPanel.id = 'arkcode-editor-menu-panel';
        this.editorMenuPanel.addClass('arkcode-editor-menu-panel');
        super.init();
        // The app host sits in the root box layout and the shell does not track it on its own. Without this call the
        // previously tracked widget stays current, so the command handlers of that widget (for example paste on the
        // Explorer) consume key strokes meant for the app content.
        this.track(this.appHostWidget);
        this.topPanel.addWidget(this.appBar);
        this.leftPanelHandler.dockPanel.widgetAdded.connect((_, widget) => this.onLeftViewAdded(widget));
        this.leftPanelHandler.tabBar.currentChanged.connect(() => this.ensureLeftView());
        this.rightPanelHandler.dockPanel.widgetAdded.connect((_, widget) => this.onRightViewAdded(widget));
        this.updateAppAreaVisibility(this.appBarService.currentApp);
        this.appBarService.onDidChangeCurrentApp(app => this.updateAppAreaVisibility(app));
        this.appBar.update();
        this.appHostWidget.update();
    }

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

        return this.createBoxLayout(
            [this.topPanel, this.editorMenuPanel, this.appHostWidget, panelForSideAreas, this.statusBar],
            [0, 0, 1, 1, 0],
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

    protected updateAppAreaVisibility(app: AppContribution | undefined): void {
        const showOriginalShell = !app || app.area === 'shell';
        this.editorMenuPanel.setHidden(!showOriginalShell);
        this.appHostWidget.setHidden(showOriginalShell);
        this.panelForSideAreas.setHidden(!showOriginalShell);
        this.applyEditorLayout();
        if (showOriginalShell || !this.isAttached) {
            return;
        }
        // The visibility changes and the Editor layout run first, because the app host is displayed only after them.
        // `init` calls this method before the shell is attached, so no activation happens while the widget is missing in the DOM.
        void this.activateWidget(AppHostWidget.ID);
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

    protected onLeftViewAdded(widget: Widget): void {
        if (!this.workbenchMode.isLeftViewAllowed(widget.id)) {
            // Plugins contribute extra views such as NPM Scripts and Timeline; the Editor keeps two views.
            window.setTimeout(() => {
                if (!this.workbenchMode.isLeftViewAllowed(widget.id)) {
                    widget.parent = null;
                }
            }, 0);
            return;
        }
        this.watchViewParts(widget);
        this.ensureLeftView();
    }

    /**
     * Keeps plugin view parts out of a left view container.
     *
     * The plugin host adds its views as parts of the containers it hooks into, and it does that after the container
     * itself exists: both the layout restore and `PluginViewRegistry` call `addWidget` later. The addition is refused
     * here, so no part, no DOM node, no toggle command and no menu entry for a plugin view is ever created.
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
            return addWidget(toAdd, options, originalContainerId, originalContainerTitle);
        };
        const toDispose = widget.onDidChangeTrackableWidgets(() => this.removeViewParts(widget));
        widget.disposed.connect(() => {
            toDispose.dispose();
            this.watchedViewContainers.delete(widget);
        });
        this.removeViewParts(widget);
    }

    /**
     * Removes plugin view parts that a container already holds when it starts to be watched.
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
    refreshEditorLayout(): void {
        this.applyEditorLayout();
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

    getEditorMenuPanel(): Panel {
        return this.editorMenuPanel;
    }

    /**
     * The app host is tracked and activatable, so the shell would persist it as the active widget. The next start
     * restores that id before the app bar selects a full-area app, so the app host id is dropped from the layout data.
     */
    getLayoutData(): ApplicationShell.LayoutData {
        const data = super.getLayoutData();
        if (data.activeWidgetId === AppHostWidget.ID) {
            data.activeWidgetId = undefined;
        }
        return data;
    }
}

export const bindAppBarApplicationShell = (bind: interfaces.Bind, rebind: interfaces.Rebind): void => {
    bind(ApplicationShellWithAppBar).toSelf().inSingletonScope();
    rebind(ApplicationShell).toService(ApplicationShellWithAppBar);
};
