import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { StatusBar, StatusBarAlignment } from '@theia/core/lib/browser/status-bar/status-bar-types';
import { inject, injectable } from '@theia/core/shared/inversify';
import { AgentsAppV2 } from './agents-app-v2';

/** Status bar entry id of the Agents running and finished session counts. */
const AGENTS_STATUS_BAR_ID = 'arkcode-agents-status';

/** Left aligned entries sort by descending priority, so this entry follows the Agent service entry (9000). */
const AGENTS_STATUS_BAR_PRIORITY = 8000;

/** Refresh interval of the status summary; reading the store is in-memory and cheap. */
const AGENTS_STATUS_REFRESH_MS = 1000;

/** Shows the counts of running sessions and unread finished sessions as `Agents status: N running / N finished`. */
@injectable()
export class AgentsStatusBarContribution implements FrontendApplicationContribution {
    @inject(StatusBar)
    protected readonly statusBar: StatusBar;

    @inject(AgentsAppV2)
    protected readonly agentsApp: AgentsAppV2;

    protected timer: number | undefined;
    protected lastText: string | undefined;

    onStart(): void {
        void this.update();
        this.timer = window.setInterval(() => void this.update(), AGENTS_STATUS_REFRESH_MS);
    }

    onStop(): void {
        if (this.timer !== undefined) {
            window.clearInterval(this.timer);
            this.timer = undefined;
        }
        void this.statusBar.removeElement(AGENTS_STATUS_BAR_ID);
    }

    protected async update(): Promise<void> {
        const { running, finished } = this.agentsApp.getSessionStatusCounts();
        const text = `Agents status: ${running} running / ${finished} finished`;
        if (text === this.lastText) {
            return;
        }
        this.lastText = text;
        await this.statusBar.setElement(AGENTS_STATUS_BAR_ID, {
            text,
            alignment: StatusBarAlignment.LEFT,
            priority: AGENTS_STATUS_BAR_PRIORITY,
            tooltip: text
        });
    }
}
