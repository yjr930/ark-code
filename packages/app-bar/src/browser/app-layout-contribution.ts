import { DisposableCollection } from '@theia/core';
import { FrontendApplication, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { MenuBarWidget } from '@theia/core/lib/browser/menu/browser-menu-plugin';
import { MenuModelRegistry } from '@theia/core/lib/common/menu';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShellWithAppBar } from './application-shell-with-app-bar';
import { AppBarService } from './app-bar-service';
import { TitleBarMenuBarFactory } from './title-bar-menu-bar-factory';

/**
 * Installs the menu bar of the title row and rebuilds it when the current app or the menu model changes.
 *
 * The bands of the bar follow the current app, so a switch to another app replaces the bar. A rebuild is postponed to
 * the next task, because the menu model changes once per registered menu during startup and the bar of a closed menu
 * is the one that has to be replaced.
 */
@injectable()
export class AppLayoutContribution implements FrontendApplicationContribution {
    @inject(ApplicationShellWithAppBar)
    protected readonly shell: ApplicationShellWithAppBar;

    @inject(TitleBarMenuBarFactory)
    protected readonly menuFactory: TitleBarMenuBarFactory;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(MenuModelRegistry)
    protected readonly menuModel: MenuModelRegistry;

    protected menuBar: MenuBarWidget | undefined;
    protected readonly toDispose = new DisposableCollection();
    protected rebuildScheduled = false;

    onDidInitializeLayout(_app: FrontendApplication): void {
        // The bands are read while the menus are created, so the first bar is built after the view visibility is set.
        window.setTimeout(() => {
            this.installMenuBar();
            // The saved layout re-expands the panels, so the Editor layout is applied again.
            this.shell.refreshEditorLayout();
        }, 0);
        this.toDispose.push(this.appBarService.onDidChangeCurrentApp(() => this.scheduleRebuild()));
        this.toDispose.push(this.menuModel.onDidChange(() => this.scheduleRebuild()));
    }

    onStop(): void {
        this.toDispose.dispose();
    }

    /** Builds the bar of the current app and puts it into the title row. */
    protected installMenuBar(): void {
        // The stock menu bar stays in the top panel, where it would overlap the title row.
        for (const widget of [...this.shell.topPanel.widgets]) {
            if (widget instanceof MenuBarWidget) {
                widget.parent = null;
            }
        }
        const titleRow = this.shell.getTitleRow();
        const previous = this.menuBar;
        const menuBar = this.menuFactory.createMenuBar();
        titleRow.addWidget(menuBar);
        if (previous) {
            // An open popup is attached to the document on its own, so the menus are cleared before the bar is disposed.
            previous.clearMenus();
            previous.dispose();
        }
        this.menuBar = menuBar;
    }

    protected scheduleRebuild(): void {
        if (this.rebuildScheduled) {
            return;
        }
        this.rebuildScheduled = true;
        window.setTimeout(() => {
            this.rebuildScheduled = false;
            this.installMenuBar();
        }, 0);
    }
}
