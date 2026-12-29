const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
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
const { RemoteSSHConnection, RemoteSSHConnectionProviderImpl } = require('@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider');
const { RemoteConnectionService } = require('@theia/remote/lib/electron-node/remote-connection-service');
const { RemoteSetupService } = require('@theia/remote/lib/electron-node/setup/remote-setup-service');
const appModule = require('../lib/node/directory-workspace-backend-module').default;
const { SshTunnels } = require('../lib/node/ssh-tunnels');
const { sshRecoveryPath } = require('../lib/common/ssh-recovery');

function backend(messageService = {}) {
    const container = new Container();
    for (const token of [BackendRemoteService, PreferenceConfigurations, WorkspaceFileService,
        DefaultWorkspaceServer, FileWorkspaceHandlerContribution, WorkspaceCliContribution]) {
        container.bind(token).toConstantValue({});
    }
    container.load(remoteModule, appModule);
    container.rebind(RemoteConnectionService).toConstantValue({});
    container.rebind(RemoteSetupService).toConstantValue({ setup: async () => {} });
    container.bind(ILogger).toConstantValue({}).whenTargetNamed('remote:RemoteSSHConnectionProviderImpl');
    container.bind(MessageService).toConstantValue(messageService);
    return container;
}

function routes(container, input) {
    const child = container.createChild();
    child.bind(QuickInputService).toConstantValue({ input });
    child.load(...container.getAll(ConnectionContainerModule));
    const handlers = child.getAll(ConnectionHandler);
    const target = path => handlers.find(handler => handler.path === path).targetFactory();
    return { child, target };
}

function channel(container, input) {
    const { child, target } = routes(container, input);
    const provider = target(RemoteSSHConnectionProviderPath);
    assert.equal(provider, child.get(RemoteSSHConnectionProviderImpl));
    assert.notEqual(provider.establishConnection, RemoteSSHConnectionProviderImpl.prototype.establishConnection);
    assert.equal(provider.tunnels, container.get(SshTunnels));
    const recovery = target(sshRecoveryPath);
    assert.deepEqual(Object.keys(recovery).sort(), ['readSession', 'recentHosts', 'recover', 'saveSession']);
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

test('initial SSH setup can be cancelled and rejects without opening a tunnel', async t => {
    const progress = { report: t.mock.fn(), cancel: t.mock.fn(), result: Promise.resolve(undefined) };
    let cancel;
    const messageService = {
        showProgress: t.mock.fn(async (message, onDidCancel) => {
            assert.deepEqual(message, { text: 'Remote SSH', options: { cancelable: true } });
            cancel = onDidCancel;
            return progress;
        })
    };
    const container = backend(messageService);
    const setupStarted = Promise.withResolvers();
    let setupSignal;
    container.rebind(RemoteSetupService).toConstantValue({
        setup: async options => {
            setupSignal = options.signal;
            setupStarted.resolve();
            return new Promise(() => {});
        }
    });
    let disposed = 0;
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function () {
        return { name: 'remote.invalid', dispose() { disposed++; } };
    });
    const tunnels = container.get(SshTunnels);
    const open = t.mock.method(tunnels, 'open');
    const { target } = routes(container, t.mock.fn());
    const provider = target(RemoteSSHConnectionProviderPath);
    const connecting = provider.establishConnection({ host: 'alias', user: 'tester' });
    await setupStarted.promise;
    assert.ok(setupSignal instanceof AbortSignal);
    assert.equal(setupSignal.aborted, false);
    cancel();
    await assert.rejects(connecting, /cancelled/);
    assert.equal(setupSignal.aborted, true);
    assert.ok(disposed >= 1);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(progress.cancel.mock.callCount(), 1);
});

test('initial SSH setup resets the stall deadline on progress and times out with a clear error', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const progress = { report: t.mock.fn(), cancel: t.mock.fn(), result: Promise.resolve(undefined) };
    const messageService = {
        showProgress: t.mock.fn(async () => progress)
    };
    const container = backend(messageService);
    const setupStarted = Promise.withResolvers();
    let report;
    let setupSignal;
    container.rebind(RemoteSetupService).toConstantValue({
        setup: async options => {
            report = options.report;
            setupSignal = options.signal;
            setupStarted.resolve();
            return new Promise(() => {});
        }
    });
    let disposed = 0;
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function () {
        return { name: 'remote.invalid', dispose() { disposed++; } };
    });
    const tunnels = container.get(SshTunnels);
    const open = t.mock.method(tunnels, 'open');
    const { target } = routes(container, t.mock.fn());
    const provider = target(RemoteSSHConnectionProviderPath);
    const connecting = provider.establishConnection({ host: 'alias', user: 'tester' });
    await setupStarted.promise;
    t.mock.timers.tick(59999);
    report('Uploading Node.js...');
    t.mock.timers.tick(59999);
    assert.ok(disposed === 0);
    t.mock.timers.tick(1);
    await assert.rejects(connecting, /timed out/);
    assert.ok(setupSignal instanceof AbortSignal);
    assert.equal(setupSignal.aborted, true);
    assert.ok(disposed >= 1);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(progress.cancel.mock.callCount(), 1);
});

test('retry reconnect forwards setup progress into the activity callback', async t => {
    const container = backend();
    const activity = t.mock.fn();
    container.rebind(RemoteSetupService).toConstantValue({
        setup: async ({ report }) => {
            report('Uploading Node.js...');
        }
    });
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function () {
        return { name: 'original.invalid', dispose() {} };
    });
    const recovery = channel(container, t.mock.fn());
    t.mock.method(container.get(SshTunnels), 'recover', (port, action, connect) => (
        connect({ host: 'alias', user: 'tester' }, action === 'retry', new AbortController().signal, 'original.invalid', activity)
    ));
    await recovery.recover(1234, 'retry');
    assert.ok(activity.mock.callCount() >= 1);
});

test('retry reuses a listening remote backend port without running setup', async t => {
    const container = backend();
    const setupCalls = [];
    container.rebind(RemoteSetupService).toConstantValue({
        setup: async options => { setupCalls.push(options); }
    });
    const forwards = [];
    let destroyed = 0;
    const remote = {
        name: 'original.invalid',
        remotePort: 0,
        client: {
            forwardOut(sourceAddress, sourcePort, destinationAddress, destinationPort, callback) {
                forwards.push({ sourceAddress, sourcePort, destinationAddress, destinationPort });
                callback(undefined, { destroy: () => { destroyed++; } });
            }
        },
        dispose: t.mock.fn()
    };
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function (host, user, config, signal) {
        assert.ok(signal instanceof AbortSignal);
        return remote;
    });
    const recovery = channel(container, t.mock.fn());
    const activity = t.mock.fn();
    t.mock.method(container.get(SshTunnels), 'recover', (port, action, connect) => (
        connect({ host: 'alias', user: 'tester' }, action === 'retry', new AbortController().signal, 'original.invalid', activity, 4321)
    ));
    const result = await recovery.recover(1234, 'retry');
    assert.equal(result, remote);
    assert.equal(remote.remotePort, 4321);
    assert.equal(setupCalls.length, 0);
    assert.deepEqual(forwards, [{
        sourceAddress: '127.0.0.1',
        sourcePort: 1,
        destinationAddress: '127.0.0.1',
        destinationPort: 4321
    }]);
    assert.equal(destroyed, 1);
    assert.equal(remote.dispose.mock.callCount(), 0);
    assert.ok(activity.mock.callCount() >= 1);
});

test('retry falls back to full setup when the backend port probe fails', async t => {
    const container = backend();
    const setupCalls = [];
    container.rebind(RemoteSetupService).toConstantValue({
        setup: async options => {
            setupCalls.push(options);
            options.connection.remotePort = 5555;
        }
    });
    let probes = 0;
    const remote = {
        name: 'original.invalid',
        remotePort: 0,
        client: {
            forwardOut(sourceAddress, sourcePort, destinationAddress, destinationPort, callback) {
                probes++;
                callback(new Error('connect ECONNREFUSED'));
            }
        },
        dispose: t.mock.fn()
    };
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function () {
        return remote;
    });
    const recovery = channel(container, t.mock.fn());
    t.mock.method(container.get(SshTunnels), 'recover', (port, action, connect) => (
        connect({ host: 'alias', user: 'tester' }, false, new AbortController().signal, 'original.invalid', undefined, 4321)
    ));
    const result = await recovery.recover(1234, 'auto');
    assert.equal(result, remote);
    assert.equal(probes, 1);
    assert.equal(setupCalls.length, 1);
    assert.equal(setupCalls[0].connection, remote);
    assert.equal(remote.remotePort, 5555);
    assert.equal(remote.dispose.mock.callCount(), 0);
});

test('retry skips the reuse probe when the SSH client is already destroyed', async t => {
    const container = backend();
    const setupCalls = [];
    container.rebind(RemoteSetupService).toConstantValue({
        setup: async options => { setupCalls.push(options); }
    });
    let probes = 0;
    const remote = {
        name: 'original.invalid',
        remotePort: 0,
        client: {
            destroyed: true,
            forwardOut(sourceAddress, sourcePort, destinationAddress, destinationPort, callback) {
                probes++;
                callback(undefined, { destroy() {} });
            }
        },
        dispose: t.mock.fn()
    };
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function () {
        return remote;
    });
    const recovery = channel(container, t.mock.fn());
    t.mock.method(container.get(SshTunnels), 'recover', (port, action, connect) => (
        connect({ host: 'alias', user: 'tester' }, false, new AbortController().signal, 'original.invalid', undefined, 4321)
    ));
    const result = await recovery.recover(1234, 'auto');
    assert.equal(result, remote);
    assert.equal(probes, 0);
    assert.equal(setupCalls.length, 1);
    assert.equal(remote.dispose.mock.callCount(), 0);
});

test('aborting a retry disposes an SSH connection that resolves after the abort', async t => {
    const container = backend();
    container.rebind(RemoteSetupService).toConstantValue({ setup: async () => {} });
    const connectionReady = Promise.withResolvers();
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', () => connectionReady.promise);
    const recovery = channel(container, t.mock.fn());
    const controller = new AbortController();
    t.mock.method(container.get(SshTunnels), 'recover', (port, action, connect) => (
        connect({ host: 'alias', user: 'tester' }, action === 'retry', controller.signal, 'original.invalid', undefined, 4321)
    ));
    const call = recovery.recover(1234, 'retry');
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(new Error('retry cancelled'));
    await assert.rejects(call, /retry cancelled/);
    const late = {
        name: 'original.invalid',
        remotePort: 0,
        client: { forwardOut() {} },
        dispose: t.mock.fn()
    };
    connectionReady.resolve(late);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(late.dispose.mock.callCount(), 1);
});

test('aborting during the remote backend probe disposes the new connection', async t => {
    const container = backend();
    const setupCalls = [];
    container.rebind(RemoteSetupService).toConstantValue({
        setup: async options => { setupCalls.push(options); }
    });
    let forward;
    const remote = {
        name: 'original.invalid',
        remotePort: 0,
        client: {
            forwardOut(sourceAddress, sourcePort, destinationAddress, destinationPort, callback) {
                forward = callback;
            }
        },
        dispose: t.mock.fn()
    };
    t.mock.method(RemoteSSHConnectionProviderImpl.prototype, 'establishSSHConnection', async function () {
        return remote;
    });
    const recovery = channel(container, t.mock.fn());
    const controller = new AbortController();
    t.mock.method(container.get(SshTunnels), 'recover', (port, action, connect) => (
        connect({ host: 'alias', user: 'tester' }, true, controller.signal, 'original.invalid', undefined, 4321)
    ));
    const call = recovery.recover(1234, 'retry');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof forward, 'function');
    controller.abort(new Error('probe cancelled'));
    await assert.rejects(call, /probe cancelled/);
    assert.equal(remote.dispose.mock.callCount(), 1);
    assert.equal(setupCalls.length, 0);
});

test('patched execPartial rejects and destroys its stream when the signal aborts', async () => {
    const client = new EventEmitter();
    client.end = () => {};
    client.destroy = () => {};
    let destroyed = false;
    let stream;
    client.exec = (cmd, options, callback) => {
        assert.equal(options.pty, true);
        stream = new EventEmitter();
        stream.stderr = new EventEmitter();
        stream.destroy = () => {
            destroyed = true;
        };
        callback(null, stream);
    };
    const connection = new RemoteSSHConnection({ client, id: 'id', name: 'name', type: 'SSH' });
    const controller = new AbortController();
    const pending = connection.execPartial('cmd', () => false, [], { signal: controller.signal });
    assert.ok(stream);
    controller.abort(new Error('aborted for test'));
    await assert.rejects(pending, /aborted for test/);
    assert.equal(destroyed, true);
});

test('patched exec rejects when the SSH client closes before the command stream', async () => {
    const client = new EventEmitter();
    client.end = () => {};
    client.destroy = () => {};
    client.exec = (cmd, options, callback) => {
        const stream = new EventEmitter();
        stream.stderr = new EventEmitter();
        stream.destroy = () => {};
        callback(null, stream);
    };
    const connection = new RemoteSSHConnection({ client, id: 'id', name: 'name', type: 'SSH' });
    const pending = connection.exec('echo hi', [], {});
    client.emit('close');
    await assert.rejects(pending, /SSH connection closed/);
});
