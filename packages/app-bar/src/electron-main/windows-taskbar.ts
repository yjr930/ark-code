import { app, shell } from '@theia/electron/shared/electron';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export interface WindowsTaskbarIdentity {
    appId: string;
    iconPath: string;
    relaunchCommand: string;
    launcher?: string;
}

function samePath(left: string, right: string): boolean {
    return resolve(left).toLowerCase() === resolve(right).toLowerCase();
}

function installedPrefix(appPath: string): string | undefined {
    const { ARKCODE_IDE_INSTALLED, ARKCODE_IDE_RELEASE, ARKCODE_INSTALL_PREFIX } = process.env;
    if (ARKCODE_IDE_INSTALLED === '1' && ARKCODE_INSTALL_PREFIX && ARKCODE_IDE_RELEASE && samePath(ARKCODE_IDE_RELEASE, appPath)) {
        return ARKCODE_INSTALL_PREFIX;
    }

    // A Jump List task can open <prefix>/releases/ide/<version> directly in Electron.
    const ide = dirname(resolve(appPath));
    const releases = dirname(ide);
    if (basename(ide).toLowerCase() === 'ide' && basename(releases).toLowerCase() === 'releases') {
        return dirname(releases);
    }
}

export function getWindowsTaskbarIdentity(): WindowsTaskbarIdentity {
    const appPath = app.getAppPath();
    const prefix = installedPrefix(appPath);
    const launcher = prefix && join(prefix, 'bin', 'arkcode-ide.exe');
    if (launcher && existsSync(launcher)) {
        return {
            appId: 'ArkCode.IDE',
            iconPath: launcher,
            relaunchCommand: `"${launcher}" launch`,
            launcher,
        };
    }

    const icon = process.resourcesPath && join(process.resourcesPath, 'arkcode-ide.ico');
    return {
        appId: 'ArkCode.IDE.Development',
        iconPath: icon && existsSync(icon) ? icon : process.execPath,
        relaunchCommand: app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${appPath}"`,
    };
}

/** Add the AppID only to the existing Start Menu shortcut owned by this installation. */
export function syncWindowsTaskbarShortcut({ launcher, appId }: WindowsTaskbarIdentity): void {
    if (!launcher) {
        return;
    }
    try {
        const shortcut = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Ark Code.lnk');
        if (!existsSync(shortcut)) {
            return;
        }
        const details = shell.readShortcutLink(shortcut);
        if (!samePath(details.target, launcher) || details.args !== 'launch' || details.appUserModelId) {
            return;
        }
        if (!shell.writeShortcutLink(shortcut, 'update', { ...details, appUserModelId: appId })) {
            console.warn(`[taskbar] Failed to update the AppID in ${shortcut}`);
        }
    } catch (error) {
        console.warn('[taskbar] Failed to sync the Start Menu shortcut', error);
    }
}
