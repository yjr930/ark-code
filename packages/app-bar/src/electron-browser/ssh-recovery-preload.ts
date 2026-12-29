import { PreloadContribution } from '@theia/core/lib/browser/preload/preloader';
import { LocalConnectionProvider, ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { RecoveryAction, RecoveryState, SshRecovery, sshRecoveryPath } from '../common/ssh-recovery';

const POLL_INTERVAL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 5_000;
const READY_EVENT = 'arkcode:remote-ready';
const STYLE_ID = 'arkcode-ssh-preload-style';
const reconnectAction = 'Reconnect Now';
const closeAction = 'Close Remote Connection';

export type PreloadPhase = RecoveryState['phase'] | 'offline';

export const preloadMessages: Record<PreloadPhase, string> = {
    offline: 'Offline. Waiting for network…',
    connected: 'SSH connected. Loading remote workspace…',
    waiting: 'SSH disconnected',
    connecting: 'Reconnecting to SSH…',
    paused: 'Automatic reconnection paused',
    authentication: 'SSH authentication required',
    failed: 'SSH reconnection failed',
    closed: 'SSH connection closed'
};

const preloadStyles = `
.arkcode-ssh-preload {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  padding: 24px;
  background: rgba(0, 0, 0, 0.35);
  font-family: var(--theia-ui-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 13px;
  pointer-events: none;
}
.arkcode-ssh-preload-panel {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  min-width: min(320px, 100%);
  max-width: min(520px, 100%);
  padding: 20px 24px;
  border: 1px solid var(--theia-widget-border, rgba(128, 128, 128, 0.35));
  border-radius: 8px;
  background: var(--theia-editorWidget-background, #252526);
  color: var(--theia-editorWidget-foreground, #cccccc);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
}
.arkcode-ssh-preload-title {
  font-size: 15px;
  font-weight: 600;
}
.arkcode-ssh-preload-status {
  line-height: 18px;
  overflow-wrap: anywhere;
}
.arkcode-ssh-preload-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}
.arkcode-ssh-preload-actions button {
  padding: 4px 12px;
  border: 1px solid var(--theia-button-border, transparent);
  border-radius: 3px;
  background: var(--theia-button-background, #0e639c);
  color: var(--theia-button-foreground, #ffffff);
  font: inherit;
  cursor: pointer;
}
.arkcode-ssh-preload-actions button.secondary {
  background: var(--theia-button-secondaryBackground, #5f6a79);
  color: var(--theia-button-secondaryForeground, #ffffff);
}
.arkcode-ssh-preload-actions button:disabled {
  opacity: 0.6;
  cursor: default;
}
`;

export interface RecoveryPorts {
    port: number;
    localPort: number;
}

function isValidPort(value: string | null | undefined): value is string {
    return !!value && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
}

/**
 * Reads the remote window port parameters. A valid `localPort` marks a workspace
 * that connects through a local SSH tunnel.
 */
export function readRemotePorts(search: string | undefined): RecoveryPorts | undefined {
    let params: URLSearchParams;
    try {
        params = new URLSearchParams(search ?? '');
    } catch {
        return undefined;
    }
    const port = params.get('port');
    const localPort = params.get('localPort');
    if (!isValidPort(port) || !isValidPort(localPort)) {
        return undefined;
    }
    return { port: Number(port), localPort: Number(localPort) };
}

export interface SshRecoveryWatchdogOptions {
    window: Window;
    document: Document;
    port: number;
    localPort: number;
    recover?: (action: RecoveryAction) => Promise<RecoveryState | undefined>;
}

export interface SshRecoveryWatchdogHandle {
    stop(): void;
    readonly phase: PreloadPhase;
}

/**
 * Runs a lightweight recovery loop in the preload container and renders a DOM overlay
 * until the frontend announces that it is ready. It must never block preload.
 */
export function startSshRecoveryWatchdog(options: SshRecoveryWatchdogOptions): SshRecoveryWatchdogHandle {
    const win = options.window;
    const doc = options.document;
    const recover = options.recover;
    let active = true;
    let ready = false;
    let phase: PreloadPhase = online() ? 'connecting' : 'offline';
    let hostName = '';
    let retryPending = false;
    let inFlight = 0;
    let sequence = 0;
    let pollTimer: number | undefined;
    let overlay: HTMLElement | undefined;
    let statusElement: HTMLElement | undefined;
    let retryButton: HTMLButtonElement | undefined;
    let styleElement: HTMLElement | undefined;

    function online(): boolean {
        const navigator = win.navigator ?? (typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : undefined);
        return navigator?.onLine !== false;
    }

    function setIntervalFn(callback: () => void, timeout: number): number {
        const fn = typeof win.setInterval === 'function' ? win.setInterval.bind(win) : globalThis.setInterval.bind(globalThis);
        return fn(callback, timeout) as unknown as number;
    }

    function clearIntervalFn(id: number): void {
        const fn = typeof win.clearInterval === 'function' ? win.clearInterval.bind(win) : globalThis.clearInterval.bind(globalThis);
        fn(id);
    }

    function setTimeoutFn(callback: () => void, timeout: number): number {
        const fn = typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : globalThis.setTimeout.bind(globalThis);
        return fn(callback, timeout) as unknown as number;
    }

    function clearTimeoutFn(id: number): void {
        const fn = typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : globalThis.clearTimeout.bind(globalThis);
        fn(id);
    }

    function runRecover(action: RecoveryAction): Promise<RecoveryState | undefined> {
        if (typeof recover !== 'function') {
            return Promise.resolve(undefined);
        }
        let call: Promise<RecoveryState | undefined>;
        try {
            call = Promise.resolve(recover(action));
        } catch {
            return Promise.resolve(undefined);
        }
        let timer: number | undefined;
        const timed = new Promise<undefined>(resolve => {
            timer = setTimeoutFn(() => resolve(undefined), REQUEST_TIMEOUT_MS);
        });
        return Promise.race([call.then(value => value, () => undefined), timed]).then(result => {
            if (timer !== undefined) {
                clearTimeoutFn(timer);
            }
            return result;
        });
    }

    function applyState(next: RecoveryState): void {
        phase = next.phase;
        hostName = typeof next.name === 'string' ? next.name : '';
        if (phase === 'closed') {
            stopPolling();
        }
    }

    function requestAction(action: RecoveryAction, manual = false): void {
        if (!active || ready || phase === 'closed') {
            return;
        }
        if (manual) {
            if (retryPending) {
                return;
            }
            retryPending = true;
            renderOverlay();
        } else {
            if (retryPending) {
                return;
            }
            inFlight++;
        }
        const token = ++sequence;
        void runRecover(action).then(next => {
            if (manual) {
                retryPending = false;
            } else {
                inFlight--;
            }
            if (!active || ready) {
                return;
            }
            if (token === sequence && next) {
                applyState(next);
            }
            renderOverlay();
        });
    }

    function poll(): void {
        if (!active || ready || retryPending || inFlight > 0) {
            return;
        }
        requestAction('status');
    }

    function schedulePolling(): void {
        if (!active || ready || pollTimer !== undefined) {
            return;
        }
        pollTimer = setIntervalFn(() => poll(), POLL_INTERVAL_MS);
    }

    function stopPolling(): void {
        if (pollTimer === undefined) {
            return;
        }
        clearIntervalFn(pollTimer);
        pollTimer = undefined;
    }

    function injectStyle(): void {
        if (styleElement || typeof doc.createElement !== 'function') {
            return;
        }
        if (typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ID)) {
            return;
        }
        const style = doc.createElement('style');
        style.id = STYLE_ID;
        style.textContent = preloadStyles;
        const parent = doc.head ?? doc.documentElement ?? doc.body;
        if (parent && typeof parent.append === 'function') {
            parent.append(style);
            styleElement = style;
        }
    }

    function statusText(): string {
        const message = preloadMessages[phase] ?? preloadMessages.connecting;
        return hostName ? `${hostName}: ${message}` : message;
    }

    function renderOverlay(): void {
        if (!statusElement || !overlay) {
            return;
        }
        const text = statusText();
        if (statusElement.textContent !== text) {
            statusElement.textContent = text;
        }
        if (overlay.dataset) {
            overlay.dataset.phase = phase;
        }
        if (retryButton) {
            retryButton.textContent = reconnectAction;
            retryButton.disabled = retryPending || phase === 'closed';
        }
    }

    function setAttribute(element: HTMLElement, name: string, value: string): void {
        if (typeof element.setAttribute === 'function') {
            element.setAttribute(name, value);
        }
    }

    function ensureOverlay(): void {
        if (!active || ready || overlay) {
            return;
        }
        if (!doc || typeof doc.createElement !== 'function') {
            return;
        }
        const body = doc.body ?? doc.documentElement;
        if (!body) {
            if (doc.readyState === 'loading' && typeof doc.addEventListener === 'function') {
                doc.addEventListener('DOMContentLoaded', ensureOverlay);
            }
            return;
        }
        injectStyle();
        const container = doc.createElement('div');
        container.className = 'arkcode-ssh-preload';
        setAttribute(container, 'role', 'dialog');
        setAttribute(container, 'aria-label', 'Remote connection');
        const panel = doc.createElement('div');
        panel.className = 'arkcode-ssh-preload-panel';
        const title = doc.createElement('div');
        title.className = 'arkcode-ssh-preload-title';
        title.textContent = 'Remote Connection';
        const status = doc.createElement('span');
        status.className = 'arkcode-ssh-preload-status';
        setAttribute(status, 'role', 'status');
        const actions = doc.createElement('div');
        actions.className = 'arkcode-ssh-preload-actions';
        const retry = doc.createElement('button');
        retry.type = 'button';
        retry.className = 'theia-button arkcode-ssh-preload-retry';
        retry.textContent = reconnectAction;
        retry.onclick = () => requestAction('retry', true);
        const close = doc.createElement('button');
        close.type = 'button';
        close.className = 'theia-button secondary arkcode-ssh-preload-close';
        close.textContent = closeAction;
        close.onclick = closeRemote;
        if (typeof actions.append === 'function') {
            actions.append(retry, close);
        }
        if (typeof panel.append === 'function') {
            panel.append(title, status, actions);
        }
        if (typeof container.append === 'function') {
            container.append(panel);
        }
        if (typeof body.append === 'function') {
            body.append(container);
            overlay = container;
            statusElement = status;
            retryButton = retry;
            renderOverlay();
        }
    }

    function closeRemote(): void {
        let target: URL;
        try {
            target = new URL(win.location.href);
        } catch {
            return;
        }
        target.search = new URLSearchParams({ port: String(options.localPort) }).toString();
        target.hash = '';
        const core = win.electronTheiaCore;
        if (core && typeof core.requestReload === 'function') {
            try {
                core.requestReload(target.href);
                return;
            } catch {
                // Fall through to a direct navigation.
            }
        }
        try {
            win.location.href = target.href;
        } catch {
            // Navigation errors must not break the preload watchdog.
        }
    }

    function finish(): void {
        if (!active) {
            return;
        }
        active = false;
        ready = true;
        stopPolling();
        detachListeners();
        if (overlay && typeof overlay.remove === 'function') {
            try {
                overlay.remove();
            } catch {
                // Ignore a detached overlay.
            }
        }
        overlay = undefined;
        statusElement = undefined;
        retryButton = undefined;
        if (styleElement && typeof styleElement.remove === 'function') {
            try {
                styleElement.remove();
            } catch {
                // Ignore a detached style element.
            }
        }
        styleElement = undefined;
    }

    const onReady = (): void => finish();
    const onOnline = (): void => {
        if (!active || ready) {
            return;
        }
        if (phase === 'offline') {
            phase = 'connecting';
            renderOverlay();
        }
        requestAction('online');
    };

    function attachListeners(): void {
        if (typeof win.addEventListener === 'function') {
            win.addEventListener('online', onOnline);
            win.addEventListener(READY_EVENT, onReady);
        }
    }

    function detachListeners(): void {
        if (typeof win.removeEventListener === 'function') {
            win.removeEventListener('online', onOnline);
            win.removeEventListener(READY_EVENT, onReady);
        }
        if (typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('DOMContentLoaded', ensureOverlay);
        }
    }

    attachListeners();
    ensureOverlay();
    schedulePolling();
    poll();

    return {
        stop: finish,
        get phase() {
            return phase;
        }
    };
}

export interface SshRecoveryProxy {
    recover(port: number, action: RecoveryAction): Promise<RecoveryState | undefined>;
}

/**
 * The preload watchdog and the frontend share one local connection channel per service path.
 * Opening a second channel with the same id throws in the channel multiplexer, so the
 * preload publishes its proxy for the frontend binding to reuse.
 */
const sharedRecoveryKey = '__arkSshRecovery';

type SharedRecoveryWindow = Window & { [sharedRecoveryKey]?: SshRecovery };

export function sharedSshRecovery(): SshRecovery | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    return (window as SharedRecoveryWindow)[sharedRecoveryKey];
}

/**
 * Preload contribution that keeps the recovery overlay and local backend recovery loop alive
 * while the remote frontend modules cannot start.
 */
@injectable()
export class SshRecoveryPreloadContribution implements PreloadContribution {
    @inject(LocalConnectionProvider)
    @optional()
    protected readonly connectionProvider?: ServiceConnectionProvider;

    private watchdog?: SshRecoveryWatchdogHandle;

    async initialize(): Promise<void> {
        try {
            if (this.watchdog || typeof window === 'undefined' || typeof document === 'undefined') {
                return;
            }
            const ports = readRemotePorts(window.location?.search);
            if (!ports) {
                return;
            }
            let recover: ((action: RecoveryAction) => Promise<RecoveryState | undefined>) | undefined;
            if (this.connectionProvider) {
                try {
                    const existing = sharedSshRecovery();
                    const proxy = existing ?? this.connectionProvider.createProxy<SshRecovery>(sshRecoveryPath);
                    if (proxy && typeof proxy.recover === 'function') {
                        (window as SharedRecoveryWindow)[sharedRecoveryKey] = proxy;
                        recover = action => proxy.recover(ports.port, action);
                    }
                } catch {
                    recover = undefined;
                }
            }
            this.watchdog = startSshRecoveryWatchdog({
                window,
                document,
                port: ports.port,
                localPort: ports.localPort,
                recover
            });
        } catch {
            // Preload failures must not block the frontend startup path.
        }
    }
}
