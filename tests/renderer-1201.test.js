'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { patchRouting, checkRouting } = require('../lib/renderer-1201');
const { forVersion, locate } = require('../lib/bundles-1201');

const route = 'const modules={tSEg(e,t,n){n.d(t,{},{VJ:function({pathname:e,routeTemplate:t,search:n=""}){if(e===m.a)return{pathname:e,routeTemplate:t,search:n,routeKind:"home",projectContext:null};return{routeKind:"other"}}})},F2d0(e,t,n){n.d(t,{},{L:function(){let ev=(0,a.c)(51),ey=(0,d.gh)(W.u),eb=(0,g.A)(),e_=(0,f.zy)(),ew=(0,f.Zp)(),eI=(0,p.useContext)(y.iL),eC=(0,s.jE)();return null}})},Bc5r(e,t,n){return c.O1.dispatchMessage("navigate-in-new-editor-tab",r?.replaceCurrentEditor?{path:g,replaceCurrentEditor:!0}:{path:g})}};';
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
    assert.equal(patchRouting(apply, {}, files, 'Q840'), true);
    assert.deepEqual(Object.values(checkRouting(files)), [true, true, true, true, true]);
    assert.equal(patchRouting(apply, {}, files, 'Q840'), false);
    fs.writeFileSync(files.title2, title);
    assert.equal(checkRouting(files).renderedTitle, false);
});

const titleModules = [
    ['26.1201.41126', title],
    ['26.1204.51411', 'const modules={GKsW(e,t,n){n.d(t,{},{Q:function(e){let t,n,i,r,l=(0,o.c)(8),{title:g,nativeTitle:y}=e,x=y;return null}})}};'],
];

test('title hook associates an explicit rendered title with its route and cleans up', async t => {
    for (const [version, titleModule] of titleModules) {
        await t.test(version, t => {
            const { dir, files, apply } = fixture(t);
            const build = forVersion(version);
            const bundles = locate(dir, build);
            const titlePaths = Object.entries(bundles).filter(([key]) => key.startsWith('title')).map(([, file]) => file);
            assert.equal(titlePaths.length, 24);
            assert.equal(new Set(titlePaths).size, titlePaths.length);
            fs.writeFileSync(files.title, titleModule);
            patchRouting(apply, {}, files, build.scopeModule);
            const effects = [], events = [];
            let exported;
            const location = { pathname: '/local/abc', search: '?hostId=ssh' };
            const document = { dispatchEvent: event => events.push(event.type) };
            const requireModule = id => ({ [version === '26.1204.51411' ? 'xIlt' : 'Q840']: { gh: () => ({ value: location }) }, tSEg: { GD: {} }, zd8w: { useEffect: effect => effects.push(effect) } })[id];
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
    assert.throws(() => patchRouting(apply, {}, files, 'Q840'), /route-home-kind/);
    assert.ok(!fs.readFileSync(files.route, 'utf8').includes('/Codex'));
});
