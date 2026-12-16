import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { FrontendApplicationContribution, isRemote } from '@theia/core/lib/browser';
import { StatusBar, StatusBarAlignment } from '@theia/core/lib/browser/status-bar/status-bar-types';
import { getCurrentPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { RemoteStatusService } from '@theia/remote/lib/electron-common/remote-status-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import { AppBarService } from './app-bar-service';

const REMOTE_STATUS_ELEMENT_ID = 'remoteStatus';
const EDITOR_APP_CLASS = 'arkcode-editor-app-active';
const IDE_METRICS_ELEMENT_ID = 'arkcode-ide-metrics';
const IDE_METRICS_PRIORITY = -1100;
const IDE_METRICS_REFRESH_MS = 2000;

/**
 * Keeps the body class of the Editor app current and replaces the remote status bar entry with a
 * readout that has no click command.
 */
@injectable()
export class ArkStatusBarContribution implements FrontendApplicationContribution {

    @inject(StatusBar)
    protected readonly statusBar: StatusBar;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(RemoteStatusService)
    protected readonly remoteStatusService: RemoteStatusService;

    protected readonly toDispose = new DisposableCollection();
    protected metricsTimer: number | undefined;
    protected lastMetricsText: string | undefined;

    onStart(): void {
        const sync = (): void => {
            document.body.classList.toggle(EDITOR_APP_CLASS, this.appBarService.currentApp?.id === 'editor');
        };
        this.toDispose.push(this.appBarService.onDidChangeCurrentApp(sync));
        sync();
        void this.updateIdeMetrics();
        this.metricsTimer = window.setInterval(() => void this.updateIdeMetrics(), IDE_METRICS_REFRESH_MS);
    }

    onStop(): void {
        if (this.metricsTimer !== undefined) {
            window.clearInterval(this.metricsTimer);
            this.metricsTimer = undefined;
        }
        this.toDispose.dispose();
        document.body.classList.remove(EDITOR_APP_CLASS);
        void this.statusBar.removeElement(IDE_METRICS_ELEMENT_ID);
    }

    async onDidInitializeLayout(): Promise<void> {
        try {
            await this.updateRemoteStatus();
        } catch {
            // Startup continues when the status bar entry cannot be written.
        }
    }

    protected async updateRemoteStatus(): Promise<void> {
        if (!isRemote) {
            await this.statusBar.setElement(REMOTE_STATUS_ELEMENT_ID, {
                text: '$(codicon-remote) local',
                alignment: StatusBarAlignment.LEFT,
                priority: 10000,
                tooltip: 'IDE server: local'
            });
            return;
        }

        let text = '$(codicon-remote) remote';
        let tooltip = 'IDE server: remote';
        const port = getCurrentPort();
        if (port) {
            try {
                const result = await this.remoteStatusService.getStatus(Number(port));
                if (result.alive) {
                    text = `$(codicon-remote) ${result.type}: ${result.name}`;
                    tooltip = `IDE server: ${result.name}`;
                }
            } catch {
                // The generic remote label stays when the status request fails.
            }
        }

        await this.statusBar.setElement(REMOTE_STATUS_ELEMENT_ID, {
            text,
            alignment: StatusBarAlignment.LEFT,
            priority: 10000,
            tooltip
        });
    }

    /**
     * Reads the CPU and memory usage of the IDE processes and writes them to the far right of the
     * status bar. The entry keeps the last text when the main process bridge is unavailable.
     */
    protected async updateIdeMetrics(): Promise<void> {
        const api = window.arkIdeMetrics;
        if (!api) {
            return;
        }
        try {
            const metrics = await api.read();
            if (!metrics || !Number.isFinite(metrics.cpuPercent) || !Number.isFinite(metrics.memoryBytes)) {
                return;
            }
            const memory = metrics.memoryBytes >= 1024 ** 3
                ? `${(metrics.memoryBytes / 1024 ** 3).toFixed(1)}G`
                : `${Math.round(metrics.memoryBytes / 1024 ** 2)}M`;
            const text = `${metrics.cpuPercent.toFixed(1)}% / ${memory}`;
            if (text === this.lastMetricsText) {
                return;
            }
            this.lastMetricsText = text;
            await this.statusBar.setElement(IDE_METRICS_ELEMENT_ID, {
                text,
                alignment: StatusBarAlignment.RIGHT,
                priority: IDE_METRICS_PRIORITY,
                tooltip: 'Ark Code IDE process resource usage'
            });
        } catch {
            // The next poll retries when the status bar entry cannot be written.
        }
    }
}
