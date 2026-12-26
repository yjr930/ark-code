import { bindRootContributionProvider, CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { BadgeService, FrontendApplicationContribution, OpenHandler, WidgetFactory } from '@theia/core/lib/browser';
import { FileNavigatorWidget } from '@theia/navigator/lib/browser';
import { KeybindingContribution } from '@theia/core/lib/browser/keybinding';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { QuickFileSelectService } from '@theia/file-search/lib/browser/quick-file-select-service';
import { EditorApp } from './editor-app';
import { EditorPluginDemand } from './editor-plugin-demand';
import { EditorNavigationHistoryContribution } from './editor-navigation-history-contribution';
import { EditorReferenceContribution } from './editor-reference-contribution';
import { EditorQuickFileSelectService } from './editor-quick-file-select-service';
import { HomeDirectoryService } from './home-directory';
import { ImagePreviewCommandContribution } from './image-preview-command-contribution';
import { ImagePreviewOpenHandler } from './image-preview-open-handler';
import { ImagePreviewWidgetFactory } from './image-preview-widget-factory';
import { QuickInputPasteContribution } from './quick-input-paste-contribution';
import { TabIconActionContribution, TabIconActionService, TabIconActionServiceImpl } from './tab-icon-action';
import { createArkTabBarRenderer } from './ark-tab-bar-renderer';
import { ArkTabBarToolbarRegistry, TabBarToolbarItemFilter } from './ark-tab-bar-toolbar-registry';
import { TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { TabBarRendererFactory } from '@theia/core/lib/browser/shell/tab-bars';
import { WorkspaceDeleteHandler } from '@theia/workspace/lib/browser/workspace-delete-handler';
import { ArkExplorerCommandContribution } from './explorer/explorer-command-contribution';
import { ArkFileNavigatorContribution } from './explorer/ark-file-navigator-contribution';
import { FileNavigatorContribution } from '@theia/navigator/lib/browser/navigator-contribution';
import { ArkWorkspaceDeleteHandler } from './explorer/ark-workspace-delete-handler';
import { FileTreeDecoratorAdapter } from '@theia/filesystem/lib/browser/file-tree';
import { ArkBadgeService } from './ark-badge-service';
import { ArkFileTreeDecoratorAdapter } from './explorer/ark-file-tree-decorator-adapter';
import { createArkFileNavigatorWidget } from './explorer/explorer-container';
import { ExplorerInlineEditService } from './explorer/explorer-inline-edit';
import { SearchInWorkspaceResultTreeWidget } from '@theia/search-in-workspace/lib/browser/search-in-workspace-result-tree-widget';
import { createArkSearchInWorkspaceResultTreeWidget } from './search/ark-search-in-workspace-result-tree-widget';
import { PreferencesWidget } from '@theia/preferences/lib/browser/views/preference-widget';
import { PreferencesEditorWidget } from '@theia/preferences/lib/browser/views/preference-editor-widget';
import { PreferencesTreeWidget } from '@theia/preferences/lib/browser/views/preference-tree-widget';
import { createPreferencesWidgetContainer } from '@theia/preferences/lib/browser/views/preference-widget-bindings';
import { PreferenceOpenHandler } from '@theia/preferences/lib/browser/preference-open-handler';
import {
    ArkPreferencesEditorWidgetStub,
    ArkPreferencesTreeWidgetStub,
    ArkPreferencesWidget
} from './settings/ark-preferences-widget';
import { ArkPreferenceOpenHandler } from './settings/ark-preference-open-handler';
import '../../src/browser/style/image-preview.css';
import '../../src/browser/style/tab-icon-action.css';
import '../../src/browser/style/explorer-inline-edit.css';
import '../../src/browser/style/ark-preferences.css';

export default new ContainerModule((
    bind: interfaces.Bind,
    _unbind: interfaces.Unbind,
    _isBound: interfaces.IsBound,
    rebind: interfaces.Rebind
) => {
    bind(EditorApp).toSelf().inSingletonScope();
    bind(AppContribution).toService(EditorApp);
    bind(FrontendApplicationContribution).to(EditorPluginDemand).inSingletonScope();

    bind(EditorNavigationHistoryContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(EditorNavigationHistoryContribution);

    bind(EditorReferenceContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(EditorReferenceContribution);
    bind(MenuContribution).toService(EditorReferenceContribution);

    bind(HomeDirectoryService).toSelf().inSingletonScope();
    rebind(QuickFileSelectService).to(EditorQuickFileSelectService).inSingletonScope();

    bind(ImagePreviewWidgetFactory).toSelf().inSingletonScope();
    bind(WidgetFactory).toService(ImagePreviewWidgetFactory);

    bind(ImagePreviewOpenHandler).toSelf().inSingletonScope();
    bind(OpenHandler).toService(ImagePreviewOpenHandler);

    bind(ImagePreviewCommandContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(ImagePreviewCommandContribution);

    bind(QuickInputPasteContribution).toSelf().inSingletonScope();
    bind(KeybindingContribution).toService(QuickInputPasteContribution);
    bind(CommandContribution).toService(QuickInputPasteContribution);

    bindRootContributionProvider(bind, TabIconActionContribution);
    bind(TabIconActionService).to(TabIconActionServiceImpl).inSingletonScope();

    bindRootContributionProvider(bind, TabBarToolbarItemFilter);
    rebind(TabBarToolbarRegistry).to(ArkTabBarToolbarRegistry).inSingletonScope();

    bind(ExplorerInlineEditService).toSelf().inSingletonScope();
    rebind(WorkspaceDeleteHandler).to(ArkWorkspaceDeleteHandler).inSingletonScope();
    rebind(FileTreeDecoratorAdapter).to(ArkFileTreeDecoratorAdapter).inSingletonScope();
    rebind(BadgeService).to(ArkBadgeService).inSingletonScope();
    rebind(FileNavigatorContribution).to(ArkFileNavigatorContribution).inSingletonScope();
    bind(ArkExplorerCommandContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(ArkExplorerCommandContribution);
    bind(MenuContribution).toService(ArkExplorerCommandContribution);
    bind(FrontendApplicationContribution).toService(ArkExplorerCommandContribution);
    rebind(FileNavigatorWidget).toDynamicValue(ctx =>
        createArkFileNavigatorWidget(ctx.container, ctx.container.get(ExplorerInlineEditService))
    );
    rebind(SearchInWorkspaceResultTreeWidget).toDynamicValue(ctx =>
        createArkSearchInWorkspaceResultTreeWidget(ctx.container)
    );

    rebind(TabBarRendererFactory).toFactory(({ container }) => () => createArkTabBarRenderer(container));

    rebind(PreferencesWidget).toDynamicValue(({ container }) => {
        const child = createPreferencesWidgetContainer(container);
        child.rebind(PreferencesEditorWidget).to(ArkPreferencesEditorWidgetStub).inSingletonScope();
        child.rebind(PreferencesTreeWidget).to(ArkPreferencesTreeWidgetStub).inSingletonScope();
        child.rebind(PreferencesWidget).to(ArkPreferencesWidget).inSingletonScope();
        return child.get(PreferencesWidget);
    }).inSingletonScope();
    rebind(PreferenceOpenHandler).to(ArkPreferenceOpenHandler).inSingletonScope();
});
