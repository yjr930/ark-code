import { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaBrowserWindowOptions } from '@theia/core/lib/electron-main/theia-electron-window';
import { injectable } from '@theia/core/shared/inversify';
import type { BrowserWindow } from '@theia/electron/shared/electron';

/** Narrow view of the main application for contributions that open a workspace window. */
export interface WorkspaceWindowOpener {
    openWorkspaceWindow(workspacePath: string): Promise<BrowserWindow>;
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
export class MacTitleBarMainApplication extends ElectronMainApplication implements WorkspaceWindowOpener {
    /** Opens the workspace in a new window of the running application. */
    openWorkspaceWindow(workspacePath: string): Promise<BrowserWindow> {
        return this.openWindowWithWorkspace(workspacePath);
    }

    protected override getDefaultOptions(): TheiaBrowserWindowOptions {
        return {
            ...super.getDefaultOptions(),
            titleBarStyle: 'hidden',
            trafficLightPosition: { x: 12, y: (APP_BAR_HEIGHT - TRAFFIC_LIGHT_SIZE) / 2 },
        };
    }
}
