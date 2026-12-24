import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { getCurrentPort, getLocalPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { SshConnectionSource } from './ssh-connection-source';

const DEDUPE_WINDOW_MS = 10_000;
const DEDUPE_TTL_MS = 60_000;
const DEDUPE_MAX_ENTRIES = 50;
const RECONNECT_ACTION = 'Reconnect';
const RECONNECT_COMMAND = 'arkcode.remote.reconnect';
const cancellationNames: ReadonlySet<string> = new Set(['CancelError', 'CancellationError', 'AbortError']);
const cancellationMessages: ReadonlySet<string> = new Set(['cancelled', 'canceled', 'Canceled']);
const connectionFailurePattern = /reconnecting channel|transport close|transport error|ping timeout|websocket|socket hang up|connection (closed|lost|reset|refused)|not connected|networkerror|failed to fetch/i;

@injectable()
export class RemoteFailureContribution implements FrontendApplicationContribution {
    @inject(SshConnectionSource)
    protected readonly source: SshConnectionSource;

    @inject(MessageService)
    @optional()
    protected readonly messages: MessageService;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    private remotePage = false;
    private readonly shown = new Map<string, number>();

    onStart(): void {
        const port = getCurrentPort();
        const localPort = getLocalPort();
        if (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535
            || !localPort || !/^\d+$/.test(localPort) || Number(localPort) < 1 || Number(localPort) > 65535) {
            return;
        }
        this.remotePage = true;
        window.addEventListener('unhandledrejection', this.onUnhandledRejection);
    }

    onStop(): void {
        if (this.remotePage) {
            window.removeEventListener('unhandledrejection', this.onUnhandledRejection);
        }
        this.remotePage = false;
        this.shown.clear();
    }

    private readonly onUnhandledRejection = (event: PromiseRejectionEvent): void => {
        this.report(event?.reason);
    };

    private report(reason: unknown): void {
        const message = this.describe(reason);
        if (!message || this.cancelled(reason, message)) {
            return;
        }
        const connection = this.connectionFailed(message);
        const text = connection
            ? `Remote connection lost. The operation did not complete (${message}).`
            : `Operation failed: ${message}`;
        if (this.duplicate(text)) {
            return;
        }
        if (connection) {
            this.offerReconnect(text);
        } else {
            this.showFailure(text);
        }
    }

    private describe(reason: unknown): string {
        if (typeof reason === 'string') {
            return reason.trim();
        }
        if (reason && typeof reason === 'object') {
            const message = (reason as { message?: unknown }).message;
            if (message !== undefined && message !== null) {
                return String(message).trim();
            }
        }
        return '';
    }

    private cancelled(reason: unknown, message: string): boolean {
        if (cancellationMessages.has(message)) {
            return true;
        }
        if (reason && typeof reason === 'object') {
            const name = (reason as { name?: unknown }).name;
            if (typeof name === 'string' && cancellationNames.has(name)) {
                return true;
            }
        }
        return false;
    }

    private connectionFailed(message: string): boolean {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return true;
        }
        if (!this.source.socket.connected) {
            return true;
        }
        return connectionFailurePattern.test(message);
    }

    private duplicate(text: string): boolean {
        const now = Date.now();
        for (const [key, at] of this.shown) {
            if (now - at > DEDUPE_TTL_MS) {
                this.shown.delete(key);
            }
        }
        const last = this.shown.get(text);
        if (last !== undefined && now - last < DEDUPE_WINDOW_MS) {
            return true;
        }
        if (this.shown.size > DEDUPE_MAX_ENTRIES) {
            this.shown.clear();
        }
        this.shown.set(text, now);
        return false;
    }

    private offerReconnect(text: string): void {
        let pending: unknown;
        try {
            pending = this.messages?.error(text, RECONNECT_ACTION);
        } catch {
            return;
        }
        if (!isThenable(pending)) {
            return;
        }
        pending.then(action => {
            if (action !== RECONNECT_ACTION) {
                return;
            }
            let execution: unknown;
            try {
                execution = this.commands.executeCommand(RECONNECT_COMMAND);
            } catch {
                return;
            }
            if (isThenable(execution)) {
                execution.catch(() => undefined);
            }
        }).catch(() => undefined);
    }

    private showFailure(text: string): void {
        let pending: unknown;
        try {
            pending = this.messages?.error(text);
        } catch {
            return;
        }
        if (isThenable(pending)) {
            pending.catch(() => undefined);
        }
    }
}

function isThenable(value: unknown): value is Promise<any> {
    return !!value && typeof (value as Promise<any>).then === 'function';
}
