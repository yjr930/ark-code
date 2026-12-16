export const IDE_METRICS_CHANNEL = 'arkcode:ide-metrics';

export interface IdeMetricsGroup {
    cpuPercent: number;
    memoryBytes: number;
    processCount: number;
}

export interface IdeMetrics {
    ide: IdeMetricsGroup;
    agentService?: IdeMetricsGroup;
}

export interface IdeMetricsApi {
    read(): Promise<IdeMetrics | undefined>;
}

declare global {
    interface Window {
        readonly arkIdeMetrics?: IdeMetricsApi;
    }
}
