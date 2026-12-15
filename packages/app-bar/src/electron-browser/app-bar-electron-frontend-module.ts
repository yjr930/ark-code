import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { ElectronMenuContribution } from '@theia/core/lib/electron-browser/menu/electron-menu-contribution';
import { ContainerModule } from '@theia/core/shared/inversify';
import { AppBarElectronMenuContribution } from './app-bar-electron-menu-contribution';
import { WorkspaceWindowService } from './workspace-window-service';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(AppBarElectronMenuContribution).toSelf().inSingletonScope();
    rebind(ElectronMenuContribution).toService(AppBarElectronMenuContribution);
    rebind(WindowService).to(WorkspaceWindowService).inSingletonScope();
});
