import { CommandRegistry as LuminoCommandRegistry } from '@theia/core/shared/@lumino/commands';
import { injectable } from '@theia/core/shared/inversify';
import { MAIN_MENU_BAR, CompoundMenuNode, RenderedMenuNode } from '@theia/core/lib/common/menu/menu-types';
import { BrowserMainMenuFactory, MenuBarWidget } from '@theia/core/lib/browser/menu/browser-menu-plugin';

/**
 * Menu bar factory that drops top-level menus without visible entries.
 *
 * The base factory adds every top-level group to the menu bar and relies on the dropdown to filter
 * items, which leaves empty menus such as Run or Terminal in the Editor mode. Groups are checked
 * with the same visibility matcher the dropdown uses, so the menu bar follows the command filters.
 */
@injectable()
export class EditorModeMenuBarFactory extends BrowserMainMenuFactory {
    protected override fillMenuBar(menuBar: MenuBarWidget): void {
        const menuModel = this.menuProvider.getMenuNode(MAIN_MENU_BAR);
        if (!menuModel || !CompoundMenuNode.is(menuModel)) {
            return super.fillMenuBar(menuBar);
        }
        const context = undefined;
        const menuCommandRegistry = new LuminoCommandRegistry();
        for (const menu of menuModel.children) {
            if (!CompoundMenuNode.is(menu) || !RenderedMenuNode.is(menu)) {
                continue;
            }
            if (menu.isEmpty(MAIN_MENU_BAR, this.contextKeyService, context)) {
                continue;
            }
            const menuWidget = this.createMenuWidget(MAIN_MENU_BAR, menu, this.contextKeyService, { commands: menuCommandRegistry });
            menuBar.addMenu(menuWidget);
        }
    }
}
