import { FrontendApplication } from '@theia/core/lib/browser';
import { isOSX } from '@theia/core/lib/common/os';
import { ElectronMenuContribution } from '@theia/core/lib/electron-browser/menu/electron-menu-contribution';
import { injectable } from '@theia/core/shared/inversify';

/** Body class set while the macOS window is in native full screen, where the traffic lights are hidden. */
const FULL_SCREEN_CLASS = 'arkcode-mac-full-screen';

/**
 * Keeps the macOS full-screen state on the body and keeps the top panel out of the layout.
 *
 * The top panel only held the stock browser menu bar. The Editor menu row holds the menu bar now, and the row carries
 * the traffic light inset, so the top panel stays hidden and unparented. The application menu stays native in the macOS
 * menu bar.
 */
@injectable()
export class AppBarElectronMenuContribution extends ElectronMenuContribution {
    override onStart(app: FrontendApplication): void {
        super.onStart(app);
        if (isOSX) {
            this.trackFullScreen();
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
