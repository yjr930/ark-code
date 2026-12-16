import { CompoundMenuNode, MenuPath } from '@theia/core/lib/common/menu';
import { ContextMatcher } from '@theia/core/lib/browser/context-key-service';
import { BrowserMenuOptions, DynamicMenuWidget, MenuServices } from '@theia/core/lib/browser/menu/browser-menu-plugin';
import { Message } from '@theia/core/shared/@lumino/messaging';

/**
 * Menu of the title row that leaves the press on its own active title to the menu bar.
 *
 * `DynamicMenuWidget` listens to `pointerdown` on the document while the popup is attached and closes the popup for
 * every press outside the popup. A press on the title in the menu bar is outside the popup, so the popup closes
 * already during `pointerdown`. The menu bar listens to `mousedown`, toggles the menu of the pressed title and reads
 * its own child menu: it closes the child menu when one is open, otherwise it opens the menu of the pressed title.
 * Because `pointerdown` runs before `mousedown`, the closed popup left the menu bar without a child menu, and the
 * menu bar opened the same menu again. A second click on the title of an open menu therefore never closed it.
 *
 * This menu keeps the popup open for a press on the active title, so the following `mousedown` reaches a menu bar
 * that still holds this menu as its child menu and closes it. Do not remove the check in `handlePointerDown` without
 * replacing the close of the popup on the title press by another mechanism.
 */
export class TitleBarDynamicMenuWidget extends DynamicMenuWidget {
    constructor(
        effectiveMenuPath: MenuPath,
        menu: CompoundMenuNode,
        options: BrowserMenuOptions,
        contextMatcher: ContextMatcher,
        services: MenuServices,
        args?: unknown[]
    ) {
        super(effectiveMenuPath, menu, options, contextMatcher, services, args);
    }

    /**
     * Marks the popup as a menu of the title row. The menu bar adds `lm-MenuBar-menu` to a menu when it adopts it, and
     * a submenu reaches this hook with the same root menu. A context menu has no menu bar in its ancestry, so context
     * menus keep their own style.
     */
    protected override onAfterAttach(msg: Message): void {
        if (this.rootMenu.hasClass('lm-MenuBar-menu')) {
            this.addClass('arkcode-title-menu');
        }
        super.onAfterAttach(msg);
    }

    /**
     * Leaves the press on the active title of the menu bar to the menu bar, which toggles the menu off.
     *
     * The check applies to the menus of a menu bar only (`lm-MenuBar-menu`), so context menus still close on the
     * first press. Every other press keeps the behaviour of the base class: a press outside the popup closes it, and
     * a press on another title closes it as well, after which `mousedown` opens the menu of that title.
     */
    override handlePointerDown(event: PointerEvent): void {
        const activeTitle = event.target instanceof Element
            ? event.target.closest('.lm-MenuBar-item.lm-mod-active')
            : undefined;
        if (activeTitle && this.hasClass('lm-MenuBar-menu')) {
            return;
        }
        super.handlePointerDown(event);
    }
}
