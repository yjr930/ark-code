import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');
const ui = 'agents/src/ui/';
const conversation = `${ui}conversation/`;
const compiled = new Map();
function load(path, modules = {}, globals = {}) {
    if (!compiled.has(path)) {
        const source = readFileSync(new URL(`../packages/${path}`, import.meta.url), 'utf8');
        const { outputText } = ts.transpileModule(source, {
            fileName: path,
            compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS }
        });
        compiled.set(path, outputText);
    }
    const exports = {};
    const run = compileFunction(compiled.get(path), ['exports', 'require', ...Object.keys(globals)], { filename: path });
    run(exports, id => modules[id] ?? {}, ...Object.values(globals));
    return exports;
}

class Events extends EventTarget {
    listeners = new Set();
    addEventListener(type, fn) { this.listeners.add(fn); super.addEventListener(type, fn); }
    removeEventListener(type, fn) { this.listeners.delete(fn); super.removeEventListener(type, fn); }
    fire(type) { this.dispatchEvent(new Event(type)); }
}

function previews() {
    const document = new Events();
    const window = new Events();
    const urls = new Set();
    const observed = new Set();
    let next = 0;
    let update;
    class IntersectionObserver {
        constructor(callback) { update = callback; }
        observe(image) { observed.add(image); }
        unobserve(image) { observed.delete(image); }
        disconnect() { assert.equal(observed.size, 0); }
    }
    const URL = {
        createObjectURL(file) {
            assert.ok(file instanceof File);
            const url = `blob:${++next}`;
            urls.add(url);
            return url;
        },
        revokeObjectURL(url) { assert.ok(urls.delete(url)); }
    };
    const { observePreview } = load(`${conversation}preview-image.tsx`, { react: React }, { document, window, URL, IntersectionObserver });
    return { document, window, urls, observed, observePreview, show(images, isIntersecting = true) {
        update(images.map(target => ({ target, isIntersecting })));
    } };
}

class Image extends Events {
    style = {};
    closest() { return null; }
    removeAttribute(name) { delete this[name]; }
}

test('IDE: cached one-shot statistics retain their page scope until a live snapshot replaces them', async () => {
    const { toAgentSnapshot } = load('agents/src/backend/agent-service/session-stream.ts');
    const cache = load(`${ui}client/session-cache.ts`, {}, { indexedDB: undefined });
    const { SessionInfoRail } = load(`${conversation}conversation-view.tsx`, {
        react: React,
        '../icons': { AgentsIcon: () => null },
        '../controls/popover-select': { PopoverSelect: () => null },
        './conversation-format': { formatNumber: String }
    });
    const render = snapshot => renderToStaticMarkup(React.createElement(SessionInfoRail, {
        snapshot, sessionInfo: { messageCount: 99 }, width: 'wide', sessionLink: 'session'
    }));
    const stats = { totalMessages: 2, tokens: { input: 12, output: 3 }, cost: 1 };
    const session = { id: 'session', messages: [], backgroundQuestions: [], stats };
    const page = toAgentSnapshot({ ...session, stats: { ...stats, scope: 'displayPage' } });
    await cache.writeCachedSession('workspace', session.id, page);
    const restored = cache.cachedSnapshotForDisplay(cache.readCachedSession('workspace', session.id).snapshot);
    assert.equal(restored.stats.scope, 'displayPage');
    const preview = render(restored);
    const live = render(toAgentSnapshot(session));
    for (const [pageLabel, liveLabel, value] of [
        ['Page messages', 'Messages', '2'], ['Page input tokens', 'Input total', '12'],
        ['Page output tokens', 'Output total', '3'], ['Page cost', 'Cost', '$1']
    ]) {
        assert.ok(preview.includes(`<dt>${pageLabel}</dt><dd>${value}</dd>`));
        assert.ok(live.includes(`<dt>${liveLabel}</dt><dd>${value}</dd>`));
    }
});

test('Web: dormant IndexedDB drafts retain files without allocating preview URLs', async () => {
    const records = [
        { key: 'w:dormant', usedAt: 1, attachments: [{ id: 'png', file: new File(['a'], 'a.png', { type: 'image/png' }), previewable: true }] },
        { key: 'w:other', usedAt: 2, attachments: [
            { id: 'jpeg', file: new Blob(['b'], { type: 'image/jpeg' }), previewable: false },
            { id: 'text', file: new File(['c'], 'c.txt', { type: 'text/plain' }), previewable: false }
        ] }
    ];
    function request(result) {
        const req = { result };
        queueMicrotask(() => req.onsuccess());
        return req;
    }
    const writes = [];
    const indexedDB = { open: () => request({
        transaction(name) {
            const tx = { objectStore: () => ({
                getAll: () => request(name === 'uiStates' ? records : []),
                index: () => ({ openCursor: () => request(null) }),
                put: record => writes.push(record)
            }) };
            queueMicrotask(() => tx.oncomplete?.());
            return tx;
        }
    }) };
    const cache = load('agents-web/src/session-cache.ts', {
        '../../agents/src/ui/conversation/attachments': load(`${conversation}attachments.ts`)
    }, { indexedDB, URL: { createObjectURL: () => assert.fail('cache allocated a preview URL') } });
    await cache.initializeSessionCache('test');
    assert.equal(cache.getSessionCacheSummary().entries, 2);
    const other = cache.getCachedSessionUiState('w:other');
    const [jpeg] = other.attachments;
    assert.ok(jpeg.file instanceof File);
    assert.equal(jpeg.file.type, 'image/jpeg');
    assert.equal(await jpeg.file.text(), 'b');
    cache.cacheSessionUiState('w:other', other);
    await cache.flushSessionCache();
    assert.deepEqual(writes[0].attachments.map(item => item.previewable), [true, false]);
    const [png] = cache.getCachedSessionUiState('w:dormant').attachments;
    assert.equal(png.file.name, 'a.png');
    assert.equal(png.preview, undefined);
    const p = previews();
    const image = new Image();
    const dispose = p.observePreview(image, png.file);
    assert.equal(p.urls.size, 0);
    p.show([image]);
    assert.ok(p.urls.has(image.src));
    dispose();
    assert.equal(p.urls.size, 0);
    assert.equal(await png.file.text(), 'a');
});

test('preview slots, pressure, visibility, removal and replacement release URLs while files remain sendable', async t => {
    const p = previews();
    const attachments = load(`${conversation}attachments.ts`, { './base64': load(`${conversation}base64.ts`) });
    const files = Array.from({ length: 100 }, () => new File(['abc'], 'draft.png', { type: 'image/png' }));
    const pending = attachments.appendAttachments([], files).attachments;
    assert.ok(pending.every((item, i) => item.file === files[i] && !item.preview));
    const images = pending.map(() => new Image());
    const dispose = images.map((image, index) => p.observePreview(image, pending[index].file));
    assert.equal(p.urls.size, 0);
    p.show(images);
    assert.equal(p.urls.size, 12);
    const first = images[0].src;
    p.show([images[0]], false);
    assert.equal(p.urls.size, 12);
    assert.ok(!p.urls.has(first));
    images.at(-1).fire('pointerenter');
    assert.ok(images.at(-1).src);
    p.window.fire('memorypressure');
    assert.equal(p.urls.size, 4);
    p.document.hidden = true;
    p.document.fire('visibilitychange');
    assert.equal(p.urls.size, 0);
    p.document.hidden = false;
    p.document.fire('visibilitychange');
    assert.equal(p.urls.size, 12);
    const old = images.at(-1).src;
    dispose.pop()();
    dispose.push(p.observePreview(images.at(-1), 'https://example.invalid/replacement.png'));
    assert.ok(!p.urls.has(old));
    p.show([images.at(-1)]);
    images.at(-1).fire('pointerenter');
    assert.equal(images.at(-1).src, 'https://example.invalid/replacement.png');
    images.at(-1).naturalWidth = images.at(-1).naturalHeight = 5000;
    images.at(-1).fire('load');
    assert.equal(images.filter(image => image.src).length, 1);
    dispose.forEach(stop => stop());
    await Promise.resolve();
    assert.equal(p.urls.size + p.observed.size + p.document.listeners.size + p.window.listeners.size, 0);
    assert.ok(images.every(image => !image.src && !image.listeners.size));
    assert.equal((await attachments.encodeAttachment(pending[0])).data, 'YWJj');
    t.diagnostic('100 draft files: 12 visible sources, 4 under pressure, 0 hidden or unmounted');
});

test('Markdown keeps only a revision key and the mounted handler set, including for large messages', () => {
    let retainedMaps = 0;
    class TrackedMap extends Map { constructor(...args) { super(...args); retainedMaps++; } }
    const { Markdown } = load(`${conversation}markdown.tsx`, {
        '@theia/core/shared/react': React,
        'react-markdown': { default: ({ children }) => React.createElement('code', null, children.length) },
        '../platform': { AgentsUiContext: React.createContext(null) },
        './markdown-streaming': { stabilizeStreamingMarkdown: value => value }
    }, { Map: TrackedMap, WeakMap: TrackedMap });
    const source = '*a* '.repeat(300000);
    const key = [];
    const runtime = { ...React, createElement(type, props, ...children) {
        if (type === 'div') key.push(props.key);
        return React.createElement(type, props, ...children);
    } };
    const second = load(`${conversation}markdown.tsx`, {
        '@theia/core/shared/react': runtime,
        'react-markdown': { default: () => null },
        '../platform': { AgentsUiContext: React.createContext(null) }
    }, { Map: TrackedMap, WeakMap: TrackedMap });
    for (let i = 0; i < 100; i++) {
        const html = renderToStaticMarkup(React.createElement(Markdown, { source, onFileOpen: () => i }));
        assert.match(html, /1200000/);
        renderToStaticMarkup(React.createElement(second.Markdown, { source }));
    }
    assert.equal(key.length, 100);
    assert.equal(new Set(key).size, 100);
    assert.ok(key.every(Number.isSafeInteger));
    assert.equal(retainedMaps, 0);
});

function fixture(web) {
    const timers = new Map();
    let id = 0;
    const window = Object.assign(new Events(), {
        requestAnimationFrame: () => ++id, cancelAnimationFrame() {},
        setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
        clearTimeout(key) { timers.delete(key); }
    });
    const requests = [];
    const input = [];
    const host = new Events();
    const info = { id: 'pane', title: 'shell', cols: 80, rows: 24, status: 'running' };
    const document = { activeElement: {}, fonts: Object.assign(new Events(), { ready: Promise.resolve() }) };
    let text = '';
    let socket;
    const snapshot = offset => ({ terminal: info, data: text.slice(offset), offset: text.length });
    const service = {
        async attachTerminal(_, offset) { requests.push(offset); return snapshot(offset); },
        async writeTerminal(_, data) { input.push(data); }
    };
    class WebSocket {
        static OPEN = 1;
        readyState = 1;
        constructor(url) {
            socket = this;
            requests.push(Number(new URL(url, 'ws://example.invalid').searchParams.get('offset')));
        }
        send(data) { input.push(JSON.parse(data).data); }
        close() { this.readyState = 3; }
    }
    class Observer { observe() {} disconnect() {} }
    const globals = { window, document, WebSocket, ResizeObserver: Observer, MutationObserver: Observer,
        getComputedStyle: () => ({ getPropertyValue: () => '' }) };
    const replay = load(`${ui}terminal/terminal-replay.ts`, {}, globals);
    const instances = new Set();
    // Use the installed xterm parser and buffers, omitting only the browser renderer.
    class Pane extends Terminal {
        open() { instances.add(this); }
        blur() {}
        focus() {}
        hasSelection() { return Boolean(this.selected); }
        dispose() { instances.delete(this); super.dispose(); }
    }
    const { TerminalClient } = load(web ? 'agents-web/src/terminal-client.ts' : `${ui}terminal/terminal-client.ts`, {
        '@xterm/xterm': { Terminal: Pane }, '@xterm/addon-fit': { FitAddon: class { activate() {} dispose() {} } },
        [web ? '../../agents/src/ui/terminal/terminal-replay' : './terminal-replay']: replay,
        [web ? './terminal-preferences' : './terminal-appearance']: { effectiveFontSize: () => 14, normalizeAppearance: value => value },
        './api': { websocketUrl: path => path }
    }, globals);
    const callbacks = { onState() {}, onInfo() {}, onNotice(message) { assert.fail(message); } };
    const client = new TerminalClient(host, web ? 'workspace' : service, info, { fontFamily: 'monospace' }, ...web ? [callbacks] : ['dark', callbacks]);
    return {
        client, input, requests, instances,
        async ready() {
            await Promise.resolve();
            if (web) socket.onmessage({ data: JSON.stringify({ type: 'ready', ...snapshot(requests.at(-1)) }) });
            await Promise.resolve();
            assert.equal(client.ready, true);
        },
        emit(data, drop = false) {
            text += data;
            if (drop) return;
            if (web) socket.onmessage({ data: JSON.stringify({ type: 'output', data, offset: text.length }) });
            else client.handleFrame({ type: 'terminal', terminalId: info.id, event: 'data', data, offset: text.length });
        },
        idle() {
            for (const [key, timer] of timers) {
                timers.delete(key);
                assert.equal(timer.ms, 30000);
                timer.fn();
            }
        },
        async drain() { await new Promise(done => client.terminal.write('', done)); },
        close() {
            client.dispose();
            assert.equal(instances.size + timers.size + host.listeners.size + window.listeners.size + document.fonts.listeners.size, 0);
        }
    };
}

test('empty frames never extend the replay or wake a renderer', () => {
    const { TerminalReplay } = load(`${ui}terminal/terminal-replay.ts`);
    const replay = new TerminalReplay(() => assert.fail('release'), () => undefined);
    for (let index = 0; index < 50000; index++) {
        assert.equal(replay.defer('', () => assert.fail('wake')), true);
    }
    assert.equal(replay.units + replay.chunks.length + replay.batch.length, 0);
});

for (const web of [false, true]) {
    const platform = web ? 'Web' : 'IDE';
    test(`${platform}: reclaim idle xterm, continue offsets while hidden, restore 5000 lines and active input`, async t => {
        const f = fixture(web);
        const { client } = f;
        client.setActive(false);
        await f.ready();
        const prefix = Array.from({ length: 6000 }, (_, i) => `${i}\r\n`).join('');
        f.emit(prefix);
        assert.equal(f.instances.size, 0);
        client.setActive(true);
        await f.drain();
        assert.equal(client.terminal.options.scrollback, 5000);
        assert.equal(client.terminal.buffer.active.baseY, 5000);
        const original = client.terminal;
        const first = original.buffer.active.getLine(0).translateToString(true);
        client.setActive(false);
        client.setActive(true);
        f.idle();
        assert.equal(original, client.terminal);
        client.setActive(false);
        f.idle();
        assert.equal(f.instances.size, 0);
        f.emit('more😀');
        f.emit('missing', true);
        client.retry();
        await f.ready();
        assert.deepEqual(f.requests, [0, prefix.length + 'more😀'.length]);
        f.emit('!\x1b[?2004h');
        assert.equal(f.instances.size, 0);
        client.setActive(true);
        assert.notEqual(original, client.terminal);
        await client.pasteText('cmd');
        await f.drain();
        assert.deepEqual(f.input, ['\x1b[200~cmd\x1b[201~']);
        const buffer = client.terminal.buffer.active;
        assert.equal(buffer.getLine(0).translateToString(true), first);
        assert.equal(buffer.getLine(buffer.length - 1).translateToString(true), 'more😀missing!');
        t.diagnostic(`xterm scrollback=${buffer.baseY}, first retained line=${first}, reconnect offset=${f.requests[1]}`);
        f.close();
    });

    test(`${platform}: Ctrl+Shift+K during wake clears queued history before subsequent live output`, async () => {
        const f = fixture(web);
        const { client } = f;
        client.setActive(true);
        await f.ready();
        f.emit('previous history\r\nprompt>');
        await f.drain();
        client.setActive(false);
        f.idle();
        assert.equal(f.instances.size, 0);
        f.emit('background\r\nnew>');
        client.setActive(true);
        assert.equal(client.replay.pending, true);
        // The live frame queued before Clear must be included, even while replay is parsing.
        f.emit('before\r\ncurrent>');
        const pane = client.terminal;
        const write = pane.write.bind(pane);
        let markers = 0;
        pane.write = (data, done) => {
            if (data === '') markers++;
            write(data, done);
        };
        const shortcut = { type: 'keydown', ctrlKey: true, shiftKey: true, key: 'K', code: 'KeyK', preventDefault() {} };
        for (let i = 0; i < 100; i++) assert.equal(client.handleKey(shortcut), false);
        assert.equal(markers, 1);
        assert.equal(client.replay.units, 0);
        f.emit('after\r\n');
        f.emit('tail');
        await f.drain();
        const lines = () => {
            const buffer = client.terminal.buffer.active;
            return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true)).filter(Boolean);
        };
        assert.deepEqual(lines(), ['current>after', 'tail']);
        client.setActive(false);
        f.idle();
        f.emit('!');
        client.setActive(true);
        await f.drain();
        assert.deepEqual(lines(), ['current>after', 'tail!']);
        client.clear();
        f.emit('again\r\nlast>');
        client.clear();
        f.emit('end');
        await f.drain();
        assert.deepEqual(lines(), ['last>end']);
        client.clear();
        f.close();
        await new Promise(done => write('', done));
        assert.equal(f.instances.size, 0);
    });

    test(`${platform}: selection and alternate screen pin state; queries wake once and never replay`, async () => {
        const f = fixture(web);
        f.client.setActive(true);
        await f.ready();
        f.emit('prompt');
        await f.drain();
        f.client.terminal.selected = true;
        f.client.setActive(false);
        f.idle();
        assert.equal(f.instances.size, 1);
        f.client.terminal.selected = false;
        f.client.setActive(true);
        f.client.setActive(false);
        f.idle();
        assert.equal(f.instances.size, 0);
        f.emit('\x1b[6n');
        assert.equal(f.instances.size, 1);
        await f.drain();
        assert.deepEqual(f.input, ['\x1b[1;7R']);
        f.emit('\x1b[?1049h');
        await f.drain();
        f.client.setActive(true);
        const same = f.client.terminal;
        f.client.setActive(false);
        f.idle();
        assert.equal(f.instances.size, 1);
        assert.equal(f.client.terminal, same);
        assert.equal(same.buffer.active.type, 'alternate');
        assert.equal(f.input.length, 1);
        f.close();
    });

    test(`${platform}: replay overflow wakes rather than truncating existing output`, async () => {
        const f = fixture(web);
        await f.ready();
        f.emit('x'.repeat(1024 * 1024));
        assert.equal(f.instances.size, 0);
        f.emit('!');
        assert.equal(f.instances.size, 1);
        assert.equal(f.client.replay.units, 0);
        await f.drain();
        const buffer = f.client.terminal.buffer.active;
        assert.equal(buffer.baseY, 5000);
        assert.match(buffer.getLine(buffer.length - 1).translateToString(true), /x!$/);
        f.close();
    });
}
