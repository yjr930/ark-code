import { CommandRegistry, Disposable, DisposableCollection } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { getCurrentPort, getLocalPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { ElectronWebSocketConnectionSource } from '@theia/core/lib/electron-browser/messaging/electron-ws-connection-source';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { RecoveryAction, RecoveryState, SshRecovery } from '../common/ssh-recovery';
import { SshConnectionSource } from './ssh-connection-source';
import '../../src/electron-browser/ssh-recovery.css';

const SOCKET_GRACE_MS = 20_000;
const messages: Record<RecoveryState['phase'] | 'offline' | 'reload', string> = {
    offline: 'Offline. Waiting for network…',
    reload: 'Remote workspace needs to reload',
    connected: 'SSH connected. Waiting for the workspace…',
    waiting: 'SSH disconnected',
    connecting: 'Reconnecting to SSH…',
    paused: 'Automatic reconnection paused',
    authentication: 'SSH authentication required',
    failed: 'SSH reconnection failed',
    closed: 'SSH connection closed'
};

@injectable()
export class SshRecoveryContribution implements FrontendApplicationContribution {
    @inject(SshRecovery)
    protected readonly recovery: SshRecovery;

    @inject(ElectronWebSocketConnectionSource)
    protected readonly source: SshConnectionSource;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    private readonly listeners = new DisposableCollection();
    private command?: Disposable;
    private port: number;
    private state?: RecoveryState;
    private offline = false;
    private offlineRetry?: 'requested' | 'finished';
    private active = true;
    private reloadRequired = false;
    private reloadRequested = false;
    private startupUntil = 0;
    private graceUntil = 0;
    private pollTimer?: number;
    private pending?: { action: RecoveryAction; timeout: number };
    private banner?: ReturnType<SshRecoveryContribution['createBanner']>;

    // A previous contribution's initialize() can be waiting for the remote backend.
    @postConstruct()
    protected init(): void {
        const port = getCurrentPort();
        if (!getLocalPort() || !port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
            return;
        }
        this.port = Number(port);
        this.offline = navigator.onLine === false;
        this.startupUntil = Date.now() + 2000;
        const unsubscribe = window.arkWorkspacePages?.onUpdate(({ active }) => {
            this.active = active;
            this.requestReload();
        });
        if (unsubscribe) {
            this.listeners.push(Disposable.create(unsubscribe));
        }
        const update = () => this.updateConnection();
        const offline = () => {
            this.offline = true;
            this.updateConnection();
        };
        const online = () => {
            const wasOffline = this.offline;
            this.offline = false;
            this.offlineRetry = undefined;
            this.updateConnection(wasOffline);
        };
        this.source.socket.on('connect_error', update);
        window.addEventListener('offline', offline);
        window.addEventListener('online', online);
        this.listeners.pushAll([
            this.source.onReloadRequired(() => {
                this.reloadRequired = true;
                this.updateConnection();
            }),
            this.source.onSocketDidOpen(() => {
                this.offlineRetry = undefined;
                if (this.state && this.pollTimer !== undefined && this.source.socket.connected) {
                    this.notifyRestored();
                }
                update();
            }),
            this.source.onSocketDidClose(update),
            Disposable.create(() => this.source.socket.off('connect_error', update)),
            Disposable.create(() => window.removeEventListener('offline', offline)),
            Disposable.create(() => window.removeEventListener('online', online))
        ]);
        void this.request('status');
        this.updateConnection();
    }

    onStart(): void {
        this.command = this.commands.registerCommand({ id: 'arkcode.remote.reconnect', label: 'Reconnect to Remote' }, {
            isVisible: () => this.disconnected,
            isEnabled: () => this.canRetry(),
            execute: () => this.retry()
        });
        this.render();
    }

    onStop(): void {
        this.command?.dispose();
        this.stopMonitoring();
    }

    private stopMonitoring(): void {
        this.listeners.dispose();
        this.cancelRequest();
        this.reloadRequired = false;
        this.state = undefined;
        this.endOutage();
    }

    private notifyRestored(): void {
        // Only the workspace socket can confirm recovery of a replacement SSH tunnel.
        void this.recovery.recover(this.port, 'restored').catch(() => undefined);
    }

    private endOutage(): void {
        this.startupUntil = 0;
        window.clearInterval(this.pollTimer);
        this.pollTimer = undefined;
        // Keep the initial SSH identification request alive across the first socket open.
        if (this.state) {
            this.cancelRequest();
            this.state = { name: this.state.name, phase: 'connected', attempt: 0 };
        }
        if (this.reloadRequired) {
            this.render();
            this.requestReload();
        } else {
            this.banner?.element.remove();
            this.banner = undefined;
        }
    }

    private get needsReload(): boolean {
        return this.reloadRequired && !this.offline && this.source.socket.connected;
    }

    private requestReload(manual = false): void {
        if (!this.needsReload || !this.active || (!manual && this.reloadRequested)) {
            return;
        }
        // Electron may veto or defer navigation. Leave the manual action available until unload.
        this.reloadRequested = true;
        window.electronTheiaCore.requestReload();
    }

    private closeRemote(): void {
        if (this.command) {
            void this.commands.executeCommand('remote.disconnect');
            return;
        }
        const localPort = getLocalPort();
        if (localPort) {
            const target = new URL(window.location.href);
            target.search = new URLSearchParams({ port: localPort }).toString();
            target.hash = '';
            window.electronTheiaCore.requestReload(target.href);
        }
    }

    private updateConnection(backOnline = false): void {
        if (!this.offline && this.source.socket.connected) {
            this.endOutage();
            return;
        }
        if (this.pollTimer === undefined || backOnline) {
            this.graceUntil = Date.now() + SOCKET_GRACE_MS;
        }
        if (this.pollTimer === undefined) {
            this.pollTimer = window.setInterval(() => this.poll(), 1000);
            // The last state may predate a successful socket recovery on another page.
            if (!this.pending) {
                void this.request('status');
            }
        } else if (backOnline && this.retrying && this.pending?.action !== 'pause' && this.pending?.action !== 'retry') {
            void this.request('online');
        }
        this.render();
    }

    private poll(): void {
        this.render();
        if (this.pending) {
            return;
        }
        const phase = this.state?.phase;
        const auto = phase === 'waiting' || (phase === 'connected' && Date.now() >= this.graceUntil);
        void this.request(!this.offline && auto ? 'auto' : 'status');
    }

    private cancelRequest(): void {
        window.clearTimeout(this.pending?.timeout);
        this.pending = undefined;
    }

    private async request(action: RecoveryAction): Promise<void> {
        // User actions supersede polls. Discard responses after timeout, recovery or teardown.
        this.cancelRequest();
        const request = { action, timeout: window.setTimeout(() => this.cancelRequest(), 5000) };
        this.pending = request;
        if (action === 'retry' || action === 'pause') {
            this.render();
        }
        let state: RecoveryState | undefined;
        try {
            state = await this.recovery.recover(this.port, action);
            if (this.pending !== request) {
                return;
            }
        } catch {
            // A temporary local RPC outage can be retried by the next outage poll.
            return;
        } finally {
            if (this.pending === request) {
                this.cancelRequest();
            }
        }
        const previous = this.state;
        if (!state || state.phase === 'closed') {
            this.stopMonitoring();
            const last = state ?? previous;
            if (last) {
                this.state = { name: last.name, phase: 'closed', attempt: last.attempt };
                this.render();
            }
            return;
        }
        this.state = state;
        if (!previous) {
            this.source.enableSshRecovery();
            if (state.phase === 'connected' && state.attempt > 0 && this.source.socket.connected) {
                this.notifyRestored();
            }
        }
        if (this.pollTimer === undefined) {
            return;
        }
        if (state.phase === 'connected' && previous && previous.phase !== 'connected') {
            this.graceUntil = Date.now() + SOCKET_GRACE_MS;
        }
        const manual = this.offlineRetry === 'requested';
        if (manual && state.phase !== 'connecting') {
            this.offlineRetry = 'finished';
        }
        this.render();
        if (!this.offline && state.phase === 'waiting' && action === 'status') {
            void this.request('auto');
        } else if ((!this.offline || manual) && state.phase === 'connected' && !this.source.socket.connected && !this.source.socket.active) {
            // Socket.IO stops reconnecting after a server-initiated disconnect.
            this.source.socket.connect();
        }
    }

    private get disconnected(): boolean {
        return !!this.state && this.pollTimer !== undefined && !this.source.socket.connected;
    }

    private get retrying(): boolean {
        const phase = this.state?.phase;
        return phase === 'waiting' || phase === 'connecting' || phase === 'connected';
    }

    private canRetry(): boolean {
        return this.disconnected && this.state?.phase !== 'closed'
            && this.state?.phase !== 'connecting' && this.pending?.action !== 'retry' && this.pending?.action !== 'pause';
    }

    private retry(): void {
        if (this.canRetry()) {
            this.offlineRetry = this.offline ? 'requested' : undefined;
            void this.request('retry');
        }
    }

    private render(): void {
        const state = this.state;
        if (!state || !document.body || (this.pollTimer === undefined && !this.needsReload && state.phase !== 'closed')) {
            return;
        }
        if (!this.banner && state.phase === 'connected' && !this.offline && Date.now() < this.startupUntil) {
            return;
        }
        const banner = this.banner ??= this.createBanner();
        const phase = this.needsReload ? 'reload'
            : this.pending?.action === 'retry' ? 'connecting'
            : this.offline && !this.offlineRetry && state.phase !== 'closed' ? 'offline' : state.phase;
        banner.element.dataset.phase = phase;
        const status = `${state.name}: ${messages[phase]}`;
        if (banner.status.textContent !== status) {
            banner.status.textContent = status;
        }
        const countdown = !this.offline && state.phase === 'waiting' && state.retryAt
            ? ` · Retry in ${Math.max(0, Math.ceil((state.retryAt - Date.now()) / 1000))}s` : '';
        banner.detail.hidden = phase === 'reload' || phase === 'closed';
        banner.detail.textContent = `Attempts: ${state.attempt}${countdown}`;
        banner.retry.textContent = phase === 'reload' ? 'Reload Workspace' : 'Reconnect Now';
        banner.retry.hidden = phase !== 'reload' && !this.disconnected;
        banner.retry.disabled = phase !== 'reload' && !this.canRetry();
        banner.pause.hidden = !this.disconnected || !this.retrying;
        banner.pause.disabled = this.pending?.action === 'pause';
    }

    private createBanner() {
        const element = document.createElement('section');
        element.className = 'arkcode-ssh-recovery';
        element.setAttribute('aria-label', 'Remote connection');
        const status = document.createElement('span');
        status.setAttribute('role', 'status');
        const detail = document.createElement('span');
        element.append(status, detail);
        const button = (label: string, action: () => void, primary = false) => {
            const control = document.createElement('button');
            control.type = 'button';
            control.className = primary ? 'theia-button' : 'theia-button secondary';
            control.textContent = label;
            control.onclick = action;
            element.append(control);
            return control;
        };
        const retry = button('Reconnect Now', () => this.needsReload ? this.requestReload(true) : this.retry(), true);
        const pause = button('Pause', () => void this.request('pause'));
        button('Close Remote Connection', () => this.closeRemote());
        document.body.append(element);
        return { element, status, detail, retry, pause };
    }
}
