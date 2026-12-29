import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { FileUri } = require('@theia/core/lib/common/file-uri');
const ide = '/app/index.html';
const local = `${FileUri.create(ide)}?port=4000`;
const noop = () => {};
const decorators = { inject: () => noop, injectable: () => noop };

// Resolve imports explicitly: no Electron, SSH, network, filesystem configuration or application startup.
function compile(name) {
    const filename = fileURLToPath(new URL(`../packages/app-bar/src/${name}.ts`, import.meta.url));
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true }
    });
    const execute = compileFunction(outputText, ['exports', 'require', 'window', 'process', 'setTimeout', 'clearTimeout'], { filename });
    return (imports = {}, globals = {}) => {
        const exports = {};
        execute(exports, id => {
            assert.ok(Object.hasOwn(imports, id), `unmocked ${id}`);
            return imports[id];
        }, globals.window, { isMainFrame: true, platform: globals.platform ?? 'win32', env: {} }, globals.timeout, noop);
        return exports;
    };
}

const common = compile('common/light-remote')();
const loadTunnel = compile('electron-main/light-remote-tunnel');
const loadMain = compile('electron-main/light-remote-contribution');
const loadFrontend = compile('browser/remote-connect-contribution');
const loadPreload = compile('electron-browser/workspace-preload');

function fixture(t, scenario = 'ok', platform = 'win32') {
    const app = new EventEmitter();
    const owner = new EventEmitter();
    const sender = { isDestroyed: () => false, mainFrame: { url: local }, getURL: () => sender.mainFrame.url };
    const event = { sender, senderFrame: sender.mainFrame };
    owner.isDestroyed = () => false;
    const state = { windows: [], servers: [], children: [], probes: [], alerts: [], event, app, owner };
    const connect = (server, remoteAddress = '127.0.0.1') => {
        const socket = Object.assign(new EventEmitter(), { remoteAddress, pipe: noop, destroy() { this.destroyed = true; } });
        server.accept(socket);
        return socket;
    };
    state.connect = connect;
    function createServer(accept) {
        const server = Object.assign(new EventEmitter(), {
            accept, port: 43111 + state.servers.length,
            listen(options, ready) {
                this.options = options;
                if (scenario === 'busy') this.emit('error', new Error('EADDRINUSE'));
                else ready();
            },
            address() { return { address: this.options.host, port: this.port }; }
        });
        state.servers.push(server);
        return server;
    }
    function spawn(file, args, options) {
        const child = Object.assign(new EventEmitter(), {
            file, args, options, exitCode: null, signalCode: null,
            stdin: new EventEmitter(), stdout: Object.assign(new EventEmitter(), { pipe: noop }),
            kill(signal) { this.signalCode = signal; }
        });
        state.children.push(child);
        if (scenario === 'ssh') queueMicrotask(() => child.emit('exit', 255));
        if (scenario === 'missing') queueMicrotask(() => child.emit('error', new Error('ENOENT')));
        return child;
    }
    function get(url, options, response) {
        const request = new EventEmitter();
        state.probes.push({ url, options });
        connect(state.servers.at(-1));
        options.signal.addEventListener('abort', () => request.emit('error', new Error('Closed')));
        queueMicrotask(() => {
            if (options.signal.aborted || scenario === 'hung') return;
            const result = Object.assign(new EventEmitter(), {
                socket: { getPeerX509Certificate: () => ({ toString: () => 'PEM\n' }) },
                setEncoding: noop, statusCode: scenario === 'redirect' ? 302 : 200
            });
            response(result);
            result.emit('data', scenario === 'wrong'
                ? '{"status":"ok"}'
                : scenario === 'legacy' ? '{"status":"ok","serviceApi":1}' : '{"status":"ok","serviceApi":2}');
            result.emit('end');
        });
        return request;
    }
    class BrowserWindow extends EventEmitter {
        static getFocusedWindow() { return owner; }
        constructor(options) {
            super();
            this.options = options;
            this.webContents = Object.assign(new EventEmitter(), {
                setWindowOpenHandler(handler) { this.open = handler; }, setWebRTCIPHandlingPolicy: noop
            });
            state.windows.push(this);
        }
        removeMenu() {}
        isDestroyed() { return !!this.destroyed; }
        destroy() { this.destroyed = true; this.emit('closed'); }
        setTitle(title) { this.title = title; }
        async loadURL(url) {
            this.url = url;
            if (scenario === 'load') throw new Error('network');
        }
    }
    class Session extends EventEmitter {
        static fromPartition(name, options) { return Object.assign(new Session(), { name, options }); }
        setPermissionCheckHandler(handler) { this.allowed = handler; }
        setPermissionRequestHandler(handler) { this.permission = handler; }
        setDevicePermissionHandler(handler) { this.device = handler; }
        setDisplayMediaRequestHandler(handler) { this.display = handler; }
        setCertificateVerifyProc(handler) { this.verify = handler; }
        async setProxy(options) { this.proxy = options; }
        async clearStorageData() { this.cleared = true; }
        async closeAllConnections() { this.disconnected = true; }
        webRequest = {
            onBeforeRequest: handler => this.request = handler,
            onHeadersReceived: handler => this.headers = handler
        };
    }
    const electron = {
        app, BrowserWindow, session: Session,
        dialog: { async showMessageBox(_parent, options) { state.alerts.push(options); } },
        ipcMain: {
            handle(channel, fn) { assert.equal(channel, common.LIGHT_REMOTE_CHANNEL); state.invoke = fn; },
            removeHandler() { state.invoke = undefined; }
        }
    };
    const tunnel = loadTunnel({
        'node:child_process': { spawn }, 'node:https': { get }, 'node:net': { createServer },
        'node:path': platform === 'win32' ? require('node:path').win32 : require('node:path').posix,
        '../common/light-remote': common
    }, { platform });
    const { LightRemoteContribution } = loadMain({
        'node:crypto': { randomUUID: () => String(state.windows.length) },
        '@theia/core/lib/common/uri': require('@theia/core/lib/common/uri'),
        '@theia/core/lib/common/file-uri': { FileUri }, '@theia/core/shared/inversify': decorators,
        '@theia/core/lib/electron-main/electron-main-application': {}, '@theia/electron/shared/electron': electron,
        '../common/light-remote': common, './light-remote-tunnel': tunnel,
        './workspace-electron-window': { activeWorkspaceContents: () => sender }
    }, { platform, timeout: cb => state.timeout = cb });
    const main = new LightRemoteContribution();
    main.globals = { THEIA_FRONTEND_HTML_PATH: ide };
    main.onStart({ backendPort: Promise.resolve(4000) });
    state.open = () => state.invoke(event, 'trusted.alias_1');
    t.after(() => main.onStop());
    return state;
}

test('IPC requires the active local IDE main frame, actual backend port and a validated alias', async t => {
    const state = fixture(t);
    const { event, invoke } = state;
    for (const value of [null, {}, ['dev'], '', '-v', '.dev', 'dev user', 'user@host', 'dev:22', 'dev;cmd', 'a'.repeat(65), 'dev\n']) {
        assert.equal(await invoke(event, value), false);
    }
    assert.equal(await invoke({ ...event, senderFrame: { ...event.senderFrame } }, 'dev'), false);
    assert.equal(await invoke({ ...event, sender: { ...event.sender } }, 'dev'), false);
    for (const url of ['https://remote.invalid', `${local}&localPort=4000`, `${local}&port=4000`, local.replace('4000', '5000'), local.replace('/app/', '/other/')]) {
        event.senderFrame.url = url;
        assert.equal(await state.open(), false);
    }
    assert.equal(state.servers.length, 0);
    assert.equal(state.windows.length, 0);
});

test('legacy serviceApi 1 is accepted by the health check', async t => {
    const state = fixture(t, 'legacy');
    assert.equal(await state.open(), true);
    assert.equal(state.windows.length, 1);
});

for (const platform of ['win32', 'darwin']) {
    test(`${platform}: exclusive loopback, fixed OpenSSH stdio streams and unauthenticated health check`, async t => {
        const state = fixture(t, 'ok', platform);
        assert.equal(await state.open(), true);
        const [server] = state.servers;
        assert.equal(server.options.host, '127.0.0.1');
        assert.equal(server.options.port, 0);
        assert.equal(server.options.exclusive, true);
        assert.equal(state.probes[0].url, 'https://127.0.0.1:43111/api/health');
        assert.deepEqual(Object.keys(state.probes[0].options).sort(), ['agent', 'rejectUnauthorized', 'signal']);
        assert.equal(state.connect(server, '::1').destroyed, true);
        assert.equal(state.children.length, 1);
        const socket = state.connect(server);
        const [child, second] = state.children;
        assert.equal(child.file, platform === 'darwin' ? '/usr/bin/ssh' : 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');
        assert.deepEqual(child.options, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
        for (const arg of ['-a', '-x', '-T', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'ClearAllForwardings=yes',
            'ControlPath=none', 'ExitOnForwardFailure=yes', 'ForkAfterAuthentication=no', 'PermitLocalCommand=no']) {
            assert.ok(child.args.includes(arg), arg);
        }
        assert.deepEqual(child.args.slice(-3), ['-W', '127.0.0.1:8444', 'trusted.alias_1']);
        socket.emit('close');
        assert.equal(second.signalCode, 'SIGKILL');
        assert.equal(child.signalCode, null);
        state.windows[0].destroy();
        assert.equal(child.signalCode, 'SIGKILL');
        assert.equal(server.options.signal.aborted, true);
    });
}

test('sandbox, nonpersistent sessions, TLS pin, HTTPS and WSS only, no privileged navigation', async t => {
    const state = fixture(t);
    assert.equal(await state.open(), true);
    assert.equal(await state.open(), true);
    const [win, other] = state.windows;
    const prefs = win.options.webPreferences;
    const partition = prefs.session;
    assert.notEqual(partition.name, other.options.webPreferences.session.name);
    assert.doesNotMatch(partition.name, /^persist:/);
    assert.equal(partition.options.cache, false);
    assert.deepEqual(partition.proxy, { mode: 'direct' });
    assert.equal(win.url, 'https://127.0.0.1:43111/');
    assert.equal(other.url, 'https://127.0.0.1:43112/');
    assert.equal(prefs.preload, undefined);
    for (const flag of ['sandbox', 'contextIsolation', 'webSecurity', 'disableDialogs']) assert.equal(prefs[flag], true);
    for (const flag of ['nodeIntegration', 'nodeIntegrationInSubFrames', 'nodeIntegrationInWorker', 'webviewTag', 'devTools']) assert.equal(prefs[flag], false);
    assert.equal(win.webContents.open().action, 'deny');
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-attach-webview', 'will-redirect', 'will-prevent-unload']) {
        let blocked = false;
        win.webContents.emit(name, { preventDefault: () => blocked = true });
        assert.equal(blocked, true, name);
    }
    for (const name of ['login', 'select-client-certificate']) {
        let cancelled = false;
        let credentials;
        win.webContents.emit(name, { preventDefault: () => cancelled = true }, {}, [], (...args) => credentials = args);
        assert.equal(cancelled, true);
        assert.deepEqual(credentials, []);
    }
    assert.equal(partition.allowed(), false);
    assert.equal(partition.device(), false);
    const reply = (handler, ...args) => {
        let answer;
        handler(...args, value => answer = value);
        return answer;
    };
    const headers = reply(partition.headers, { resourceType: 'mainFrame', responseHeaders: { 'content-security-policy': ['existing'] } });
    assert.equal(headers.responseHeaders['content-security-policy'][0], 'existing');
    assert.match(headers.responseHeaders['content-security-policy'][1], /frame-src 'none'/);
    assert.equal(reply(partition.permission, null, 'openExternal'), false);
    assert.equal(reply(partition.verify, { hostname: '127.0.0.1', certificate: { data: 'PEM' } }), 0);
    assert.equal(reply(partition.verify, { hostname: '127.0.0.1', certificate: { data: 'different' } }), -2);
    assert.equal(reply(partition.verify, { hostname: 'other.invalid', certificate: { data: 'PEM' } }), -2);
    const blocked = (url, resourceType = 'xhr') => reply(partition.request, { url, resourceType }).cancel;
    assert.equal(blocked(win.url + 'api/auth/login'), false);
    assert.equal(blocked('wss://127.0.0.1:43111/ws/agent/session', 'webSocket'), false);
    assert.equal(blocked('wss://127.0.0.1:43111/other', 'webSocket'), true);
    for (const url of [other.url, local, 'data:text/html,ok', 'https://127.0.0.1:43111@other.invalid/', 'https://other.invalid/']) {
        assert.equal(blocked(url), true);
    }
    assert.equal(blocked(win.url, 'subFrame'), true);
    win.destroy();
    assert.equal(blocked(win.url), true);
    assert.equal(partition.cleared && partition.disconnected, true);
    assert.equal(other.isDestroyed(), false);
    state.app.emit('before-quit');
    assert.equal(other.isDestroyed(), true);
    assert.ok(state.servers.every(server => server.options.signal.aborted));
});

for (const scenario of ['busy', 'ssh', 'missing', 'hung', 'wrong', 'redirect', 'load']) {
    test(`${scenario}: connection fails closed and cleans up`, async t => {
        const state = fixture(t, scenario);
        const result = state.open();
        if (scenario === 'hung') {
            await new Promise(resolve => setImmediate(resolve));
            state.timeout();
        }
        assert.equal(await result, false);
        if (scenario === 'busy') assert.equal(state.probes.length, 0);
        if (scenario !== 'load') assert.equal(state.windows[0].url, undefined);
        assert.equal(state.windows[0].isDestroyed(), true);
        assert.equal(state.servers[0].options.signal.aborted, true);
        assert.ok(state.children.every(child => child.signalCode === 'SIGKILL'));
    });
}

test('app quit during handshake cancels navigation and kills pending SSH streams', async t => {
    const state = fixture(t, 'hung');
    const opening = state.open();
    await new Promise(resolve => setImmediate(resolve));
    state.app.emit('before-quit');
    assert.equal(await opening, false);
    assert.equal(state.children[0].signalCode, 'SIGKILL');
    assert.equal(state.windows[0].url, undefined);
});

test('late SSH failure closes the view and reports once; closing owner stops its open tunnels', async t => {
    const state = fixture(t);
    await state.open();
    state.children[0].emit('exit', 255);
    assert.equal(state.alerts.length, 1);
    assert.equal(state.windows[0].isDestroyed(), true);
    await state.open();
    state.owner.emit('closed');
    assert.equal(state.windows[1].isDestroyed(), true);
    assert.equal(state.alerts.length, 1);
});

test('preload exposes a local-only alias bridge; full Remote-SSH requires an explicit second action', async () => {
    const commands = new Map();
    const invocations = [];
    const window = { location: { href: local } };
    const imports = {
        '../common/light-remote': common, '../common/workspace-pages': {}, '../common/clipboard': {}, '../common/ide-metrics': {},
        electron: {
            contextBridge: { exposeInMainWorld: (key, api) => window[key] = api },
            ipcRenderer: { on: noop, async invoke(...args) { invocations.push(args); return true; } }
        }
    };
    loadPreload(imports, { window }).preload();
    const { RemoteConnectContribution, LIGHT_REMOTE_COMMAND } = loadFrontend({
        '@theia/core': { DisposableCollection: Array }, '@theia/core/lib/browser': {},
        '@theia/core/shared/inversify': decorators, '../common/light-remote': common
    }, { window });
    const ui = new RemoteConnectContribution();
    ui.commandRegistry = {
        commandIds: [], registerCommand: (cmd, handler) => commands.set(cmd.id, handler), onCommandsChanged: noop,
        executeCommand: async id => invocations.push(id)
    };
    ui.input = { input: async () => 'dev' };
    ui.messages = { info: async () => undefined };
    ui.onStart();
    const cmd = commands.get(LIGHT_REMOTE_COMMAND.id);
    await cmd.execute('untrusted');
    assert.deepEqual(invocations, [[common.LIGHT_REMOTE_CHANNEL, 'dev']]);
    ui.messages.info = async (_message, action) => action;
    await cmd.execute();
    assert.equal(invocations.at(-1), 'remote.ssh.connect');
    const remote = { location: { href: local + '&localPort=4000' } };
    imports.electron.contextBridge.exposeInMainWorld = (key, api) => remote[key] = api;
    loadPreload(imports, { window: remote }).preload();
    assert.equal(remote.arkLightRemote, undefined);
});
