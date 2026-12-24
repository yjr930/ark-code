const { test } = require('node:test');
const assert = require('node:assert/strict');
require('@theia/core/shared/reflect-metadata');
const { WebsocketEndpoint } = require('@theia/core/lib/node/messaging/websocket-endpoint');
const { ArkWebsocketEndpoint } = require('../lib/node/ark-websocket-endpoint');
const backendModule = require('../lib/node/directory-workspace-backend-module').default;

test('ArkWebsocketEndpoint uses a 10 second check alive timeout', () => {
    const endpoint = new ArkWebsocketEndpoint();
    assert.ok(endpoint instanceof WebsocketEndpoint);
    assert.equal(endpoint.checkAliveTimeout, 10000);
    assert.equal(new WebsocketEndpoint().checkAliveTimeout, 30000);
});

test('the backend module rebinds WebsocketEndpoint to ArkWebsocketEndpoint first', () => {
    const rebound = [];
    const bound = new Map();
    const chain = () => ({
        inSingletonScope() { return this; },
        inTransientScope() { return this; }
    });
    function bind(token) {
        const record = implementation => {
            bound.set(token, implementation);
            return chain();
        };
        return {
            to: record,
            toSelf: () => record(token),
            toService: target => record(bound.get(target)),
            toConstantValue: () => chain(),
            toDynamicValue: () => chain()
        };
    }
    function rebind(token) {
        return {
            to(implementation) {
                rebound.push([token, implementation]);
                return chain();
            }
        };
    }
    backendModule.registry(bind, () => {}, () => false, rebind);
    const entry = rebound.find(([token]) => token === WebsocketEndpoint);
    assert.ok(entry, 'WebsocketEndpoint is not rebound');
    assert.equal(entry[1], ArkWebsocketEndpoint);
    assert.equal(rebound[0][0], WebsocketEndpoint);
});
