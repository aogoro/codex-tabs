'use strict';

const fs = require('node:fs');

const TITLE_MARKER = 'function __codexTabsUseTitleRoute()';
const BRIDGE_MARKER = '__codexTabsRouteBridgeV3';

function replaceOnce(content, pattern, replacement) {
    const matches = [...content.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))];
    if (matches.length !== 1) return null;
    return content.slice(0, matches[0].index) + replacement(matches[0]) + content.slice(matches[0].index + matches[0][0].length);
}

const HOME = /VJ?:function\(\{pathname:([\w$]+),routeTemplate:([\w$]+),search:([\w$]+)=""\}\)\{if\(\1===([\w$]+)\.a\)return\{pathname:\1,routeTemplate:\2,search:\3,routeKind:"home",projectContext:null\}/;
const HOME_APPLIED = /VJ?:function\(\{pathname:([\w$]+),routeTemplate:([\w$]+),search:([\w$]+)=""\}\)\{if\(\1===([\w$]+)\.a\|\|\1==="\/Codex"\)return\{pathname:\1,routeTemplate:\2,search:\3,routeKind:"home",projectContext:null\}/;
const TABLE = /\(0,([\w$]+)\.jsx\)\(([\w$]+)\.(qh|Z),\{path:"\/"\}\)/;
const HISTORY = /([\w$]+)\.O1?\.dispatchMessage\("navigate-in-new-editor-tab",([\w$]+)\?\.replaceCurrentEditor\?\{path:([\w$]+),replaceCurrentEditor:!0\}:\{path:\3\}\)/;
const HISTORY_APPLIED = /([\w$]+)\.O1?\.dispatchMessage\("navigate-in-current-editor-tab",[\w$]+\?\.replaceCurrentEditor\?\{path:([\w$]+),replaceCurrentEditor:!0\}:\{path:\2\}\)/;

const BRIDGE = /L:function\(\)\{let [^;]{0,500}?=\(0,([\w$]+)\.gh\)\([\w$]+\.u\),[^;]{0,250}?([\w$]+)=\(0,([\w$]+)\.zy\)\(\),[^;]{0,250}?=\(0,([\w$]+)\.useContext\)\([^;]{0,250};/;
// 26.1212 calls the scope and router exports directly. React is first used
// after the location declaration, so match its alias without moving the hook.
const DIRECT_BRIDGE = /L:function\(\)\{let [^;]{0,500}?=([\w$]+)\.g\([\w$]+\.u\),[^;]{0,250}?([\w$]+)=([\w$]+)\.YW\(\),[\w$]+=\3\.Ic\(\),[^;]{0,250};[\s\S]{0,500}?let [\w$]+=\(0,([\w$]+)\.useEffectEvent\)\([\w$]+\),[^;]{0,350};/;
const TITLE = /\bGKsW\(([\w$]+),([\w$]+),([\w$]+)\)\{/;

const bundleAnchors = {
    route: content => content.includes('tSEg(') && (HOME.test(content) || HOME_APPLIED.test(content)),
    table: content => TABLE.test(content),
    title: content => TITLE.test(content),
};

function factoryImport(content, factory, anchor, alias) {
    if (!factory || !anchor || factory.index >= anchor.index || anchor.index - factory.index > 8000) {
        throw new Error('Unsupported Codex Rspack navigation module');
    }
    const header = content.slice(factory.index + factory[0].length, anchor.index);
    const imported = [...header.matchAll(/(?:var |,)([\w$]+)=([\w$]+)\("([\w$]+)"\)/g)]
        .find(match => match[1] === alias && match[2] === factory[3]);
    if (!imported) throw new Error('Missing Codex Rspack import for ' + alias);
    return imported[3];
}

// 26.1215 inserts N between G and Q. Check the actual RouteScope binding
// on the factory's exports without depending on the next property.
const DIRECT_SCOPE = /^tSEg\([\w$]+,([\w$]+),([\w$]+)\)\{[\s\S]{0,2000}?let ([\w$]+)=[\w$]+\.z\("RouteScope",[\s\S]{1,6000}?[;}]\2\.d\(\1,\{\},\{G:\3,/;

function routingDependencies(content) {
    const bridgeFactory = /\bF2d0\(([\w$]+),([\w$]+),([\w$]+)\)\{/.exec(content);
    const home = HOME.exec(content) ?? HOME_APPLIED.exec(content);
    const direct = home?.[0].startsWith('V:') ?? false;
    if (direct && !DIRECT_SCOPE.test(content.slice(content.indexOf('tSEg('), home.index))) {
        throw new Error('Missing Codex route scope export');
    }
    const bridgePattern = direct ? DIRECT_BRIDGE : BRIDGE;
    const bridge = bridgePattern.exec(content);
    const historyFactory = /\bBc5r\(([\w$]+),([\w$]+),([\w$]+)\)\{/.exec(content);
    const history = HISTORY.exec(content) ?? HISTORY_APPLIED.exec(content);
    if (history && history[0].includes('.O.dispatchMessage') !== direct) {
        throw new Error('Inconsistent Codex navigation exports');
    }
    return {
        bridgePattern,
        scopeExport: direct ? 'g' : 'gh',
        routeExport: direct ? 'G' : 'GD',
        busExport: direct ? 'O' : 'O1',
        reactModule: factoryImport(content, bridgeFactory, bridge, bridge?.[4]),
        scopeModule: factoryImport(content, bridgeFactory, bridge, bridge?.[1]),
        busModule: factoryImport(content, historyFactory, history, history?.[1]),
        bridgeRequire: bridgeFactory[3],
    };
}

function patchTitle(content, { reactModule, scopeModule, scopeExport, routeExport }) {
    const module = TITLE.exec(content);
    if (!module) return null;
    const tail = content.slice(module.index, module.index + 2000);
    const component = /(?:Q:function|function [\w$]+)\(([\w$]+)\)\{let [^;]{0,180}?\{title:[\w$]+,nativeTitle:[\w$]+\}=\1,/.exec(tail);
    if (!component) return null;
    const req = module[3];
    const helper = `const __codexTabsTitleEffect=${req}(${JSON.stringify(reactModule)}).useEffect;function __codexTabsUseTitleRoute(){return (0,${req}(${JSON.stringify(scopeModule)}).${scopeExport})(${req}("tSEg").${routeExport}).value}`;
    const hook = `const __location=__codexTabsUseTitleRoute(),__path=__location.pathname+(__location.search??"");(0,__codexTabsTitleEffect)(()=>{const title=${component[1]}.title;if(typeof title!=="string"||!title.trim())return;const value={path:__path,title};document.__codexTabsDocumentTitle=value;document.dispatchEvent(new Event("codex-tabs-document-title"));return()=>{if(document.__codexTabsDocumentTitle===value)delete document.__codexTabsDocumentTitle}},[__path,${component[1]}.title]);`;
    const insert = module.index + component.index + component[0].indexOf('{') + 1;
    return content.slice(0, module.index + module[0].length) + helper
        + content.slice(module.index + module[0].length, insert) + hook + content.slice(insert);
}

function patchBridge(content, { bridgeRequire, busModule, busExport, bridgePattern }) {
    // The exported F2d0.L component owns host navigation and stays mounted
    // across local, remote, home and restored routes. Preserve its native hooks.
    return replaceOnce(content, bridgePattern, m => m[0] + `(0,${m[4]}.useEffect)(()=>{const path=${m[2]}.pathname+${m[2]}.search;const bus=${bridgeRequire}(${JSON.stringify(busModule)}).${busExport};bus.dispatchMessage("codex-tabs-route-changed",{path,__codexTabsRouteBridgeV3:true});const sendTitle=()=>{const detail=document.__codexTabsDocumentTitle;if(detail?.path===path)bus.dispatchMessage("codex-tabs-rendered-title",detail)};document.addEventListener("codex-tabs-document-title",sendTitle);sendTitle();return()=>document.removeEventListener("codex-tabs-document-title",sendTitle)},[${m[2]}.pathname,${m[2]}.search]);`);
}

function titleFiles(files) {
    return Object.entries(files).filter(([key, value]) => /^title\d*$/.test(key) && value).map(([, value]) => value);
}

function patchRouting(applyGroup, report, files, io = fs) {
    const dependencies = routingDependencies(io.readFileSync(files.route, 'utf8'));
    const specs = [
        { id: 'route-home-kind', file: files.route, verify: content => HOME_APPLIED.test(content),
            transform: content => replaceOnce(content, HOME, m => m[0].replace(`if(${m[1]}===${m[4]}.a)`, `if(${m[1]}===${m[4]}.a||${m[1]}==="/Codex")`)) },
        { id: 'route-home-react-copy', file: files.table, verify: content => /\.(?:qh|Z),\{path:"\/Codex"\}\)/.test(content),
            transform: content => replaceOnce(content, TABLE, m => `${m[0]},(0,${m[1]}.jsx)(${m[2]}.${m[3]},{path:"/Codex"})`) },
        { id: 'history-click-current-panel', file: files.navigate, verify: content => HISTORY_APPLIED.test(content),
            transform: content => replaceOnce(content, HISTORY, m => m[0].replace('navigate-in-new-editor-tab', 'navigate-in-current-editor-tab')) },
        { id: 'route-title-bridge', file: files.route, marker: BRIDGE_MARKER, transform: content => patchBridge(content, dependencies) },
    ];
    const titles = titleFiles(files);
    if (!titles.length) throw new Error('Rspack routing requires document title chunks');
    titles.forEach((file, index) => specs.push({ id: `renderer-conversation-title-${index + 1}`, file, marker: TITLE_MARKER, transform: content => patchTitle(content, dependencies) }));
    return applyGroup(specs, report);
}

function checkRouting(files) {
    const route = fs.readFileSync(files.route, 'utf8');
    const titles = titleFiles(files);
    return {
        homeRoute: HOME_APPLIED.test(route),
        homeRouteTable: /\.(?:qh|Z),\{path:"\/Codex"\}\)/.test(fs.readFileSync(files.table, 'utf8')),
        historyDispatch: HISTORY_APPLIED.test(fs.readFileSync(files.navigate, 'utf8')),
        routeBridge: route.includes(BRIDGE_MARKER) && route.includes('bus.dispatchMessage("codex-tabs-route-changed",'),
        renderedTitle: titles.length > 0 && titles.every(file => fs.readFileSync(file, 'utf8').includes(TITLE_MARKER))
            && route.includes('document.__codexTabsDocumentTitle') && route.includes('bus.dispatchMessage("codex-tabs-rendered-title",detail)'),
    };
}

module.exports = { patchRouting, checkRouting, bundleAnchors };
