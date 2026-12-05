'use strict';

const fs = require('node:fs');

// Rspack repeats GKsW in lazy chunks; every registration must carry the hook.
const titleChunks = [
    "108251.723c31a85e.js",
    "161394.cb88d39400.js",
    "23689.3213399220.js",
    "261787.0e761bb3c3.js",
    "281862.9e94a46fdf.js",
    "308497.a99ac6abc1.js",
    "375481.07b9696705.js",
    "404374.729ec9a1da.js",
    "404777.565967d7db.js",
    "454139.116993f583.js",
    "454282.63cee7cc10.js",
    "479026.eec87ca3d3.js",
    "612523.b73c7fbfbc.js",
    "629411.83237a2c07.js",
    "677003.eabaf5cd3c.js",
    "759164.87f6956e79.js",
    "759393.1d38f629e3.js",
    "774920.a79dca8c59.js",
    "830151.ca82efd89e.js",
    "84210.80206cff3d.js",
    "843390.cb72fc101f.js",
    "943395.87105ce779.js",
    "945532.1dd9ed63db.js",
    "971172.37a1582093.js"
];
const TITLE_MARKER = 'function __codexTabsUseTitleRoute()';
const BRIDGE_MARKER = '__codexTabsRouteBridgeV3';

function replaceOnce(content, pattern, replacement) {
    const matches = [...content.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))];
    if (matches.length !== 1) return null;
    return content.slice(0, matches[0].index) + replacement(matches[0]) + content.slice(matches[0].index + matches[0][0].length);
}

const HOME = /VJ:function\(\{pathname:([\w$]+),routeTemplate:([\w$]+),search:([\w$]+)=""\}\)\{if\(\1===([\w$]+)\.a\)return\{pathname:\1,routeTemplate:\2,search:\3,routeKind:"home",projectContext:null\}/;
const HOME_APPLIED = /VJ:function\(\{pathname:([\w$]+),routeTemplate:([\w$]+),search:([\w$]+)=""\}\)\{if\(\1===([\w$]+)\.a\|\|\1==="\/Codex"\)return\{pathname:\1,routeTemplate:\2,search:\3,routeKind:"home",projectContext:null\}/;
const TABLE = /\(0,([\w$]+)\.jsx\)\(([\w$]+)\.qh,\{path:"\/"\}\)/;
const HISTORY = /([\w$]+)\.O1\.dispatchMessage\("navigate-in-new-editor-tab",([\w$]+)\?\.replaceCurrentEditor\?\{path:([\w$]+),replaceCurrentEditor:!0\}:\{path:\3\}\)/;
const HISTORY_APPLIED = /\.O1\.dispatchMessage\("navigate-in-current-editor-tab",[\w$]+\?\.replaceCurrentEditor\?\{path:([\w$]+),replaceCurrentEditor:!0\}:\{path:\1\}\)/;

function patchTitle(content) {
    const module = /GKsW\(([\w$]+),([\w$]+),([\w$]+)\)\{/.exec(content);
    if (!module) return null;
    const tail = content.slice(module.index);
    const component = /function ([\w$]+)\(([\w$]+)\)\{let [^;]{0,180}?\{title:[\w$]+,nativeTitle:[\w$]+\}=\2,/.exec(tail);
    if (!component) return null;
    const req = module[3];
    const helper = `const __codexTabsTitleEffect=${req}("zd8w").useEffect;function __codexTabsUseTitleRoute(){return (0,${req}("Q840").gh)(${req}("tSEg").GD).value}`;
    const hook = `const __location=__codexTabsUseTitleRoute(),__path=__location.pathname+(__location.search??"");(0,__codexTabsTitleEffect)(()=>{const title=${component[2]}.title;if(typeof title!=="string"||!title.trim())return;const value={path:__path,title};document.__codexTabsDocumentTitle=value;document.dispatchEvent(new Event("codex-tabs-document-title"));return()=>{if(document.__codexTabsDocumentTitle===value)delete document.__codexTabsDocumentTitle}},[__path,${component[2]}.title]);`;
    const insert = module.index + component.index + component[0].indexOf('{') + 1;
    return content.slice(0, module.index + module[0].length) + helper
        + content.slice(module.index + module[0].length, insert) + hook + content.slice(insert);
}

function patchBridge(content) {
    // The exported F2d0.L component owns host navigation and stays mounted
    // across local, remote, home and restored routes. Preserve its native hooks.
    const pattern = /L:function\(\)\{let [^;]{0,500}?=\(0,([\w$]+)\.gh\)\([\w$]+\.u\),[^;]{0,250}?([\w$]+)=\(0,([\w$]+)\.zy\)\(\),[^;]{0,250}?=\(0,([\w$]+)\.useContext\)\([^;]{0,250};/;
    return replaceOnce(content, pattern, m => m[0] + `(0,${m[4]}.useEffect)(()=>{const path=${m[2]}.pathname+${m[2]}.search;const bus=n("TL6G").O1;bus.dispatchMessage("codex-tabs-route-changed",{path,__codexTabsRouteBridgeV3:true});const sendTitle=()=>{const detail=document.__codexTabsDocumentTitle;if(detail?.path===path)bus.dispatchMessage("codex-tabs-rendered-title",detail)};document.addEventListener("codex-tabs-document-title",sendTitle);sendTitle();return()=>document.removeEventListener("codex-tabs-document-title",sendTitle)},[${m[2]}.pathname,${m[2]}.search]);`);
}

function titleFiles(files) {
    return Object.entries(files).filter(([key, value]) => /^title\d*$/.test(key) && value).map(([, value]) => value);
}

function patchRouting(assetsDir, applyGroup, report, io, files) {
    if (!files) throw new Error('Rspack routing requires discovered bundle files');
    const specs = [
        { id: 'route-home-kind', file: files.route, verify: content => HOME_APPLIED.test(content),
            transform: content => replaceOnce(content, HOME, m => m[0].replace(`if(${m[1]}===${m[4]}.a)`, `if(${m[1]}===${m[4]}.a||${m[1]}==="/Codex")`)) },
        { id: 'route-home-react-copy', file: files.table, verify: content => /\.qh,\{path:"\/Codex"\}\)/.test(content),
            transform: content => replaceOnce(content, TABLE, m => `${m[0]},(0,${m[1]}.jsx)(${m[2]}.qh,{path:"/Codex"})`) },
        { id: 'history-click-current-panel', file: files.navigate, verify: content => HISTORY_APPLIED.test(content),
            transform: content => replaceOnce(content, HISTORY, m => m[0].replace('navigate-in-new-editor-tab', 'navigate-in-current-editor-tab')) },
        { id: 'route-title-bridge', file: files.route, marker: BRIDGE_MARKER, transform: patchBridge },
    ];
    const titles = titleFiles(files);
    if (!titles.length) throw new Error('Rspack routing requires document title chunks');
    titles.forEach((file, index) => specs.push({ id: `renderer-conversation-title-${index + 1}`, file, marker: TITLE_MARKER, transform: patchTitle }));
    return applyGroup(specs, report);
}

function checkRouting(files) {
    const route = fs.readFileSync(files.route, 'utf8');
    const titles = titleFiles(files);
    return {
        homeRoute: HOME_APPLIED.test(route),
        homeRouteTable: /\.qh,\{path:"\/Codex"\}\)/.test(fs.readFileSync(files.table, 'utf8')),
        historyDispatch: HISTORY_APPLIED.test(fs.readFileSync(files.navigate, 'utf8')),
        routeBridge: route.includes(BRIDGE_MARKER) && route.includes('bus.dispatchMessage("codex-tabs-route-changed",'),
        renderedTitle: titles.length > 0 && titles.every(file => fs.readFileSync(file, 'utf8').includes(TITLE_MARKER))
            && route.includes('document.__codexTabsDocumentTitle') && route.includes('bus.dispatchMessage("codex-tabs-rendered-title",detail)'),
    };
}

module.exports = { patchRouting, checkRouting, titleChunks };
