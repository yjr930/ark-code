import { FrontendApplicationContribution, QuickInputService } from '@theia/core/lib/browser';
import { StatusBar, StatusBarAlignment, StatusBarEntry } from '@theia/core/lib/browser/status-bar/status-bar-types';
import { Command, CommandContribution, CommandRegistry, CommandService } from '@theia/core/lib/common/command';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { MessageService } from '@theia/core/lib/common/message-service';
import { QuickPickItem, QuickPickSeparator, QuickPickService } from '@theia/core/lib/common/quick-pick-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import type { AgentServicePhase, AgentServiceStatus } from '../common/agent-service-api';
import { AgentServiceConnection, AgentServiceFrontendStatus } from './agent-service-connection';
import { rendererWorkspacePath } from './agents-platform';

/** Service URL offered by the connect dialog when no URL is stored. */
const DEFAULT_AGENT_SERVICE_URL = 'https://127.0.0.1:8444';

/** Username offered by the connect dialog when no username is stored. */
const DEFAULT_AGENT_SERVICE_USERNAME = 'admin';

/**
 * Fallback refresh interval of the status bar entry.
 *
 * This contribution used to read the backend every two seconds, which doubled the probe schedule of
 * the backend with one schedule per window. It now re-renders on `AgentServiceFrontendStatus.onDidChange`,
 * and every probe of this window writes to that status. A phase that changes in another window
 * reaches this copy only through a read, so the entry keeps one slow refresh and matches the idle
 * fallback probe of the backend (`FALLBACK_PROBE_MS`).
 */
const AGENT_SERVICE_FALLBACK_REFRESH_MS = 30_000;

/** Status bar entry of the agent service connection. */
const AGENT_SERVICE_STATUS_BAR_ID = 'arkcode-agent-service-status';

/**
 * Left aligned entries are sorted by priority in descending order, so remoteStatus (priority 10000)
 * is leftmost, this entry follows it, and the Agents status entry (priority 8000) follows this one.
 */
const AGENT_SERVICE_STATUS_BAR_PRIORITY = 9000;

/** Warning color of the status bar entry for an unreachable or unauthorized service. */
const AGENT_SERVICE_WARNING_COLOR = 'var(--theia-editorWarning-foreground, #cca700)';

/**
 * Argument of the status command that only probes the service and skips the status dialog.
 * The offline panel of the Agent page uses it for its retry button.
 */
export const AGENT_SERVICE_STATUS_PROBE_ARGUMENT = 'probe';

/** Command of the agent service with a label, so the pickers can render it directly. */
type AgentServiceCommand = Command & { label: string };

/** Commands of the agent service, shared with the offline panel of the Agent page. */
export const AGENT_SERVICE_COMMANDS: Record<'manage' | 'start' | 'restart' | 'connect' | 'stop' | 'status' | 'disconnect', AgentServiceCommand> = {
    manage: { id: 'arkcode.service.manage', label: 'Manage Agent Service' },
    start: { id: 'arkcode.service.start', label: '启动服务' },
    restart: { id: 'arkcode.service.restart', label: '重启服务' },
    connect: { id: 'arkcode.service.connect', label: '连接服务' },
    stop: { id: 'arkcode.service.stop', label: '停止服务' },
    status: { id: 'arkcode.service.status', label: '服务状态' },
    disconnect: { id: 'arkcode.service.disconnect', label: '断开连接' }
};

/** Action ids of the status dialog mapped to the command that performs the action. */
const AGENT_SERVICE_STATUS_ACTIONS: Record<string, string | undefined> = {
    start: AGENT_SERVICE_COMMANDS.start.id,
    connect: AGENT_SERVICE_COMMANDS.connect.id,
    stop: AGENT_SERVICE_COMMANDS.stop.id,
    disconnect: AGENT_SERVICE_COMMANDS.disconnect.id
};

/**
 * Frontend proxy of the connection service with the optional forced probe of the backend.
 *
 * `AgentServiceConnectionService.getStatus()` declares no parameter, so the proxy type hides the
 * `force` argument of `AgentServiceConnection.getStatus(force)`. The RPC proxy forwards extra
 * arguments unchanged, so a refresh that a user asked for can skip the cache of the backend.
 */
type AgentServiceStatusConnection = Omit<AgentServiceConnection, 'getStatus'> & {
    getStatus(force?: boolean): Promise<AgentServiceStatus>;
};

/**
 * Frontend commands, status bar entry and status refresh of the machine-level agent service.
 *
 * The backend owns the connection. This contribution reads its state on demand, on every change of
 * `AgentServiceFrontendStatus` and on one slow fallback refresh, and renders one status bar entry.
 * The Agent page reads the same state, so the status bar and the offline panel always show the same
 * phase.
 *
 * Every command runs one dialog at a time: the `busy` flag rejects a second command while a
 * dialog or a lifecycle action is pending.
 */
@injectable()
export class AgentsServiceContribution implements CommandContribution, FrontendApplicationContribution {

    @inject(AgentServiceConnection)
    protected readonly connection: AgentServiceStatusConnection;

    @inject(AgentServiceFrontendStatus)
    protected readonly frontendStatus: AgentServiceFrontendStatus;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(StatusBar)
    protected readonly statusBar: StatusBar;

    @inject(CommandService)
    protected readonly commandService: CommandService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    @inject(QuickInputService)
    protected readonly quickInput: QuickInputService;

    @inject(QuickPickService)
    protected readonly quickPick: QuickPickService;

    protected readonly toDispose = new DisposableCollection();

    /** True while a status probe is running, so a refresh does not start a second one. */
    protected probing = false;

    /** True while a command dialog or a lifecycle action is pending, so dialogs do not stack. */
    protected busy = false;

    protected refreshTimer: number | undefined;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(AGENT_SERVICE_COMMANDS.manage, {
            execute: () => this.manageCommand()
        });
        commands.registerCommand(AGENT_SERVICE_COMMANDS.start, {
            execute: () => this.startCommand('start')
        });
        commands.registerCommand(AGENT_SERVICE_COMMANDS.restart, {
            execute: () => this.startCommand('restart')
        });
        commands.registerCommand(AGENT_SERVICE_COMMANDS.connect, {
            execute: () => this.connectCommand()
        });
        commands.registerCommand(AGENT_SERVICE_COMMANDS.stop, {
            execute: () => this.stopCommand()
        });
        commands.registerCommand(AGENT_SERVICE_COMMANDS.status, {
            execute: (...args: unknown[]) => this.statusCommand(args[0] === AGENT_SERVICE_STATUS_PROBE_ARGUMENT)
        });
        commands.registerCommand(AGENT_SERVICE_COMMANDS.disconnect, {
            execute: () => this.disconnectCommand()
        });
    }

    onStart(): void {
        this.toDispose.push(this.frontendStatus.onDidChange(() => {
            void this.updateStatusBar();
        }));
        void this.workspaceService.ready.then(() => {
            if (!this.toDispose.disposed) {
                this.toDispose.push(this.workspaceService.onWorkspaceChanged(() => {
                    void this.updateStatusBar();
                }));
                void this.updateStatusBar();
            }
        });
        void this.updateStatusBar();
        void this.probe();
        // The fallback refresh covers a phase that changed without a probe of this window. A probe of
        // this window renders through the `onDidChange` subscription above.
        this.refreshTimer = window.setInterval(() => {
            void this.probe();
        }, AGENT_SERVICE_FALLBACK_REFRESH_MS);
    }

    onStop(): void {
        if (this.refreshTimer !== undefined) {
            window.clearInterval(this.refreshTimer);
            this.refreshTimer = undefined;
        }
        this.toDispose.dispose();
        void this.statusBar.removeElement(AGENT_SERVICE_STATUS_BAR_ID);
    }

    // ----- status -------------------------------------------------------

    /**
     * Reads the backend state once and publishes it to the status bar and the Agent page.
     * `force` asks the backend for a probe even while its cache is fresh; a refresh that a user
     * asked for uses it, a refresh after an operation reads the status that the operation applied.
     */
    protected async probe(force = false): Promise<void> {
        if (this.probing) {
            return;
        }
        this.probing = true;
        try {
            this.frontendStatus.setStatus(await this.connection.getStatus(force));
        } catch (reason) {
            // A failing RPC keeps the last phase, so a single missed probe does not unmount the page.
            const current = this.frontendStatus.current;
            this.frontendStatus.setStatus({ ...current, error: describeError(reason), updatedAt: Date.now() });
        } finally {
            this.probing = false;
        }
    }

    protected workspaceLabel(): string {
        const directory = this.workspaceService.workspace;
        if (!directory?.isDirectory) {
            return 'IDE workspace directory: not selected';
        }
        return `IDE workspace directory: ${rendererWorkspacePath(directory.resource)}`;
    }

    protected async updateStatusBar(): Promise<void> {
        const status = this.frontendStatus.current;
        const entry: StatusBarEntry = {
            text: statusBarText(status.phase),
            alignment: StatusBarAlignment.LEFT,
            priority: AGENT_SERVICE_STATUS_BAR_PRIORITY,
            command: AGENT_SERVICE_COMMANDS.status.id,
            tooltip: statusTooltip(status, this.workspaceLabel())
        };
        if (status.phase === 'unreachable' || status.phase === 'unauthorized' || status.phase === 'incompatible') {
            entry.color = AGENT_SERVICE_WARNING_COLOR;
        }
        try {
            await this.statusBar.setElement(AGENT_SERVICE_STATUS_BAR_ID, entry);
        } catch {
            // The status bar widget is not attached yet during startup; the next probe updates it.
        }
    }

    // ----- commands -----------------------------------------------------

    protected async manageCommand(): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        let picked: AgentServiceCommand | undefined;
        try {
            const actions = AGENT_SERVICE_COMMANDS;
            picked = await this.quickPick.show<AgentServiceCommand>([
                actions.status, actions.connect, actions.start, actions.restart, actions.stop, actions.disconnect
            ], {
                title: actions.manage.label,
                placeholder: 'Select an agent service action'
            });
        } catch (reason) {
            void this.messageService.error(describeError(reason));
        } finally {
            // Each action acquires the same dialog lock when dispatched.
            this.busy = false;
        }
        if (picked) {
            try {
                await this.commandService.executeCommand(picked.id);
            } catch (reason) {
                void this.messageService.error(describeError(reason));
            }
        }
    }

    protected async connectCommand(): Promise<void> {
        if (this.busy) {
            return;
        }
        if (this.frontendStatus.current.phase === 'incompatible') {
            void this.messageService.warn(incompatibleText(this.frontendStatus.current));
            return;
        }
        this.busy = true;
        try {
            const status = await this.runConnectFlow();
            if (status) {
                await this.reportConnectResult(status);
            }
        } catch (reason) {
            void this.messageService.error(describeError(reason));
        } finally {
            this.busy = false;
        }
        await this.probe();
    }

    protected async startCommand(action: 'start' | 'restart'): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        let confirmed = action === 'start';
        try {
            if (action === 'restart') {
                const picked = await this.quickPick.show<QuickPickItem>([
                    { id: 'cancel', label: '取消' },
                    { id: 'restart', label: AGENT_SERVICE_COMMANDS.restart.label }
                ], {
                    title: 'Restart the agent service',
                    placeholder: 'Restart the machine-level agent service? This interrupts active sessions for all clients.'
                });
                if (picked?.id !== 'restart') {
                    return;
                }
                confirmed = true;
            }
            const started = action === 'restart' ? await this.connection.restart() : await this.connection.start();
            // A failed restart can leave the previous service reachable.
            if (action === 'restart' && started.error) {
                void this.messageService.error(startFailureText(started));
                return;
            }
            if (started.phase === 'unauthorized') {
                const connected = await this.runConnectFlow();
                if (connected) {
                    await this.reportConnectResult(connected);
                }
                return;
            }
            if (started.phase === 'connected') {
                void this.messageService.info(`The agent service is running at ${started.url}.`);
                return;
            }
            void this.messageService.error(startFailureText(started));
        } catch (reason) {
            void this.messageService.error(describeError(reason));
        } finally {
            this.busy = false;
            if (confirmed) {
                await this.probe();
            }
        }
    }

    protected async stopCommand(): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            const picked = await this.quickPick.show<QuickPickItem>([
                { id: 'stop', label: AGENT_SERVICE_COMMANDS.stop.label },
                { id: 'cancel', label: '取消' }
            ], {
                title: 'Stop the agent service',
                placeholder: 'Stop the machine-level agent service?'
            });
            if (picked?.id !== 'stop') {
                return;
            }
            const stopped = await this.connection.stop();
            if (stopped.phase === 'stopped') {
                void this.messageService.info('The agent service is stopped.');
            } else if (stopped.error) {
                void this.messageService.error(stopped.error);
            } else {
                void this.messageService.info('The agent service stop request finished.');
            }
            await this.probe();
        } catch (reason) {
            void this.messageService.error(describeError(reason));
        } finally {
            this.busy = false;
        }
    }

    protected async disconnectCommand(): Promise<void> {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            const disconnected = await this.connection.disconnect();
            if (disconnected.error) {
                void this.messageService.error(disconnected.error);
            } else {
                void this.messageService.info('Disconnected from the agent service. The service keeps running.');
            }
            await this.probe();
        } catch (reason) {
            void this.messageService.error(describeError(reason));
        } finally {
            this.busy = false;
        }
    }

    /**
     * Shows the cached state and the service actions.
     * The dialog reads `AgentServiceFrontendStatus` instead of the backend, so it opens while the
     * service is stopped or unreachable. `probeOnly` refreshes that cache without a dialog.
     */
    protected async statusCommand(probeOnly: boolean): Promise<void> {
        if (probeOnly) {
            await this.probe(true);
            const status = this.frontendStatus.current;
            if (status.phase !== 'connected' && status.error) {
                void this.messageService.warn(status.error);
            }
            return;
        }
        if (this.busy) {
            return;
        }
        this.busy = true;
        let picked: QuickPickItem | undefined;
        try {
            // Opening the menu is a user action, so it starts a probe that skips the backend cache.
            // The menu renders the last known state at once and the probe result updates the entry.
            void this.probe(true);
            picked = await this.quickPick.show<QuickPickItem>(this.statusItems(), {
                title: 'Agent service status',
                placeholder: 'Inspect the service state or run an action'
            });
        } catch (reason) {
            void this.messageService.error(describeError(reason));
        } finally {
            this.busy = false;
        }
        if (!picked?.id) {
            return;
        }
        const commandId = AGENT_SERVICE_STATUS_ACTIONS[picked.id];
        if (commandId) {
            await this.commandService.executeCommand(commandId);
            return;
        }
        if (picked.id === 'refresh') {
            await this.probe(true);
        }
    }

    // ----- dialogs ------------------------------------------------------

    /**
     * Asks for the URL, the username and the password, then connects with remembered credentials.
     * Returns `undefined` when the user cancels one of the prompts.
     */
    protected async runConnectFlow(): Promise<AgentServiceStatus | undefined> {
        const current = this.frontendStatus.current;
        const urlInput = await this.quickInput.input({
            title: 'Connect to the agent service',
            prompt: 'Service URL',
            placeHolder: DEFAULT_AGENT_SERVICE_URL,
            value: current.url || DEFAULT_AGENT_SERVICE_URL
        });
        if (urlInput === undefined) {
            return undefined;
        }
        const url = urlInput.trim();
        if (!url) {
            void this.messageService.error('Enter the service URL.');
            return undefined;
        }
        const usernameInput = await this.quickInput.input({
            title: 'Connect to the agent service',
            prompt: 'Username',
            value: current.username || DEFAULT_AGENT_SERVICE_USERNAME
        });
        if (usernameInput === undefined) {
            return undefined;
        }
        const username = usernameInput.trim();
        if (!username) {
            void this.messageService.error('Enter the service username.');
            return undefined;
        }
        const password = await this.quickInput.input({
            title: 'Connect to the agent service',
            prompt: 'Password',
            password: true
        });
        if (password === undefined) {
            return undefined;
        }
        return this.connection.connect({ url, username, password, remember: true });
    }

    protected async reportConnectResult(status: AgentServiceStatus): Promise<void> {
        if (status.phase === 'connected') {
            void this.messageService.info(`Connected to the agent service at ${status.url}.`);
            return;
        }
        const error = status.error?.trim() || 'The agent service rejected the connection.';
        if (status.phase === 'stopped') {
            void this.messageService.error(`${error} Run 启动服务 to start the service.`);
            return;
        }
        void this.messageService.error(error);
    }

    protected statusItems(): Array<QuickPickItem | QuickPickSeparator> {
        const status = this.frontendStatus.current;
        const items: Array<QuickPickItem | QuickPickSeparator> = [
            { id: 'phase', label: `Phase: ${phaseName(status.phase)}` },
            { id: 'url', label: `URL: ${status.url || 'not set'}` },
            { id: 'version', label: `Version: ${status.version || 'unknown'}` },
            { id: 'serviceApi', label: `Service API: ${serviceApiLabel(status)}` },
            { id: 'clientVersion', label: `IDE version: ${status.clientVersion || 'unknown'}` },
            { id: 'home', label: `Home: ${status.home || 'unknown'}` },
            { id: 'workspace', label: this.workspaceLabel() }
        ];
        if (status.error) {
            items.push({ id: 'error', label: `Error: ${status.error}` });
        }
        if (status.phase === 'incompatible') {
            // Connecting cannot succeed until one of the two versions changes, so the dialog only retries.
            items.push(
                { type: 'separator' },
                { id: 'refresh', label: '重试探测' }
            );
            return items;
        }
        items.push(
            { type: 'separator' },
            { id: 'start', label: AGENT_SERVICE_COMMANDS.start.label },
            { id: 'connect', label: AGENT_SERVICE_COMMANDS.connect.label },
            { id: 'stop', label: AGENT_SERVICE_COMMANDS.stop.label },
            { id: 'disconnect', label: AGENT_SERVICE_COMMANDS.disconnect.label },
            { id: 'refresh', label: '刷新' }
        );
        return items;
    }
}

function statusBarText(phase: AgentServicePhase): string {
    switch (phase) {
        case 'connected':
            return 'agent-service: connected';
        case 'unauthorized':
            return 'agent-service: unauthorized';
        case 'stopped':
            return 'agent-service: stopped';
        case 'incompatible':
            return 'agent-service: incompatible';
        case 'unreachable':
            return 'agent-service: unreachable';
        default:
            return 'agent-service: unknown';
    }
}

function phaseName(phase: AgentServicePhase): string {
    switch (phase) {
        case 'connected':
            return 'Connected';
        case 'unauthorized':
            return 'Not signed in';
        case 'stopped':
            return 'Not running';
        case 'unreachable':
            return 'Unreachable';
        case 'incompatible':
            return 'Incompatible';
        default:
            return 'Unknown';
    }
}

/** Service API of the running service and the range of this IDE, for the status views. */
function serviceApiLabel(status: AgentServiceStatus): string {
    const service = status.serviceApi === undefined ? 'not reported' : String(status.serviceApi);
    const supported = status.supportedServiceApi?.length ? status.supportedServiceApi.join(', ') : 'unknown';
    return `${service} (IDE supports ${supported})`;
}

function incompatibleText(status: AgentServiceStatus): string {
    const error = status.error?.trim();
    if (error) {
        return error;
    }
    return `The agent service provides serviceApi ${status.serviceApi ?? 'unknown'}, and ${status.clientVersion || 'this IDE'} supports ${status.supportedServiceApi?.join(', ') || 'an unknown range'}.`;
}

function statusTooltip(status: AgentServiceStatus, workspaceLabel: string): string {
    const lines = [`Agent service: ${phaseName(status.phase)}`];
    if (status.url) {
        lines.push(`URL: ${status.url}`);
    }
    if (status.version) {
        lines.push(`Version: ${status.version}`);
    }
    if (status.phase === 'incompatible' || status.serviceApi !== undefined) {
        lines.push(`Service API: ${serviceApiLabel(status)}`);
    }
    if (status.clientVersion) {
        lines.push(`IDE version: ${status.clientVersion}`);
    }
    if (status.home) {
        lines.push(`Home: ${status.home}`);
    }
    lines.push(workspaceLabel);
    if (status.error) {
        lines.push(`Error: ${status.error}`);
    }
    return lines.join('\n');
}

function startFailureText(status: AgentServiceStatus): string {
    const error = status.error?.trim() || 'The agent service did not start.';
    return status.logPath ? `${error}\nLog file: ${status.logPath}` : error;
}

function describeError(reason: unknown): string {
    if (reason instanceof Error && reason.message) {
        return reason.message;
    }
    if (typeof reason === 'string' && reason.trim()) {
        return reason.trim();
    }
    return 'The agent service request failed.';
}
