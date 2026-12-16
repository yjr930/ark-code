import { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaBrowserWindowOptions } from '@theia/core/lib/electron-main/theia-electron-window';
import { injectable } from '@theia/core/shared/inversify';
import { BrowserWindow } from '@theia/electron/shared/electron';
import type { WebContents } from '@theia/electron/shared/electron';
import { WorkspaceElectronWindow } from './workspace-electron-window';

/** Actions the macOS dock menu uses to open workspaces and windows in the running application. */
export interface DockMenuApplication {
    /** Opens the workspace directory in a current window, and falls back to a new window of this process. */
    openWorkspaceInCurrentWindow(workspacePath: string): Promise<BrowserWindow>;
    /** Opens a new window in this process. */
    openNewWindow(): Promise<BrowserWindow>;
}

/** Height of the app bar in pixels; the traffic lights are centered on it. */
const APP_BAR_HEIGHT = 36;
/** Height of the macOS traffic light buttons in pixels. */
const TRAFFIC_LIGHT_SIZE = 12;

/**
 * macOS main application that hides the native title bar of the workbench window.
 *
 * Theia always uses the native frame on macOS and then hides its top panel, which holds the app bar.
 * With a hidden title bar the window keeps the native frame and the traffic lights, the page extends
 * to the top edge, and the app bar takes the place of the title bar as on Windows.
 */
@injectable()
export class MacTitleBarMainApplication extends ElectronMainApplication implements DockMenuApplication {
    /**
     * Opens the workspace directory in the current window through the workspace pages flow.
     * Restores, shows and focuses the window when it still exists, and opens a new window of this process
     * only when no current window is available.
     */
    async openWorkspaceInCurrentWindow(workspacePath: string): Promise<BrowserWindow> {
        const target = this.resolveDockMenuTargetWindow();
        if (!target) {
            return this.openWindowWithWorkspace(workspacePath);
        }
        await target.openWorkspaceDirectory(workspacePath);
        const window = target.window;
        if (!window.isDestroyed()) {
            if (window.isMinimized()) {
                window.restore();
            }
            window.show();
            window.focus();
        }
        return window;
    }

    /** Opens a new window in this process and focuses it. */
    async openNewWindow(): Promise<BrowserWindow> {
        const window = await this.openDefaultWindow();
        window.show();
        window.focus();
        return window;
    }

    /**
     * Finds the window that receives a recent workspace open.
     * The focused window wins when it is alive, and the most recently active window is the fallback.
     */
    protected resolveDockMenuTargetWindow(): WorkspaceElectronWindow | undefined {
        const focused = BrowserWindow.getFocusedWindow();
        if (focused && !focused.isDestroyed()) {
            const candidate = this.windows.get(focused.webContents.id);
            if (candidate instanceof WorkspaceElectronWindow) {
                return candidate;
            }
        }
        for (const id of this.activeWindowStack) {
            const candidate = this.windows.get(id);
            if (candidate instanceof WorkspaceElectronWindow && !candidate.window.isDestroyed()) {
                return candidate;
            }
        }
        return undefined;
    }

    /**
     * macOS keeps the native frame for every window, so every renderer reports the native title bar style at startup.
     *
     * Theia keys its startup map by the window webContents. The workspace pages that Ark Code adds as
     * WebContentsView children of a window have no entry in that map, so the inherited method returns 'custom' for them.
     * A page that reads 'custom' syncs window.titleBarStyle to 'custom', and the other page of the same window then
     * asks for a restart.
     */
    public override getTitleBarStyleAtStartup(webContents: WebContents): 'native' | 'custom' {
        return process.env.THEIA_ELECTRON_DISABLE_NATIVE_ELEMENTS === '1' ? 'custom' : 'native';
    }

    protected override getDefaultOptions(): TheiaBrowserWindowOptions {
        return {
            ...super.getDefaultOptions(),
            titleBarStyle: 'hidden',
            trafficLightPosition: { x: 12, y: (APP_BAR_HEIGHT - TRAFFIC_LIGHT_SIZE) / 2 },
        };
    }
}
