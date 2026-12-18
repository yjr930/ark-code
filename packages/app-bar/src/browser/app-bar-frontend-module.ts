import { bindRootContributionProvider, commandServicePath, CommandContribution, CommandRegistry } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging/ws-connection-provider';
import { MenuContribution } from '@theia/core/lib/common/menu';
import { ContainerModule, injectable, interfaces } from '@theia/core/shared/inversify';
import { BrowserMainMenuFactory } from '@theia/core/lib/browser/menu/browser-menu-plugin';
import { GettingStartedWidget } from '@theia/getting-started/lib/browser/getting-started-widget';
import { TerminalFrontendContribution } from '@theia/terminal/lib/browser/terminal-frontend-contribution';
import { AppBarWidget, AppBarWidgetFactory } from './app-bar-widget';
import { ArkAboutTabContribution } from './ark-about-tab';
import { AppContribution } from './app-bar-contribution';
import { bindAppBarApplicationShell } from './application-shell-with-app-bar';
import { AppBarService } from './app-bar-service';
import { AppHostWidget } from './app-host-widget';
import { NavigationHistoryContribution } from './navigation-history-contribution';
import { NavigationHistoryService } from './navigation-history-service';
import { AppVersionContribution } from './app-version-contribution';
import { ArkStatusBarContribution } from './ark-status-bar-contribution';
import { AppLayoutContribution } from './app-layout-contribution';
import { ArkGettingStartedWidget } from './ark-getting-started-widget';
import { ArkGlobalMenusContribution } from './ark-global-menus-contribution';
import { bindDirectoryWorkspace } from './directory-workspace-service';
import { EditorModeCommandRegistry } from './editor-mode-command-registry';
import { FileRevealService } from './file-reveal-service';
import { IdeUpdateService, IdeUpdateServiceToken, ideUpdateServicePath } from '../common/ide-update-api';
import { RemoteConnectContribution } from './remote-connect-contribution';
import { RemoteSshConfigContribution } from './remote-ssh-config-contribution';
import { TitleBarMenuBarFactory } from './title-bar-menu-bar-factory';
import { TitleBarMenuContribution } from './title-bar-menu-contribution';
import { TitleBarMenuRegistry } from './title-bar-menu-registry';
import { WorkbenchModeService } from './workbench-mode-service';
import { WorkspaceIcons } from './workspace-icons';
import { WorkspaceRailContribution } from './workspace-rail-contribution';
import '../../src/browser/style/app-bar.css';
import '../../src/browser/style/settings-page.css';

@injectable()
class ArkTerminalFrontendContribution extends TerminalFrontendContribution {
    override async initializeLayout(): Promise<void> {
        // Ark Code hides the bottom panel and starts its Terminal app through agent-service.
    }
}

export default new ContainerModule((
    bind: interfaces.Bind,
    unbind: interfaces.Unbind,
    isBound: interfaces.IsBound,
    rebind: interfaces.Rebind,
) => {
    bindDirectoryWorkspace(bind, rebind);
    rebind(GettingStartedWidget).to(ArkGettingStartedWidget);
    rebind(TerminalFrontendContribution).to(ArkTerminalFrontendContribution).inSingletonScope();
    bind(WorkspaceIcons).toSelf().inSingletonScope();
    bind(WorkspaceRailContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(WorkspaceRailContribution);
    bind(CommandContribution).toService(WorkspaceRailContribution);
    bind(MenuContribution).toService(WorkspaceRailContribution);

    bind(AppBarWidget).toSelf().inSingletonScope();
    bind(AppBarWidgetFactory).toFactory(({ container }) => (): AppBarWidget => container.get(AppBarWidget));
    bind(AppBarService).toSelf().inSingletonScope();
    bind(NavigationHistoryService).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(NavigationHistoryService);
    bind(NavigationHistoryContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(NavigationHistoryContribution);
    bind(CommandContribution).toService(NavigationHistoryContribution);
    bind(AppHostWidget).toSelf().inSingletonScope();
    bind(AppLayoutContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AppLayoutContribution);
    bind(WorkbenchModeService).toSelf().inSingletonScope();
    bind(FileRevealService).toSelf().inSingletonScope();
    bind(RemoteConnectContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(RemoteConnectContribution);
    bind(RemoteSshConfigContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(RemoteSshConfigContribution);
    bind(AppVersionContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AppVersionContribution);
    bind(ArkStatusBarContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(ArkStatusBarContribution);
    bindRootContributionProvider(bind, AppContribution);

    // The title row reads its menus from this registry, and the registry receives every title bar menu contribution.
    bind(TitleBarMenuRegistry).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(TitleBarMenuRegistry);
    bindRootContributionProvider(bind, TitleBarMenuContribution);
    bindRootContributionProvider(bind, ArkAboutTabContribution);
    bind(ArkGlobalMenusContribution).toSelf().inSingletonScope();
    bind(TitleBarMenuContribution).toService(ArkGlobalMenusContribution);
    bind(CommandContribution).toService(ArkGlobalMenusContribution);

    bind(IdeUpdateServiceToken).toDynamicValue(context => WebSocketConnectionProvider.createProxy<IdeUpdateService>(
        context.container,
        ideUpdateServicePath
    )).inSingletonScope();

    // Menus, the command palette and keybindings read visibility from the command registry.
    bind(EditorModeCommandRegistry).toSelf().inSingletonScope().onActivation(({ container }, registry) => {
        WebSocketConnectionProvider.createHandler(container, commandServicePath, registry);
        return registry;
    });
    rebind(CommandRegistry).toService(EditorModeCommandRegistry);

    bind(TitleBarMenuBarFactory).toSelf().inSingletonScope();
    rebind(BrowserMainMenuFactory).toService(TitleBarMenuBarFactory);

    bindAppBarApplicationShell(bind, rebind);
});
