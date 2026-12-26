import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaElectronWindow } from '@theia/core/lib/electron-main/theia-electron-window';
import { ContainerModule } from '@theia/core/shared/inversify';
import { ClipboardContribution } from './clipboard-contribution';
import { IdeMetricsContribution } from './ide-metrics-contribution';
import { LightRemoteContribution } from './light-remote-contribution';
import { MacTitleBarMainApplication } from './mac-title-bar-main-application';
import { NavigationCommandMainContribution } from './navigation-command-main-contribution';
import { RecentWorkspacesDockMenu } from './recent-workspaces-dock-menu';
import { WindowsJumpListContribution } from './windows-jump-list';
import { WindowsMainApplication } from './windows-main-application';
import { WorkspaceElectronWindow } from './workspace-electron-window';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    rebind(TheiaElectronWindow).to(WorkspaceElectronWindow).inTransientScope();
    bind(NavigationCommandMainContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(NavigationCommandMainContribution);
    bind(IdeMetricsContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(IdeMetricsContribution);
    bind(LightRemoteContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(LightRemoteContribution);
    bind(ClipboardContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(ClipboardContribution);
    // Windows and Linux keep the Theia custom title bar; only macOS needs the hidden native title bar.
    if (process.platform === 'darwin') {
        bind(MacTitleBarMainApplication).toSelf().inSingletonScope();
        rebind(ElectronMainApplication).toService(MacTitleBarMainApplication);
        bind(RecentWorkspacesDockMenu).toSelf().inSingletonScope();
        bind(ElectronMainApplicationContribution).toService(RecentWorkspacesDockMenu);
    }
    if (process.platform === 'win32') {
        bind(WindowsMainApplication).toSelf().inSingletonScope();
        rebind(ElectronMainApplication).toService(WindowsMainApplication);
        bind(WindowsJumpListContribution).toSelf().inSingletonScope();
        bind(ElectronMainApplicationContribution).toService(WindowsJumpListContribution);
    }
});
