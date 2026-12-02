// Locating the Codex extension and the files we patch inside it.
//
// Codex renames, splits and merges its bundles on every rebuild, so files are
// located by content whenever possible; filename prefixes are kept as
// fallbacks for older builds. Shared by extension.js and scripts/verify-*.js —
// keep target discovery here only, so a Codex update is a one-file change.

let fs = require('fs');
const path = require('path');

function findCodexExtDir(registeredDir, extensionsRoot) {
    return require('./registry').registeredExtension('openai.chatgpt', extensionsRoot)?.dir || registeredDir || null;
}

// Scope discovery to the same immutable snapshot used by patch planning.
function withSnapshot(io, callback) {
    const previous = fs;
    fs = io;
    try { return callback(); }
    finally { fs = previous; }
}

function readCodexVersion(codexDir) {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(codexDir, 'package.json'), 'utf8'));
        return pkg.version || null;
    } catch (_) {
        return null;
    }
}

function findFileByPrefix(dir, prefix, ext) {
    let files;
    try { files = fs.readdirSync(dir).filter((file) => file.startsWith(prefix) && file.endsWith(ext)); }
    catch (_) { return null; }
    if (files.length > 1) throw new Error('Ambiguous Codex asset prefix: ' + prefix);
    return files[0] || null;
}

function findAssetByContent(assetsDir, ...needles) {
    let names;
    try { names = fs.readdirSync(assetsDir); }
    catch (_) { return null; }
    const candidate = file => /^(?:app-initial-|route-scope-|app-main-)/.test(file);
    const scan = files => files.filter(file => {
        if (!file.endsWith('.js')) return false;
        const content = fs.probeTextSync ? fs.probeTextSync(path.join(assetsDir, file)) : fs.readFileSync(path.join(assetsDir, file), 'utf8');
        return needles.every(needle => content.includes(needle));
    });
    let matches = scan(names.filter(candidate));
    if (!matches.length) matches = scan(names.filter(file => !candidate(file)));
    if (matches.length > 1) throw new Error('Ambiguous Codex asset: ' + needles.join(', '));
    if (matches.length) fs.readFileSync(path.join(assetsDir, matches[0]), 'utf8');
    return matches[0] || null;
}

// Route resolution module: RouteScope atom + pathname -> routeKind mapping.
// Codex 26.721 merged it into app-initial-*.js.
function findRouteAssetFile(assetsDir) {
    return findAssetByContent(assetsDir, '`RouteScope`,{key:', 'routeKind:`home`')
        || findFileByPrefix(assetsDir, 'route-scope-', '.js');
}

// React route table (<Route path="/" .../> list). Lived in app-main-*.js until
// Codex 26.715; app-main-* is a stub since.
function findRouteTableFile(assetsDir) {
    return findAssetByContent(assetsDir, '{path:`/projects`', '{path:`/extension/panel/new`')
        || findFileByPrefix(assetsDir, 'app-main-', '.js');
}

// Module that asks the host to open a conversation from the history list.
// Was use-navigate-to-local-conversation-*.js until Codex 26.715.
// In merged builds navigation belongs to the RouteScope module. Resolve that
// module before matching the dispatch, so a patched history cannot redirect the
// next activation to an unrelated sender such as the site editor.
function findNavigateFile(assetsDir) {
    let hooks;
    try { hooks = fs.readdirSync(assetsDir).filter((f) => f.startsWith('use-navigate-to-local-conversation-') && f.endsWith('.js')); }
    catch (_) { return null; }
    if (hooks.length) {
        if (hooks.length !== 1) return null;
        const content = fs.readFileSync(path.join(assetsDir, hooks[0]), 'utf8');
        if (/\.dispatchMessage\(`navigate-in-(?:new|current)-editor-tab`/.test(content)) return hooks[0];
        return null;
    }
    const routeFile = findRouteAssetFile(assetsDir);
    if (!routeFile) return null;
    const content = fs.readFileSync(path.join(assetsDir, routeFile), 'utf8');
    return /\.dispatchMessage\(`navigate-in-(?:new|current)-editor-tab`/.test(content) ? routeFile : null;
}

// The codexHomeIpcSkip patch makes the follower conditional — the app host
// session registration must stay unconditional, or the webview never gets its
// services. That failure passes every marker check, so it needs its own guard.
// Codex renames the method and moves the call, hence one entry per shape.
const HOST_APP_VIEW_SHAPES = [
    // 26.814+: createClientCoordinationSession registers the session and
    // destructures the result. Wrapping the call would turn `}=` into `:`.
    /\}=this\.registerAppHostSessionForWebview\(/,
    // Up to 26.803: first statement of initializeWebview.
    /async initializeWebview\([^)]*\)\{this\.register(?:ClientCoordinationForWebview|IpcClientForWebview)\(/,
];

function hostAppViewIntact(out) {
    return Boolean(out) && HOST_APP_VIEW_SHAPES.some((re) => re.test(out));
}

// 26.1120 removed the follower registration. Identify its replacement by
// the session body, keeping an unknown session layout visible as a failure.
function homeFollowerIsolated(out) {
    if (!out) return false;
    if (out.includes('__codexHomeNoFollower')) return true;
    const method = /createClientCoordinationSession\([\w$,]+\)\{([^]*?)\}disposeClientCoordinationForWebview\(/.exec(out);
    return Boolean(method && /this\.registerAppHostSessionForWebview\([^)]*\);this\.coordinationViews\.set\([^)]*\);let [\w$]+=!1;return\{sessionId:/.test(method[1]));
}

// Icon and dedup checks anchored on the insertion sites rather than on the
// icon filename: Codex ships the blossom svgs and assigns them itself, so
// searching the bundle for `blossom-black.svg` is true before we touch
// anything. Each of these is false on a pristine bundle.

// panel-create-editor-icon inserts the assignment immediately before the
// `return this.editorPanels.set(` that ends createEditorPanel.
const PANEL_ICON_ON_CREATE = /\.iconPath=\{light:[^;]{0,400}\};return this\.editorPanels\.set\(/;

// custom-editor-icon-early inserts it as the first statement of
// resolveCustomEditor, ahead of the summary lookup, so a restored tab never
// flashes the default icon.
const PANEL_ICON_ON_RESOLVE = /async resolveCustomEditor\([^)]*\)\{[\w$]+\.iconPath=\{light:/;

// What custom-editor-icon-dedup collapses: stock sets the title and then the
// icon in one sequence, redundant once the icon is set on entry.
const STOCK_TITLE_ICON_DUPLICATE = /[\w$]+\.title=[\w$]+\([\w$]+\),[\w$]+\.iconPath=\{light:/;

function panelIconOnCreate(out) {
    return Boolean(out) && PANEL_ICON_ON_CREATE.test(out);
}

function panelIconOnResolve(out) {
    return Boolean(out) && PANEL_ICON_ON_RESOLVE.test(out);
}

function titleIconDedupApplied(out) {
    return Boolean(out) && !STOCK_TITLE_ICON_DUPLICATE.test(out);
}

// Minified identifiers carry `$`, which a raw splice into a RegExp turns into
// an end-of-input anchor. Same hazard as escapeRegExp in extension.js.
function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// route-home-kind has to land in the pathname test the RouteScope resolver
// consults, and nowhere else. Searching the whole file for `===`/Codex`` is
// not enough: the bundle holds several `X===`/`||` of its own (26.908 has one
// in a filesystem path helper), and a patch that lands in one of them leaves
// every marker check green while the tab resolves to `other` and the home
// screen crashes on mount.

// Up to 26.825 the test was inline in the resolver, next to the sibling
// pathnames — close enough to assert placement by proximity.
const ROUTE_HOME_KIND_INLINE = /===`\/Codex`\|\|[^;]{0,200}routeKind:`home`/;

// 26.908 pulled it out into a standalone predicate — `function uh(e){return
// e===`/`||!1}` — that the resolver and the telemetry mapper both call. The
// splice belongs there, but `routeKind:`home`` then sits ~186 KB away, so
// proximity proves nothing. Resolve the predicate by name out of the home
// branch instead and work on its declaration.
//
// 26.1106 puts other route tests between the predicate calls and hotkey-window.
// Inspect positive, top-level OR terms in the home branch, not their neighbours.
// Track strings and parentheses so negated, AND, nested and quoted calls cannot
// select a function that the branch does not use as a home predicate.
const HOME_BRANCHES = /if\(([^;{}]+)\)return\{(?=[^;]{0,400}routeKind:`home`)/g;

function homeBranchCalls(content) {
    const names = new Set();
    const branches = (content || '').matchAll(HOME_BRANCHES);
    for (const [, condition] of branches) {
        let start = 0, depth = 0, quote = null;
        for (let i = 0; i <= condition.length; i++) {
            const ch = condition[i];
            if (quote) {
                if (ch === '\\') i++;
                else if (ch === quote) quote = null;
                continue;
            }
            if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            if (i === condition.length || (depth === 0 && condition.slice(i, i + 2) === '||')) {
                const call = /^([\w$]+)\([\w$]+\)$/.exec(condition.slice(start, i).trim());
                if (call) names.add(call[1]);
                start = i + 2;
                i++;
            }
        }
    }
    return [...names];
}

function homePathPredicate(content) {
    if (!content) return null;
    const candidates = [];
    for (const name of homeBranchCalls(content)) {
        const declarations = [...content.matchAll(new RegExp(
            `function ${escapeRe(name)}\\(([\\w$]+)\\)\\{return ([\\w$]+)===\`/\`\\|\\|`, 'g'
        ))];
        const allDeclarations = [...content.matchAll(new RegExp(`function ${escapeRe(name)}\\(`, 'g'))];
        const decl = declarations[0];
        if (declarations.length !== 1 || allDeclarations.length !== 1 || decl[1] !== decl[2]) continue;
        candidates.push({ name, param: decl[1], index: decl.index, head: decl[0] });
    }
    return candidates.length === 1 ? candidates[0] : null;
}

function importedHomePredicate(route, assetsDir) {
    if (!route || !assetsDir) return null;
    const branches = [...route.matchAll(/if\(([^;{}]+)\)return\{(?=[^;]{0,400}routeKind:`home`)/g)];
    const calls = branches.flatMap((branch) => [...branch[1].matchAll(/([\w$]+)\(([\w$]+)\)\|\|\1\(([\w$]+)\)/g)]);
    if (calls.length !== 1) return null;
    const alias = calls[0][1];
    const imports = [...route.matchAll(/import\{([^}]+)\}from["']\.\/([^"']+\.js)["']/g)]
        .flatMap((m) => m[1].split(',').map((item) => ({ item: item.trim(), file: m[2] })))
        .filter(({ item }) => new RegExp(`^(?:[\\w$]+ as )?${escapeRe(alias)}$`).test(item));
    if (imports.length !== 1) return null;
    const { item, file } = imports[0];
    const exported = item.split(/\s+as\s+/)[0];
    let content;
    try { content = fs.readFileSync(path.join(assetsDir, file), 'utf8'); } catch (_) { return null; }
    const exports = [...content.matchAll(/export\{([^}]+)\}/g)]
        .flatMap((m) => m[1].split(',').map((entry) => entry.trim()))
        .map((entry) => entry.split(/\s+as\s+/))
        .filter((parts) => (parts[1] || parts[0]) === exported);
    if (exports.length !== 1) return null;
    const name = exports[0][0];
    const declarations = [...content.matchAll(new RegExp(`function ${escapeRe(name)}\\(([\\w$]+)\\)\\{return ([\\w$]+)===\`/\`\\|\\|`, 'g'))];
    if (declarations.length !== 1 || declarations[0][1] !== declarations[0][2]) return null;
    return { file, name, param: declarations[0][1], index: declarations[0].index, head: declarations[0][0] };
}

function findHomePredicateFile(assetsDir, routeFile) {
    if (!routeFile) return null;
    const route = fs.readFileSync(path.join(assetsDir, routeFile), 'utf8');
    const pred = importedHomePredicate(route, assetsDir);
    if (pred) return pred.file;
    const local = homePathPredicate(route);
    if (local) {
        const bindings = [...route.matchAll(/import\{([^}]+)\}from["'][^"']+["']/g)]
            .flatMap((m) => m[1].split(',').map((item) => item.trim().split(/\s+as\s+/)));
        if (bindings.some((parts) => (parts[1] || parts[0]) === local.name)) return null;
        return routeFile;
    }
    // Only a recognised inline home condition may bypass predicate discovery.
    const inline = [...route.matchAll(HOME_BRANCHES)].some(([, condition]) =>
        /(?:^|\|\|)([\w$]+)===`\/`(?:\|\|\1===`\/Codex`)?\|\|\1===`\/hotkey-window`(?:\|\||$)/.test(condition));
    return inline ? routeFile : null;
}

function routeHomeKindApplied(route, predicateContent, assetsDir) {
    if (!route) return false;
    if (ROUTE_HOME_KIND_INLINE.test(route)) return true;
    const imported = importedHomePredicate(route, assetsDir);
    const pred = imported || homePathPredicate(route);
    const content = imported ? predicateContent : route;
    if (!pred || !content) return false;
    return new RegExp(
        `function ${escapeRe(pred.name)}\\(${escapeRe(pred.param)}\\)\\{return ${escapeRe(pred.param)}===\`/\`\\|\\|${escapeRe(pred.param)}===\`/Codex\`\\|\\|`
    ).test(content);
}

function messageBusImport(navigate) {
    if (!navigate) return null;
    const imports = [...navigate.matchAll(/import\{([^}]+)\}from["'](\.\/message-bus-[^"']+\.js)["']/g)];
    if (imports.length !== 1) return null;
    const bindings = imports[0][1].split(',').map((s) => s.trim().split(/\s+as\s+/));
    const init = bindings.find((b) => b[0] === 'n');
    const bus = bindings.find((b) => b[0] === 'r');
    if (!init || !bus || !navigate.includes(`${bus[1] || bus[0]}.dispatchMessage(\`navigate-in-`)
        || !new RegExp(`(?<![\\w$.])${escapeRe(init[1] || init[0])}\\(\\)`).test(navigate)) return null;
    return imports[0][2];
}

function titleRouteDispatchApplied(route, navigate) {
    if (!route || !route.includes('__codexNewTabTitleBridge')) return false;
    const bus = messageBusImport(navigate);
    if (bus) {
        return route.includes(`import{n as __codexTabsBusInit,r as __codexTabsBus}from${JSON.stringify(bus)};`)
            && route.includes('__codexTabsBusInit();')
            && route.includes('__codexTabsBus.dispatchMessage(`codex-route-local-thread`')
            && route.includes('__codexTabsBus.dispatchMessage(`codex-route-local-thread-title`');
    }
    if (navigate && navigate.includes('./message-bus-')) return false;
    return /[\w$]+\.dispatchMessage\(`codex-route-local-thread`/.test(route)
        && !route.includes('this.dispatchMessage(`codex-route-local-thread`');
}

module.exports = {
    findCodexExtDir,
    withSnapshot,
    readCodexVersion,
    findFileByPrefix,
    findAssetByContent,
    findRouteAssetFile,
    findRouteTableFile,
    findNavigateFile,
    hostAppViewIntact,
    homeFollowerIsolated,
    panelIconOnCreate,
    panelIconOnResolve,
    titleIconDedupApplied,
    homePathPredicate,
    importedHomePredicate,
    findHomePredicateFile,
    routeHomeKindApplied,
    messageBusImport,
    titleRouteDispatchApplied,
};
