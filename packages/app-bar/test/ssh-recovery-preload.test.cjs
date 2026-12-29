const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: drain } = require('node:timers/promises');
require('@theia/core/shared/reflect-metadata');
const { Container } = require('@theia/core/shared/inversify');
const { PreloadContribution } = require('@theia/core/lib/browser/preload/preloader');
const {
    readRemotePorts,
    startSshRecoveryWatchdog,
    SshRecoveryPreloadContribution
} = require('../lib/electron-browser/ssh-recovery-preload');

function createElement(tag) {
    return {
        tag, dataset: {}, children: [], textContent: '', className: '', disabled: false, hidden: false,
        setAttribute() {},
        append(...nodes) {
            for (const node of nodes) {
                node.parent = this;
                this.children.push(node);
                node.remove = () => { this.children = this.children.filter(child => child !== node); };
            }
        },
        click() {
            assert.ok(!this.hidden && !this.disabled);
            this.onclick();
        }
    };
}

function fakeDocument() {
    const body = createElement('body');
    const head = createElement('head');
    return {
        body, head, readyState: 'complete', createElement,
        addEventListener() {}, removeEventListener() {}
    };
}

function fakeWindow(t, { online = true, search = '?port=4000&localPort=3000' } = {}) {
    const events = new EventEmitter();
    const requestReload = t.mock.fn();
    const location = { href: `file:///index.html${search}`, search };
    const window = {
        location, navigator: { onLine: online },
        setInterval, clearInterval, setTimeout, clearTimeout,
        addEventListener: events.on.bind(events), removeEventListener: events.off.bind(events),
        electronTheiaCore: { requestReload }
    };
    return { window, events, location, requestReload };
}

function session(t, { online = true, reply = () => undefined } = {}) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    const document = fakeDocument();
    const { window, events, requestReload } = fakeWindow(t, { online });
    const actions = [];
    const recover = t.mock.fn(async action => {
        actions.push(action);
        return reply(action);
    });
    const handle = startSshRecoveryWatchdog({
        window, document, port: 4000, localPort: 3000, recover
    });
    t.after(() => handle.stop());
    return {
        handle, document, window, events, requestReload, actions, recover,
        get overlay() { return document.body.children[0]; },
        get status() {
            return this.overlay.children[0].children[1];
        },
        get buttons() {
            return this.overlay.children[0].children[2].children;
        },
        async advance(ms) {
            t.mock.timers.tick(ms);
            await drain();
        }
    };
}

const state = (phase, name = '198.13.35.43', attempt = 1) => ({ phase, name, attempt });

test('remote window port parameters require two valid ports', () => {
    assert.deepEqual(readRemotePorts('?port=4000&localPort=3000'), { port: 4000, localPort: 3000 });
    assert.deepEqual(readRemotePorts('port=4000&localPort=3000'), { port: 4000, localPort: 3000 });
    for (const search of ['', '?port=4000', '?localPort=3000', '?port=abc&localPort=3000',
        '?port=4000&localPort=70000', '?port=0&localPort=3000', '?port=4000&localPort=xyz']) {
        assert.equal(readRemotePorts(search), undefined);
    }
});

test('the preload watchdog shows the overlay, polls status and sends recovery actions', async t => {
    const page = session(t, {
        reply: action => action === 'retry' ? state('connecting', '198.13.35.43', 2) : state('waiting')
    });
    assert.equal(page.overlay.className, 'arkcode-ssh-preload');
    assert.equal(page.overlay.dataset.phase, 'connecting');
    assert.equal(page.status.textContent, 'Reconnecting to SSH…');
    assert.equal(page.document.head.children.length, 1);
    assert.equal(page.document.head.children[0].tag, 'style');
    await drain();
    assert.equal(page.overlay.dataset.phase, 'waiting');
    assert.equal(page.status.textContent, '198.13.35.43: SSH disconnected');
    assert.deepEqual(page.actions, ['status']);
    await page.advance(1000);
    assert.deepEqual(page.actions, ['status', 'status']);
    const [retry, close] = page.buttons;
    assert.equal(retry.textContent, 'Reconnect Now');
    assert.equal(close.textContent, 'Close Remote Connection');
    retry.click();
    assert.equal(page.buttons[0].disabled, true);
    await drain();
    assert.deepEqual(page.actions, ['status', 'status', 'retry']);
    assert.equal(page.buttons[0].disabled, false);
    assert.equal(page.overlay.dataset.phase, 'connecting');
    page.events.emit('online');
    await drain();
    assert.equal(page.actions.at(-1), 'online');
    close.click();
    assert.equal(page.requestReload.mock.callCount(), 1);
    assert.deepEqual(page.requestReload.mock.calls[0].arguments, ['file:///index.html?port=3000']);
});

test('remote readiness removes the overlay and stops polling', async t => {
    const page = session(t, { reply: () => state('connected', 'host') });
    await drain();
    assert.equal(page.overlay.dataset.phase, 'connected');
    assert.equal(page.status.textContent, 'host: SSH connected. Loading remote workspace…');
    page.events.emit('arkcode:remote-ready');
    assert.equal(page.document.body.children.length, 0);
    assert.equal(page.document.head.children.length, 0);
    const count = page.actions.length;
    page.events.emit('online');
    await page.advance(5000);
    assert.equal(page.actions.length, count);
    assert.equal(page.events.listenerCount('online'), 0);
    assert.equal(page.events.listenerCount('arkcode:remote-ready'), 0);
});

test('a closed SSH session stops polling and keeps the overlay until readiness', async t => {
    const page = session(t, { reply: () => state('closed') });
    await drain();
    assert.equal(page.overlay.dataset.phase, 'closed');
    assert.equal(page.status.textContent, '198.13.35.43: SSH connection closed');
    assert.equal(page.buttons[0].disabled, true);
    const count = page.actions.length;
    await page.advance(5000);
    assert.equal(page.actions.length, count);
    page.events.emit('arkcode:remote-ready');
    assert.equal(page.document.body.children.length, 0);
});

test('recovery errors keep the overlay and polling alive', async t => {
    const page = session(t, { reply: () => { throw new Error('local backend unavailable'); } });
    await drain();
    await page.advance(1000);
    await page.advance(1000);
    assert.ok(page.actions.length >= 3);
    assert.equal(page.overlay.dataset.phase, 'connecting');
    assert.equal(page.buttons.length, 2);
});

test('the watchdog works without a recovery proxy and reflects an offline start', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    const document = fakeDocument();
    const { window, events } = fakeWindow(t, { online: false });
    const handle = startSshRecoveryWatchdog({ window, document, port: 4000, localPort: 3000 });
    t.after(() => handle.stop());
    assert.equal(handle.phase, 'offline');
    assert.equal(document.body.children[0].dataset.phase, 'offline');
    assert.equal(document.body.children[0].children[0].children[1].textContent, 'Offline. Waiting for network…');
    events.emit('online');
    await drain();
    assert.equal(handle.phase, 'connecting');
    assert.equal(document.body.children[0].dataset.phase, 'connecting');
});

test('the preload module binds one preload contribution', () => {
    const module = require('../lib/electron-browser/ssh-recovery-preload-module').default;
    const container = new Container();
    container.load(module);
    const contributions = container.getAll(PreloadContribution);
    assert.equal(contributions.length, 1);
    assert.equal(typeof contributions[0].initialize, 'function');
});

test('the preload contribution activates only with a remote window and calls the local proxy', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    const document = fakeDocument();
    const { window, events } = fakeWindow(t);
    const previous = {};
    for (const [key, value] of Object.entries({ window, document })) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
        previous[key] = descriptor;
        Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    t.after(() => {
        for (const [key, descriptor] of Object.entries(previous)) {
            if (descriptor) {
                Object.defineProperty(globalThis, key, descriptor);
            } else {
                delete globalThis[key];
            }
        }
    });
    const recover = t.mock.fn(async () => state('waiting', 'host'));
    const createProxy = t.mock.fn(() => ({ recover }));
    const contribution = new SshRecoveryPreloadContribution();
    contribution.connectionProvider = { createProxy };
    t.after(() => contribution.watchdog?.stop());
    await contribution.initialize();
    await drain();
    assert.deepEqual(createProxy.mock.calls[0].arguments, ['/services/arkcode/ssh-recovery']);
    assert.deepEqual(recover.mock.calls[0].arguments, [4000, 'status']);
    assert.equal(document.body.children.length, 1);
    events.emit('arkcode:remote-ready');
    assert.equal(document.body.children.length, 0);

    const local = new SshRecoveryPreloadContribution();
    const localProxy = t.mock.fn();
    local.connectionProvider = { createProxy: localProxy };
    window.location.search = '?port=4000';
    await local.initialize();
    assert.equal(localProxy.mock.callCount(), 0);
    assert.equal(document.body.children.length, 0);
});
