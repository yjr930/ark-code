import { DEFAULT_WINDOW_HASH, WindowSearchParams } from '@theia/core/lib/common/window';
import { ElectronMainApplication, ElectronMainCommandOptions } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaBrowserWindowOptions } from '@theia/core/lib/electron-main/theia-electron-window';
import { injectable } from '@theia/core/shared/inversify';
import { BrowserWindow } from '@theia/electron/shared/electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Positional argument that opens an empty window without restoring the recent workspace. */
export const NEW_WINDOW_ARGUMENT = '!empty';

/**
 * Main application shared by the Ark Code desktop platforms.
 *
 * New windows reuse the bounds of the last window, and the new window argument opens an empty window
 * through the same path so a jump list task keeps the empty window behavior.
 */
@injectable()
export class ArkMainApplication extends ElectronMainApplication {
    /**
     * Adds the Ark Code window icon when the launcher copied the icon resource next to the Electron
     * runtime. Windows reads the ico file and the other platforms read the png file.
     */
    protected override getDefaultOptions(): TheiaBrowserWindowOptions {
        const options = super.getDefaultOptions();
        const iconName = process.platform === 'win32' ? 'arkcode-ide.ico' : 'arkcode-ide.png';
        const iconPath = join(process.resourcesPath, iconName);
        if (existsSync(iconPath)) {
            options.icon = iconPath;
        }
        return options;
    }

    public override async openDefaultWindow(params?: WindowSearchParams): Promise<BrowserWindow> {
        const options = await this.getLastWindowOptions();
        const [uri, electronWindow] = await Promise.all([this.createWindowUri(params), this.reuseOrCreateWindow(options)]);
        electronWindow.loadURL(uri.withFragment(DEFAULT_WINDOW_HASH).toString(true));
        return electronWindow;
    }

    protected override async handleMainCommand(options: ElectronMainCommandOptions): Promise<void> {
        if (options.file === NEW_WINDOW_ARGUMENT) {
            await this.openDefaultWindow();
            return;
        }
        await super.handleMainCommand(options);
    }
}
