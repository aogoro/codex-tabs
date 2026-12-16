'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { patchDrafts } = require('../lib/drafts-1201');
const composer = 'function key(e){switch(e.kind){case"new":switch(e.entrypoint){case"home":return e.homeDraftKey??e.draftThreadLocationId??(null==e.gptId?location({entrypoint:"home"}):`gpt-draft:${e.gptId}`);case"panel":return location({entrypoint:e.entrypoint});case"pull-request-review":return e.draftThreadLocationId}case"local":return e.clientThreadId;case"other":return"other"}}';
const chat = 'function homeKey(e,t,n){let{accountId:r,accountLoading:i,authMethod:a,authenticatedAccountId:o,userId:l}=e.get(auth);return"comparison"!==n&&"chatgpt"===a&&(r===o||i&&null==r)&&null!=o&&null!=l?JSON.stringify([l,o,t??"new-conversation",...null==n?[]:[n]]):null}';
const retained = 'var A=n("Sd8U");let exports={eL:key,tail:0};let u="composer-retained-documents-v1",c=atom();function tg(e){return"local"===e.value.kind&&null!=e.value.conversationId?(0,P.s8)(e.value.conversationId):(0,A.eL)(e.value)}function read(e){let n=tg(e),r=(e.get(H.Mj)??(0,M.TB)(H.Nx,{}))[n];return r}';
const reducer = 'function reduce(d,t){let u=t.maxEntries;if(null!=u){let e=Object.keys(d),t=Math.max(0,e.length-u);for(let n of e.slice(0,t))delete d[n]}if(null!=t.maxBytes){let e=2;for(let[n,r]of Object.entries(d).reverse()){let a=new TextEncoder().encode(JSON.stringify({[n]:r})).byteLength-2,i=e+a+ +(e>2&&a>0);i>t.maxBytes?delete d[n]:e=i}}return d}';
function specs(table = chat + retained, route = composer + 'const exports={eL:key,tail:0};') {
    let patches;
    patchDrafts('', group => { patches = group; }, {}, { readFileSync(file) { return file === 'route' ? route : table; } }, { route: 'route', draftChat: 'chat', draftLimits: 'limits' });
    return patches;
}
function run(source, nonce) {
    const context = vm.createContext({ TextEncoder, auth: {}, location: ({ entrypoint }) => entrypoint + '-draft', document: { querySelector: () => nonce == null ? null : { content: nonce } } });
    vm.runInContext(source, context);
    return context;
}
test('1201 keys isolate reused documents and preserve explicit and stock keys', () => {
    const [main, gpt] = specs();
    for (const [spec, source] of [[main, composer], [gpt, chat]]) {
        const patched = spec.transform(source);
        assert.ok(spec.verify(patched));
        assert.equal(spec.transform(patched), patched);
        assert.throws(() => spec.transform(patched.replace('function __codexTabsHomeDraftKeyV1', 'function broken')), /Partial/);
    }
    const code = main.transform(composer), a = run(code, 'A'), b = run(code, 'B'), stock = run(code);
    const home = { kind: 'new', entrypoint: 'home' };
    assert.notEqual(a.key(home), b.key(home));
    assert.equal(a.key(home), run(code, 'A').key(home));
    assert.equal(stock.key(home), 'home-draft');
    assert.equal(a.key({ ...home, homeDraftKey: 'explicit' }), 'explicit');
    assert.equal(a.key({ kind: 'local', clientThreadId: 'actual' }), 'actual');
    const account = { get: () => ({ accountId: 'account', authenticatedAccountId: 'account', userId: 'user', authMethod: 'chatgpt' }) };
    const ca = run(gpt.transform(chat), 'A'), cb = run(gpt.transform(chat), 'B');
    assert.notEqual(ca.homeKey(account, null), cb.homeKey(account, null));
    assert.equal(ca.homeKey(account, 'thread'), cb.homeKey(account, 'thread'));
    assert.equal(ca.homeKey(account, null, 'comparison'), null);
});
test('1201 rejects retained lookups disconnected from the composer key', () => {
    assert.throws(() => specs((chat + retained).replace('(0,A.eL)(e.value)', '(0,A.other)(e.value)')), /retained/);
    assert.throws(() => specs((chat + retained).replace('[n];return r', '[wrong];return r')), /retained/);
});
test('1212 retained documents must use the exported composer key and storage atom', () => {
    const route = 'const modules={Sd8U(e,t,n){' + composer + 'n.d(t,{},{a:0,e:key,f:0})}}';
    const direct = chat + 'const modules={HWdm(e,t,n){let c="composer-retained-documents-v1",d=u.m(c,void 0);n.d(t,{},{K:0,M:d,N:c,Z:0})},'
        + 'Tx0J(e,t,n){var R=n("Sd8U"),J=n("HWdm");'
        + 'function read(e){let n=tR(e),r=(e.get(J.M)??N.T(J.N,{}))[n];return r}'
        + 'function tR(e){return"local"===e.value.kind&&null!=e.value.conversationId?L.$(e.value.conversationId):R.e(e.value)}}}';
    assert.equal(specs(direct, route).length, 3);
    for (const broken of ['R.e', 'J.M', 'J.N', '[n];return r', 'Sd8U', '"HWdm"', 'M:d', 'N:c', 'var R=']) {
        assert.throws(() => specs(direct.replace(broken, 'wrong'), route), /retained/, broken);
    }
    assert.throws(() => specs(direct, route.replace('e:key', 'e:wrong')), /retained/);
});
test('1201 renderer limits retain owned drafts and keep stock entry and byte limits', () => {
    const spec = specs()[2], code = spec.transform(reducer), context = run(code);
    assert.ok(spec.verify(code));
    assert.equal(spec.transform(code), code);
    const owned = 'codex-tabs-home-v1:["A"]:home';
    let result = context.reduce({ old: 'old', [owned]: 'draft', recent: 'recent' }, { maxEntries: 1 });
    assert.equal(result.old, undefined);
    assert.equal(result[owned], 'draft');
    assert.equal(result.recent, 'recent');
    result = context.reduce({ stock: 'large value', [owned]: 'draft' }, { maxBytes: 2 });
    assert.equal(result.stock, undefined);
    assert.equal(result[owned], 'draft');
    const compound = JSON.stringify(['user', 'account', owned]);
    result = context.reduce({ [compound]: 'gpt draft', stock: 'value' }, { maxEntries: 0, maxBytes: 2 });
    assert.equal(result[compound], 'gpt draft');
    assert.equal(result.stock, undefined);
    assert.throws(() => spec.transform(code.replace('function __codexTabsDraftOwner', 'function broken')), /Partial/);
});

test('split renderer limits preserve owned drafts and refuse helpers on different records', () => {
    const split = 'function reduce(d,t){let u=t.maxEntries;return null!=u&&function(e,t,n){let r=Object.keys(e),a=Math.max(0,r.length-t);for(let t of r.slice(0,a))delete e[t]}(d,u,null),null!=t.maxBytes&&function(e,t){let n=2;for(let[r,a]of Object.entries(e).reverse()){let i=new TextEncoder().encode(JSON.stringify({[r]:a})).byteLength-2;if(n+i>t)delete e[r];else n+=i}}(d,t.maxBytes),d}';
    const spec = specs()[2];
    const code = spec.transform(split);
    assert.equal(spec.transform(code), code);
    const owned = 'codex-tabs-home-v1:["A"]:home';
    const context = run(code);
    for (const limits of [{ maxEntries: 0 }, { maxBytes: 2 }]) {
        const record = context.reduce({ stock: 'old', [owned]: 'draft' }, limits);
        assert.equal(record.stock, undefined);
        assert.equal(record[owned], 'draft');
    }
    assert.throws(() => spec.transform(split.replace('(d,t.maxBytes)', '(other,t.maxBytes)')), /different records/);
});
