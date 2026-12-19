import type { ProgressUpdate } from '@theia/core/lib/common/message-service-protocol';
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import type { RemoteSSHConnectionProviderOptions } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import { RemoteStatusServiceImpl } from '@theia/remote/lib/electron-node/remote-status-service';
import type { RemoteSetupService } from '@theia/remote/lib/electron-node/setup/remote-setup-service';
import { RemoteSSHConnectionProviderImpl, type RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import type { SSHKey } from '@theia/remote/lib/electron-node/ssh/ssh-identity-file-collector';
import { SshRecovery, sshRecoveryPath } from '../common/ssh-recovery';
import { SshTunnels } from './ssh-tunnels';

function checkHost(host: string, expectedHost: string): void {
    if (host !== expectedHost) {
        throw new Error('SSH configuration now resolves to a different host');
    }
}

async function connectAndSetup(
    provider: RemoteSSHConnectionProviderImpl,
    remoteSetup: RemoteSetupService,
    options: RemoteSSHConnectionProviderOptions,
    report: (update: string | ProgressUpdate) => void,
    retry?: { signal: AbortSignal; expectedHost: string }
): Promise<RemoteSSHConnection> {
    const signal = retry?.signal;
    signal?.throwIfAborted();
    // The local @theia/remote patch adds cancellation to the JS implementation.
    const connect = provider.establishSSHConnection as (
        host: string, user: string, customConfigFile?: string, signal?: AbortSignal
    ) => Promise<RemoteSSHConnection>;
    const remote = await connect.call(provider, options.host, options.user, options.customConfigFile, signal);
    const abort = () => remote.dispose();
    signal?.addEventListener('abort', abort, { once: true });
    try {
        signal?.throwIfAborted();
        if (retry) {
            checkHost(remote.name, retry.expectedHost);
        }
        await remoteSetup.setup({ connection: remote, report, nodeDownloadTemplate: options.nodeDownloadTemplate });
        signal?.throwIfAborted();
        return remote;
    } catch (error) {
        remote.dispose();
        throw error;
    } finally {
        signal?.removeEventListener('abort', abort);
    }
}

@injectable()
class TunnelSshProvider extends RemoteSSHConnectionProviderImpl {
    @inject(SshTunnels) private readonly tunnels: SshTunnels;

    override async establishConnection(options: RemoteSSHConnectionProviderOptions): Promise<string> {
        const { host, user, customConfigFile, nodeDownloadTemplate } = options;
        const target = { host, user, customConfigFile, nodeDownloadTemplate };
        const progress = await this.messageService.showProgress({ text: 'Remote SSH' });
        let lastReport = 0;
        const report = (update: string | ProgressUpdate) => {
            const work = typeof update === 'string' ? undefined : update.work;
            const now = Date.now();
            if (work?.total && work.done < work.total && now - lastReport < 200) {
                return;
            }
            lastReport = now;
            progress.report(typeof update === 'string' ? { message: update } : update);
        };
        try {
            report('Connecting to remote system...');
            const remote = await connectAndSetup(this, this.remoteSetup, target, report);
            return await this.tunnels.open(target, remote);
        } finally {
            progress.cancel();
        }
    }
}

@injectable()
class RetryProvider extends RemoteSSHConnectionProviderImpl {
    private expectedHost: string;

    reconnect(options: RemoteSSHConnectionProviderOptions, expectedHost: string, signal: AbortSignal): Promise<RemoteSSHConnection> {
        this.expectedHost = expectedHost;
        return connectAndSetup(this, this.remoteSetup, options, () => {}, { signal, expectedHost });
    }

    protected override getAuthHandler(user: string, host: string, identityKeys: SSHKey[]) {
        // Theia passes the resolved hostname here before ssh2 connects or sends credentials.
        checkHost(host, this.expectedHost);
        return super.getAuthHandler(user, host, identityKeys);
    }
}

@injectable()
class AutomaticRetryProvider extends RetryProvider {
    protected override passwordRetryCount = 0;
    protected override passphraseRetryCount = 0;
}

@injectable()
class TunnelStatusService extends RemoteStatusServiceImpl {
    @inject(SshTunnels) private readonly tunnels: SshTunnels;

    override async connectionClosed(port: number): Promise<void> {
        if (!this.tunnels.close(port)) {
            await super.connectionClosed(port);
        }
    }
}

const recoveryModule = ConnectionContainerModule.create(({ bind, rebind, bindBackendService }) => {
    rebind(RemoteSSHConnectionProviderImpl).to(TunnelSshProvider).inSingletonScope();
    bind(RetryProvider).toSelf().inTransientScope();
    bind(AutomaticRetryProvider).toSelf().inTransientScope();
    bind<SshRecovery>(SshRecovery).toDynamicValue(({ container }) => {
        const tunnels = container.get(SshTunnels);
        return {
            async recover(port, action) {
                return tunnels.recover(port, action, (options, interactive, signal, expectedHost) => {
                    const provider = container.get(interactive ? RetryProvider : AutomaticRetryProvider);
                    return provider.reconnect(options, expectedHost, signal);
                });
            }
        };
    }).inSingletonScope();
    bindBackendService(sshRecoveryPath, SshRecovery);
});

export function bindSshRecovery(bind: interfaces.Bind, isBound: interfaces.IsBound, rebind: interfaces.Rebind): void {
    if (isBound?.(RemoteStatusServiceImpl)) {
        bind(SshTunnels).toSelf().inSingletonScope();
        bind(BackendApplicationContribution).toService(SshTunnels);
        rebind(RemoteStatusServiceImpl).to(TunnelStatusService).inSingletonScope();
        bind(ConnectionContainerModule).toConstantValue(recoveryModule);
    }
}
