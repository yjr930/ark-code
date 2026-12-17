const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');
require('@theia/core/shared/reflect-metadata');

const prefix = join(__dirname, 'Ark Code');
const release = join(prefix, 'releases', 'ide', '1.0.0');
const launcher = join(prefix, 'bin', 'arkcode-ide.exe');
const shortcut = join(prefix, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Ark Code.lnk');
const app = {
    isPackaged: false, getAppPath: () => release, getPath: () => prefix, whenReady: async () => {},
    getJumpListSettings: () => ({ removedItems: [] }), setJumpList() {}
};
const shell = { readShortcutLink() {}, writeShortcutLink() {} };

function stub(id, exports) {
    const key = require.resolve(id);
    const previous = require.cache[key];
    require.cache[key] = { loaded: true, exports };
    after(() => previous ? require.cache[key] = previous : delete require.cache[key]);
}
stub('@theia/electron/shared/electron', { app, shell });
stub('@theia/core/lib/electron-main/electron-main-application', {
    ElectronMainApplication: class {
        async start(config) { this.config = config; }
        async createWindow() { return { setAppDetails(details) { this.details = details; } }; }
    }
});
const { getWindowsTaskbarIdentity, syncWindowsTaskbarShortcut } = require('../lib/electron-main/windows-taskbar');
const { WindowsMainApplication } = require('../lib/electron-main/windows-main-application');
const { buildWindowsJumpList, WindowsJumpListContribution } = require('../lib/electron-main/windows-jump-list');

function installed(t, hasShortcut = false) {
    t.mock.method(fs, 'existsSync', path => path === launcher || (hasShortcut && path === shortcut));
}

test('direct release launches use the installed launcher; development keeps a separate AppID', t => {
    installed(t);
    assert.deepEqual(getWindowsTaskbarIdentity(), {
        appId: 'ArkCode.IDE', launcher, iconPath: launcher, relaunchCommand: `"${launcher}" launch`
    });
    t.mock.method(app, 'getAppPath', () => __dirname);
    assert.deepEqual(getWindowsTaskbarIdentity(), {
        appId: 'ArkCode.IDE.Development', iconPath: process.execPath,
        relaunchCommand: `"${process.execPath}" "${__dirname}"`
    });
});

test('only the matching Start Menu launch shortcut without an AppID receives an update', t => {
    installed(t, true);
    const identity = getWindowsTaskbarIdentity();
    const matching = { target: launcher.toUpperCase(), args: 'launch', description: 'Ark Code', appUserModelId: '' };
    const write = t.mock.method(shell, 'writeShortcutLink', () => true);
    let details;
    t.mock.method(shell, 'readShortcutLink', () => details);
    for (const override of [{ target: process.execPath }, { args: 'launch --other' }, { appUserModelId: 'Other.IDE' }, {}]) {
        details = { ...matching, ...override };
        syncWindowsTaskbarShortcut(identity);
    }
    assert.deepEqual(write.mock.calls.map(call => call.arguments), [
        [shortcut, 'update', { ...matching, appUserModelId: 'ArkCode.IDE' }]
    ]);
});

test('Theia and each window share the installed AppID and Ark Code relaunch details', async t => {
    installed(t);
    const main = new WindowsMainApplication();
    await main.start({ applicationName: 'Ark Code', electron: { appUserModelId: 'Electron', uriScheme: 'arkcode' } });
    assert.deepEqual(main.config.electron, { appUserModelId: 'ArkCode.IDE', uriScheme: 'arkcode' });
    for (const win of [await main.createWindow(), await main.createWindow()]) {
        assert.deepEqual(win.details, {
            appId: 'ArkCode.IDE', appIconPath: launcher, appIconIndex: 0,
            relaunchCommand: `"${launcher}" launch`, relaunchDisplayName: 'Ark Code'
        });
    }
});

// Theia's fsPath() uppercases Windows drive letters when resolving workspace URIs.
const workspacePath = __dirname.replace(/^[a-z]:/, drive => drive.toUpperCase());
const workspace = pathToFileURL(workspacePath).href;
const parent = pathToFileURL(dirname(workspacePath)).href;
const options = { isPackaged: false, appPath: release, iconPath: launcher };

test('Jump List filters removed arguments and keeps New Window even without recent workspaces', () => {
    const tasks = { type: 'tasks', items: [{
        type: 'task', title: 'New Window', program: process.execPath, iconPath: launcher, iconIndex: 0,
        args: `"${release}" !empty`
    }] };
    assert.deepEqual(buildWindowsJumpList([], 'Recent', options), [tasks]);
    const removed = [{ args: `"${release}" "${dirname(workspacePath)}"` }];
    assert.deepEqual(buildWindowsJumpList([parent], 'Recent', options, removed), [tasks]);
    const [first, recent] = buildWindowsJumpList([parent, workspace], 'Recent', options, removed);
    assert.deepEqual(first, tasks);
    assert.equal(recent.type, 'custom');
    assert.deepEqual(recent.items.map(item => item.args), [`"${release}" "${workspacePath}"`]);
});

test('Jump List falls back to New Window once if a combined submission fails or settings are unavailable', async t => {
    installed(t);
    t.mock.method(console, 'warn', () => {});
    const contribution = new WindowsJumpListContribution();
    contribution.listening = true; // Exercise the deferred submission without platform-specific IPC registration.
    const full = buildWindowsJumpList([workspace], 'Recent', options);
    const tasks = [full[0]];
    const submit = t.mock.method(app, 'setJumpList');
    async function submissions(result, uris = [workspace]) {
        submit.mock.mockImplementation(result);
        submit.mock.resetCalls();
        contribution.onRecentWorkspacesChanged({}, uris, 'Recent');
        await new Promise(resolve => setImmediate(resolve));
        return submit.mock.calls.map(call => call.arguments[0]);
    }
    const fail = () => { throw new Error('Jump List unavailable'); };
    assert.deepEqual(await submissions(() => 'ok'), [full]);
    assert.deepEqual(await submissions(() => 'error'), [full, tasks]);
    assert.deepEqual(await submissions(fail), [full, tasks]);
    assert.deepEqual(await submissions(() => 'error', []), [tasks]);
    t.mock.method(app, 'getJumpListSettings', fail);
    assert.deepEqual(await submissions(() => 'ok'), [tasks]);
});
