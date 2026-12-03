'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const helpers = require('./helpers.cjs');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'extension.js');
const nodeRequire = createRequire(source);
const targets = nodeRequire('./lib/targets');
const sandbox = { module: { exports: {} }, require: (id) => id === 'vscode' ? {} : nodeRequire(id), console, setTimeout };
vm.runInNewContext(fs.readFileSync(source, 'utf8') + '\nmodule.exports.testHelpers={patchRouteHome,patchTabTitles,patchHistoryNavigation,applyPatchSpec};', sandbox, { filename: source });
const { patchRouteHome, patchTabTitles, patchHistoryNavigation, applyPatchSpec } = sandbox.module.exports.testHelpers;

function fixture(t, files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tabs-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [name, text] of Object.entries({'document-title-a.js': helpers.documentTitle, ...files})) fs.writeFileSync(path.join(dir, name), text);
    return { dir, read: (name) => fs.readFileSync(path.join(dir, name), 'utf8') };
}
const table = 'const table=[(0,R.jsx)(X,{path:`/`}),(0,R.jsx)(X,{path:`/projects`}),(0,R.jsx)(X,{path:`/extension/panel/new`})];';
const scope = 'const scope=atom(`RouteScope`,{key:1});';
const inline = scope + 'function route(p){if(p===`/`||p===`/hotkey-window`)return{routeKind:`home`};return{routeKind:`other`}}';
const same = scope + 'function $home($p){return $p===`/`||$p===`/special`}function route(p){if($home(p)||p===`/hotkey-window`)return{routeKind:`home`};return{routeKind:`other`}}';
const sameDouble = scope + 'function $home($p){return $p===`/`||$p===`/special`}function route(p,t){if($home(p)||$home(t)||p===`/hotkey-window`)return{routeKind:`home`};return{routeKind:`other`}}';
const compound = scope + 'function unrelated(x){return x===`/`||x===`/Codex`||!1}function $home($p){return $p===`/`||!1}function match(pattern,p){return p===pattern?{}:null}function extra(){return null}function route(p,t){if(match(`/mission-control`,p)!=null||$home(p)||$home(t)||match(`/products/:id`,p)!=null||match(`/maps/:id`,p)!=null||p===`/hotkey-window`||extra(p)!=null)return{routeKind:`home`};return{routeKind:`other`}}';
const extracted = 'import{h as $h}from"./home.js";' + scope + 'function route(p,t){if($h(p)||$h(t)||p===`/hotkey-window`)return{routeKind:`home`};return{routeKind:`other`}}';
const predicate = 'const before=123;function $pred($p){return $p===`/`||$p===`/special`}const after=456;export{$pred as h};';
function runRoute(code, pred, pathname, template = pathname) {
    const plain = code.replace(/import\{[^}]+\}from["'][^"']+["'];/g, '');
    const declaration = (pred || '').replace(/export\{[^}]+\};?/, '').replace('function $pred(', 'function $h(');
    return vm.runInNewContext(declaration + plain + `;route(${JSON.stringify(pathname)},${JSON.stringify(template)}).routeKind`, { atom: () => null, x: 'unrelated' });
}

for (const [name, route, pred] of [['inline', inline, null], ['same bundle with dollar identifiers', same, null], ['same bundle with two predicate calls', sameDouble, null], ['compound home condition', compound, null], ['imported predicate with dollar identifiers', extracted, predicate]]) {
    test(`patch routes home and preserves other routes: ${name}`, (t) => {
        const f = fixture(t, { 'route-scope-a.js': route, 'app-main-a.js': table, ...(pred ? { 'home.js': pred } : {}) });
        assert.equal(runRoute(route, pred, '/Codex'), 'other');
        assert.equal(patchRouteHome(f.dir, { skipped: [] }), true);
        const patchedRoute = f.read('route-scope-a.js');
        const patchedPred = pred && f.read('home.js');
        assert.equal(runRoute(patchedRoute, patchedPred, '/'), 'home');
        assert.equal(runRoute(patchedRoute, patchedPred, '/Codex'), 'home');
        assert.equal(runRoute(patchedRoute, patchedPred, '/else'), 'other');
        assert.equal(runRoute(patchedRoute, patchedPred, '/special'), pred || name.startsWith('same') ? 'home' : 'other');
        assert.ok(f.read('app-main-a.js').includes('path:`/Codex`'));
        if (pred) {
            assert.equal(patchedRoute, route);
            assert.equal(patchedPred, predicate.replace('$p===`/`||', '$p===`/`||$p===`/Codex`||'));
        }
        if (name === 'compound home condition') {
            assert.equal(runRoute(patchedRoute, null, '/mission-control'), 'home');
            assert.ok(patchedRoute.includes('function unrelated(x){return x===`/`||x===`/Codex`||!1}'));
        }
        assert.equal(patchRouteHome(f.dir, { skipped: [] }), false);
        assert.equal(f.read('route-scope-a.js'), patchedRoute);
    });
}

for (const [name, route] of [
    ['two local predicates', compound.replace('function $home(', 'function $other($p){return $p===`/`||!1}function $home(').replace('$home(t)', '$other(t)')],
    ['duplicate local declaration', compound.replace('function $home(', 'function $home($p){return false}function $home(')],
    ['wrong local parameter', compound.replace('return $p===`/`||!1', 'return other===`/`||!1')],
    ['negated calls', compound.replace('$home(p)||$home(t)', '!$home(p)||!$home(t)')],
    ['AND calls', compound.replace('$home(p)||$home(t)', '$home(p)&&$home(t)')],
    ['nested OR calls', compound.replace('$home(p)||$home(t)', 'extra(p||$home(p)||$home(t)||t)')],
    ['calls inside a string', compound.replace('$home(p)||$home(t)', 'p===`ignored||$home(p)||ignored`')],
]) {
    test(`fail safe on ${name}`, (t) => {
        const f = fixture(t, { 'route-scope-a.js': route, 'app-main-a.js': table });
        assert.equal(targets.findHomePredicateFile(f.dir, 'route-scope-a.js'), null);
        assert.throws(() => patchRouteHome(f.dir, { skipped: [] }), /required patch failed: route-home-kind/);
        assert.equal(f.read('route-scope-a.js'), route);
        assert.equal(f.read('app-main-a.js'), table);
        assert.equal(fs.existsSync(path.join(f.dir, 'route-scope-a.js.bak')), false);
    });
}

test('unrelated Codex comparison does not count as a patched home predicate', (t) => {
    const altered = predicate.replace('const before=123;', 'const before=x===`/Codex`;');
    const f = fixture(t, { 'route-scope-a.js': extracted, 'home.js': altered, 'app-main-a.js': table });
    assert.equal(targets.routeHomeKindApplied(extracted, altered, f.dir), false);
    patchRouteHome(f.dir, { skipped: [] });
    assert.equal(runRoute(f.read('route-scope-a.js'), f.read('home.js'), '/Codex'), 'home');
});

for (const [name, route, pred] of [
    ['missing import', extracted.replace('import{h as $h}from"./home.js";', ''), predicate],
    ['ambiguous import', extracted.replace('import{h as $h}from"./home.js";', 'import{h as $h}from"./home.js";import{h as $h}from"./other.js";'), predicate],
    ['ambiguous export', extracted, predicate + 'export{$pred as h};'],
    ['wrong parameter', extracted, predicate.replace('$p===`/`', 'other===`/`')],
]) {
    test(`fail safe on ${name}`, (t) => {
        const f = fixture(t, { 'route-scope-a.js': route, 'home.js': pred, 'other.js': pred, 'app-main-a.js': table });
        assert.throws(() => patchRouteHome(f.dir, { skipped: [] }), /required patch failed: route-home-kind/);
        assert.equal(f.read('route-scope-a.js'), route);
        assert.equal(f.read('home.js'), pred);
        assert.equal(fs.existsSync(path.join(f.dir, 'home.js.bak')), false);
    });
}

test('reapplying preserves original backups and creates no duplicate splice', (t) => {
    const f = fixture(t, { 'route-scope-a.js': extracted, 'home.js': predicate, 'app-main-a.js': table });
    assert.equal(patchRouteHome(f.dir, { skipped: [] }), true);
    const first = f.read('home.js');
    const firstTable = f.read('app-main-a.js');
    assert.equal(patchRouteHome(f.dir, { skipped: [] }), false);
    assert.equal(f.read('home.js'), first);
    assert.equal(f.read('home.js.bak'), predicate);
    assert.equal(f.read('app-main-a.js'), firstTable);
    assert.equal(f.read('app-main-a.js.bak'), table);
    assert.equal(first.split('===`/Codex`').length - 1, 1);
});

test('history patches the local conversation hook, not site editing', (t) => {
    const site = 'site.dispatchMessage(`navigate-in-new-editor-tab`,{});';
    const hook = 'bus.dispatchMessage(`navigate-in-new-editor-tab`,{});';
    const f = fixture(t, { 'a-site-edit-route.js': site, 'use-navigate-to-local-conversation-a.js': hook, 'host.js': helpers.host });
    assert.equal(targets.findNavigateFile(f.dir), 'use-navigate-to-local-conversation-a.js');
    patchHistoryNavigation(f.dir, path.join(f.dir, 'host.js'), helpers.ids, { skipped: [] });
    assert.equal(f.read('a-site-edit-route.js'), site);
    assert.equal(f.read('use-navigate-to-local-conversation-a.js'), hook.replace('navigate-in-new-editor-tab', 'navigate-in-current-editor-tab'));
});

for (const state of ['new', 'current']) {
    test(`merged history target stays stable from ${state} state`, (t) => {
        const route = inline + `bus.dispatchMessage(\`navigate-in-${state}-editor-tab\`,{});`;
        const site = 'site.dispatchMessage(`navigate-in-new-editor-tab`,{});';
        const f = fixture(t, { 'app-initial-a.js': route, 'site-edit-route-a.js': site, 'host.js': helpers.host });
        assert.equal(targets.findNavigateFile(f.dir), 'app-initial-a.js');
        patchHistoryNavigation(f.dir, path.join(f.dir, 'host.js'), helpers.ids, { skipped: [] });
        const patched = f.read('app-initial-a.js');
        assert.ok(patched.includes('bus.dispatchMessage(`navigate-in-current-editor-tab`'));
        assert.equal(targets.findNavigateFile(f.dir), 'app-initial-a.js');
        patchHistoryNavigation(f.dir, path.join(f.dir, 'host.js'), helpers.ids, { skipped: [] });
        assert.equal(f.read('app-initial-a.js'), patched);
        assert.equal(f.read('site-edit-route-a.js'), site);
        assert.equal(fs.existsSync(path.join(f.dir, 'site-edit-route-a.js.bak')), false);
    });
}

test('history refuses an unrelated sender when the route has only a message string', (t) => {
    const route = inline + 'const event=`navigate-in-new-editor-tab`;';
    const site = 'site.dispatchMessage(`navigate-in-new-editor-tab`,{});';
    const f = fixture(t, { 'app-initial-a.js': route, 'site-edit-route-a.js': site, 'host.js': helpers.host });
    assert.equal(targets.findNavigateFile(f.dir), null);
    const report = { skipped: [] };
    assert.throws(() => patchHistoryNavigation(f.dir, path.join(f.dir, 'host.js'), helpers.ids, report), /required patch failed: history-click-current-panel/);
    assert.equal(f.read('site-edit-route-a.js'), site);
    assert.equal(fs.existsSync(path.join(f.dir, 'site-edit-route-a.js.bak')), false);
});

test('title bridge uses shared initialized dispatcher without duplicate injection', (t) => {
    const route = scope + helpers.threadRoute + helpers.activeRouter;
    const hook = 'import{n as $init,r as $bus}from"./message-bus-a.js";$init();$bus.dispatchMessage(`navigate-in-new-editor-tab`,{});';
    const f = fixture(t, { 'route-scope-a.js': route, 'use-navigate-to-local-conversation-a.js': hook, 'host.js': helpers.host });
    const report = { skipped: [] };
    patchTabTitles(f.dir, path.join(f.dir, 'host.js'), { parserFn: 'parse', titleFn: 'title', ns: 'v', titleDefault: 'fallback', uriFn: 'uri', schemeConst: 'scheme', authConst: 'auth' }, report);
    const patched = f.read('route-scope-a.js');
    assert.ok(patched.includes('import{n as __codexTabsBusInit,r as __codexTabsBus}from"./message-bus-a.js";'));
    assert.ok(!patched.includes('acquireVsCodeApi'));
    assert.ok(!patched.includes('this.dispatchMessage'));
    const messages = [];
    let initializes = 0;
    const executable = patched.replace(/import\{[^}]+\}from[^;]+;/, '');
    const context = { atom: () => null, __codexTabsBusInit: () => initializes++, __codexTabsBus: { dispatchMessage: (...args) => messages.push(args) }, document: new EventTarget(), MutationObserver: class { observe() {} }, setTimeout: () => {}, URLSearchParams, useLocation: () => ({ pathname: '/local/id-1', search: '?view=1' }), R: { useEffectEvent: fn => fn, useEffect: fn => fn() }, Eg: () => {}, callback: () => {} };
    const result = vm.runInNewContext(executable + ';thread("id-1","local","/local/id-1","?view=1")', context);
    assert.equal(messages.length, 0, 'pure classification must not report navigation');
    vm.runInNewContext('ActiveRouter()', context);
    assert.equal(result.conversationId, 'id-1');
    assert.equal(result.pathname, '/local/id-1');
    assert.equal(result.search, '?view=1');
    assert.equal(messages[0][1].path, '/local/id-1?view=1');
    assert.equal(initializes, 1);
    assert.equal(messages[0][0], 'codex-tabs-route-changed');
    patchTabTitles(f.dir, path.join(f.dir, 'host.js'), { parserFn: 'parse', titleFn: 'title', ns: 'v', titleDefault: 'fallback', uriFn: 'uri', schemeConst: 'scheme', authConst: 'auth' }, { skipped: [] });
    assert.equal(f.read('route-scope-a.js'), patched);
    assert.equal(f.read('route-scope-a.js.bak'), route);
});

for (const param of ['e', 'r', 'n', 'i', 's', 'a', '__codexTabsRouteScheme', '$uri']) {
    test(`title parser avoids collisions with parameter ${param}`, (t) => {
        const host = helpers.host.replace(helpers.parser(), helpers.parser(param));
        const f = fixture(t, { 'host.js': host, 'route-scope-a.js': helpers.route, 'use-navigate-to-local-conversation-a.js': helpers.hook });
        const report = { skipped: [] };
        patchTabTitles(f.dir, path.join(f.dir, 'host.js'), {
            parserFn: 'parse', ns: 'v', titleFn: 'title', titleDefault: 'fallback', uriFn: 'uri',
            schemeConst: 'scheme', authConst: 'auth',
        }, report);
        assert.ok(!report.skipped.some(({ id }) => id === 'host-title-route-label-parser'));
        const parse = vm.runInNewContext(f.read('host.js') + ';parse', { URLSearchParams });
        const uri = { scheme: 'openai-codex', authority: 'route', path: '/local/id/Hello%20world', query: 'view=1' };
        assert.deepEqual({ ...parse(uri) }, { path: '/local/id/Hello%20world?view=1', conversationId: 'id', routeLabel: 'Hello world', hostId: 'local' });
        assert.equal(parse({ ...uri, scheme: 'other' }), null);
        assert.equal(parse({ ...uri, authority: 'other' }), null);
    });
}

for (const required of [false, true]) {
    test(`invalid ${required ? 'required' : 'optional'} host patch never writes`, (t) => {
        const f = fixture(t, {});
        const file = path.join(f.dir, 'out', 'extension.js');
        const stock = 'function parse(e){return e}';
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, stock);
        if (required) fs.writeFileSync(file + '.bak', stock);
        const report = { skipped: [] };
        const patch = () => applyPatchSpec({
            id: 'invalid-host', file, required, transform: () => 'function parse(e){let e=1}',
        }, report);
        if (required) assert.throws(patch, /invalid host JavaScript/);
        else {
            assert.equal(patch(), false);
            assert.match(report.skipped[0].reason, /invalid host JavaScript/);
        }
        assert.equal(fs.readFileSync(file, 'utf8'), stock);
        if (required) assert.equal(fs.readFileSync(file + '.bak', 'utf8'), stock);
        else assert.equal(fs.existsSync(file + '.bak'), false);
    });
}

test('history uses the originating panel, preserves the route and ignores stale thread titles', async (t) => {
    const f = fixture(t, { 'host.js': helpers.host, 'route-scope-a.js': helpers.route, 'use-navigate-to-local-conversation-a.js': helpers.hook });
    const hostPath = path.join(f.dir, 'host.js');
    patchHistoryNavigation(f.dir, hostPath, helpers.ids, { skipped: [] });
    patchTabTitles(f.dir, hostPath, helpers.ids, { skipped: [] });
    const { instance: host, calls } = helpers.runHost(f.read('host.js'));
    const panel = { webview: {} };
    host.editorPanels.set(panel, {});
    const pending = new Map();
    host.codexMcpConnection.request = (_, { threadId }) => new Promise(resolve => pending.set(threadId, resolve));
    const click = id => ({ type: 'navigate-in-current-editor-tab', path: '/local/' + id + '?hostId=local', state: { source: 'history' } });
    await host.handleMessage(panel.webview, click('first'));
    await host.handleMessage(panel.webview, click('second'));
    pending.get('second')({ result: { thread: { name: 'Second preview' } } });
    await new Promise(setImmediate);
    assert.equal(panel.title, 'Second preview');
    host.codexTabsNameUpdated('thread/name/updated', { threadId: 'second', threadName: 'Second chat' }, 'local');
    host.codexTabsNameUpdated('thread/name/updated', { threadId: 'first', threadName: 'Stale title' }, 'local');
    pending.get('first')({ result: { thread: { name: 'First chat' } } });
    await new Promise(setImmediate);
    assert.equal(panel.title, 'Second chat');
    assert.deepEqual(calls.map(c => c.message.path), [click('first').path, click('second').path]);
    assert.equal(calls[1].message.state.source, 'history');
    await host.handleMessage({}, click('third'));
    assert.equal(calls[2][0], 'vscode.open');
    assert.equal(calls[2][1].path, '/local/third');
    assert.equal(calls[2][1].query, 'hostId=local');
    host.stock = msg => assert.equal(msg.path, '/projects');
    await host.handleMessage(panel.webview, { type: 'navigate-in-new-editor-tab', path: '/projects' });
});

test('the current native page title reaches the correct router for either effect order and identical titles', t => {
    const f = fixture(t, { 'host.js': helpers.host, 'route-scope-a.js': helpers.route,
        'use-navigate-to-local-conversation-a.js': helpers.hook });
    patchTabTitles(f.dir, path.join(f.dir, 'host.js'), helpers.ids, { skipped: [] });
    const doc = new EventTarget(), events = [], cleanups = [];
    let location = { pathname: '/local/a', search: '?hostId=remote' };
    const context = vm.createContext({
        document: doc, Event, read: () => ({ value: location }), routeAtom: {}, cache: () => [], atom: () => null,
        __codexTabsBusInit() {}, __codexTabsBus: { dispatchMessage: (type, data) => events.push({ type, ...data }) },
        useLocation: () => location, URLSearchParams, R: { useEffectEvent: f => f, useEffect: fn => cleanups.push(fn()) },
        Eg() {}, callback() {},
    });
    vm.runInContext(f.read('document-title-a.js') + f.read('route-scope-a.js').replace(/import\{[^}]+\}from[^;]+;/, ''), context);
    const title = () => vm.runInContext('titleView({title:"Одна тема"})', context);
    const route = () => vm.runInContext('ActiveRouter()', context);
    title(); route();
    for (const cleanup of cleanups.splice(0)) cleanup?.();
    location = { pathname: '/local/b', search: '?hostId=remote' };
    route(); title();
    assert.deepEqual(events.filter(e => e.type === 'codex-tabs-rendered-title').map(e => [e.path, e.title]),
        [['/local/a?hostId=remote', 'Одна тема'], ['/local/b?hostId=remote', 'Одна тема']]);
});

test('draft identity travels in escaped per-document metadata and managed webview lookup is indexed', async t => {
    const f = fixture(t, { 'host.js': helpers.host, 'route-scope-a.js': helpers.route, 'use-navigate-to-local-conversation-a.js': helpers.hook });
    patchTabTitles(f.dir, path.join(f.dir, 'host.js'), helpers.ids, { skipped: [] });
    const { instance } = helpers.runHost(f.read('host.js'));
    delete instance.findPanelByWebview;
    const panel = { webview: {} };
    const nonce = 'test"><img src=x>';
    const document = { uri: helpers.uri('/Codex', new URLSearchParams({ codexOpen: nonce }).toString()) };
    await instance.resolveCustomEditor(document, panel, {});
    assert.equal(instance.codexTabsPanelsByView.get(panel.webview), panel);
    assert.ok(instance.initialRouteMetaTag(panel).includes('content="' + encodeURIComponent(nonce) + '"'));
    assert.ok(!instance.initialRouteMetaTag(panel).includes('<img'));
    const unowned = {};
    instance.editorPanels.set(unowned, { initialRoute: '/local/thread' });
    assert.ok(!instance.initialRouteMetaTag(unowned).includes('codex-tabs-draft-identity'));
    const keys = instance.editorPanels.keys;
    instance.editorPanels.keys = () => assert.fail('indexed lookups must not scan other panels');
    assert.equal(instance.findPanelByWebview(panel.webview), panel);
    instance.editorPanels.keys = keys;
    instance.editorPanels.delete(panel);
    assert.equal(instance.findPanelByWebview(panel.webview), undefined);
});
