import { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaBrowserWindowOptions } from '@theia/core/lib/electron-main/theia-electron-window';
import { injectable } from '@theia/core/shared/inversify';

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
export class MacTitleBarMainApplication extends ElectronMainApplication {
    protected override getDefaultOptions(): TheiaBrowserWindowOptions {
        return {
            ...super.getDefaultOptions(),
            titleBarStyle: 'hidden',
            trafficLightPosition: { x: 12, y: (APP_BAR_HEIGHT - TRAFFIC_LIGHT_SIZE) / 2 },
        };
    }
}
