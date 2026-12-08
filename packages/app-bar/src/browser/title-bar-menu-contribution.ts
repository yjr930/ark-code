import type { TitleBarMenuRegistry } from './title-bar-menu-registry';

/**
 * Contribution that adds menus to the title row.
 *
 * A contribution receives the title bar menu registry. It registers either a global menu, which every app shows
 * before its own menus, or a menu of one app. The assembly of the row reads the registry, so a new global entry only
 * needs one more contribution.
 */
export const TitleBarMenuContribution = Symbol('TitleBarMenuContribution');

export interface TitleBarMenuContribution {
    registerTitleBarMenus(registry: TitleBarMenuRegistry): void;
}

/** Presentation options of a menu that a contribution adds to a band of the title row. */
export interface TitleBarMenuOptions {
    /** Position of the menu inside its band; menus are sorted in ascending order of this string. */
    readonly order?: string;
    /** Visibility expression of the menu. */
    readonly when?: string;
    /** Icon class of the menu. */
    readonly icon?: string;
}
