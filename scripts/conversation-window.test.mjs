import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { flushSync } from 'react-dom';
import ts from 'typescript';

const folder = new URL('../packages/agents/src/ui/conversation/', import.meta.url);
const modules = new Map([
    ['react', React], ['react-dom', { flushSync }], ['../icons', { AgentsIcon: () => null }],
    ['./message', { MessageView: ({ message }) => React.createElement('article', { 'data-id': message.messageId }, message.messageId) }],
    ['./tool-call', { pendingMemoryProposalId: () => undefined }]
]);
function load(id) {
    if (modules.has(id)) return modules.get(id);
    const extension = ['./turn', './conversation-window'].includes(id) ? 'tsx' : 'ts';
    const filename = fileURLToPath(new URL(`${id}.${extension}`, folder));
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    });
    const exports = {};
    compileFunction(outputText, ['exports', 'require'], { filename })(exports, load);
    modules.set(id, exports);
    return exports;
}
const { TurnView } = load('./turn');
const { ConversationWindow, conversationTurns, rememberTurnPosition, restoredTurnTop } = load('./conversation-window');
const { buildConversationSegments } = load('./conversation-segments');
const messages = (count, start = 0) => Array.from({ length: count }, (_, i) => [
    { role: 'user', messageId: `u${i + start}`, content: 'prompt' },
    { role: 'assistant', messageId: `a${i + start}`, content: 'reply', stopReason: 'stop' }
]).flat();
const turnsFor = (...args) => conversationTurns(buildConversationSegments(messages(...args), false));

function markup(history, props = {}) {
    return renderToStaticMarkup(React.createElement(TurnView, {
        sessionId: 'bench', messages: history, roles: { assistant: 'AI' }, active: false,
        disclosures: {}, questions: { groups: new Map() }, ...props
    }));
}

test('TurnView limits the rendered subtree and aggregate gaps independently of history length', t => {
    for (const count of [100, 1000, 10000]) {
        const html = markup(messages(count));
        const mounted = html.match(/<article /g).length;
        const nodes = html.match(/<[a-z]/g).length;
        t.diagnostic(`${count} turns: ${mounted} message articles, ${nodes} elements (stub message body)`);
        assert.equal(mounted, 24);
        assert.ok(nodes < 110);
        assert.equal(html.match(/data-end=/g).length, 1);
        assert.doesNotMatch(html, /data-id="u0"/);
        assert.ok(html.includes(`data-id="a${count - 1}"`));
    }
    assert.equal(markup(messages(8)).match(/<article /g).length, 16);
    for (const props of [{ targetMessageId: 'a4' }, { revealHistory: true }]) {
        const html = markup(messages(100), props);
        assert.equal(html.match(/<article /g).length, 200);
        assert.doesNotMatch(html, /data-end=/);
    }
});

test('steering, interrupted tools and live runs stay with their user; existing disclosure keys survive prepend', () => {
    const tool = { role: 'assistant', entryId: 'tool', messageId: 'call', content: [{ type: 'toolCall', id: 't', name: 'read' }] };
    const history = [
        ...messages(60), { role: 'user', messageId: 'prompt' }, tool,
        { role: 'toolResult', messageId: 'result', toolCallId: 't' },
        { role: 'user', messageId: 'steer', steering: true },
        { role: 'assistant', messageId: 'live', content: 'stream' }
    ];
    const turns = conversationTurns(buildConversationSegments(history, true));
    assert.equal(turns.length, 61);
    assert.equal(turns.at(-1).key, 'prompt');
    assert.equal(turns.at(-1).segments[1].active, true);
    assert.equal(conversationTurns(buildConversationSegments(history.slice(0, -1), false)).at(-1).segments.at(-1).type, 'warning');
    const html = markup(history, { active: true });
    assert.match(html, /data-id="steer"/);
    assert.match(html, /data-id="live"/);
    assert.doesNotMatch(html, /data-id="result"/);
    for (const list of [history, [...messages(40, 200), ...history]]) {
        assert.match(markup(list, { disclosures: { 'run:tool': true } }), /<details open="" class="arkcode-agents-run-collapse/);
        assert.doesNotMatch(markup(list), /<details open=/);
    }
});

// Drive the actual class lifecycle against deterministic block geometry. No browser profile, build
// output or external DOM dependency is needed. The heights deliberately differ from the estimate.
function viewport(t, props = {}, nativeObservers = true) {
    const frames = new Map();
    let frame = 0;
    const listeners = new Set();
    const events = () => ({
        addEventListener(type, fn) { listeners.add(type); this[type] = fn; },
        removeEventListener(type, fn) { assert.equal(this[type], fn); listeners.delete(type); delete this[type]; }
    });
    const doc = { ...events(), activeElement: null, getSelection: () => doc.selection };
    const transcript = {
        ...events(), scrollTop: 0, ownerDocument: doc, clientHeight: 700, contains: node => node === transcript,
        getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => list.querySelectorAll('[data-turn-key]')
    };
    let height = 0;
    const list = {
        children: [], closest: () => transcript,
        querySelectorAll: selector => list.children.filter(row => selector === '[data-turn-key]' ? row.dataset.turnKey : row.dataset.end),
        getBoundingClientRect: () => ({ bottom: height - transcript.scrollTop })
    };
    const previous = new Map();
    function install(name, value) {
        previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        globalThis[name] = value;
    }
    install('requestAnimationFrame', fn => { frames.set(++frame, fn); return frame; });
    install('cancelAnimationFrame', id => frames.delete(id));
    install('window', events());
    install('Element', class Element {});
    const observers = new Set();
    class Observer {
        observe() { observers.add(this); }
        disconnect() { observers.delete(this); }
    }
    install('ResizeObserver', nativeObservers ? Observer : undefined);
    install('IntersectionObserver', nativeObservers ? Observer : undefined);
    function restoreGlobals() {
        for (const [name, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else delete globalThis[name];
        }
        previous.clear();
    }
    t.after(restoreGlobals);
    const component = new ConversationWindow({
        sessionId: 'manual', turns: turnsFor(1500), reveal: false, onChange() {}, children: () => null, ...props
    });
    const pinned = new Set();
    function layout() {
        height = 0;
        list.children = component.render().props.children.map(({ props }) => {
            const turnKey = props['data-turn-key'];
            const rowHeight = turnKey ? 240 + 20 * (Number(turnKey.slice(1)) % 7) : props.style.height;
            const y = height;
            height += rowHeight;
            const row = {
                dataset: { turnKey, start: props['data-start'], end: props['data-end'] },
                contains: element => element === turnKey, querySelector: () => pinned.has(turnKey), closest: () => row,
                getBoundingClientRect: () => ({ top: y - transcript.scrollTop, bottom: y + rowHeight - transcript.scrollTop, height: rowHeight })
            };
            return row;
        });
        component.list.current = list;
    }
    function update(props, patch) {
        const oldProps = component.props;
        const oldState = component.state;
        component.props = { ...oldProps, ...props };
        if (patch) component.state = { ...oldState, ...patch };
        const derived = ConversationWindow.getDerivedStateFromProps(component.props, component.state);
        if (derived) component.state = { ...component.state, ...derived };
        const anchor = component.getSnapshotBeforeUpdate(oldProps, oldState);
        layout();
        component.componentDidUpdate(oldProps, oldState, anchor);
    }
    component.setState = patch => update({}, patch);
    layout();
    component.componentDidMount();
    function flush() {
        let limit = 10;
        while (frames.size) {
            assert.ok(--limit, 'window should settle');
            const batch = [...frames.values()];
            frames.clear();
            batch.forEach(fn => fn());
        }
    }
    const scroll = y => { transcript.scrollTop = y; transcript.scroll(); flush(); };
    const rows = () => transcript.querySelectorAll();
    const row = key => rows().find(item => item.dataset.turnKey === key);
    const visible = () => rows().find(item => item.getBoundingClientRect().bottom > 0);
    return { doc, transcript, component, pinned, flush, scroll, row, rows, visible, update, height: () => height,
        dispose() {
            transcript.scroll();
            component.componentWillUnmount();
            assert.equal(listeners.size + frames.size + observers.size, 0);
            restoreGlobals();
        } };
}

test('manual scroll through cold spacers, bounded heights, pinned interaction and logical session restore', t => {
    const view = viewport(t);
    view.scroll(0);
    assert.equal(view.visible().dataset.turnKey, 'u0');
    view.pinned.add('u1');
    view.doc.activeElement = 'u2';
    for (let i = 1; i < 90; i++) {
        view.scroll(i * 4800);
        assert.ok(view.visible().getBoundingClientRect().top <= 0);
        assert.ok(view.row('u1') && view.row('u2') && view.row('u1499'));
        assert.ok(view.rows().length <= 16);
        assert.ok(view.component.state.heights.size <= 256);
    }
    assert.equal(view.component.state.heights.size, 256);
    view.pinned.clear();
    view.doc.activeElement = null;
    view.scroll(100000);
    assert.ok(!view.row('u1') && !view.row('u2'));
    const key = view.visible().dataset.turnKey;
    const offset = view.visible().getBoundingClientRect().top;
    rememberTurnPosition('manual', view.visible(), 0);
    view.dispose();
    const reopened = viewport(t, { restore: view.transcript.scrollTop });
    assert.ok(reopened.row(key));
    reopened.scroll(restoredTurnTop('manual', reopened.transcript));
    assert.equal(reopened.visible().dataset.turnKey, key);
    assert.equal(reopened.visible().getBoundingClientRect().top, offset);
    reopened.dispose();
    const top = viewport(t, { restore: 0 });
    assert.ok(top.row('u0'));
    top.dispose();
});

test('find and native selection reveal complete history; closing restores the visible turn and offset', t => {
    const view = viewport(t);
    view.scroll(150000);
    const before = view.visible().dataset.turnKey;
    view.update({ reveal: true });
    view.flush();
    assert.equal(view.rows().length, 1500);
    assert.equal(view.visible().dataset.turnKey, before);
    view.scroll(2300);
    const target = view.visible().dataset.turnKey;
    const offset = view.visible().getBoundingClientRect().top;
    view.update({ reveal: false });
    view.flush();
    assert.ok(view.rows().length < 16);
    assert.equal(view.visible().dataset.turnKey, target);
    assert.equal(view.visible().getBoundingClientRect().top, offset);
    view.doc.selection = { isCollapsed: false, containsNode: () => true };
    view.doc.selectionchange();
    view.flush();
    assert.equal(view.rows().length, 1500);
    view.doc.selection = null;
    view.doc.selectionchange();
    view.flush();
    assert.ok(view.rows().length < 16);
    assert.equal(view.visible().dataset.turnKey, target);
    view.dispose();
});

test('Ctrl+A measures mounted messages before selection and keeps the reading position through clear', t => {
    // The geometry fixture models measured rows. Guard the production CSS that makes this true
    // before Chromium's native selection forces offscreen text into layout.
    const css = readFileSync(new URL('../style/agents.css', folder), 'utf8');
    assert.match(css, /\[data-conversation-window\]\s+\.arkcode-agents-source-message\s*\{[^}]*content-visibility:\s*visible\s*;/);
    assert.match(markup(messages(30)), /data-conversation-window=/);
    const view = viewport(t);
    view.scroll(246440);
    const position = () => [view.visible().dataset.turnKey, view.visible().getBoundingClientRect().top];
    const before = position();
    view.doc.keydown({ key: 'a', ctrlKey: true, target: view.transcript });
    assert.equal(view.rows().length, 1500, 'all messages must mount before the keyboard default action');
    view.doc.selection = { isCollapsed: false, containsNode: () => true };
    view.doc.selectionchange();
    view.flush();
    assert.deepEqual(position(), before);
    view.doc.selection = null;
    view.doc.selectionchange();
    view.flush();
    assert.ok(view.rows().length < 16);
    assert.deepEqual(position(), before);
    view.dispose();
});

test('native scroll fallback follows the live tail and leaves a manual reader in place on append', t => {
    let follow = true;
    const pin = () => {
        if (follow) view.transcript.scrollTop = view.height() - view.transcript.clientHeight;
    };
    const view = viewport(t, { turns: turnsFor(500), onChange: pin }, false);
    pin();
    view.flush();
    view.update({ turns: turnsFor(501) });
    pin(); // ConversationView also pins on a snapshot commit.
    view.flush();
    assert.equal(view.row('u500').getBoundingClientRect().bottom, 700);
    follow = false;
    view.scroll(2000);
    const key = view.visible().dataset.turnKey;
    const offset = view.visible().getBoundingClientRect().top;
    view.update({ turns: turnsFor(502) });
    view.flush();
    assert.ok(view.row('u500') && view.row('u501'));
    assert.equal(view.visible().dataset.turnKey, key);
    assert.equal(view.visible().getBoundingClientRect().top, offset);
    view.dispose();
});

test('prepending a page keeps the old visible row after the parent height compensation', t => {
    const view = viewport(t, { turns: turnsFor(200, 40) });
    view.scroll(94);
    const before = view.height();
    view.update({ turns: turnsFor(240) });
    view.scroll(94 + view.height() - before);
    assert.equal(view.visible().dataset.turnKey, 'u40');
    assert.equal(view.visible().getBoundingClientRect().top, -94);
    view.dispose();
});
