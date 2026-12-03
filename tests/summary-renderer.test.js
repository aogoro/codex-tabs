'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('./helpers.cjs');

function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

// Model the native metadata continuation as well as the older bundle's close
// handler after summary loading. Execute the real patch output, not a copied resolver.
const metadataHost = h.host
    .replace('let a=null,c=i.conversationId;', 'let l,a=null,c=i.conversationId;')
    .replace('let l=s.preview;', 'l=s.preview;')
    .replace('catch{}a!=null&&', 'catch{}this.recordMetadata(r,{label:l??void 0}),a!=null&&');

function fixture(t, { native = false, synthetic = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-summary-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [file, text] of Object.entries({
        'host.js': synthetic ? metadataHost : h.host,
        'route-scope-a.js': h.route,
        'document-title-a.js': h.documentTitle,
        'use-navigate-to-local-conversation-a.js': h.hook,
    })) fs.writeFileSync(path.join(dir, file), text);
    const report = { skipped: [] };
    h.load().api.helpers.patchTabTitles(dir, path.join(dir, 'host.js'), h.ids, report);
    assert.deepEqual(report.skipped, []);
    const { instance: host, store } = h.runHost(fs.readFileSync(path.join(dir, 'host.js'), 'utf8'));
    const document = { uri: native ? h.uri('/local/first') : h.uri('/Codex', 'codexOpen=restored') };
    const panel = { webview: {} };
    const key = 'codex-tabs.route.v2:' + document.uri.toString();
    if (!native) store.set(key, { path: '/local/first', title: 'Saved title' });
    const summary = deferred(), renderer = deferred(), requests = [], metadata = [], lifecycle = [], warnings = [];
    host.codexMcpConnection.request = (method, params) => { requests.push([method, { ...params }]); return summary.promise; };
    host.initializeWebview = () => { lifecycle.push('renderer'); panel.webview.html = 'native renderer'; return renderer.promise; };
    host.registerOnDidDisposeForWebviewPanel = target => {
        lifecycle.push('dispose-handler');
        target.dispose = () => host.editorPanels.delete(target);
    };
    host.recordMetadata = (target, value) => metadata.push({ panel: target, ...value });
    host.logger.warning = (...args) => warnings.push(args);
    return { host, panel, document, key, store, summary, renderer, requests, metadata, lifecycle, warnings,
        async settle(value = { result: { thread: { name: 'Summary title' } } }) {
            summary.resolve(value);
            await new Promise(setImmediate);
            await host.editorPanels.get(panel)?.codexTabsRouteWrite;
        } };
}

for (const synthetic of [false, true]) {
    test(`restored renderer starts and resolver completes before summary (${synthetic ? 'metadata continuation' : 'stock fixture'})`, async t => {
        const f = fixture(t, { synthetic });
        let resolved = false;
        const opening = f.host.resolveCustomEditor(f.document, f.panel, {}).then(() => { resolved = true; });
        await new Promise(setImmediate);
        assert.equal(resolved, true, 'summary and renderer completion must not block opening');
        assert.deepEqual(f.lifecycle, ['dispose-handler', 'renderer']);
        assert.equal(f.panel.webview.html, 'native renderer');
        assert.equal(f.panel.title, 'Saved title');
        assert.deepEqual(f.requests, [['thread/read', { threadId: 'first', includeTurns: false }]]);
        await f.settle();
        await opening;
        assert.equal(f.panel.title, 'Summary title');
        assert.equal(f.store.get(f.key).title, 'Summary title');
        assert.equal(f.metadata.length, synthetic ? 1 : 0);
        assert.equal(f.warnings.length, 0);
        f.renderer.resolve();
    });
}

test('closing a restored panel drops late summary metadata without restarting its renderer', async t => {
    const f = fixture(t);
    await f.host.resolveCustomEditor(f.document, f.panel, {});
    f.panel.dispose();
    await f.settle();
    assert.equal(f.host.editorPanels.has(f.panel), false);
    assert.equal(f.panel.title, 'Saved title');
    assert.equal(f.metadata.length, 0);
    assert.equal(f.store.get(f.key).title, 'Saved title');
    assert.deepEqual(f.lifecycle, ['dispose-handler', 'renderer']);
    assert.equal(f.warnings.length, 0);
});

test('changing conversations drops the previous restored summary and metadata', async t => {
    const f = fixture(t);
    await f.host.resolveCustomEditor(f.document, f.panel, {});
    // A remote destination needs no second local summary request.
    await f.host.codexTabsSetRoute(f.panel, '/local/second?hostId=remote', 'second', 'remote');
    await f.settle();
    assert.equal(f.panel.title, 'Conversation');
    assert.equal(f.metadata.length, 0);
    assert.equal(f.store.get(f.key).path, '/local/second?hostId=remote');
    assert.equal(f.store.get(f.key).conversationId, 'second');
    assert.equal(f.store.get(f.key).title, undefined);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.lifecycle, ['dispose-handler', 'renderer']);
});

test('a rename during restore remains the panel, stored and metadata label after late summary', async t => {
    const f = fixture(t);
    await f.host.resolveCustomEditor(f.document, f.panel, {});
    f.host.codexTabsNameUpdated('thread/name/updated', { threadId: 'first', threadName: 'Renamed title' }, 'local');
    await f.settle();
    assert.equal(f.panel.title, 'Renamed title');
    assert.equal(f.store.get(f.key).title, 'Renamed title');
    assert.deepEqual(f.metadata, [{ panel: f.panel, label: 'Renamed title' }]);
    assert.deepEqual(f.lifecycle, ['dispose-handler', 'renderer']);
});

test('failed summary leaves the restored renderer and saved title available', async t => {
    const f = fixture(t);
    await f.host.resolveCustomEditor(f.document, f.panel, {});
    f.summary.reject(new Error('summary unavailable'));
    await new Promise(setImmediate);
    assert.equal(f.panel.webview.html, 'native renderer');
    assert.equal(f.panel.title, 'Saved title');
    assert.deepEqual(f.lifecycle, ['dispose-handler', 'renderer']);
    assert.deepEqual(f.metadata, [{ panel: f.panel, label: 'Saved title' }]);
});

test('ordinary native conversation panels retain summary-before-renderer initialization', async t => {
    const f = fixture(t, { native: true });
    let resolved = false;
    const opening = f.host.resolveCustomEditor(f.document, f.panel, {}).then(() => { resolved = true; });
    await new Promise(setImmediate);
    assert.equal(resolved, false);
    assert.deepEqual(f.lifecycle, []);
    assert.equal(f.panel.webview.html, undefined);
    await f.settle();
    await opening;
    assert.equal(resolved, true);
    assert.equal(f.panel.title, 'Summary title');
    assert.equal(f.panel.webview.html, 'native renderer');
    assert.deepEqual(f.lifecycle, ['dispose-handler', 'renderer']);
    assert.deepEqual(f.metadata, [{ panel: f.panel, label: 'Summary title' }]);
});

test('five restored panels share one pending local metadata read with route title refresh', async t => {
    const f = fixture(t);
    const panels = Array.from({ length: 5 }, () => ({ webview: {} }));
    await Promise.all(panels.map((panel, i) => {
        const document = { uri: h.uri('/Codex', 'codexOpen=restore-' + i) };
        f.store.set('codex-tabs.route.v2:' + document.uri.toString(), { path: '/local/first' });
        return f.host.resolveCustomEditor(document, panel, {});
    }));
    const title = f.host.codexTabsRefreshTitle(panels[0], f.host.editorPanels.get(panels[0]), 'first', 'local');
    assert.deepEqual(f.requests, [['thread/read', { threadId: 'first', includeTurns: false }]]);
    panels[1].dispose();
    await f.settle();
    await title;
    for (const panel of panels.filter(p => p !== panels[1])) assert.equal(panel.title, 'Summary title');
    await f.host.codexTabsReadLocalSummary('first');
    assert.equal(f.requests.length, 2);
});

test('metadata reads isolate threads and connections and retry after rejection or rename', async t => {
    const { host } = fixture(t);
    const calls = [];
    const request = () => {
        const pending = deferred();
        calls.push(pending);
        return pending.promise;
    };
    host.codexMcpConnection.request = request;
    const a = host.codexTabsReadLocalSummary('first'), b = host.codexTabsReadLocalSummary('second');
    assert.notEqual(a, b);
    host.codexTabsNameUpdated('thread/name/updated', { threadId: 'first', threadName: 'Renamed' }, 'local');
    const renamed = host.codexTabsReadLocalSummary('first');
    calls[0].resolve({});
    await a;
    assert.equal(host.codexTabsReadLocalSummary('first'), renamed);
    calls[1].reject(new Error('offline'));
    await assert.rejects(b, /offline/);
    const retry = host.codexTabsReadLocalSummary('second');
    host.codexMcpConnection = { request };
    const reconnected = host.codexTabsReadLocalSummary('second');
    assert.notEqual(reconnected, retry);
    assert.equal(calls.length, 5);
    for (const call of calls.slice(2)) call.resolve({});
    await Promise.all([renamed, retry, reconnected]);
});
