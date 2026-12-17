import type { FrontendApplicationConfig } from '@theia/application-package/lib/application-props';
import { injectable } from '@theia/core/shared/inversify';
import { app, BrowserWindow } from '@theia/electron/shared/electron';
import { ArkMainApplication } from './ark-main-application';
import { getWindowsTaskbarIdentity, syncWindowsTaskbarShortcut } from './windows-taskbar';

/** Keep the Windows process, its windows and the Start Menu shortcut under the same AppID. */
@injectable()
export class WindowsMainApplication extends ArkMainApplication {
    private readonly taskbar = getWindowsTaskbarIdentity();

    public override start(config: FrontendApplicationConfig): Promise<void> {
        // Register before Theia schedules its early window on the same ready promise.
        void app.whenReady().then(() => syncWindowsTaskbarShortcut(this.taskbar));
        return super.start({
            ...config,
            electron: { ...config.electron, appUserModelId: this.taskbar.appId },
        });
    }

    public override async createWindow(options?: Parameters<ArkMainApplication['createWindow']>[0]): Promise<BrowserWindow> {
        const win = await super.createWindow(options);
        const { appId, iconPath, relaunchCommand } = this.taskbar;
        try {
            win.setAppDetails({
                appId,
                appIconPath: iconPath,
                appIconIndex: 0,
                relaunchCommand,
                relaunchDisplayName: this.config.applicationName,
            });
        } catch (error) {
            console.warn('[taskbar] Failed to set window app details', error);
        }
        return win;
    }
}
