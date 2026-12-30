'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const h = require('./helpers.cjs');
const PREFIX = 'codex-tabs.document.';

function event() {
    const callbacks = new Set();
    return { listen(fn) { callbacks.add(fn); return { dispose() { callbacks.delete(fn); } }; }, fire(value) { for (const fn of [...callbacks]) fn(value); } };
}
function harness() {
    const panels = [], timers = new Set(), store = new Map(), writes = [], closed = event(), serializers = new Map();
    let scans = 0, heavy = 0, fail = false, now = 0;
    const groups = [{ tabs: [] }];
    const tabGroups = { get all() { scans++; return groups; }, onDidChangeTabs: closed.listen };
    const v = { ViewColumn: { Active: 1 }, Uri: { joinPath: (...parts) => parts.join('/'), parse: value => { const url = new URL(value); return h.uri(url.pathname, url.search.slice(1)); } }, window: { tabGroups, showErrorMessage() {}, registerWebviewPanelSerializer(type, serializer) {
        assert.ok(!serializers.has(type), 'one serializer per native type');
        serializers.set(type, serializer);
        return {dispose() { serializers.delete(type); }};
    }, createWebviewPanel(type, title, placement, options) {
        const dispose = event(), state = event(), messages = event();
        const panel = { viewType: type, viewColumn: placement?.viewColumn, title, visible: true, active: false, options, webview: { html: '', onDidReceiveMessage: messages.listen }, onDidDispose: dispose.listen, onDidChangeViewState: state.listen,
            dispose() { if (this.dead) return; this.dead = true; dispose.fire(); host.editorPanels.delete(this); },
            reveal(viewColumn, preserveFocus) { this.revealed = {viewColumn, preserveFocus}; this.visible = true; }, mount() { messages.fire({ type: 'codex-tabs-bootstrap-mounted' }); }, retry() { messages.fire({ type: 'codex-tabs-bootstrap-retry' }); }, show(visible) { this.visible = visible; state.fire({ webviewPanel: this }); } };
        panels.push(panel);
        return panel;
    } } };
    v.workspace = { getConfiguration: () => ({ get: () => true }) };
    const { context } = h.load();
    const methods = vm.runInContext('codexTabsMethods({ns:"v",parserFn:"parse",uriFn:"uri"})', context);
    const host = vm.runInNewContext('new (class Host {' + methods + '})()', { v, require, Date: class extends Date { static now() { return now; } }, URLSearchParams, setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; }, clearTimeout(timer) { timers.delete(timer); } });
    Object.assign(host, { editorPanels: new Map(), subscriptions: [], extensionUri: '', logger: { warning() {} }, globalState: { async getStored(key) { return store.get(key); }, async update(key, value) { writes.push([key, value]); store.set(key, value); } }, isPanelAlive(panel) { return !panel.dead && this.editorPanels.has(panel); }, async resolveCustomEditor(doc, panel, token) { heavy++; host.editorPanels.set(panel, { uri: doc.uri }); if (fail) throw new Error('recoverable'); assert.equal(token.isCancellationRequested, false); } });
    return { host, panels, serializers, createPanel: v.window.createWebviewPanel, store, writes, timers, groups, closed, get scans() { return scans; }, get heavy() { return heavy; }, fail(value) { fail = value; }, advance(ms) { now += ms; }, async tick(ms) { now += ms; for (const timer of [...timers]) if (timer.ms === ms && timers.delete(timer)) timer.fn(); await Promise.resolve(); await Promise.resolve(); } };
}
const uri = n => h.uri('/Codex', 'codexOpen=' + n);
const key = n => 'codex-tabs.route.v2:' + uri(n).toString();

test('slots reuse bounded types while documents and drafts remain distinct', async () => {
    const f = harness();
    const first = uri(1), other = uri(2);
    await f.host.codexTabsOpenDocument(first, { slot: 1 });
    assert.equal(f.panels[0].viewType, PREFIX + 'slot-1');
    f.host.editorPanels.keys = () => assert.fail('opening must not scan editorPanels');
    await f.host.codexTabsOpenDocument(first, { slot: 1 });
    assert.equal(f.panels.length, 1);
    await assert.rejects(f.host.codexTabsOpenDocument(other, { slot: 1 }), /occupied/);
    assert.equal(f.panels.length, 1);
    f.panels[0].dispose();
    await f.host.codexTabsOpenDocument(other, { slot: 1 });
    assert.equal(f.panels[1].viewType, PREFIX + 'slot-1');
    assert.equal(f.panels[1].options.retainContextWhenHidden, true);
    assert.equal(f.host.codexTabsDocuments.size, 1);
    assert.equal(f.host.codexTabsPanelTypes.size, 1);
    await assert.rejects(f.host.codexTabsOpenDocument(uri(3), { slot: Number.MAX_SAFE_INTEGER + 1 }), /Invalid Codex tab slot/);
    await f.host.codexTabsOpenDocument(uri(3), {});
    assert.equal(f.panels[2].viewType, PREFIX + encodeURIComponent(uri(3).toString()));
});

test('restoring many tabs labels them immediately and only mounts stable visible panels', async () => {
    const f = harness();
    for (let n = 1; n <= 50; n++) {
        f.store.set(key(n), { path: '/local/thread-' + n, title: 'Saved ' + n });
        await f.host.codexTabsOpenDocument(uri(n), { slot: n, restore: true, preserveFocus: true });
        const panel = f.panels[n - 1];
        assert.equal(panel.title, 'Saved ' + n);
        panel.mount();
        panel.show(false);
    }
    await f.tick(100);
    assert.equal(f.heavy, 0);
    assert.equal(f.scans, 0);
    // Inactive split groups are still visible and must render.
    f.panels[3].show(true);
    await f.tick(100);
    assert.equal(f.heavy, 1);
    f.panels[3].show(false);
    f.panels[3].show(true);
    await f.tick(100);
    assert.equal(f.heavy, 1);
    // Context is retained after initialization so attachments and composer drafts survive.
    assert.equal(f.panels[3].options.retainContextWhenHidden, true);
    f.panels[4].mount();
    f.panels[4].dispose();
    await f.tick(100);
    assert.equal(f.heavy, 1);
});

test('background tabs restore only badges confirmed by the question panel', async () => {
    const f = harness();
    f.store.set(key(1), { path: '/local/a', title: 'Old', pending: true });
    f.store.set(key(2), { path: '/local/b', title: 'New', confirmedPending: true });
    for (const n of [1, 2]) await f.host.codexTabsOpenDocument(uri(n), { slot: n, restore: true });
    assert.deepEqual(f.panels.map(panel => panel.title), ['Old', '❓ New']);
    assert.equal(f.heavy, 0);
});

test('mount gate requires both bootstrap and current visibility', async () => {
    const f = harness();
    await f.host.codexTabsOpenDocument(uri(1), { slot: 1, restore: true });
    await f.tick(100);
    assert.equal(f.heavy, 0);
    f.panels[0].mount();
    f.panels[0].visible = false;
    await f.tick(100);
    assert.equal(f.heavy, 0);
    await f.host.codexTabsOpenDocument(uri(1), { slot: 1 });
    assert.equal(f.heavy, 1);
});

test('a deferred initialization failure provides retry on a fresh native panel', async () => {
    const f = harness();
    f.fail(true);
    await f.host.codexTabsOpenDocument(uri(1), { slot: 1, restore: true });
    f.panels[0].mount();
    await f.tick(100);
    await f.tick(100);
    assert.match(f.panels[0].webview.html, /Повторить/);
    f.fail(false);
    f.panels[0].retry();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(f.panels[0].dead, true);
    assert.equal(f.panels.length, 2);
    assert.equal(f.heavy, 2);
});

test('a close batch scans once and preserves the route of a reused slot', async () => {
    const f = harness();
    await f.host.codexTabsOpenDocument(uri(1), { slot: 1 });
    const old = { input: { viewType: 'mainThreadWebview-' + PREFIX + 'slot-1' } };
    f.closed.fire({ opened: [old] });
    f.store.set(key(1), { path: '/local/old' });
    f.panels[0].dispose();
    await f.host.codexTabsOpenDocument(uri(2), { slot: 1 });
    const current = { input: { viewType: 'mainThreadWebview-' + PREFIX + 'slot-1' } };
    f.groups[0].tabs = [current];
    f.closed.fire({ opened: [current], closed: [old] });
    f.store.set(key(2), { path: '/local/new' });
    for (let n = 3; n < 103; n++) f.closed.fire({ closed: [{ input: { uri: uri(n) } }] });
    assert.equal([...f.timers].filter(timer => timer.ms === 1500).length, 1);
    await f.tick(1500);
    assert.equal(f.scans, 1);
    assert.equal(f.store.get(key(1)), undefined);
    assert.equal(f.store.get(key(2)).path, '/local/new');
});

test('close cleanup recognizes legacy URIs, reopening, and shutdown', async () => {
    const f = harness();
    f.host.codexTabsWatchClosedTabs();
    const legacy = { input: { viewType: PREFIX + encodeURIComponent(uri(1).toString()) } };
    f.store.set(key(1), { path: '/local/kept' });
    f.closed.fire({ closed: [legacy] });
    f.groups[0].tabs = [{ input: { uri: uri(1) } }];
    await f.tick(1500);
    assert.equal(f.store.get(key(1)).path, '/local/kept');
    f.groups[0].tabs = [];
    f.closed.fire({ closed: [legacy] });
    for (const subscription of f.host.subscriptions) subscription.dispose();
    await f.tick(1500);
    assert.equal(f.store.get(key(1)).path, '/local/kept');
});

test('placeholder uses a nonce CSP and no local resources', async () => {
    const f = harness();
    await f.host.codexTabsOpenDocument(uri(1), { slot: 1, restore: true });
    const panel = f.panels[0];
    assert.equal(panel.options.localResourceRoots.length, 0);
    assert.match(panel.webview.html, /default-src &#39;none&#39;/);
    const nonce = /<script nonce="([^"]+)"/.exec(panel.webview.html)[1];
    assert.ok(nonce.length >= 20);
    assert.ok(panel.webview.html.includes('nonce-' + nonce));
});

test('closing while restored metadata loads cannot mount or retain a dead record', async () => {
    const f = harness();
    let release;
    f.host.globalState.getStored = () => new Promise(resolve => { release = resolve; });
    const opening = f.host.codexTabsOpenDocument(uri(1), { slot: 1, restore: true });
    f.panels[0].dispose();
    release({ path: '/local/closed', title: 'Closed' });
    assert.equal(await opening, false);
    assert.equal(f.heavy, 0);
    assert.equal(f.host.codexTabsDocuments.size, 0);
    assert.equal(f.host.codexTabsPanelTypes.size, 0);
    assert.equal(f.host.codexTabsOpening.size, 0);
});

test('late native initialization cannot retain a disposed panel', async () => {
    const f = harness();
    let release, cancellation;
    f.host.resolveCustomEditor = async (document, panel, token) => {
        cancellation = token;
        await new Promise(resolve => { release = resolve; });
        // Defensive cleanup also covers a native resolve that inserts its record after disposal.
        f.host.editorPanels.set(panel, { initialRoute: '/Codex' });
    };
    const opening = f.host.codexTabsOpenDocument(uri(1), { slot: 1 });
    f.panels[0].dispose();
    assert.equal(cancellation.isCancellationRequested, true);
    release();
    assert.equal(await opening, false);
    assert.equal(f.host.editorPanels.size, 0);
    assert.equal(f.host.codexTabsDocuments.size, 0);
});

test('close cleanup waits for pending route writes and its timer does not slide', async () => {
    const f = harness();
    await f.host.codexTabsOpenDocument(uri(1), { slot: 1 });
    let release;
    const routeWrite = new Promise(resolve => { release = () => { f.store.set(key(1), { path: '/local/last' }); resolve(); }; });
    f.host.editorPanels.get(f.panels[0]).codexTabsRouteWrite = routeWrite;
    f.panels[0].dispose();
    const firstTimer = [...f.timers].find(timer => timer.ms === 1500);
    f.closed.fire({ closed: [{ input: { uri: uri(2) } }] });
    assert.ok(f.timers.has(firstTimer), 'steady close traffic must not reset the batch deadline');
    await f.tick(1500);
    assert.equal(f.scans, 0);
    assert.equal(f.writes.length, 0);
    release();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(f.scans, 1);
    assert.equal(f.store.get(key(1)), undefined);
});

test('a late close keeps its full grace when an earlier batch expires during shutdown', async () => {
    const f = harness();
    f.host.codexTabsWatchClosedTabs();
    f.store.set(key(1), { path: '/local/first' });
    f.store.set(key(2), { path: '/local/last' });
    f.closed.fire({ closed: [{ input: { uri: uri(1) } }] });
    const oldTimer = [...f.timers][0];
    f.advance(1499);
    f.closed.fire({ closed: [{ input: { uri: uri(2) } }] });
    assert.equal(f.timers.size, 1);
    assert.ok(f.timers.has(oldTimer));
    // Run the first timer at t=1500 without advancing another 1500ms.
    f.advance(1);
    f.timers.delete(oldTimer);
    await oldTimer.fn();
    assert.equal(f.store.get(key(1)), undefined);
    assert.equal(f.store.get(key(2)).path, '/local/last');
    assert.equal([...f.timers][0].ms, 1499);
    for (const subscription of f.host.subscriptions) subscription.dispose();
    await f.tick(1499);
    assert.equal(f.store.get(key(2)).path, '/local/last');
});

test('foreground open waits for an in-flight restore of the same document', async () => {
    const f = harness();
    let release, initialized = 0;
    f.host.globalState.getStored = () => new Promise(resolve => { release = resolve; });
    f.host.resolveCustomEditor = async (_doc, panel) => {
        initialized++;
        f.host.editorPanels.set(panel, {});
        panel.webview.html = 'native renderer';
    };
    const restore = f.host.codexTabsOpenDocument(uri(7), { slot: 1, restore: true });
    const first = f.host.codexTabsOpenDocument(uri(7), { slot: 1 });
    const second = f.host.codexTabsOpenDocument(uri(7), { slot: 1 });
    assert.equal(initialized, 0);
    release({ path: '/local/seven', title: 'Seven' });
    assert.deepEqual(await Promise.all([restore, first, second]), [true, true, true]);
    assert.equal(f.panels.length, 1);
    assert.equal(initialized, 1);
    assert.equal(f.panels[0].webview.html, 'native renderer');
});

test('native serializers reuse revived panels and current workbench groups without heavy initialization', async () => {
    const f = harness();
    f.host.codexTabsRegisterDocuments([{uri:uri(1).toString(), slot:1}, {uri:uri(2).toString(), slot:2}]);
    f.host.codexTabsRegisterDocuments([{uri:uri(1).toString(), slot:1}]);
    assert.equal(f.serializers.size, 2);
    const first = f.createPanel(PREFIX + 'slot-1', 'Original', {viewColumn:3}, {retainContextWhenHidden:true});
    const second = f.createPanel(PREFIX + 'slot-2', 'Original', {viewColumn:2}, {retainContextWhenHidden:true});
    first.visible = false;
    await f.serializers.get(PREFIX + 'slot-1').deserializeWebviewPanel(first, {});
    await f.serializers.get(PREFIX + 'slot-2').deserializeWebviewPanel(second, {});
    assert.equal(f.panels.length, 2, 'revival must not create another workbench editor');
    assert.equal(f.host.codexTabsDocuments.get(uri(1).toString()).panel, first);
    assert.equal(f.host.codexTabsDocuments.get(uri(2).toString()).panel, second);
    assert.equal(first.viewColumn, 3);
    assert.equal(second.viewColumn, 2);
    assert.equal(f.heavy, 0);
    first.mount(); second.mount();
    await f.tick(100);
    assert.equal(f.heavy, 1, 'only a mounted and currently visible editor initializes');
    first.show(true);
    first.mount();
    await f.tick(100);
    assert.equal(f.heavy, 2);
    assert.equal(first.options.retainContextWhenHidden, true);
});

test('one native serializer follows slot reuse and belongs to provider subscriptions', async () => {
    const f = harness();
    await f.host.codexTabsOpenDocument(uri(1), {slot:1});
    f.panels[0].dispose();
    f.host.codexTabsRegisterDocuments([{uri:uri(2).toString(), slot:1}]);
    const revived = f.createPanel(PREFIX + 'slot-1', 'Codex', {viewColumn:2}, {retainContextWhenHidden:true});
    await f.serializers.get(PREFIX + 'slot-1').deserializeWebviewPanel(revived, {});
    assert.equal(f.host.codexTabsDocuments.get(uri(2).toString()).panel, revived);
    assert.equal(f.serializers.size, 1);
    for (const subscription of f.host.subscriptions) subscription.dispose();
    assert.equal(f.serializers.size, 0);
});

test('native reveal preserves external focus and does not initialize a hidden document', async () => {
    const f = harness();
    await f.host.codexTabsOpenDocument(uri(1), {slot:1, restore:true});
    assert.equal(await f.host.codexTabsRevealDocument(uri(1), {viewColumn:3, preserveFocus:true}), true);
    assert.deepEqual(f.panels[0].revealed, {viewColumn:3, preserveFocus:true});
    assert.equal(f.heavy, 0);
    assert.equal(await f.host.codexTabsRevealDocument(uri(2), {preserveFocus:true}), false);
});

test('native close confirmation distinguishes live moved panels and unshown serialized inputs from disposal', async () => {
    const f = harness();
    await f.host.codexTabsOpenDocument(uri(1), {slot:1, restore:true});
    f.groups[0].tabs = [];
    assert.equal(f.host.codexTabsConfirmClosed([uri(1)]).length === 1, false, 'moving does not dispose the native panel');
    f.panels[0].dispose();
    assert.equal(f.host.codexTabsConfirmClosed([uri(1)]).length === 1, true);
    f.host.codexTabsRegisterDocuments([{uri:uri(2).toString(), slot:2}]);
    f.groups[0].tabs = [{input:{viewType:'mainThreadWebview-' + PREFIX + 'slot-2'}}];
    assert.equal(f.host.codexTabsConfirmClosed([uri(2)]).length === 1, false, 'an unshown serialized input has a stable owner');
    f.groups[0].tabs = [];
    assert.equal(f.host.codexTabsConfirmClosed([uri(2)]).length === 1, true);
});

test('native batch confirmation scans multiple groups and editor panels once for 128 closed documents', async () => {
    const f = harness();
    const closed = Array.from({length:128}, (_, i) => uri('batch-' + i));
    await f.host.codexTabsOpenDocument(uri('live'), {slot:1, restore:true});
    f.host.codexTabsRegisterDocuments([{uri:uri('unshown').toString(), slot:2}]);
    f.groups.push({tabs:[{input:{viewType:'mainThreadWebview-' + PREFIX + 'slot-2'}}]}, {tabs:[]});
    let panelPasses = 0;
    const iterator = f.host.editorPanels[Symbol.iterator].bind(f.host.editorPanels);
    f.host.editorPanels[Symbol.iterator] = () => { panelPasses++; return iterator(); };
    const before = f.scans;
    const result = f.host.codexTabsConfirmClosed([...closed, uri('live'), uri('unshown')]);
    assert.deepEqual([...result], closed.map(uri => uri.toString()));
    assert.equal(f.scans - before, 1);
    assert.equal(panelPasses, 1);
});
