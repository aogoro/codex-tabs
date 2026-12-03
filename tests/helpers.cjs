'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { COMPOSER_KEY_FIXTURE, CHATGPT_HOME_KEY_FIXTURE } = require('./draft-fixtures.cjs');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'extension.js');
const localRequire = createRequire(source);
const ids = { parserFn: 'parse', titleFn: 'title', ns: 'v', titleDefault: 'fallback', uriFn: 'uri', schemeConst: 'scheme', authConst: 'auth' };

function parser(param = 'e', scheme = 'scheme', authority = 'auth') {
    return `function parse(${param}){let{scheme:origScheme,authority:origAuth,path:origPath}=${param};if(origScheme!==${scheme}||origAuth!==${authority})return null;return{path:origPath+(${param}.query?"?"+${param}.query:""),conversationId:origPath.split("/")[1]==="local"?origPath.split("/")[2]:null}}`;
}

// A small stock bundle with real splice sites, independent of installed Cursor.
const host = "class DraftStorage{async updatePersistedAtomValue(t,r,n){let o=me.PERSISTED_ATOM_STATE;try{await this.enqueueUpdate(o,async()=>{let i=this.storage.get(o),s=i!=null&&typeof i==\"object\"?{...i}:{},a=n==null?r:z3e(s[t]??(n.legacyStorageKey==null?void 0:s[n.legacyStorageKey]),n,l=>s[l]);a===void 0?delete s[t]:s[t]=a,await this.storage.update(o,s),this.onDidUpdateEntryEmitter.fire({key:o,value:s}),this.pendingPersistedAtomUpdates.set(t,a)})}finally{this.pendingUpdates.has(o)||(this.pendingPersistedAtomUpdates.forEach((i,s)=>{this.onDidUpdatePersistedAtomEmitter.fire({key:s,value:i})}),this.pendingPersistedAtomUpdates.clear())}}}" + 'const scheme="openai-codex",auth="route",fallback="Codex";'
    + 'function title(e){return (e||fallback).substring(0,100)}'
    + 'function uri(e){return v.Uri.file(e).with({scheme:scheme,authority:auth})}'
    + parser()
    + 'class Host{async readPersistedAtomState(){return {}}async sendPersistedAtomState(t){let r=await this.readPersistedAtomState();this.postMessageToWebview(t,{type:"persisted-atom-sync",state:r})}postMessageToWebview(t,r){this.deliver(t,r)}createEditorPanel(options){let p=v.window.createWebviewPanel("x",options.title??fallback,{viewColumn:1});return this.editorPanels.set(p,{initialRoute:"/"})}'
    + 'async createNewPanel(){let u=uri("/extension/panel/new");await v.commands.executeCommand("vscode.openWith",u,"chatgpt.conversationEditor",{})}'
    + 'async resolveCustomEditor(e,r,n){let i=parse(e.uri);if(!i)return;this.editorPanels.set(r,{initialRoute:i.path});let a=null,c=i.conversationId;if(c!=null)try{let{summary:s}=await this.codexMcpConnection.getConversationSummary(c);let l=s.preview;r.title=title(l)}catch{}a!=null&&this.registerOnDidDisposeForWebviewPanel(r,a),this.initializeWebview(r),i.conversationId&&(async()=>{await this.previewLoader.fetchConversationPreviews()})()}'
    + 'registerOnDidDisposeForWebviewPanel(p,id=null){this.subscriptions.push(p.onDidDispose(()=>{let w=this.getWebviewForPanel(p);this.clearPendingRequestsForWebview(w),w&&(this.disposeClientCoordinationForWebview(w),this.workerBusMessageHandler.unregisterWebview(w)),this.removePanel(p),id&&this.chatSessionItemProvider?.clearPendingConversation(id)}))}'
    + 'async initializeWebview(w,role,closed){let timeout=this.rendererTimer,a=w.onDidReceiveMessage(()=>{});this.subscriptions.push(a,closed(()=>{timeout.dispose(),this.chunkedMessageSender.dispose(w)}))}'
    + 'findPanelByWebview(w){for(const p of this.editorPanels.keys())if(p.webview===w)return p}'
    + 'initialRouteMetaTag(p){let route=this.editorPanels.get(p)?.initialRoute??null;return route?`<meta name="initial-route" content="${route}">`:null}'
    + 'async handleMessage(view,msg){switch(msg.type){case"navigate-in-new-editor-tab":{this.stock(msg);break}case"inbox-item-set-read-state":break}}'
    + 'createClientCoordinationSession(e){let{sessionId:s}=this.registerAppHostSessionForWebview(e);this.coordinationViews.set(e,s);let a=!1;return{sessionId:s}}disposeClientCoordinationForWebview(e){}'
    + 'setFocusedViewForWebview(t){if(this.sidebarView?.webview===t){this.focusedView={kind:"sidebar"};return}let r=this.findPanelByWebview(t);if(r){if(r===this.diffPanel||r===this.planSummaryPanel)return;this.focusedView={kind:"panel",panel:r}}}'
    + 'notifications(){return{onRawNotification:e=>{let{method:m,params:p}=e;}}}}'
    + 'function registerNative(provider){v.commands.registerCommand("chatgpt.addToThread",async()=>Gqe(provider))}'
    + 'function Gqe(e){let t=v.window.activeTextEditor;if(!t)return Promise.resolve();let r=t.document.uri;if(r.scheme!=="file")return Promise.resolve();let n=t.selection.start.line+1,o=t.selection.end.line+1;return t.selection.end.character===0&&t.selection.end.line>t.selection.start.line&&o--,Hqe(e,r,{startLine:n,endLine:o})}'
    + 'async function Hqe(e,t,r){let n=t.fsPath,i={label:Wqe.basename(n),path:n,fsPath:n},s=r?{...i,startLine:r.startLine,endLine:r.endLine}:i;await Is(),e.addContextFile(s)}';
const threadRoute = 'function conv(x){return x}function thread(x,h,p,q){return{conversationId:conv(x),hostId:h,pathname:p,projectContext:null,routeKind:`local-thread`,routeTemplate:p,search:q}}';
const activeRouter = 'function ActiveRouter(){let location=useLocation();(0,R.useEffectEvent)(()=>{});new URLSearchParams(location.search).get(`hostId`);(0,R.useEffect)(()=>{},[]);Eg(`navigate-to-route`,callback)}';
const route = 'const scope=atom(`RouteScope`,{key:1});function route(p){if(p===`/`||p===`/hotkey-window`)return{routeKind:`home`};return{routeKind:`other`}}' + threadRoute + activeRouter + COMPOSER_KEY_FIXTURE;
const table = 'const table=[(0,R.jsx)(X,{path:`/`}),(0,R.jsx)(X,{path:`/projects`}),(0,R.jsx)(X,{path:`/extension/panel/new`})];' + CHATGPT_HOME_KEY_FIXTURE;
const hook = 'import{n as init,r as bus}from"./message-bus-a.js";init();bus.dispatchMessage(`navigate-in-new-editor-tab`,{});';

const documentTitle = 'function byRoute(props){let loc=read(routeAtom),name=lookup(titleAtom,`${loc.value.pathname}${loc.value.search??``}`);return name}'
    + 'function titleView(props){let memo=cache(),{title:name,nativeTitle:native}=props,s=native??name;(0,R.useEffect)(()=>{},[s]);return null}';

function load(vscode = {}, extras = {}) {
    // Never consult the developer's Cursor registry from a test VM.
    const targets = { ...localRequire('./lib/targets'), findCodexExtDir: registeredDir => registeredDir || null };
    const { requireOverrides = {}, ...globals } = extras;
    const context = vm.createContext({ module: { exports: {} }, __dirname: root, require: Object.assign(id => Object.hasOwn(requireOverrides, id) ? requireOverrides[id] : id === 'vscode' ? vscode : id === './lib/targets' ? targets : localRequire(id), { resolve: localRequire.resolve }), console, setTimeout, clearTimeout, setImmediate, process, ...globals });
    vm.runInContext(fs.readFileSync(source, 'utf8') + '\nmodule.exports.helpers={patchRouteHome,patchTabTitles,patchHistoryNavigation,applyPatchSpec,discoverHost,findBraceSpanEnd,findFunctionSpan,openCodexTab,makeCodexNewTabUri,addToThreadKeepExplorer,reloadRequired,registeredCodexDir,maybeRepatch};', context, { filename: source });
    return { api: context.module.exports, context };
}

function uri(routePath, query = '') {
    return {
        scheme: 'openai-codex', authority: 'route', path: routePath, query,
        with(parts) { return Object.assign(uri(this.path, this.query), this, parts); },
        toString() { return `${this.scheme}://${this.authority}${this.path}?${this.query}`; },
    };
}

function runHost(code) {
    const calls = [], store = new Map(), closed = [];
    const serializers = new Map();
    const v = { Uri: { parse: value => { const url = new URL(value); return uri(url.pathname, url.search.slice(1)).with({scheme:url.protocol.slice(0, -1), authority:url.host}); }, joinPath: (...parts) => parts.join('/'), file: p => { const [pathname, query = ''] = p.split('?'); return uri(pathname, query); } }, commands: { executeCommand: async (...args) => calls.push(args) }, window: { registerWebviewPanelSerializer(type, serializer) { serializers.set(type, serializer); return {dispose() { serializers.delete(type); }}; }, tabGroups: { all: [], onDidChangeTabs: fn => { closed.push(fn); return { dispose() {} }; } } } };
    const context = vm.createContext({ v, setTimeout, console, URLSearchParams });
    const instance = vm.runInContext(code + ';new Host()', context);
    Object.assign(instance, {
        editorPanels: new Map(), subscriptions: [], extensionUri: '', logger: { warning() {} },
        globalState: { getStored: async key => store.get(key), update: async (key, value) => { store.set(key, value); } },
        initializeWebview: async () => {}, registerOnDidDisposeForWebviewPanel() {},
        codexMcpConnection: { request: async (_, { threadId }) => ({ result: { thread: { name: 'Name ' + threadId } } }) },
        isPanelAlive(panel) { return this.editorPanels.has(panel); },
        findPanelByWebview(view) { return [...this.editorPanels.keys()].find(p => p.webview === view); },
        sendMessageToPanel(panel, message) { calls.push({ panel, message }); },
    });
    return { instance, context, calls, store, closed, serializers };
}

const nativeRoute = route + 'export{key as nativeKey};';
const nativeTable = "function limitFixture(s,t){if(t.maxEntries!=null){let e=Object.keys(s);for(let n of e.slice(0,Math.max(0,e.length-t.maxEntries)))delete s[n]}if(t.maxBytes!=null){let e=2;for(let[n,r]of Object.entries(s).reverse()){let i=new TextEncoder().encode(JSON.stringify({[n]:r})).byteLength;e+=i}}return s}" + table + 'import{nativeKey as localKey}from"./route-scope-a.js";function retained(e){return e.value.kind===`local`&&e.value.conversationId!=null?localId(e.value.conversationId):localKey(e.value)}function readRetained(e){return e.get(atom(`composer-retained-documents-v1`,{}))[retained(e)]}';

module.exports = { nativeRoute, nativeTable, root, source, ids, parser, host, documentTitle, route, table, hook, threadRoute, activeRouter, load, uri, runHost };
