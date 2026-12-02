'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const h = require('./helpers.cjs');
const engine = require('../lib/patch-engine');
const { registeredExtension } = require('../lib/registry');
const { locateBundles, checkBundles } = require('../scripts/check-bundles');

function installation(t, host = h.host) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-native-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = {
        'package.json': JSON.stringify({ version: 'test-1' }),
        'out/extension.js': host,
        'webview/assets/route-scope-a.js': h.route,
        'webview/assets/app-main-a.js': h.table,
        'webview/assets/use-navigate-to-local-conversation-a.js': h.hook,
    };
    for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
    }
    return { dir, files, read: file => fs.readFileSync(path.join(dir, file), 'utf8') };
}

function tree(dir) {
    return Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort()
        .filter(file => fs.statSync(path.join(dir, file)).isFile())
        .map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')]));
}

function patchedHost(t) {
    const f = installation(t);
    const { api } = h.load();
    const report = api.patchCodex(f.dir);
    assert.deepEqual(Array.from(report.skipped), []);
    return { ...f, ...h.runHost(f.read('out/extension.js')) };
}

function panel() { return { webview: {} }; }
function document(n) { return { uri: h.uri('/Codex', 'codexOpen=' + n) }; }

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

test('dry-run plans all required changes without writing files or backups', t => {
    const f = installation(t);
    const before = tree(f.dir);
    const report = h.load().api.patchCodex(f.dir, { dryRun: true });
    assert.equal(report.patched, true);
    assert.ok(report.files.length >= 4);
    assert.deepEqual(tree(f.dir), before);
});

test('a late required title notification failure leaves the entire install untouched', t => {
    const f = installation(t, h.host.replace('onRawNotification:', 'unknownNotification:'));
    const before = tree(f.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir), /required patch failed: host-title-name-notification/);
    assert.deepEqual(tree(f.dir), before);
});

test('owned originals survive repeated application and restore exactly', t => {
    const f = installation(t);
    const { api } = h.load();
    api.patchCodex(f.dir);
    const first = tree(f.dir);
    assert.equal(api.patchCodex(f.dir).patched, false);
    assert.deepEqual(tree(f.dir), first);
    const restored = engine.restoreOwnedBackups(f.dir);
    assert.ok(restored.restored.length >= 4);
    for (const [file, original] of Object.entries(f.files)) assert.equal(f.read(file), original);
    assert.deepEqual(engine.restoreOwnedBackups(f.dir).restored, []);
});

test('a foreign generic backup is preserved and never used as an original', t => {
    const f = installation(t);
    fs.writeFileSync(path.join(f.dir, 'out/extension.js.bak'), 'foreign backup');
    h.load().api.patchCodex(f.dir);
    engine.restoreOwnedBackups(f.dir);
    assert.equal(f.read('out/extension.js'), h.host);
    assert.equal(f.read('out/extension.js.bak'), 'foreign backup');
});

test('an occupied transaction lock causes no writes and remains owned by its holder', t => {
    const f = installation(t);
    fs.writeFileSync(path.join(f.dir, '.codex-tabs.lock'), 'another window');
    const before = tree(f.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir), /transaction is busy/);
    assert.deepEqual(tree(f.dir), before);
});

test('a write failure rolls back committed files and cleans only transaction state', t => {
    const f = installation(t);
    const before = tree(f.dir);
    const rename = fs.renameSync;
    let count = 0;
    fs.renameSync = (...args) => {
        if (++count === 2) throw new Error('injected rename failure');
        return rename(...args);
    };
    try { assert.throws(() => h.load().api.patchCodex(f.dir), /injected rename failure/); }
    finally { fs.renameSync = rename; }
    assert.ok(count >= 3, 'the first committed file must be rolled back');
    assert.deepEqual(tree(f.dir), before);
});

test('a changed discovery input invalidates a prepared transaction before any write', t => {
    const f = installation(t);
    const report = h.load().api.planPatches(f.dir);
    fs.appendFileSync(path.join(f.dir, 'webview/assets/use-navigate-to-local-conversation-a.js'), '// external update');
    const before = tree(f.dir);
    assert.throws(() => engine.commitPlan(f.dir, report, report.plan.originals, report.plan.observations), /changed during patch preparation/);
    assert.deepEqual(tree(f.dir), before);
});

test('externally modified owned files are refused by apply and restore', t => {
    const f = installation(t);
    const { api } = h.load();
    api.patchCodex(f.dir);
    fs.appendFileSync(path.join(f.dir, 'out/extension.js'), '// foreign writer');
    const before = tree(f.dir);
    assert.throws(() => api.patchCodex(f.dir), /changed externally/);
    assert.throws(() => engine.restoreOwnedBackups(f.dir), /Refusing to overwrite modified file/);
    assert.deepEqual(tree(f.dir), before);
});

test('native custom documents retain separate routes and titles after restore', async t => {
    const { instance: host, store } = patchedHost(t);
    const docs = [document(1), document(2)];
    const panels = [panel(), panel()];
    await Promise.all(docs.map((doc, i) => host.resolveCustomEditor(doc, panels[i], {})));
    assert.notEqual(host.editorPanels.get(panels[0]).codexTabsKey, host.editorPanels.get(panels[1]).codexTabsKey);
    await host.codexTabsSetRoute(panels[0], '/local/first?view=one&hostId=local', 'first', 'local');
    await host.codexTabsSetRoute(panels[1], '/local/second?view=two', 'second', 'local');
    assert.equal(store.size, 2);
    const restored = [panel(), panel()];
    await Promise.all(docs.map((doc, i) => host.resolveCustomEditor(doc, restored[i], {})));
    assert.equal(host.editorPanels.get(restored[0]).initialRoute, '/local/first?view=one&hostId=local');
    assert.equal(host.editorPanels.get(restored[1]).initialRoute, '/local/second?view=two');
    assert.equal(restored[0].title, 'Name first');
    assert.equal(restored[1].title, 'Name second');
});

test('remote route and query restore without a local thread read', async t => {
    const { instance: host } = patchedHost(t);
    const doc = document(1), first = panel(), restored = panel();
    await host.resolveCustomEditor(doc, first, {});
    host.codexMcpConnection.request = () => assert.fail('remote route must not read a local thread');
    await host.codexTabsSetRoute(first, '/remote/remote-id?hostId=server&view=1', null, 'server');
    await host.resolveCustomEditor(doc, restored, {});
    assert.equal(host.editorPanels.get(restored).initialRoute, '/remote/remote-id?hostId=server&view=1');
    assert.equal(host.editorPanels.get(restored).codexTabsHost, 'server');
    assert.equal(restored.title, 'Codex');
});

test('a rename wins over an older pending title read and affects only its host', async t => {
    const { instance: host } = patchedHost(t);
    const local = panel(), remote = panel();
    host.editorPanels.set(local, { initialRoute: '/Codex' });
    host.editorPanels.set(remote, { codexTabsThread: 'same', codexTabsHost: 'remote' });
    remote.title = 'Remote';
    const read = deferred();
    host.codexMcpConnection.request = () => read.promise;
    const pending = host.codexTabsSetRoute(local, '/local/same?view=1', 'same', 'local');
    host.codexTabsNameUpdated('thread/name/updated', { threadId: 'same', threadName: ' Renamed ' }, 'local');
    read.resolve({ result: { thread: { name: 'Stale read' } } });
    await pending;
    assert.equal(local.title, 'Renamed');
    assert.equal(remote.title, 'Remote');
});

test('a closed panel cannot receive a pending title read', async t => {
    const { instance: host } = patchedHost(t);
    const p = panel(), read = deferred();
    host.editorPanels.set(p, {});
    host.codexMcpConnection.request = () => read.promise;
    const pending = host.codexTabsSetRoute(p, '/local/id', 'id', 'local');
    host.editorPanels.delete(p);
    read.resolve({ result: { thread: { name: 'Too late' } } });
    await pending;
    assert.equal(p.title, 'Codex');
});

test('verifier fails when the native home URI changes despite preserved markers', t => {
    const f = installation(t);
    h.load().api.patchCodex(f.dir);
    const wrapper = path.join(f.dir, 'wrapper.js');
    fs.writeFileSync(wrapper, fs.readFileSync(h.source, 'utf8'));
    const files = locateBundles(f.dir);
    assert.ok(Object.values(checkBundles(files, wrapper)).every(Boolean));
    fs.writeFileSync(wrapper, fs.readFileSync(h.source, 'utf8').replace("Uri.file('/Codex')", "Uri.file('/Broken')"));
    assert.equal(checkBundles(files, wrapper).separateHomeDocuments, false);
    fs.writeFileSync(path.join(f.dir, 'webview/assets/route-scope-a.js'), h.route);
    assert.equal(checkBundles(files, wrapper).homeRoute, false);
});

test('registry selects its registered path instead of a coexisting newer directory', t => {
    const f = installation(t);
    const selected = path.join(f.dir, 'selected');
    fs.mkdirSync(selected);
    fs.mkdirSync(path.join(f.dir, 'newer-unregistered'));
    fs.writeFileSync(path.join(f.dir, 'extensions.json'), JSON.stringify([{ identifier: { id: 'OpenAI.ChatGPT' }, version: 'selected-version', location: { scheme: 'file', path: selected } }]));
    assert.deepEqual(registeredExtension('openai.chatgpt', f.dir), { dir: selected, version: 'selected-version' });
    assert.equal(h.load({ extensions: { getExtension: () => ({ extensionPath: selected }) } }).api.helpers.registeredCodexDir(), selected);
});

test('same registered installation through a symlink does not require a reload', t => {
    const f = installation(t);
    const alias = path.join(f.dir, 'alias');
    fs.symlinkSync(f.dir, alias, 'dir');
    fs.utimesSync(path.join(f.dir, 'out/extension.js'), new Date(0), new Date(0));
    const { api } = h.load({ extensions: { getExtension: () => ({ extensionPath: alias, packageJSON: { version: 'test-1' } }) } });
    assert.equal(api.helpers.reloadRequired(f.dir, 'test-1'), null);
});

function commandHarness(t, f) {
    const timers = [], calls = [], errors = [];
    const vscode = {
        Uri: { file: p => h.uri(p) }, ViewColumn: { Active: -1 },
        extensions: { getExtension: () => ({ extensionPath: f.dir, packageJSON: { version: 'test-1' } }) },
        commands: { executeCommand: async (...args) => calls.push(args) },
        window: { activeTextEditor: { viewColumn: 3 }, showWarningMessage: async () => 'Открыть как есть', showInformationMessage: async () => undefined, showErrorMessage: message => errors.push(message) },
    };
    const loaded = h.load(vscode, { setTimeout: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; }, clearTimeout: () => {} });
    t.after(() => loaded.api.deactivate());
    return { ...loaded, timers, calls, errors };
}

test('an early hotkey waits for patching and opens unique native non-preview home documents', async t => {
    const f = installation(t), harness = commandHarness(t, f);
    const opening = harness.api.helpers.openCodexTab();
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.timers[0].ms, 1500);
    harness.timers.shift().callback();
    await opening;
    await harness.api.helpers.openCodexTab(2);
    assert.equal(harness.calls.length, 2);
    const [first, second] = harness.calls;
    assert.equal(first[0], 'vscode.openWith');
    assert.equal(first[2], 'chatgpt.conversationEditor');
    assert.equal(first[1].path, '/Codex');
    assert.equal(first[1].authority, 'route');
    assert.equal(first[1].scheme, 'openai-codex');
    assert.match(first[1].query, /^codexOpen=.+/);
    assert.notEqual(first[1].toString(), second[1].toString());
    assert.equal(first[3].preview, false);
    assert.equal(first[3].viewColumn, 3);
    assert.equal(second[3].viewColumn, 2);
});

test('a failed early patch opens nothing and a later hotkey retries successfully', async t => {
    const f = installation(t, h.host.replace('onRawNotification:', 'unknownNotification:'));
    const harness = commandHarness(t, f);
    const opening = harness.api.helpers.openCodexTab();
    harness.timers.shift().callback();
    await opening;
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.errors.length, 1);
    assert.equal(harness.timers[0].ms, 3000);
    fs.writeFileSync(path.join(f.dir, 'out/extension.js'), h.host);
    const retry = harness.api.helpers.openCodexTab();
    const settle = harness.timers.find(timer => timer.ms === 1500);
    assert.ok(settle);
    settle.callback();
    await retry;
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0][0], 'vscode.openWith');
});

test('installed verifier requires the registered wrapper to be a symlink to this checkout', t => {
    const f = installation(t);
    h.load().api.patchCodex(f.dir);
    const wrapper = path.join(f.dir, 'wrapper');
    const alias = path.join(f.dir, 'registered-wrapper');
    fs.mkdirSync(wrapper);
    fs.writeFileSync(path.join(wrapper, 'extension.js'), fs.readFileSync(h.source));
    fs.writeFileSync(path.join(wrapper, 'package.json'), JSON.stringify({ version: 'test-wrapper' }));
    fs.symlinkSync(wrapper, alias, 'dir');
    let registered = alias;
    const filename = path.join(h.root, 'scripts/verify-installed.js');
    const requireLocal = createRequire(filename);
    const context = { module: { exports: {} }, require: id => id === '../lib/registry'
        ? { registeredExtension: id => id === 'openai.chatgpt' ? { dir: f.dir, version: 'test-1' } : { dir: registered, version: 'test-wrapper' } }
        : requireLocal(id), __dirname: path.dirname(filename), console };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    const { verifyInstalled } = context.module.exports;
    assert.equal(verifyInstalled(wrapper).ok, true);
    registered = wrapper;
    const copied = verifyInstalled(wrapper);
    assert.equal(copied.ok, false);
    assert.equal(copied.checks.linkedCheckout, false);
});

for (const [name, entries] of [
    ['duplicate registrations', [{ identifier: { id: 'openai.chatgpt' }, version: '1', relativeLocation: 'first' }, { identifier: { id: 'openai.chatgpt' }, version: '2', relativeLocation: 'second' }]],
    ['a non-file URI', [{ identifier: { id: 'openai.chatgpt' }, version: '1', location: { scheme: 'remote', path: '/extension' } }]],
    ['relative traversal', [{ identifier: { id: 'openai.chatgpt' }, version: '1', relativeLocation: '../outside' }]],
    ['a missing version', [{ identifier: { id: 'openai.chatgpt' }, relativeLocation: 'selected' }]],
]) {
    test(`registry refuses ${name}`, t => {
        const f = installation(t);
        fs.writeFileSync(path.join(f.dir, 'extensions.json'), JSON.stringify(entries));
        assert.equal(registeredExtension('openai.chatgpt', f.dir), null);
    });
}

test('CLI dry-run, apply and restore use only the explicit fixture directory', t => {
    const { spawnSync } = require('node:child_process');
    const f = installation(t), before = tree(f.dir);
    const run = (script, ...args) => spawnSync(process.execPath, [path.join(h.root, 'scripts', script), f.dir, ...args], { encoding: 'utf8' });
    const dryRun = run('apply-patches.js', '--dry-run');
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.equal(JSON.parse(dryRun.stdout).dryRun, true);
    assert.deepEqual(tree(f.dir), before);
    const applied = run('apply-patches.js');
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).patched, true);
    const restored = run('restore-backups.js');
    assert.equal(restored.status, 0, restored.stderr);
    for (const [file, text] of Object.entries(f.files)) assert.equal(f.read(file), text);
});

test('linking uses the registered wrapper path, preserves its VSIX and is idempotent', t => {
    const { linkCheckout } = require('../scripts/link-checkout');
    const f = installation(t);
    const checkout = path.join(f.dir, 'checkout'), cursor = path.join(f.dir, 'cursor');
    const extensions = path.join(cursor, 'extensions'), installed = path.join(extensions, 'registered-wrapper');
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ publisher: 'aogoro', name: 'codex-tabs', version: 'test-1' }));
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, '.vsixmanifest'), '<metadata/>');
    fs.writeFileSync(path.join(installed, 'extension.js'), 'original VSIX');
    const registration = JSON.stringify([{ identifier: { id: 'aogoro.codex-tabs' }, version: 'test-1', relativeLocation: path.basename(installed) }]);
    fs.writeFileSync(path.join(extensions, 'extensions.json'), registration);
    const result = linkCheckout(checkout, cursor);
    assert.equal(result.installed, installed);
    assert.equal(fs.lstatSync(installed).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(installed), fs.realpathSync(checkout));
    assert.equal(fs.readFileSync(path.join(result.backup, 'extension.js'), 'utf8'), 'original VSIX');
    assert.equal(fs.readFileSync(path.join(installed, '.vsixmanifest'), 'utf8'), '<metadata/>');
    assert.equal(fs.readFileSync(path.join(extensions, 'extensions.json'), 'utf8'), registration);
    assert.equal(linkCheckout(checkout, cursor).backup, undefined);
});

test('linking refuses a registration outside the extension root without changing it', t => {
    const { linkCheckout } = require('../scripts/link-checkout');
    const f = installation(t), cursor = path.join(f.dir, 'cursor');
    fs.mkdirSync(path.join(cursor, 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(cursor, 'extensions/extensions.json'), JSON.stringify([{ identifier: { id: 'aogoro.codex-tabs' }, version: 'test-1', location: { scheme: 'file', path: f.dir } }]));
    const before = tree(f.dir);
    assert.throws(() => linkCheckout(f.dir, cursor), /Install the Codex Tabs VSIX/);
    assert.deepEqual(tree(f.dir), before);
});
