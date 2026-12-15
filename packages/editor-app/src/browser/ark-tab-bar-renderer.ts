import { TabBarRenderer, SideBarRenderData } from '@theia/core/lib/browser/shell/tab-bars';
import { VirtualElement, h } from '@theia/core/shared/@lumino/virtualdom';
import { interfaces } from '@theia/core/shared/inversify';
import { TabIconActionService } from './tab-icon-action';
import { ContextMenuRenderer } from '@theia/core/lib/browser/context-menu-renderer';
import { TabBarDecoratorService } from '@theia/core/lib/browser/shell/tab-bar-decorator';
import { IconThemeService } from '@theia/core/lib/browser/icon-theme-service';
import { SelectionService } from '@theia/core/lib/common/selection-service';
import { CommandService } from '@theia/core/lib/common/command';
import { CorePreferences } from '@theia/core/lib/common/core-preferences';
import { HoverService } from '@theia/core/lib/browser/hover-service';
import { ContextKeyService } from '@theia/core/lib/browser/context-key-service';

/**
 * A tab bar renderer that wraps a tab icon in a clickable element when the widget has a tab icon action.
 */
export class ArkTabBarRenderer extends TabBarRenderer {

    constructor(
        protected readonly contextMenuRenderer: ContextMenuRenderer | undefined,
        protected readonly decoratorService: TabBarDecoratorService | undefined,
        protected readonly iconThemeService: IconThemeService | undefined,
        protected readonly selectionService: SelectionService | undefined,
        protected readonly commandService: CommandService | undefined,
        protected readonly corePreferences: CorePreferences | undefined,
        protected readonly hoverService: HoverService | undefined,
        protected readonly contextKeyService: ContextKeyService | undefined,
        protected readonly tabIconActions: TabIconActionService
    ) {
        super(contextMenuRenderer, decoratorService, iconThemeService,
            selectionService, commandService, corePreferences, hoverService, contextKeyService);
    }

    override renderIcon(data: SideBarRenderData, isInSidePanel?: boolean): VirtualElement {
        const icon = super.renderIcon(data, isInSidePanel);
        const action = this.tabIconActions.resolve(data.title.owner);
        if (!action) {
            return icon;
        }
        return h.span({
            className: 'arkcode-tab-icon-action',
            title: action.tooltip,
            role: 'button',
            onclick: event => {
                event.preventDefault();
                event.stopPropagation();
                action.execute(data.title.owner);
            },
            onkeydown: event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    event.stopPropagation();
                    action.execute(data.title.owner);
                }
            }
        }, icon);
    }
}

export function createArkTabBarRenderer(container: interfaces.Container): ArkTabBarRenderer {
    const contextMenuRenderer = container.get(ContextMenuRenderer);
    const tabBarDecoratorService = container.get(TabBarDecoratorService);
    const iconThemeService = container.get(IconThemeService);
    const selectionService = container.get(SelectionService);
    const commandService = container.get<CommandService>(CommandService);
    const corePreferences = container.get<CorePreferences>(CorePreferences);
    const hoverService = container.get(HoverService);
    const contextKeyService: ContextKeyService = container.get(ContextKeyService);
    const tabIconActions = container.get<TabIconActionService>(TabIconActionService);
    return new ArkTabBarRenderer(contextMenuRenderer, tabBarDecoratorService, iconThemeService,
        selectionService, commandService, corePreferences, hoverService, contextKeyService, tabIconActions);
}
