import { ContributionProvider, Disposable } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { MenuAction, MenuModelRegistry, MenuPath } from '@theia/core/lib/common/menu';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { TitleBarMenuContribution, TitleBarMenuOptions } from './title-bar-menu-contribution';

/** Root of every menu path that the title row uses. */
export const TITLE_BAR_MENU_ROOT: MenuPath = ['arkcode-title-bar'];

/** Path of the band that holds the global menus; the band comes before every app menu. */
export const TITLE_BAR_GLOBAL_BAND: MenuPath = [...TITLE_BAR_MENU_ROOT, 'global'];

/** Path prefix of the bands that hold the menus of the apps. */
export const TITLE_BAR_APP_BANDS: MenuPath = [...TITLE_BAR_MENU_ROOT, 'app'];

/** Path of the band that holds the menus of one app. */
export function getTitleBarAppBand(appId: string): MenuPath {
    return [...TITLE_BAR_APP_BANDS, appId];
}

/**
 * Registry of the menus of the title row.
 *
 * The registry wraps the Theia menu model with paths that the title row owns. A contribution names a band and a menu,
 * and the action entries it adds are ordinary Theia `MenuAction`s, so an existing command plugs in with its command
 * id, its order string and its visibility expression. The style and the interaction of the rendered menus stay the
 * Theia menu widgets.
 */
@injectable()
export class TitleBarMenuRegistry implements FrontendApplicationContribution {
    @inject(ContributionProvider) @named(TitleBarMenuContribution)
    protected readonly contributions: ContributionProvider<TitleBarMenuContribution>;

    @inject(MenuModelRegistry)
    protected readonly menus: MenuModelRegistry;

    onStart(): void {
        for (const contribution of this.contributions.getContributions()) {
            contribution.registerTitleBarMenus(this);
        }
    }

    /** Adds a menu to the global band. */
    registerGlobalMenu(id: string, label: string, options?: TitleBarMenuOptions): Disposable {
        return this.registerMenu(TITLE_BAR_GLOBAL_BAND, id, label, options);
    }

    /**
     * Adds an entry to a menu of the global band.
     *
     * The optional group names one block of the menu. The entries that share a group keep the order of their own
     * order strings, and the rendered menu puts a separator between two blocks.
     */
    registerGlobalItem(menuId: string, item: MenuAction, group?: string): Disposable {
        return this.registerItem(TITLE_BAR_GLOBAL_BAND, menuId, item, group);
    }

    /** Adds a menu to the band of the given app. */
    registerAppMenu(appId: string, id: string, label: string, options?: TitleBarMenuOptions): Disposable {
        return this.registerMenu(getTitleBarAppBand(appId), id, label, options);
    }

    /**
     * Adds an entry to a menu of the band of the given app.
     *
     * The optional group names one block of the menu. The entries that share a group keep the order of their own
     * order strings, and the rendered menu puts a separator between two blocks.
     */
    registerAppItem(appId: string, menuId: string, item: MenuAction, group?: string): Disposable {
        return this.registerItem(getTitleBarAppBand(appId), menuId, item, group);
    }

    protected registerMenu(band: MenuPath, id: string, label: string, options?: TitleBarMenuOptions): Disposable {
        return this.menus.registerSubmenu([...band, id], label, {
            sortString: options?.order,
            when: options?.when,
            icon: options?.icon
        });
    }

    /**
     * Adds an entry to a menu, either directly or into the block that the group names. A group becomes one
     * separator-delimited block of the menu, and an entry without a group belongs to the menu itself.
     */
    protected registerItem(band: MenuPath, menuId: string, item: MenuAction, group?: string): Disposable {
        const menuPath = group ? [...band, menuId, group] : [...band, menuId];
        return this.menus.registerMenuAction(menuPath, item);
    }
}
