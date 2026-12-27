const { test } = require('node:test');
const assert = require('node:assert/strict');
require('@theia/core/shared/reflect-metadata');
const { Container } = require('@theia/core/shared/inversify');
const { CommandRegistry } = require('@theia/core');
const { FrontendApplicationContribution } = require('@theia/core/lib/browser/frontend-application-contribution');
const { RemoteConnectionProvider } = require('@theia/core/lib/browser/messaging/service-connection-provider');
const { WebSocketConnectionSource } = require('@theia/core/lib/browser/messaging/ws-connection-source');
const { WindowService } = require('@theia/core/lib/browser/window/window-service');
const { messagingFrontendModule } = require('@theia/core/lib/electron-browser/messaging/electron-messaging-frontend-module');
const { ElectronWebSocketConnectionSource } = require('@theia/core/lib/electron-browser/messaging/electron-ws-connection-source');

function stubUi(t) {
    // Supply the UI bindings normally installed by the desktop shell without loading the DOM in Node.
    function stub(path, exports) {
        const id = require.resolve(path);
        const previous = require.cache[id];
        require.cache[id] = { loaded: true, exports };
        t.after(() => previous ? require.cache[id] = previous : delete require.cache[id]);
    }
    stub('@theia/remote/lib/electron-browser/remote-ssh-contribution', { RemoteSSHContribution: class {} });
    stub('../lib/browser/workspace-rail-contribution', { openRecentSsh: { id: 'arkcode.workspace.openRecentSsh' } });
    return stub;
}

function loadAppBar(t, container) {
    const stub = stubUi(t);
    const ContextMenuRenderer = Symbol('ContextMenuRenderer');
    class ElectronMenuContribution {}
    class ElectronMainMenuFactory {}
    stub('@theia/core/lib/browser', { FrontendApplicationContribution, ContextMenuRenderer });
    stub('@theia/core/lib/browser/menu/browser-context-menu-renderer', { BrowserContextMenuRenderer: class {} });
    stub('@theia/core/lib/electron-browser/menu/electron-menu-contribution', { ElectronMenuContribution });
    stub('@theia/core/lib/electron-browser/menu/electron-main-menu-factory', { ElectronMainMenuFactory });
    stub('../lib/electron-browser/app-bar-electron-menu-contribution', { AppBarElectronMenuContribution: class {} });
    stub('../lib/electron-browser/ark-electron-main-menu-factory', { ArkElectronMainMenuFactory: class {} });
    stub('../lib/electron-browser/workspace-window-service', { WorkspaceWindowService: class {} });
    stub('../src/electron-browser/ssh-recovery.css', {});
    for (const token of [ContextMenuRenderer, ElectronMenuContribution, ElectronMainMenuFactory, WindowService, CommandRegistry]) {
        container.bind(token).toConstantValue({});
    }
    container.load(require('../lib/electron-browser/app-bar-electron-frontend-module').default);
}

test('app-bar frontend contributions reuse the Electron socket opened during preload', t => {
    // A local workspace shares the backend provider and needs exactly one socket.
    const previous = globalThis.location;
    globalThis.location = new URL('file:///index.html?port=4000');
    t.after(() => { globalThis.location = previous; });
    const openSocket = t.mock.method(WebSocketConnectionSource.prototype, 'openSocket', () => {});
    const container = new Container();
    container.load(messagingFrontendModule);
    const preload = container.get(RemoteConnectionProvider).connectionSource;
    assert.ok(preload instanceof ElectronWebSocketConnectionSource);
    assert.equal(openSocket.mock.callCount(), 1);

    loadAppBar(t, container);
    const contributions = container.getAll(FrontendApplicationContribution);
    const source = container.get(ElectronWebSocketConnectionSource);
    assert.deepEqual({
        sameSource: source === preload,
        preloadContributed: contributions.includes(preload),
        sockets: openSocket.mock.callCount()
    }, { sameSource: true, preloadContributed: true, sockets: 1 });
});

test('recent SSH connects to the selected machine in a new window with the original local port', async t => {
    stubUi(t);
    const { RecentSshContribution } = require('../lib/electron-browser/recent-ssh-contribution');
    const previous = globalThis.location;
    t.after(() => { globalThis.location = previous; });
    const contribution = new RecentSshContribution();
    const sendSSHConnect = t.mock.fn(async () => 6000);
    const openNewDefaultWindow = t.mock.fn();
    contribution.ssh = { sendSSHConnect };
    contribution.windows = { openNewDefaultWindow };
    const registerCommand = t.mock.fn();
    contribution.registerCommands({ registerCommand });
    const [command, handler] = registerCommand.mock.calls[0].arguments;
    assert.equal(command.id, 'arkcode.workspace.openRecentSsh');

    for (const search of ['port=4000', 'port=5000&localPort=4000']) {
        globalThis.location = new URL(`file:///index.html?${search}`);
        await handler.execute({ host: 'build.example', user: 'alice' });
        assert.deepEqual(sendSSHConnect.mock.calls.at(-1).arguments, ['build.example', 'alice']);
        assert.deepEqual(openNewDefaultWindow.mock.calls.at(-1).arguments, [{ search: { port: 6000, localPort: '4000' } }]);
    }
    assert.equal(sendSSHConnect.mock.callCount(), 2);
    assert.equal(openNewDefaultWindow.mock.callCount(), 2);
});
