import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common';
import { Widget } from '@theia/core/lib/browser';
import { TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { TabBarToolbarItem } from '@theia/core/lib/browser/shell/tab-bar-toolbar/tab-toolbar-item';

/**
 * Packages implement this contribution to hide existing tab bar toolbar items for specific widgets.
 */
export const TabBarToolbarItemFilter = Symbol('TabBarToolbarItemFilter');

export interface TabBarToolbarItemFilter {
    accept(item: TabBarToolbarItem, widget: Widget): boolean;
}

/**
 * A tab bar toolbar registry whose visible items are filtered by the registered {@link TabBarToolbarItemFilter} contributions.
 */
@injectable()
export class ArkTabBarToolbarRegistry extends TabBarToolbarRegistry {

    @inject(ContributionProvider) @named(TabBarToolbarItemFilter)
    protected readonly itemFilters: ContributionProvider<TabBarToolbarItemFilter>;

    override visibleItems(widget: Widget): Array<TabBarToolbarItem> {
        const items = super.visibleItems(widget);
        const filters = this.itemFilters.getContributions();
        if (filters.length === 0) {
            return items;
        }
        return items.filter(item => filters.every(filter => filter.accept(item, widget)));
    }
}
