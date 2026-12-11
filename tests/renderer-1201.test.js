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
