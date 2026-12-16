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
        'webview/assets/route-scope-a.js': h.nativeRoute,
        'webview/assets/app-main-a.js': h.nativeTable,
        'webview/assets/document-title-a.js': h.documentTitle,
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

function patchedHost(t, source) {
    const f = installation(t, source);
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
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs')), false);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs.lock')), false);
});

test('a late required title notification failure leaves the entire install untouched', t => {
    const f = installation(t, h.host.replace('onRawNotification:', 'unknownNotification:'));
    const before = tree(f.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir), /required patch failed: host-title-name-notification/);
    assert.deepEqual(tree(f.dir), before);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs')), false);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs.lock')), false);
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
    fs.writeFileSync(path.join(f.dir, '.codex-tabs.lock'), JSON.stringify({ pid: process.pid, token: 'a'.repeat(32) }));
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
        if (args[1].endsWith('.js') && ++count === 2) throw new Error('injected rename failure');
        return rename(...args);
    };
    try { assert.throws(() => h.load().api.patchCodex(f.dir), /injected rename failure/); }
    finally { fs.renameSync = rename; }
    assert.ok(count >= 3, 'the first committed file must be rolled back');
    for (const [file, text] of Object.entries(before)) assert.equal(f.read(file), text);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs.lock')), false);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs/journal.json')), false);
    assert.ok(fs.readdirSync(path.join(f.dir, '.codex-tabs')).some(file => file.endsWith('.original')), 'verified originals remain available after rollback');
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
    assert.equal(restored.title, 'Conversation');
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
    assert.equal(p.title, 'Conversation');
});

test('verifier fails when the native home URI changes despite preserved markers', t => {
    const f = installation(t);
    h.load().api.patchCodex(f.dir);
    const wrapper = path.join(f.dir, 'wrapper.js');
    fs.writeFileSync(wrapper, fs.readFileSync(h.source, 'utf8'));
    const files = locateBundles(f.dir);
    const checks = checkBundles(files, wrapper);
    assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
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
    const timers = [], calls = [], errors = [], workers = [];
    // Existing owned state keeps directory identity stable during patching.
    // Watch notifications are tested separately in startup-worker.test.js.
    const state = path.join(f.dir, '.codex-tabs');
    if (!fs.existsSync(state)) {
        fs.mkdirSync(state);
        fs.writeFileSync(path.join(state, 'owner.json'), JSON.stringify({ owner: 'codex-tabs', version: 2 }));
    }
    const { Worker } = require('node:worker_threads');
    class TrackingWorker extends Worker {
        constructor(...args) { super(...args); workers.push(this); }
    }
    const watch = () => {
        const watcher = new (require('node:events').EventEmitter)();
        watcher.close = () => {};
        return watcher;
    };
    const vscode = {
        Uri: { file: p => h.uri(p) }, ViewColumn: { Active: -1 },
        extensions: { getExtension: () => ({ extensionPath: f.dir, packageJSON: { version: 'test-1' } }) },
        commands: { executeCommand: async (...args) => calls.push(args) },
        window: { activeTextEditor: { viewColumn: 3 }, showWarningMessage: async () => 'Открыть как есть', showInformationMessage: async () => undefined, showErrorMessage: message => errors.push(message) },
    };
    const loaded = h.load(vscode, { requireOverrides: { 'node:worker_threads': { Worker: TrackingWorker }, fs: { ...fs, watch } }, setTimeout: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; }, clearTimeout: () => {} });
    t.after(() => loaded.api.deactivate());
    return { ...loaded, timers, calls, errors, workers };
}

test('an early hotkey waits for patching and opens unique native non-preview home documents', async t => {
    const f = installation(t), harness = commandHarness(t, f);
    const opening = harness.api.helpers.openCodexTab();
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.workers.length, 1, 'the early hotkey must wait for background verification');
    await opening;
    await harness.api.helpers.openCodexTab(2);
    assert.equal(harness.calls.length, 2);
    const [first, second] = harness.calls;
    assert.equal(first[0], 'vscode.openWith');
    assert.equal(first[2], 'chatgpt.conversationEditor');
    assert.equal(first[3].preview, false);
    assert.equal(first[1].path, '/Codex');
    assert.equal(first[1].authority, 'route');
    assert.equal(first[1].scheme, 'openai-codex');
    assert.match(first[1].query, /^codexOpen=.+/);
    assert.notEqual(first[1].toString(), second[1].toString());
    assert.equal(first[3].preserveFocus, false);
    assert.equal(first[3].viewColumn, 3);
    assert.equal(second[3].viewColumn, 2);
});

test('a failed early patch opens nothing and a later hotkey retries successfully', async t => {
    const f = installation(t, h.host.replace('onRawNotification:', 'unknownNotification:'));
    const harness = commandHarness(t, f);
    const opening = harness.api.helpers.openCodexTab();
    await opening;
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.errors.length, 1);
    assert.equal(harness.timers[0].ms, 3000);
    fs.writeFileSync(path.join(f.dir, 'out/extension.js'), h.host);
    const retry = harness.api.helpers.openCodexTab();
    assert.equal(harness.workers.length, 2, 'the failed verification must be retried in a new worker');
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

test('a null local host from the route bridge is normalized before title lookup', async t => {
    const { instance: host } = patchedHost(t), p = panel();
    host.editorPanels.set(p, {});
    await host.codexTabsSetRoute(p, '/local/id?view=1', 'id', null);
    assert.equal(host.editorPanels.get(p).codexTabsHost, 'local');
    assert.equal(p.title, 'Name id');
});

test('history with a remote host query never reads its thread on the local connection', async t => {
    const { instance: host, calls } = patchedHost(t), p = panel();
    const doc = document(1);
    await host.resolveCustomEditor(doc, p, {});
    const reads = [];
    host.codexMcpConnection.request = (...args) => { reads.push(args); return Promise.resolve({ result: { thread: { name: 'Wrong local title' } } }); };
    const route = '/local/remote-id?hostId=server&view=1';
    await host.handleMessage(p.webview, { type: 'navigate-in-current-editor-tab', path: route });
    assert.equal(host.editorPanels.get(p).codexTabsHost, 'server');
    assert.deepEqual(reads, []);
    assert.equal(host.editorPanels.get(p).initialRoute, route);
    assert.equal(calls[0].message.path, route);
    assert.equal(p.title, 'Conversation');
    const restored = panel();
    await host.resolveCustomEditor(doc, restored, {});
    assert.equal(host.editorPanels.get(restored).initialRoute, route);
    assert.equal(host.editorPanels.get(restored).codexTabsHost, 'server');
    assert.deepEqual(reads, []);
});

function interruptCommit(f) {
    const { spawnSync } = require('node:child_process');
    const script = `
        const fs = require('node:fs');
        const path = require('node:path');
        const [root, installation] = process.argv.slice(1);
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            rename(from, to);
            if (to === path.join(installation, 'webview/assets/route-scope-a.js')) process.kill(process.pid, 'SIGKILL');
        };
        require(path.join(root, 'extension.js')).patchCodex(installation);
    `;
    const child = spawnSync(process.execPath, ['-e', script, h.root, f.dir], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.notEqual(f.read('webview/assets/route-scope-a.js'), f.files['webview/assets/route-scope-a.js']);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs/journal.json')), true);
}

test('dry-run refuses a killed transaction without changing pending recovery files', t => {
    const f = installation(t);
    interruptCommit(f);
    const before = tree(f.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir, { dryRun: true }), /pending|recovery|interrupted/i);
    assert.deepEqual(tree(f.dir), before);
});

test('an interrupted commit is recovered before retry and originals remain restorable', t => {
    const f = installation(t);
    interruptCommit(f);
    const report = h.load().api.patchCodex(f.dir);
    assert.equal(report.patched, true);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs/journal.json')), false);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs.lock')), false);
    engine.restoreOwnedBackups(f.dir);
    for (const [file, text] of Object.entries(f.files)) assert.equal(f.read(file), text);
});

test('recovery preserves a foreign write and keeps all evidence for manual recovery', t => {
    const f = installation(t);
    interruptCommit(f);
    fs.writeFileSync(path.join(f.dir, 'webview/assets/route-scope-a.js'), 'foreign write after crash');
    const evidence = tree(f.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir), /changed|foreign|recovery|recover/i);
    assert.equal(f.read('webview/assets/route-scope-a.js'), 'foreign write after crash');
    for (const [file, text] of Object.entries(evidence)) {
        if (file === '.codex-tabs.lock') continue;
        assert.equal(f.read(file), text, 'must preserve recovery evidence: ' + file);
    }
});

test('an unknown lock is preserved rather than reclaimed by age', t => {
    const f = installation(t);
    fs.writeFileSync(path.join(f.dir, '.codex-tabs.lock'), 'not an owned lock');
    const before = tree(f.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir), /unrecognised/i);
    assert.deepEqual(tree(f.dir), before);
});

test('tampered original backups block both apply and restore without writes', t => {
    const f = installation(t), { api } = h.load();
    api.patchCodex(f.dir);
    const state = engine.readState(f.dir);
    fs.writeFileSync(path.join(f.dir, state.files[0].backup), 'tampered original');
    const before = tree(f.dir);
    assert.throws(() => api.patchCodex(f.dir), /Backup integrity failed/);
    assert.throws(() => engine.restoreOwnedBackups(f.dir), /Backup integrity failed/);
    assert.deepEqual(tree(f.dir), before);
});

test('state and target symlinks are refused before their destinations can be written', t => {
    const f = installation(t), outside = installation(t);
    fs.symlinkSync(outside.dir, path.join(f.dir, '.codex-tabs'), 'dir');
    const before = tree(outside.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir), /Symlinks are forbidden/);
    assert.deepEqual(tree(outside.dir), before);
    assert.throws(() => engine.safePath(f.dir, '../outside'), /Invalid backup path/);
});

test('an unchanged owned installation uses metadata without reading unowned asset content', t => {
    const f = installation(t), { api } = h.load();
    const unrelated = path.join(f.dir, 'webview/assets/unrelated.js');
    fs.writeFileSync(unrelated, '// unrelated asset');
    api.patchCodex(f.dir);
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => { assert.notEqual(file, unrelated, 'cached application must not read unrelated assets'); return read(file, ...args); };
    let report;
    try { report = api.patchCodex(f.dir); }
    finally { fs.readFileSync = read; }
    assert.equal(report.fastPath, true);
    assert.equal(report.patched, false);
});

for (const reason of ['implementation changed', 'version changed', 'incomplete patch', 'applied file changed']) {
    test(`fast path is rejected when ${reason}`, t => {
        const f = installation(t);
        h.load().api.patchCodex(f.dir);
        const state = engine.readState(f.dir);
        let fingerprint = state.implementation, version = state.codexVersion;
        if (reason === 'implementation changed') fingerprint = 'different implementation';
        if (reason === 'version changed') version = 'different version';
        if (reason === 'incomplete patch') {
            state.complete = false;
            fs.writeFileSync(path.join(f.dir, '.codex-tabs/manifest.json'), JSON.stringify(state));
        }
        if (reason === 'applied file changed') fs.appendFileSync(path.join(f.dir, state.files[0].file), '// external update');
        const before = tree(f.dir);
        if (reason === 'implementation changed') assert.throws(() => engine.fastReport(f.dir, version, fingerprint), /implementation changed/);
        else assert.equal(engine.fastReport(f.dir, version, fingerprint), null);
        assert.deepEqual(tree(f.dir), before);
    });
}

test('disk registration takes precedence over a stale loaded extension path', t => {
    const f = installation(t), filename = path.join(h.root, 'lib/targets.js');
    const requireLocal = createRequire(filename);
    const selected = path.join(f.dir, 'new-registration');
    const context = { module: { exports: {} }, require: id => id === './registry'
        ? { registeredExtension: () => ({ dir: selected, version: 'new-version' }) } : requireLocal(id) };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    assert.equal(context.module.exports.findCodexExtDir(path.join(f.dir, 'stale-loaded-extension')), selected);
});

test('returning from a thread to home persists home for that native document', async t => {
    const { instance: host, store } = patchedHost(t), doc = document(1), p = panel();
    await host.resolveCustomEditor(doc, p, {});
    await host.handleMessage(p.webview, { type: 'codex-tabs-route-changed', path: '/local/A?view=1' });
    assert.equal(p.title, 'Name A');
    await host.handleMessage(p.webview, { type: 'codex-tabs-route-changed', path: '/Codex' });
    assert.equal(p.title, 'Codex');
    const key = host.editorPanels.get(p).codexTabsKey;
    assert.equal(store.get(key).path, '/Codex');
    const restored = panel();
    await host.resolveCustomEditor(doc, restored, {});
    assert.equal(host.editorPanels.get(restored).initialRoute, '/Codex');
    assert.equal(restored.title, 'Codex');
});

test('scoped selection reaches the last native editor panel without focusing the sidebar', async t => {
    const { instance: host, context, calls, dir } = patchedHost(t);
    const target = panel(), other = panel();
    host.editorPanels.set(target, {});
    host.editorPanels.set(other, {});
    host.sidebarView = { webview: {} };
    host.setFocusedViewForWebview(target.webview);
    host.setFocusedViewForWebview(host.sidebarView.webview);
    let sidebarFocus = 0;
    context.Is = async () => { sidebarFocus++; };
    context.Wqe = path;
    context.v.window.activeTextEditor = {
        document: { uri: { scheme: 'file', fsPath: path.join(dir, 'example.js') } },
        selection: { start: { line: 2, character: 1 }, end: { line: 5, character: 0 } },
    };
    const addSelection = vm.runInContext('Gqe', context);
    await addSelection(host, { codexTabsKeepEditor: true });
    assert.equal(sidebarFocus, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].panel, target);
    assert.equal(calls[0].message.type, 'add-context-file');
    assert.equal(calls[0].message.file.startLine, 3);
    assert.equal(calls[0].message.file.endLine, 5);
    assert.equal(calls[0].message.file.path, path.join(dir, 'example.js'));
    assert.equal(host.focusedView.kind, 'sidebar');
});

test('1212 inline selection preserves the file, exclusive end line and native fallback', async t => {
    const source = h.host.slice(0, h.host.indexOf('function Gqe('))
        + 'function Gqe(e){let t=v.window.activeTextEditor,{start:r,end:n}=t.selection;return Hqe(e,t.document.uri,{startLine:r.line+1,endLine:n.character===0&&n.line>r.line?n.line:n.line+1})}'
        + 'async function Hqe(e,{fsPath:t},r){await Is(),e.addContextFile({label:Wqe.basename(t),path:t,fsPath:t,...r})}';
    const { instance: host, context, calls } = patchedHost(t, source);
    const target = panel();
    host.editorPanels.set(target, {});
    host.setFocusedViewForWebview(target.webview);
    let focused = 0, delivered;
    context.Is = async () => { focused++; };
    context.Wqe = path;
    context.v.window.activeTextEditor = {
        document: { uri: { fsPath: '/tmp/test.js' } },
        selection: { start: { line: 2 }, end: { line: 5, character: 0 } },
    };
    const select = vm.runInContext('Gqe', context);
    await select(host, { codexTabsKeepEditor: true });
    assert.equal(focused, 0);
    assert.equal(calls[0].panel, target);
    assert.deepEqual({ ...calls[0].message.file }, { label: 'test.js', path: '/tmp/test.js', fsPath: '/tmp/test.js', startLine: 3, endLine: 5 });
    host.addContextFile = file => { delivered = file; };
    await select(host);
    assert.equal(focused, 1);
    assert.deepEqual(delivered, calls[0].message.file);
});

test('the regular native selection command preserves its sidebar behavior', async t => {
    const { instance: host, context, calls, dir } = patchedHost(t);
    const target = panel();
    host.editorPanels.set(target, {});
    host.setFocusedViewForWebview(target.webview);
    let sidebarFocus = 0;
    const delivered = [];
    context.Is = async () => { sidebarFocus++; };
    context.Wqe = path;
    context.v.window.activeTextEditor = {
        document: { uri: { scheme: 'file', fsPath: path.join(dir, 'example.js') } },
        selection: { start: { line: 0 }, end: { line: 0, character: 5 } },
    };
    host.addContextFile = file => delivered.push(file);
    await vm.runInContext('Gqe', context)(host);
    assert.equal(sidebarFocus, 1);
    assert.equal(delivered.length, 1);
    assert.equal(calls.length, 0);
});

test('Cmd+J requests scoped selection and restores the original editor without a delay', async t => {
    const calls = [], original = { document: {}, viewColumn: 4, selection: {} };
    const vscode = {
        ViewColumn: { Active: -1 }, window: {
            activeTextEditor: original,
            showTextDocument: async (...args) => { calls.push(['showTextDocument', ...args]); },
        },
        commands: { executeCommand: async (...args) => { calls.push(args); } },
    };
    const { api } = h.load(vscode, { setTimeout: () => assert.fail('Cmd+J must not rely on a fixed delay') });
    t.after(() => api.deactivate());
    await api.helpers.addToThreadKeepExplorer();
    assert.equal(calls[0][0], 'chatgpt.addToThread');
    assert.equal(calls[0][1].codexTabsKeepEditor, true);
    assert.equal(calls[1][0], 'workbench.view.explorer');
    assert.equal(calls[2][0], 'showTextDocument');
    assert.equal(calls[2][1], original.document);
    assert.equal(calls[2][2].viewColumn, 4);
    assert.equal(calls[2][2].selection, original.selection);
});

test('invalid webview JavaScript refuses the entire plan before backups or writes', t => {
    const f = installation(t);
    fs.appendFileSync(path.join(f.dir, 'webview/assets/route-scope-a.js'), 'const broken=;');
    const before = tree(f.dir);
    assert.throws(() => h.load().api.patchCodex(f.dir), /Invalid webview JavaScript/);
    assert.deepEqual(tree(f.dir), before);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs')), false);
    assert.equal(fs.existsSync(path.join(f.dir, '.codex-tabs.lock')), false);
});

test('home, conversation, rename and restore update a mutable editor label and icon', async t => {
    const { instance: host, context } = patchedHost(t);
    const panels = [];
    context.v.window.createWebviewPanel = (viewType, title) => {
        const p = { viewType, title, webview: {}, dispose() { host.editorPanels.delete(this); } };
        panels.push(p);
        return p;
    };
    const doc = document(1), other = document(2);
    const open = uri => host.codexTabsOpenDocument(uri, { viewColumn: 2 });
    await Promise.all([open(doc.uri), open(doc.uri), open(other.uri)]);
    assert.equal(panels.length, 2);
    const [first, second] = panels;
    assert.equal(first.title, 'Codex');
    assert.match(first.iconPath.light, /blossom-black/);
    const route = '/local/first?hostId=local';
    await host.handleMessage(first.webview, { type: 'codex-tabs-route-changed', path: route });
    assert.equal(first.title, 'Name first');
    assert.equal(first.iconPath.id, 'codex-tabs-title-only');
    const title = 'Провести аудит расширения и восстановить открытые диалоги';
    host.codexTabsNameUpdated('thread/name/updated', { threadId: 'first', threadName: title }, 'local');
    assert.equal(first.title, title);
    assert.equal(second.title, 'Codex');
    first.dispose();
    await open(doc.uri);
    const restored = panels[2];
    assert.equal(restored.title, 'Name first');
    assert.equal(restored.iconPath.id, 'codex-tabs-title-only');
    await host.handleMessage(restored.webview, { type: 'codex-tabs-route-changed', path: '/Codex' });
    await host.handleMessage(restored.webview, { type: 'codex-tabs-rendered-title', path: route, title: 'Too late' });
    assert.equal(restored.title, 'Codex');
    assert.match(restored.iconPath.dark, /blossom-white/);
});

test('remote titles survive restart before the restored webview mounts', async t => {
    const { instance: host, store } = patchedHost(t), doc = document(1), opened = panel(), restored = panel();
    await host.resolveCustomEditor(doc, opened, {});
    const route = '/local/remote?hostId=ssh';
    await host.handleMessage(opened.webview, { type: 'codex-tabs-route-changed', path: route });
    await host.handleMessage(opened.webview, { type: 'codex-tabs-rendered-title', path: route, title: 'Удалённый диалог' });
    await host.editorPanels.get(opened).codexTabsRouteWrite;
    await host.resolveCustomEditor(doc, restored, {});
    assert.equal(restored.title, 'Удалённый диалог');
    assert.equal(restored.iconPath.id, 'codex-tabs-title-only');
    await host.codexTabsSetRoute(restored, '/Codex', null, 'local');
    assert.equal([...store.values()][0].title, undefined);
});

test('the hotkey opens a titled panel when the running host already has the patch', async t => {
    const f = installation(t);
    h.load().api.patchCodex(f.dir);
    fs.utimesSync(path.join(f.dir, 'out/extension.js'), new Date(0), new Date(0));
    const harness = commandHarness(t, f);
    const ready = harness.api.helpers.openCodexTab(2);
    await ready;
    assert.equal(harness.calls[0][0], 'codexTabs.openDocument');
    assert.equal(harness.calls[0][2].viewColumn, 2);
});

test('importing the stock new tab carries its last conversation to an independent document', async t => {
    const { instance: host, context, store } = patchedHost(t), opened = [];
    context.v.window.createWebviewPanel = (viewType, title) => {
        const p = { viewType, title, webview: {} }; opened.push(p); return p;
    };
    const destination = h.uri('/Codex', 'codexOpen=import-test');
    const source = destination.with({ path: '/extension/panel/new', query: '' });
    store.set('codex-tabs.route.v2:' + source.toString(), { path: '/local/old' });
    await host.codexTabsOpenDocument(destination, { importNativeNew: true, viewColumn: 1 });
    assert.equal(opened[0].title, 'Name old');
    await host.codexTabsSetRoute(opened[0], '/local/changed', 'changed', 'local');
    assert.equal(store.get('codex-tabs.route.v2:' + source.toString()).path, '/local/old');
    assert.equal(store.get('codex-tabs.route.v2:' + destination.toString()).path, '/local/changed');
});

test('closing panels releases their requests and subscriptions while the remaining panel keeps receiving events', async t => {
    const { instance: host } = patchedHost(t);
    delete host.registerOnDidDisposeForWebviewPanel;
    delete host.initializeWebview;
    const recipients = new Set(), pending = new Set(), coordinated = new Set(), chunks = new Set();
    const clearedThreads = [];
    let timersDisposed = 0;
    Object.assign(host, {
        getWebviewForPanel(panel) { try { return panel.webview; } catch { return undefined; } },
        removePanel(panel) { host.editorPanels.delete(panel); },
        clearPendingRequestsForWebview(view) { pending.delete(view); },
        disposeClientCoordinationForWebview(view) { coordinated.delete(view); },
        workerBusMessageHandler: { unregisterWebview(view) { recipients.delete(view); } },
        chunkedMessageSender: { dispose(view) { chunks.delete(view); } },
        rendererTimer: { dispose() { timersDisposed++; } },
        chatSessionItemProvider: { clearPendingConversation(id) { clearedThreads.push(id); } },
    });

    function event() {
        const callbacks = new Set();
        return { callbacks, listen(fn) { callbacks.add(fn); return { dispose() { callbacks.delete(fn); } }; } };
    }
    async function open(id) {
        const closed = event(), messages = event();
        let disposed = false;
        const view = { onDidReceiveMessage: messages.listen };
        const panel = {
            onDidDispose: closed.listen,
            get webview() { if (disposed) throw new Error('Webview is disposed'); return view; },
        };
        for (const set of [recipients, pending, coordinated, chunks]) set.add(view);
        host.editorPanels.set(panel, {});
        host.registerOnDidDisposeForWebviewPanel(panel, id);
        await host.initializeWebview(view, 'panel', panel.onDidDispose);
        return { view, panel, close() {
            disposed = true;
            for (const fn of closed.callbacks) fn();
            assert.equal(messages.callbacks.size, 0);
            assert.equal(closed.callbacks.size, 0);
        } };
    }
    const survivor = await open('still-open');
    host.codexTabsLastPanel = survivor.panel;
    for (let i = 0; i < 100; i++) (await open('closed-' + i)).close();
    for (const set of [recipients, pending, coordinated, chunks]) assert.deepEqual([...set], [survivor.view]);
    assert.deepEqual([...host.editorPanels.keys()], [survivor.panel]);
    assert.equal(host.codexTabsLastPanel, survivor.panel);
    assert.equal(timersDisposed, 100);
    assert.equal(clearedThreads.length, 100);
    assert.equal(host.subscriptions.length, 1);
    survivor.close();
    assert.equal(host.codexTabsLastPanel, undefined);
    assert.equal(host.codexTabsViewListeners.size, 0);
    for (const set of [recipients, pending, coordinated, chunks]) assert.equal(set.size, 0);
});

test('view listeners are removed on provider shutdown and when a native close callback throws', t => {
    const { instance: host } = patchedHost(t);
    const active = new Set();
    function listen(callback) {
        active.add(callback);
        return { dispose() { active.delete(callback); } };
    }
    let disposed = 0;
    const receiver = () => ({ dispose() { disposed++; } });
    host.codexTabsOnViewDispose(listen, () => { throw new Error('injected close error'); }, receiver());
    assert.throws(() => [...active][0](), /injected close error/);
    assert.equal(active.size, 0);
    host.codexTabsOnViewDispose(listen, () => assert.fail('shutdown only disconnects listeners'), receiver());
    for (const handle of host.subscriptions) handle.dispose();
    assert.equal(active.size, 0);
    assert.equal(disposed, 2);
    assert.equal(host.codexTabsViewListeners.size, 0);
});

test('v2 ownership fences a loaded v1 writer and restore client', t => {
    // Both v1 write paths read owner/manifest under the transaction lock.
    const readV1 = dir => {
        const owner = JSON.parse(fs.readFileSync(path.join(dir, '.codex-tabs/owner.json')));
        if (owner.owner !== 'codex-tabs' || owner.version !== 1) throw new Error('Unrecognised state directory owner');
        const state = JSON.parse(fs.readFileSync(path.join(dir, '.codex-tabs/manifest.json')));
        if (state.version !== 1) throw new Error('Unknown Codex Tabs backup manifest');
        return state;
    };
    const f = installation(t);
    h.load().api.patchCodex(f.dir);
    const before = tree(f.dir);
    assert.equal(engine.readState(f.dir).version, 2);
    assert.throws(() => readV1(f.dir), /Unrecognised state directory owner/);
    assert.deepEqual(tree(f.dir), before);
});

test('a v1 owned installation upgrades without losing originals', t => {
    const f = installation(t), { api } = h.load();
    api.patchCodex(f.dir);
    const state = engine.readState(f.dir);
    state.version = 1;
    delete state.inventory;
    fs.writeFileSync(path.join(f.dir, '.codex-tabs/manifest.json'), JSON.stringify(state));
    fs.writeFileSync(path.join(f.dir, '.codex-tabs/owner.json'), JSON.stringify({ owner: 'codex-tabs', version: 1 }));
    api.patchCodex(f.dir);
    assert.equal(engine.readState(f.dir).version, 2);
    engine.restoreOwnedBackups(f.dir);
    for (const [file, text] of Object.entries(f.files)) assert.equal(f.read(file), text);
});

for (const change of ['content', 'addition', 'removal']) {
    test(`discovery ${change} invalidates a prepared plan and warm cache`, t => {
        const f = installation(t), { api } = h.load();
        const unrelated = path.join(f.dir, 'webview/assets/unrelated.js');
        fs.writeFileSync(unrelated, '// no anchors');
        const report = api.planPatches(f.dir);
        const mutate = () => {
            if (change === 'content') fs.appendFileSync(unrelated, '// changed');
            if (change === 'addition') fs.writeFileSync(path.join(f.dir, 'webview/assets/new.js'), '// new');
            if (change === 'removal') fs.unlinkSync(unrelated);
        };
        mutate();
        const before = tree(f.dir);
        assert.throws(() => engine.commitPlan(f.dir, report, report.plan.originals, report.plan.observations), /changed during patch preparation|ENOENT/);
        assert.deepEqual(tree(f.dir), before);
        api.patchCodex(f.dir);
        if (change === 'removal') fs.writeFileSync(unrelated, '// no anchors');
        else mutate();
        assert.equal(engine.fastReport(f.dir, 'test-1', engine.implementationFingerprint()), null);
    });
}

test('a loaded engine refuses replaced sources and a fresh engine accepts them', t => {
    const f = installation(t);
    const copy = path.join(f.dir, 'checkout');
    fs.mkdirSync(copy);
    fs.cpSync(path.join(h.root, 'lib'), path.join(copy, 'lib'), { recursive: true });
    fs.copyFileSync(h.source, path.join(copy, 'extension.js'));
    const filename = path.join(copy, 'lib/patch-engine.js');
    const old = require(filename);
    fs.appendFileSync(path.join(copy, 'extension.js'), '\n// new release\n');
    assert.throws(() => old.restoreOwnedBackups(f.dir), /implementation changed on disk/);
    delete require.cache[require.resolve(filename)];
    const fresh = require(filename);
    assert.equal(fresh.assertFresh(), fresh.implementationFingerprint());
});

test('a pre-v2 planner cannot attest a fresh engine by reading its disk fingerprint', t => {
    const f = installation(t), report = h.load().api.planPatches(f.dir);
    delete report.plan.producerFingerprint;
    const before = tree(f.dir);
    assert.throws(() => engine.commitPlan(f.dir, report, report.plan.originals, report.plan.observations), /stale Codex Tabs planner/);
    assert.deepEqual(tree(f.dir), before);
});

test('another checkout cannot rewrite the registered Codex installation', t => {
    const f = installation(t), registry = require('../lib/registry');
    const checkout = path.join(f.dir, 'registered');
    fs.mkdirSync(checkout);
    fs.cpSync(path.join(h.root, 'lib'), path.join(checkout, 'lib'), { recursive: true });
    fs.copyFileSync(h.source, path.join(checkout, 'extension.js'));
    fs.appendFileSync(path.join(checkout, 'extension.js'), '\n// registered release\n');
    const original = registry.registeredExtension;
    registry.registeredExtension = id => ({ dir: id === 'openai.chatgpt' ? f.dir : checkout });
    t.after(() => { registry.registeredExtension = original; });
    const before = tree(f.dir);
    assert.throws(() => engine.restoreOwnedBackups(f.dir), /different Codex Tabs implementation is registered/);
    assert.deepEqual(tree(f.dir), before);
});

test('a reader rejects the fast cache when a transaction starts during verification', t => {
    const f = installation(t);
    h.load().api.patchCodex(f.dir);
    const state = engine.readState(f.dir), read = fs.readFileSync;
    const target = path.join(f.dir, state.files[0].file);
    let raced = false;
    fs.readFileSync = (file, ...args) => {
        const value = read(file, ...args);
        if (file === target && !raced) {
            raced = true;
            fs.writeFileSync(path.join(f.dir, '.codex-tabs.lock'), JSON.stringify({ pid: process.pid, token: 'b'.repeat(32) }));
        }
        return value;
    };
    try { assert.equal(engine.fastReport(f.dir, state.codexVersion, state.implementation), null); }
    finally { fs.readFileSync = read; }
    assert.equal(raced, true);
});

test('a late native asset change is never certified by the commit', t => {
    const f = installation(t), { api } = h.load();
    const unrelated = path.join(f.dir, 'webview/assets/unrelated.js');
    fs.writeFileSync(unrelated, '// initial');
    const report = api.planPatches(f.dir);
    const skipped = report.skipped;
    Object.defineProperty(report, 'skipped', { get() {
        fs.writeFileSync(unrelated, '// concurrent native update');
        return skipped;
    } });
    assert.throws(() => engine.commitPlan(f.dir, report, report.plan.originals, report.plan.observations), /changed during patch commit/);
    assert.equal(f.read('out/extension.js'), f.files['out/extension.js']);
    assert.equal(fs.readFileSync(unrelated, 'utf8'), '// concurrent native update');
});

test('a failed asset watcher is replaced on the next stability check', t => {
    const f = installation(t), { context } = h.load();
    const watchers = [];
    t.mock.method(fs, 'watch', () => {
        const watcher = new (require('node:events').EventEmitter)();
        watcher.close = () => { watcher.closed = true; };
        watchers.push(watcher);
        return watcher;
    });
    const read = require('node:vm').runInContext('installationSignature', context);
    const before = read(f.dir);
    watchers[0].emit('error', Error('temporary watch failure'));
    const after = read(f.dir);
    assert.ok(after && before && before !== after);
    assert.equal(watchers[0].closed, true);
    assert.equal(watchers[1].closed, true);
    assert.equal(watchers.length, 4);
    assert.equal(read(f.dir), after);
});

test('asset inventory refuses a JavaScript symlink without inspecting its destination', t => {
    const f = installation(t), outside = installation(t);
    const target = path.join(outside.dir, 'out/extension.js');
    const alias = path.join(f.dir, 'webview/assets/linked.js');
    fs.symlinkSync(target, alias);
    const read = fs.readFileSync, stat = fs.statSync;
    const inspected = [];
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (file === alias || file === target) inspected.push(file);
        return read(file, ...args);
    });
    t.mock.method(fs, 'statSync', (file, ...args) => {
        if (file === alias || file === target) inspected.push(file);
        return stat(file, ...args);
    });
    assert.throws(() => engine.assetInventory(f.dir), /Symlinks are forbidden/);
    assert.deepEqual(inspected, []);
    assert.equal(fs.readlinkSync(alias), target);
});

test('asset inventory observes an in-place edit even when size and mtime are restored', t => {
    const f = installation(t), file = path.join(f.dir, 'webview/assets/unrelated.js');
    fs.writeFileSync(file, '// initial');
    const initial = fs.statSync(file);
    const before = engine.assetInventory(f.dir);
    fs.writeFileSync(file, '// changed');
    fs.utimesSync(file, initial.atime, initial.mtime);
    const after = engine.assetInventory(f.dir);
    assert.equal(fs.statSync(file).ino, initial.ino);
    assert.notDeepEqual(after, before);
});

test('asset inventory detects changes to unowned async chunks during Rspack discovery', t => {
    const f = installation(t);
    const dir = path.join(f.dir, 'webview/assets/async');
    fs.mkdirSync(dir);
    const file = path.join(dir, '1234.ab.js');
    fs.writeFileSync(file, '// initial');
    const before = engine.assetInventory(f.dir);
    fs.writeFileSync(file, '// updated');
    assert.notDeepEqual(engine.assetInventory(f.dir), before);
    assert.ok(before.some(([name]) => name === 'async/1234.ab.js'));
});

test('fast verification rejects a manifest replaced after its first read', t => {
    const f = installation(t);
    h.load().api.patchCodex(f.dir);
    const state = engine.readState(f.dir);
    const manifest = path.join(f.dir, '.codex-tabs/manifest.json');
    const read = fs.readFileSync;
    let manifestReads = 0;
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (file === manifest && ++manifestReads === 2) {
            fs.writeFileSync(manifest, JSON.stringify({ ...state, complete: false }));
        }
        return read(file, ...args);
    });
    assert.equal(engine.fastReport(f.dir, state.codexVersion, state.implementation), null);
    assert.equal(manifestReads, 2);
});
