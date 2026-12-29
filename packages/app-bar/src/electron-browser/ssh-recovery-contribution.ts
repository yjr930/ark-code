import { CommandRegistry, Disposable, DisposableCollection } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { getCurrentPort, getLocalPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { MessageService } from '@theia/core/lib/common/message-service';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { RecoveryAction, RecoveryState, SshRecovery } from '../common/ssh-recovery';
import { RemoteRequestMonitor } from './remote-request-monitor';
import { SshConnectionSource } from './ssh-connection-source';
import '../../src/electron-browser/ssh-recovery.css';

const SOCKET_GRACE_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;
const RECHECK_INTERVAL_MS = 5_000;
const ACTIVITY_NOTICE_MS = 15_000;
const ACTIVITY_COOLDOWN_MS = 60_000;
const ACTIVITY_DURATION_MS = 8_000;
const reconnectAction = 'Reconnect Now';
const closeAction = 'Close Remote Connection';
const userActions: ReadonlySet<RecoveryAction> = new Set(['retry', 'pause']);
const messages: Record<RecoveryState['phase'] | 'offline' | 'reload' | 'timeout' | 'activity', string> = {
    offline: 'Offline. Waiting for network…',
    reload: 'Remote workspace needs to reload',
    timeout: 'Local backend not responding',
    connected: 'SSH connected. Waiting for the workspace…',
    waiting: 'SSH disconnected',
    connecting: 'Reconnecting to SSH…',
    activity: 'Waiting for the remote workspace…',
    paused: 'Automatic reconnection paused',
    authentication: 'SSH authentication required',
    failed: 'SSH reconnection failed',
    closed: 'SSH connection closed'
};

@injectable()
export class SshRecoveryContribution implements FrontendApplicationContribution {
    @inject(SshRecovery)
    protected readonly recovery: SshRecovery;

    @inject(SshConnectionSource)
    protected readonly source: SshConnectionSource;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    @inject(RemoteRequestMonitor)
    protected readonly requests: RemoteRequestMonitor;

    @inject(MessageService)
    @optional()
    protected readonly messageService?: MessageService;

    private activityNotice?: Disposable;
    private stallNotified = false;
    private lastNotice = Number.NEGATIVE_INFINITY;
    private readonly listeners = new DisposableCollection();
    private readonly commandDisposables = new DisposableCollection();
    private port: number;
    private state?: RecoveryState;
    private offline = false;
    private offlineRetry?: 'requested' | 'finished';
    private active = true;
    private remotePage = false;
    private reloadRequired = false;
    private reloadRequested = false;
    private requestFailed = false;
    private stateStale = false;
    private restoredRequest = 0;
    private startupUntil = 0;
    private graceUntil = 0;
    private lastRecheck = Number.NEGATIVE_INFINITY;
    private pollTimer?: number;
    private pending?: { action: RecoveryAction; timeout: number };
    private banner?: ReturnType<SshRecoveryContribution['createBanner']>;

    // A previous contribution's initialize() can be waiting for the remote backend.
    @postConstruct()
    protected init(): void {
        const port = getCurrentPort();
        const localPort = getLocalPort();
        if (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535
            || !localPort || !/^\d+$/.test(localPort) || Number(localPort) < 1 || Number(localPort) > 65535) {
            return;
        }
        this.remotePage = true;
        this.port = Number(port);
        this.offline = navigator.onLine === false;
        // Hook the existing socket before the first recovery reply so a dead tunnel is detected during startup.
        this.source.enableSshRecovery();
        this.listeners.push(Disposable.create(() => this.source.dispose?.()));
        if (this.requests) {
            this.listeners.push(this.requests.onDidChange(() => this.render()));
        }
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
            this.stateStale = true;
            this.clearRequestFailure();
            this.updateConnection();
        };
        const online = () => {
            const wasOffline = this.offline;
            const polling = this.pollTimer !== undefined;
            this.offline = false;
            this.offlineRetry = undefined;
            this.clearRequestFailure();
            const allowed = this.consumeRecheck();
            if (allowed) {
                this.source.checkLiveness?.();
            }
            this.updateConnection(wasOffline);
            if (allowed && !polling && this.remotePage && !this.offline && this.source.socket.connected
                && this.pollTimer === undefined && !this.pending) {
                void this.request('status');
            }
        };
        const focus = () => this.recheck();
        const visibilitychange = () => {
            if (document.visibilityState !== undefined && document.visibilityState !== 'visible') {
                return;
            }
            this.recheck();
        };
        this.source.socket.on('connect_error', update);
        window.addEventListener('offline', offline);
        window.addEventListener('online', online);
        window.addEventListener('focus', focus);
        if (typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', visibilitychange);
        }
        this.listeners.pushAll([
            this.source.onReloadRequired(() => {
                this.reloadRequired = true;
                this.updateConnection();
            }),
            this.source.onSocketDidOpen(() => {
                this.offlineRetry = undefined;
                this.clearRequestFailure();
                if (this.state && this.pollTimer !== undefined && this.source.socket.connected) {
                    this.notifyRestored();
                }
                update();
            }),
            this.source.onSocketDidClose(() => {
                // Every disconnect and reconnect episode gets one automatic reload attempt.
                this.reloadRequested = false;
                this.restoredRequest++;
                this.stateStale = true;
                this.clearRequestFailure();
                update();
            }),
            Disposable.create(() => this.source.socket.off('connect_error', update)),
            Disposable.create(() => window.removeEventListener('offline', offline)),
            Disposable.create(() => window.removeEventListener('online', online)),
            Disposable.create(() => window.removeEventListener('focus', focus)),
            Disposable.create(() => {
                if (typeof document.removeEventListener === 'function') {
                    document.removeEventListener('visibilitychange', visibilitychange);
                }
            })
        ]);
        void this.request('status');
        this.updateConnection();
    }

    onStart(): void {
        const visible = () => this.remotePage;
        this.commandDisposables.pushAll([
            this.commands.registerCommand({ id: 'arkcode.remote.reconnect', label: 'Reconnect to Remote', category: 'Remote' }, {
                isVisible: visible,
                isEnabled: visible,
                execute: () => {
                    void this.reconnectNow();
                }
            }),
            this.commands.registerCommand({ id: 'arkcode.remote.reload', label: 'Reload Remote Workspace', category: 'Remote' }, {
                isVisible: visible,
                isEnabled: visible,
                execute: () => window.electronTheiaCore.requestReload()
            }),
            this.commands.registerCommand({ id: 'arkcode.remote.reset', label: 'Reset Remote Connection', category: 'Remote' }, {
                isVisible: visible,
                isEnabled: visible,
                execute: () => this.resetRemote()
            }),
            this.commands.registerCommand({ id: 'arkcode.remote.disconnect', label: 'Close Remote Connection', category: 'Remote' }, {
                isVisible: visible,
                isEnabled: visible,
                execute: () => this.closeRemote()
            })
        ]);
        this.render();
        if (this.remotePage && typeof window.dispatchEvent === 'function') {
            try {
                window.dispatchEvent(new Event('arkcode:remote-ready'));
            } catch {
                // Readiness only hides the preload recovery overlay.
            }
        }
    }

    onStop(): void {
        this.commandDisposables.dispose();
        this.stopMonitoring();
    }

    private stopMonitoring(): void {
        this.active = false;
        this.listeners.dispose();
        this.dismissActivity();
        this.cancelRequest();
        this.restoredRequest++;
        this.state = undefined;
        this.endOutage();
    }

    private notifyRestored(): void {
        // Only the workspace socket can confirm recovery of a replacement SSH tunnel.
        const ticket = ++this.restoredRequest;
        void this.recovery.recover(this.port, 'restored').then(state => {
            if (ticket !== this.restoredRequest || !state) {
                return;
            }
            this.clearRequestFailure();
            if (state.phase === 'closed') {
                this.stopMonitoring();
                this.state = { name: state.name, phase: 'closed', attempt: state.attempt };
                this.render();
                return;
            }
            this.state = state;
            this.stateStale = false;
            if (state.phase === 'connected' && !this.offline && this.source.socket.connected) {
                this.endOutage();
            } else {
                this.startPolling();
                this.render();
            }
        }).catch(() => undefined);
    }

    private endOutage(): void {
        this.startupUntil = 0;
        window.clearInterval(this.pollTimer);
        this.pollTimer = undefined;
        // Keep the initial SSH identification request alive across the first socket open.
        if (this.state) {
            this.cancelRequest();
        }
        if (this.reloadRequired && this.state) {
            this.render();
            this.requestReload();
        } else {
            this.banner?.element.remove();
            this.banner = undefined;
        }
    }

    private startPolling(): void {
        if (this.pollTimer === undefined) {
            this.pollTimer = window.setInterval(() => this.poll(), 1000);
        }
    }

    private clearRequestFailure(): void {
        if (this.requestFailed) {
            this.requestFailed = false;
        }
    }

    private consumeRecheck(): boolean {
        const now = Date.now();
        if (now - this.lastRecheck < RECHECK_INTERVAL_MS) {
            return false;
        }
        this.lastRecheck = now;
        return true;
    }

    private recheck(): void {
        if (!this.consumeRecheck()) {
            return;
        }
        this.source.checkLiveness?.();
        if (!this.remotePage) {
            return;
        }
        if (!this.offline && this.source.socket.connected && this.pollTimer === undefined) {
            this.updateConnection();
            if (!this.pending) {
                void this.request('status');
            }
            return;
        }
        this.updateConnection();
    }

    private get needsReload(): boolean {
        return this.reloadRequired && !this.offline && this.source.socket.connected;
    }

    private get activityElapsed(): number {
        const activity = this.requests?.activity;
        if (!activity || activity.pending <= 0) {
            return 0;
        }
        return Math.max(0, activity.oldestMs);
    }

    private get slowPending(): boolean {
        return this.activityElapsed >= ACTIVITY_NOTICE_MS && this.source.socket.connected
            && !this.offline && this.state?.phase === 'connected' && this.pollTimer === undefined
            && !this.pending && !this.requestFailed && !this.needsReload;
    }

    private dismissActivity(): void {
        const notice = this.activityNotice;
        this.activityNotice = undefined;
        notice?.dispose();
    }

    private updateActivity(host: string): void {
        // A status recheck can temporarily suppress actions without ending the RPC stall.
        if (this.activityElapsed < ACTIVITY_NOTICE_MS) {
            this.stallNotified = false;
        }
        if (!this.slowPending) {
            this.dismissActivity();
            return;
        }
        const now = Date.now();
        if (!this.messageService || this.stallNotified || now - this.lastNotice < ACTIVITY_COOLDOWN_MS) {
            return;
        }
        this.stallNotified = true;
        this.lastNotice = now;
        void this.showActivity(this.messageService, host);
    }

    private async showActivity(service: MessageService, host: string): Promise<void> {
        let cancel: (() => void) | undefined;
        const timer = window.setTimeout(() => this.dismissActivity(), ACTIVITY_DURATION_MS);
        const notice = this.activityNotice = Disposable.create(() => {
            window.clearTimeout(timer);
            cancel?.();
        });
        try {
            const progress = await service.showProgress({
                text: `${host}: ${messages.activity}`,
                actions: [reconnectAction, closeAction],
                options: { cancelable: false }
            });
            if (this.activityNotice !== notice) {
                progress.cancel();
                return;
            }
            cancel = () => progress.cancel();
            const action = await progress.result;
            if (this.activityNotice !== notice || !this.slowPending) {
                return;
            }
            if (action === reconnectAction) {
                this.retry();
            } else if (action === closeAction) {
                this.closeRemote();
            }
        } catch {
            // Notification failures must not interrupt SSH monitoring.
        } finally {
            if (this.activityNotice === notice) {
                this.dismissActivity();
            }
        }
    }

    private requestReload(manual = false): void {
        if (!this.needsReload || !this.active || (!manual && this.reloadRequested)) {
            return;
        }
        // Electron may veto or defer navigation. Leave the manual action available until unload.
        this.reloadRequested = true;
        // A same-URL reload bypasses Electron main approval, so a dead remote channel cannot block it.
        if (typeof window.location.reload === 'function') {
            window.location.reload();
            return;
        }
        window.electronTheiaCore.requestReload();
    }

    private hasRemoteDisconnectCommand(): boolean {
        if (typeof this.commands.getCommand === 'function') {
            return this.commands.getCommand('remote.disconnect') !== undefined;
        }
        if (Array.isArray(this.commands.commandIds)) {
            return this.commands.commandIds.includes('remote.disconnect');
        }
        return typeof this.commands.executeCommand === 'function';
    }

    private closeRemote(): void {
        if (this.hasRemoteDisconnectCommand()) {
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

    private shouldRequestOnline(): boolean {
        const phase = this.state?.phase;
        if (phase === 'paused' || phase === 'closed') {
            return false;
        }
        if (!this.state || this.stateStale) {
            return true;
        }
        return phase === 'failed' || phase === 'waiting' || this.retrying;
    }

    private updateConnection(backOnline = false): void {
        if (!this.offline && this.source.socket.connected) {
            if (this.state?.phase === 'connected') {
                this.endOutage();
            } else if (this.state) {
                this.startPolling();
                this.render();
            }
            if (backOnline && this.shouldRequestOnline() && this.pending?.action !== 'pause' && this.pending?.action !== 'retry') {
                void this.request('online');
            }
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
        } else if (backOnline && this.shouldRequestOnline() && this.pending?.action !== 'pause' && this.pending?.action !== 'retry') {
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
        const request: { action: RecoveryAction; timeout: number } = { action, timeout: 0 };
        request.timeout = window.setTimeout(() => {
            if (this.pending !== request) {
                return;
            }
            this.pending = undefined;
            if (userActions.has(action)) {
                this.requestFailed = true;
                // Keep refreshing so a later backend reply clears the failure notice.
                this.startPolling();
            }
            this.render();
        }, REQUEST_TIMEOUT_MS);
        this.pending = request;
        if (action === 'retry' || action === 'pause') {
            this.render();
        }
        let state: RecoveryState | undefined;
        try {
            state = await this.recovery.recover(this.port, action);
        } catch {
            if (this.pending === request) {
                this.cancelRequest();
                if (userActions.has(action)) {
                    this.requestFailed = true;
                    this.startPolling();
                    this.render();
                }
            }
            return;
        }
        if (this.pending !== request) {
            return;
        }
        this.cancelRequest();
        this.clearRequestFailure();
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
        this.stateStale = false;
        if (!previous && state.phase === 'connected' && state.attempt > 0 && this.source.socket.connected) {
            this.notifyRestored();
        }
        if (state.phase === 'connected' && previous && previous.phase !== 'connected') {
            this.graceUntil = Date.now() + SOCKET_GRACE_MS;
        }
        const manual = this.offlineRetry === 'requested';
        if (manual && state.phase !== 'connecting') {
            this.offlineRetry = 'finished';
        }
        if (state.phase === 'connected' && !this.offline && this.source.socket.connected) {
            this.endOutage();
            return;
        }
        this.startPolling();
        this.render();
        if (!this.offline && state.phase === 'waiting' && action === 'status') {
            void this.request('auto');
        } else if ((!this.offline || manual) && state.phase === 'connected' && !this.source.socket.connected) {
            // Socket.IO keeps a backoff while reconnecting and stops entirely after a server-initiated disconnect.
            this.source.reconnectNow?.();
            if (!this.source.socket.active) {
                this.source.socket.connect();
            }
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
        const phase = this.state?.phase;
        if (!phase || phase === 'closed') {
            return false;
        }
        return this.pending?.action !== 'retry' && this.pending?.action !== 'pause';
    }

    private reconnectNow(): Promise<void> {
        this.offlineRetry = this.offline ? 'requested' : undefined;
        return this.request('retry');
    }

    private async resetRemote(): Promise<void> {
        let timer: number | undefined;
        try {
            await Promise.race([
                this.reconnectNow().catch(() => undefined),
                new Promise<void>(resolve => { timer = window.setTimeout(resolve, REQUEST_TIMEOUT_MS); })
            ]);
        } catch {
            // A failed retry request still reloads the page to reconnect on the same tunnel port.
        } finally {
            if (timer !== undefined) {
                window.clearTimeout(timer);
            }
        }
        // The reload reconnects to the same tunnel port while the fresh SSH attempt and remote setup continue in the local backend.
        window.electronTheiaCore.requestReload();
    }

    private retry(): void {
        if (this.canRetry()) {
            this.offlineRetry = this.offline ? 'requested' : undefined;
            void this.request('retry');
        }
    }

    private render(): void {
        const state = this.state;
        if (!state || !document.body) {
            return;
        }
        const showPending = this.requestFailed || this.pending?.action === 'retry' || this.pending?.action === 'pause';
        this.updateActivity(state.name);
        if (this.pollTimer === undefined && !this.needsReload && state.phase !== 'closed' && !showPending) {
            return;
        }
        if (!this.banner && state.phase === 'connected' && !this.offline && !showPending && Date.now() < this.startupUntil) {
            return;
        }
        const banner = this.banner ??= this.createBanner();
        const phase = this.needsReload ? 'reload'
            : this.pending?.action === 'retry' ? 'connecting'
            : state.phase === 'closed' ? 'closed'
            : this.requestFailed ? 'timeout'
            : this.offline && !this.offlineRetry ? 'offline' : state.phase;
        banner.element.dataset.phase = phase;
        const status = `${state.name}: ${messages[phase]}`;
        if (banner.status.textContent !== status) {
            banner.status.textContent = status;
        }
        const countdown = !this.offline && state.phase === 'waiting' && state.retryAt
            ? ` · Retry in ${Math.max(0, Math.ceil((state.retryAt - Date.now()) / 1000))}s` : '';
        banner.detail.hidden = phase === 'reload' || phase === 'closed';
        banner.detail.textContent = `Attempts: ${state.attempt}${countdown}`;
        banner.retry.textContent = phase === 'reload' ? 'Reload Workspace' : reconnectAction;
        banner.retry.hidden = phase === 'closed';
        banner.retry.disabled = phase !== 'reload' && phase !== 'timeout' && !this.canRetry();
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
        const retry = button(reconnectAction, () => this.needsReload ? this.requestReload(true) : this.retry(), true);
        const pause = button('Pause', () => void this.request('pause'));
        button(closeAction, () => this.closeRemote());
        document.body.append(element);
        return { element, status, detail, retry, pause };
    }
}
