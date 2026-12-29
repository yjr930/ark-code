import { CommandContribution } from '@theia/core';
import { ContextMenuRenderer, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { BrowserContextMenuRenderer } from '@theia/core/lib/browser/menu/browser-context-menu-renderer';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { ElectronMainMenuFactory } from '@theia/core/lib/electron-browser/menu/electron-main-menu-factory';
import { ElectronMenuContribution } from '@theia/core/lib/electron-browser/menu/electron-menu-contribution';
import { ContainerModule } from '@theia/core/shared/inversify';
import { SshRecovery, sshRecoveryPath } from '../common/ssh-recovery';
import { AppBarElectronMenuContribution } from './app-bar-electron-menu-contribution';
import { ArkElectronMainMenuFactory } from './ark-electron-main-menu-factory';
import { RecentSshContribution } from './recent-ssh-contribution';
import { RemoteFailureContribution } from './remote-failure-contribution';
import { RemoteRequestMonitor } from './remote-request-monitor';
import { SshConnectionSource } from './ssh-connection-source';
import { sharedSshRecovery } from './ssh-recovery-preload';
import { SshRecoveryContribution } from './ssh-recovery-contribution';
import { WorkspaceWindowService } from './workspace-window-service';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(AppBarElectronMenuContribution).toSelf().inSingletonScope();
    rebind(ElectronMenuContribution).toService(AppBarElectronMenuContribution);
    bind(ArkElectronMainMenuFactory).toSelf().inSingletonScope();
    rebind(ElectronMainMenuFactory).toService(ArkElectronMainMenuFactory);
    rebind(WindowService).to(WorkspaceWindowService).inSingletonScope();
    bind(CommandContribution).to(RecentSshContribution).inSingletonScope();
    bind(SshConnectionSource).toSelf().inSingletonScope();
    bind(SshRecovery).toDynamicValue(ctx =>
        sharedSshRecovery() ?? ServiceConnectionProvider.createLocalProxy<SshRecovery>(ctx.container, sshRecoveryPath)
    ).inSingletonScope();
    bind(SshRecoveryContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(SshRecoveryContribution);
    bind(RemoteRequestMonitor).toSelf().inSingletonScope();
    bind(RemoteFailureContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(RemoteFailureContribution);
    /*
     * Theia paints every context menu through Electron while the window keeps the native title bar,
     * which puts a system menu into the Explorer, the view title actions and the editor beside the
     * in-page menus of the title row. The browser renderer draws the same menu paths as the `.lm-Menu`
     * panel that the workbench stylesheet paints, so every menu of the app shares one look.
     */
    rebind(ContextMenuRenderer).to(BrowserContextMenuRenderer).inSingletonScope();
});
