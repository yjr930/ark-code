const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
require('@theia/core/shared/reflect-metadata');
const URI = require('@theia/core/lib/common/uri').default;
const { StopReason } = require('@theia/core/lib/common/frontend-application-state');
const { CHANNEL_APP_STATE_CHANGED, CHANNEL_REQUEST_CLOSE, CHANNEL_ABOUT_TO_CLOSE } = require('@theia/core/lib/electron-common/electron-api');
const { WORKSPACE_CHANNEL, WORKSPACE_UPDATE } = require('../lib/common/workspace-pages');

const frontend = 'C:/Program Files/Ark Code/index.html';
const base = 'file:///C:/Program%20Files/Ark%20Code/index.html?port=4000';
const A = URI.fromFilePath('/d:/Work/A').toString();
const pathB = '/d:/Work/项目 100%';
const B = URI.fromFilePath(pathB).toString();
const drain = () => new Promise(resolve => setImmediate(resolve));
const ipcMain = new EventEmitter();
let nextId = 0;

// Let Theia install its real state, reload and close listeners. Only simulate the renderer's replies.
class Contents extends EventEmitter {
    id = ++nextId;
    mainFrame = {};
    handlers = new Map();
    ipc = {
        handle: (channel, handler) => this.handlers.set(channel, handler),
        removeHandler: channel => this.handlers.delete(channel)
    };
    loads = [];
    focuses = 0;
    destroyed = false;
    approve = () => true;
    request(message, overrides) {
        return this.handlers.get(WORKSPACE_CHANNEL)({ sender: this, senderFrame: this.mainFrame, ...overrides }, message);
    }
    ready() { ipcMain.emit(CHANNEL_APP_STATE_CHANGED, { sender: this }, 'ready'); }
    send(channel, payload, confirm, cancel) {
        if (channel === WORKSPACE_UPDATE) {
            this.update = payload;
        } else if (channel === CHANNEL_REQUEST_CLOSE) {
            Promise.resolve(this.approve(payload)).then(ok => ipcMain.emit(ok ? confirm : cancel, { sender: this }));
        } else if (channel === CHANNEL_ABOUT_TO_CLOSE) {
            this.notified = true;
            ipcMain.emit(payload, { sender: this });
        }
    }
    async loadURL(url) {
        this.loads.push(url);
        this.url = url;
        this.emit('did-navigate', {}, url);
    }
    executeJavaScript() { return new Promise(resolve => { this.paint = resolve; }); }
    getURL() { return this.url; }
    getTitle() { return this.url; }
    focus() { this.focuses++; }
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit('destroyed'); }
}
class WebContentsView {
    webContents = new Contents();
    setBounds(bounds) { this.bounds = bounds; }
}
function stub(id, exports) {
    const key = require.resolve(id);
    const previous = require.cache[key];
    require.cache[key] = { loaded: true, exports };
    after(() => previous ? require.cache[key] = previous : delete require.cache[key]);
}
stub('@theia/electron/shared/electron', { ipcMain, WebContentsView });
stub('@theia/electron/shared/native-keymap', {});
stub('@theia/core/lib/node', require('@theia/core/lib/common/file-uri'));
const { WorkspaceElectronWindow, activeWorkspaceContents } = require('../lib/electron-main/workspace-electron-window');

function fixture(t, join = true) {
    const host = new WorkspaceElectronWindow();
    const a = new Contents();
    a.url = `${base}#/d:/Work/A`;
    const views = new Set();
    const win = host._window = Object.assign(new EventEmitter(), {
        webContents: a,
        contentView: { addChildView: view => views.add(view), removeChildView: view => views.delete(view) },
        getContentSize: () => [800, 600], isDestroyed: () => false, isMaximized: () => false,
        setTitle(title) { this.title = title; }, hide() { this.hidden = true; }, close() { this.emit('closed'); }
    });
    host.globals = { THEIA_FRONTEND_HTML_PATH: frontend };
    host.config = { applicationName: 'Ark Code' };
    host.options = { webPreferences: {} };
    host.trackApplicationState();
    host.attachReloadListener();
    host.attachCloseListeners();
    t.after(() => host.dispose());
    if (join) {
        assert.deepEqual(a.request({ type: 'join', directory: A }), [A]);
        a.ready();
        assert.equal(host.applicationState, 'ready');
    }
    return { host, win, a, views, active: () => activeWorkspaceContents(win) };
}

async function pair(t, frame = fixture(t)) {
    const opening = frame.a.request({ type: 'open', directory: B });
    const [view] = frame.views;
    const b = view.webContents;
    b.ready();
    await drain();
    assert.equal(b.paint, undefined);
    assert.deepEqual(b.request({ type: 'join', directory: B }), [A, B]);
    await drain();
    b.paint(true);
    assert.equal(await opening, true);
    return { ...frame, b };
}

test('Windows keeps the Ark Code taskbar label across page titles and workspace switches', async t => {
    const windows = process.platform === 'win32';
    const frame = fixture(t);
    const { win, a } = frame;
    let prevented = false;
    win.emit('page-title-updated', { preventDefault() { prevented = true; } }, 'arkcode');
    assert.equal(prevented, windows);
    if (!prevented) {
        win.setTitle('arkcode');
    }
    assert.equal(win.title, windows ? 'Ark Code' : 'arkcode');

    const { b } = await pair(t, frame);
    assert.equal(win.title, windows ? 'Ark Code' : b.getTitle());
    b.emit('page-title-updated', {}, 'Workspace B');
    assert.equal(win.title, windows ? 'Ark Code' : 'Workspace B');
    assert.equal(await b.request({ type: 'open', directory: A }), true);
    assert.equal(win.title, windows ? 'Ark Code' : a.getTitle());
    assert.equal(await a.request({ type: 'open', directory: B }), true);
    assert.equal(win.title, windows ? 'Ark Code' : b.getTitle());
});

test('cold page stays offscreen through join, readiness and paint; warm A-B-A reuses both renderers', async t => {
    const { a, views, active } = fixture(t);
    const opening = a.request({ type: 'open', directory: B });
    const [view] = views;
    const b = view.webContents;
    const offscreen = { x: 800, y: 0, width: 800, height: 600 };
    assert.deepEqual(view.bounds, offscreen);
    assert.equal(b.url, `${base}&arkcodeReload=1#${encodeURI(pathB)}`);
    assert.equal(await a.request({ type: 'open', directory: A }), false);
    assert.deepEqual(b.request({ type: 'join', directory: B }), [A, B]);
    await drain();
    assert.equal(b.paint, undefined);
    b.ready();
    await drain();
    assert.deepEqual(view.bounds, offscreen);
    assert.equal(active(), a);
    assert.deepEqual(a.update, { directories: [A], active: true });
    b.paint(true);
    assert.equal(await opening, true);
    assert.equal(active(), b);
    assert.deepEqual(view.bounds, { ...offscreen, x: 0 });
    assert.deepEqual(a.update, { directories: [A, B], active: false });
    assert.equal(await a.request({ type: 'open', directory: A }), false);
    assert.equal(await b.request({ type: 'open', directory: A }), true);
    assert.equal(active(), a);
    assert.deepEqual(view.bounds, offscreen);
    assert.equal(await a.request({ type: 'open', directory: B }), true);
    assert.equal(active(), b);
    assert.equal(views.size, 1);
    assert.deepEqual(a.loads, []);
    assert.deepEqual(b.loads, [b.url]);
});

test('only the registered main frame on the local frontend may join and issue valid requests', async t => {
    const { a, views } = fixture(t, false);
    const other = fixture(t);
    const join = { type: 'join', directory: A };
    assert.equal(a.request(join, { sender: other.a }), false);
    assert.equal(a.request(join, { senderFrame: {} }), false);
    assert.equal(a.request(join, { senderFrame: null }), false);
    assert.equal(await a.request({ type: 'open', directory: B }), false);
    const original = a.url;
    for (const url of ['https://example.org/index.html?port=4000', base.replace('index', 'other'), `${base}&port=4001`, base.replace('4000', '0')]) {
        a.url = url;
        assert.equal(a.request(join), false);
    }
    a.url = original;
    assert.deepEqual(a.request(join), [A]);
    for (const directory of [undefined, 'relative', 'ssh://host/work', `${A}?query`, `${A}#hash`, `${A}/../B`]) {
        assert.equal(await a.request({ type: 'open', directory }), false);
    }
    assert.equal(a.request({ type: 'join', directory: B }), false);
    assert.equal(a.request({ type: 'unknown' }), false);
    assert.equal(await a.request({ type: 'close', directory: B }), false);
    a.url = original.replace('4000', '4001');
    assert.equal(a.request({ type: 'icons' }), false);
    assert.equal(views.size, 0);
});

test('failed cold loads release their views and leave the original workspace usable', async t => {
    const { a, views, active } = fixture(t);
    for (const failure of ['did-fail-load', 'render-process-gone', 'wrong directory']) {
        const opening = a.request({ type: 'open', directory: B });
        const [view] = views;
        const b = view.webContents;
        if (failure === 'wrong directory') {
            assert.equal(b.request({ type: 'join', directory: A }), false);
        } else {
            b.emit(failure, {}, -2, 'failed', b.url, true);
        }
        assert.equal(await opening, false);
        assert.equal(active(), a);
        assert.equal(views.size, 0);
        assert.ok(b.isDestroyed());
        assert.equal(b.handlers.size, 0);
        assert.deepEqual(b.eventNames(), []);
    }
    assert.equal(a.request({ type: 'icons' }), true);
});

test('closing the active base retires its document after selecting its resident successor', async t => {
    const { a, b, active } = await pair(t);
    assert.equal(await b.request({ type: 'open', directory: A }), true);
    assert.equal(await a.request({ type: 'close', directory: A, next: B }), true);
    assert.equal(active(), b);
    assert.deepEqual(b.update, { directories: [B], active: true });
    assert.deepEqual(b.loads, [b.url]);
    assert.deepEqual(a.loads, ['about:blank']);
    assert.ok(a.notified && !a.isDestroyed());
    assert.equal(a.handlers.size, 0);
});

test('fast background approval keeps focus and releases only the child in that window', async t => {
    const { a, b, views, active } = await pair(t);
    const other = await pair(t);
    assert.equal(await b.request({ type: 'open', directory: A }), true);
    const focuses = b.focuses;
    const reasons = [];
    b.approve = reason => { reasons.push(reason); return true; };
    assert.equal(await a.request({ type: 'close', directory: B }), true);
    assert.deepEqual(reasons, [StopReason.Reload]);
    assert.equal(b.focuses, focuses);
    assert.equal(active(), a);
    assert.ok(b.notified && b.isDestroyed());
    assert.equal(b.handlers.size, 0);
    assert.equal(views.size, 0);
    assert.deepEqual(a.update.directories, [A]);
    assert.equal(other.active(), other.b);
    assert.deepEqual(other.b.update.directories, [A, B]);
    assert.equal(other.views.size, 1);
});

test('a slow background check reveals the prompt then restores the active page on veto', async t => {
    const { a, b, active } = await pair(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let reply;
    a.approve = () => new Promise(resolve => { reply = resolve; });
    const closing = b.request({ type: 'close', directory: A });
    t.mock.timers.tick(99);
    await drain();
    assert.equal(active(), b);
    t.mock.timers.tick(2);
    await drain();
    assert.equal(active(), a);
    reply(false);
    assert.equal(await closing, false);
    assert.equal(active(), b);
    assert.deepEqual(b.update.directories, [A, B]);
    assert.deepEqual(a.loads, []);
});

test('whole-window close checks background first, honors veto, then notifies and disposes both pages', async t => {
    const { host, win, a, b, active, views } = await pair(t);
    const checks = [];
    let allow = false;
    a.approve = reason => { checks.push([A, reason]); return allow; };
    b.approve = reason => { checks.push([B, reason]); return true; };
    assert.equal(await host.close(), false);
    assert.deepEqual(checks, [[A, StopReason.Close]]);
    assert.equal(active(), b);
    assert.ok(!win.hidden && !a.notified && !b.notified);
    allow = true;
    checks.length = 0;
    assert.equal(await host.close(), true);
    assert.deepEqual(checks, [[A, StopReason.Close], [B, StopReason.Close]]);
    assert.ok(win.hidden && a.notified && b.notified);
    assert.ok(b.isDestroyed());
    assert.equal(views.size, 0);
    assert.equal(a.handlers.size + b.handlers.size, 0);
    assert.deepEqual(win.eventNames(), []);
    assert.deepEqual(ipcMain.eventNames(), []);
});
