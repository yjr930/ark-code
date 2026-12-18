import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as ide from '../src/ui/conversation/conversation-segments.ts';
import * as web from '../../agents-web/src/conversation.ts';

const assistant = (...content) => ({ role: 'assistant', content });
const thinking = thinking => ({ type: 'thinking', thinking });
const text = text => ({ type: 'text', text });
const call = id => ({ type: 'toolCall', name: 'read', id });
const image = (data = 'AAAA', mimeType = 'image/png') => ({ type: 'image', data, mimeType });
const result = (call, isError = false) => ({ role: 'toolResult', toolCallId: call.id, isError });

for (const [name, { buildToolCallGroups, collapsedToolCalls, toolSequenceToggleAnchor, buildConversationSegments }] of Object.entries({ ide, web })) {
    describe(name, () => {
        test('a single completed call collapses', () => {
            const a = call('a');
            assert.deepEqual(collapsedToolCalls([a], new Map([[a, result(a)]])), [a]);
        });

        test('all running calls stay visible', () => {
            const calls = Array.from({ length: 10 }, (_, i) => call(String(i)));
            assert.deepEqual(collapsedToolCalls(calls, new Map()), []);
        });

        test('later successes and failures collapse immediately and retain source order', () => {
            const [first, second, third] = ['z', 'a', 'b'].map(call);
            const calls = [first, second, third];
            const results = new Map([[third, result(third, true)], [second, result(second)]]);
            assert.deepEqual(collapsedToolCalls(calls, results), [second, third]);
            results.set(first, result(first));
            assert.deepEqual(collapsedToolCalls(calls, results), [first, second, third]);
        });

        test('leading and intervening reasoning join the calls across paired results', () => {
            const a = call('a'), b = call('b');
            const leading = assistant(thinking('plan'));
            const first = assistant(a);
            const between = assistant(thinking('review'), text(' '));
            const second = assistant(thinking('next'), b);
            const results = new Map([[a, result(a)], [b, result(b, true)]]);
            const messages = [leading, first, results.get(a), between, second, results.get(b)];
            const groups = buildToolCallGroups(messages, new Set(results.values()));
            assert.deepEqual(groups, [
                { type: 'tools', messages: [leading, first, between, second], calls: [a, b] },
            ]);
            assert.deepEqual(collapsedToolCalls(groups[0].calls, results), [a, b]);
        });

        test('separate text splits groups and mixed text with a call forms its own group', () => {
            const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(call);
            const prose = assistant(text('progress'));
            const mixed = assistant(text('checking'), c);
            const messages = [assistant(a), prose, assistant(b), mixed, assistant(d)];
            assert.deepEqual(buildToolCallGroups(messages, new Set()), [
                { type: 'tools', messages: [assistant(a)], calls: [a] },
                { type: 'message', message: prose },
                { type: 'tools', messages: [assistant(b)], calls: [b] },
                { type: 'tools', messages: [mixed], calls: [c] },
                { type: 'tools', messages: [assistant(d)], calls: [d] },
            ]);
        });

        test('reasoning without calls stays standalone before text and at the end', () => {
            const messages = [assistant(thinking('plan')), assistant(text('answer')), assistant(thinking('review'))];
            assert.deepEqual(buildToolCallGroups(messages, new Set()),
                messages.map(message => ({ type: 'message', message })));
        });

        test('a mixed assistant message anchors its tool call', () => {
            const a = call('a');
            const mixed = assistant(text('checking'), a);
            assert.equal(toolSequenceToggleAnchor([mixed], [a]), a);
        });

        test('a pure tool-call assistant message has no anchor', () => {
            const a = call('a');
            const pure = assistant(a);
            assert.equal(toolSequenceToggleAnchor([pure], [a]), undefined);
        });

        test('a reasoning-only message followed by a mixed message anchors on the mixed call', () => {
            const a = call('a');
            const reasoning = assistant(thinking('plan'));
            const mixed = assistant(text('checking'), a);
            assert.equal(toolSequenceToggleAnchor([reasoning, mixed], [a]), a);
        });

        test('a mixed message with two calls anchors on its first call', () => {
            const a = call('a'), b = call('b');
            const mixed = assistant(text('checking'), a, b);
            assert.equal(toolSequenceToggleAnchor([mixed], [a, b]), a);
        });

        test('a call excluded from the calls argument is skipped', () => {
            const a = call('a'), b = call('b');
            const mixed = assistant(text('checking'), a, b);
            assert.equal(toolSequenceToggleAnchor([mixed], [b]), b);
            assert.equal(toolSequenceToggleAnchor([mixed], []), undefined);
        });

        test('a mixed message with an image block anchors its tool call', () => {
            const a = call('a');
            const mixed = assistant(image(), a);
            assert.equal(toolSequenceToggleAnchor([mixed], [a]), a);
        });

        test('active turn keeps a trailing steering user message inside its collapsed segment', () => {
            const a = call('a');
            const assistantMessage = assistant(a);
            const toolResult = { role: 'toolResult', toolCallId: a.id, toolName: 'read', isError: false, content: text('result'), timestamp: 2 };
            const steeringUser = { role: 'user', steering: true, content: 'change direction', timestamp: 3 };
            const messages = [{ ...assistantMessage, timestamp: 1 }, toolResult, steeringUser];
            const segments = buildConversationSegments(messages, true);
            assert.equal(segments.length, 1);
            const [segment] = segments;
            assert.equal(segment.type, 'collapsed');
            assert.equal(segment.active, true);
            assert.equal(segment.messages.length, 3);
            assert.equal(segment.messages[0], messages[0]);
            assert.equal(segment.messages[1], messages[1]);
            assert.equal(segment.messages[2], messages[2]);
        });

        test('a plain trailing user message starts a new turn boundary', () => {
            const a = call('a');
            const assistantMessage = assistant(a);
            const toolResult = { role: 'toolResult', toolCallId: a.id, toolName: 'read', isError: false, content: text('result'), timestamp: 2 };
            const plainUser = { role: 'user', content: 'next question', timestamp: 3 };
            const messages = [{ ...assistantMessage, timestamp: 1 }, toolResult, plainUser];
            const segments = buildConversationSegments(messages, true);
            const collapsed = segments.find(segment => segment.type === 'collapsed');
            assert.ok(collapsed);
            assert.equal(collapsed.active, false);
            assert.equal(collapsed.messages.some(message => message === plainUser), false);
            const userSegment = segments.find(segment => segment.type === 'message' && segment.message === plainUser);
            assert.ok(userSegment);
        });

        test('a subagent call forms its own group between surrounding runs', () => {
            const a = call('a'), b = call('b');
            const sub = { type: 'toolCall', name: 'subagent', id: 'sub' };
            const messages = [assistant(a), assistant(sub), assistant(b)];
            assert.deepEqual(buildToolCallGroups(messages, new Set()), [
                { type: 'tools', messages: [assistant(a)], calls: [a] },
                { type: 'tools', messages: [assistant(sub)], calls: [sub] },
                { type: 'tools', messages: [assistant(b)], calls: [b] },
            ]);
        });

        test('a paired result naming subagent splits groups through the result map', () => {
            const a = call('a'), b = call('b');
            const generic = { type: 'toolCall', name: 'delegate', id: 's' };
            const subResult = { role: 'toolResult', toolCallId: generic.id, toolName: 'subagent', isError: false };
            const messages = [assistant(a), assistant(generic), assistant(b)];
            assert.deepEqual(buildToolCallGroups(messages, new Set([subResult]), new Map([[generic, subResult]])), [
                { type: 'tools', messages: [assistant(a)], calls: [a] },
                { type: 'tools', messages: [assistant(generic)], calls: [generic] },
                { type: 'tools', messages: [assistant(b)], calls: [b] },
            ]);
        });

        test('reasoning before a subagent message joins the subagent group', () => {
            const a = call('a');
            const sub = { type: 'toolCall', name: 'subagent', id: 'sub' };
            const reasoning = assistant(thinking('plan'));
            const messages = [assistant(a), reasoning, assistant(sub)];
            assert.deepEqual(buildToolCallGroups(messages, new Set()), [
                { type: 'tools', messages: [assistant(a)], calls: [a] },
                { type: 'tools', messages: [reasoning, assistant(sub)], calls: [sub] },
            ]);
        });

        test('a question call forms its own group between surrounding runs', () => {
            const a = call('a'), b = call('b');
            const q = { type: 'toolCall', name: 'question', id: 'q' };
            const messages = [assistant(a), assistant(q), assistant(b)];
            assert.deepEqual(buildToolCallGroups(messages, new Set()), [
                { type: 'tools', messages: [assistant(a)], calls: [a] },
                { type: 'tools', messages: [assistant(q)], calls: [q] },
                { type: 'tools', messages: [assistant(b)], calls: [b] },
            ]);
        });

        test('a paired result naming question splits groups through the result map', () => {
            const a = call('a'), b = call('b');
            const generic = { type: 'toolCall', name: 'ask', id: 'q' };
            const questionResult = { role: 'toolResult', toolCallId: generic.id, toolName: 'question', isError: false };
            const messages = [assistant(a), assistant(generic), assistant(b)];
            assert.deepEqual(buildToolCallGroups(messages, new Set([questionResult]), new Map([[generic, questionResult]])), [
                { type: 'tools', messages: [assistant(a)], calls: [a] },
                { type: 'tools', messages: [assistant(generic)], calls: [generic] },
                { type: 'tools', messages: [assistant(b)], calls: [b] },
            ]);
        });

        test('a question call beside a normal call keeps both calls and anchors on the question call', () => {
            const a = call('a');
            const q = { type: 'toolCall', name: 'question', id: 'q' };
            const mixed = assistant(text('checking'), q, a);
            const groups = buildToolCallGroups([mixed], new Set());
            assert.deepEqual(groups, [
                { type: 'tools', messages: [mixed], calls: [q, a] },
            ]);
            assert.equal(toolSequenceToggleAnchor([mixed], [q, a]), q);
        });

        test('a question_background call stays excluded from group calls', () => {
            const bg = { type: 'toolCall', name: 'question_background', id: 'bg' };
            const message = assistant(bg);
            assert.deepEqual(buildToolCallGroups([message], new Set()), [
                { type: 'message', message },
            ]);
        });
    });
}
