'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { patchRouting, checkRouting } = require('../lib/renderer-1201');
const { locate } = require('../lib/bundles-1201');

const route = 'const modules={tSEg(e,t,n){n.d(t,{},{VJ:function({pathname:e,routeTemplate:t,search:n=""}){if(e===m.a)return{pathname:e,routeTemplate:t,search:n,routeKind:"home",projectContext:null};return{routeKind:"other"}}})},F2d0(e,t,n){var d=n("Q840"),p=n("zd8w");n.d(t,{},{L:function(){let ev=(0,a.c)(51),ey=(0,d.gh)(W.u),eb=(0,g.A)(),e_=(0,f.zy)(),ew=(0,f.Zp)(),eI=(0,p.useContext)(y.iL),eC=(0,s.jE)();return null}})},Bc5r(e,t,n){var c=n("TL6G");return c.O1.dispatchMessage("navigate-in-new-editor-tab",r?.replaceCurrentEditor?{path:g,replaceCurrentEditor:!0}:{path:g})}};';
const title = 'const modules={GKsW(e,t,n){function g(e){let t,n,i,r,l,u,p=(0,o.c)(13),{title:g,nativeTitle:y}=e,x=y;return null}n.d(t,{},{Q:g})}};';
const table = 'const routes=[(0,r.jsx)(f.qh,{path:"/"})];';

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tabs-renderer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = { route: path.join(dir, 'route.js'), table: path.join(dir, 'table.js'), title: path.join(dir, 'title.js'), title2: path.join(dir, 'title2.js') };
    files.navigate = files.route;
    for (const [file, text] of [[files.route, route], [files.table, table], [files.title, title], [files.title2, title.replace('GKsW(e,t,n)', 'GKsW(e,a,t)').replaceAll('n.d(t,', 't.d(a,')]]) fs.writeFileSync(file, text);
    const apply = specs => {
        let changed = false;
        for (const spec of specs) {
            const before = fs.readFileSync(spec.file, 'utf8');
            if (spec.verify ? spec.verify(before) : before.includes(spec.marker)) continue;
            const after = spec.transform(before);
            assert.ok(after, spec.id);
            assert.notEqual(after, before, spec.id);
            if (spec.verify) assert.ok(spec.verify(after), spec.id);
            new vm.Script(after);
            fs.writeFileSync(spec.file, after);
            changed = true;
        }
        return changed;
    };
    return { dir, files, apply };
}

test('routing patches every title registration and remains idempotent', t => {
    const { files, apply } = fixture(t);
    assert.deepEqual(Object.values(checkRouting(files)), [false, false, false, false, false]);
    assert.equal(patchRouting(apply, {}, files), true);
    assert.deepEqual(Object.values(checkRouting(files)), [true, true, true, true, true]);
    assert.equal(patchRouting(apply, {}, files), false);
    fs.writeFileSync(files.title2, title);
    assert.equal(checkRouting(files).renderedTitle, false);
});

const titleModules = [
    ['named title export', 'Q840', 'zd8w', title],
    ['inline title export', 'fo2r', 'AApV', 'const modules={GKsW(e,t,n){n.d(t,{},{Q:function(e){let t,n,i,r,l=(0,o.c)(8),{title:g,nativeTitle:y}=e,x=y;return null}})}};'],
];

test('title hook associates an explicit rendered title with its route and cleans up', async t => {
    for (const [label, scopeModule, reactModule, titleModule] of titleModules) {
        await t.test(label, t => {
            const { files, apply } = fixture(t);
            fs.writeFileSync(files.route, route.replace('Q840', scopeModule).replace('zd8w', reactModule));
            fs.writeFileSync(files.title, titleModule);
            patchRouting(apply, {}, files);
            const effects = [], events = [];
            let exported;
            const location = { pathname: '/local/abc', search: '?hostId=ssh' };
            const document = { dispatchEvent: event => events.push(event.type) };
            const requireModule = id => ({ [scopeModule]: { gh: () => ({ value: location }) }, tSEg: { GD: {} }, [reactModule]: { useEffect: effect => effects.push(effect) } })[id];
            requireModule.d = (_target, _unused, value) => { exported = value; };
            vm.runInNewContext(fs.readFileSync(files.title, 'utf8') + ';modules.GKsW({}, {}, requireModule);', { requireModule, document, Event: class { constructor(type) { this.type = type; } }, o: { c: () => [] } });
            exported.Q({ title: 'Actual conversation', nativeTitle: 'Native title' });
            const cleanup = effects[0]();
            assert.equal(document.__codexTabsDocumentTitle.path, '/local/abc?hostId=ssh');
            assert.equal(document.__codexTabsDocumentTitle.title, 'Actual conversation');
            assert.deepEqual(events, ['codex-tabs-document-title']);
            const newer = document.__codexTabsDocumentTitle = { title: 'Newer title' };
            cleanup();
            assert.equal(document.__codexTabsDocumentTitle, newer);
        });
    }
});

test('unknown router shapes fail without rewriting unrelated comparisons', t => {
    const { files, apply } = fixture(t);
    fs.writeFileSync(files.route, route.replace('if(e===m.a)', 'if(e===m.other)'));
    assert.throws(() => patchRouting(apply, {}, files), /route-home-kind/);
    assert.ok(!fs.readFileSync(files.route, 'utf8').includes('/Codex'));
});

test('Rspack discovery finds renamed and co-located chunks and rejects ambiguous routes', t => {
    const { dir } = fixture(t);
    const asyncDir = path.join(dir, 'webview/assets/async');
    fs.mkdirSync(asyncDir, { recursive: true });
    const chunks = [
        ['1234.ab.js', route + title],
        ['785.ee.js', table + 'function trim(d,t){let u=t.maxEntries;if(t.maxBytes){for(let[n,r]of Object.entries(d).reverse()){let a=new TextEncoder()}}}'],
        ['92.df.js', 'let u="composer-retained-documents-v1",c=t??"new-conversation";'],
        ['75.cc.js', title],
        ['94.dd.js', 'const other={routeKind:"home"};'],
    ];
    for (const [name, source] of chunks) fs.writeFileSync(path.join(asyncDir, name), source);
    const files = locate(dir);
    assert.equal(files.route, path.join(asyncDir, '1234.ab.js'));
    assert.equal(files.navigate, files.route);
    assert.equal(files.table, path.join(asyncDir, '785.ee.js'));
    assert.equal(files.draftLimits, files.table);
    assert.equal(files.draftChat, path.join(asyncDir, '92.df.js'));
    assert.deepEqual(new Set([files.title, files.title2]), new Set([files.route, path.join(asyncDir, '75.cc.js')]));
    fs.writeFileSync(path.join(asyncDir, '10.aa.js'), route);
    assert.throws(() => locate(dir), /Ambiguous Codex Rspack chunk: route/);
});

const directRoute = route.replace('VJ:function', 'G:routeScope,Q:function(){},V:function')
    .replace('n.d(t,', 'let routeScope=d.z("RouteScope",{});n.d(t,')
    .replace('var d=n("Q840"),p=n("zd8w");', 'var d=n("fo2r"),p=n("AVZA"),f=n("router");')
    .replace(/let ev=.*?;return null/, 'let ev=0,ey=d.g(W.u),eb=0,e_=f.YW(),ew=f.Ic(),eI=1;let event=(0,p.useEffectEvent)(noop),ref=(0,p.useRef)(null);return null')
    .replace('.O1.dispatchMessage', '.O.dispatchMessage');

test('1212 direct calls propagate the source route, rendered title and history navigation', t => {
    const { files, apply } = fixture(t);
    fs.writeFileSync(files.route, directRoute);
    fs.writeFileSync(files.table, table.replace('f.qh', 'f.Z'));
    assert.equal(patchRouting(apply, {}, files), true);
    assert.equal(patchRouting(apply, {}, files), false);
    assert.ok(Object.values(checkRouting(files)).every(Boolean));
    assert.ok(fs.readFileSync(files.table, 'utf8').includes('f.Z,{path:"/Codex"}'));

    const messages = [], effects = [], document = new EventTarget();
    const scope = {}, location = { pathname: '/local/abc', search: '?hostId=ssh' };
    const imports = {
        fo2r: { g: key => { assert.equal(key, scope); return { value: location }; } },
        AVZA: { useEffect: fn => effects.push(fn), useEffectEvent() {}, useRef() {} },
        router: { YW: () => location, Ic() {} },
        TL6G: { O: { dispatchMessage: (type, detail) => messages.push([type, detail.path, detail.title]) } },
    };
    const load = id => imports[id];
    load.d = (target, _, values) => Object.assign(target, values);
    const context = { document, d: { z: () => scope }, W: { u: scope }, noop() {}, o: { c: () => [] }, Event, r: {}, g: '/local/next', m: { a: '/' } };
    const modules = file => vm.runInNewContext(fs.readFileSync(file, 'utf8') + 'modules', { ...context });
    const navigation = modules(files.route);
    const exported = factory => { const result = {}; factory({}, result, load); return result; };
    imports.tSEg = exported(navigation.tSEg);
    assert.equal(imports.tSEg.V({ pathname: '/Codex' }).routeKind, 'home');
    exported(navigation.F2d0).L();
    const unsubscribe = effects.shift()();
    exported(modules(files.title).GKsW).Q({ title: 'Thread' });
    const cleanup = effects.shift()();
    exported(navigation.Bc5r);
    assert.deepEqual(messages, [
        ['codex-tabs-route-changed', '/local/abc?hostId=ssh', undefined],
        ['codex-tabs-rendered-title', '/local/abc?hostId=ssh', 'Thread'],
        ['navigate-in-current-editor-tab', '/local/next', undefined],
    ]);
    unsubscribe();
    document.dispatchEvent(new Event('codex-tabs-document-title'));
    assert.equal(messages.length, 3);
    cleanup();
});

const route1215 = directRoute.replace('G:routeScope,Q:', 'G:routeScope,N:function(e,t){return e},Q:');

test('1215 accepts the extra export after RouteScope and keeps the title hook bound to G', t => {
    const { files, apply } = fixture(t);
    fs.writeFileSync(files.route, route1215);
    assert.equal(patchRouting(apply, {}, files), true);
    assert.ok(fs.readFileSync(files.title, 'utf8').includes('n("tSEg").G)'));
    assert.equal(patchRouting(apply, {}, files), false);
});

test('direct calls reject mismatched scope and message exports before applying patches', t => {
    const { files, apply } = fixture(t);
    for (const broken of [
        directRoute.replace('G:routeScope', 'G:other'),
        directRoute.replace('.O.dispatch', '.O1.dispatch'),
        route1215.replace('G:routeScope', 'G:routeScopeOther'),
        route1215.replace('n.d(t,', 'n.d(other,'),
    ]) {
        fs.writeFileSync(files.route, broken);
        assert.throws(() => patchRouting(apply, {}, files), /export/);
        assert.equal(fs.readFileSync(files.route, 'utf8'), broken);
    }
});
