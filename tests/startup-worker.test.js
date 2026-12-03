'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const h = require('./helpers.cjs');

function installation(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-startup-worker-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = {
        'package.json': JSON.stringify({ version: 'test-1' }),
        'out/extension.js': h.host,
        'webview/assets/route-scope-a.js': h.nativeRoute,
        'webview/assets/app-main-a.js': h.nativeTable,
        'webview/assets/document-title-a.js': h.documentTitle,
        'webview/assets/use-navigate-to-local-conversation-a.js': h.hook,
    };
    for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
    }
    return dir;
}

function harness(t, dir, WorkerType = Worker, targetOverrides = {}) {
    const timers = [], errors = [], workers = [], watchers = [];
    const created = new EventEmitter();
    class TrackingWorker extends WorkerType {
        constructor(filename, options) {
            super(filename, options);
            workers.push(this);
            created.emit('worker');
        }
    }
    const watch = (_file, _options, callback) => {
        const watcher = new EventEmitter();
        watcher.change = callback;
        watcher.close = () => { watcher.closed = true; };
        watchers.push(watcher);
        return watcher;
    };
    const loaded = h.load({
        extensions: { getExtension: () => ({ extensionPath: dir, packageJSON: { version: 'test-1' } }) },
        window: { showWarningMessage: async () => undefined, showInformationMessage: async () => undefined,
            showErrorMessage: message => errors.push(message) },
    }, {
        requireOverrides: { 'node:worker_threads': { Worker: TrackingWorker }, fs: { ...fs, watch }, ...targetOverrides },
        console: { log() {}, warn() {}, error() {} },
        setTimeout(callback, ms) { const timer = { callback, ms }; timers.push(timer); return timer; },
        clearTimeout(timer) { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); },
    });
    t.after(() => loaded.api.deactivate());
    const settle = () => {
        const index = timers.findIndex(timer => timer.ms === 1500);
        if (index >= 0) timers.splice(index, 1)[0].callback();
    };
    const nextWorker = async index => {
        while (!workers[index]) await new Promise(resolve => created.once('worker', resolve));
        return workers[index];
    };
    return { ...loaded, workers, watchers, timers, errors, settle, nextWorker };
}

function mockWorkerType() {
    return class extends EventEmitter {
        constructor(filename, options) { super(); this.filename = filename; this.options = options; }
        terminate() { this.terminated = true; this.emit('exit', 1); return Promise.resolve(1); }
    };
}

test('runtime patching uses one real worker and keeps the host responsive under asset load', { timeout: 15000 }, async t => {
    const dir = installation(t), assets = path.join(dir, 'webview/assets');
    for (let i = 0; i < 80; i++) fs.writeFileSync(path.join(assets, `unrelated-${i}.js`), '/*' + 'x'.repeat(65536) + '*/');
    let online = false;
    class ObservedWorker extends Worker {
        constructor(...args) {
            super(...args);
            this.once('online', () => { online = true; });
        }
    }
    const loaded = harness(t, dir, ObservedWorker);
    const readdir = fs.readdirSync, readFile = fs.readFileSync;
    t.mock.method(fs, 'readdirSync', (file, ...args) => {
        assert.notEqual(file, assets, 'the host must never scan assets during background verification or cache hits');
        return readdir(file, ...args);
    });
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
        assert.ok(typeof file !== 'string' || !file.startsWith(assets + path.sep), 'asset content belongs in the worker');
        return readFile(file, ...args);
    });
    let heartbeats = 0;
    const beat = setInterval(() => { if (online) heartbeats++; }, 1);
    t.after(() => clearInterval(beat));
    const first = loaded.api.helpers.maybeRepatch();
    const concurrent = loaded.api.helpers.maybeRepatch();
    assert.equal(first, concurrent, 'concurrent gates share the same operation');
    loaded.settle();
    await new Promise(setImmediate);
    assert.equal(loaded.workers.length, 1, 'scanning must run in a real background worker');
    const worker = loaded.workers[0];
    assert.ok(worker instanceof Worker);
    assert.ok(worker.threadId > 0);
    assert.equal(await first, true, 'the original hotkey must wait for revalidation after its own state changes');
    assert.deepEqual(loaded.errors, []);
    assert.ok(heartbeats > 0, 'the host event loop must run while the worker is verifying assets');
    assert.ok(fs.existsSync(path.join(dir, '.codex-tabs/manifest.json')));
    assert.equal(loaded.workers.length, 2, 'the changed installation must be verified by a second worker');
    assert.equal(await loaded.api.helpers.maybeRepatch(), true);
    assert.equal(loaded.workers.length, 2, 'a verified cache hit must not launch another worker');
});

test('deactivation lets a pending transaction drain without reopening any concurrent gate', { timeout: 5000 }, async t => {
    const loaded = harness(t, installation(t), mockWorkerType());
    const first = loaded.api.helpers.maybeRepatch();
    const second = loaded.api.helpers.maybeRepatch();
    loaded.settle();
    await new Promise(setImmediate);
    assert.equal(loaded.workers.length, 1);
    loaded.api.deactivate();
    assert.deepEqual(await Promise.all([first, second]), [false, false]);
    loaded.workers[0].emit('message', { unsettled: true });
    loaded.workers[0].emit('exit', 0);
    assert.equal(loaded.workers[0].terminated, undefined, 'an active transaction must not be killed');
    assert.ok(loaded.watchers.every(watcher => watcher.closed));
});

test('a stale loaded host cannot delegate writes to a freshly loaded worker', { timeout: 10000 }, async t => {
    const dir = installation(t), checkout = path.join(dir, 'checkout');
    fs.mkdirSync(checkout);
    fs.cpSync(path.join(h.root, 'lib'), path.join(checkout, 'lib'), { recursive: true });
    const filename = path.join(checkout, 'extension.js');
    fs.copyFileSync(h.source, filename);
    const localRequire = require('node:module').createRequire(filename), timers = [];
    const targets = { ...localRequire('./lib/targets'), findCodexExtDir: () => dir };
    const context = vm.createContext({
        module: { exports: {} }, __dirname: checkout, process, setImmediate,
        require: Object.assign(id => id === 'vscode' ? {
            extensions: { getExtension: () => ({ extensionPath: dir, packageJSON: { version: 'test-1' } }) },
            window: { showErrorMessage() {}, showWarningMessage: async () => undefined },
        } : id === './lib/targets' ? targets : localRequire(id), { resolve: localRequire.resolve }),
        console: { log() {}, warn() {}, error() {} },
        setTimeout(callback, ms) { const timer = { callback, ms }; timers.push(timer); return timer; }, clearTimeout() {},
    });
    vm.runInContext(fs.readFileSync(filename, 'utf8') + '\nmodule.exports.gate=maybeRepatch;', context, { filename });
    t.after(() => context.module.exports.deactivate());
    const oldFingerprint = localRequire('./lib/patch-engine').implementationFingerprint();
    fs.appendFileSync(filename, '\n// new implementation after host load\n');
    const pending = context.module.exports.gate();
    timers.find(timer => timer.ms === 1500)?.callback();
    assert.equal(await pending, false);
    const freshWorker = new Worker(path.join(checkout, 'lib/patch-worker.js'), {
        workerData: { codexDir: dir, fingerprint: oldFingerprint, settleMs: 0 },
    });
    const rejected = new Promise(resolve => freshWorker.once('error', resolve));
    const exited = new Promise(resolve => freshWorker.once('exit', resolve));
    assert.match((await rejected).message, /implementation changed on disk/);
    assert.notEqual(await exited, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'out/extension.js'), 'utf8'), h.host);
    assert.equal(fs.existsSync(path.join(dir, '.codex-tabs')), false, 'a stale host must not publish ownership or a manifest');
    assert.equal(fs.existsSync(path.join(dir, '.codex-tabs.lock')), false);
});

for (const event of ['error', 'update']) {
    test(`a watcher ${event} during verification fails closed and permits a fresh retry`, { timeout: 5000 }, async t => {
        const dir = installation(t);
        h.load().api.patchCodex(dir);
        const loaded = harness(t, dir, mockWorkerType());
        const engine = require('../lib/patch-engine');
        const files = engine.readState(dir, false).files.flatMap(entry => [entry.file, entry.backup]);
        const receipt = () => ({ files, signature: require('../lib/runtime-verification').installationMetadata(dir, files),
            report: { patched: false, skipped: [], codexVersion: 'test-1', fastPath: true } });
        const pending = loaded.api.helpers.maybeRepatch();
        assert.equal(loaded.workers.length, 1);
        for (let attempt = 0; attempt < 2; attempt++) {
            const worker = await loaded.nextWorker(attempt), stale = receipt();
            const watcher = loaded.watchers.find(candidate => !candidate.closed);
            if (event === 'error') watcher.emit('error', Error('injected watcher error'));
            else {
                fs.writeFileSync(path.join(dir, 'webview/assets/unowned.js'), '// native update ' + attempt);
                watcher.change('change', 'unowned.js');
            }
            worker.emit('message', stale);
            worker.emit('exit', 0);
        }
        assert.equal(await pending, false, 'a receipt spanning an unobserved change must not release the patch gate');
        assert.ok(loaded.timers.some(timer => timer.ms === 3000), 'failed verification must schedule a retry');
        const retry = loaded.api.helpers.maybeRepatch();
        assert.equal(loaded.workers.length, 3);
        loaded.workers[2].emit('message', receipt());
        loaded.workers[2].emit('exit', 0);
        assert.equal(await retry, true);
        assert.equal(await loaded.api.helpers.maybeRepatch(), true);
        assert.equal(loaded.workers.length, 3, 'only a successful retry may populate the runtime cache');
        if (event === 'error') assert.equal(loaded.watchers[0].closed, true);
    });
}

function fileContents(root) {
    return Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort()
        .filter(relative => fs.statSync(path.join(root, relative)).isFile())
        .map(relative => [relative, fs.readFileSync(path.join(root, relative), 'utf8')]));
}

for (const interruption of ['registry update', 'deactivation']) {
    test(`a real worker starts no writes after ${interruption} during settle`, { timeout: 10000 }, async t => {
        const first = installation(t), second = installation(t);
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-registry-'));
        t.after(() => fs.rmSync(home, { recursive: true, force: true }));
        const extensions = path.join(home, '.cursor/extensions'), writeLog = path.join(home, 'writes.jsonl');
        fs.mkdirSync(extensions, { recursive: true });
        fs.writeFileSync(writeLog, '');
        const select = dir => fs.writeFileSync(path.join(extensions, 'extensions.json'), JSON.stringify([
            { identifier: { id: 'openai.chatgpt' }, version: 'test-1', location: { scheme: 'file', path: dir } },
            { identifier: { id: 'aogoro.codex-tabs' }, version: 'test-wrapper', location: { scheme: 'file', path: h.root } },
        ]));
        select(first);
        t.mock.method(os, 'homedir', () => home);
        class IsolatedWorker extends Worker {
            constructor(filename, options) {
                super(filename, {
                    ...options, execArgv: ['--require', path.join(__dirname, 'fixtures/worker-runtime.cjs')],
                    workerData: { ...options.workerData, testHome: home, testWriteRoots: [first, second], testWriteLog: writeLog },
                });
            }
        }
        const before = [fileContents(first), fileContents(second)];
        const loaded = harness(t, first, IsolatedWorker, { './lib/targets': require('../lib/targets') });
        const gate = loaded.api.helpers.maybeRepatch(), worker = loaded.workers[0];
        assert.ok(worker instanceof Worker);
        const exited = new Promise(resolve => worker.once('exit', resolve));
        // A failed assertion must not leave the handshake holding a real thread.
        t.after(async () => { if (worker.threadId !== -1) await worker.terminate(); });
        await new Promise((resolve, reject) => {
            worker.on('message', message => { if (message.testPhase === 'settling') resolve(); });
            worker.once('error', reject);
            worker.once('exit', () => reject(Error('worker exited before reaching settle')));
        });
        if (interruption === 'registry update') select(second);
        else loaded.api.deactivate();
        worker.postMessage({ testResume: true });
        assert.equal(await gate, false);
        await exited;
        assert.equal(fs.readFileSync(writeLog, 'utf8'), '', 'not even a transaction lock or staged state may be written');
        assert.deepEqual([fileContents(first), fileContents(second)], before);
        assert.equal(loaded.workers.length, 1, 'a stale gate must not launch another worker against the new selection');
    });
}

function fallbackRuntime(t, dir, registryState, { patched = false } = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-fallback-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const extensions = path.join(home, '.cursor/extensions'), writeLog = path.join(home, 'writes.jsonl');
    fs.mkdirSync(extensions, { recursive: true });
    fs.writeFileSync(writeLog, '');
    if (registryState === 'malformed') fs.writeFileSync(path.join(extensions, 'extensions.json'), '{broken');
    t.mock.method(os, 'homedir', () => home);
    if (patched) {
        h.load().api.patchCodex(dir);
        fs.utimesSync(path.join(dir, 'out/extension.js'), new Date(0), new Date(0));
    }
    class IsolatedWorker extends Worker {
        constructor(filename, options) {
            super(filename, {
                ...options, execArgv: ['--require', path.join(__dirname, 'fixtures/worker-runtime.cjs')],
                workerData: { ...options.workerData, testHome: home, testWriteRoots: [dir], testWriteLog: writeLog, testAutoResume: true },
            });
        }
    }
    const loaded = harness(t, dir, IsolatedWorker, { './lib/targets': require('../lib/targets') });
    const calls = [], vscode = vm.runInContext('vscode', loaded.context);
    Object.assign(vscode, { Uri: { file: file => h.uri(file) }, ViewColumn: { Active: -1 },
        commands: { executeCommand: async (...args) => { calls.push(args); return true; } } });
    vscode.window.showWarningMessage = async () => 'Открыть как есть';
    return { ...loaded, calls, writeLog, register() {
        fs.writeFileSync(path.join(extensions, 'extensions.json'), JSON.stringify([
            { identifier: { id: 'openai.chatgpt' }, version: 'test-1', location: { scheme: 'file', path: dir } },
            { identifier: { id: 'aogoro.codex-tabs' }, version: 'test-wrapper', location: { scheme: 'file', path: h.root } },
        ]));
    } };
}

for (const registryState of ['absent', 'malformed']) {
    test(`a patched fallback with ${registryState} registry waits for verification and opens without writes`, { timeout: 10000 }, async t => {
        const dir = installation(t), loaded = fallbackRuntime(t, dir, registryState, { patched: true });
        const before = fileContents(dir);
        const opening = loaded.api.helpers.openCodexTab(2);
        assert.equal(loaded.calls.length, 0, 'a read-only fallback still waits for the real worker gate');
        assert.equal(loaded.workers.length, 1);
        await opening;
        assert.equal(loaded.calls.length, 1);
        assert.equal(loaded.calls[0][0], 'codexTabs.openDocument');
        assert.equal(loaded.calls[0][2].viewColumn, 2);
        assert.equal(fs.readFileSync(loaded.writeLog, 'utf8'), '');
        assert.deepEqual(fileContents(dir), before);
        assert.deepEqual(loaded.errors, []);
    });

    test(`a cold fallback with ${registryState} registry writes only after registration appears`, { timeout: 10000 }, async t => {
        const dir = installation(t), loaded = fallbackRuntime(t, dir, registryState);
        const before = fileContents(dir);
        await loaded.api.helpers.openCodexTab(2);
        assert.equal(fs.readFileSync(loaded.writeLog, 'utf8'), '', 'an unregistered fallback must not start a transaction');
        assert.equal(loaded.calls.length, 0);
        assert.deepEqual(fileContents(dir), before);
        loaded.register();
        await loaded.api.helpers.openCodexTab(2);
        assert.equal(loaded.calls.length, 1, 'registration permits a fresh verification and the original hotkey flow');
        assert.ok(fs.existsSync(path.join(dir, '.codex-tabs/manifest.json')));
        assert.notEqual(fs.readFileSync(loaded.writeLog, 'utf8'), '', 'the registered cold installation must actually be patched');
    });
}
