import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { StatusBar, StatusBarAlignment, StatusBarEntry } from '@theia/core/lib/browser/status-bar/status-bar-types';
import { ApplicationServer } from '@theia/core/lib/common/application-protocol';
import { inject, injectable } from '@theia/core/shared/inversify';

/** Status bar entry id of the running application version. */
export const APPLICATION_VERSION_STATUS_BAR_ID = 'arkcode-application-version';

/**
 * Right aligned status bar entries are sorted by priority in descending order and the right area uses
 * `justify-content: flex-end`, so the last entry in that order is drawn at the far right. A negative
 * priority keeps the application version at the far right and leaves the order of all other entries
 * unchanged.
 */
const APPLICATION_VERSION_PRIORITY = -1000;

/**
 * Shows the version of the running application at the far right of the status bar.
 *
 * The version is read from the backend through `ApplicationServer.getApplicationInfo()`, which takes
 * it from the packaged application, so the text always matches the version that is actually running.
 */
@injectable()
export class AppVersionContribution implements FrontendApplicationContribution {

    @inject(StatusBar)
    protected readonly statusBar: StatusBar;

    @inject(ApplicationServer)
    protected readonly applicationServer: ApplicationServer;

    private stopped = false;
    private displayed = false;

    onDidInitializeLayout(): void {
        void this.showVersion().catch(() => {
            // The version is optional if the backend or status bar is unavailable.
        });
    }

    onStop(): void {
        this.stopped = true;
        if (this.displayed) {
            void this.removeVersion();
        }
    }

    private async showVersion(): Promise<void> {
        const applicationInfo = await this.applicationServer.getApplicationInfo();
        const version = applicationInfo?.version?.trim();
        if (this.stopped || !version) {
            return;
        }
        const entry: StatusBarEntry = {
            text: version,
            alignment: StatusBarAlignment.RIGHT,
            priority: APPLICATION_VERSION_PRIORITY,
            tooltip: `Ark Code ${version}`
        };
        await this.statusBar.setElement(APPLICATION_VERSION_STATUS_BAR_ID, entry);
        this.displayed = true;
        if (this.stopped) {
            await this.removeVersion();
        }
    }

    private async removeVersion(): Promise<void> {
        this.displayed = false;
        try {
            await this.statusBar.removeElement(APPLICATION_VERSION_STATUS_BAR_ID);
        } catch {
            // The status bar may already be disposed during shutdown.
        }
    }
}
