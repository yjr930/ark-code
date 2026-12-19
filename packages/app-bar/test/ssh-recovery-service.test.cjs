const { test } = require('node:test');
const assert = require('node:assert/strict');
require('@theia/core/shared/reflect-metadata');
const { Container } = require('@theia/core/shared/inversify');
const { ConnectionHandler, ILogger, MessageService, QuickInputService } = require('@theia/core');
const { ConnectionContainerModule } = require('@theia/core/lib/node/messaging/connection-container-module');
const { BackendRemoteService } = require('@theia/core/lib/node/remote/backend-remote-service');
const { PreferenceConfigurations } = require('@theia/core/lib/common/preferences/preference-configurations');
const { WorkspaceFileService } = require('@theia/workspace/lib/common');
const { DefaultWorkspaceServer, FileWorkspaceHandlerContribution, WorkspaceCliContribution } =
    require('@theia/workspace/lib/node/default-workspace-server');
const remoteModule = require('@theia/remote/lib/electron-node/remote-backend-module').default;
const { RemoteSSHConnectionProviderPath } = require('@theia/remote/lib/electron-common/remote-ssh-connection-provider');
const { RemoteSSHConnectionProviderImpl } = require('@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider');
const { RemoteConnectionService } = require('@theia/remote/lib/electron-node/remote-connection-service');
const { RemoteSetupService } = require('@theia/remote/lib/electron-node/setup/remote-setup-service');
const appModule = require('../lib/node/directory-workspace-backend-module').default;
const { SshTunnels } = require('../lib/node/ssh-tunnels');
const { sshRecoveryPath } = require('../lib/common/ssh-recovery');

function backend() {
    const container = new Container();
    for (const token of [BackendRemoteService, PreferenceConfigurations, WorkspaceFileService,
        DefaultWorkspaceServer, FileWorkspaceHandlerContribution, WorkspaceCliContribution]) {
        container.bind(token).toConstantValue({});
    }
    container.load(remoteModule, appModule);
    container.rebind(RemoteConnectionService).toConstantValue({});
    container.rebind(RemoteSetupService).toConstantValue({ setup: async () => {} });
    container.bind(ILogger).toConstantValue({}).whenTargetNamed('remote:RemoteSSHConnectionProviderImpl');
    container.bind(MessageService).toConstantValue({});
    return container;
}

function channel(container, input) {
    const child = container.createChild();
    child.bind(QuickInputService).toConstantValue({ input });
    child.load(...container.getAll(ConnectionContainerModule));
    const handlers = child.getAll(ConnectionHandler);
    const target = path => handlers.find(handler => handler.path === path).targetFactory();
    const provider = target(RemoteSSHConnectionProviderPath);
    assert.equal(provider, child.get(RemoteSSHConnectionProviderImpl));
    assert.notEqual(provider.establishConnection, RemoteSSHConnectionProviderImpl.prototype.establishConnection);
    assert.equal(provider.tunnels, container.get(SshTunnels));
    const recovery = target(sshRecoveryPath);
    assert.deepEqual(Object.keys(recovery), ['recover']);
    return recovery;
}

test('SSH RPC routes share tunnels and prompt only on the requesting manual retry channel', async t => {
    const container = backend();
    const first = t.mock.fn(async () => undefined);
    const second = t.mock.fn(async () => undefined);
    const a = channel(container, first);
    const b = channel(container, second);
    const original = 'original.invalid';
    let resolved = original;
    // Replace the socket handshake but exercise Theia’s actual authentication selection.
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function (host, user, config, signal) {
        assert.ok(signal instanceof AbortSignal);
        const authenticate = this.getAuthHandler(user, resolved, []);
        await authenticate(['password', 'keyboard-interactive'], false, method => assert.equal(method, false));
        return { name: resolved, dispose() {} };
    });
    t.mock.method(container.get(SshTunnels), 'recover', (port, action, connect) => {
        assert.ok(action === 'auto' || action === 'retry');
        return connect({ host: 'alias', user: 'tester' }, action === 'retry', new AbortController().signal, original);
    });
    await a.recover(1234, 'auto');
    assert.equal(first.mock.callCount(), 0);
    await b.recover(1234, 'retry');
    assert.equal(second.mock.callCount(), 1);
    await b.recover(1234, 'auto');
    resolved = 'changed.invalid';
    await assert.rejects(a.recover(1234, 'retry'), /different host/);
    assert.equal(first.mock.callCount(), 0);
    assert.equal(second.mock.callCount(), 1);
});
