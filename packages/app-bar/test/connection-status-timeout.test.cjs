const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
require('@theia/core/shared/reflect-metadata');

require.extensions['.css'] = module => {
    module.exports = {};
};

function createElement() {
    return {
        style: {},
        classList: { add() {}, remove() {} },
        setAttribute() {},
        appendChild() {},
        removeChild() {},
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect() { return { width: 0, height: 0 }; }
    };
}

globalThis.Element = class Element {};
globalThis.DragEvent = class DragEvent {};
globalThis.MouseEvent = class MouseEvent {};
globalThis.KeyboardEvent = class KeyboardEvent {};
const document = {
    createElement,
    body: createElement(),
    documentElement: createElement(),
    head: createElement(),
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return undefined; },
    querySelectorAll() { return []; }
};
globalThis.document = document;
if (!globalThis.navigator) {
    globalThis.navigator = { userAgent: 'node' };
}
const storage = { getItem() { return null; }, setItem() {}, removeItem() {} };
globalThis.window = {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    addEventListener() {},
    removeEventListener() {},
    localStorage: storage,
    document,
    location: { href: 'file:///index.html' },
    navigator: globalThis.navigator
};

const { ConnectionStatus, FrontendConnectionStatusService } = require('@theia/core/lib/browser/connection-status-service');

function createSession(t, ping) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date', 'setInterval'] });
    const openListeners = new Set();
    const closeListeners = new Set();
    const activityListeners = new Set();
    const registration = listeners => listener => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
    };
    const wsProvider = {
        onSocketDidOpen: registration(openListeners),
        onSocketDidClose: registration(closeListeners),
        onIncomingMessageActivity: registration(activityListeners)
    };
    const logger = { error: t.mock.fn(async () => {}) };
    const service = new FrontendConnectionStatusService({ offlineTimeout: 1000 });
    service.wsConnectionProvider = wsProvider;
    service.pingService = { ping };
    service.logger = logger;
    t.after(() => {
        service.clearTimeout(service.scheduledPing);
        service.dispose();
    });
    return {
        service,
        logger,
        open() {
            for (const listener of [...openListeners]) {
                listener();
            }
        }
    };
}

test('a stalled ping marks the connection offline after offlineTimeout', async t => {
    const never = new Promise(() => {});
    const { service, logger, open } = createSession(t, () => never);
    service.init();
    open();

    t.mock.timers.tick(1000);
    await drain();
    assert.equal(service.currentStatus, ConnectionStatus.ONLINE);
    assert.equal(logger.error.mock.callCount(), 0);

    t.mock.timers.tick(1000);
    await drain();
    assert.equal(ConnectionStatus.OFFLINE, 1);
    assert.equal(service.currentStatus, ConnectionStatus.OFFLINE);
    assert.equal(logger.error.mock.callCount(), 1);
    const error = logger.error.mock.calls[0].arguments[0];
    assert.ok(error instanceof Error);
    assert.match(error.message, /Backend did not respond to ping/);
});

test('a ping that resolves immediately marks the connection online', async t => {
    const { service, logger, open } = createSession(t, () => Promise.resolve());
    service.init();
    open();
    service.updateStatus(false);
    assert.equal(service.currentStatus, ConnectionStatus.OFFLINE);

    t.mock.timers.tick(1000);
    await drain();
    assert.equal(ConnectionStatus.ONLINE, 0);
    assert.equal(service.currentStatus, ConnectionStatus.ONLINE);
    assert.equal(logger.error.mock.callCount(), 0);
});
