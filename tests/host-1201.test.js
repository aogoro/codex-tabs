'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const h = require('./helpers.cjs');
const targets = require('../lib/targets');

// December's provider keeps the native preview request in a helper and handles
// view focus in the message switch. No installed extension is needed by tests.
function fixture(t) {
    const { api } = h.load();
    let stock = h.host.replace('case"inbox-item-set-read-state":break', 'case"view-focused":{this.focusedView=this.getFocusedChat(view)??this.focusedView;break}case"inbox-item-set-read-state":break');
    const start = stock.indexOf('async resolveCustomEditor(');
    const end = api.helpers.findBraceSpanEnd(stock, stock.indexOf('{', start));
    stock = stock.slice(0, start) + 'async resolveCustomEditor(e,r,n){let i=parse(e.uri);if(!i)throw new Error("Invalid URI");let{conversationId:c}=i;this.editorPanels.set(r,{isChat:!0,initialRoute:i.path}),c!=null&&this.registerOnDidDisposeForWebviewPanel(r,c);let l=null,m=null;if(c!=null)try{let{summary:s}=await this.codexMcpConnection.getConversationSummary(c);l=s.preview,m=s.modelProvider}catch{}if(n.isCancellationRequested||!this.isPanelAlive(r)){this.removePanel(r);return}r.title=title(l),r.iconPath={light:v.Uri.joinPath(this.extensionUri,"resources","blossom-black.svg"),dark:v.Uri.joinPath(this.extensionUri,"resources","blossom-white.svg")},c!=null&&this.chatSessionItemProvider?.registerPendingConversation({conversationId:c,resource:e.uri,label:l??void 0,modelProvider:m}),await this.initializeWebview(r.webview,"panel",r.onDidDispose,()=>{}),c!=null&&(async()=>{try{let before=r.title,p=await nativePreview(this.codexMcpConnection,c);r.title===before&&(r.title=title(p))}catch{}})()}' + stock.slice(end + 1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-host-1201-test-'));
    t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
    fs.mkdirSync(path.join(dir, 'out'));
    const file = path.join(dir, 'out', 'extension.js');
    fs.writeFileSync(file, stock);
    const report = {skipped:[]};
    // Deliberately absent: the host path must not inspect renderer assets.
    api.patchHost1201(path.join(dir, 'missing-assets'), file, h.ids, report);
    assert.deepEqual(Array.from(report.skipped), []);
    const code = fs.readFileSync(file, 'utf8');
    return {api, file, code};
}

test('1201 host patches register commands and remain byte-identical on repeat', t => {
    const {api, file, code} = fixture(t);
    new vm.Script(code);
    const f = h.runHost(code);
    const commands = new Map();
    f.context.v.commands.registerCommand = (id, handler) => { commands.set(id, handler); return {dispose(){}}; };
    vm.runInContext('registerNative(this.provider)', vm.createContext({...f.context, provider:f.instance}));
    assert.deepEqual([...commands.keys()], ['codexTabs.openDocument', 'codexTabs.registerDocuments', 'codexTabs.revealDocument', 'codexTabs.drafts', 'codexTabs.confirmClosed', 'chatgpt.addToThread']);
    const repeated = {skipped:[]};
    api.patchHost1201('/missing-assets', file, h.ids, repeated);
    assert.deepEqual(Array.from(repeated.skipped), []);
    assert.equal(fs.readFileSync(file, 'utf8'), code);
    assert.ok(code.includes('/*codex-tabs-draft-archive-v1*/'));
    assert.ok(code.includes('this.codexTabsNameUpdated(m,p,"local")'));
});

test('1201 restored managed panel initializes while its metadata request is pending', async t => {
    const {code} = fixture(t);
    const f = h.runHost(code);
    const uri = h.uri('/Codex', 'codexOpen=draft');
    f.context.v.workspace = { getConfiguration: () => ({ get: () => true }) };
    f.store.set('codex-tabs.route.v2:' + uri.toString(), {path:'/local/thread', title:'Saved title', pending:true});
    let initialize = 0, finish;
    f.instance.codexMcpConnection.request = () => new Promise(resolve => { finish = resolve; });
    f.instance.initializeWebview = async () => { initialize++; };
    const panel = {webview:{}, onDidDispose:() => ({dispose(){}})};
    await f.instance.resolveCustomEditor({uri}, panel, {isCancellationRequested:false});
    assert.equal(initialize, 1);
    assert.equal(typeof finish, 'function');
    assert.equal(panel.title, 'Saved title');
    assert.equal(f.instance.editorPanels.get(panel).codexTabsDocumentId, 'draft');
    finish({result:{thread:{name:'Fresh title'}}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(panel.title, 'Fresh title');
});

test('1201 focus event scopes selection to that panel and preserves native context fallback', async t => {
    const {code} = fixture(t);
    const f = h.runHost(code);
    const panel = {webview:{}};
    f.instance.editorPanels.set(panel, {initialRoute:'/Codex'});
    f.instance.getFocusedChat = view => view === panel.webview ? {kind:'panel', panel} : {kind:'sidebar'};
    await f.instance.handleMessage(panel.webview, {type:'view-focused'});
    assert.equal(f.instance.codexTabsLastPanel, panel);
    assert.equal(targets.tracksFocusedPanel(code), true);
    f.context.v.window.activeTextEditor = {document:{uri:{scheme:'file', fsPath:'/a.js'}}, selection:{start:{line:2},end:{line:4,character:0}}};
    f.context.Wqe = path;
    let fallback = 0;
    f.context.Is = async () => { fallback++; };
    f.instance.addContextFile = () => { fallback++; };
    f.context.provider = f.instance;
    await vm.runInContext('Gqe(provider,{codexTabsKeepEditor:true})', f.context);
    assert.equal(fallback, 0);
    const message = f.calls.at(-1);
    assert.equal(message.panel, panel);
    assert.equal(message.message.file.startLine, 3);
    assert.equal(message.message.file.endLine, 4);
    await vm.runInContext('Gqe(provider)', f.context);
    assert.equal(fallback, 2);
});

test('question badge follows the thread, survives rename and never pollutes saved labels', async t => {
    const { code } = fixture(t);
    const f = h.runHost(code);
    f.context.v.workspace = { getConfiguration: () => ({ get: () => true }) };
    const panel = { webview: {} };
    const entry = { initialRoute: '/local/a', codexTabsThread: 'a', codexTabsHost: 'local', codexTabsLabel: 'A', codexTabsKey: 'key' };
    f.instance.editorPanels.set(panel, entry);
    const send = (pending, threadId = 'a', hostId = 'local') => f.instance.handleMessage(panel.webview,
        { type: 'codex-tabs-questions', threadId, hostId, pending });
    await send(true);
    assert.equal(panel.title, '❓ A');
    await entry.codexTabsRouteWrite;
    assert.equal(f.store.get('key').title, 'A');
    assert.equal(f.store.get('key').confirmedPending, true);
    await f.instance.handleMessage(panel.webview, { type: 'codex-tabs-rendered-title', path: '/local/a', title: 'B' });
    await send(false, 'b');
    await send(false, 'a', 'remote');
    assert.equal(panel.title, '❓ B');
    await send(false);
    assert.equal(panel.title, 'B');
    await entry.codexTabsRouteWrite;
    assert.equal(f.store.get('key').confirmedPending, undefined);
    await send(true);
    await f.instance.codexTabsSetRoute(panel, '/Codex', null);
    assert.equal(panel.title, 'Codex');
    assert.equal(entry.codexTabsPending, false);
});
