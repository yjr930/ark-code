const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { dirname } = require('node:path');
require('@theia/core/shared/reflect-metadata');
const { Emitter, environment, URI } = require('@theia/core');
const { FileUri } = require('@theia/core/lib/common/file-uri');
const { StopReason } = require('@theia/core/lib/common/frontend-application-state');
const { DEFAULT_WINDOW_HASH } = require('@theia/core/lib/common/window');
const { PreferenceConfigurations } = require('@theia/core/lib/common/preferences/preference-configurations');
const { FileStat, FileType } = require('@theia/filesystem/lib/common/files');
const { WorkspaceFileService, UntitledWorkspaceService } = require('@theia/workspace/lib/common');

// Keep Theia's workspace implementations, but avoid loading the UI and backend application.
function stub(id, exports) {
    const key = require.resolve(id);
    const previous = require.cache[key];
    require.cache[key] = { loaded: true, exports };
    after(() => previous ? require.cache[key] = previous : delete require.cache[key]);
}
stub('@theia/core/lib/browser', { LabelProvider: class {} });
stub('@theia/core/lib/browser/window/window-title-service', { WindowTitleService: class {} });
stub('@theia/filesystem/lib/browser/file-service', { FileService: class {} });
stub('@theia/core/lib/node', { FileUri });
const { WorkspaceService } = require('@theia/workspace/lib/browser/workspace-service');
const { WorkspaceStorageService } = require('@theia/workspace/lib/browser/workspace-storage-service');
const { DefaultWorkspaceServer, FileWorkspaceHandlerContribution, WorkspaceCliContribution } =
    require('@theia/workspace/lib/node/default-workspace-server');
const { bindDirectoryWorkspace, DirectoryWorkspaceService } = require('../lib/browser/directory-workspace-service');
const backendModule = require('../lib/node/directory-workspace-backend-module').default;

// Capture the actual bound constructors without triggering Inversify's application startup hooks.
function bindings(register) {
    const implementations = new Map();
    function bind(token) {
        function to(implementation) {
            implementations.set(token, implementation);
            return { inSingletonScope() {} };
        }
        return { to, toSelf: () => to(token), toService: target => to(implementations.get(target)) };
    }
    register(bind);
    return token => {
        const Implementation = implementations.get(token);
        assert.ok(Implementation, `Missing binding for ${token.name}`);
        return new Implementation();
    };
}
const frontend = bindings(bind => bindDirectoryWorkspace(bind, bind));
const backend = bindings(bind => backendModule.registry(bind, undefined, undefined, bind));

const directory = URI.fromFilePath('/d:/Work/项目 100%/folder.workspace');
const neighbor = URI.fromFilePath('/d:/Work/邻居 100%');
const file = URI.fromFilePath('/d:/Work/legacy.code-workspace');
const remote = 'ssh://host/project';

for (const [side, create] of [['frontend', frontend], ['backend', backend]]) {
    test(`${side} uses .arkcode settings and recognizes no workspace files`, () => {
        const preferences = create(PreferenceConfigurations);
        assert.deepEqual(preferences.getPaths(), ['.arkcode']);
        assert.equal(preferences.createUri(directory).toString(), directory.resolve('.arkcode/settings.json').toString());
        const files = create(WorkspaceFileService);
        assert.deepEqual(files.getWorkspaceFileExtensions(true), []);
        for (const extension of ['workspace', 'code-workspace', 'theia-workspace']) {
            const uri = directory.resolve(`legacy.${extension}`);
            assert.equal(files.isWorkspaceFile(uri), false);
            assert.equal(files.isWorkspaceFile(FileStat.file(uri)), false);
        }
    });
}

function setupWindow(t, hash = '') {
    const location = new URL('file:///index.html?port=4000&name=a%26b%3Dc%20d&arkcodeReload=1');
    location.hash = hash;
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location } });
    t.after(() => previous ? Object.defineProperty(globalThis, 'window', previous) : delete globalThis.window);
    t.mock.method(environment.electron, 'is', () => true);
}

function workspace(t, hash) {
    setupWindow(t, hash);
    return createWorkspace(t);
}

function createWorkspace(t) {
    const service = frontend(WorkspaceService);
    const provider = { stat(uri) {
        if ([directory, neighbor].some(dir => uri.path.toString() === dir.path.toString())) return { type: FileType.Directory };
        if (uri.path.toString() === file.path.toString()) return { type: FileType.File };
        throw new Error('Missing workspace');
    } };
    service.fileService = {
        hasProvider: () => true,
        activateProvider: () => provider,
        watch: () => ({ dispose() {} })
    };
    service.fsPreferences = { onPreferenceChanged() {}, get: () => ({}) };
    service.workspaceFileService = frontend(WorkspaceFileService);
    service.untitledWorkspaceService = frontend(UntitledWorkspaceService);
    service.workspaceHandlingContribution = { getContributions: () => [] };
    service.openHandlerContribution = { getContributions: () => [{ canHandle: uri => ['ssh', 'localfile'].includes(uri.scheme) }] };
    service.server = {
        getMostRecentlyUsedWorkspace: () => directory.toString(),
        getRecentWorkspaces: () => [directory.toString()],
        removeRecentWorkspace() {},
        setMostRecentlyUsedWorkspace() {}
    };
    service.windowTitleService = { update() {} };
    service.logger = { warn: t.mock.fn() };
    service.windowService = { reload: t.mock.fn(), openNewWindow: t.mock.fn() };
    return service;
}

test('startup waits for file provider registration before requesting activation', async t => {
    const service = workspace(t);
    const registrations = new Emitter();
    t.after(() => registrations.dispose());
    let registered = false;
    service.fileService.hasProvider = scheme => scheme === 'file' && registered;
    service.fileService.onDidChangeFileSystemProviderRegistrations = registrations.event;
    const activate = t.mock.method(service.fileService, 'activateProvider');

    const startup = service.doInit();
    await new Promise(resolve => setImmediate(resolve));
    registrations.fire({ scheme: 'localfile', added: true });
    registrations.fire({ scheme: 'file', added: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(activate.mock.callCount(), 0);

    registered = true;
    registrations.fire({ scheme: 'file', added: true });
    await startup;
    await service.ready;
    assert.equal(activate.mock.callCount(), 1);
    assert.deepEqual(activate.mock.calls[0].arguments, ['file']);
    assert.equal(service.workspace.resource.toString(), directory.toString());
});

test('a file at startup leaves the window empty; neither open API navigates to it', async t => {
    const service = workspace(t, encodeURI(file.path.toString()));
    await service.doInit();
    assert.equal(service.workspace, undefined);
    assert.deepEqual(await service.roots, []);
    await assert.rejects(service.openWorkspace(file), /directory/i);
    service.open(file, { preserveWindow: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.logger.warn.mock.callCount(), 1);
    assert.equal(service.windowService.reload.mock.callCount(), 0);
    assert.equal(service.windowService.openNewWindow.mock.callCount(), 0);
});

test('editor APIs reject workspace-file creation and changes to the directory list', async t => {
    const service = workspace(t);
    await service.doInit();
    await assert.rejects(service.save(FileStat.file(file)), /directory/i);
    await assert.rejects(service.getUntitledWorkspace(), /directory/i);
    await assert.rejects(service.untitledWorkspaceService.getUntitledWorkspaceUri(directory), /directory/i);
    await assert.rejects(service.addRoot(directory.parent), /directory/i);
    await assert.rejects(service.removeRoots([directory]), /directory/i);
    await assert.rejects(service.spliceRoots(0, 1, directory.parent), /directory/i);
    assert.deepEqual((await service.roots).map(stat => stat.resource.toString()), [directory.toString()]);
});

test('recent workspaces keep directories and supported connections in order', async t => {
    const service = workspace(t);
    const local = directory.withScheme('localfile').toString();
    service.server.getRecentWorkspaces = () => [
        '', file.toString(), directory.toString(), 'file:///missing', remote,
        file.withScheme('localfile').toString(), 'unknown://host/project', local
    ];
    assert.deepEqual(await service.recentWorkspaces(), [directory.toString(), remote, local]);
    const hosts = [{ host: 'host', user: 'user' }];
    service.sshRecovery = { recentHosts: t.mock.fn(async () => hosts) };
    const directories = [{ uri: directory, label: 'folder.workspace', description: directory.path.fsPath() }];
    const recent = await service.recentEntries();
    assert.deepEqual(recent.hosts, hosts);
    assert.deepEqual(recent.directories.map(item => ({ ...item, uri: item.uri.toString() })),
        [{ ...directories[0], uri: directory.toString() }]);
    window.location.searchParams.set('localPort', '4001');
    assert.deepEqual((await service.recentEntries()).hosts, []);
    assert.equal(service.sshRecovery.recentHosts.mock.callCount(), 1);
    window.location.searchParams.delete('localPort');
    service.sshRecovery.recentHosts = async () => { throw new Error('Unavailable'); };
    assert.equal((await service.recentEntries()).directories.length, 1);
});

test('Electron switches in place by default and restores an encoded Windows directory', async t => {
    const service = workspace(t, encodeURI(file.path.toString()));
    await service.doInit();
    await service.openWorkspace(directory);
    const { reload, openNewWindow } = service.windowService;
    assert.equal(openNewWindow.mock.callCount(), 0);
    assert.equal(reload.mock.callCount(), 1);
    const [{ hash, search }] = reload.mock.calls[0].arguments;
    assert.equal(hash, encodeURI(directory.path.toString()));
    assert.deepEqual(search, { port: '4000', name: 'a%26b%3Dc%20d', arkcodeReload: '0' });
    window.location.hash = hash;
    service.server.getMostRecentlyUsedWorkspace = assert.fail;
    await service.doInit();
    assert.equal(service.workspace.resource.toString(), directory.toString());
    assert.equal(service.workspace.isDirectory, true);
});

async function activeWorkspace(t, approved) {
    const service = workspace(t);
    await service.doInit();
    assert.ok(service instanceof DirectoryWorkspaceService);
    assert.equal(service.workspace.resource.toString(), directory.toString());
    service.server.setMostRecentlyUsedWorkspace = assert.fail;
    service.windowService.isSafeToShutDown = t.mock.fn(async () => approved);
    return service;
}

test('local Electron opens the validated directory in a resident page without shutting down the source', async t => {
    const service = await activeWorkspace(t, false);
    const current = service.workspace;
    const hash = window.location.hash;
    const open = t.mock.fn(async () => true);
    window.arkWorkspacePages = { open };
    await service.openWorkspace(neighbor.withQuery('ignored').withFragment('ignored'));
    assert.deepEqual(open.mock.calls.map(call => call.arguments), [[neighbor.toString()]]);
    assert.equal(service.windowService.isSafeToShutDown.mock.callCount(), 0);
    assert.equal(service.windowService.reload.mock.callCount(), 0);
    assert.equal(service.windowService.openNewWindow.mock.callCount(), 0);
    assert.equal(service.workspace, current);
    assert.equal(window.location.hash, hash);
});

test('invalid directory targets never reach the resident page bridge', async t => {
    const service = await activeWorkspace(t, true);
    const open = t.mock.fn();
    window.arkWorkspacePages = { open };
    await assert.rejects(service.openWorkspace(file), /directory/i);
    await assert.rejects(service.openWorkspace(URI.fromFilePath('/missing')), /directory/i);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(service.windowService.reload.mock.callCount(), 0);
});

test('a resident page open failure propagates without reloading the source', async t => {
    const service = await activeWorkspace(t, true);
    window.arkWorkspacePages = { open: async () => { throw new Error('Page failed'); } };
    await assert.rejects(service.openWorkspace(neighbor, { preserveWindow: true }), /Page failed/);
    assert.equal(service.windowService.reload.mock.callCount(), 0);
});

function remoteFixture(t, sshRecovery) {
    setupWindow(t);
    const entries = new Map();
    window.localStorage = {
        getItem: key => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value)
    };
    const localMRU = t.mock.fn(() => directory.toString());
    t.after(() => assert.equal(localMRU.mock.callCount(), 0));
    function create({ hash = '', port = 4000, reload, type = 'ssh', name = 'host', home = 'file:///home/user' } = {}) {
        window.location.search = `?localPort=4001&port=${port}`;
        if (reload !== undefined) window.location.searchParams.set('arkcodeReload', reload);
        window.location.hash = hash;
        const service = createWorkspace(t);
        service.sshRecovery = sshRecovery;
        service.server.getMostRecentlyUsedWorkspace = localMRU;
        service.server.setMostRecentlyUsedWorkspace = localMRU;
        service.remoteStatusService = { getStatus: t.mock.fn(async () => ({ alive: true, type, name })) };
        service.envVariableServer = { getHomeDirUri: t.mock.fn(async () => home) };
        return service;
    }
    async function start(options) {
        const service = create(options);
        await service.doInit();
        return service;
    }
    return { entries, create, start };
}

const order = [neighbor.toString(), directory.toString()];
const explicit = encodeURI(directory.path.toString());

test('remote Electron opens a validated directory through the resident page bridge', async t => {
    const { start } = remoteFixture(t);
    const service = await start({ hash: explicit });
    const open = t.mock.fn(async () => true);
    window.arkWorkspacePages = { open };
    assert.equal(service.workspacePages, window.arkWorkspacePages);
    await service.openWorkspace(neighbor);
    assert.deepEqual(open.mock.calls.map(call => call.arguments), [[neighbor.toString()]]);
    assert.equal(service.windowService.reload.mock.callCount(), 0);
    service.markWorkspaceActive();
});

test('a false remote page open reports the target and retry guidance to the picker', async t => {
    const { start } = remoteFixture(t);
    const service = await start({ hash: explicit });
    window.arkWorkspacePages = { open: async () => false };
    await assert.rejects(service.openWorkspace(neighbor, { preserveWindow: true }), error => {
        assert.match(error.message, /could not open remote workspace/i);
        assert.ok(error.message.includes(neighbor.toString(true)));
        assert.match(error.message, /try again/i);
        return true;
    });
    assert.equal(service.windowService.reload.mock.callCount(), 0);
});

test('SSH RPC restores validated directories on a fresh origin even when the scope is ephemeral', async t => {
    let session;
    const rpc = {
        readSession: t.mock.fn(async () => session),
        saveSession: t.mock.fn(async (port, value) => { session = value; })
    };
    const { start, entries } = remoteFixture(t, rpc);
    const first = await start({ home: 'relative' });
    first.saveRemoteSession(order, order[1]);
    assert.deepEqual(rpc.saveSession.mock.calls[0].arguments, [4000, { directories: order, active: order[1], recent: [order[1], order[0]] }]);
    assert.equal(entries.size, 0);
    window.localStorage = { getItem: () => null, setItem: () => assert.fail('Unexpected legacy write') };
    session = { ...session, directories: [...order, 'file:///a/../b', remote, order[0]] };
    const next = await start({ port: 5902, hash: DEFAULT_WINDOW_HASH, home: 'relative' });
    assert.deepEqual(rpc.readSession.mock.calls[1].arguments, [5902]);
    assert.deepEqual(next.remoteDirectories, order);
    assert.equal(next.workspace.resource.toString(), order[1]);
    const closed = await start({ port: 5902, hash: DEFAULT_WINDOW_HASH, reload: '1' });
    assert.deepEqual(closed.remoteDirectories, []);
    assert.equal(closed.workspace, undefined);
    closed.saveRemoteSession([]);
    assert.equal(rpc.saveSession.mock.calls[1].arguments[0], 5902);
    assert.deepEqual(session.directories, []);
    assert.deepEqual(session.recent, [order[1], order[0]]);
    assert.deepEqual((await start()).remoteDirectories, []);
});

test('remote recent folders survive last close and exclude local, missing and invalid entries', async t => {
    const { start, entries } = remoteFixture(t);
    const initial = await start();
    entries.set(`arkcode.workspaceSession:${initial.remoteScope}`, JSON.stringify({
        directories: order, active: order[1],
        recent: [remote, null, 'file:///missing', file.toString(), 'file:///a/../b', order[0], order[0]]
    }));
    const closed = await start({ hash: DEFAULT_WINDOW_HASH, reload: '1' });
    closed.saveRemoteSession([]);
    const next = await start();
    next.server.getRecentWorkspaces = t.mock.fn(() => []);
    const result = await next.recentEntries();
    assert.equal(next.server.getRecentWorkspaces.mock.callCount(), 0);
    assert.deepEqual(result.hosts, []);
    assert.deepEqual(result.directories.map(item => [item.uri.toString(), item.description]), [
        [order[1], directory.path.toString()], [order[0], neighbor.path.toString()]
    ]);
    assert.deepEqual((await (await start({ name: 'other' })).recentEntries()).directories, []);
});

test('remote folder history promotes the active tab and retains up to 20 unique paths', async t => {
    let saved;
    const { start } = remoteFixture(t, {
        readSession: async () => saved,
        saveSession: async (_, session) => { saved = session; }
    });
    const service = await start();
    const paths = Array.from({ length: 21 }, (_, i) => `file:///project/${i}`);
    service.saveRemoteSession(paths, paths[20]);
    service.saveRemoteSession([paths[1]], paths[1]);
    service.saveRemoteSession([]);
    assert.deepEqual(saved.recent, [paths[1], paths[20], paths[0], ...paths.slice(2, 19)]);
});

test('SSH RPC migrates legacy state and respects an explicitly empty persisted session', async t => {
    let saved;
    const { start, entries } = remoteFixture(t, {
        readSession: async () => saved,
        saveSession: async (_, session) => { saved = session; }
    });
    const first = await start();
    const key = `arkcode.workspaceSession:${first.remoteScope}`;
    const legacy = JSON.stringify({ directories: order, active: order[1] });
    entries.set(key, legacy);
    const migrated = await start();
    assert.deepEqual(migrated.remoteDirectories, order);
    migrated.saveRemoteSession([]);
    assert.equal(entries.get(key), legacy);
    assert.deepEqual((await start()).remoteDirectories, []);
});

test('SSH lookup runs alongside scope resolution and protects stored data on timeout', async t => {
    const rpc = { readSession: t.mock.fn(() => new Promise(() => {})), saveSession: t.mock.fn(async () => {}) };
    const { create } = remoteFixture(t, rpc);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const service = create();
    const startup = service.doInit();
    assert.equal(service.remoteStatusService.getStatus.mock.callCount(), 1);
    assert.equal(rpc.readSession.mock.callCount(), 1);
    t.mock.timers.tick(5000);
    await startup;
    service.saveRemoteSession([]);
    assert.equal(rpc.saveSession.mock.callCount(), 0);
    service.saveRemoteSession(order, order[1]);
    assert.equal(rpc.saveSession.mock.callCount(), 1);
});

test('SSH restores the ordered list and active directory across forwarded ports and login fragments', async t => {
    const { start } = remoteFixture(t);
    const first = await start();
    assert.ok(first.remoteScope);
    assert.deepEqual(first.remoteDirectories, []);
    first.saveRemoteSession(order, directory.toString());
    for (const hash of ['', DEFAULT_WINDOW_HASH]) {
        const restored = await start({ hash, port: 5902 });
        assert.deepEqual(restored.remoteStatusService.getStatus.mock.calls[0].arguments, [5902]);
        assert.equal(restored.remoteScope, first.remoteScope);
        assert.deepEqual(restored.remoteDirectories, order);
        assert.equal(restored.workspace.resource.toString(), directory.toString());
    }
});

test('explicit remote targets take precedence; an explicit last close suppresses login restoration', async t => {
    const { start } = remoteFixture(t);
    const first = await start();
    first.saveRemoteSession(order, neighbor.toString());
    const target = await start({ hash: explicit, reload: '1' });
    assert.equal(target.workspace.resource.toString(), directory.toString());
    assert.deepEqual(target.remoteDirectories, order);
    const missing = await start({ hash: '/missing' });
    assert.equal(missing.workspace, undefined);
    assert.deepEqual(missing.remoteDirectories, order);
    const closed = await start({ hash: DEFAULT_WINDOW_HASH, reload: '1' });
    assert.equal(closed.workspace, undefined);
    assert.deepEqual(closed.remoteDirectories, []);
    closed.saveRemoteSession([]);
    const next = await start();
    assert.equal(next.workspace, undefined);
    assert.deepEqual(next.remoteDirectories, []);
});

test('a failed remote stat preserves the directory order and the active target for retry', async t => {
    const { start, create } = remoteFixture(t);
    (await start()).saveRemoteSession(order, directory.toString());
    const failed = create();
    failed.fileService.activateProvider = () => ({ stat() { throw new Error('Unavailable'); } });
    await failed.doInit();
    assert.equal(failed.workspace, undefined);
    assert.deepEqual(failed.remoteDirectories, order);
    failed.saveRemoteSession(failed.remoteDirectories);
    assert.equal((await start()).workspace.resource.toString(), directory.toString());
});

test('remote session validation rejects malformed state, noncanonical directories and unlisted active targets', async t => {
    const { entries, start } = remoteFixture(t);
    const first = await start();
    const invalid = ['ssh://host/project', 'relative', 'file:relative', 'file:///a/../b', 'file:///a/',
        'file:///a?x', 'file:///b#x', 'file:///a%00', 'file://user@host/share', null, 42];
    first.saveRemoteSession([...invalid, ...order, ...order], 'file:///elsewhere');
    const [key, saved] = entries.entries().next().value;
    assert.deepEqual(JSON.parse(saved), { directories: order, recent: order });
    for (const raw of ['{bad', 'null', '{"directories":"file:///a"}', JSON.stringify({ directories: invalid })]) {
        entries.set(key, raw);
        const service = await start();
        assert.deepEqual(service.remoteDirectories, []);
        assert.equal(service.workspace, undefined);
    }
    entries.set(key, JSON.stringify({ directories: [...invalid, order[0], order[0]], active: order[1] }));
    const valid = await start();
    assert.deepEqual(valid.remoteDirectories, [order[0]]);
    assert.equal(valid.workspace, undefined);
});

test('blocked local storage leaves explicit remote navigation and in-memory order available', async t => {
    const { start } = remoteFixture(t);
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('Storage is blocked'); } });
    const service = await start({ hash: explicit });
    assert.equal(service.workspace.resource.toString(), directory.toString());
    service.saveRemoteSession(order, order[1]);
    assert.deepEqual(service.remoteDirectories, order);
});

test('remote identity lookup runs in parallel and isolates timed out or unavailable connections', async t => {
    const { entries, create, start } = remoteFixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = create();
    const home = Promise.withResolvers();
    pending.envVariableServer.getHomeDirUri = t.mock.fn(() => home.promise);
    const startup = pending.doInit();
    assert.equal(pending.remoteStatusService.getStatus.mock.callCount(), 1);
    assert.equal(pending.envVariableServer.getHomeDirUri.mock.callCount(), 1);
    t.mock.timers.tick(5000);
    await startup;
    const scope = pending.remoteScope;
    assert.ok(scope);
    home.resolve('file:///home/user');
    pending.saveRemoteSession(order, order[0]);
    assert.deepEqual(pending.remoteDirectories, order);
    const unavailable = create({ hash: explicit });
    unavailable.remoteStatusService = undefined;
    await unavailable.doInit();
    assert.equal(unavailable.workspace.resource.toString(), directory.toString());
    const disconnected = create();
    disconnected.remoteStatusService.getStatus = async () => ({ alive: false });
    await disconnected.doInit();
    const malformed = await start({ home: 'relative' });
    const healthy = await start();
    const scopes = [scope, unavailable.remoteScope, disconnected.remoteScope, malformed.remoteScope, healthy.remoteScope];
    assert.ok(scopes.every(Boolean));
    assert.equal(new Set(scopes).size, scopes.length);
    assert.equal(pending.remoteScope, scope);
    assert.equal(entries.size, 0);
});

test('Theia storage preserves local keys and isolates remote sessions by type, name, home and directory', async t => {
    const { start } = remoteFixture(t);
    const writes = new Map();
    function storage(service) {
        const storage = frontend(WorkspaceStorageService);
        storage.workspaceService = service;
        storage.storageService = { setData: (key, value) => writes.set(key, value), getData: key => writes.get(key) };
        storage.init();
        return storage;
    }
    window.location.search = '?port=4001';
    const local = createWorkspace(t);
    await local.doInit();
    assert.equal(local.remoteScope, undefined);
    assert.equal(local.remoteDirectories, undefined);
    const localStorage = storage(local);
    assert.equal(localStorage.getPrefix(undefined), '_global_');
    await localStorage.setData('layout', 'local');
    assert.equal(writes.get(`${directory}:layout`), 'local');

    const first = await start({ hash: explicit });
    first.saveRemoteSession(order, order[1]);
    const remoteStorage = storage(first);
    await remoteStorage.setData('layout', 'remote');
    assert.equal(writes.get(`${first.remoteScope}:${directory}:layout`), 'remote');
    assert.equal(await storage(await start({ port: 5000 })).getData('layout'), 'remote');
    for (const change of [{ type: 'container' }, { name: 'other' }, { home: 'file:///home/other' }]) {
        const other = await start({ ...change, hash: explicit });
        assert.notEqual(other.remoteScope, first.remoteScope);
        assert.deepEqual(other.remoteDirectories, []);
        assert.equal(await storage(other).getData('layout'), undefined);
    }
    const another = await start({ hash: encodeURI(neighbor.path.toString()) });
    assert.equal(await storage(another).getData('layout'), undefined);
    assert.equal(await localStorage.getData('layout'), 'local');
});

test('activating a resident directory updates the most recent workspace', async t => {
    const service = await activeWorkspace(t, true);
    const update = t.mock.fn();
    service.server.setMostRecentlyUsedWorkspace = update;
    service.markWorkspaceActive();
    assert.deepEqual(update.mock.calls.map(call => call.arguments), [[directory.toString()]]);
});

function mockWorkspaceTheme() {
    const variables = {
        '--theia-editor-background': ' #121212 ',
        '--theia-foreground': '#ededed',
        '--theia-titleBar-activeBackground': '#212121',
        '--theia-activityBar-background': '#323232',
        '--theia-widget-border': 'rgba(255, 255, 255, 0.2)'
    };
    window.document = { body: { textContent: 'Private document content' } };
    window.getComputedStyle = element => {
        assert.equal(element, window.document.body);
        return { getPropertyValue: key => variables[key] ?? '' };
    };
}

test('Electron saves only the current theme colors in session storage before reloading', async t => {
    const service = await activeWorkspace(t, true);
    mockWorkspaceTheme();
    const setItem = t.mock.fn();
    window.sessionStorage = { setItem };
    service.windowService.reload.mock.mockImplementation(() => {
        assert.equal(setItem.mock.callCount(), 1);
        const [key, value] = setItem.mock.calls[0].arguments;
        assert.equal(key, 'arkcode.workspaceTransition.colors');
        assert.deepEqual(JSON.parse(value), {
            background: '#121212',
            foreground: '#ededed',
            titleBar: '#212121',
            rail: '#323232',
            border: 'rgba(255, 255, 255, 0.2)'
        });
    });
    await service.openWorkspace(neighbor);
    assert.equal(service.windowService.reload.mock.callCount(), 1);
});

test('blocked session storage still allows an approved Electron workspace switch', async t => {
    const service = await activeWorkspace(t, true);
    mockWorkspaceTheme();
    const blocked = t.mock.fn(() => { throw new Error('Storage is blocked'); });
    Object.defineProperty(window, 'sessionStorage', { get: blocked });
    assert.equal(await service.closeAndSwitch(neighbor), true);
    assert.equal(blocked.mock.callCount(), 1);
    const { reload } = service.windowService;
    assert.equal(reload.mock.callCount(), 1);
    assert.equal(reload.mock.calls[0].arguments[0].hash, encodeURI(neighbor.path.toString()));
});

test('closing the active workspace reloads its neighbor in place after approval', async t => {
    const service = await activeWorkspace(t, true);
    assert.equal(await service.closeAndSwitch(neighbor.withQuery('ignored')), true);
    const { isSafeToShutDown, reload, openNewWindow } = service.windowService;
    assert.deepEqual(isSafeToShutDown.mock.calls.map(call => call.arguments), [[StopReason.Reload]]);
    assert.equal(openNewWindow.mock.callCount(), 0);
    assert.equal(reload.mock.callCount(), 1);
    assert.deepEqual(reload.mock.calls[0].arguments, [{
        hash: encodeURI(neighbor.path.toString()),
        search: { port: '4000', name: 'a%26b%3Dc%20d', arkcodeReload: '0' }
    }]);
});

test('closing the last workspace requests an empty window instead of restoring the MRU', async t => {
    const service = await activeWorkspace(t, true);
    assert.equal(await service.closeAndSwitch(), true);
    const { isSafeToShutDown, reload } = service.windowService;
    assert.equal(isSafeToShutDown.mock.callCount(), 1);
    assert.equal(reload.mock.callCount(), 1);
    const [{ hash }] = reload.mock.calls[0].arguments;
    assert.equal(hash, DEFAULT_WINDOW_HASH);
    window.location.hash = hash;
    service.server.getMostRecentlyUsedWorkspace = assert.fail;
    assert.equal(await service.doGetDefaultWorkspaceUri(), undefined);
});

test('a shutdown veto keeps the active workspace and cancels the switch', async t => {
    const service = await activeWorkspace(t, false);
    const current = service.workspace;
    const hash = window.location.hash;
    assert.equal(await service.closeAndSwitch(neighbor), false);
    assert.equal(service.windowService.reload.mock.callCount(), 0);
    assert.equal(service.workspace, current);
    assert.equal(window.location.hash, hash);
});

test('closing rejects an invalid neighbor before asking to shut down', async t => {
    const service = await activeWorkspace(t, true);
    const current = service.workspace;
    await assert.rejects(service.closeAndSwitch(file), /directory/i);
    await assert.rejects(service.closeAndSwitch(URI.fromFilePath('/missing')), /directory/i);
    assert.equal(service.windowService.isSafeToShutDown.mock.callCount(), 0);
    assert.equal(service.windowService.reload.mock.callCount(), 0);
    assert.equal(service.workspace, current);
});

test('an explicit new window keeps the query and carries the directory in its fragment', async t => {
    const service = workspace(t);
    await service.doInit();
    window.arkWorkspacePages = { open: assert.fail };
    await service.openWorkspace(directory, { preserveWindow: false });
    const { reload, openNewWindow } = service.windowService;
    assert.equal(reload.mock.callCount(), 0);
    assert.equal(openNewWindow.mock.callCount(), 1);
    const target = new URL(openNewWindow.mock.calls[0].arguments[0]);
    assert.equal(target.search, window.location.search);
    assert.equal(target.hash, `#${encodeURI(directory.path.toString())}`);
});

async function workspaceServer(args, recentRoots) {
    const server = backend(DefaultWorkspaceServer);
    server.cliParams = backend(WorkspaceCliContribution);
    server.workspaceHandlers = { getContributions: () => [backend(FileWorkspaceHandlerContribution)] };
    server.readRecentWorkspacePathsFromUserHome = () => ({ recentRoots });
    server.writeToUserHome = assert.fail;
    await server.cliParams.setArguments(args);
    await server.doInit();
    return server;
}

test('CLI selects the first existing directory and restores history only for omitted targets', async () => {
    const recent = FileUri.create(dirname(__dirname)).toString();
    const here = FileUri.create(__dirname).toString();
    for (const [args, expected] of [
        [{ _: [] }, recent],
        [{ _: [__filename] }, ''],
        [{ _: [__filename, __dirname, dirname(__dirname)] }, here],
        [{ _: [], 'root-dir': __filename }, ''],
        [{ _: [], 'root-dir': __dirname }, here]
    ]) {
        const server = await workspaceServer(args, [recent]);
        assert.equal(await server.getMostRecentlyUsedWorkspace(), expected);
    }
});

test('backend excludes files from startup, recent history and MRU writes', async () => {
    const here = FileUri.create(__dirname).toString();
    const script = FileUri.create(__filename).toString();
    const server = await workspaceServer({ _: [] }, [script, here, remote]);
    assert.equal(await server.getMostRecentlyUsedWorkspace(), undefined);
    assert.deepEqual(await server.getRecentWorkspaces(), [here, remote]);
    await server.setMostRecentlyUsedWorkspace(script);
    assert.equal(await server.getMostRecentlyUsedWorkspace(), undefined);
});
