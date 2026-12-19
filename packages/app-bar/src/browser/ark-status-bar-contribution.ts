import { Command, CommandContribution, CommandRegistry, DisposableCollection } from '@theia/core';
import { FrontendApplicationContribution, isRemote } from '@theia/core/lib/browser';
import { StatusBar, StatusBarAlignment } from '@theia/core/lib/browser/status-bar/status-bar-types';
import type { AccessibilityInformation } from '@theia/core/lib/common/accessibility';
import { MarkdownStringImpl } from '@theia/core/lib/common/markdown-rendering/markdown-string';
import { getCurrentPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { RemoteStatusService } from '@theia/remote/lib/electron-common/remote-status-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { IdeMetrics, IdeMetricsGroup } from '../common/ide-metrics';
import { AppBarService } from './app-bar-service';
import { REMOTE_SELECT_COMMAND_ID } from './remote-connect-contribution';

const REMOTE_STATUS_ELEMENT_ID = 'remoteStatus';
const EDITOR_APP_CLASS = 'arkcode-editor-app-active';
const IDE_METRICS_ELEMENT_ID = 'arkcode-ide-metrics';
const IDE_METRICS_PRIORITY = -1100;
const IDE_METRICS_REFRESH_MS = 2000;
const IDE_METRICS_SCOPE_STORAGE_KEY = 'arkcode.ide-metrics.scope';

type IdeMetricsScope = 'ide' | 'agentService';

const IDE_METRICS_SCOPE_PREFIX: Record<IdeMetricsScope, string> = {
    ide: 'IDE',
    agentService: 'AS'
};

const IDE_METRICS_TOGGLE_COMMAND: Command = {
    id: 'arkcode.ide-metrics.toggle',
    label: 'Switch Resource Usage Scope'
};

/**
 * Keeps the body class of the Editor app current, writes the remote status bar entry and shows the
 * resource usage of the IDE or agent-service process tree on the right side.
 */
@injectable()
export class ArkStatusBarContribution implements FrontendApplicationContribution, CommandContribution {

    @inject(StatusBar)
    protected readonly statusBar: StatusBar;

    @inject(CommandRegistry)
    protected readonly commandRegistry: CommandRegistry;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(RemoteStatusService)
    protected readonly remoteStatusService: RemoteStatusService;

    protected readonly toDispose = new DisposableCollection();
    protected metricsTimer: number | undefined;
    protected lastMetrics: IdeMetrics | undefined;
    protected lastMetricsText: string | undefined;
    protected lastMetricsTooltip: string | undefined;
    protected metricsScope: IdeMetricsScope = loadMetricsScope();

    registerCommands(commands: CommandRegistry): void {
        this.registerIdeMetricsCommand(commands);
    }

    onStart(): void {
        this.registerIdeMetricsCommand(this.commandRegistry);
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

    /**
     * Registers the status bar click command once, whether the command registry calls
     * registerCommands or the contribution reaches the registry through its injected reference.
     */
    protected registerIdeMetricsCommand(commands: CommandRegistry): void {
        if (commands.getCommand(IDE_METRICS_TOGGLE_COMMAND.id)) {
            return;
        }
        this.toDispose.push(commands.registerCommand(IDE_METRICS_TOGGLE_COMMAND, {
            execute: () => this.toggleMetricsScope()
        }));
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
            command: REMOTE_SELECT_COMMAND_ID,
            tooltip
        });
    }

    /**
     * Reads the resource usage of the IDE and agent-service process trees and writes the selected
     * scope to the far right of the status bar. The entry keeps the last text when the main process
     * bridge is unavailable or the metrics are invalid.
     */
    protected async updateIdeMetrics(): Promise<void> {
        const api = window.arkIdeMetrics;
        if (!api) {
            return;
        }
        try {
            const metrics = await api.read();
            if (!metrics || !isValidMetricsGroup(metrics.ide) || (metrics.agentService !== undefined && !isValidMetricsGroup(metrics.agentService))) {
                return;
            }
            this.lastMetrics = metrics;
            await this.renderIdeMetrics(metrics);
        } catch {
            // The next poll retries when the status bar entry cannot be written.
        }
    }

    /** Switches the displayed process tree and re-renders from the last polled values. */
    protected toggleMetricsScope(): void {
        this.metricsScope = this.metricsScope === 'ide' ? 'agentService' : 'ide';
        saveMetricsScope(this.metricsScope);
        if (this.lastMetrics) {
            void this.renderIdeMetrics(this.lastMetrics);
        }
    }

    /** Recomputes the status bar text and tooltip from the supplied metrics for the selected scope. */
    protected async renderIdeMetrics(metrics: IdeMetrics): Promise<void> {
        const prefix = IDE_METRICS_SCOPE_PREFIX[this.metricsScope];
        const group = metrics[this.metricsScope];
        const text = group
            ? `${prefix} ${formatCpu(group)} / ${formatMemory(group)}`
            : `${prefix} --`;
        const tooltip = buildMetricsTooltip(metrics, this.metricsScope);
        // Skip the status bar update when neither the text nor the tooltip changed.
        if (text === this.lastMetricsText && tooltip === this.lastMetricsTooltip) {
            return;
        }
        this.lastMetricsText = text;
        this.lastMetricsTooltip = tooltip;
        // The status bar joins tooltip objects into aria-label when accessibilityInformation is
        // absent, so the plain label carries the text, both groups and the click hint directly.
        const accessibilityInformation: AccessibilityInformation = {
            label: buildMetricsAccessibilityLabel(text, metrics)
        };
        await this.statusBar.setElement(IDE_METRICS_ELEMENT_ID, {
            text,
            alignment: StatusBarAlignment.RIGHT,
            priority: IDE_METRICS_PRIORITY,
            command: IDE_METRICS_TOGGLE_COMMAND.id,
            accessibilityInformation,
            tooltip: new MarkdownStringImpl(tooltip)
        });
    }
}

function loadMetricsScope(): IdeMetricsScope {
    try {
        const stored = window.localStorage.getItem(IDE_METRICS_SCOPE_STORAGE_KEY);
        return stored === 'ide' || stored === 'agentService' ? stored : 'ide';
    } catch {
        return 'ide';
    }
}

function saveMetricsScope(scope: IdeMetricsScope): void {
    try {
        window.localStorage.setItem(IDE_METRICS_SCOPE_STORAGE_KEY, scope);
    } catch {
        // The selected scope stays for this session when storage is unavailable.
    }
}

function isValidMetricsGroup(group: IdeMetricsGroup | undefined): group is IdeMetricsGroup {
    return group !== undefined
        && Number.isFinite(group.cpuPercent)
        && Number.isFinite(group.memoryBytes)
        && Number.isFinite(group.processCount);
}

function formatCpu(group: IdeMetricsGroup): string {
    return `${group.cpuPercent.toFixed(1)}%`;
}

function formatMemory(group: IdeMetricsGroup): string {
    return group.memoryBytes >= 1024 ** 3
        ? `${(group.memoryBytes / 1024 ** 3).toFixed(1)}G`
        : `${Math.round(group.memoryBytes / 1024 ** 2)}M`;
}

/** Builds a markdown tooltip with both process trees, the shown marker and the click hint. */
function buildMetricsTooltip(metrics: IdeMetrics, scope: IdeMetricsScope): string {
    const lines = [
        `- ${formatMetricsLine('IDE', 'ide', metrics.ide, scope)}`,
        `- ${formatMetricsLine('Agent service', 'agentService', metrics.agentService, scope)}`,
        '',
        'Click to switch the displayed resource usage.'
    ];
    return lines.join('\n');
}

function formatMetricsLine(
    label: string,
    groupScope: IdeMetricsScope,
    group: IdeMetricsGroup | undefined,
    selectedScope: IdeMetricsScope
): string {
    const shownLabel = groupScope === selectedScope ? `**${label} (shown)**` : label;
    return `${shownLabel}: ${formatGroupSummary(group)}`;
}

function formatGroupSummary(group: IdeMetricsGroup | undefined): string {
    if (!group) {
        return 'process tree was not found';
    }
    return `${formatCpu(group)} CPU, ${formatMemory(group)} memory, ${formatProcessCount(group.processCount)}`;
}

function formatProcessCount(count: number): string {
    return count === 1 ? '1 process' : `${count} processes`;
}

/** Builds the plain screen reader label with the visible text, both groups and the click hint. */
function buildMetricsAccessibilityLabel(text: string, metrics: IdeMetrics): string {
    return `${text}. IDE: ${formatGroupSummary(metrics.ide)}. Agent service: ${formatGroupSummary(metrics.agentService)}. Click to switch the displayed resource usage.`;
}
