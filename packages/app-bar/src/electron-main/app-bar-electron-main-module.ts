import { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { ContainerModule } from '@theia/core/shared/inversify';
import { MacTitleBarMainApplication } from './mac-title-bar-main-application';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    // Windows and Linux keep the Theia custom title bar; only macOS needs the hidden native title bar.
    if (process.platform === 'darwin') {
        bind(MacTitleBarMainApplication).toSelf().inSingletonScope();
        rebind(ElectronMainApplication).toService(MacTitleBarMainApplication);
    }
});
