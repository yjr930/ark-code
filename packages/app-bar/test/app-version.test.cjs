const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
require('@theia/core/shared/reflect-metadata');
const { StatusBarAlignment } = require('@theia/core/lib/browser/status-bar/status-bar-types');
const { AppVersionContribution, APPLICATION_VERSION_STATUS_BAR_ID: id } = require('../lib/browser/app-version-contribution');

function contribution(t) {
    const app = new AppVersionContribution();
    app.applicationServer = { getApplicationInfo: async () => ({ version: ' 1.2.3 ' }) };
    app.statusBar = { setElement: t.mock.fn(async () => {}), removeElement: t.mock.fn(async () => {}) };
    return app;
}

test('layout returns immediately and the backend version appears at the far right until stop', async t => {
    const app = contribution(t);
    let resolveInfo;
    app.applicationServer.getApplicationInfo = () => new Promise(resolve => { resolveInfo = resolve; });
    assert.equal(app.onDidInitializeLayout(), undefined);
    assert.equal(app.statusBar.setElement.mock.callCount(), 0);
    resolveInfo({ version: ' 2.0-dev.3 ' });
    await nextTurn();
    assert.deepEqual(app.statusBar.setElement.mock.calls[0].arguments, [id, {
        text: '2.0-dev.3', alignment: StatusBarAlignment.RIGHT, priority: -1000, tooltip: 'Ark Code 2.0-dev.3'
    }]);
    app.onStop();
    await nextTurn();
    assert.deepEqual(app.statusBar.removeElement.mock.calls[0].arguments, [id]);
});

test('stop ignores late backend results', async t => {
    const app = contribution(t);
    app.onDidInitializeLayout();
    app.onStop();
    await nextTurn();
    assert.equal(app.statusBar.setElement.mock.callCount(), 0);
});

test('stop cleans up an entry that finishes rendering after shutdown', async t => {
    const app = contribution(t);
    let finish;
    app.statusBar.setElement = () => new Promise(resolve => { finish = resolve; });
    app.onDidInitializeLayout();
    await nextTurn();
    app.onStop();
    assert.equal(app.statusBar.removeElement.mock.callCount(), 0);
    finish();
    await nextTurn();
    assert.deepEqual(app.statusBar.removeElement.mock.calls[0].arguments, [id]);
});

for (const operation of ['getApplicationInfo', 'setElement', 'removeElement']) {
    test(`${operation} rejection stays local to the version entry`, async t => {
        const app = contribution(t);
        const service = operation === 'getApplicationInfo' ? app.applicationServer : app.statusBar;
        service[operation] = t.mock.fn(async () => { throw new Error('Unavailable'); });
        assert.equal(app.onDidInitializeLayout(), undefined);
        await nextTurn();
        app.onStop();
        await nextTurn();
        assert.equal(service[operation].mock.callCount(), 1);
    });
}
