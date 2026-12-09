import { CommandRegistry as LuminoCommandRegistry } from '@theia/core/shared/@lumino/commands';
import { inject, injectable } from '@theia/core/shared/inversify';
import { CompoundMenuNode, MAIN_MENU_BAR, MenuPath, RenderedMenuNode } from '@theia/core/lib/common/menu';
import { ContextMatcher } from '@theia/core/lib/browser/context-key-service';
import { BrowserMainMenuFactory, BrowserMenuOptions, DynamicMenuWidget, MenuBarWidget } from '@theia/core/lib/browser/menu/browser-menu-plugin';
import { AppBarService } from './app-bar-service';
import { TitleBarDynamicMenuWidget } from './title-bar-dynamic-menu-widget';
import { TITLE_BAR_GLOBAL_BAND, getTitleBarAppBand } from './title-bar-menu-registry';

/**
 * Menu bar factory of the title row.
 *
 * The bar holds three bands in this order: the global band, the Editor band and the band of the current app. The
 * Editor band is the Theia menu bar, which the Editor shows as its File, Edit and other menus; the other apps leave it
 * out and only append their own menus after the global band.
 *
 * Every band is read from the menu model while the bar is built, so a menu without a visible entry is dropped and a
 * menu that a contribution adds later appears after the next rebuild. `AppLayoutContribution` rebuilds the bar when the
 * current app changes or the menu model changes.
 */
@injectable()
export class TitleBarMenuBarFactory extends BrowserMainMenuFactory {
    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    /** Creates the menus of the title row, which close again on a second click on their own title. */
    override createMenuWidget(
        parentPath: MenuPath,
        menu: CompoundMenuNode,
        contextMatcher: ContextMatcher,
        options: BrowserMenuOptions,
        args?: unknown[]
    ): DynamicMenuWidget {
        return new TitleBarDynamicMenuWidget(parentPath, menu, options, contextMatcher, this.services, args);
    }

    protected override fillMenuBar(menuBar: MenuBarWidget): void {
        // The menus of one bar share a command registry, which holds the placeholder commands of the rendered entries.
        const commands = new LuminoCommandRegistry();
        this.addBand(menuBar, TITLE_BAR_GLOBAL_BAND, commands);
        const app = this.appBarService.currentApp;
        if (this.showEditorBand(app?.area)) {
            this.addBand(menuBar, MAIN_MENU_BAR, commands);
        }
        if (app) {
            this.addBand(menuBar, getTitleBarAppBand(app.id), commands);
        }
    }

    /** The Editor workbench is the app that the shell shows in its own panels; it owns the Theia menus. */
    protected showEditorBand(area: string | undefined): boolean {
        return !area || area === 'shell';
    }

    /** Appends the menus of one band in their model order, skipping the menus without a visible entry. */
    protected addBand(menuBar: MenuBarWidget, path: MenuPath, commands: LuminoCommandRegistry): void {
        const band = this.menuProvider.getMenuNode(path);
        if (!band || !CompoundMenuNode.is(band)) {
            return;
        }
        const context = undefined;
        for (const menu of band.children) {
            if (!CompoundMenuNode.is(menu) || !RenderedMenuNode.is(menu)) {
                continue;
            }
            if (menu.isEmpty(path, this.contextKeyService, context)) {
                continue;
            }
            menuBar.addMenu(this.createMenuWidget(path, menu, this.contextKeyService, { commands }));
        }
    }
}
