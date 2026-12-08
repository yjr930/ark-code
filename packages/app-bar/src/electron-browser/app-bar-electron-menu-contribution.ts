import { FrontendApplication } from '@theia/core/lib/browser';
import { isOSX } from '@theia/core/lib/common/os';
import { ElectronMenuContribution } from '@theia/core/lib/electron-browser/menu/electron-menu-contribution';
import { injectable } from '@theia/core/shared/inversify';

/** Body class set while the macOS window is in native full screen, where the traffic lights are hidden. */
const FULL_SCREEN_CLASS = 'arkcode-mac-full-screen';

/**
 * Keeps the top panel visible on macOS.
 *
 * Theia hides the top panel when the window uses the native title bar, because the panel only holds
 * the browser menu bar there. The app bar also lives in the top panel, and on macOS the main window
 * hides the native title bar (see `MacTitleBarMainApplication`), so the top panel acts as the title
 * bar. The application menu stays native in the macOS menu bar.
 */
@injectable()
export class AppBarElectronMenuContribution extends ElectronMenuContribution {
    override onStart(app: FrontendApplication): void {
        super.onStart(app);
        if (isOSX) {
            this.trackFullScreen();
        }
    }

    protected override hideTopPanel(app: FrontendApplication): void {
        super.hideTopPanel(app);
        if (isOSX) {
            app.shell.topPanel.setHidden(false);
        }
    }

    /** The traffic light inset is removed in full screen, where macOS hides the buttons. */
    protected trackFullScreen(): void {
        let scheduled = false;
        const update = (): void => {
            scheduled = false;
            document.body.classList.toggle(FULL_SCREEN_CLASS, window.electronTheiaCore.isFullScreen());
        };
        window.addEventListener('resize', () => {
            if (!scheduled) {
                scheduled = true;
                window.requestAnimationFrame(update);
            }
        });
        update();
    }
}
