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
    assert.deepEqual(state['composer-prompt-drafts-v2'], {});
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
    const code = `const fs=require('node:fs');const {DraftArchive}=require(${JSON.stringify(require.resolve('../lib/draft-archive'))});const a=new DraftArchive({get(){},keys(){return[]},async update(){}},${JSON.stringify(root)});const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(${JSON.stringify(stage)}==='after')rename(from,to);process.stdout.write('paused');process.kill(process.pid,'SIGSTOP');if(${JSON.stringify(stage)}==='before')rename(from,to)};a.locked(${JSON.stringify(id)},()=>a.writeRecord(${JSON.stringify(id)},{version:1,atoms:{${JSON.stringify(atom)}:{${JSON.stringify(key(id))}:['new']}}}));`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('child exited early'))); });
        child.kill('SIGKILL');
        await new Promise(resolve => child.once('exit', resolve));
        await archive.locked(id, async () => assert.deepEqual(archive.record(id).atoms[atom][key(id)], [stage === 'before' ? 'old' : 'new']));
    } finally { child.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); }
});
