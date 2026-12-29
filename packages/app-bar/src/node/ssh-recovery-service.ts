import type { ProgressUpdate } from '@theia/core/lib/common/message-service-protocol';
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import type { RemoteSSHConnectionProviderOptions } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import { RemoteStatusServiceImpl } from '@theia/remote/lib/electron-node/remote-status-service';
import { RemoteSetupService } from '@theia/remote/lib/electron-node/setup/remote-setup-service';
import { RemoteSSHConnectionProviderImpl, type RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import type { SSHKey } from '@theia/remote/lib/electron-node/ssh/ssh-identity-file-collector';
import { SshRecovery, sshRecoveryPath } from '../common/ssh-recovery';
import { ArkRemoteSetupService } from './ark-remote-setup-service';
import { SshTunnels, SSH_ATTEMPT_HARD_CAP, SSH_STALL_TIMEOUT } from './ssh-tunnels';

function checkHost(host: string, expectedHost: string): void {
    if (host !== expectedHost) {
        const error = new Error('SSH configuration now resolves to a different host') as Error & { fatal?: boolean };
        error.fatal = true;
        throw error;
    }
}

function abortReason(signal: AbortSignal): Error {
    const reason = signal.reason;
    return reason instanceof Error ? reason : new Error('Remote SSH connection cancelled');
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        void promise.catch(() => {});
        return Promise.reject(abortReason(signal));
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortReason(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(value => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, error => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}

const BACKEND_PROBE_TIMEOUT_MS = 5_000;

interface ForwardedStream {
    destroy?(): void;
    close?(): void;
}

interface AttemptOptions {
    signal?: AbortSignal;
    expectedHost?: string;
    activity?: () => void;
    previousRemotePort?: number;
}

function isClientAlive(remote: RemoteSSHConnection): boolean {
    const client = remote.client as unknown as {
        destroyed?: boolean;
        _sock?: { destroyed?: boolean; writableEnded?: boolean };
    } | undefined;
    if (!client) {
        return false;
    }
    return !(client.destroyed === true || client._sock?.destroyed === true || client._sock?.writableEnded === true);
}

function probeRemoteBackend(
    remote: RemoteSSHConnection,
    port: number,
    signal?: AbortSignal
): Promise<boolean> {
    return new Promise<boolean>(resolve => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (listening: boolean, stream?: ForwardedStream) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            signal?.removeEventListener('abort', onAbort);
            if (stream) {
                try {
                    if (typeof stream.destroy === 'function') {
                        stream.destroy();
                    } else if (typeof stream.close === 'function') {
                        stream.close();
                    }
                } catch {
                    // Closing the probe channel must not change the probe result.
                }
            }
            resolve(listening);
        };
        const onAbort = () => finish(false);
        if (signal?.aborted) {
            finish(false);
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => finish(false), BACKEND_PROBE_TIMEOUT_MS);
        timer.unref();
        try {
            const client = remote.client as unknown as {
                forwardOut(
                    sourceAddress: string,
                    sourcePort: number,
                    destinationAddress: string,
                    destinationPort: number,
                    callback: (error: Error | undefined, stream: ForwardedStream) => void
                ): void;
            };
            client.forwardOut('127.0.0.1', 1, '127.0.0.1', port, (error, stream) => {
                if (error) {
                    finish(false);
                    return;
                }
                finish(true, stream);
            });
        } catch {
            finish(false);
        }
    });
}

async function connectAndSetup(
    provider: RemoteSSHConnectionProviderImpl,
    remoteSetup: RemoteSetupService,
    options: RemoteSSHConnectionProviderOptions,
    report: (update: string | ProgressUpdate) => void,
    attempt: AttemptOptions = {}
): Promise<RemoteSSHConnection> {
    const { signal, expectedHost, activity, previousRemotePort } = attempt;
    const notify = (update: string | ProgressUpdate) => {
        activity?.();
        report(update);
    };
    signal?.throwIfAborted();
    activity?.();
    const connection = provider.establishSSHConnection(options.host, options.user, options.customConfigFile, signal);
    let remote: RemoteSSHConnection;
    try {
        remote = await raceAbort(connection, signal);
    } catch (error) {
        void connection.then(late => {
            if (signal?.aborted) {
                late.dispose();
            }
        }, () => {});
        throw error;
    }
    try {
        signal?.throwIfAborted();
        activity?.();
        if (expectedHost !== undefined) {
            checkHost(remote.name, expectedHost);
        }
        if (expectedHost !== undefined && previousRemotePort !== undefined && previousRemotePort > 0
            && isClientAlive(remote)) {
            activity?.();
            const listening = await probeRemoteBackend(remote, previousRemotePort, signal);
            signal?.throwIfAborted();
            if (listening) {
                remote.remotePort = previousRemotePort;
                return remote;
            }
        }
        signal?.throwIfAborted();
        activity?.();
        await raceAbort(remoteSetup.setup({
            connection: remote,
            report: notify,
            nodeDownloadTemplate: options.nodeDownloadTemplate,
            signal
        }), signal);
        signal?.throwIfAborted();
        return remote;
    } catch (error) {
        remote.dispose();
        throw error;
    }
}

@injectable()
class TunnelSshProvider extends RemoteSSHConnectionProviderImpl {
    @inject(SshTunnels) private readonly tunnels: SshTunnels;

    override async establishConnection(options: RemoteSSHConnectionProviderOptions): Promise<string> {
        const { host, user, customConfigFile, nodeDownloadTemplate } = options;
        const target = { host, user, customConfigFile, nodeDownloadTemplate };
        const controller = new AbortController();
        const timeout = () => new Error('Remote SSH connection timed out');
        const abort = (error: Error) => {
            if (!controller.signal.aborted) {
                controller.abort(error);
            }
        };
        let finished = false;
        let stallTimer: NodeJS.Timeout | undefined;
        let hardTimer: NodeJS.Timeout | undefined;
        const activity = () => {
            if (finished) {
                return;
            }
            clearTimeout(stallTimer);
            stallTimer = setTimeout(() => abort(timeout()), SSH_STALL_TIMEOUT);
            stallTimer.unref();
        };
        const progress = await this.messageService.showProgress(
            { text: 'Remote SSH', options: { cancelable: true } },
            () => {
                if (!finished) {
                    abort(new Error('Remote SSH connection cancelled'));
                }
            }
        );
        hardTimer = setTimeout(() => abort(timeout()), SSH_ATTEMPT_HARD_CAP);
        hardTimer.unref();
        activity();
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
            const remote = await connectAndSetup(this, this.remoteSetup, target, report, {
                signal: controller.signal,
                activity
            });
            if (controller.signal.aborted) {
                remote.dispose();
                throw abortReason(controller.signal);
            }
            const port = await this.tunnels.open(target, remote);
            if (controller.signal.aborted) {
                this.tunnels.close(Number(port));
                throw abortReason(controller.signal);
            }
            this.tunnels.recordLogin(Number(port));
            return port;
        } finally {
            finished = true;
            clearTimeout(stallTimer);
            clearTimeout(hardTimer);
            progress.cancel();
        }
    }
}

@injectable()
class RetryProvider extends RemoteSSHConnectionProviderImpl {
    private expectedHost: string;

    reconnect(
        options: RemoteSSHConnectionProviderOptions,
        expectedHost: string,
        signal: AbortSignal,
        activity?: () => void,
        previousRemotePort?: number
    ): Promise<RemoteSSHConnection> {
        this.expectedHost = expectedHost;
        return connectAndSetup(this, this.remoteSetup, options, () => {}, {
            signal,
            expectedHost,
            activity,
            previousRemotePort
        });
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
                return tunnels.recover(port, action, (options, interactive, signal, expectedHost, activity, previousRemotePort) => {
                    const provider = container.get(interactive ? RetryProvider : AutomaticRetryProvider);
                    return provider.reconnect(options, expectedHost, signal, activity, previousRemotePort);
                });
            },
            recentHosts: () => tunnels.recentHosts(),
            readSession: port => tunnels.readSession(port),
            saveSession: (port, session) => tunnels.saveSession(port, session)
        };
    }).inSingletonScope();
    bindBackendService(sshRecoveryPath, SshRecovery);
});

export function bindSshRecovery(bind: interfaces.Bind, isBound: interfaces.IsBound, rebind: interfaces.Rebind): void {
    if (isBound?.(RemoteStatusServiceImpl)) {
        bind(SshTunnels).toSelf().inSingletonScope();
        bind(BackendApplicationContribution).toService(SshTunnels);
        rebind(RemoteStatusServiceImpl).to(TunnelStatusService).inSingletonScope();
        if (isBound?.(RemoteSetupService)) {
            rebind(RemoteSetupService).to(ArkRemoteSetupService).inSingletonScope();
        }
        bind(ConnectionContainerModule).toConstantValue(recoveryModule);
    }
}
