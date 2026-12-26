import assert from 'node:assert/strict';
import test from 'node:test';
import { options, rollup, violations } from './service-lifecycle-memory.mjs';

function empty() {
    return {
        process: { rss: 4096, heapUsed: 512 }, sseSubscribers: 0,
        sessions: { loaded: 0, running: 0, connected: 0, webSockets: 0, opening: 0, evicting: 0,
            cachedDisplayMessages: 0, mcpSessionRegistrations: 0 },
        terminals: { loaded: 0, running: 0, webSockets: 0, historyBufferBytes: 0 },
        subagents: { workspaces: 0, runs: 0, serializedRuns: 0, pendingWrites: 0, pendingCalls: 0 },
        sessionList: { workspaces: 0, files: 0, parsedFiles: 8, statCalls: 12, scanTimeouts: 0 },
    };
}

test('requires the stage, supports long idle offsets and rejects unsafe timers', () => {
    const args = ['--stage', 'stage', '--cycles', '4', '--idle-seconds'];
    const config = options([...args, '5,720,1800']);
    assert.deepEqual(config.idle, [5, 720, 1800]);
    assert.equal(config.cycles, 4);
    assert.equal(config.direct, false);
    assert.throws(() => options([]), /stage/);
    for (const value of ['-1', '1,0', '1,1', '2,1', '720,', '2147484']) assert.throws(() => options([...args, value]));
});

test('reads Pss and SwapPss independently of order and fails on unavailable counters', () => {
    const text = 'SwapPss:   35 kB\nSwap: 888 kB\nPss_Anon: 100 kB\nPss:      567 kB\n';
    assert.deepEqual(rollup(text), { pssKiB: 567, swapPssKiB: 35 });
    assert.equal(rollup('Pss: 1 kB\nSwapPss: 0 kB').swapPssKiB, 0);
    assert.throws(() => rollup('SwapPss: 7 kB'), /Missing Pss/);
    assert.throws(() => rollup('Pss: 7 kB'), /Missing SwapPss/);
});

test('prefetch permits session summaries but rejects runtime fallback and MCP registrations', () => {
    const stats = empty();
    stats.sessionList.workspaces = stats.subagents.workspaces = 1;
    assert.deepEqual(violations(stats, 'prefetched', 2), []);
    stats.sessions.loaded = stats.sessions.mcpSessionRegistrations = 1;
    assert.deepEqual(violations(stats, 'prefetched', 2), [
        'sessions.loaded: expected 0, got 1', 'sessions.mcpSessionRegistrations: expected 0, got 1',
    ]);
});

test('reconnected terminals require live shells, subscriptions and replay history', () => {
    const stats = empty();
    stats.terminals = { loaded: 2, running: 2, webSockets: 2, historyBufferBytes: 4096 };
    assert.deepEqual(violations(stats, 'reconnected', 2), []);
    stats.terminals.webSockets = 1;
    stats.terminals.historyBufferBytes = 0;
    assert.equal(violations(stats, 'reconnected', 2).length, 2);
});

test('removed and idle require released cache entries, not reset cumulative scan counters', () => {
    for (const phase of ['removed', 'idle']) {
        const stats = empty();
        assert.deepEqual(violations(stats, phase, 2), []);
        stats.sessionList.workspaces = stats.subagents.workspaces = 1;
        stats.sessionList.files = 6;
        stats.terminals.historyBufferBytes = 4096;
        assert.deepEqual(violations(stats, phase, 2), [
            'terminals.historyBufferBytes: expected 0, got 4096', 'sessionList.workspaces: expected 0, got 1',
            'sessionList.files: expected 0, got 6', 'subagents.workspaces: expected 0, got 1',
        ]);
    }
});
