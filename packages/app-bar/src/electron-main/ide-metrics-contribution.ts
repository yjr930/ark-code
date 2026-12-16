import type { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { injectable } from '@theia/core/shared/inversify';
import { app, ipcMain } from '@theia/electron/shared/electron';
import { IDE_METRICS_CHANNEL } from '../common/ide-metrics';
import type { IdeMetrics } from '../common/ide-metrics';

/**
 * Answers the renderer request for the CPU and memory usage of the IDE processes. Electron reports
 * the values through the main process, so the renderer reaches them across the preload bridge.
 */
@injectable()
export class IdeMetricsContribution implements ElectronMainApplicationContribution {
    protected listening = false;

    onStart(): void {
        ipcMain.handle(IDE_METRICS_CHANNEL, () => this.readMetrics());
        this.listening = true;
    }

    onStop(): void {
        if (!this.listening) {
            return;
        }
        ipcMain.removeHandler(IDE_METRICS_CHANNEL);
        this.listening = false;
    }

    protected readMetrics(): IdeMetrics {
        let cpuPercent = 0;
        let memoryBytes = 0;
        for (const metric of app.getAppMetrics()) {
            cpuPercent += metric.cpu?.percentCPUUsage ?? 0;
            // Electron reports workingSetSize in kilobytes.
            memoryBytes += (metric.memory?.workingSetSize ?? 0) * 1024;
        }
        return { cpuPercent, memoryBytes };
    }
}
