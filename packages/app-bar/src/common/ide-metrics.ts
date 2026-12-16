export const IDE_METRICS_CHANNEL = 'arkcode:ide-metrics';

export interface IdeMetrics {
    cpuPercent: number;
    memoryBytes: number;
}

export interface IdeMetricsApi {
    read(): Promise<IdeMetrics | undefined>;
}

declare global {
    interface Window {
        readonly arkIdeMetrics?: IdeMetricsApi;
    }
}
