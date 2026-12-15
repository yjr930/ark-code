import { Widget } from '@theia/core/lib/browser';
import { ContributionProvider } from '@theia/core/lib/common';
import { inject, injectable, named } from '@theia/core/shared/inversify';

/**
 * An action attached to a widget's tab icon.
 */
export interface TabIconAction {
    tooltip: string;
    execute(widget: Widget): void;
}

/**
 * Packages implement this contribution to declare the tab icon action of the widgets they own.
 */
export const TabIconActionContribution = Symbol('TabIconActionContribution');

export interface TabIconActionContribution {
    readonly id: string;
    resolve(widget: Widget): TabIconAction | undefined;
}

export const TabIconActionService = Symbol('TabIconActionService');

export interface TabIconActionService {
    resolve(widget: Widget): TabIconAction | undefined;
}

@injectable()
export class TabIconActionServiceImpl implements TabIconActionService {

    @inject(ContributionProvider) @named(TabIconActionContribution)
    protected readonly contributions: ContributionProvider<TabIconActionContribution>;

    resolve(widget: Widget): TabIconAction | undefined {
        for (const contribution of this.contributions.getContributions()) {
            const action = contribution.resolve(widget);
            if (action) {
                return action;
            }
        }
        return undefined;
    }
}
