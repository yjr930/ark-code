import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { DisposableCollection } = require('@theia/core/lib/common/disposable');
const { FileUri } = require('@theia/core/lib/common/file-uri');
const rendererPath = '/app/index.html';
const baseUrl = `${FileUri.create(rendererPath)}?port=4000`;
const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(id => `file:///${id}`);

function compile(name) {
    const filename = fileURLToPath(new URL(`../packages/app-bar/src/${name}.ts`, import.meta.url));
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true }
    });
    const load = compileFunction(outputText, ['exports', 'require', 'process', 'performance', 'setInterval', 'clearInterval', 'window', 'document'], { filename });
    return (resolve, globals = {}) => {
        const exports = {};
        load(exports, resolve, { platform: process.platform, isMainFrame: true, env: globals.env ?? {} }, globals.clock,
            globals.setInterval, globals.clearInterval, globals.window, globals.document);
        return exports;
    };
}

const loadWindow = compile('electron-main/workspace-electron-window');
const loadDormancy = compile('electron-main/workspace-dormancy');
const loadPreload = compile('electron-browser/workspace-preload');
const protocol = compile('common/workspace-pages')(require);

// Run both sides of the real IPC protocol. Electron, time, and persisted window state are in memory.
async function fixture(t, { remote = false, disabled = false, initial = a, directories = [b, a, c] } = {}) {
    let now = 0;
    let timer;
    const scheduler = loadDormancy(require, {
        env: disabled ? { ARKCODE_WORKSPACE_DORMANCY: '0' } : {},
        clock: { now: () => now },
        setInterval: (tick, ms) => {
            assert.equal(timer, undefined);
            timer = { tick, ms, unref() { return this; } };
            return timer;
        },
        clearInterval: handle => { if (timer === handle) timer = undefined; }
    });
    const state = {
        created: [], approvals: [], saved: [], width: 800,
        get armed() { return !!timer; },
        advance(ms) {
            const end = now + ms;
            while (timer && now + timer.ms <= end) {
                now += timer.ms;
                timer.tick();
            }
            now = end;
        }
    };
    class Contents extends EventEmitter {
        mainFrame = {};
        ipc = { handle: (_, handler) => { this.handler = handler; }, removeHandler: () => { this.handler = undefined; } };
        events = new EventEmitter();
        purges = 0;
        updates = [];
        isDestroyed() { return !!this.destroyed; }
        isFocused() { return state.focus === this; }
        isLoadingMainFrame() { return !!this.loading; }
        isDevToolsOpened() { return false; }
        isCurrentlyAudible() { return false; }
        getTitle() { return 'Test'; }
        getURL() { return this.url; }
        focus() { state.focus = this; }
        send(channel, update) { this.events.emit(channel, {}, update); }
        close() { this.destroyed = true; }
        async executeJavaScript() { return true; }
        async loadURL(url) {
            this.url = url;
            if (url === 'about:blank') return;
            const window = { location: { href: url } };
            const electron = {
                webFrame: { clearCache: () => { this.purges++; } },
                contextBridge: { exposeInMainWorld: (name, api) => { window[name] = api; } },
                ipcRenderer: Object.assign(this.events, {
                    invoke: async (_, request) => this.handler({ sender: this, senderFrame: this.mainFrame }, request)
                })
            };
            loadPreload(id => id === 'electron' ? electron : protocol, { window, document: { hasFocus: () => this.isFocused() } }).preload();
            this.api = window.arkWorkspacePages;
            this.api.onUpdate(update => this.updates.push(update));
            const key = `file://${new URL(url).hash.slice(1)}`;
            if (key === state.fail) throw new Error('load failed');
            this.joined = await this.api.join(key, remote ? directories : undefined);
            this.ready('ready');
        }
    }
    class View {
        visible = true;
        webContents = new Contents();
        constructor() { state.created.push(this); }
        setVisible(value) { this.visible = value; }
        setBounds(bounds) { this.bounds = bounds; }
    }
    const base = new Contents();
    const browserWindow = Object.assign(new EventEmitter(), {
        webContents: base, contentView: { addChildView() {}, removeChildView() {} },
        isDestroyed: () => false, isMaximized: () => true, setTitle() {}, getContentSize: () => [state.width, 600]
    });
    const noop = { dispose() {} };
    const mocks = {
        '@theia/core/lib/electron-main/theia-electron-window': { TheiaElectronWindow: class {
            window = browserWindow;
            globals = { THEIA_FRONTEND_HTML_PATH: rendererPath };
            options = { webPreferences: {} };
            config = {};
            toDispose = new DisposableCollection();
            dispose() { this.toDispose.dispose(); }
        } },
        '@theia/core/shared/inversify': { injectable: () => target => target },
        '@theia/electron/shared/electron': { WebContentsView: View },
        '@theia/core/lib/electron-main/electron-api-main': { TheiaRendererAPI: {
            onApplicationStateChanged(wc, ready) { wc.ready = ready; return noop; },
            onRequestReload: () => noop, sendWindowEvent() {}, async sendAboutToClose() {},
            async requestClose(wc) { state.approvals.push(wc); return !wc.dirty; }
        } },
        './workspace-dormancy': scheduler,
        './workspace-session-store': {
            readWindowSession: () => ({ directories, active: initial }),
            writeWindowSession: session => state.saved.push(session)
        },
        '../common/workspace-pages': protocol,
        'node:fs': { statSync: path => ({ isDirectory: () => path !== FileUri.fsPath('file:///missing') }) }
    };
    const { WorkspaceElectronWindow, activeWorkspaceContents } = loadWindow(id => mocks[id] ?? require(id));
    const win = new WorkspaceElectronWindow();
    win.trackApplicationState();
    t.after(() => win.dispose());
    base.focus();
    await base.loadURL(`${baseUrl}${remote ? '&localPort=4001' : ''}#${initial.slice('file://'.length)}`);
    return Object.assign(state, { win, base, foreground: () => activeWorkspaceContents(browserWindow) });
}

for (const remote of [false, true]) {
    test(`${remote ? 'remote' : 'local'}: sleep releases unused caches, preserves dirty state, and restores focus and order`, async t => {
        const f = await fixture(t, { remote });
        assert.deepEqual(f.base.joined, [b, a, c]);
        assert.equal(f.created.length, 0);
        assert.equal(await f.base.api.open(b), true);
        const view = f.created[0];
        const wc = view.webContents;
        wc.dirty = true;
        wc.live = { draft: 'draft', prompt: 'pending', terminal: ['output'], session: 'running' };
        assert.equal(await wc.api.open(a), true);
        f.advance(270_000);
        assert.equal(view.visible, true);
        f.advance(30_000);
        assert.equal(view.visible, false);
        assert.equal(wc.purges, 1);
        assert.equal(f.armed, false);
        assert.equal(f.base.purges, 0);
        assert.deepEqual(f.approvals, []);
        assert.equal(f.focus, f.base);
        const updates = wc.updates.length;
        await f.base.api.move(c, b);
        await f.base.api.icons();
        f.width = 900;
        f.win.window.emit('resize');
        assert.equal(view.bounds.width, 800);
        assert.equal(wc.updates.length, updates);
        wc.live.terminal.push('more');
        assert.equal(await f.base.api.open(b), true);
        assert.equal(f.foreground(), wc);
        assert.equal(f.focus, wc);
        assert.equal(view.visible, true);
        assert.deepEqual(view.bounds, { x: 0, y: 0, width: 900, height: 600 });
        assert.deepEqual(wc.updates.at(-1), { directories: [c, b, a], active: true, refreshIcons: true });
        assert.deepEqual(wc.live, { draft: 'draft', prompt: 'pending', terminal: ['output', 'more'], session: 'running' });
        assert.equal(f.created.length, 1);
        assert.equal(wc.isDestroyed(), false);
        if (remote) assert.deepEqual(f.saved, []);
        else assert.deepEqual(f.saved.at(-1), { directories: [c, b, a], active: b });
        assert.equal(await wc.api.close(b, a), false);
        assert.deepEqual(f.approvals, [wc]);
    });
}

test('cold local entries can be moved, selected on close, retried after failure, or closed without creation', async t => {
    const f = await fixture(t, { directories: [a, b, b, 'file:///missing', c, d] });
    assert.deepEqual(f.base.joined, [a, b, c, d]);
    assert.equal(await f.base.api.close(d), true);
    assert.equal(f.created.length, 0);
    await f.base.api.move(c, b);
    f.fail = c;
    assert.equal(await f.base.api.open(c), false);
    assert.equal(f.foreground(), f.base);
    assert.deepEqual(f.saved.at(-1), { directories: [a, c, b], active: a });
    f.fail = undefined;
    assert.equal(await f.base.api.close(a), true);
    assert.deepEqual(f.foreground().joined, [c, b]);
    assert.deepEqual(f.saved.at(-1), { directories: [c, b], active: c });
    assert.equal(f.created.length, 2);
});

test('pressure reclaims the oldest background view first and skips active, starting, switching and closing pages', async t => {
    const f = await fixture(t);
    for (const key of [b, c, d, e]) assert.equal(await f.foreground().api.open(key), true);
    const [oldest, second, third, active] = f.created;
    f.advance(30_000);
    assert.deepEqual(f.created.map(v => v.visible), [false, true, true, true]);
    f.win.starting = { page: second };
    f.advance(300_000);
    f.win.starting = undefined;
    f.win.operation = Promise.resolve(true);
    f.advance(30_000);
    f.win.operation = undefined;
    f.win.closeIsConfirmed = true;
    f.advance(30_000);
    f.win.closeIsConfirmed = false;
    assert.deepEqual(f.created.map(v => v.visible), [false, true, true, true]);
    second.webContents.loading = true;
    f.advance(30_000);
    assert.equal(third.visible, false);
    assert.equal(second.visible, true);
    assert.equal(oldest.webContents.purges, 1);
    assert.equal(active.webContents.purges, 0);
    assert.equal(f.focus, active.webContents);
    assert.equal(f.armed, true);
    f.win.dispose();
    assert.equal(f.armed, false);
});

test('returning before idle cancels reclamation and a dirty close veto re-arms the background timer', async t => {
    const f = await fixture(t);
    await f.base.api.open(b);
    const view = f.created[0];
    view.webContents.dirty = true;
    await view.webContents.api.open(a);
    f.advance(270_000);
    await f.base.api.open(b);
    f.advance(300_000);
    assert.equal(f.armed, false);
    assert.equal(view.webContents.purges, 0);
    await view.webContents.api.open(a);
    f.advance(300_000);
    assert.equal(view.visible, false);
    assert.equal(await f.base.api.close(b), false);
    assert.equal(view.visible, true);
    assert.equal(f.armed, true);
    assert.equal(f.focus, f.base);
    assert.deepEqual(f.saved.at(-1), { directories: [b, a, c], active: a });
    f.advance(300_000);
    assert.equal(view.visible, false);
    assert.equal(f.approvals.length, 1);
});

test('opt-out leaves the renderer visible offscreen with no scheduled work', async t => {
    const f = await fixture(t, { disabled: true });
    await f.base.api.open(b);
    await f.foreground().api.open(a);
    assert.equal(f.armed, false);
    assert.equal(f.created[0].visible, true);
});
