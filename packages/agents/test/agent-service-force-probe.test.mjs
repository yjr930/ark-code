import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentServiceConnectionServiceImpl } from '../lib/backend/agent-service/connection-service.js';

test('only an explicit true requests a fresh service probe through the status RPC', async () => {
    const cached = { phase: 'unreachable' };
    const fresh = { phase: 'connected' };
    const service = new AgentServiceConnectionServiceImpl({
        getStatus: async (force = false) => force ? fresh : cached
    });

    assert.equal(await service.getStatus(), cached);
    assert.equal(await service.getStatus(false), cached);
    assert.equal(await service.getStatus('true'), cached);
    assert.equal(await service.getStatus(true), fresh);
});
