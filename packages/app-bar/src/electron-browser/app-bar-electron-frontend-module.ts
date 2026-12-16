import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { ElectronMainMenuFactory } from '@theia/core/lib/electron-browser/menu/electron-main-menu-factory';
import { ElectronMenuContribution } from '@theia/core/lib/electron-browser/menu/electron-menu-contribution';
import { ContainerModule } from '@theia/core/shared/inversify';
import { AppBarElectronMenuContribution } from './app-bar-electron-menu-contribution';
import { ArkElectronMainMenuFactory } from './ark-electron-main-menu-factory';
import { WorkspaceWindowService } from './workspace-window-service';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(AppBarElectronMenuContribution).toSelf().inSingletonScope();
    rebind(ElectronMenuContribution).toService(AppBarElectronMenuContribution);
    bind(ArkElectronMainMenuFactory).toSelf().inSingletonScope();
    rebind(ElectronMainMenuFactory).toService(ArkElectronMainMenuFactory);
    rebind(WindowService).to(WorkspaceWindowService).inSingletonScope();
});
