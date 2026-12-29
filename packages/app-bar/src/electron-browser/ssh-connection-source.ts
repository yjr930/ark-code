import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { ConnectionManagementMessages } from '@theia/core/lib/common/messaging/connection-management';
import { ElectronWebSocketConnectionSource } from '@theia/core/lib/electron-browser/messaging/electron-ws-connection-source';
import { inject, injectable } from '@theia/core/shared/inversify';

const HEARTBEAT_TIMEOUT_MS = 45_000;

interface ListenerTarget {
    on?(event: string, listener: () => void): unknown;
    off?(event: string, listener: () => void): unknown;
}

interface ManagerTarget extends ListenerTarget {
    engine?: ListenerTarget;
}

@injectable()
export class SshConnectionSource {
    private readonly reloadRequired = new Emitter<void>();
    readonly onReloadRequired: Event<void> = this.reloadRequired.event;

    private disposed = false;
    private channelExpired = false;
    private restoreReconnect?: () => void;
    private cancelReconnect?: () => void;
    private lastHeartbeat = 0;
    private heartbeatManager?: ManagerTarget;
    private heartbeatEngine?: ListenerTarget;

    constructor(@inject(ElectronWebSocketConnectionSource) private readonly source: ElectronWebSocketConnectionSource) {}

    get socket(): ElectronWebSocketConnectionSource['socket'] {
        return this.source.socket;
    }

    get onSocketDidOpen(): Event<void> {
        return this.source.onSocketDidOpen;
    }

    get onSocketDidClose(): Event<void> {
        return this.source.onSocketDidClose;
    }

    enableSshRecovery(): void {
        if (this.disposed || this.restoreReconnect) {
            return;
        }
        // Preload already owns the socket. Rebinding would open another one. Theia exposes
        // reconnect negotiation, the buffer and frontend ID only as protected members.
        // Hook this SSH instance at the method Theia looks up on each reconnect.
        const source = this.source;
        const original = source['negogiateReconnect'];
        const own = Object.hasOwn(source, 'negogiateReconnect');
        const hook = () => {
            if (!FrontendApplicationConfigProvider.get().reloadOnReconnect) {
                return original.call(source);
            }
            this.negotiateReconnect();
        };
        source['negogiateReconnect'] = hook;
        this.bindHeartbeats();
        this.restoreReconnect = () => {
            if (source['negogiateReconnect'] !== hook) {
                return;
            }
            if (own) {
                source['negogiateReconnect'] = original;
            } else {
                Reflect.deleteProperty(source, 'negogiateReconnect');
            }
        };
    }

    private readonly recordHeartbeat = (): void => {
        this.lastHeartbeat = Date.now();
    };

    private readonly onManagerOpen = (): void => {
        this.recordHeartbeat();
        this.attachEngine();
    };

    private bindHeartbeats(): void {
        let socket: { connected?: boolean; io?: ManagerTarget } | undefined;
        let manager: ManagerTarget | undefined;
        try {
            socket = this.socket as unknown as { connected?: boolean; io?: ManagerTarget };
            manager = socket?.io;
        } catch {
            return;
        }
        if (!socket) {
            return;
        }
        if (manager && manager !== this.heartbeatManager) {
            this.detachManager();
            try {
                manager.on?.('open', this.onManagerOpen);
                this.heartbeatManager = manager;
            } catch {
                this.heartbeatManager = undefined;
            }
        }
        if (socket.connected) {
            this.attachEngine(manager);
            this.recordHeartbeat();
        }
    }

    private attachEngine(manager?: ManagerTarget): void {
        let engine: ListenerTarget | undefined;
        try {
            engine = manager?.engine ?? (this.socket as unknown as { io?: ManagerTarget }).io?.engine;
        } catch {
            engine = undefined;
        }
        this.detachEngine();
        if (!engine) {
            return;
        }
        try {
            engine.on?.('heartbeat', this.recordHeartbeat);
            engine.on?.('open', this.recordHeartbeat);
            this.heartbeatEngine = engine;
        } catch {
            try {
                engine.off?.('heartbeat', this.recordHeartbeat);
                engine.off?.('open', this.recordHeartbeat);
            } catch {
                // Ignore a disposed engine.
            }
        }
        this.recordHeartbeat();
    }

    private detachEngine(): void {
        const engine = this.heartbeatEngine;
        this.heartbeatEngine = undefined;
        if (!engine) {
            return;
        }
        try {
            engine.off?.('heartbeat', this.recordHeartbeat);
            engine.off?.('open', this.recordHeartbeat);
        } catch {
            // The engine may already be closed.
        }
    }

    private detachManager(): void {
        const manager = this.heartbeatManager;
        this.heartbeatManager = undefined;
        if (!manager) {
            return;
        }
        try {
            manager.off?.('open', this.onManagerOpen);
        } catch {
            // The manager may already be closed.
        }
    }

    checkLiveness(): boolean {
        if (this.disposed) {
            return false;
        }
        let socket: { connected?: boolean; disconnect?: () => void; connect?: () => void };
        try {
            socket = this.socket;
        } catch {
            return false;
        }
        if (!socket?.connected || !this.lastHeartbeat) {
            return false;
        }
        if (Date.now() - this.lastHeartbeat <= HEARTBEAT_TIMEOUT_MS) {
            return false;
        }
        this.forceReconnect(socket);
        return true;
    }

    /**
     * Forces an immediate connection attempt for a disconnected socket.
     * Socket.IO keeps waiting on its reconnection backoff after the SSH tunnel reattaches,
     * so closing the current socket and connecting again skips the remaining delay.
     */
    reconnectNow(): void {
        if (this.disposed) {
            return;
        }
        let socket: { connected?: boolean; disconnect?: () => void; connect?: () => void };
        try {
            socket = this.socket;
        } catch {
            return;
        }
        if (!socket || socket.connected) {
            return;
        }
        this.forceReconnect(socket);
    }

    private forceReconnect(socket: { disconnect?: () => void; connect?: () => void }): void {
        try {
            if (typeof socket.disconnect === 'function') {
                socket.disconnect();
            }
        } catch {
            // The socket may already be closing.
        }
        try {
            if (typeof socket.connect === 'function') {
                socket.connect();
            }
        } catch {
            // The socket may already be reconnecting.
        }
    }

    private negotiateReconnect(): void {
        const writeBuffer = this.source['writeBuffer'];
        this.cancelReconnect?.();
        if (this.disposed) {
            return;
        }
        // A guarded reload may be deferred. Further writes still belong to the expired channel.
        // The expired marker stays set across every later socket open cycle.
        if (this.channelExpired) {
            writeBuffer.drain();
            return;
        }

        const socket = this.socket;
        const { RECONNECT } = ConnectionManagementMessages;
        const cancel = () => {
            socket.off(RECONNECT, reply);
            socket.off('disconnect', cancel);
            if (this.cancelReconnect === cancel) {
                this.cancelReconnect = undefined;
            }
        };
        const reply = (hasConnection: boolean) => {
            if (this.cancelReconnect !== cancel) {
                return;
            }
            cancel();
            if (hasConnection) {
                writeBuffer.flush(socket);
            } else {
                this.channelExpired = true;
                writeBuffer.drain();
                this.reloadRequired.fire();
            }
        };
        this.cancelReconnect = cancel;
        socket.on(RECONNECT, reply);
        socket.on('disconnect', cancel);
        try {
            socket.emit(RECONNECT, this.source['frontendIdProvider'].getId());
        } catch (error) {
            cancel();
            throw error;
        }
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.cancelReconnect?.();
        this.cancelReconnect = undefined;
        this.restoreReconnect?.();
        this.restoreReconnect = undefined;
        this.detachEngine();
        this.detachManager();
        this.lastHeartbeat = 0;
        this.reloadRequired.dispose();
    }
}
