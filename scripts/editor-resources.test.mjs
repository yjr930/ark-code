import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const core = require('@theia/core');
const promises = require('@theia/core/lib/common/promise-util');
const common = require('@theia/plugin-ext/lib/hosted/common/hosted-plugin');
const { HostedPluginServerImpl } = require('@theia/plugin-ext/lib/hosted/node/plugin-service');
const { Disposable, Emitter } = core;
const { Deferred } = promises;

// Exercise the tracked implementation without constructing a DOM, Inversify
// graph or real plugin subprocess. Leave Theia's queue and disposables intact.
function load(file, modules = {}, globals = {}) {
    let source = readFileSync(new URL('../packages/' + file, import.meta.url), 'utf8');
    if (file.endsWith('.ts')) {
        source = ts.transpileModule(source, { compilerOptions: {
            module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true
        } }).outputText;
    }
    const exports = {};
    const decorator = () => () => {};
    const bindings = {
        '@theia/core': core,
        '@theia/core/lib/common': core,
        '@theia/core/lib/common/promise-util': promises,
        '@theia/core/shared/inversify': { inject: decorator, injectable: decorator, postConstruct: decorator },
        'tslib': require('tslib'),
        ...modules
    };
    vm.runInNewContext(source, {
        exports, require: id => bindings[id] ?? {}, console, setTimeout, clearTimeout, Date, ...globals
    }, { filename: file });
    return exports;
}

function plugins(t, setting = 'true') {
    const language = new Emitter();
    const { HostedPluginSupport } = load('plugin-ext/lib/hosted/browser/hosted-plugin.js', {
        '../common/hosted-plugin': common,
        '@theia/core/lib/common/uuid': { generateUuid: () => 'test' },
        '@theia/monaco-editor-core/esm/vs/editor/standalone/browser/standaloneServices': {
            StandaloneServices: { get: () => ({
                _requestedBasicLanguages: ['plaintext'], onDidRequestBasicLanguageFeatures: language.event
            }) }
        }
    }, { localStorage: { getItem: key => {
        assert.equal(key, 'arkcode.deferEditorPlugins');
        if (setting === 'denied') {
            throw new Error('disabled storage');
        }
        return setting;
    } } });
    const host = new HostedPluginSupport();
    const layout = new Deferred();
    const ready = new Deferred();
    const deploy = new Emitter();
    const reconnect = new Emitter();
    const close = new Emitter();
    const registered = new Emitter();
    const stats = { launches: 0, starts: [], direct: [], events: [], contributions: 0 };
    const server = new HostedPluginServerImpl({ runPluginServer() { stats.launches++; } });
    const plugin = {
        metadata: { model: { id: 'demo.sample', name: 'sample', publisher: 'demo', version: '1.0.0', entryPoint: { backend: 'index.js' } }, host: 'main' },
        contributes: { activationEvents: ['onCommand:demo.run', 'onCommand:core.hook'] }
    };
    server.initialized.resolve();
    Object.assign(server, {
        uninstalledPlugins: new Set(), disabledPlugins: new Set(),
        backendPluginHostableFilter: () => true,
        deployerHandler: {
            getDeployedBackendPlugins: async () => [plugin],
            getDeployedBackendPluginIds: async () => ['demo.sample@1.0.0'],
            getDeployedFrontendPluginIds: async () => []
        },
        getDeployedPlugins: async () => [plugin],
        getDisabledPluginIds: async () => [],
        getUninstalledPluginIds: async () => [],
        onDidOpenConnection: reconnect.event, onDidCloseConnection: close.event
    });
    const noop = () => {};
    const listen = () => Disposable.NULL;
    Object.assign(host, {
        server, watcher: { onDidDeploy: deploy.event },
        progressService: { withProgress: (_title, _location, run) => run() },
        measure: () => ({ log: noop, stop: noop, error: noop }),
        appState: {
            state: 'attached_shell',
            reachedState: state => state === 'ready' ? ready.promise : state === 'initialized_layout' ? layout.promise : Promise.resolve()
        },
        preferenceServiceImpl: { ready: Promise.resolve() },
        workspaceService: { roots: Promise.resolve([]), onWorkspaceChanged: listen },
        workspaceTrustService: { getWorkspaceTrust: async () => true, refreshRestrictedModeIndicator: noop },
        commands: { getCommand: () => ({}), onWillExecuteCommand: listen },
        contributionHandler: {
            handleContributions: () => { stats.contributions++; return Disposable.NULL; },
            hasCommand: id => id === 'demo.run', hasCommandHandler: () => false,
            onDidRegisterCommandHandler: registered.event
        },
        fileService: { onWillActivateFileSystemProvider: listen, hasProvider: () => true },
        viewRegistry: { initWidgets: noop, removeStaleWidgets: noop, onDidExpandView: listen },
        customEditorRegistry: { onWillOpenCustomEditor: listen },
        notebookService: { onWillOpenNotebook: listen },
        notebookRendererMessagingService: { onWillActivateRenderer: listen },
        widgets: { onDidCreateWidget: listen, getWidgets: () => [] },
        preserveWebviews: noop,
        pluginPathsService: { getHostLogPath: noop },
        getStoragePath: noop, getHostGlobalStoragePath: noop,
        obtainManager: async (key, _plugins, disconnect) => {
            const manager = {
                $start: async ({ activationEvents }) => {
                    stats.starts.push(activationEvents);
                    await host.activateByEvent('onView:reentrant');
                    registered.fire('demo.run');
                    await stats.blockStart;
                },
                $activateByEvent: async event => stats.events.push(event),
                $activatePlugin: async id => stats.direct.push(id),
                $stop: noop
            };
            host.managers.set(key, manager);
            disconnect.push(Disposable.create(() => host.managers.delete(key)));
            return manager;
        }
    });
    host.init();
    host.onStart({});
    t.after(() => host.onStop());
    return { host, stats, ready, layout, deploy, reconnect, close, language, flush: () => host.load.flush() };
}

function observeEditor(t, h) {
    const { EditorPluginDemand } = load('editor-app/src/browser/editor-plugin-demand.ts');
    const demand = new EditorPluginDemand();
    const changed = new Emitter();
    const created = new Emitter();
    Object.assign(demand, {
        apps: { currentApp: { id: 'editor' }, onDidChangeCurrentApp: changed.event },
        editors: { all: [], onCreated: created.event }, plugins: h.host, state: h.host.appState
    });
    demand.onStart();
    t.after(() => demand.onStop());
    return { demand, changed, created };
}

test('default and inaccessible storage retain eager startup', async t => {
    for (const setting of [null, 'false', 'denied']) {
        const h = plugins(t, setting);
        await h.flush();
        assert.equal(h.stats.launches, 1);
        assert.equal(h.stats.starts.length, 1);
        await h.host.didStart;
    }
});

test('bootstrap syncs metadata; the provisional Editor app, core commands and file provider stay idle', async t => {
    const h = plugins(t);
    const { demand, changed } = observeEditor(t, h);
    let started = false;
    h.host.didStart.then(() => { started = true; });
    await h.flush();
    await h.host.willStart;
    h.layout.resolve();
    h.language.fire('json');
    h.host.ensureCommandHandlerRegistration({ commandId: 'core.open' });
    let provider;
    h.host.ensureFileSystemActivation({ scheme: 'file', waitUntil: p => { provider = p; } });
    await provider;
    demand.apps.currentApp = { id: 'agents' };
    h.ready.resolve();
    await h.ready.promise;
    h.deploy.fire();
    await h.flush();
    assert.equal(h.stats.contributions, 1);
    assert.equal(h.stats.launches, 0);
    assert.equal(started, false);
    changed.fire({ id: 'editor' });
    changed.fire({ id: 'editor' });
    await h.flush();
    assert.equal(h.stats.launches, 1);
    assert.equal(h.stats.starts.length, 1);
    assert.equal(started, true);
    assert.ok(h.stats.starts[0].includes('onLanguage:json'));
    assert.ok(h.stats.events.includes('onView:reentrant'));
    assert.ok(h.stats.events.includes('onStartupFinished'));
});

test('restored editors and newly created editors trigger startup; shutdown removes demand observers', async t => {
    for (const mode of ['restored', 'new', 'stopped']) {
        const h = plugins(t);
        const { demand, created } = observeEditor(t, h);
        await h.flush();
        demand.apps.currentApp = { id: 'agents' };
        if (mode === 'restored') { demand.editors.all.push({}); }
        if (mode === 'stopped') { demand.onStop(); }
        h.ready.resolve();
        await h.ready.promise;
        if (mode !== 'restored') { created.fire({}); }
        await h.flush();
        assert.equal(h.stats.starts.length, mode === 'stopped' ? 0 : 1);
    }
});

test('plugin command, explicit activation and plugin file provider can start before layout finishes', async t => {
    for (const signal of ['demo.run', 'core.hook', 'direct', 'git']) {
        const h = plugins(t);
        await h.flush();
        let waiting;
        if (signal === 'direct') {
            waiting = h.host.activatePlugin('demo.sample');
        } else if (signal === 'git') {
            h.host.ensureFileSystemActivation({ scheme: 'git', waitUntil: p => { waiting = p; } });
            await waiting;
        } else {
            h.host.ensureCommandHandlerRegistration({ commandId: signal, waitUntil: p => { waiting = p; } });
        }
        await h.flush();
        await waiting;
        assert.equal(h.stats.starts.length, 1);
        if (signal === 'direct') {
            assert.deepEqual(h.stats.direct, ['demo.sample']);
        } else {
            assert.ok(h.stats.starts[0].includes(signal === 'git' ? 'onFileSystem:git' : 'onCommand:' + signal));
        }
    }
});

test('disconnect releases a blocked startup and reconnect replays demand; stopped workspaces stay stopped', async t => {
    const h = plugins(t);
    await h.flush();
    h.close.fire();
    h.reconnect.fire();
    await h.flush();
    assert.equal(h.stats.launches, 0);
    const blocked = new Deferred();
    h.stats.blockStart = blocked.promise;
    let started = false;
    h.host.didStart.then(() => { started = true; });
    await h.host.activateByEvent('onCustomEditor:demo');
    const starting = h.flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.stats.starts.length, 1);
    h.close.fire();
    await starting;
    assert.equal(started, false);
    h.stats.blockStart = undefined;
    h.reconnect.fire();
    await h.flush();
    assert.equal(started, true);
    assert.ok(h.stats.starts[1].includes('onCustomEditor:demo'));
    blocked.resolve();
    h.host.onStop();
    h.reconnect.fire();
    h.deploy.fire();
    await h.flush();
    assert.equal(h.stats.starts.length, 2);
    assert.equal(h.host.managers.size, 0);
});

test('direct requests during frontend contribution startup replay without waiting for shell attachment', async t => {
    const h = plugins(t);
    const attached = new Deferred();
    h.host.appState.state = 'init';
    h.host.appState.reachedState = () => attached.promise;
    await h.host.activatePlugin('demo.sample');
    assert.equal(h.stats.starts.length, 0);
    attached.resolve();
    await h.flush();
    assert.ok(h.stats.starts[0].includes('onPlugin:demo.sample'));
});

test('demand during discovery runs a fresh dynamic load after metadata synchronization', async t => {
    const h = plugins(t);
    const discovery = new Deferred();
    const entered = new Deferred();
    h.host.server.deployerHandler.getDeployedBackendPlugins = () => {
        entered.resolve();
        return discovery.promise;
    };
    await entered.promise;
    h.host.requestPluginStart();
    h.host.requestPluginStart();
    discovery.resolve([{}]);
    await h.flush();
    assert.equal(h.stats.launches, 1);
    assert.equal(h.stats.contributions, 1);
    assert.equal(h.stats.starts.length, 1);
});

function documentApi(t) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    return load('plugin-ext/lib/main/browser/documents-main.js', {
        '@theia/core/lib/common/uri': require('@theia/core/lib/common/uri'),
        '@theia/core/shared/vscode-uri': require('@theia/core/shared/vscode-uri')
    });
}

function reference(size, attached = false) {
    return {
        object: {
            dirty: false,
            textEditorModel: {
                uri: 'file:///example.txt', getValueLength: () => size, isAttachedToEditor: () => attached
            }
        },
        released: 0,
        dispose() { this.released++; }
    };
}

test('idle cache enforces both limits, refreshes duplicate models and releases all references on disposal', t => {
    const { ModelReferenceCollection } = documentApi(t);
    const cache = new ModelReferenceCollection(30000, 8, 3);
    const refs = [1, 1, 1, 1, 7, 1].map(n => reference(n));
    for (const ref of refs.slice(0, 4)) { cache.add(ref); }
    assert.deepEqual(refs.map(r => r.released), [1, 0, 0, 0, 0, 0]);
    cache.add(refs[4]);
    assert.deepEqual(refs.map(r => r.released), [1, 1, 1, 0, 0, 0]);
    refs[5].object = refs[3].object;
    cache.add(refs[5]);
    assert.equal(refs[3].released, 1);
    cache.dispose();
    cache.dispose();
    t.mock.timers.tick(60000);
    assert.ok(refs.every(r => r.released === 1));
});

test('dirty and attached models survive eviction and expiry until idle; late references are released', t => {
    const { ModelReferenceCollection } = documentApi(t);
    const cache = new ModelReferenceCollection();
    const dirty = reference(9000000);
    dirty.object.dirty = true;
    const attached = reference(9000000, true);
    const idle = reference(1);
    for (const ref of [dirty, attached, idle]) { cache.add(ref); }
    t.mock.timers.tick(30000);
    assert.equal(idle.released, 1);
    assert.equal(dirty.released + attached.released, 0);
    dirty.object.dirty = false;
    attached.object.textEditorModel.isAttachedToEditor = () => false;
    t.mock.timers.tick(30000);
    assert.equal(dirty.released + attached.released, 2);
    cache.dispose();
    const late = reference(1);
    assert.equal(cache.add(late), false);
    assert.equal(late.released, 1);
});

test('oversized open gets RPC grace and remains held through overlapping asynchronous show operations', async t => {
    const { DocumentsMainImpl, ModelReferenceCollection } = documentApi(t);
    const doc = Object.create(DocumentsMainImpl.prototype);
    const ref = reference(9000000);
    const shown = new Deferred();
    doc.modelReferenceCache = new ModelReferenceCollection();
    doc.modelService = { createModelReference: async () => ref };
    doc.openerService = { getOpener: async () => ({ open: () => shown.promise }) };
    const uri = { scheme: 'file', path: '/example.txt' };
    assert.equal(await doc.$tryOpenDocument(uri), true);
    t.mock.timers.tick(999);
    assert.equal(ref.released, 0);
    const opening = doc.$tryShowDocument(uri);
    const second = doc.$tryShowDocument(uri);
    t.mock.timers.tick(30000);
    assert.equal(ref.released, 0);
    shown.resolve();
    await Promise.all([opening, second]);
    assert.equal(ref.released, 1);
});

test('workspace teardown during decode prevents a completed open from reviving the cache', async t => {
    const { DocumentsMainImpl, ModelReferenceCollection } = documentApi(t);
    const doc = Object.create(DocumentsMainImpl.prototype);
    const ref = reference(100);
    const decoding = new Deferred();
    const entered = new Deferred();
    ref.object.setEncoding = () => { entered.resolve(); return decoding.promise; };
    doc.modelReferenceCache = new ModelReferenceCollection();
    doc.modelService = { createModelReference: async () => ref };
    const opened = doc.$tryOpenDocument({ scheme: 'file', path: '/example.txt' }, 'utf8');
    await entered.promise;
    doc.modelReferenceCache.dispose();
    decoding.resolve();
    assert.equal(await opened, false);
    assert.equal(ref.released, 1);
});
