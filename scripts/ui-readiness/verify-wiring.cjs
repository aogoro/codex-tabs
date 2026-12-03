'use strict';

// Synthetic filesystem/provider only. Never arms a real installation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createReadinessHost, patchHost, patchRenderer } = require('../../lib/ui-readiness');
const { hash, implementationFingerprint } = require('../../lib/patch-engine');
const { armInstallation } = require('./arm.cjs');

async function verify() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-readiness-wiring-')));
    try {
        const stateDir = path.join(root, '.codex-tabs');
        fs.mkdirSync(stateDir, { mode: 0o700 });
        fs.writeFileSync(path.join(stateDir, 'owner.json'), JSON.stringify({ owner: 'codex-tabs', version: 2 }));
        const bytes = 'synthetic native file';
        const digest = hash(bytes);
        fs.writeFileSync(path.join(root, 'native.js'), bytes);
        fs.writeFileSync(path.join(stateDir, digest + '.original'), bytes);
        fs.writeFileSync(path.join(stateDir, 'manifest.json'), JSON.stringify({
            version: 2, complete: true, codexVersion: '26.1123.92249', implementation: implementationFingerprint(),
            files: [{ file: 'native.js', backup: '.codex-tabs/' + digest + '.original', originalHash: digest, appliedHash: digest }],
        }));
        let clock = Date.now(), unlinks = 0;
        const logs = [];
        const provider = { extensionUri: { fsPath: root }, editorPanels: new Map(), findPanelByWebview: view => view.panel };
        const io = { ...fs.promises, unlink: async file => { unlinks++; await fs.promises.unlink(file); } };
        const dependencies = { io, now: () => clock, log: value => logs.push(value), memory: () => ({heapUsed: 11, rss: 22}) };
        const view = {};
        const blocked = createReadinessHost(provider, { ...dependencies, io: {...io, realpath: () => new Promise(() => {})} });
        blocked.prepare();
        assert.equal(blocked.meta({}, 'sidebar', clock), '');
        assert.equal(typeof blocked.meta({}, 'sidebar', clock), 'string');
        assert.equal(blocked.meta({}, 'panel', clock), '');
        const unarmed = createReadinessHost(provider, dependencies);
        await unarmed.prepare();
        assert.equal(await unarmed.meta(view, 'sidebar', clock), '');
        assert.equal(armInstallation(root).armed, true);
        clock = Date.now();
        assert.equal(fs.statSync(path.join(stateDir, 'ui-readiness.arm')).size, 0);
        // Negative result is cached for this provider, so arming takes effect in a new provider.
        assert.equal(await unarmed.meta({}, 'sidebar', clock), '');
        const host = createReadinessHost(provider, dependencies);
        await host.prepare();
        const repeat = {};
        const [first, pending] = await Promise.all([host.meta(view, 'sidebar', clock), host.meta(repeat, 'sidebar', clock)]);
        assert.match(first, /native-panel:1:/);
        assert.match(pending, /native-panel:2:/);
        assert.equal(await host.meta({}, 'sidebar', clock), '');
        assert.equal(unlinks, 1);
        const start = { type: 'codex-tabs-ui-readiness', milestone: 'renderer-start', elapsedMs: 0, sequence: 1, documentAgeMs: 2, rendererHeapBytes: null };
        host.receive(view, {...start, unexpected: 'synthetic private data'});
        host.receive(view, {...start, elapsedMs: Infinity});
        host.receive({}, start);
        assert.equal(logs.length, 0);
        host.receive(view, start);
        assert.equal(logs[0].observation, 'first');
        assert.equal(logs[0].hostHeapUsedBytes, 11);
        assert.equal(logs[0].rendererHeapBytes, null);

        host.receive(repeat, start);
        assert.equal(logs[1].observation, 'repeat');
        assert.equal(await host.meta({}, 'sidebar', clock), '');
        const editor = { panel: {} };
        provider.editorPanels.set(editor.panel, { codexTabsDocumentId: 'synthetic-document' });
        assert.match(await host.meta(editor, 'panel', clock), /editor-tab:1:/);
        assert.equal(await host.meta({panel:{}}, 'panel', clock), '');
        for (let sequence = 2; sequence <= 40; sequence++) {
            host.receive(view, {type:start.type, milestone:'history-messages-visible', elapsedMs:1, sequence});
        }
        assert.equal(logs.filter(log => log.observation === 'first' && log.surface === 'native-panel').length, 32);
        clock += 86400001;
        assert.equal(await host.meta({}, 'panel', clock), '');
        assert.equal(await host.meta(editor, 'panel', clock), '');
        host.receive(editor, start);
        assert.equal(logs.some(log => log.surface === 'editor-tab'), false);
        assert.equal(/synthetic|private/.test(JSON.stringify(logs)), false);
        const minimal = 'class P{constructor(uri,connection){this.extensionUri=uri;this.codexMcpConnection=connection;}webviewMetaTags(){return "native metadata"}async initializeWebview(v,role,closed){v.html=await html(this.webviewMetaTags(v))}}';
        function end(source, at) { let depth=0; for(let i=at;i<source.length;i++){if(source[i]==='{')depth++;if(source[i]==='}'&&!--depth)return i;} }
        const patched = patchHost(minimal, end, 'v');
        new vm.Script(patched);
        const runtime = vm.runInNewContext(patched + ';new P({fsPath:root},null)', {
            root, require: id => id === 'node:fs' ? {promises: {realpath: () => new Promise(() => {})}} : require(id),
            v: {}, html: async value => value, console, process,
        });
        const webview = {};
        await Promise.race([runtime.initializeWebview(webview,'sidebar'), new Promise((resolve,reject) => {
            const timer = setTimeout(() => reject(new Error('Diagnostic IO blocked native HTML')), 1000);
            timer.unref();
        })]);
        assert.equal(webview.html, 'native metadata');
        assert.ok(patched.includes("v.window.createOutputChannel('Codex Tabs Performance',{log:true})"));
        assert.ok(patched.includes('this.webviewMetaTags(v)+this.codexTabsUiReadinessMeta(v,role,__codexTabsUiStarted)'));
        const renderer = patchRenderer('function routeEffect(){bus.dispatchMessage(`codex-tabs-route-changed`,{path,__codexTabsRouteBridgeV3:true});}', 'bus');
        new vm.Script(renderer);
        const context = { document: {querySelector: () => null} };
        vm.runInNewContext(renderer + ';__codexTabsUiReadinessV1({dispatchMessage(){throw Error("unarmed dispatch")}});', context);
        console.log(JSON.stringify({ok:true, scope:'offline-provider-wiring', checks:[
            'arm-empty-fingerprint-validated', 'unarmed-promise-cached', 'one-shot-claim', 'first-repeat-on-start',
            'at-most-two-probes-per-surface', 'tracked-editor-only', 'strict-message-allowlist',
            'view-message-budget', 'ttl-rechecked-after-claim', 'sanitized-memory', 'html-splice', 'unarmed-no-observers', 'pending-fs-never-blocks-html',
        ]}));
    } finally { fs.rmSync(root, {recursive:true, force:true}); }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
