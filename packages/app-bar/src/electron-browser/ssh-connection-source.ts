import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { ConnectionManagementMessages } from '@theia/core/lib/common/messaging/connection-management';
import { ElectronWebSocketConnectionSource } from '@theia/core/lib/electron-browser/messaging/electron-ws-connection-source';
import { inject, injectable } from '@theia/core/shared/inversify';

@injectable()
export class SshConnectionSource {
    private readonly reloadRequired = new Emitter<void>();
    readonly onReloadRequired: Event<void> = this.reloadRequired.event;

    private disposed = false;
    private channelExpired = false;
    private restoreReconnect?: () => void;
    private cancelReconnect?: () => void;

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

    private negotiateReconnect(): void {
        const writeBuffer = this.source['writeBuffer'];
        this.cancelReconnect?.();
        // A guarded reload may be deferred. Further writes still belong to the expired channel.
        if (this.channelExpired) {
            writeBuffer.drain();
            return;
        }

        const socket = this.socket;
        const { RECONNECT } = ConnectionManagementMessages;
        const cancel = () => {
            socket.off(RECONNECT, reply);
            socket.off('disconnect', cancel);
            this.cancelReconnect = undefined;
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
        socket.emit(RECONNECT, this.source['frontendIdProvider'].getId());
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.cancelReconnect?.();
        this.restoreReconnect?.();
        this.restoreReconnect = undefined;
        this.reloadRequired.dispose();
    }
}
