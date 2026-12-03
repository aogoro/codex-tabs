'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { isDeepStrictEqual } = require('node:util');
const { DraftArchive, patchDraftArchiveHost } = require('../lib/draft-archive');
function memory(initial = {}) {
    const values = structuredClone(initial);
    return { get: key => structuredClone(values[key]), keys: () => Object.keys(values),
        async update(key, value) { if (value === undefined) delete values[key]; else values[key] = structuredClone(value); } };
}
const key = id => 'codex-tabs-home-v1:' + JSON.stringify([encodeURIComponent(id)]) + ':new-conversation';
const atom = 'composer-pull-request-attachment-drafts-v1';
function reducer(old, change) {
    const result = { ...old };
    for (const [k, item] of Object.entries(change.entries)) {
        if (item?.expectedValue !== undefined && !isDeepStrictEqual(result[k], item.expectedValue)) continue;
        if (item == null || item.delete) delete result[k]; else result[k] = item.value;
    }
    if (change.maxEntries != null) for (const k of Object.keys(result).slice(0, Math.max(0, Object.keys(result).length - change.maxEntries))) delete result[k];
    return result;
}
test('migrates 150 closed documents and ChatGPT compound keys, sends only the selected document', async () => {
    const storage = memory(), archive = new DraftArchive(storage);
    const entries = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [key('old-' + i), ['context-' + i]]));
    entries[JSON.stringify(['user', 'account', key('old-0')])] = 'chatgpt draft';
    entries.stock = ['stock'];
    const source = { [atom]: entries, other: 42 };
    const shared = await archive.migrate(source);
    assert.deepEqual(shared, { [atom]: { stock: ['stock'] }, other: 42 });
    assert.equal(archive.list().length, 150);
    assert.equal(Object.keys(archive.snapshot(shared, 'old-0')[atom]).length, 3);
    assert.equal(Object.keys(archive.snapshot(shared)[atom]).length, 1);
    assert.deepEqual(await archive.migrate(shared), shared);
    assert.equal(Object.keys(source[atom]).length, 152);
});
test('durability failure preserves source; divergent copies fail safely', async () => {
    const storage = memory(), archive = new DraftArchive(storage);
    const state = { [atom]: { [key('a')]: 'first' } };
    await archive.migrate(state);
    await assert.rejects(archive.migrate({ [atom]: { [key('a')]: 'second' } }), /Conflicting/);
    assert.equal(archive.record('a').atoms[atom][key('a')], 'first');
    storage.update = async () => { throw new Error('disk full'); };
    await assert.rejects(archive.migrate({ [atom]: { [key('new-on-full-disk')]: 'fresh' } }), /disk full/);
    assert.equal(state[atom][key('a')], 'first');
});
async function exerciseLimit(reduce) {
    const storage = memory(), archive = new DraftArchive(storage);
    archive.workspaceId = 'workspace';
    let state = {};
    for (let i = 0; i < 160; i++) state = await archive.update(state, atom, undefined,
        { entries: { [key('a-' + i)]: { value: ['context-' + i] }, ['stock-' + i]: { value: ['native'] } }, maxEntries: 100 }, reduce);
    assert.equal(Object.keys(state[atom]).length, 100);
    assert.equal(archive.list().length, 160);
    for (let i = 0; i < 160; i++) assert.deepEqual(archive.record('a-' + i).atoms[atom][key('a-' + i)], ['context-' + i]);
    assert.equal(archive.list()[0].canDelete, false);
    for (let i = 0; i < 160; i++) archive.claim('a-' + i, false);
    await archive.delete('a-0');
    assert.equal(archive.list().length, 159);
}
test('retains owned contexts above the native 100 limit while stock remains capped', () => exerciseLimit(reducer));
test('recognizes encoded document identity exactly once and leaves ordinary keys alone', () => {
    const archive = new DraftArchive(memory());
    assert.equal(archive.owner(key('percent%20id')), 'percent%20id');
    assert.equal(archive.owner('stock'), undefined);
    assert.equal(archive.owner(JSON.stringify(['user', key('id')])), 'id');
});
for (const version of ['26.1123.91003', '26.1123.92249']) {
    const file = '/Users/anton/.cursor/extensions/openai.chatgpt-' + version + '-darwin-arm64/out/extension.js';
    test('actual native reducer and host syntax ' + version, { skip: !fs.existsSync(file) }, async () => {
        const source = fs.readFileSync(file, 'utf8');
        const at = source.indexOf('let{timestampField:');
        const start = source.lastIndexOf('function ', at);
        const end = source.indexOf('return a}', at) + 'return a}'.length;
        let code = source.slice(start, end);
        const parser = /([\w$]+)\.safeParse\(e\)/.exec(code)[1];
        const equal = /\(0,([\w$]+)\.default\)/.exec(code)[1];
        const name = /function ([\w$]+)/.exec(code)[1];
        const context = vm.createContext({ TextEncoder, [parser]: { safeParse: value => ({ success: true, data: structuredClone(value ?? {}) }) }, [equal]: { default: isDeepStrictEqual } });
        vm.runInContext(code, context);
        await exerciseLimit((old, change, lookup) => structuredClone(context[name](old, change, lookup)));
        const patched = patchDraftArchiveHost(source);
        new vm.Script(patched);
        assert.equal(patchDraftArchiveHost(patched), patched);
    });
}
test('stock preference values preserve native arrays, primitives and undefined', async () => {
    const archive = new DraftArchive(memory());
    for (const value of [undefined, null, ['one', 'two'], { nested: { preference: true } }, false, 1]) {
        const state = await archive.update({ preference: 'old' }, 'preference', value, undefined, reducer);
        assert.deepEqual(state.preference, value);
    }
    const strange = { [key('not-a-draft')]: 'do not migrate this preference' };
    assert.deepEqual(await archive.migrate({ preference: strange }), { preference: strange });
    assert.deepEqual(archive.list(), []);
});
test('live claims prevent deletion until explicit closure', async () => {
    const archive = new DraftArchive(memory());
    const id = 'synthetic-claim-' + process.pid;
    await archive.migrate({ [atom]: { [key(id)]: 'synthetic' } });
    archive.claim(id, true);
    await assert.rejects(archive.delete(id), /open in another window/);
    archive.claim(id, false);
    await archive.delete(id);
    assert.equal(archive.list().length, 0);
});
test('renderer limits exclude owned entries while ordinary entries keep their cap', () => {
    const { patchDraftArchiveRenderer } = require('../lib/draft-archive');
    const fixture = 'function limits(s,t){if(t.maxEntries!=null){let e=Object.keys(s);for(let n of e.slice(0,Math.max(0,e.length-t.maxEntries)))delete s[n]}if(t.maxBytes!=null){let e=2;for(let[n,r]of Object.entries(s).reverse()){let i=new TextEncoder().encode(JSON.stringify({[n]:r})).byteLength;e+=i}}return s}';
    const context = vm.createContext({ TextEncoder });
    vm.runInContext(patchDraftArchiveRenderer(fixture), context);
    const value = Object.fromEntries(Array.from({ length: 160 }, (_, i) => [key('renderer-' + i), ['context']]));
    for (let i = 0; i < 130; i++) value['stock-' + i] = ['stock'];
    const result = context.limits(value, { maxEntries: 100 });
    assert.equal(Object.keys(result).length, 260);
    assert.equal(Object.keys(result).filter(k => k.startsWith('stock')).length, 100);
});
test('rich draft preview is bounded plain text and DTO omits document bodies', async () => {
    const archive = new DraftArchive(memory());
    await archive.migrate({ 'composer-prompt-drafts-v2': { [key('preview')]: { prompt: { document: { content: [{ content: [{ text: 'first line\nsecond line' }] }] } } } } });
    const dto = archive.list()[0];
    assert.equal(dto.label, 'first line');
    assert.equal(dto.atoms, undefined);
    assert.equal(dto.canDelete, false);
});
test('legacy prompt entries remain available while native record migration writes v2', async () => {
    const archive = new DraftArchive(memory());
    const id = 'synthetic-legacy-' + process.pid;
    await archive.migrate({ 'composer-prompt-drafts-v1': { [key(id)]: { prompt: 'legacy' } } });
    const state = await archive.update({}, 'composer-prompt-drafts-v2', undefined,
        { legacyStorageKey: 'composer-prompt-drafts-v1', entries: { [key(id)]: { value: { prompt: 'new' } } } }, reducer);
    assert.equal(archive.record(id).atoms['composer-prompt-drafts-v1'][key(id)].prompt, 'legacy');
    assert.equal(archive.record(id).atoms['composer-prompt-drafts-v2'][key(id)].prompt, 'new');
    assert.equal(state['composer-prompt-drafts-v2'], undefined);
    archive.claim(id, false);
});
test('native empty draft deletion does not allocate durable records or claim directories', async () => {
    const archive = new DraftArchive(memory());
    const id = 'synthetic-empty-' + require('node:crypto').randomUUID();
    await archive.update({}, 'composer-prompt-drafts-v2', undefined, { entries: { [key(id)]: { delete: true } } }, reducer);
    assert.deepEqual(archive.list(), []);
    assert.equal(fs.existsSync(archive.claimDirectory(id)), false);
});
test('lock lease recovers after a real process is killed', async () => {
    const { spawn } = require('node:child_process');
    const archive = new DraftArchive(memory());
    const id = 'synthetic-crash-' + require('node:crypto').randomUUID();
    const modulePath = require.resolve('../lib/draft-archive');
    const code = `const {DraftArchive}=require(${JSON.stringify(modulePath)});const a=new DraftArchive({});a.locked(${JSON.stringify(id)},()=>{process.stdout.write('locked');return new Promise(()=>{})});setInterval(()=>{},1000);`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('child exited early'))); });
        child.kill('SIGKILL');
        await new Promise(resolve => child.once('exit', resolve));
        let entered = false;
        await archive.locked(id, async () => { entered = true; });
        assert.equal(entered, true);
        assert.equal(fs.existsSync(archive.claimDirectory(id)), false);
    } finally { child.kill('SIGKILL'); }
});
test('erasing all content removes the empty record and its claim directory', async () => {
    const archive = new DraftArchive(memory());
    const id = 'synthetic-erase-' + require('node:crypto').randomUUID();
    await archive.update({}, 'composer-prompt-drafts-v2', undefined, { entries: { [key(id)]: { value: 'draft' } } }, reducer);
    await archive.update({}, 'composer-prompt-drafts-v2', undefined, { entries: { [key(id)]: { delete: true } } }, reducer);
    assert.deepEqual(archive.list(), []);
    assert.equal(fs.existsSync(archive.claimDirectory(id)), false);
});
test('atomic file backend reads fresh revisions across windows and enforces workspace ownership', async () => {
    const path = require('node:path'), os = require('node:os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-draft-files-'));
    try {
        const a = new DraftArchive(memory(), root), b = new DraftArchive(memory(), root);
        a.workspaceId = b.workspaceId = 'workspace';
        a.activeIds = b.activeIds = new Set(['document']);
        await a.update({}, atom, undefined, { entries: { [key('document')]: { value: ['first'] } } }, reducer);
        const oldRevision = a.record('document').revision;
        await b.update({}, atom, undefined, { entries: { [key('document')]: { value: ['second'] } } }, reducer);
        assert.deepEqual(a.record('document').atoms[atom][key('document')], ['second']);
        a.claim('document', false);
        await assert.rejects(a.delete('document', oldRevision), /changed in another window/);
        a.workspaceId = 'other-workspace';
        assert.throws(() => a.snapshot({}, 'document'), /another workspace/);
        await assert.rejects(a.update({}, atom, undefined, { entries: { [key('document')]: { value: ['wrong'] } } }, reducer), /another workspace/);
        assert.deepEqual(b.snapshot({}, 'document')[atom][key('document')], ['second']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('legacy file archives expose no body before a workspace claim', async () => {
    const path = require('node:path'), os = require('node:os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-draft-legacy-files-'));
    try {
        const archive = new DraftArchive(memory(), root);
        archive.workspaceId = 'workspace';
        await archive.migrate({ [atom]: { [key('legacy')]: ['private legacy'] } });
        assert.throws(() => archive.snapshot({}, 'legacy'), /explicit recovery/);
        assert.equal(archive.list()[0].canDelete, false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('migration rechecks existing contents after acquiring the document lease', async () => {
    const archive = new DraftArchive(memory());
    const id = 'synthetic-interleave-' + require('node:crypto').randomUUID();
    const source = { [atom]: { [key(id)]: ['original'] } };
    await archive.migrate(source);
    const locked = archive.locked.bind(archive);
    let interleaved = false;
    archive.locked = (doc, task) => locked(doc, async () => {
        if (!interleaved) { interleaved = true; const newer = structuredClone(archive.record(doc)); newer.atoms[atom][key(doc)] = ['newer']; await archive.writeRecord(doc, newer); }
        return task();
    });
    await assert.rejects(archive.migrate(source), /Conflicting/);
    assert.deepEqual(archive.record(id).atoms[atom][key(id)], ['newer']);
    assert.deepEqual(source[atom][key(id)], ['original']);
});
for (const stage of ['before', 'after']) test('file archive remains recoverable after kill ' + stage + ' atomic rename', async () => {
    const { spawn } = require('node:child_process');
    const path = require('node:path'), os = require('node:os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-draft-crash-files-'));
    const archive = new DraftArchive(memory(), root);
    const id = 'synthetic-atomic-crash';
    await archive.locked(id, () => archive.writeRecord(id, { version: 1, atoms: { [atom]: { [key(id)]: ['old'] } } }));
    const code = `const fs=require('node:fs');const {DraftArchive}=require(${JSON.stringify(require.resolve('../lib/draft-archive'))});const a=new DraftArchive({get(){},keys(){return[]},async update(){}},${JSON.stringify(root)});const rename=fs.promises.rename;fs.promises.rename=async(from,to)=>{if(${JSON.stringify(stage)}==='after')await rename(from,to);process.stdout.write('paused');process.kill(process.pid,'SIGSTOP');if(${JSON.stringify(stage)}==='before')await rename(from,to)};a.locked(${JSON.stringify(id)},()=>a.writeRecord(${JSON.stringify(id)},{version:1,atoms:{${JSON.stringify(atom)}:{${JSON.stringify(key(id))}:['new']}}}));`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('child exited early'))); });
        child.kill('SIGKILL');
        await new Promise(resolve => child.once('exit', resolve));
        await archive.locked(id, async () => assert.deepEqual(archive.record(id).atoms[atom][key(id)], [stage === 'before' ? 'old' : 'new']));
    } finally { child.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); }
});
function nativeArchiveFixture(root, initial = {}) {
    const fixture = require('./helpers.cjs').host;
    const context = vm.createContext({ require, process, console, structuredClone, queueMicrotask, TextEncoder,
        me: { PERSISTED_ATOM_STATE: 'persisted-atom-state' }, z3e: reducer });
    const { Host, DraftStorage } = vm.runInContext(patchDraftArchiveHost(fixture) + ';({Host,DraftStorage})', context);
    const storage = memory(initial), sharedWrites = [], sharedEvents = [], broadcasts = [], messages = [];
    const state = new DraftStorage();
    Object.assign(state, { storage, queuedFollowUpsPath: require('node:path').join(root, 'queued-follow-ups.json'),
        pendingUpdates: new Map(), pendingPersistedAtomUpdates: new Map(),
        enqueueUpdate(key, task) {
            const next = (this.pendingUpdates.get(key) ?? Promise.resolve()).catch(() => {}).then(task);
            this.pendingUpdates.set(key, next);
            return next.finally(() => { if (this.pendingUpdates.get(key) === next) this.pendingUpdates.delete(key); });
        },
        onDidUpdateEntryEmitter: { fire: value => sharedEvents.push(value) },
        onDidUpdatePersistedAtomEmitter: { fire: value => broadcasts.push(value) } });
    const update = storage.update;
    storage.update = async (key, value) => { if (key === 'persisted-atom-state') sharedWrites.push(value); await update(key, value); };
    const host = new Host();
    host.globalState = state;
    host.editorPanels = new Map();
    host.readPersistedAtomState = async () => {
        await state.pendingUpdates.get('persisted-atom-state')?.catch(() => {});
        return storage.get('persisted-atom-state') ?? {};
    };
    host.findPanelByWebview = view => [...host.editorPanels].find(([panel]) => panel.webview === view)?.[0];
    host.getWebviewForPanel = panel => panel.webview;
    host.deliver = (view, message) => messages.push({ view, message: structuredClone(message) });
    const addView = id => { const view = {}; host.editorPanels.set({ webview: view }, { codexTabsDocumentId: id }); return view; };
    return { host, state, storage, sharedWrites, sharedEvents, broadcasts, messages, addView };
}
test('panel startup reads shared composer state once, after pending native writes', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-startup-state-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const key = 'persisted-atom-state';
    const a = nativeArchiveFixture(root, { [key]: { preference: 'old' } });
    const get = t.mock.method(a.storage, 'get');
    const view = a.addView('new-home');
    const pending = a.state.enqueueUpdate(key, () => a.storage.update(key, { preference: 'current' }));
    await Promise.all([pending, a.host.sendPersistedAtomState(view)]);
    assert.equal(get.mock.calls.filter(call => call.arguments[0] === key).length, 1);
    assert.deepEqual(a.messages.at(-1).message.state, { preference: 'current' });
});
test('opening a panel preserves native broadcasts for concurrent shared preference updates', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-startup-broadcast-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = nativeArchiveFixture(root);
    const view = a.addView('new-home');
    const write = a.state.updatePersistedAtomValue('ordinary-preferences', { enabled: true });
    await Promise.all([write, a.host.sendPersistedAtomState(view)]);
    assert.equal(a.broadcasts.length, 1);
    assert.equal(a.broadcasts[0].key, 'ordinary-preferences');
    assert.equal(a.state.pendingPersistedAtomUpdates.size, 0);
    assert.equal(a.messages.at(-1).message.state['ordinary-preferences'].enabled, true);
});
test('active full sync includes a native preference write ordered immediately before its refresh', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-sync-order-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = nativeArchiveFixture(root, { 'persisted-atom-state': { preference: 'old' } });
    await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'workspace', activeIds: ['one'] });
    const view = a.addView('one');
    let write;
    const enqueue = a.state.enqueueUpdate.bind(a.state);
    a.state.enqueueUpdate = (key, task) => {
        a.state.enqueueUpdate = enqueue;
        write = a.state.updatePersistedAtomValue('preference', 'new');
        return enqueue(key, task);
    };
    await a.host.sendPersistedAtomState(view);
    await write;
    assert.equal(a.broadcasts.at(-1).value, 'new');
    assert.equal(a.messages.at(-1).message.state.preference, 'new');
});

test('a full panel sync sees attachments migrated by another archive instance', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-peer-migration-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const id = 'shared-document';
    const a = nativeArchiveFixture(root, { 'persisted-atom-state': {
        'composer-prompt-drafts-v2': { [key(id)]: 'prompt' },
    } });
    const view = a.addView(id);
    await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'workspace', activeIds: [id] });
    const peer = new DraftArchive(memory(), root);
    await peer.migrate({ [atom]: { [key(id)]: ['legacy attachment'] } });
    await a.host.sendPersistedAtomState(view);
    const full = a.messages.at(-1).message.state;
    assert.equal(full['composer-prompt-drafts-v2'][key(id)], 'prompt');
    assert.deepEqual(full[atom][key(id)], ['legacy attachment']);
});

test('native configure atomically claims legacy source before initial body sync and resyncs its own view', async () => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-claim-'));
    try {
        const initial = { 'persisted-atom-state': { [atom]: { [key('legacy-first')]: ['private context'], stock: ['shared'] } } };
        const a = nativeArchiveFixture(root, initial), view = a.addView('legacy-first'), other = a.addView('unrelated');
        await a.host.sendPersistedAtomState(view);
        assert.equal(a.messages.at(-1).message.state[atom][key('legacy-first')], undefined);
        await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['legacy-first'] });
        await new Promise(resolve => setImmediate(resolve));
        const own = a.messages.filter(item => item.view === view).at(-1).message;
        assert.deepEqual(own.state[atom][key('legacy-first')], ['private context']);
        assert.equal(a.messages.some(item => item.view === other), false);
        assert.deepEqual(a.storage.get('persisted-atom-state')[atom], { stock: ['shared'] });
        const b = nativeArchiveFixture(root, initial);
        b.addView('legacy-first');
        await assert.rejects(b.host.codexTabsManageDrafts({ action: 'opened', workspaceId: 'B', id: 'legacy-first', recover: true }), /another workspace/);
        assert.equal(b.messages.length, 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('native configure claims first-open legacy without a preceding sync and skips foreign ids independently', async () => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-configure-'));
    try {
        const a = nativeArchiveFixture(root, { 'persisted-atom-state': { [atom]: { [key('foreign')]: ['A'] } } });
        await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['foreign'] });
        const b = nativeArchiveFixture(root, { 'persisted-atom-state': { [atom]: { [key('own')]: ['B'] } } });
        const view = b.addView('own');
        await b.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'B', activeIds: ['foreign', 'own'] });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(b.messages.find(item => item.view === view).message.state[atom][key('own')], ['B']);
        const archived = new DraftArchive(memory(), root);
        assert.equal(archived.record('foreign').workspaceId, 'A');
        assert.equal(archived.record('own').workspaceId, 'B');
        assert.deepEqual(b.storage.get('persisted-atom-state')[atom], {});
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('native owned-only changes skip shared writes and broadcasts and resync only the source view', async () => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-owned-'));
    try {
        const a = nativeArchiveFixture(root), own = a.addView('doc'), other = a.addView('other');
        await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['doc', 'other'] });
        await new Promise(resolve => setImmediate(resolve));
        a.messages.length = a.sharedWrites.length = a.sharedEvents.length = a.broadcasts.length = 0;
        await a.host.handleMessage(own, { type: 'persisted-atom-update', key: atom, recordUpdate: { entries: { [key('doc')]: { value: ['new own context'] } }, maxEntries: 100 } });
        assert.equal(a.sharedWrites.length, 0);
        assert.equal(a.sharedEvents.length, 0);
        assert.equal(a.broadcasts.length, 0);
        assert.equal(a.messages.length, 1);
        assert.equal(a.messages[0].view, own);
        assert.equal(a.messages[0].message.type, 'persisted-atom-updated');
        assert.deepEqual(a.messages[0].message.value[key('doc')], ['new own context']);
        const fsRead = fs.readFileSync;
        let reads = 0;
        fs.readFileSync = (...args) => { reads++; return fsRead(...args); };
        try {
            a.host.postMessageToWebview(own, { type: 'persisted-atom-updated', key: 'ordinary-preferences', value: null, deleted: true });
            a.host.postMessageToWebview(other, { type: 'persisted-atom-updated', key: 'ordinary-preferences', value: { enabled: true }, deleted: false });
            assert.equal(reads, 0);
        } finally { fs.readFileSync = fsRead; }
        assert.equal(a.messages.at(-2).message.deleted, true);
        await assert.rejects(a.host.handleMessage(own, { type: 'persisted-atom-update', key: atom, recordUpdate: { entries: { [key('other')]: { value: ['spoofed'] } } } }), /does not belong to this document/);
        assert.equal(new DraftArchive(memory(), root).storage.get(new DraftArchive(memory(), root).key('other')), undefined);
        await a.host.handleMessage(own, { type: 'persisted-atom-update', key: atom, recordUpdate: { entries: { [key('doc')]: { value: ['mixed own'] }, stock: { value: ['stock update'] } }, maxEntries: 100 } });
        assert.equal(a.sharedWrites.length, 1);
        assert.equal(a.sharedEvents.length, 1);
        assert.equal(a.broadcasts.length, 1);
        assert.deepEqual(a.storage.get('persisted-atom-state')[atom], { stock: ['stock update'] });
        assert.deepEqual(a.messages.at(-1).message.value[key('doc')], ['mixed own']);
        assert.deepEqual(a.messages.at(-1).message.value.stock, ['stock update']);
        a.host.postMessageToWebview(other, { type: 'persisted-atom-updated', ...a.broadcasts[0], deleted: false });
        assert.equal(a.messages.at(-1).message.value[key('doc')], undefined);
        assert.deepEqual(a.messages.at(-1).message.value.stock, ['stock update']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('closed same-workspace documents reopen normally without the recovery flag', async () => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-reopen-'));
    try {
        const a = nativeArchiveFixture(root, { 'persisted-atom-state': { [atom]: { [key('reopen')]: ['saved'] } } });
        await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['reopen'] });
        await a.host.codexTabsManageDrafts({ action: 'closed', workspaceId: 'A', id: 'reopen' });
        a.addView('reopen');
        await a.host.codexTabsManageDrafts({ action: 'opened', workspaceId: 'A', id: 'reopen' });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(a.messages.at(-1).message.state[atom][key('reopen')], ['saved']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('legacy activation rejects another live process even in the same workspace', async () => {
    const { spawn } = require('node:child_process');
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-legacy-claim-race-'));
    const source = { [atom]: { [key('race')]: ['saved'] } };
    const code = `const {DraftArchive}=require(${JSON.stringify(require.resolve('../lib/draft-archive'))});const a=new DraftArchive({get(){},keys(){return[]},async update(){}},${JSON.stringify(root)});a.workspaceId='same';a.activate(${JSON.stringify(source)},'race',true).then(()=>{process.stdout.write('claimed');process.kill(process.pid,'SIGSTOP')});`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('child exited early'))); });
        const archive = new DraftArchive(memory(), root);
        archive.workspaceId = 'same';
        await assert.rejects(archive.activate(source, 'race', true), /open in another window/);
        assert.equal(archive.activeIds?.has('race') ?? false, false);
        child.kill('SIGKILL');
        await new Promise(resolve => child.once('exit', resolve));
        await archive.activate(source, 'race', true);
        assert.deepEqual(archive.snapshot({}, 'race')[atom][key('race')], ['saved']);
    } finally { child.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); }
});
test('native draft save and source delivery perform no synchronous filesystem operations', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-async-save-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = nativeArchiveFixture(root), view = a.addView('doc');
    await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['doc'] });
    await a.host.sendPersistedAtomState(view);
    a.messages.length = 0;
    const synchronous = Object.keys(fs).filter(name => name.endsWith('Sync') && typeof fs[name] === 'function');
    const spies = synchronous.map(name => t.mock.method(fs, name, () => { throw new Error('Synchronous filesystem operation: ' + name); }));
    try {
        await a.host.handleMessage(view, { type: 'persisted-atom-update', key: atom,
            recordUpdate: { entries: { [key('doc')]: { value: [{ path: 'context.js', startLine: 3, endLine: 8 }] } } } });
        await a.host.sendPersistedAtomState(view);
        assert.equal(a.messages.length, 2);
        assert.deepEqual(a.messages[0].message.value[key('doc')], [{ path: 'context.js', startLine: 3, endLine: 8 }]);
        assert.deepEqual(a.messages[1].message.state[atom][key('doc')], a.messages[0].message.value[key('doc')]);
        assert.equal(spies.reduce((count, spy) => count + spy.mock.calls.length, 0), 0);
    } finally { for (const spy of spies) spy.mock.restore(); }
    assert.deepEqual(new DraftArchive(memory(), root).record('doc').atoms[atom][key('doc')], [{ path: 'context.js', startLine: 3, endLine: 8 }]);
});
test('native ENOSPC before archive commit preserves the last delivery and allows retry', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-enospc-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = nativeArchiveFixture(root), view = a.addView('doc');
    await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['doc'] });
    const save = value => a.host.handleMessage(view, { type: 'persisted-atom-update', key: atom,
        recordUpdate: { entries: { [key('doc')]: { value } } } });
    await save([{ path: 'old.js' }]);
    const archive = new DraftArchive(memory(), root), committed = archive.record('doc');
    a.messages.length = a.sharedWrites.length = a.sharedEvents.length = a.broadcasts.length = 0;
    const rename = t.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    try {
        await assert.rejects(save([{ path: 'new.js' }]), { code: 'ENOSPC' });
        assert.equal(rename.mock.calls.length, 1);
        assert.deepEqual(archive.record('doc'), committed);
        assert.equal(a.messages.length, 0);
        assert.equal(a.sharedWrites.length + a.sharedEvents.length + a.broadcasts.length, 0);
        await a.host.sendPersistedAtomState(view);
        assert.deepEqual(a.messages.at(-1).message.state[atom][key('doc')], [{ path: 'old.js' }]);
    } finally { rename.mock.restore(); }
    await save([{ path: 'new.js' }]);
    assert.deepEqual(a.messages.at(-1).message.value[key('doc')], [{ path: 'new.js' }]);
    assert.deepEqual(archive.record('doc').atoms[atom][key('doc')], [{ path: 'new.js' }]);
    assert.notEqual(archive.record('doc').revision, committed.revision);
    assert.equal(a.state.pendingUpdates.size, 0);
});
test('queued native prompt and attachment saves preserve immutable inputs and attachment order', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-immutable-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const promptAtom = 'composer-prompt-drafts-v2';
    const a = nativeArchiveFixture(root), view = a.addView('doc');
    await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['doc'] });
    await a.host.sendPersistedAtomState(view);
    const freeze = value => {
        if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
        return value;
    };
    const attachments = [{ path: 'second.js', startLine: 20, endLine: 21 }, { path: 'first.js', startLine: 1, endLine: 4 }];
    const messages = freeze([
        { type: 'persisted-atom-update', key: promptAtom, recordUpdate: { entries: { [key('doc')]: { value: { prompt: { document: { content: [{ text: 'first prompt' }] } } } } } } },
        { type: 'persisted-atom-update', key: atom, recordUpdate: { entries: { [key('doc')]: { value: attachments } } } },
        { type: 'persisted-atom-update', key: promptAtom, recordUpdate: { entries: { [key('doc')]: { value: { prompt: 'latest prompt' } } } } },
    ]);
    const original = structuredClone(messages);
    await Promise.all(messages.map(message => a.host.handleMessage(view, message)));
    assert.deepEqual(messages, original);
    await a.host.sendPersistedAtomState(view);
    const saved = new DraftArchive(memory(), root).record('doc').atoms;
    assert.deepEqual(saved[atom][key('doc')], attachments);
    assert.deepEqual(saved[promptAtom][key('doc')], { prompt: 'latest prompt' });
    assert.deepEqual(a.messages.at(-1).message.state[atom][key('doc')], attachments);
    assert.deepEqual(a.messages.at(-1).message.state[promptAtom][key('doc')], { prompt: 'latest prompt' });
    assert.equal(a.sharedWrites.length, 0);
});
test('native save followed immediately by close and reopen waits for durable data', async t => {
    const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-native-save-reopen-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const a = nativeArchiveFixture(root), view = a.addView('doc');
    await a.host.codexTabsManageDrafts({ action: 'configure', workspaceId: 'A', activeIds: ['doc'] });
    await a.host.sendPersistedAtomState(view);
    const save = a.host.handleMessage(view, { type: 'persisted-atom-update', key: atom,
        recordUpdate: { entries: { [key('doc')]: { value: [{ path: 'unsent.js' }] } } } });
    const close = a.host.codexTabsManageDrafts({ action: 'closed', workspaceId: 'A', id: 'doc' });
    const reopen = a.host.codexTabsManageDrafts({ action: 'opened', workspaceId: 'A', id: 'doc' });
    await Promise.all([save, close, reopen]);
    await a.host.sendPersistedAtomState(view);
    assert.deepEqual(a.messages.at(-1).message.state[atom][key('doc')], [{ path: 'unsent.js' }]);
    const fresh = new DraftArchive(memory(), root).record('doc');
    assert.deepEqual(fresh.atoms[atom][key('doc')], [{ path: 'unsent.js' }]);
    assert.equal(fresh.closed, false);
    assert.equal(fresh.workspaceId, 'A');
    assert.equal(a.state.pendingUpdates.size, 0);
});
