import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
    conversationViewStateCapacity,
    readConversationViewState,
    writeConversationViewState
} from '../src/ui/conversation/conversation-view-state.ts';

const uniquePrefix = `view-state-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const key = suffix => `${uniquePrefix}-${suffix}`;

describe('conversation view state store', () => {
    test('an unknown session has no saved state', () => {
        assert.equal(readConversationViewState(key('missing')), undefined);
    });

    test('a first write with an empty patch creates the default values', () => {
        const sessionId = key('defaults');
        writeConversationViewState(sessionId, {});
        assert.deepEqual(readConversationViewState(sessionId), {
            disclosures: {},
            scrollTop: 0,
            follow: true,
            subagentOpen: false
        });
    });

    test('a write and read round trips every field', () => {
        const sessionId = key('round-trip');
        writeConversationViewState(sessionId, {
            disclosures: { 'tool-call-1': true, 'reasoning-2': false },
            scrollTop: 320,
            follow: false,
            subagentOpen: true
        });
        assert.deepEqual(readConversationViewState(sessionId), {
            disclosures: { 'tool-call-1': true, 'reasoning-2': false },
            scrollTop: 320,
            follow: false,
            subagentOpen: true
        });
    });

    test('partial writes merge into the existing state', () => {
        const sessionId = key('merge');
        writeConversationViewState(sessionId, {
            disclosures: { first: true },
            scrollTop: 100,
            follow: false,
            subagentOpen: true
        });
        writeConversationViewState(sessionId, { scrollTop: 250 });
        assert.deepEqual(readConversationViewState(sessionId), {
            disclosures: { first: true },
            scrollTop: 250,
            follow: false,
            subagentOpen: true
        });
        writeConversationViewState(sessionId, { disclosures: { first: false, second: true } });
        assert.deepEqual(readConversationViewState(sessionId), {
            disclosures: { first: false, second: true },
            scrollTop: 250,
            follow: false,
            subagentOpen: true
        });
        writeConversationViewState(sessionId, { follow: true, subagentOpen: false });
        assert.deepEqual(readConversationViewState(sessionId), {
            disclosures: { first: false, second: true },
            scrollTop: 250,
            follow: true,
            subagentOpen: false
        });
    });

    test('sessions keep independent state', () => {
        const first = key('independent-first');
        const second = key('independent-second');
        writeConversationViewState(first, { disclosures: { a: true }, scrollTop: 40, follow: false, subagentOpen: true });
        writeConversationViewState(second, { disclosures: { b: false }, scrollTop: 90, follow: true, subagentOpen: false });
        assert.deepEqual(readConversationViewState(first), {
            disclosures: { a: true },
            scrollTop: 40,
            follow: false,
            subagentOpen: true
        });
        assert.deepEqual(readConversationViewState(second), {
            disclosures: { b: false },
            scrollTop: 90,
            follow: true,
            subagentOpen: false
        });
    });

    test('the store evicts the oldest session beyond the cap', () => {
        const cap = conversationViewStateCapacity;
        const sessionIds = Array.from({ length: cap + 1 }, (_, index) => key(`lru-${index}`));
        for (let index = 0; index < cap; index += 1) {
            writeConversationViewState(sessionIds[index], { scrollTop: index });
        }
        assert.equal(readConversationViewState(sessionIds[0])?.scrollTop, 0);
        writeConversationViewState(sessionIds[cap], { scrollTop: cap });
        assert.equal(readConversationViewState(sessionIds[1]), undefined);
        assert.equal(readConversationViewState(sessionIds[0])?.scrollTop, 0);
        assert.equal(readConversationViewState(sessionIds[cap])?.scrollTop, cap);
    });

    test('reads refresh the recency order used for eviction', () => {
        const cap = conversationViewStateCapacity;
        const sessionIds = Array.from({ length: cap }, (_, index) => key(`lru-touch-${index}`));
        for (let index = 0; index < cap; index += 1) {
            writeConversationViewState(sessionIds[index], { scrollTop: index });
        }
        assert.equal(readConversationViewState(sessionIds[0])?.scrollTop, 0);
        const extra = key('lru-touch-extra');
        writeConversationViewState(extra, { scrollTop: cap });
        assert.equal(readConversationViewState(sessionIds[0])?.scrollTop, 0);
        assert.equal(readConversationViewState(sessionIds[1]), undefined);
        assert.equal(readConversationViewState(extra)?.scrollTop, cap);
    });
});
