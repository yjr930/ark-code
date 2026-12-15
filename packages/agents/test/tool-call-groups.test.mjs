import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as ide from '../src/ui/conversation/conversation-segments.ts';
import * as web from '../../agents-web/src/conversation.ts';

const assistant = (...content) => ({ role: 'assistant', content });
const thinking = thinking => ({ type: 'thinking', thinking });
const text = text => ({ type: 'text', text });
const call = id => ({ type: 'toolCall', name: 'read', id });
const result = (call, isError = false) => ({ role: 'toolResult', toolCallId: call.id, isError });

for (const [name, { buildToolCallGroups, collapsedToolCalls }] of Object.entries({ ide, web })) {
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
    });
}
