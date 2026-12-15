import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { ContainerModule } from '@theia/core/shared/inversify';
import { MacTitleBarMainApplication } from './mac-title-bar-main-application';
import { NavigationCommandMainContribution } from './navigation-command-main-contribution';
import { RecentWorkspacesDockMenu } from './recent-workspaces-dock-menu';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(NavigationCommandMainContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(NavigationCommandMainContribution);
    // Windows and Linux keep the Theia custom title bar; only macOS needs the hidden native title bar.
    if (process.platform === 'darwin') {
        bind(MacTitleBarMainApplication).toSelf().inSingletonScope();
        rebind(ElectronMainApplication).toService(MacTitleBarMainApplication);
        bind(RecentWorkspacesDockMenu).toSelf().inSingletonScope();
        bind(ElectronMainApplicationContribution).toService(RecentWorkspacesDockMenu);
    }
});
