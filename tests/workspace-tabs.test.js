'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const h = require('./helpers.cjs');
const { createWorkspaceTabs, WORKSPACE_TABS_KEY, isOwnedUri, PANEL_PREFIX, OPEN_PANEL, tabUri, validEntries } = require('../lib/workspace-tabs');
const { createPanelSlots } = require('../lib/panel-slots');

function state(initial = {}) {
    const values = new Map(Object.entries(initial)), updates = [];
    return {
        updates,
        get: (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
        update: async (key, value) => { updates.push({ key, value: structuredClone(value) }); values.set(key, structuredClone(value)); },
    };
}

function parseUri(text) {
    const url = new URL(text);
    return fixtureUri(decodeURIComponent(url.pathname), decodeURIComponent(url.search.slice(1)))
        .with({ scheme: url.protocol.slice(0, -1), authority: url.host });
}

function fixtureUri(pathname, query) {
    return h.uri(pathname, query).with({
        toString() { return `${this.scheme}://${this.authority}${this.path}?${encodeURIComponent(this.query)}`; },
    });
}

function owned(id) { return fixtureUri('/Codex', `codexOpen=${id}`); }
function tab(uri, viewType) {
    if (viewType || !isOwnedUri(uri)) return { input: { uri, viewType: viewType || 'chatgpt.conversationEditor' } };
    return { input: { viewType: 'mainThreadWebview-' + PANEL_PREFIX + encodeURIComponent(uri.toString()) } };
}
function panelUri(tab) {
    return tab.input.uri || parseUri(decodeURIComponent(tab.input.viewType.split(PANEL_PREFIX)[1]));
}
function snapshot(tabs) { return { version: 1, tabs: tabs.map(([uri, viewColumn]) => ({ uri: uri.toString(), viewColumn })) }; }

// Each fixture is a fresh VS Code process surface. Only the Memento is shared
// across restarts; tab objects, listeners and commands are never reused.
function processFixture(t, workspaceState, groups = [], options = {}) {
    const tabListeners = new Set(), groupListeners = new Set(), calls = [], errors = [];
    const metrics = { parses: 0 };
    const tabGroups = {
        all: groups,
        async close(closed) {
            const group = groups.find(g => g.tabs.includes(closed));
            if (!group) return false;
            group.tabs.splice(group.tabs.indexOf(closed), 1);
            for (const listener of tabListeners) listener({ opened: [], closed: [closed], changed: [] });
            return true;
        },
        onDidChangeTabs(fn) { tabListeners.add(fn); return { dispose: () => tabListeners.delete(fn) }; },
        onDidChangeTabGroups(fn) { groupListeners.add(fn); return { dispose: () => groupListeners.delete(fn) }; },
    };
    let failing = options.fail;
    const vscode = {
        Uri: { parse: text => { metrics.parses++; return parseUri(text); } }, ViewColumn: { Active: -1 }, window: { tabGroups },
        commands: { executeCommand: async (...args) => {
            if (args[0] === 'codexTabs.drafts') return [];
            if (args[0] === 'codexTabs.registerDocuments' || args[0] === 'codexTabs.revealDocument') return true;
            calls.push(args);
            if (failing) throw new Error('injected openWith failure');
            if (options.delayVisible) return true;
            const [, uri, openOptions] = args;
            let group = tabGroups.all.find(item => item.viewColumn === openOptions.viewColumn);
            if (!group) tabGroups.all.push(group = { viewColumn: openOptions.viewColumn, tabs: [] });
            let type = PANEL_PREFIX + encodeURIComponent(uri.toString());
            if (options.slotPanels) {
                type = [...options.slotTypes].find(([, key]) => key === uri.toString())?.[0]
                    ?? PANEL_PREFIX + 'slot-' + (options.slotTypes.size + 1);
                options.slotTypes.set(type, uri.toString());
            }
            const opened = { input: { viewType: 'mainThreadWebview-' + type }, group };
            if (options.realTabs) opened.isActive = false;
            group.tabs.push(opened);
            for (const listener of tabListeners) listener({ opened: [opened], closed: [], changed: [] });
            return true;
        } },
    };
    const controller = createWorkspaceTabs(vscode, workspaceState, { initialState: options.initialState, onError: error => errors.push(error), closeDelayMs: 1500, beforeRestore: options.beforeRestore,
        slotTypes: options.slotTypes, openPanel: options.openPanel, releaseSlot: options.releaseSlot, revealPanel: options.revealPanel, onClosed: options.onClosed, confirmClosed: options.confirmClosed });
    t.after(() => controller.dispose());
    return {
        controller, calls, errors, vscode, metrics,
        setFailing: value => { failing = value; },
        event(event) { for (const listener of tabListeners) listener({ opened: [], closed: [], changed: [], ...event }); },
        groupEvent(event = {}) { for (const listener of groupListeners) listener(event); },
    };
}

function nativeInstallation(t, details = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-workspace-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [file, content] of Object.entries({
        'package.json': JSON.stringify({ version: 'test-1' }),
        'out/extension.js': h.host,
        'webview/assets/route-scope-a.js': h.nativeRoute,
        'webview/assets/app-main-a.js': h.nativeTable,
        'webview/assets/document-title-a.js': h.documentTitle,
        'webview/assets/use-navigate-to-local-conversation-a.js': h.hook,
    })) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), content);
    }
    h.load().api.patchCodex(dir);
    const code = fs.readFileSync(path.join(dir, 'out/extension.js'), 'utf8');
    return details ? { code, dir } : code;
}

function nativeProcess(code, savedRoutes) {
    const host = h.runHost(code);
    host.instance.globalState = {
        getStored: async key => savedRoutes.get(key),
        update: async (key, value) => savedRoutes.set(key, structuredClone(value)),
    };
    return host.instance;
}

test('a new host reopens both saved native documents with separate persisted routes', async t => {
    const code = nativeInstallation(t), routes = new Map(), workspace = state();
    const uris = [owned('first'), owned('second')];
    const firstHost = nativeProcess(code, routes);
    for (const [index, uri] of uris.entries()) {
        const panel = { webview: {} };
        await firstHost.resolveCustomEditor({ uri }, panel, {});
        await firstHost.codexTabsSetRoute(panel, `/local/thread-${index}?view=${index}`, `thread-${index}`, 'local');
    }
    const first = processFixture(t, workspace, uris.map((uri, index) => ({ viewColumn: index + 1, tabs: [tab(uri)] })));
    await first.controller.ready;
    await first.controller.flush();
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[uris[0], 1], [uris[1], 2]]));
    first.controller.dispose();

    const second = processFixture(t, workspace);
    await second.controller.ready;
    assert.equal(second.calls.length, 2);
    const secondHost = nativeProcess(code, routes);
    assert.notEqual(firstHost, secondHost);
    for (const [index, call] of second.calls.entries()) {
        assert.equal(call[0], OPEN_PANEL);
        assert.equal(call[1].toString(), uris[index].toString());
        assert.equal(call[2].viewColumn, index + 1);
        assert.equal(call[2].preserveFocus, true);
        const panel = { webview: {} };
        await secondHost.resolveCustomEditor({ uri: call[1] }, panel, {});
        assert.equal(secondHost.editorPanels.get(panel).initialRoute, `/local/thread-${index}?view=${index}`);
        assert.equal(panel.title, `Name thread-${index}`);
    }
});

test('partial native restore reopens only the missing URI including pending text placeholders', async t => {
    const a = owned('a'), b = owned('b');
    const workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[a, 1], [b, 2]]) });
    const existing = { input: { uri: a } }; // Native restore may still show a text placeholder.
    const process = processFixture(t, workspace, [{ viewColumn: 1, tabs: [existing] }]);
    await process.controller.ready;
    assert.deepEqual(process.calls.map(call => call[1].toString()), [b.toString()]);
    await process.controller.flush();
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[a, 1], [b, 2]]));
});

for (const closeAll of [false, true]) {
    test(`intentional close of ${closeAll ? 'all tabs' : 'one tab'} survives another process`, async t => {
        const a = owned('a'), b = owned('b'), groups = [{ viewColumn: 1, tabs: [tab(a), tab(b)] }];
        const workspace = state(), first = processFixture(t, workspace, groups);
        await first.controller.ready;
        await first.controller.flush();
        const closed = groups[0].tabs.splice(0, closeAll ? 2 : 1);
        first.event({ closed });
        await first.controller.flush();
        first.controller.dispose();
        const second = processFixture(t, workspace);
        await second.controller.ready;
        assert.deepEqual(second.calls.map(call => call[1].toString()), closeAll ? [] : [b.toString()]);
    });
}

test('host teardown with open editors preserves the last durable snapshot', async t => {
    const a = owned('a'), b = owned('b'), workspace = state();
    const groups = [{ viewColumn: 2, tabs: [tab(a), tab(b)] }];
    const first = processFixture(t, workspace, groups);
    await first.controller.ready;
    await first.controller.flush();
    // Extension-host teardown disposes webviews, not workbench editors.
    first.controller.dispose();
    const second = processFixture(t, workspace);
    await second.controller.ready;
    assert.deepEqual(second.calls.map(call => call[1].toString()), [a.toString(), b.toString()]);
});

test('rapid close and reopen and a column move retain the latest tab placement', async t => {
    const a = owned('a'), workspace = state(), firstTab = tab(a);
    const groups = [{ viewColumn: 1, tabs: [firstTab] }];
    const process = processFixture(t, workspace, groups);
    await process.controller.ready;
    groups[0].tabs = [];
    process.event({ closed: [firstTab] });
    const reopened = tab(a);
    groups.push({ viewColumn: 3, tabs: [reopened] });
    process.event({ opened: [reopened] });
    process.groupEvent({ changed: [groups[1]] });
    await process.controller.flush();
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[a, 3]]));
});

test('a different workspace cannot resurrect tabs from another workspace', async t => {
    const a = owned('a'), firstWorkspace = state(), secondWorkspace = state();
    const first = processFixture(t, firstWorkspace, [{ viewColumn: 1, tabs: [tab(a)] }]);
    await first.controller.ready;
    await first.controller.flush();
    const second = processFixture(t, secondWorkspace);
    await second.controller.ready;
    assert.deepEqual(second.calls, []);
    assert.deepEqual(firstWorkspace.get(WORKSPACE_TABS_KEY), snapshot([[a, 1]]));
});

test('foreign native, Bro and Claude tabs are not persisted or reopened', async t => {
    const own = owned('owned');
    const foreign = [h.uri('/local/native'), h.uri('/Codex'), owned('other-editor'),
        h.uri('/Codex', 'codexOpen=bro').with({ scheme: 'bro' }),
        h.uri('/Codex', 'codexOpen=claude').with({ scheme: 'claude-code' })];
    const workspace = state(), process = processFixture(t, workspace, [{ viewColumn: 1,
        tabs: [tab(own), ...foreign.map((uri, index) => tab(uri, index === 2 ? 'foreign.editor' : 'chatgpt.conversationEditor'))] }]);
    await process.controller.ready;
    await process.controller.flush();
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[own, 1]]));
    process.controller.dispose();
    const restarted = processFixture(t, workspace);
    await restarted.controller.ready;
    assert.deepEqual(restarted.calls.map(call => call[1].toString()), [own.toString()]);
});

test('an older install without a workspace snapshot cannot reconstruct lost document identities from route keys', async t => {
    const workspace = state({ 'codex-tabs.route.v2:old-document': { path: '/local/old-thread' } });
    const empty = processFixture(t, workspace);
    await empty.controller.ready;
    assert.deepEqual(empty.calls, []);
    // Migration can begin only when a surviving owned document is observable.
    empty.controller.dispose();
    const survivor = owned('survivor');
    const upgraded = processFixture(t, workspace, [{ viewColumn: 2, tabs: [tab(survivor)] }]);
    await upgraded.controller.ready;
    await upgraded.controller.flush();
    upgraded.controller.dispose();
    const restarted = processFixture(t, workspace);
    await restarted.controller.ready;
    assert.deepEqual(restarted.calls.map(call => call[1].toString()), [survivor.toString()]);
});

test('an openWith failure keeps missing documents durable for a later process retry', async t => {
    const a = owned('a'), workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[a, 2]]) });
    const failed = processFixture(t, workspace, [], { fail: true });
    await failed.controller.ready;
    await failed.controller.flush();
    assert.equal(failed.calls.length, 1);
    assert.ok(failed.errors.length > 0);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[a, 2]]));
    failed.controller.dispose();
    const retry = processFixture(t, workspace);
    await retry.controller.ready;
    assert.deepEqual(retry.calls.map(call => call[1].toString()), [a.toString()]);
});

test('ownership requires the dedicated Codex home URI with a nonempty identity', () => {
    assert.equal(isOwnedUri(owned('a')), true);
    for (const uri of [h.uri('/Codex'), h.uri('/Codex', 'codexOpen='), h.uri('/local/id', 'codexOpen=a'), owned('a').with({ authority: 'foreign' }), owned('a').with({ scheme: 'file' })]) {
        assert.equal(isOwnedUri(uri), false, uri.toString());
    }
});


test('first-upgrade seed imports only validated owned documents and cannot override later closes', async t => {
    const a = owned('seed');
    const initialState = snapshot([[a, 2]]);
    initialState.tabs.push(
        { uri: 'file:///Codex?codexOpen=foreign', viewColumn: 1 },
        { uri: 'openai-codex://foreign/Codex?codexOpen=foreign', viewColumn: 1 },
        { uri: 'openai-codex://route/local/foreign?codexOpen=foreign', viewColumn: 1 },
        { uri: 'openai-codex://route/Codex?codexOpen=', viewColumn: 1 },
        { uri: 'not a URI', viewColumn: 1 },
        { uri: owned('invalid-column').toString(), viewColumn: 0 },
    );
    const workspace = state(), first = processFixture(t, workspace, [], { initialState });
    await first.controller.ready;
    assert.deepEqual(first.calls.map(call => call[1].toString()), [a.toString()]);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[a, 2]]));
    const closed = first.vscode.window.tabGroups.all[0].tabs.splice(0);
    first.event({ closed });
    await first.controller.flush();
    first.controller.dispose();
    const second = processFixture(t, workspace, [], { initialState });
    await second.controller.ready;
    assert.deepEqual(second.calls, []);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([]));
});

test('malformed persisted inventory cannot cause foreign editor commands', async t => {
    const invalid = { version: 1, tabs: [
        null,
        { uri: 'https://example.test/Codex?codexOpen=a', viewColumn: 1 },
        { uri: owned('a').toString(), viewColumn: '1' },
        { uri: owned('b').toString(), viewColumn: 1.5 },
    ] };
    const process = processFixture(t, state({ [WORKSPACE_TABS_KEY]: invalid }));
    await process.controller.ready;
    assert.deepEqual(process.calls, []);
});

function nativeCloseFixture(t) {
    const host = h.runHost(nativeInstallation(t)), timers = new Map();
    let now = 0;
    host.context.Date = class extends Date { static now() { return now; } };
    host.context.v.Uri.parse = parseUri;
    host.context.setTimeout = (callback, ms) => { const timer = { callback, ms }; timers.set(timer, timer); return timer; };
    host.context.clearTimeout = timer => timers.delete(timer);
    host.instance.codexTabsWatchClosedTabs();
    return { ...host, timers, advance: ms => { now += ms; }, close: uri => host.closed[0]({ closed: [tab(uri)] }) };
}

test('native route cleanup is cancelled during host teardown', async t => {
    const host = nativeCloseFixture(t), uri = owned('teardown'), key = 'codex-tabs.route.v2:' + uri.toString();
    await host.instance.globalState.update(key, { path: '/local/retained' });
    host.close(uri);
    assert.equal(host.timers.size, 1);
    assert.equal([...host.timers.keys()][0].ms, 1500);
    for (const subscription of host.instance.subscriptions) subscription.dispose();
    assert.equal(host.timers.size, 0);
    assert.equal(host.store.get(key).path, '/local/retained');
});

test('native route cleanup clears an intentional close but protects a rapidly reopened URI', async t => {
    const host = nativeCloseFixture(t), closed = owned('closed'), reopened = owned('reopened');
    for (const uri of [closed, reopened]) {
        await host.instance.globalState.update('codex-tabs.route.v2:' + uri.toString(), { path: '/local/retained' });
        host.close(uri);
    }
    host.context.v.window.tabGroups.all = [{ tabs: [tab(reopened)] }];
    host.advance(1500);
    await Promise.all([...host.timers.keys()].map(timer => timer.callback()));
    assert.equal(host.store.get('codex-tabs.route.v2:' + closed.toString()), undefined);
    assert.equal(host.store.get('codex-tabs.route.v2:' + reopened.toString()).path, '/local/retained');
});

test('native route cleanup ignores foreign Codex documents', async t => {
    const host = nativeCloseFixture(t), uri = h.uri('/local/native'), key = 'codex-tabs.route.v2:' + uri.toString();
    await host.instance.globalState.update(key, { path: '/local/native' });
    host.close(uri);
    assert.equal(host.timers.size, 0);
    assert.equal(host.store.get(key).path, '/local/native');
});

test('extension activation wires workspace recovery after a safe patch gate', async t => {
    const installation = nativeInstallation(t, true);
    fs.utimesSync(path.join(installation.dir, 'out/extension.js'), new Date(0), new Date(0));
    const a = owned('activation'), workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[a, 2]]) });
    const process = processFixture(t, workspace, [{viewColumn:1, tabs:[]}]);
    process.controller.dispose();
    const disposable = () => ({ dispose() {} });
    Object.assign(process.vscode, {
        Disposable: class { constructor(dispose) { this.dispose = dispose; } },
        extensions: { getExtension: () => ({ extensionPath: installation.dir, packageJSON: { version: 'test-1' } }), onDidChange: disposable },
    });
    process.vscode.commands.registerCommand = disposable;
    Object.assign(process.vscode.window, { onDidChangeWindowState: disposable, showErrorMessage() {}, showWarningMessage: async () => undefined, showInformationMessage: async () => undefined });
    const loaded = h.load(process.vscode, { requireOverrides: { fs: { ...fs, watch: fixtureWatch } }, setTimeout: callback => { queueMicrotask(callback); return {}; }, clearTimeout() {}, console: { error() {}, warn() {}, log() {} } });
    t.after(() => loaded.api.deactivate());
    loaded.api.activate({ workspaceState: workspace, subscriptions: [] });
    await recoveryReady(loaded);
    assert.deepEqual(process.calls.map(call => call[1].toString()), [a.toString()]);
    await loaded.api.deactivate();
});

test('restore awaits the host patch gate before opening saved documents', async t => {
    const uri = owned('gated'), workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[uri, 1]]) });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const process = processFixture(t, workspace, [], { beforeRestore: () => gate });
    await new Promise(setImmediate);
    assert.deepEqual(process.calls, []);
    release(true);
    await process.controller.ready;
    assert.deepEqual(process.calls.map(call => call[1].toString()), [uri.toString()]);
});

for (const throwing of [false, true]) {
    test(`a ${throwing ? 'throwing' : 'false'} patch gate preserves missing inventory without opening`, async t => {
        const uri = owned('blocked'), workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[uri, 1]]) });
        const process = processFixture(t, workspace, [], { beforeRestore: async () => {
            if (throwing) throw new Error('injected gate failure');
            return false;
        } });
        await process.controller.ready;
        await process.controller.flush();
        assert.deepEqual(process.calls, []);
        assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[uri, 1]]));
        if (throwing) assert.equal(process.errors.length, 1);
    });
}

test('already restored documents do not need a patch gate', async t => {
    const uri = owned('present'), workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[uri, 1]]) });
    const process = processFixture(t, workspace, [{ viewColumn: 1, tabs: [tab(uri)] }], {
        beforeRestore: () => assert.fail('nothing is missing; gate must not run'),
    });
    await process.controller.ready;
    assert.deepEqual(process.calls, []);
    assert.deepEqual(process.errors, []);
});

test('unrelated tab and group events do not rewrite an unchanged snapshot', async t => {
    const uri = owned('stable'), workspace = state();
    const process = processFixture(t, workspace, [{ viewColumn: 1, tabs: [tab(uri)] }]);
    await process.controller.ready;
    await process.controller.flush();
    const updates = workspace.updates.length;
    process.event({ opened: [tab(h.uri('/local/foreign'))] });
    process.event({ changed: [tab(uri)] });
    process.groupEvent({ changed: [] });
    await process.controller.flush();
    assert.equal(workspace.updates.length, updates);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[uri, 1]]));
});

test('a document closed while startup is pending stays closed after the gate opens', async t => {
    const missing = owned('missing'), closing = owned('closing');
    const workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[missing, 1], [closing, 1]]) });
    const group = { viewColumn: 1, tabs: [tab(closing)] };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const current = processFixture(t, workspace, [group], { beforeRestore: () => gate });
    await new Promise(setImmediate);
    current.event({ closed: group.tabs.splice(0) });
    await current.controller.flush();
    release(true);
    await current.controller.ready;
    assert.deepEqual(current.calls.map(call => call[1].toString()), [missing.toString()]);
});

test('every restored document keeps its own last conversation at different tab counts', async t => {
    const code = nativeInstallation(t);
    for (const count of [1, 2, 10, 32, 128, 256]) {
        await t.test(String(count) + ' tabs', async t => {
            const workspace = state(), routes = new Map(), host = nativeProcess(code, routes);
            const documents = new Map();
            const groups = Array.from({ length: Math.min(count, 12) }, (_, i) => ({ viewColumn: i + 1, tabs: [] }));
            for (let i = 0; i < count; i++) {
                const uri = owned('scale-' + i);
                const group = groups[i % groups.length];
                const panel = { webview: {} };
                group.tabs.push(tab(uri));
                documents.set(uri.toString(), { uri, panel, group: group.viewColumn, id: 'final-' + i });
            }
            const first = processFixture(t, workspace, groups);
            await first.controller.ready;
            await Promise.all([...documents.values()].map(async ({ uri, panel, id }) => {
                await host.resolveCustomEditor({ uri }, panel, {});
                const navigate = path => host.handleMessage(panel.webview, { type: 'codex-tabs-route-changed', path });
                // All tabs start at the same conversation. Switch again while
                // the first per-document write is still in flight.
                await Promise.all([navigate('/local/shared'), navigate('/local/' + id + '?hostId=local')]);
            }));
            await first.controller.dispose();

            // Only persisted JSON travels to the next extension host.
            const saved = JSON.parse(JSON.stringify(workspace.get(WORKSPACE_TABS_KEY)));
            const storedRoutes = JSON.parse(JSON.stringify([...routes]));
            assert.equal(saved.tabs.length, count);
            for (const nativeRestore of ['none', 'partial', 'all']) {
                const nextState = state({ [WORKSPACE_TABS_KEY]: structuredClone(saved) });
                const newHost = nativeProcess(code, new Map(storedRoutes));
                const layout = groups.map(group => ({ viewColumn: group.viewColumn, tabs: [] }));
                let present = 0;
                for (const [i, doc] of [...documents.values()].reverse().entries()) {
                    if (nativeRestore === 'none' || (nativeRestore === 'partial' && i % 2)) continue;
                    layout[doc.group - 1].tabs.push(tab(parseUri(doc.uri.toString())));
                    present++;
                }
                const next = processFixture(t, nextState, layout);
                await next.controller.ready;
                assert.deepEqual(next.errors, []);
                assert.equal(next.calls.length, count - present);
                const loaded = new Set();
                await Promise.all(layout.flatMap(group => group.tabs.map(async tab => {
                    const uri = panelUri(tab);
                    const key = uri.toString();
                    const expected = documents.get(key);
                    assert.ok(expected && !loaded.has(key), 'unexpected or duplicate tab ' + key);
                    loaded.add(key);
                    assert.equal(group.viewColumn, expected.group);
                    const panel = { webview: {} };
                    await newHost.resolveCustomEditor({ uri }, panel, {});
                    const entry = newHost.editorPanels.get(panel);
                    assert.equal(entry.initialRoute, '/local/' + expected.id + '?hostId=local');
                    assert.equal(entry.codexTabsThread, expected.id);
                })));
                assert.equal(loaded.size, count);
                await next.controller.dispose();
            }
        });
    }
});

test('upgrade replaces only matching clean legacy editors after a panel opens successfully', async t => {
    const uri = owned('legacy'), nativeNew = fixtureUri('/extension/panel/new', '');
    const dirty = Object.assign(tab(owned('draft'), 'chatgpt.conversationEditor'), { isDirty: true });
    const foreign = tab(h.uri('/local/other'), 'chatgpt.conversationEditor');
    const group = { viewColumn: 2, isActive: true, tabs: [] };
    const active = Object.assign(tab(uri, 'chatgpt.conversationEditor'), { group, isActive: true });
    group.tabs.push(active, tab(nativeNew, 'chatgpt.conversationEditor'), dirty, foreign);
    const failed = processFixture(t, state(), [group], { fail: true });
    await failed.controller.ready;
    assert.equal(group.tabs.length, 4);
    assert.ok(group.tabs.includes(active));
    failed.controller.dispose();
    const upgraded = processFixture(t, state(), [group]);
    await upgraded.controller.ready;
    const imported = upgraded.calls[1][1];
    assert.match(imported.query, /^codexOpen=import-/);
    assert.equal(upgraded.calls[1][2].importNativeNew, true);
    assert.equal(upgraded.calls[0][1].toString(), uri.toString());
    assert.deepEqual(upgraded.calls.map(call => call[2].preserveFocus), [false, true]);
    assert.deepEqual(group.tabs.filter(tab => tab.input.uri), [dirty, foreign]);
    assert.deepEqual(group.tabs.slice(2).map(tab => panelUri(tab).toString()), [uri.toString(), imported.toString()]);
});

test('migration waits for the replacement to appear in the workbench before closing the original', async t => {
    const uri = owned('late'), original = tab(uri, 'chatgpt.conversationEditor');
    const group = { viewColumn: 1, tabs: [original] };
    const process = processFixture(t, state(), [group], { delayVisible: true });
    await process.controller.ready;
    assert.deepEqual(group.tabs, [original]);
    const replacement = tab(uri);
    group.tabs.push(replacement);
    process.event({ opened: [replacement] });
    await new Promise(setImmediate);
    assert.deepEqual(group.tabs, [replacement]);
});

test('slot types resolve only validated workspace bindings and retain encoded and custom editors', () => {
    const uri = owned('slot'), type = PANEL_PREFIX + 'slot-4';
    const vscode = { Uri: { parse: parseUri } };
    const slot = { input: { viewType: 'mainThreadWebview-' + type } };
    assert.equal(tabUri(vscode, slot), undefined);
    assert.equal(tabUri(vscode, slot, new Map([[type, 'file:///Codex?codexOpen=foreign']])), undefined);
    assert.equal(tabUri(vscode, slot, new Map([[type, 'invalid URI']])), undefined);
    assert.equal(tabUri(vscode, slot, new Map([[type, uri.toString()]])).toString(), uri.toString());
    assert.equal(tabUri(vscode, tab(uri)).toString(), uri.toString());
    assert.equal(tabUri(vscode, tab(uri, 'chatgpt.conversationEditor')).toString(), uri.toString());
    for (const value of [-1, 0, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
        assert.deepEqual(validEntries(vscode, { version: 1, tabs: [{ uri: uri.toString(), viewColumn: 1, slot: value }] }),
            [{ uri: uri.toString(), viewColumn: 1 }]);
    }
});

test('saved slots are bound before initial capture and restore and survive another host', async t => {
    const uri = owned('saved-slot'), type = PANEL_PREFIX + 'slot-7';
    const entry = { uri: uri.toString(), viewColumn: 2, slot: 7 };
    const workspace = state({ [WORKSPACE_TABS_KEY]: { version: 1, tabs: [entry] } });
    const slotTypes = new Map(), existing = { input: { viewType: 'mainThreadWebview-' + type } };
    const process = processFixture(t, workspace, [{ viewColumn: 2, tabs: [existing] }], { slotTypes });
    await process.controller.ready;
    assert.deepEqual(process.calls, []);
    assert.equal(slotTypes.get(type), uri.toString());
    await process.controller.dispose();
    const next = processFixture(t, workspace, [], { slotTypes: new Map(), slotPanels: true });
    await next.controller.ready;
    assert.equal(next.calls.length, 1);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), { version: 1, tabs: [entry] });
});

test('large restores parse linearly and persist at most the initial and final slot inventories', async t => {
    const count = 256, documents = Array.from({ length: count }, (_, i) => owned('linear-' + i));
    const workspace = state({ [WORKSPACE_TABS_KEY]: snapshot(documents.map(uri => [uri, 1])) });
    const current = processFixture(t, workspace, [], { slotTypes: new Map(), slotPanels: true });
    await current.controller.ready;
    assert.equal(current.calls.length, count);
    assert.ok(current.metrics.parses <= count * 3, 'restore must not reparse every existing tab on each open');
    assert.ok(workspace.updates.length <= 2, 'restore must not serialize and queue every intermediate inventory');
    const parses = current.metrics.parses, updates = workspace.updates.length;
    const group = current.vscode.window.tabGroups.all[0];
    for (let i = 0; i < 100; i++) {
        current.event({ changed: [group.tabs[i]] });
        current.groupEvent({ changed: [group] });
    }
    await new Promise(setImmediate);
    assert.ok(current.metrics.parses - parses <= 100, 'focus and title events must not scan the workspace');
    assert.equal(workspace.updates.length, updates);
    assert.equal(workspace.get(WORKSPACE_TABS_KEY).tabs.length, count);
});

test('slot reuse identifies a close by the original tab and releases only confirmed absent documents', async t => {
    const a = owned('old-slot'), b = owned('new-slot'), type = PANEL_PREFIX + 'slot-1';
    const slotTypes = new Map([[type, a.toString()]]), released = [];
    const original = { input: { viewType: 'mainThreadWebview-' + type } };
    const group = { viewColumn: 1, tabs: [original] }, workspace = state();
    const current = processFixture(t, workspace, [group], { slotTypes, releaseSlot: key => released.push(key) });
    await current.controller.ready;
    slotTypes.set(type, b.toString());
    const replacement = { input: { viewType: 'mainThreadWebview-' + type } };
    group.tabs = [replacement];
    current.event({ closed: [original], opened: [replacement] });
    await current.controller.flush();
    assert.deepEqual(released, [a.toString()]);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), { version: 1, tabs: [{ uri: b.toString(), viewColumn: 1, slot: 1 }] });
    group.tabs = [];
    current.event({ closed: [replacement] });
    group.viewColumn = 3;
    group.tabs = [replacement];
    current.event({ opened: [replacement] });
    await current.controller.flush();
    assert.deepEqual(released, [a.toString(), b.toString()]);
    assert.equal(workspace.get(WORKSPACE_TABS_KEY).tabs[0].viewColumn, 3);
});

test('migration waits for the matching bound slot and preserves focus through the custom opener', async t => {
    const uri = owned('slot-migration'), wrong = owned('wrong'), slotTypes = new Map();
    const group = { viewColumn: 2, isActive: true, tabs: [] };
    const legacy = Object.assign(tab(uri, 'chatgpt.conversationEditor'), { group, isActive: true });
    group.tabs.push(legacy);
    const calls = [];
    const current = processFixture(t, state(), [group], { slotTypes,
        openPanel: async (...args) => { calls.push(args); return true; } });
    await current.controller.ready;
    assert.equal(calls[0][0].toString(), uri.toString());
    assert.deepEqual(calls[0][1], { restore: true, importNativeNew: false, viewColumn: 2, preserveFocus: false, index: 0 });
    const type = PANEL_PREFIX + 'slot-1';
    slotTypes.set(type, wrong.toString());
    const unrelated = { input: { viewType: 'mainThreadWebview-' + type }, group };
    group.tabs.push(unrelated);
    current.event({ opened: [unrelated] });
    await new Promise(setImmediate);
    assert.ok(group.tabs.includes(legacy));
    const match = PANEL_PREFIX + 'slot-2';
    slotTypes.set(match, uri.toString());
    const replacement = { input: { viewType: 'mainThreadWebview-' + match }, group };
    group.tabs.push(replacement);
    current.event({ opened: [replacement] });
    await new Promise(setImmediate);
    assert.ok(!group.tabs.includes(legacy));
    assert.ok(group.tabs.includes(unrelated));
    assert.ok(group.tabs.includes(replacement));
});

test('a failed inventory write remains retryable after unchanged capture', async t => {
    const workspace = state(), update = workspace.update;
    let failed = false;
    workspace.update = async (...args) => {
        if (!failed) { failed = true; throw new Error('injected memento failure'); }
        return update(...args);
    };
    const uri = owned('retry-write');
    const current = processFixture(t, workspace, [{ viewColumn: 1, tabs: [tab(uri)] }]);
    await current.controller.ready;
    await current.controller.capture();
    assert.equal(current.errors.length, 1);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[uri, 1]]));
});

test('a controller restarted during a pending write restores the latest queued inventory', async t => {
    const workspace = state(), update = workspace.update;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    workspace.update = async (...args) => { await gate; return update(...args); };
    const uri = owned('queued'), original = tab(uri), group = { viewColumn: 1, tabs: [original] };
    const first = processFixture(t, workspace, [group]);
    group.viewColumn = 3;
    first.groupEvent({ changed: [group] });
    const disposed = first.controller.dispose();
    const next = processFixture(t, workspace);
    release();
    await disposed;
    await next.controller.ready;
    assert.equal(next.calls[0][2].viewColumn, 3);
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY), snapshot([[uri, 3]]));
});

test('foreign file closes do not schedule delayed workspace scans', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const uri = owned('ignore-files'), group = { viewColumn: 1, tabs: [tab(uri)] }, workspace = state();
    const current = processFixture(t, workspace, [group]);
    await current.controller.ready;
    const parses = current.metrics.parses, updates = workspace.updates.length;
    for (let i = 0; i < 10; i++) {
        current.event({ closed: [tab(owned('file').with({ scheme: 'file' }))] });
        t.mock.timers.tick(1000);
    }
    await Promise.resolve();
    assert.equal(current.metrics.parses, parses);
    assert.equal(workspace.updates.length, updates);
});

test('workbench close is queued durably before immediate host teardown', async t => {
    const a = owned('closed'), b = owned('retained'), workspace = state();
    const group = { viewColumn: 1, tabs: [tab(a), tab(b)] };
    const first = processFixture(t, workspace, [group]);
    await first.controller.ready;
    first.event({ closed: group.tabs.splice(0, 1) });
    const ending = first.controller.dispose();
    // Restart before the asynchronous Memento write completes.
    const next = processFixture(t, workspace);
    await ending;
    await next.controller.ready;
    assert.deepEqual(next.calls.map(call => call[1].toString()), [b.toString()]);
});

test('Cursor full model replacements retain only live identities and manual tab order', async t => {
    const uris = Array.from({ length: 10 }, (_, i) => owned('model-' + i)), workspace = state();
    const current = processFixture(t, workspace, [{ viewColumn: 1, tabs: uris.map(uri => tab(uri)) }]);
    await current.controller.ready;
    for (let i = 0; i < 50; i++) {
        const groups = [{ viewColumn: 1, tabs: uris.map(uri => tab(uri)) }];
        current.vscode.window.tabGroups.all = groups;
        current.groupEvent({ changed: groups });
    }
    const group = current.vscode.window.tabGroups.all[0];
    group.tabs = [...group.tabs].reverse();
    current.event({ changed: [group.tabs[0]] });
    await current.controller.flush();
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY).tabs.map(entry => entry.uri), uris.map(uri => uri.toString()).reverse());
    const closed = group.tabs.splice(0, 1);
    current.event({ closed });
    await current.controller.dispose();
    const next = processFixture(t, workspace);
    await next.controller.ready;
    assert.deepEqual(next.calls.map(call => call[1].toString()), uris.map(uri => uri.toString()).reverse().slice(1));
});

test('retry after a repaired gate and transient open failure never duplicates successful documents', async t => {
    const a = owned('retry-a'), b = owned('retry-b');
    let permitted = false;
    const workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[a, 1], [b, 1]]) });
    const current = processFixture(t, workspace, [], { beforeRestore: () => permitted });
    await current.controller.ready;
    assert.equal(current.calls.length, 0);
    permitted = true;
    current.setFailing(true);
    await current.controller.retryRestore();
    current.setFailing(false);
    await Promise.all([current.controller.retryRestore(), current.controller.retryRestore()]);
    await current.controller.retryRestore();
    assert.deepEqual(current.calls.map(call => call[1].toString()), [a, b, a, b].map(uri => uri.toString()));
    assert.ok(current.calls.every(call => call[2].preserveFocus));
});

test('a successful delayed open is not duplicated by another restore attempt', async t => {
    const uri = owned('delayed-retry'), workspace = state({ [WORKSPACE_TABS_KEY]: snapshot([[uri, 1]]) });
    const current = processFixture(t, workspace, [], { delayVisible: true });
    await current.controller.ready;
    await current.controller.retryRestore();
    assert.equal(current.calls.length, 1);
});

test('real boolean tab metadata restores linearly and selects only a fallback reopened tab', async t => {
    const count = 128, uris = Array.from({ length: count }, (_, i) => owned('boolean-' + i));
    const saved = snapshot(uris.map(uri => [uri, 1]));
    saved.tabs[0].active = true;
    const reveals = [];
    const current = processFixture(t, state({ [WORKSPACE_TABS_KEY]: saved }), [], {
        realTabs: true, revealPanel: async (...args) => reveals.push(args),
    });
    await current.controller.ready;
    assert.ok(current.metrics.parses <= count * 4);
    assert.deepEqual(reveals.map(call => call[0].toString()), [uris[0].toString()]);
    assert.deepEqual(reveals[0][1], { viewColumn: 1, preserveFocus: true });
    const parses = current.metrics.parses;
    const group = current.vscode.window.tabGroups.all[0];
    for (const tab of group.tabs) current.event({ changed: [tab] });
    assert.ok(current.metrics.parses - parses <= count);
});

test('native restored selection and an active foreign editor prevent fallback reveal', async t => {
    const uri = owned('selected'), saved = snapshot([[uri, 1]]);
    saved.tabs[0].active = true;
    for (const present of [true, false]) {
        const existing = present ? tab(uri) : { input: { uri: h.uri('/file').with({ scheme: 'file' }) } };
        existing.isActive = true;
        const current = processFixture(t, state({ [WORKSPACE_TABS_KEY]: saved }), [{ viewColumn: 1, tabs: [existing] }], {
            realTabs: true, revealPanel: () => assert.fail('keep the workbench selection'),
        });
        await current.controller.ready;
    }
});

test('title updates never materialize Cursor group tabs', async t => {
    const tabs = Array.from({ length: 64 }, (_, i) => Object.assign(tab(owned('title-' + i)), { label: 'old', isActive: false }));
    let reads = 0;
    const group = { viewColumn: 1, get tabs() { reads++; return [...tabs]; } };
    const current = processFixture(t, state(), [group]);
    await current.controller.ready;
    const before = reads;
    for (const tab of tabs) { tab.label = 'new'; current.event({ changed: [tab] }); }
    assert.equal(reads, before, 'a label event must not map the complete native tab model');
});

test('individual failed documents retry automatically while successful documents remain unique', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const a = owned('auto-a'), b = owned('auto-b'), attempts = [];
    let failed = false, current;
    current = processFixture(t, state({ [WORKSPACE_TABS_KEY]: snapshot([[a, 1], [b, 1]]) }), [], {
        openPanel: async (uri, options) => {
            attempts.push(uri.toString());
            if (uri.toString() === b.toString() && !failed) { failed = true; throw new Error('transient'); }
            return current.vscode.commands.executeCommand(OPEN_PANEL, uri, options);
        },
    });
    await current.controller.ready;
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    assert.deepEqual(attempts, [a, b, b].map(uri => uri.toString()));
    assert.deepEqual(current.calls.map(call => call[1].toString()), [a, b].map(uri => uri.toString()));
});

test('legacy migration resolves the live identity after a Cursor full model rebuild', async t => {
    const uri = owned('rebuilt-legacy');
    const current = processFixture(t, state(), [{ viewColumn: 1, tabs: [tab(uri, 'chatgpt.conversationEditor')] }], { delayVisible: true });
    await current.controller.ready;
    const legacy = tab(uri, 'chatgpt.conversationEditor'), replacement = tab(uri);
    const group = { viewColumn: 1, tabs: [legacy, replacement] };
    current.vscode.window.tabGroups.all.splice(0, 1, group);
    current.groupEvent({ changed: [group] });
    current.event({ opened: [replacement] });
    await new Promise(setImmediate);
    assert.deepEqual(group.tabs, [replacement]);
});

// Startup watcher races are exercised by startup-worker.test.js. These fixtures
// observe workspace registration and restoration after the real worker gate.
function fixtureWatch() {
    const watcher = new EventEmitter();
    watcher.close = () => {};
    return watcher;
}

async function recoveryReady(loaded) {
    assert.equal(await loaded.api.helpers.maybeRepatch(), true, 'workspace recovery requires a completed worker verification');
    await vm.runInContext('workspaceTabs.ready', loaded.context);
    await new Promise(setImmediate);
}

function activateRecovery(t, current, installation, extras = {}) {
    current.controller.dispose();
    const disposable = () => ({dispose() {}});
    Object.assign(current.vscode, {
        Disposable: class { constructor(dispose) { this.dispose = dispose; } },
        extensions: { getExtension: () => ({extensionPath:installation.dir, packageJSON:{version:'test-1'}}), onDidChange:disposable },
    });
    current.vscode.commands.registerCommand = disposable;
    Object.assign(current.vscode.window, {onDidChangeWindowState:disposable, showErrorMessage() {}, showWarningMessage:async () => undefined, showInformationMessage:async () => undefined});
    const loaded = h.load(current.vscode, {requireOverrides: { fs: { ...fs, watch: fixtureWatch } }, setTimeout:callback => {queueMicrotask(callback); return {};}, clearTimeout() {}, console:{error() {}, warn() {}, log() {}}, ...extras});
    t.after(() => loaded.api.deactivate());
    loaded.api.activate({workspaceState:current.workspaceState, subscriptions:[]});
    return loaded;
}

test('early activation registers saved native types even when every tab is already in the model', async t => {
    const installation = nativeInstallation(t, true);
    fs.utimesSync(path.join(installation.dir, 'out/extension.js'), new Date(0), new Date(0));
    const uri = owned('native-present'), slotTypes = new Map(), workspace = state({[WORKSPACE_TABS_KEY]:{version:1, tabs:[{uri:uri.toString(), viewColumn:2, slot:4}]}});
    const current = processFixture(t, workspace, [{viewColumn:2, tabs:[{input:{viewType:'mainThreadWebview-' + PANEL_PREFIX + 'slot-4'}}]}], {slotTypes});
    current.workspaceState = workspace;
    await current.controller.ready;
    const registrations = [], execute = current.vscode.commands.executeCommand;
    current.vscode.commands.executeCommand = (command, ...args) => {
        if (command === 'codexTabs.registerDocuments') { registrations.push(args[0]); return true; }
        return execute(command, ...args);
    };
    const loaded = activateRecovery(t, current, installation);
    await recoveryReady(loaded);
    assert.ok(registrations.length >= 1);
    assert.deepEqual(JSON.parse(JSON.stringify(registrations[0])), [{uri:uri.toString(), slot:4}]);
    assert.equal(current.calls.length, 0);
});

test('serializers register before the first full model and fallback waits for native revival', async t => {
    const installation = nativeInstallation(t, true);
    fs.utimesSync(path.join(installation.dir, 'out/extension.js'), new Date(0), new Date(0));
    const uri = owned('early-model'), workspace = state({[WORKSPACE_TABS_KEY]:{version:1, tabs:[{uri:uri.toString(), viewColumn:1, slot:1}]}});
    const current = processFixture(t, workspace);
    current.workspaceState = workspace;
    let registered = false, finishRegistration;
    const registrationReady = new Promise(resolve => { finishRegistration = resolve; });
    const execute = current.vscode.commands.executeCommand;
    current.vscode.commands.executeCommand = (command, ...args) => {
        if (command === 'codexTabs.registerDocuments') { registered = true; finishRegistration(); return true; }
        return execute(command, ...args);
    };
    const loaded = activateRecovery(t, current, installation);
    assert.equal(await loaded.api.helpers.maybeRepatch(), true);
    await registrationReady;
    assert.equal(registered, true);
    assert.equal(current.calls.length, 0, 'an empty early API model is not missing editors');
    const group = {viewColumn:1, tabs:[{input:{viewType:'mainThreadWebview-' + PANEL_PREFIX + 'slot-1'}}]};
    current.vscode.window.tabGroups.all.push(group);
    current.groupEvent({opened:[group]});
    await vm.runInContext('workspaceTabs.ready', loaded.context);
    assert.equal(current.calls.length, 0, 'native revival wins without another panel');
});

test('confirmed user closes notify once while teardown and migration never notify', async t => {
    const a = owned('closed-hook'), nativeNew = fixtureUri('/extension/panel/new', ''), closed = [];
    const workspace = state(), group = {viewColumn:1, tabs:[tab(a), tab(nativeNew, 'chatgpt.conversationEditor')]};
    const current = processFixture(t, workspace, [group], {onClosed:uri => closed.push(uri.toString())});
    await current.controller.ready;
    assert.deepEqual(closed, [], 'migration close is internal');
    const index = group.tabs.findIndex(item => panelUri(item).toString() === a.toString());
    current.event({closed:group.tabs.splice(index, 1)});
    assert.deepEqual(closed, [a.toString()]);
    await current.controller.dispose();
    assert.deepEqual(closed, [a.toString()], 'remaining open tabs survive teardown');
});

test('a successful repatch resumes registration and recovery after a temporary gate failure', async t => {
    const installation = nativeInstallation(t, true);
    fs.utimesSync(path.join(installation.dir, 'out/extension.js'), new Date(0), new Date(0));
    const uri = owned('late-patch'), workspace = state({[WORKSPACE_TABS_KEY]:snapshot([[uri, 1]])});
    const current = processFixture(t, workspace, [{viewColumn:1, tabs:[]}]);
    current.workspaceState = workspace;
    let available = false, registrations = 0;
    const execute = current.vscode.commands.executeCommand;
    current.vscode.commands.executeCommand = (command, ...args) => {
        if (command === 'codexTabs.registerDocuments') { registrations++; return true; }
        return execute(command, ...args);
    };
    const loaded = activateRecovery(t, current, {get dir() { return available ? installation.dir : installation.dir + '-absent'; }}, {
        setTimeout(callback, ms) { if (ms === 1500) queueMicrotask(callback); return {}; },
    });
    assert.equal(await loaded.api.helpers.maybeRepatch(), false, 'the unavailable installation must finish failing before it becomes available');
    assert.equal(current.calls.length, 0);
    available = true;
    await recoveryReady(loaded);
    assert.ok(registrations >= 1);
    assert.deepEqual(current.calls.map(call => call[1].toString()), [uri.toString()]);
});

test('separate cross-group close/open preserves the actual slot binding and draft owner', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const uri = owned('moved-draft'), type = PANEL_PREFIX + 'slot-1', archived = [], opens = [];
    const slots = createPanelSlots(async (source, options) => { opens.push({uri:source.toString(), slot:options.slot}); return true; });
    const workspace = state({[WORKSPACE_TABS_KEY]:{version:1, tabs:[{uri:uri.toString(), viewColumn:1, slot:1}]}});
    const original = {input:{viewType:'mainThreadWebview-' + type}}, first = {viewColumn:1, tabs:[original]}, second = {viewColumn:2, tabs:[]};
    let nativeAlive = true;
    const current = processFixture(t, workspace, [first, second], {
        slotTypes:slots.slotTypes, releaseSlot:slots.release,
        confirmClosed:async uris => nativeAlive ? [] : uris.map(uri => uri.toString()),
        onClosed:source => archived.push(source.toString()),
    });
    await current.controller.ready;
    first.tabs = [];
    current.event({closed:[original]});
    await current.controller.flush();
    assert.deepEqual(workspace.get(WORKSPACE_TABS_KEY).tabs, [], 'durable deletion does not wait for slot release');
    t.mock.timers.tick(50);
    await new Promise(setImmediate);
    assert.equal(slots.slotTypes.get(type), uri.toString(), 'a live moving panel keeps its identity');
    const moved = {input:{viewType:'mainThreadWebview-' + type}, group:second};
    second.tabs.push(moved);
    current.event({opened:[moved]});
    await current.controller.flush();
    assert.equal(tabUri(current.vscode, moved, slots.slotTypes).toString(), uri.toString());
    assert.deepEqual(archived, [], 'moving a draft never archives its owner');
    await slots.open(uri, {preserveFocus:true});
    assert.deepEqual(opens, [{uri:uri.toString(), slot:1}], 'the same draft and slot are reused after moving');
    assert.equal(workspace.get(WORKSPACE_TABS_KEY).tabs[0].viewColumn, 2);
    nativeAlive = false;
    current.event({closed:second.tabs.splice(0)});
    t.mock.timers.tick(50);
    await new Promise(setImmediate);
    assert.deepEqual(archived, [uri.toString()]);
    assert.equal(slots.slotTypes.size, 0, 'a real disposal releases the bounded slot');
});

test('mixed saved legacy and owned documents register only supported serializer bindings once', async t => {
    const installation = nativeInstallation(t, true);
    fs.utimesSync(path.join(installation.dir, 'out/extension.js'), new Date(0), new Date(0));
    const uri = owned('mixed-owned'), nativeNew = fixtureUri('/extension/panel/new', '');
    const workspace = state({[WORKSPACE_TABS_KEY]:snapshot([[nativeNew, 1], [uri, 1]])});
    const current = processFixture(t, workspace, [{viewColumn:1, tabs:[]}]);
    current.workspaceState = workspace;
    const registrations = [], execute = current.vscode.commands.executeCommand;
    current.vscode.commands.executeCommand = (command, ...args) => {
        if (command === 'codexTabs.registerDocuments') {
            for (const binding of args[0]) assert.equal(isOwnedUri(parseUri(binding.uri)), true);
            registrations.push(args[0]); return true;
        }
        return execute(command, ...args);
    };
    const loaded = activateRecovery(t, current, installation);
    await recoveryReady(loaded);
    assert.equal(current.calls.length, 2, 'the legacy home imports independently');
    await loaded.api.helpers.maybeRepatch();
    await new Promise(setImmediate);
    const count = registrations.length;
    await loaded.api.helpers.maybeRepatch();
    await new Promise(setImmediate);
    assert.equal(registrations.length, count, 'unchanged bindings are not rewritten');
    assert.deepEqual(JSON.parse(JSON.stringify(registrations[0])), [{uri:uri.toString()}]);
});

test('a burst of 128 closes uses one native confirmation command for the entire batch', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const uris = Array.from({length:128}, (_, i) => owned('batch-close-' + i));
    const group = {viewColumn:1, tabs:uris.map(uri => tab(uri))};
    let commands = 0;
    const released = [], archived = [];
    const current = processFixture(t, state(), [group], {
        confirmClosed:async batch => { commands++; assert.equal(batch.length, 128); return batch.map(uri => uri.toString()); },
        releaseSlot:uri => released.push(uri), onClosed:uri => archived.push(uri.toString()),
    });
    await current.controller.ready;
    while (group.tabs.length) current.event({closed:group.tabs.splice(0, 1)});
    t.mock.timers.tick(50);
    await new Promise(setImmediate);
    assert.equal(commands, 1);
    assert.equal(released.length, 128);
    assert.equal(archived.length, 128);
    t.mock.timers.tick(100000);
    await new Promise(setImmediate);
    assert.equal(commands, 1, 'a completed batch leaves no polling timer');
});

test('persistent native confirmation errors back off finitely and never release unconfirmed owners', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const uri = owned('batch-error'), group = {viewColumn:1, tabs:[tab(uri)]}, released = [];
    let commands = 0, failing = true;
    const current = processFixture(t, state(), [group], {
        confirmClosed:async batch => { commands++; if (failing) throw new Error('native command unavailable'); return batch.map(uri => uri.toString()); },
        releaseSlot:uri => released.push(uri), onClosed:uri => released.push(uri.toString()),
    });
    await current.controller.ready;
    current.event({closed:group.tabs.splice(0)});
    for (const delay of [50, 100, 250, 1000]) { t.mock.timers.tick(delay); await new Promise(setImmediate); }
    assert.equal(commands, 4);
    assert.deepEqual(released, []);
    t.mock.timers.tick(100000);
    await new Promise(setImmediate);
    assert.equal(commands, 4, 'persistent failure leaves no recurring timer');
    current.event({changed:[tab(h.uri('/foreign'))]});
    t.mock.timers.tick(100000);
    await new Promise(setImmediate);
    assert.equal(commands, 4, 'ordinary tab events cannot restart exhausted polling');
    failing = false;
    await current.controller.retryRestore();
    t.mock.timers.tick(50);
    await new Promise(setImmediate);
    assert.equal(commands, 5, 'a successful host recovery can retry the unresolved batch');
    assert.deepEqual(released, [uri.toString(), uri.toString()]);
    await current.controller.dispose();
    t.mock.timers.tick(100000);
    await new Promise(setImmediate);
    assert.equal(commands, 5);
});

test('reopen and disposal cancel an in-flight batch without releasing a draft owner', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const uris = [owned('batch-reopen'), owned('batch-dispose')], released = [];
    const group = {viewColumn:1, tabs:uris.map(uri => tab(uri))};
    let finish, commands = 0;
    const current = processFixture(t, state(), [group], {
        confirmClosed:batch => { commands++; return new Promise(resolve => { finish = () => resolve(batch.map(uri => uri.toString())); }); },
        releaseSlot:uri => released.push(uri), onClosed:uri => released.push(uri.toString()),
    });
    await current.controller.ready;
    current.event({closed:group.tabs.splice(0)});
    t.mock.timers.tick(50);
    await new Promise(setImmediate);
    const reopened = tab(uris[0]);
    group.tabs.push(reopened);
    current.event({opened:[reopened]});
    await current.controller.dispose();
    finish();
    await new Promise(setImmediate);
    assert.deepEqual(released, []);
    t.mock.timers.tick(100000);
    await new Promise(setImmediate);
    assert.equal(commands, 1);
});

test('fallback restoration selects saved tabs after its own realistic activation events in each group', async t => {
    const uris = ['focus-a','focus-b','focus-c','focus-d'].map(owned);
    const saved = snapshot(uris.map((uri, i) => [uri, i < 2 ? 1 : 2]));
    saved.tabs[0].active = true;
    saved.tabs[2].active = true;
    const groups = [{viewColumn:1, tabs:[]}, {viewColumn:2, tabs:[]}], reveals = [], placements = [];
    let current;
    function select(group, selected) {
        const previous = group.tabs.find(tab => tab.isActive);
        if (previous && previous !== selected) previous.isActive = false;
        selected.isActive = true;
        if (previous && previous !== selected) current.event({changed:[previous]});
        current.event({changed:[selected]});
    }
    current = processFixture(t, state({[WORKSPACE_TABS_KEY]:saved}), groups, {
        openPanel:async (uri, options) => {
            placements.push(options);
            const group = groups.find(group => group.viewColumn === options.viewColumn);
            const previous = group.tabs.find(tab => tab.isActive);
            if (previous) previous.isActive = false;
            const opened = Object.assign(tab(uri), {group, isActive:true});
            group.tabs.push(opened);
            current.event({opened:[opened]});
            if (previous) current.event({changed:[previous]});
            current.event({changed:[opened]});
            return true;
        },
        revealPanel:async (uri, options) => {
            reveals.push(uri.toString());
            assert.equal(options.preserveFocus, true);
            const group = groups.find(group => group.viewColumn === options.viewColumn);
            select(group, group.tabs.find(tab => panelUri(tab).toString() === uri.toString()));
        },
    });
    await current.controller.ready;
    assert.deepEqual(reveals, [uris[0], uris[2]].map(uri => uri.toString()));
    assert.deepEqual(groups.map(group => panelUri(group.tabs.find(tab => tab.isActive)).toString()), reveals);
    assert.ok(placements.every(options => options.preserveFocus));
});

test('a manual selection during a pending fallback open prevents saved selection from overriding it', async t => {
    const a = owned('manual-a'), b = owned('manual-b'), saved = snapshot([[a, 1], [b, 1]]);
    saved.tabs[0].active = true;
    const group = {viewColumn:1, tabs:[]};
    let current;
    current = processFixture(t, state({[WORKSPACE_TABS_KEY]:saved}), [group], {
        openPanel:async uri => {
            const previous = group.tabs.find(tab => tab.isActive);
            if (previous) previous.isActive = false;
            const opened = Object.assign(tab(uri), {group, isActive:true});
            group.tabs.push(opened);
            current.event({opened:[opened]});
            if (previous) current.event({changed:[previous]});
            current.event({changed:[opened]});
            if (uri.toString() === b.toString()) {
                await Promise.resolve();
                // The user selects a file while the opening command is pending.
                opened.isActive = false;
                const selected = {group, isActive:true, input:{uri:h.uri('/file').with({scheme:'file'})}};
                group.tabs.push(selected);
                current.event({changed:[opened, selected]});
            }
            return true;
        },
        revealPanel:() => assert.fail('keep the user selection made during restore'),
    });
    await current.controller.ready;
    assert.equal(group.tabs.find(tab => tab.isActive).input.uri.scheme, 'file');
});

test('fallback selection waits for delayed workbench TabOpen events after successful commands', async t => {
    const uris = ['late-focus-a','late-focus-b','late-focus-c'].map(owned), saved = snapshot(uris.map(uri => [uri, 1]));
    saved.tabs[0].active = true;
    const group = {viewColumn:1, tabs:[]}, requests = [], reveals = [];
    const current = processFixture(t, state({[WORKSPACE_TABS_KEY]:saved}), [group], {
        openPanel:async uri => { requests.push(uri); return true; },
        revealPanel:async (uri, options) => { reveals.push(uri.toString()); assert.equal(options.preserveFocus, true); },
    });
    await current.controller.ready;
    assert.deepEqual(reveals, []);
    for (const [index, uri] of requests.entries()) {
        const previous = group.tabs.find(tab => tab.isActive);
        if (previous) previous.isActive = false;
        const opened = Object.assign(tab(uri), {group, isActive:true});
        group.tabs.push(opened);
        current.event({opened:[opened]});
        if (previous) current.event({changed:[previous]});
        current.event({changed:[opened]});
        await new Promise(setImmediate);
        assert.equal(reveals.length, index === requests.length - 1 ? 1 : 0);
    }
    assert.deepEqual(reveals, [uris[0].toString()]);
});

test('manual selection cancels a saved selection waiting for late native tab models', async t => {
    const uris = ['late-user-a','late-user-b'].map(owned), saved = snapshot(uris.map(uri => [uri, 1]));
    saved.tabs[0].active = true;
    const group = {viewColumn:1, tabs:[]};
    const current = processFixture(t, state({[WORKSPACE_TABS_KEY]:saved}), [group], {
        openPanel:async () => true,
        revealPanel:() => assert.fail('a late model must not restore the superseded saved selection'),
    });
    await current.controller.ready;
    const first = Object.assign(tab(uris[0]), {group, isActive:true});
    group.tabs.push(first);
    current.event({opened:[first]});
    first.isActive = false;
    const file = {group, isActive:true, input:{uri:h.uri('/file').with({scheme:'file'})}};
    group.tabs.push(file);
    current.event({changed:[first, file]});
    const late = Object.assign(tab(uris[1]), {group, isActive:false});
    group.tabs.push(late);
    current.event({opened:[late]});
    await new Promise(setImmediate);
    assert.equal(file.isActive, true);
});
