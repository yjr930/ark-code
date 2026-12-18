import { availableParallelism, cpus } from 'node:os';
import type { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { injectable } from '@theia/core/shared/inversify';
import { app, ipcMain } from '@theia/electron/shared/electron';
import { IDE_METRICS_CHANNEL } from '../common/ide-metrics';
import type { IdeMetrics, IdeMetricsGroup } from '../common/ide-metrics';
import { readProcessTable } from './process-metrics';
import type { ProcessEntry } from './process-metrics';

interface CpuSample {
    cpuSeconds: number;
    timestampSeconds: number;
}

/**
 * Answers the renderer request for the CPU and memory usage of the IDE and agent-service process
 * trees. CPU percentages are shares of the whole machine over all logical CPUs. Electron reports
 * only the processes it manages, so the main process reads the host process
 * table to include the Theia backend, plugin hosts, language servers and the separately started
 * agent service with its child processes.
 */
@injectable()
export class IdeMetricsContribution implements ElectronMainApplicationContribution {
    protected listening = false;
    protected readonly cpuSamples = new Map<number, CpuSample>();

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

    protected async readMetrics(): Promise<IdeMetrics> {
        const entries = await readProcessTable();
        const logicalCpuCount = readLogicalCpuCount();
        if (entries.length === 0) {
            return { ide: this.readElectronMetrics(logicalCpuCount) };
        }
        const cpuPercentByPid = this.sampleCpuPercent(entries);
        const childrenByParent = new Map<number, ProcessEntry[]>();
        for (const entry of entries) {
            const siblings = childrenByParent.get(entry.ppid);
            if (siblings) {
                siblings.push(entry);
            } else {
                childrenByParent.set(entry.ppid, [entry]);
            }
        }
        const agentRoot = this.findAgentServiceRoot(entries);
        const agentPids = agentRoot
            ? collectTreePids([agentRoot.pid], childrenByParent)
            : undefined;
        const idePids = collectTreePids([process.pid], childrenByParent);
        if (agentPids) {
            // The agent service runs separately today. When its tree is a child of the main
            // process, exclude it from the IDE group so the two groups never count it twice.
            for (const pid of agentPids) {
                idePids.delete(pid);
            }
        }
        const ide = this.sumGroup(idePids, entries, cpuPercentByPid, logicalCpuCount);
        if (!agentPids) {
            return { ide };
        }
        const agentService = this.sumGroup(agentPids, entries, cpuPercentByPid, logicalCpuCount);
        return { ide, agentService };
    }

    /**
     * Computes per-process CPU percent relative to one core from the previous sample. A process
     * seen before uses the delta from its previous cumulative CPU time over the sample window. A
     * new process uses its average CPU time over its elapsed lifetime. Missing pids are dropped
     * from the sample map.
     */
    protected sampleCpuPercent(entries: ProcessEntry[]): Map<number, number> {
        const now = Date.now() / 1000;
        const percents = new Map<number, number>();
        const nextSamples = new Map<number, CpuSample>();
        for (const entry of entries) {
            const previous = this.cpuSamples.get(entry.pid);
            let percent = 0;
            if (previous) {
                const window = now - previous.timestampSeconds;
                if (window > 0) {
                    percent = Math.max(0, (entry.cpuSeconds - previous.cpuSeconds) / window * 100);
                }
            } else if (entry.elapsedSeconds > 0) {
                percent = Math.max(0, entry.cpuSeconds / entry.elapsedSeconds * 100);
            }
            percents.set(entry.pid, percent);
            nextSamples.set(entry.pid, { cpuSeconds: entry.cpuSeconds, timestampSeconds: now });
        }
        this.cpuSamples.clear();
        for (const [pid, sample] of nextSamples) {
            this.cpuSamples.set(pid, sample);
        }
        return percents;
    }

    /**
     * Finds the agent-service root process. Both installed and source layouts have command lines
     * ending in agent-service/<...>/dist/index.js. When several candidates match, the one whose
     * parent is not itself a candidate is the shallowest root.
     */
    protected findAgentServiceRoot(entries: ProcessEntry[]): ProcessEntry | undefined {
        const candidates = entries.filter(entry => this.isAgentServiceCommand(entry.command));
        const candidatePids = new Set(candidates.map(entry => entry.pid));
        const roots = candidates
            .filter(entry => !candidatePids.has(entry.ppid))
            .sort((left, right) => left.pid - right.pid);
        return roots[0];
    }

    protected isAgentServiceCommand(command: string): boolean {
        const normalized = command.trim().replace(/["']+$/, '').replace(/\\/g, '/');
        return normalized.includes('agent-service/') && normalized.endsWith('dist/index.js');
    }

    /**
     * Sums the memory and CPU percent of the selected tree and counts its pids. The summed per-core
     * CPU percent is divided by the logical CPU count so the result is a share of the whole machine
     * over all logical CPUs.
     */
    protected sumGroup(
        pids: Set<number>,
        entries: ProcessEntry[],
        cpuPercentByPid: Map<number, number>,
        logicalCpuCount: number
    ): IdeMetricsGroup {
        let cpuPercent = 0;
        let memoryBytes = 0;
        for (const entry of entries) {
            if (!pids.has(entry.pid)) {
                continue;
            }
            memoryBytes += entry.rssBytes;
            cpuPercent += cpuPercentByPid.get(entry.pid) ?? 0;
        }
        return { cpuPercent: cpuPercent / logicalCpuCount, memoryBytes, processCount: pids.size };
    }

    /**
     * Fallback when the host process table is unavailable. It sums Electron's own process metrics,
     * which cover only Electron-managed processes and leave the agent service out. Electron reports
     * CPU usage relative to one core, so the sum is divided by the logical CPU count to report a
     * share of the whole machine over all logical CPUs.
     */
    protected readElectronMetrics(logicalCpuCount: number): IdeMetricsGroup {
        const metrics = app.getAppMetrics();
        let cpuPercent = 0;
        let memoryBytes = 0;
        for (const metric of metrics) {
            cpuPercent += metric.cpu?.percentCPUUsage ?? 0;
            // Electron reports workingSetSize in kilobytes.
            memoryBytes += (metric.memory?.workingSetSize ?? 0) * 1024;
        }
        return { cpuPercent: cpuPercent / logicalCpuCount, memoryBytes, processCount: metrics.length };
    }
}

/** Returns the host logical CPU count, clamped to at least 1. */
function readLogicalCpuCount(): number {
    const count = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length;
    return Math.max(1, count);
}

/** Collects the root pids and every transitive child pid from the parent-to-children index. */
function collectTreePids(rootPids: number[], childrenByParent: Map<number, ProcessEntry[]>): Set<number> {
    const pids = new Set<number>();
    const pending = [...rootPids];
    while (pending.length > 0) {
        const pid = pending.pop();
        if (pid === undefined || pids.has(pid)) {
            continue;
        }
        pids.add(pid);
        for (const child of childrenByParent.get(pid) ?? []) {
            pending.push(child.pid);
        }
    }
    return pids;
}
