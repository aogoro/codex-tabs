'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'extension.js');
const localRequire = createRequire(source);
const ids = { parserFn: 'parse', titleFn: 'title', ns: 'v', titleDefault: 'fallback', uriFn: 'uri', schemeConst: 'scheme', authConst: 'auth' };

function parser(param = 'e', scheme = 'scheme', authority = 'auth') {
    return `function parse(${param}){let{scheme:origScheme,authority:origAuth,path:origPath}=${param};if(origScheme!==${scheme}||origAuth!==${authority})return null;return{path:origPath+(${param}.query?"?"+${param}.query:""),conversationId:origPath.split("/")[1]==="local"?origPath.split("/")[2]:null}}`;
}

// A small stock bundle with real splice sites, independent of installed Cursor.
const host = 'const scheme="openai-codex",auth="route",fallback="Codex";'
    + 'function title(e){return (e||fallback).substring(0,100)}'
    + 'function uri(e){return v.Uri.file(e).with({scheme:scheme,authority:auth})}'
    + parser()
    + 'class Host{createEditorPanel(options){let p=v.window.createWebviewPanel("x",options.title??fallback,{viewColumn:1});return this.editorPanels.set(p,{initialRoute:"/"})}'
    + 'async resolveCustomEditor(e,r,n){let i=parse(e.uri);if(!i)return;this.editorPanels.set(r,{initialRoute:i.path});let a=null;if(i.conversationId){let c=i.conversationId;let{summary:s}=await this.codexMcpConnection.getConversationSummary(c);r.title=title(s.preview)}a!=null&&this.registerOnDidDisposeForWebviewPanel(r,a),this.initializeWebview(r),i.conversationId&&(async()=>{await this.previewLoader.fetchConversationPreviews()})()}'
    + 'async handleMessage(view,msg){switch(msg.type){case"navigate-in-new-editor-tab":{this.stock(msg);break}case"inbox-item-set-read-state":break}}'
    + 'createClientCoordinationSession(e){let{sessionId:s}=this.registerAppHostSessionForWebview(e);this.coordinationViews.set(e,s);let a=!1;return{sessionId:s}}disposeClientCoordinationForWebview(e){}'
    + 'notifications(){return{onRawNotification:e=>{let{method:m,params:p}=e;}}}}';
const threadRoute = 'function conv(x){return x}function thread(x,h,p,q){return{conversationId:conv(x),hostId:h,pathname:p,projectContext:null,routeKind:`local-thread`,routeTemplate:p,search:q}}';
const route = 'const scope=atom(`RouteScope`,{key:1});function route(p){if(p===`/`||p===`/hotkey-window`)return{routeKind:`home`};return{routeKind:`other`}}' + threadRoute;
const table = 'const table=[(0,R.jsx)(X,{path:`/`}),(0,R.jsx)(X,{path:`/projects`}),(0,R.jsx)(X,{path:`/extension/panel/new`})];';
const hook = 'import{n as init,r as bus}from"./message-bus-a.js";init();bus.dispatchMessage(`navigate-in-new-editor-tab`,{});';

function load(vscode = {}, extras = {}) {
    const context = vm.createContext({ module: { exports: {} }, require: id => id === 'vscode' ? vscode : localRequire(id), console, setTimeout, clearTimeout, process, ...extras });
    vm.runInContext(fs.readFileSync(source, 'utf8') + '\nmodule.exports.helpers={patchRouteHome,patchTabTitles,patchHistoryNavigation,applyPatchSpec,discoverHost,findBraceSpanEnd,findFunctionSpan,openCodexTab,makeCodexNewTabUri,reloadRequired,registeredCodexDir,maybeRepatch};', context, { filename: source });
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
    const v = { Uri: { joinPath: (...parts) => parts.join('/'), file: p => { const [pathname, query = ''] = p.split('?'); return uri(pathname, query); } }, commands: { executeCommand: async (...args) => calls.push(args) }, window: { tabGroups: { all: [], onDidChangeTabs: fn => { closed.push(fn); return { dispose() {} }; } } } };
    const context = vm.createContext({ v, setTimeout, console });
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
    return { instance, context, calls, store, closed };
}

module.exports = { root, source, ids, parser, host, route, table, hook, threadRoute, load, uri, runHost };
