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

function workspace(t, hash = '') {
    const location = new URL('file:///index.html?port=4000&name=a%26b%3Dc%20d&arkcodeReload=1');
    location.hash = hash;
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location } });
    t.after(() => previous ? Object.defineProperty(globalThis, 'window', previous) : delete globalThis.window);
    t.mock.method(environment.electron, 'is', () => true);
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

test('remote Electron sessions keep the in-place reload path', async t => {
    const service = await activeWorkspace(t, true);
    window.arkWorkspacePages = { open: assert.fail };
    window.location.searchParams.set('localPort', '4001');
    assert.equal(service.workspacePages, undefined);
    await service.openWorkspace(neighbor);
    assert.equal(service.windowService.reload.mock.callCount(), 1);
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
