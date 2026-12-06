import { bindRootContributionProvider, commandServicePath, CommandRegistry } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging/ws-connection-provider';
import { MenuContribution } from '@theia/core/lib/common/menu';
import { ContainerModule, interfaces } from '@theia/core/shared/inversify';
import { BrowserMainMenuFactory } from '@theia/core/lib/browser/menu/browser-menu-plugin';
import { AppBarWidget, AppBarWidgetFactory } from './app-bar-widget';
import { AppContribution } from './app-bar-contribution';
import { bindAppBarApplicationShell } from './application-shell-with-app-bar';
import { AppBarService } from './app-bar-service';
import { AppHostWidget } from './app-host-widget';
import { AppVersionContribution } from './app-version-contribution';
import { AppLayoutContribution } from './app-layout-contribution';
import { EditorModeCommandRegistry } from './editor-mode-command-registry';
import { EditorModeMenuBarFactory } from './editor-mode-menu-bar-factory';
import { RemoteConnectContribution } from './remote-connect-contribution';
import { RemoteSshConfigContribution } from './remote-ssh-config-contribution';
import { WorkbenchModeService } from './workbench-mode-service';
import '../../src/browser/style/app-bar.css';

export default new ContainerModule((
    bind: interfaces.Bind,
    unbind: interfaces.Unbind,
    isBound: interfaces.IsBound,
    rebind: interfaces.Rebind,
) => {
    bind(AppBarWidget).toSelf().inSingletonScope();
    bind(AppBarWidgetFactory).toFactory(({ container }) => (): AppBarWidget => container.get(AppBarWidget));
    bind(AppBarService).toSelf().inSingletonScope();
    bind(AppHostWidget).toSelf().inSingletonScope();
    bind(AppLayoutContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AppLayoutContribution);
    bind(WorkbenchModeService).toSelf().inSingletonScope();
    bind(RemoteConnectContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(RemoteConnectContribution);
    bind(MenuContribution).toService(RemoteConnectContribution);
    bind(RemoteSshConfigContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(RemoteSshConfigContribution);
    bind(MenuContribution).toService(RemoteSshConfigContribution);
    bind(AppVersionContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AppVersionContribution);
    bindRootContributionProvider(bind, AppContribution);

    // Menus, the command palette and keybindings read visibility from the command registry.
    bind(EditorModeCommandRegistry).toSelf().inSingletonScope().onActivation(({ container }, registry) => {
        WebSocketConnectionProvider.createHandler(container, commandServicePath, registry);
        return registry;
    });
    rebind(CommandRegistry).toService(EditorModeCommandRegistry);

    rebind(BrowserMainMenuFactory).toService(EditorModeMenuBarFactory);
    bind(EditorModeMenuBarFactory).toSelf().inSingletonScope();

    bindAppBarApplicationShell(bind, rebind);
});
