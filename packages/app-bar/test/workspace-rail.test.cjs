const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const URI = require('@theia/core/lib/common/uri').default;

// Load the compiled classes without starting the browser shell or dependency injection.
function stub(id, exports = {}) {
    const key = require.resolve(id);
    const previous = require.cache[key];
    require.cache[key] = { loaded: true, exports };
    after(() => previous ? require.cache[key] = previous : delete require.cache[key]);
}
let port = 4000;
const decorator = () => () => {};
stub('@theia/core/shared/inversify', { inject: decorator, injectable: decorator, named: decorator });
stub('@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source', { getCurrentPort: () => port });
stub('@theia/core', { Emitter: require('@theia/core/lib/common/event').Emitter });
stub('@theia/core/lib/browser');
stub('@theia/core/lib/browser/window/window-service');
stub('@theia/remote/lib/electron-browser/remote-ssh-contribution');
stub('@theia/filesystem/lib/browser/file-dialog/file-dialog-service');
stub('@theia/filesystem/lib/browser/file-service');
stub('@theia/filesystem/lib/common/files');
stub('../lib/browser/directory-workspace-service', { DirectoryWorkspaceService: class {} });
stub('../lib/browser/application-shell-with-app-bar');
stub('../src/browser/style/workspace-rail.css');
const { AppBarService } = require('../lib/browser/app-bar-service');
const { WorkspaceIcons } = require('../lib/browser/workspace-icons');
const { WorkspaceRailContribution } = require('../lib/browser/workspace-rail-contribution');
const { RecentSshContribution } = require('../lib/electron-browser/recent-ssh-contribution');
const alpha = new URI('file:///work/alpha');
const beta = new URI('file:///work/beta');

test('the directory picker ignores cancellation and the current directory, then switches in place', async () => {
    const rail = new WorkspaceRailContribution();
    rail.active = alpha.toString();
    let choice;
    const opened = [];
    rail.dialogs = { showOpenDialog({ canSelectFiles, canSelectFolders, canSelectMany }) {
        assert.deepEqual([canSelectFiles, canSelectFolders, canSelectMany], [false, true, false]);
        return choice;
    } };
    rail.workspaces = { openWorkspace: (...args) => opened.push(args) };
    rail.messages = { error: assert.fail };
    for (choice of [undefined, alpha, new URI(`${alpha}/`)]) {
        await rail.chooseDirectory();
        assert.deepEqual(opened, []);
    }
    choice = beta;
    await rail.chooseDirectory();
    assert.deepEqual(opened, [[beta, { preserveWindow: true }]]);
});

function mockGlobal(t, name, value) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
}

function recentFixture(t) {
    mockGlobal(t, 'location', { search: '?port=4000' });
    const rail = new WorkspaceRailContribution();
    const remote = new RecentSshContribution();
    const handlers = new Map();
    rail.commands = {
        registerCommand: ({ id }, handler) => handlers.set(id, handler),
        executeCommand: (id, ...args) => handlers.get(id).execute(...args)
    };
    rail.registerCommands(rail.commands);
    remote.registerCommands(rail.commands);
    const entries = {
        directories: [{ uri: alpha, label: 'alpha', description: '/work/alpha' }],
        hosts: [{ host: 'dev', user: 'alice' }]
    };
    const calls = [];
    rail.messages = { error: message => calls.push(['error', message]), info: message => calls.push(['info', message]) };
    rail.workspaces = { recentEntries: async () => entries, openWorkspace: (...args) => calls.push(['open', ...args]) };
    remote.ssh = { async sendSSHConnect(...args) { calls.push(['ssh', ...args]); return '5000'; } };
    remote.windows = { openNewDefaultWindow: options => calls.push(['window', options]) };
    return { rail, remote, entries, calls, execute: rail.commands.executeCommand };
}

test('recent picker separates directories from SSH hosts and opens hosts in new windows', async t => {
    const { rail, entries, calls, execute } = recentFixture(t);
    let items;
    let index;
    rail.input = { showQuickPick(picks) { items = picks; return picks[index]; } };
    await execute('arkcode.workspace.recent');
    assert.deepEqual(items, [
        { value: alpha, label: 'alpha', description: '/work/alpha' },
        { type: 'separator' },
        { value: entries.hosts[0], label: 'alice@dev', description: 'SSH · New Window' }
    ]);
    assert.deepEqual(calls, []);
    index = 0;
    const directories = entries.directories;
    entries.directories = [];
    await execute('arkcode.workspace.recent');
    assert.equal(items.length, 1);
    entries.directories = directories;
    entries.hosts = [];
    await execute('arkcode.workspace.recent');
    assert.equal(items.length, 1);
    entries.directories = [];
    rail.input.showQuickPick = assert.fail;
    await execute('arkcode.workspace.recent');
    assert.deepEqual(calls, [
        ['ssh', 'dev', 'alice'], ['window', { search: { port: '5000', localPort: '4000' } }],
        ['open', alpha, { preserveWindow: true }], ['info', 'No recent workspaces.']
    ]);
});

test('Welcome reuses recent dispatch, preserves explicit localPort and reports connection failures', async t => {
    const { remote, entries, calls, execute } = recentFixture(t);
    location.search = '?port=4001&localPort=4000';
    const command = 'arkcode.workspace.openRecentEntry';
    await execute(command, beta);
    await execute(command, entries.hosts[0]);
    remote.ssh.sendSSHConnect = async () => { throw new Error('Connection failed'); };
    await execute(command, entries.hosts[0]);
    assert.deepEqual(calls, [
        ['open', beta, { preserveWindow: true }],
        ['ssh', 'dev', 'alice'], ['window', { search: { port: '5000', localPort: '4000' } }],
        ['error', 'Connection failed']
    ]);
});

function mockStorage(t, name) {
    const data = new Map();
    mockGlobal(t, name, {
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
        removeItem: key => data.delete(key)
    });
    return data;
}

function mockSessionStorage(t) {
    return mockStorage(t, 'sessionStorage');
}

test('window membership survives reload, deduplicates directory URIs and stays local to the window', t => {
    const data = mockSessionStorage(t);
    const rail = new WorkspaceRailContribution();
    for (const key of [alpha.toString(), `${alpha}/`, beta.toString()]) rail.buttons.set(key, {});
    rail.saveDirectories();
    assert.deepEqual([...new WorkspaceRailContribution().restoreDirectories()], [alpha.toString(), beta.toString()]);
    port++;
    t.after(() => { port--; });
    assert.equal(new WorkspaceRailContribution().restoreDirectories().size, 0);
    data.set(rail.storageKey, '{');
    t.mock.method(console, 'warn', () => {});
    assert.equal(rail.restoreDirectories().size, 0);
});

function mockRailDOM(t) {
    mockGlobal(t, 'HTMLButtonElement', class {
        style = {
            setProperty(name, value) { this[name] = value; },
            removeProperty(name) { delete this[name]; }
        };
        attributes = new Map();
        getAttribute(key) { return this.attributes.get(key) ?? null; }
        setAttribute(key, value) { this.attributes.set(key, value); }
        removeAttribute(key) { this.attributes.delete(key); }
        remove() {
            if (this.parent) {
                this.parent.children.splice(this.parent.children.indexOf(this), 1);
                this.parent = undefined;
            }
        }
    });
    const list = {
        children: [], insertions: 0,
        setAttribute() {}, addEventListener() {}, removeEventListener() {},
        append(button) { this.children.push(button); button.parent = this; },
        insertBefore(button, before) {
            button.remove();
            const index = this.children.indexOf(before);
            assert.notEqual(index, -1);
            this.children.splice(index, 0, button);
            button.parent = this;
            this.insertions++;
        }
    };
    mockGlobal(t, 'document', { createElement(tag) {
        if (tag === 'nav') return { ...list, children: [] };
        return new HTMLButtonElement();
    } });
    mockGlobal(t, 'requestAnimationFrame', () => {});
}

test('each directory remembers its registered app across close and port changes', async t => {
    mockSessionStorage(t);
    const data = mockStorage(t, 'localStorage');
    mockRailDOM(t);
    const editor = { id: 'editor' };
    const agents = { id: 'agents' };
    const terminal = { id: 'terminal' };
    let rail;
    async function reload(resource, apps = [editor, agents, terminal], initial = editor) {
        rail?.onStop();
        rail = new WorkspaceRailContribution();
        rail.workspaces = { ready: Promise.resolve(), workspace: resource && { resource, isDirectory: true } };
        rail.shell = { getWorkspaceRail: () => ({ node: { replaceChildren() {} } }) };
        rail.createIcon = () => new HTMLButtonElement();
        rail.messages = { error: assert.fail };
        rail.apps = { getContributions: () => apps };
        rail.appBarService = new AppBarService();
        rail.appBarService.setCurrentApp(initial);
        await rail.onDidInitializeLayout();
        return rail.appBarService.currentApp;
    }

    assert.equal(await reload(alpha), agents);
    rail.appBarService.setCurrentApp(editor);
    assert.equal(data.get(`arkcode.workspaceApp:${alpha}`), editor.id);
    assert.equal(await reload(beta), agents);
    rail.appBarService.setCurrentApp(terminal);
    assert.equal(await reload(new URI(`${alpha}/`)), editor);
    assert.equal(await reload(beta), terminal);
    assert.equal(await reload(beta, [editor, agents]), agents);
    assert.equal(await reload(alpha, [editor, terminal]), editor);
    rail.appBarService.setCurrentApp(terminal);
    const close = closeCommand(rail);
    assert.equal(close.isVisible(beta.toString()), true);
    assert.equal(close.isEnabled(beta.toString()), true);
    await close.execute(beta.toString());
    assert.equal(rail.active, alpha.toString());
    assert.deepEqual([...rail.restoreDirectories()], [alpha.toString()]);
    assert.equal(close.isVisible(beta.toString()), false);
    assert.equal(close.isEnabled(beta.toString()), false);
    assert.equal(await reload(beta), terminal);

    assert.equal(await reload(undefined, [editor, agents, terminal], agents), agents);
    const saved = [...data];
    rail.appBarService.setCurrentApp(terminal);
    assert.deepEqual([...data], saved);
    port++;
    t.after(() => { port--; });
    assert.equal(await reload(alpha), terminal);
});

function closeCommand(rail) {
    return iconCommand(rail, 'arkcode.workspace.close', 'Close Workspace');
}

function iconCommand(rail, id, label) {
    const commands = new Map();
    rail.registerCommands({ registerCommand: (command, handler) => commands.set(command.id, { command, handler }) });
    const { command, handler } = commands.get(id);
    assert.equal(command.label, label);
    const menu = [];
    rail.registerMenus({ registerMenuAction: (path, action) => menu.push([path, action.commandId]) });
    assert.ok(menu.some(([path, action]) => path[0] === 'arkcode-workspace-icon' && action === id));
    return handler;
}

function activeFixture(t, directories, active) {
    const data = mockSessionStorage(t);
    mockStorage(t, 'localStorage');
    mockGlobal(t, 'HTMLButtonElement', class {
        remove() { this.removed = true; }
    });
    const rail = new WorkspaceRailContribution();
    for (const uri of directories) rail.buttons.set(uri.toString(), new HTMLButtonElement());
    rail.saveDirectories();
    rail.active = active.toString();
    data.set(`${rail.storageKey}:icon:${active}`, JSON.stringify({ logo: 'B', color: '#112233' }));
    rail.workspaces = {};
    rail.apps = { getContributions: () => [] };
    rail.appBarService = new AppBarService();
    rail.restoreApp(rail.active);
    rail.appBarService.setCurrentApp({ id: 'terminal' });
    rail.messages = { error: assert.fail };
    const close = closeCommand(rail);
    assert.equal(close.isVisible(rail.active), true);
    assert.equal(close.isEnabled(rail.active), true);
    return { rail, close, data, button: rail.buttons.get(rail.active) };
}

const gamma = new URI('file:///work/gamma');

async function residentFixture(t, resource, directories, { remoteScope, remoteDirectories, initialUpdate } = {}) {
    const data = mockSessionStorage(t);
    mockStorage(t, 'localStorage');
    mockRailDOM(t);
    const rail = new WorkspaceRailContribution();
    const state = { visits: 0, notifications: 0, reads: [], logo: 'Q', saves: [] };
    data.set(rail.storageKey, JSON.stringify([gamma.toString()]));
    const pages = {
        async join(...args) {
            state.joined = args;
            if (initialUpdate) state.update(initialUpdate);
            return directories.map(String);
        },
        onUpdate(handler) { state.update = handler; return () => { state.update = undefined; }; },
        async icons() { state.notifications++; return true; }
    };
    rail.workspaces = {
        workspacePages: pages, ready: Promise.resolve(), workspace: resource && { resource, isDirectory: true },
        remoteScope, remoteDirectories,
        saveRemoteSession(...args) { state.saves.push(args); },
        markWorkspaceActive() { state.visits++; }
    };
    rail.apps = { getContributions: () => [] };
    rail.shell = { getWorkspaceRail: () => ({ node: { replaceChildren(list) { state.list = list; } } }) };
    rail.appBarService = new AppBarService();
    rail.messages = { error: assert.fail };
    rail.icons = {
        async read(uri) { state.reads.push(uri.toString()); return { logo: state.logo, color: '#112233' }; },
        async edit() { state.logo = 'L'; }
    };
    await rail.onDidInitializeLayout();
    return { rail, pages, data, state };
}

test('resident pages join by canonical URI and reuse buttons in window order before Add', async t => {
    const { rail, state } = await residentFixture(t, new URI(`${alpha}/`), [alpha, beta]);
    assert.deepEqual(state.joined, [alpha.toString()]);
    const { list } = state;
    const [first, second, add] = list.children;
    assert.equal(first.attributes.get('aria-pressed'), 'true');
    assert.equal(second.attributes.get('aria-pressed'), 'false');
    assert.equal(add.className, 'ark-workspace-add');
    assert.deepEqual([...rail.buttons.keys()], [alpha, beta].map(String));
    const insertions = list.insertions;
    state.update({ directories: [alpha, beta].map(String), active: true });
    assert.equal(list.insertions, insertions);
    state.update({ directories: [beta, alpha, gamma].map(String), active: false });
    assert.equal(list.children[0], second);
    assert.equal(list.children[1], first);
    assert.equal(list.children[2], rail.buttons.get(gamma.toString()));
    assert.equal(list.children[3], add);
    assert.deepEqual([...rail.buttons.keys()], [beta, alpha, gamma].map(String));
    assert.deepEqual(state.reads, [alpha, beta, gamma].map(String));
    assert.deepEqual(state.saves, []);
    rail.onStop();
    assert.equal(state.update, undefined);
});

test('remote join seeds dormant entries but only the foreground update commits the order and active page', async t => {
    const [a, b, c] = [alpha, beta, gamma].map(String);
    const { rail, state } = await residentFixture(t, beta, [beta, gamma], {
        remoteScope: 'ssh:one', remoteDirectories: [a, b, c]
    });
    assert.deepEqual(state.joined, [b, [a, b, c]]);
    assert.deepEqual(state.saves, []);
    state.update({ active: false, directories: [a, b, c] });
    assert.deepEqual(state.saves, []);
    state.update({ active: true, directories: [c, b, a] });
    state.update({ active: true, directories: [c, b] });
    assert.deepEqual(state.saves, [[[c, b, a], b], [[c, b], b]]);
    assert.deepEqual([...rail.buttons.keys()], [c, b]);
});

test('failed remote restore keeps dormant directories even when a foreground update precedes the join reply', async t => {
    const directories = [alpha, beta].map(String);
    const { rail, state } = await residentFixture(t, undefined, [], {
        remoteScope: 'ssh:one', remoteDirectories: directories, initialUpdate: { active: true, directories }
    });
    assert.deepEqual(state.joined, [undefined, directories]);
    assert.deepEqual([...rail.buttons.keys()], directories);
    assert.deepEqual(state.saves, [[directories, undefined]]);
});

test('only the committed empty remote page clears the session on final close', async t => {
    const { state } = await residentFixture(t, undefined, [], {
        remoteScope: 'ssh:one', remoteDirectories: [alpha.toString()]
    });
    assert.deepEqual(state.saves, []);
    state.update({ active: true, directories: [] });
    assert.deepEqual(state.saves, [[[], undefined]]);
});

test('remote app selection stays separate for identical directory paths on different hosts and locally', async t => {
    const { rail } = await residentFixture(t, alpha, [alpha], { remoteScope: 'ssh:one' });
    const key = alpha.toString();
    const editor = { id: 'editor' };
    const terminal = { id: 'terminal' };
    rail.apps = { getContributions: () => [editor, terminal] };
    rail.appBarService.setCurrentApp(terminal);
    rail.workspaces.remoteScope = 'ssh:two';
    rail.restoreApp(key);
    assert.equal(rail.appBarService.currentApp, editor);
    rail.workspaces.remoteScope = undefined;
    assert.equal(rail.appStorageKey(key), `arkcode.workspaceApp:${key}`);
    assert.equal(localStorage.getItem(rail.appStorageKey(key)), null);
    rail.workspaces.remoteScope = 'ssh:one';
    rail.restoreApp(key);
    assert.equal(rail.appBarService.currentApp, terminal);
});

test('remote switches bypass directory validation and stay busy until success or visible failure', async t => {
    const { rail, pages, state } = await residentFixture(t, alpha, [alpha, beta], { remoteScope: 'ssh:one' });
    const [, target] = state.list.children;
    const errors = [];
    rail.messages = { error: message => errors.push(message) };
    const opens = [];
    let finish;
    pages.open = key => {
        opens.push(key);
        return new Promise(resolve => { finish = resolve; });
    };
    const opening = target.onclick();
    await target.onclick();
    assert.deepEqual(opens, [beta.toString()]);
    assert.equal(target.getAttribute('aria-busy'), 'true');
    finish(false);
    await opening;
    assert.equal(target.getAttribute('aria-busy'), null);
    assert.deepEqual(errors, [`Could not open workspace: ${beta}`]);
    const retry = target.onclick();
    finish(true);
    await retry;
    assert.equal(target.getAttribute('aria-busy'), null);
    assert.equal(errors.length, 1);
    const validated = [];
    rail.workspaces.openWorkspace = async uri => validated.push(uri);
    await rail.open(gamma);
    assert.deepEqual(validated, [gamma]);
});

test('remote reactivation reuses icons and honors explicit refresh', async t => {
    const { state } = await residentFixture(t, alpha, [alpha, beta], { remoteScope: 'ssh:one' });
    const directories = [alpha, beta].map(String);
    state.update({ directories, active: false });
    state.update({ directories, active: true });
    assert.equal(state.visits, 1);
    assert.deepEqual(state.reads, directories);
    state.update({ directories, active: true, refreshIcons: true });
    assert.deepEqual(state.reads, [...directories, ...directories]);
});

test('an empty page joins without a directory and shows pending feedback on Add during a cold open', async t => {
    const { rail, state } = await residentFixture(t, undefined, []);
    assert.deepEqual(state.joined, [undefined]);
    assert.equal(state.list.children.length, 1);
    const [add] = state.list.children;
    let finish;
    rail.workspaces.openWorkspace = (uri, options) => {
        assert.equal(uri, alpha);
        assert.deepEqual(options, { preserveWindow: true });
        return new Promise(resolve => { finish = resolve; });
    };
    const opening = rail.open(alpha);
    assert.equal(add.attributes.get('aria-busy'), 'true');
    finish();
    await opening;
    assert.equal(add.attributes.has('aria-busy'), false);
});

test('a pending switch marks the target icon and clears its busy state on failure', async t => {
    const { rail, state } = await residentFixture(t, alpha, [alpha, beta]);
    const [first, second, add] = state.list.children;
    rail.workspaces.openWorkspace = async () => { throw new Error('Open failed'); };
    const opening = rail.open(beta);
    assert.equal(first.attributes.has('aria-busy'), false);
    assert.equal(second.attributes.get('aria-busy'), 'true');
    assert.equal(add.attributes.has('aria-busy'), false);
    await assert.rejects(opening, /Open failed/);
    assert.equal(second.attributes.has('aria-busy'), false);
});

test('reactivation records a visit and refreshes icons without restoring the app again', async t => {
    const { rail, state } = await residentFixture(t, alpha, [alpha]);
    const directories = [alpha.toString()];
    const button = rail.buttons.get(directories[0]);
    const terminal = { id: 'terminal' };
    rail.appBarService.setCurrentApp(terminal);
    state.update({ directories, active: false });
    state.logo = 'X';
    state.update({ directories, active: true });
    state.update({ directories, active: true });
    await Promise.resolve();
    assert.equal(state.visits, 1);
    assert.equal(state.reads.length, 2);
    assert.equal(rail.appBarService.currentApp, terminal);
    assert.equal(button.textContent, 'X');
    await iconCommand(rail, 'arkcode.workspace.editLogo', 'Edit Workspace Logo').execute(directories[0]);
    assert.equal(state.notifications, 1);
    assert.equal(button.textContent, 'L');
    state.logo = 'Z';
    state.update({ directories, active: true, refreshIcons: true });
    await Promise.resolve();
    assert.equal(button.textContent, 'Z');
    assert.equal(state.visits, 1);
});

test('resident close honors vetoes and evicts metadata only when main publishes the new list', async t => {
    const { rail, pages, state, data } = await residentFixture(t, beta, [alpha, beta, gamma]);
    const close = closeCommand(rail);
    const [a, b, c] = [alpha, beta, gamma].map(String);
    const calls = [];
    let allow = false;
    pages.close = async (key, next) => { calls.push([key, next]); return allow; };
    rail.appBarService.setCurrentApp({ id: 'editor' });
    const saved = [...data];
    await close.execute(b);
    await close.execute(a);
    assert.deepEqual(calls, [[b, c], [a, undefined]]);
    assert.deepEqual([...data], saved);
    assert.deepEqual([...rail.buttons.keys()], [a, b, c]);
    rail.appBarService.setCurrentApp({ id: 'terminal' });
    assert.equal(localStorage.getItem(rail.appStorageKey(b)), 'terminal');
    allow = true;
    await close.execute(c);
    assert.equal(rail.buttons.has(c), true);
    state.update({ directories: [a, b], active: true });
    assert.equal(rail.buttons.has(c), false);
    assert.equal(data.has(rail.iconStorageKey(c)), false);
    await close.execute(b);
    assert.deepEqual(calls.at(-1), [b, a]);
    state.update({ directories: [a], active: false });
    rail.appBarService.setCurrentApp({ id: 'editor' });
    assert.equal(localStorage.getItem(rail.appStorageKey(b)), 'terminal');
    assert.equal(data.has(rail.iconStorageKey(b)), false);
    assert.deepEqual([...rail.buttons.keys()], [a]);
    assert.equal(state.list.children.length, 2);
});

for (const [scenario, directories, target] of [
    ['switches to the next directory', [alpha, beta, gamma], gamma],
    ['switches to the previous directory at the end', [alpha, gamma, beta], gamma],
    ['opens an empty window for the last directory', [beta], undefined]
]) {
    test(`closing the active workspace ${scenario}`, async t => {
        const { rail, close, data, button } = activeFixture(t, directories, beta);
        const calls = [];
        rail.workspaces = { async closeAndSwitch(uri) {
            calls.push(uri?.toString());
            return true;
        } };
        await close.execute(beta.toString());
        assert.deepEqual(calls, [target?.toString()]);
        assert.equal(button.removed, true);
        assert.equal(close.isVisible(beta.toString()), false);
        const remaining = directories.filter(uri => uri !== beta).map(uri => uri.toString());
        assert.deepEqual([...new WorkspaceRailContribution().restoreDirectories()], remaining);
        rail.appBarService.setCurrentApp({ id: 'editor' });
        assert.equal(localStorage.getItem(rail.appStorageKey(beta.toString())), 'terminal');
        assert.equal(data.has(`${rail.storageKey}:icon:${beta}`), false);
    });
}

test('cancelling or failing an active close preserves the rail and its app listener', async t => {
    const { rail, close, data, button } = activeFixture(t, [alpha, beta], beta);
    const saved = [...data];
    const errors = [];
    rail.messages = { error: message => errors.push(message) };
    for (const closeAndSwitch of [async () => false, async () => { throw new Error('Switch failed'); }]) {
        rail.workspaces = { closeAndSwitch };
        await close.execute(beta.toString());
        assert.equal(rail.active, beta.toString());
        assert.equal(rail.buttons.get(rail.active), button);
        assert.equal(button.removed, undefined);
        assert.deepEqual([...data], saved);
    }
    assert.deepEqual(errors, ['Switch failed']);
    rail.appBarService.setCurrentApp({ id: 'editor' });
    assert.equal(localStorage.getItem(rail.appStorageKey(rail.active)), 'editor');
});

function iconRailFixture(t) {
    const data = mockSessionStorage(t);
    mockRailDOM(t);
    function load(uri) {
        const rail = new WorkspaceRailContribution();
        rail.messages = { error: assert.fail };
        rail.workspaces = {};
        let resolve;
        const pending = new Promise(done => { resolve = done; });
        rail.icons = { read: () => pending };
        const button = rail.createIcon(uri.toString());
        rail.buttons.set(uri.toString(), button);
        return { rail, button, async finish(icon) { resolve(icon); await pending; } };
    }
    return { data, load };
}

test('icons render immediately from the window cache and refresh from disk per port and directory', async t => {
    const { data, load } = iconRailFixture(t);
    const first = load(alpha);
    assert.equal(first.button.textContent, 'A');
    const original = { logo: '𠀀', color: '#112233' };
    await first.finish({ ...original, extra: 'ignored' });
    const key = `${first.rail.storageKey}:icon:${alpha}`;
    assert.deepEqual(JSON.parse(data.get(key)), original);
    const reload = load(alpha);
    assert.equal(reload.button.textContent, original.logo);
    assert.equal(reload.button.style['--ark-workspace-color'], original.color);
    const external = { logo: '新', color: '#FFFFFF' };
    await reload.finish(external);
    assert.equal(reload.button.textContent, external.logo);
    assert.equal(reload.button.style['--ark-workspace-color'], external.color);
    assert.deepEqual(JSON.parse(data.get(key)), external);
    assert.equal(load(beta).button.textContent, 'B');
    port++;
    t.after(() => { port--; });
    assert.equal(load(alpha).button.textContent, 'A');
});

test('malformed cached icons leave the directory initial visible until disk refresh', async t => {
    const { data, load } = iconRailFixture(t);
    t.mock.method(console, 'warn', () => {});
    const key = `${new WorkspaceRailContribution().storageKey}:icon:${alpha}`;
    for (const saved of ['{', 'null', ...[
        { logo: 'AB', color: '#112233' }, { logo: '7', color: '#112233' },
        { logo: ['Z'], color: '#112233' }, { logo: 'Z', color: '#123' },
        { logo: 'Z', color: 'red' }, { logo: 'Z', color: ['#112233'] }
    ].map(icon => JSON.stringify(icon))]) {
        data.set(key, saved);
        const { button, finish } = load(alpha);
        assert.equal(button.textContent, 'A');
        assert.equal(button.style['--ark-workspace-color'], undefined);
        await finish({ logo: 'Z', color: '#123456' });
        assert.equal(button.textContent, 'Z');
    }
});

test('an edit updates the cached icon and supersedes the initial read', async t => {
    const { data, load } = iconRailFixture(t);
    const { rail, button, finish } = load(alpha);
    const edited = { logo: '文', color: '#ABCDEF' };
    rail.icons = { edit: async () => {}, read: async () => edited };
    await iconCommand(rail, 'arkcode.workspace.editLogo', 'Edit Workspace Logo').execute(alpha.toString());
    const key = `${rail.storageKey}:icon:${alpha}`;
    assert.deepEqual(JSON.parse(data.get(key)), edited);
    await finish({ logo: 'X', color: '#000000' });
    assert.equal(button.textContent, edited.logo);
    assert.deepEqual(JSON.parse(data.get(key)), edited);
});

test('closing a workspace discards its cached icon even when a disk read finishes later', async t => {
    const { data, load } = iconRailFixture(t);
    await load(alpha).finish({ logo: 'Z', color: '#123456' });
    const { rail, button, finish } = load(alpha);
    const key = `${rail.storageKey}:icon:${alpha}`;
    await closeCommand(rail).execute(alpha.toString());
    assert.equal(data.has(key), false);
    await finish({ logo: 'X', color: '#000000' });
    assert.equal(button.textContent, 'Z');
    assert.equal(data.has(key), false);
});

function iconFixture(value = '{"logo":"A","color":"#112233"}') {
    const icons = new WorkspaceIcons();
    const source = { value };
    const writes = [];
    icons.files = {
        read: () => ({ ...source }),
        write(file, text) {
            assert.equal(file.toString(), `${alpha}/.arkcode/workspace-icon.json`);
            source.value = text;
            writes.push(JSON.parse(text));
        }
    };
    icons.input = {};
    return { icons, source, writes };
}

test('logo accepts one letter or Han character and preserves the latest color on edit', async () => {
    const { icons, source, writes } = iconFixture();
    icons.input.input = async ({ validateInput }) => {
        for (const valid of ['Z', '汉', '𠀀']) assert.equal(await validateInput(valid), undefined);
        for (const invalid of ['', 'AB', '汉字', '7', '⭐']) assert.ok(await validateInput(invalid));
        source.value = '{"logo":"A","color":"#ABCDEF"}';
        return '汉';
    };
    await icons.edit(alpha, 'logo');
    assert.deepEqual(writes, [{ logo: '汉', color: '#ABCDEF' }]);
});

test('editing a custom color preserves the logo', async () => {
    const { icons, writes } = iconFixture();
    icons.input.showQuickPick = items => items.find(item => item.color === '');
    icons.input.input = () => '#abcdef';
    await icons.edit(alpha, 'color');
    assert.deepEqual(writes, [{ logo: 'A', color: '#ABCDEF' }]);
});

test('cancelling either icon picker leaves settings unchanged', async () => {
    const { icons, writes } = iconFixture();
    icons.input.input = icons.input.showQuickPick = () => undefined;
    await icons.edit(alpha, 'logo');
    await icons.edit(alpha, 'color');
    assert.deepEqual(writes, []);
});

test('malformed JSON displays a fallback icon and prevents overwriting the file', async () => {
    const { icons, writes } = iconFixture('{');
    const fallback = await icons.read(alpha);
    assert.equal(fallback.logo, 'A');
    assert.match(fallback.color, /^#[0-9A-F]{6}$/i);
    icons.input.input = () => '新';
    await assert.rejects(icons.edit(alpha, 'logo'), /Invalid JSON/);
    assert.deepEqual(writes, []);
});
