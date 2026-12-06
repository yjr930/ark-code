import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { StatusBar, StatusBarAlignment, StatusBarEntry } from '@theia/core/lib/browser/status-bar/status-bar-types';
import { ApplicationInfo, ApplicationServer } from '@theia/core/lib/common/application-protocol';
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

    async onDidInitializeLayout(): Promise<void> {
        const applicationInfo = await this.readApplicationInfo();
        const version = applicationInfo?.version?.trim();
        if (!version) {
            return;
        }
        const entry: StatusBarEntry = {
            text: version,
            alignment: StatusBarAlignment.RIGHT,
            priority: APPLICATION_VERSION_PRIORITY,
            tooltip: `Ark Code ${version}`
        };
        await this.statusBar.setElement(APPLICATION_VERSION_STATUS_BAR_ID, entry);
    }

    /** Reads the application info and swallows a backend failure so that startup continues without the entry. */
    protected async readApplicationInfo(): Promise<ApplicationInfo | undefined> {
        try {
            return await this.applicationServer.getApplicationInfo();
        } catch {
            return undefined;
        }
    }
}
