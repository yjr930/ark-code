import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { ConnectionManagementMessages } from '@theia/core/lib/common/messaging/connection-management';
import { ElectronWebSocketConnectionSource } from '@theia/core/lib/electron-browser/messaging/electron-ws-connection-source';
import { injectable } from '@theia/core/shared/inversify';

@injectable()
export class SshConnectionSource extends ElectronWebSocketConnectionSource {
    private readonly reloadRequired = new Emitter<void>();
    readonly onReloadRequired: Event<void> = this.reloadRequired.event;

    private sshRecoveryEnabled = false;
    private channelExpired = false;
    private cancelReconnect?: () => void;

    enableSshRecovery(): void {
        this.sshRecoveryEnabled = true;
    }

    protected override negogiateReconnect(): void {
        if (!this.sshRecoveryEnabled || !FrontendApplicationConfigProvider.get().reloadOnReconnect) {
            return super.negogiateReconnect();
        }

        this.cancelReconnect?.();
        // A guarded reload may be deferred. Further writes still belong to the expired channel.
        if (this.channelExpired) {
            this.writeBuffer.drain();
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
                this.writeBuffer.flush(socket);
            } else {
                this.channelExpired = true;
                this.writeBuffer.drain();
                this.reloadRequired.fire();
            }
        };
        this.cancelReconnect = cancel;
        socket.on(RECONNECT, reply);
        socket.on('disconnect', cancel);
        socket.emit(RECONNECT, this.frontendIdProvider.getId());
    }

    override onStop(): void {
        this.cancelReconnect?.();
        this.reloadRequired.dispose();
        super.onStop();
    }
}
