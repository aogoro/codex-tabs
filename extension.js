let vscode;
try { vscode = require('vscode'); }
catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.includes("'vscode'")) throw error;
    vscode = null;
}
const nativeFs = require('fs');
let fs = nativeFs;
const patchEngine = require('./lib/patch-engine');
const path = require('path');
const { wrap } = require('node:module');
const { Script } = require('node:vm');
const targets = require('./lib/targets');

const CODEX_CUSTOM_EDITOR = 'chatgpt.conversationEditor';
const CODEX_EXT_ID = 'openai.chatgpt';
const RESTORE_DELAY_MS = 700;
const PATCH_MARKER = 'path:`/Codex`';
// Codex keeps writing files for a moment after the extension registry reports
// the update, hence the debounce before patching and the settle check after.
const REPATCH_DEBOUNCE_MS = 3000;
const INSTALL_SETTLE_MS = 1500;

// Defined lazily at the local-thread route site, where the webview message
// dispatcher (__DISPATCH__) is guaranteed to be in scope — the bundle wraps
// modules in lazy initializers, so a file-level insert would land in the wrong
// closure.
function observeThreadTitle(id, dispatch) {
    const key = '__codexNewTabTitleObserver';
    if (globalThis[key]?.id === id) return;
    globalThis[key]?.observer.disconnect();
    let lastTitle;
    function report() {
        if (globalThis[key]?.id !== id) return;
        const title = document.title.trim();
        if (title && title !== lastTitle) {
            lastTitle = title;
            dispatch(title);
        }
    }
    const observer = new MutationObserver(report);
    globalThis[key] = { id, observer };
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    lastTitle = document.title.trim();
}

const ROUTE_TITLE_DOM_BRIDGE =
    `globalThis.__codexNewTabTitleBridge=(id)=>{`
    + `(${observeThreadTitle})(id,title=>__DISPATCH__.dispatchMessage(\`codex-route-local-thread-title\`,{conversationId:id,title}))};`;

// Codex renames both parameters of its dispatch method between builds. Bind
// the actual parameters before introducing locals in the injected case.
function hostMessageCase(content, name, body) {
    const anchor = 'case"navigate-in-new-editor-tab":';
    const index = content.indexOf(anchor);
    const matches = [...content.slice(0, index).matchAll(/async handleMessage\(([\w$]+),([\w$]+)\)\{switch\(\2\.type\)\{/g)];
    const params = matches.at(-1);
    if (index < 0 || !params) return null;
    return `case"${name}":{const __tabsView=${params[1]},__tabsEvent=${params[2]};{${body}}break}`;
}

// Splice only the recognized cases. Other switch branches in both bundles
// must survive upgrades from an already patched version.
function caseSpan(content, name) {
    const anchor = `case"${name}":{`;
    const start = content.indexOf(anchor);
    if (start < 0 || content.indexOf(anchor, start + 1) >= 0) return null;
    const end = findBraceSpanEnd(content, start + anchor.length - 1);
    return end < 0 ? null : [start, end + 1];
}

function historyCase(content, ids) {
    return hostMessageCase(content, 'navigate-in-current-editor-tab', `
        const route = __tabsEvent.path;
        const panel = this.findPanelByWebview(__tabsView);
        if (panel) {
            this.editorPanels.get(panel).initialRoute = route;
            this.sendMessageToPanel(panel, {type:"navigate-to-route", path:route, state:__tabsEvent.state});
        } else {
            await this.createEditorPanel({initialRoute:route, title:${ids.titleDefault}, preserveFocus:false});
        }`);
}

function titleCases(content, ids) {
    const refresh = `
        const id = __tabsEvent.conversationId;
        const sequence = entry.codexTabsTitleSequence = (entry.codexTabsTitleSequence ?? 0) + 1;
        let label;
        try {
            const result = await this.codexMcpConnection?.request?.("thread/read", {threadId:id, includeTurns:false});
            label = result?.result?.thread?.name;
        } catch {}
        if (!label) try {
            label = (await this.previewLoader.fetchConversationPreviews()).get(id);
        } catch {}
        if (!label) try {
            const provider = this.conversationSummaryProvider ?? this.codexMcpConnection;
            label = (await provider.getConversationSummary(id)).summary?.preview;
        } catch {}
        if (label && this.isPanelAlive(panel) && entry.codexTabsThread === id && entry.codexTabsTitleSequence === sequence)
            panel.title = ${ids.titleFn}(label);`;
    const lookup = `const panel = this.findPanelByWebview(__tabsView); const entry = this.editorPanels.get(panel);`;
    const route = hostMessageCase(content, 'codex-route-local-thread', lookup + `
        if (entry && typeof __tabsEvent.conversationId === "string") {
            entry.codexTabsThread = __tabsEvent.conversationId;
            panel.title = ${ids.titleDefault};
            ${refresh}
        }`);
    // The DOM may still show the previous conversation, or a sidebar list.
    // Treat a changed heading only as a signal to re-read this thread's name.
    const title = hostMessageCase(content, 'codex-route-local-thread-title', lookup + `
        if (entry && entry.codexTabsThread === __tabsEvent.conversationId) {
            ${refresh}
        }`);
    return route && title ? route + title : null;
}

// String.replace treats `$` sequences in the replacement as patterns; minified
// identifiers may contain `$`, so always replace via a function.
function replaceLiteral(content, find, replacement) {
    return content.replace(find, () => replacement);
}

// The same hazard on the matching side: a discovered identifier spliced raw
// into a RegExp turns its `$` into an end-of-input anchor, so the pattern can
// never match. Codex 26.820 minified the title helper to `$Ee` and silently
// broke two patches this way.
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeIconPath(ns) {
    return `{light:${ns}.Uri.joinPath(this.extensionUri,"resources","blossom-black.svg"),dark:${ns}.Uri.joinPath(this.extensionUri,"resources","blossom-white.svg")}`;
}

// --- Discovery ---

function discoverHost(content) {
    const ID = String.raw`[$A-Z_a-z][$\w]*`;
    const m = (re) => { const r = content.match(new RegExp(re)); return r ? r[1] : null; };
    const schemeConst = m(`(${ID})="openai-codex"`);
    return {
        ns:           m(`(${ID})\\.window\\.createWebviewPanel`),
        titleFn:      m(`function (${ID})\\([^)]*\\)\\{return [^}]*\\.substring\\(0,`),
        titleDefault: m(`title\\?\\?(${ID}),\\{viewColumn:`),
        parserFn:     m(`function (${ID})\\([^)]*\\)\\{let\\{scheme:[^,]+,authority:[^,]+,path:`),
        schemeConst,
        authConst:    m(`(${ID})="route"`),
    };
}

// The alias other modules call the dispatcher through — not `this`, which is
// what the first match in the bundle gives: the dispatcher class defines the
// method on itself before anyone uses it (26.908: three `this.dispatchMessage`
// at the class, then 27 `ap.dispatchMessage`). The bridge is injected into a
// route resolver, where `this` is not the dispatcher, and the miss is silent —
// the call sits inside the bridge's own try/catch, so tab titles just stop.
function discoverDispatcher(content) {
    const counts = new Map();
    for (const m of content.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\.dispatchMessage/g)) {
        if (m[1] === 'this') continue;
        counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    }
    let alias = null;
    for (const [name, n] of counts) {
        if (!alias || n > counts.get(alias)) alias = name;
    }
    return alias;
}

function parseParams(content, anchor) {
    const re = new RegExp(anchor + String.raw`\(([^)]*)\)\{`);
    const m = content.match(re);
    return m ? m[1].split(',') : null;
}

function requireDiscovery(ids, label) {
    const missing = Object.entries(ids).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length > 0) throw new Error(`[codex-new-tab] ${label} discovery failed: ${missing.join(', ')}`);
    return ids;
}

// --- Utility ---

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeCodexNewTabUri() {
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return vscode.Uri.file('/Codex').with({
        scheme: 'openai-codex',
        authority: 'route',
        query: `codexOpen=${nonce}`,
    });
}

async function openCodexTab(viewColumn) {
    // The toast at activation is easy to miss — it lands while the window is
    // still filling up, and a missed one leaves the hotkey silently opening a
    // tab with stock host behaviour: no icon, no titles, history in new tabs.
    // Asking here costs one keystroke and only happens while the mismatch lasts.
    if (!(await maybeRepatch())) return;
    const codexDir = registeredCodexDir();
    const pending = reloadRequired(codexDir, codexDir && targets.readCodexVersion(codexDir));
    if (pending) {
        const choice = await offerReload(pending.message, 'warning', 'Открыть как есть');
        if (choice !== 'Открыть как есть') {
            console.warn(`[codex-new-tab] tab not opened, reload required (${pending.reason})`);
            return;
        }
    }

    try {
        await vscode.commands.executeCommand('chatgpt.newCodexPanel');
    } catch (_) {
        const activeColumn = viewColumn
            || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.viewColumn);
        const uri = makeCodexNewTabUri();
        await vscode.commands.executeCommand('vscode.openWith', uri, CODEX_CUSTOM_EDITOR, {
            viewColumn: activeColumn || vscode.ViewColumn.Active,
            preserveFocus: false,
            preview: false,
        });
    }
}

async function addToThreadKeepExplorer() {
    const activeEditor = vscode.window.activeTextEditor;
    const activeColumn = activeEditor && activeEditor.viewColumn;
    const activeSelection = activeEditor && activeEditor.selection;

    await vscode.commands.executeCommand('chatgpt.addToThread');
    await delay(RESTORE_DELAY_MS);
    await vscode.commands.executeCommand('workbench.view.explorer');

    if (activeEditor) {
        await vscode.window.showTextDocument(activeEditor.document, {
            viewColumn: activeColumn || vscode.ViewColumn.Active,
            preserveFocus: false,
            selection: activeSelection,
        });
    }
}

function backupFile(filePath) {
    const bak = filePath + '.bak';
    if (!fs.existsSync(bak)) fs.copyFileSync(filePath, bak);
}

function patchFailed(id, filePath, reason) {
    return new Error(`[codex-new-tab] required patch failed: ${id} (${filePath}) ${reason}`);
}

function defaultVerify(marker) {
    return (content) => content.includes(marker);
}

function replaceBetween(content, startAnchor, endAnchor, replacement) {
    const start = content.indexOf(startAnchor);
    if (start === -1) return null;
    const end = content.indexOf(endAnchor, start + startAnchor.length);
    if (end === -1) return null;
    return content.substring(0, start) + replacement + content.substring(end);
}

// Exact `[start, end)` of a `function NAME(...){...}` declaration, by brace
// balance. Ending a replacement at "the next function we know about" instead
// silently deletes anything Codex emits in between: 26.803 inserted a live
// helper between the route parser and the uri builder, and the marker check
// plus `node --check` both pass on the result.
// Strings and template literals are tracked; regex literals are not — a `{`
// or a quote inside one would throw the scan off. None of the functions we
// patch contain one, and a bad scan degrades to a skipped patch, not a
// corrupted bundle.
function findFunctionSpan(content, name) {
    const start = content.indexOf(`function ${name}(`);
    if (start === -1) return null;
    const bodyStart = content.indexOf('{', start);
    if (bodyStart === -1) return null;

    const stack = []; // '{' = code block, '`' = template literal
    let quote = null;
    for (let i = bodyStart; i < content.length; i++) {
        const ch = content[i];
        if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (stack[stack.length - 1] === '`') {
            if (ch === '\\') i++;
            else if (ch === '`') stack.pop();
            else if (ch === '$' && content[i + 1] === '{') { stack.push('{'); i++; }
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '`' || ch === '{') stack.push(ch);
        else if (ch === '}') {
            stack.pop();
            if (stack.length === 0) return [start, i + 1];
        }
    }
    return null;
}

// Index of the `}` that closes the object literal starting at `content[braceIdx]`.
// Same string/template tracking as findFunctionSpan, and the same limitation: a `{`
// or a quote inside a regex literal would throw the scan off. Deliberately a separate
// scanner — findFunctionSpan carries four releases of anchoring work, leave it alone.
function findBraceSpanEnd(content, braceIdx) {
    if (content[braceIdx] !== '{') return -1;

    const stack = []; // '{' = object/block, '`' = template literal
    let quote = null;
    for (let i = braceIdx; i < content.length; i++) {
        const ch = content[i];
        if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (stack[stack.length - 1] === '`') {
            if (ch === '\\') i++;
            else if (ch === '`') stack.pop();
            else if (ch === '$' && content[i + 1] === '{') { stack.push('{'); i++; }
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '`' || ch === '{') stack.push(ch);
        else if (ch === '}') {
            stack.pop();
            if (stack.length === 0) return i;
        }
    }
    return -1;
}

function applyPatchSpec(spec, report) {
    const {
        id,
        file,
        marker,
        old,
        new: nextText,
        required = true,
        verify = marker ? defaultVerify(marker) : null,
        transform,
    } = spec;

    // Required patches abort activation; optional ones degrade the feature they
    // carry and are reported to the user as a warning.
    const fail = (reason) => {
        if (required) throw patchFailed(id, file, reason);
        if (report) report.skipped.push({ id, file, reason });
        return false;
    };

    if (!file || !fs.existsSync(file)) return fail('file not found');

    const content = fs.readFileSync(file, 'utf8');
    if (verify && verify(content)) return false;

    let result = content;
    if (transform) {
        result = transform(content);
        if (result === null) return fail('old text not found');
    } else {
        const variants = Array.isArray(old) ? old : [old];
        const found = variants.find((candidate) => candidate && content.includes(candidate));
        if (!found) return fail('old text not found');
        result = replaceLiteral(content, found, nextText);
    }

    if (!result || result === content) return fail('no change produced');
    if (verify && !verify(result)) return fail('verification failed after patch');

    // A broken CommonJS host prevents Codex and all its dependents from activating.
    if (path.basename(file) === 'extension.js' && path.basename(path.dirname(file)) === 'out') {
        try {
            new Script(wrap(result), { filename: file });
        } catch (error) {
            return fail(`invalid host JavaScript: ${error.message}`);
        }
    }

    backupFile(file);
    fs.writeFileSync(file, result, 'utf8');
    return true;
}

function applyPatchGroup(patches, report) {
    let changed = false;
    for (const patch of patches) {
        if (applyPatchSpec(patch, report)) changed = true;
    }
    return changed;
}

// --- Patches ---

// Where `/Codex` has to be spliced in: the pathname test the RouteScope
// resolver consults. Taking the first `X===`/`||` in the bundle was wrong from
// 26.825 on — the build emits unrelated `===`/`` comparisons, and a patch that
// lands in one of them leaves the resolver answering `other` for the tab while
// every marker check stays green.
function findRouteHomeKindAnchor(content) {
    // Up to 26.825: inline in the resolver, next to the sibling pathnames.
    const sibling = /([\w$]+)===`\/`\|\|\1===`\/hotkey-window`/.exec(content);
    if (sibling) {
        return { index: sibling.index, text: `${sibling[1]}===\`/\`||`, id: sibling[1] };
    }

    // 26.908: the test moved into a predicate the home branch calls. Splice
    // into its declaration — the resolver and the telemetry mapper both go
    // through it, so one insertion covers every caller.
    const pred = targets.homePathPredicate(content);
    if (pred) {
        const text = `${pred.param}===\`/\`||`;
        return { index: pred.index + pred.head.indexOf(text), text, id: pred.param };
    }

    return null;
}

function patchRouteHome(assetsDir, report) {
    const routeFile = targets.findRouteAssetFile(assetsDir);
    const routeTableFile = targets.findRouteTableFile(assetsDir);
    const routePath = routeFile ? path.join(assetsDir, routeFile) : null;
    const predicateFile = targets.findHomePredicateFile(assetsDir, routeFile);
    const predicatePath = predicateFile ? path.join(assetsDir, predicateFile) : null;
    const routeTablePath = routeTableFile ? path.join(assetsDir, routeTableFile) : null;
    const route = routePath ? fs.readFileSync(routePath, 'utf8') : null;
    const imported = targets.importedHomePredicate(route, assetsDir);

    return applyPatchGroup([
        {
            id: 'route-home-kind',
            file: predicatePath,
            // Not a marker: `===`/Codex`` anywhere in the file also matches a
            // patch that landed in the wrong comparison. This one asserts the
            // splice sits in the pathname test the resolver consults, both for
            // the already-applied check and for the result.
            verify: (content) => targets.routeHomeKindApplied(imported ? route : content, content, assetsDir),
            transform(content) {
                const anchor = imported
                    ? { index: imported.index + imported.head.indexOf(`${imported.param}===\`/\`||`), text: `${imported.param}===\`/\`||`, id: imported.param }
                    : findRouteHomeKindAnchor(content);
                if (!anchor) return null;
                const { id, index, text } = anchor;
                return content.substring(0, index)
                    + `${id}===\`/\`||${id}===\`/Codex\`||`
                    + content.substring(index + text.length);
            },
        },
        {
            id: 'route-home-react-copy',
            file: routeTablePath,
            marker: PATCH_MARKER,
            transform(content) {
                if (content.includes(PATCH_MARKER)) return content;

                // Codex 26.721: the home route is a bare element inheriting the
                // parent layout — `(0,o5.jsx)(Xa,{path:`/`})`.
                const bareRe = /\(0,([\w$]+)\.jsx\)\(([\w$]+),\{path:`\/`\}\)/;
                const bare = bareRe.exec(content);
                if (bare) {
                    const insertAt = bare.index + bare[0].length;
                    const copy = `,(0,${bare[1]}.jsx)(${bare[2]},{path:\`/Codex\`})`;
                    return content.substring(0, insertAt) + copy + content.substring(insertAt);
                }

                // Older builds: `(0,X.jsx)(Route,{path:`/`,element:...})`.
                const homeRoute = 'path:`/`,';
                const idx = content.indexOf(homeRoute);
                if (idx === -1) return content;
                const searchStart = Math.max(0, idx - 60);
                const before = content.substring(searchStart, idx);
                const jsxMatch = before.match(/\(0,[A-Za-z_$]+\.jsx\)\(/g);
                if (!jsxMatch) return content;
                const jsxCall = jsxMatch[jsxMatch.length - 1];
                const jsxOff = before.lastIndexOf(jsxCall);
                const nextSep = content.indexOf('),' + jsxCall, idx);
                if (jsxOff === -1 || nextSep === -1) return content;
                const routeStart = searchStart + jsxOff;
                const routeEnd = nextSep + 1;
                const original = content.substring(routeStart, routeEnd);
                const copy = replaceLiteral(original, 'path:`/`', 'path:`/Codex`');
                return content.substring(0, routeEnd) + ',' + copy + content.substring(routeEnd);
            },
        },
    ], report);
}

function patchHistoryNavigation(assetsDir, extensionPath, ids, report) {
    const navigateFile = targets.findNavigateFile(assetsDir);
    const navigatePath = navigateFile ? path.join(assetsDir, navigateFile) : null;

    return applyPatchGroup([
        {
            id: 'history-click-current-panel',
            file: navigatePath,
            required: false,
            marker: 'navigate-in-current-editor-tab',
            transform(content) {
                if (content.includes('navigate-in-current-editor-tab')) return null;
                if (!content.includes('navigate-in-new-editor-tab')) return null;
                return replaceLiteral(
                    content,
                    'navigate-in-new-editor-tab',
                    'navigate-in-current-editor-tab'
                );
            },
        },
        {
            id: 'history-host-current-panel',
            file: extensionPath,
            required: false,
            marker: null,
            verify(content) {
                const handler = historyCase(content, ids);
                return Boolean(handler && content.includes(handler));
            },
            transform(content) {
                const handler = historyCase(content, ids);
                if (!handler) return null;
                const previous = caseSpan(content, 'navigate-in-current-editor-tab');
                if (previous) {
                    const oldNew = caseSpan(content, 'navigate-in-new-editor-tab');
                    if (!oldNew || oldNew[1] !== previous[0] || !fs.existsSync(extensionPath + '.bak')) return null;
                    const stock = fs.readFileSync(extensionPath + '.bak', 'utf8');
                    const original = caseSpan(stock, 'navigate-in-new-editor-tab');
                    if (!original || !stock.includes(content.slice(oldNew[0] - 80, oldNew[0]))) return null;
                    return content.slice(0, oldNew[0]) + handler + stock.slice(...original) + content.slice(previous[1]);
                }
                return replaceLiteral(content, 'case"navigate-in-new-editor-tab":', handler + 'case"navigate-in-new-editor-tab":');
            },
        },
    ], report);
}

function patchPanelLifecycle(extensionPath, ids, report) {
    const resolveParams = parseParams(
        fs.readFileSync(extensionPath, 'utf8'),
        'async resolveCustomEditor'
    );
    const panelParam = resolveParams ? resolveParams[1] : 'r';

    const editorPanelSetRe = /return this\.editorPanels\.set\((\w+)/;

    return applyPatchGroup([
        {
            // A /Codex home panel must not register the thread-follower IPC
            // handlers — it would compete with the panel that actually owns the
            // active thread. Only those handlers are skipped: everything else
            // in the client-coordination session (notably the app host session
            // that gives the webview its services) must stay, or the panel
            // renders an empty shell.
            id: 'panel-codex-home-ipc-skip',
            file: extensionPath,
            required: false,
            verify: targets.homeFollowerIsolated,
            // The options object is kept verbatim instead of rebuilt from captures:
            // Codex 26.903 added `shouldForwardThreadReadState` to it, and a rebuild
            // would have dropped that option while still passing the marker check.
            // The anchor stops at `clientCoordination` for the same reason — the old
            // pattern demanded `})` right after it and stopped matching in 26.903.
            transform(content) {
                const re = /([\w$]+)=([\w$]+)\(\{hostId:"local",ipcClient:[\w$]+,viewService:[\w$]+\.services\.clientCoordination/;
                const m = re.exec(content);
                if (!m) return null;
                const [matched, resultVar] = m;
                const objStart = m.index + matched.indexOf('({') + 1;
                const objEnd = findBraceSpanEnd(content, objStart);
                if (objEnd === -1 || content[objEnd + 1] !== ')') return null;

                const callStart = m.index + resultVar.length + 1;
                const callText = content.slice(callStart, objEnd + 2);
                const sessionParams = parseParams(content, 'createClientCoordinationSession');
                const webviewVar = sessionParams ? sessionParams[0] : 'e';
                const replacement =
                    `${resultVar}=(__codexHomeNoFollower=>__codexHomeNoFollower?()=>{}:${callText})`
                    + `(this.editorPanels.get(this.findPanelByWebview(${webviewVar}))?.initialRoute==="/Codex")`;
                return replaceLiteral(content, content.slice(m.index, objEnd + 2), replacement);
            },
        },
        {
            id: 'panel-new-chat-route',
            file: extensionPath,
            marker: 'initialRoute:"/Codex"',
            transform(content) {
                const replacement = `async createNewPanel(){let e=${ids.ns}.window.activeTextEditor?.viewColumn??${ids.ns}.ViewColumn.Active;await this.createEditorPanel({title:${ids.titleDefault},initialRoute:"/Codex",viewColumn:e,preserveFocus:!1})}`;
                return replaceBetween(content, 'async createNewPanel(){', 'deliverMcpResponseToOrigin(', replacement);
            },
        },
        {
            id: 'panel-create-editor-icon',
            file: extensionPath,
            required: false,
            marker: null,
            verify(content) {
                const cwpIdx = content.indexOf(ids.ns + '.window.createWebviewPanel');
                if (cwpIdx === -1) return false;
                const afterCwp = content.slice(cwpIdx, cwpIdx + 800);
                return afterCwp.includes('"blossom-black.svg"');
            },
            transform(content) {
                const cwpIdx = content.indexOf(ids.ns + '.window.createWebviewPanel');
                if (cwpIdx === -1) return null;
                const insertBefore = 'return this.editorPanels.set(';
                const insertIdx = content.indexOf(insertBefore, cwpIdx);
                if (insertIdx === -1 || insertIdx > cwpIdx + 800) return null;
                const panelMatch = content.slice(insertIdx).match(editorPanelSetRe);
                if (!panelMatch) return null;
                const pv = panelMatch[1];
                const iconStr = `${pv}.iconPath=${makeIconPath(ids.ns)};`;
                return content.substring(0, insertIdx) + iconStr + content.substring(insertIdx);
            },
        },
        {
            id: 'custom-editor-icon-early',
            file: extensionPath,
            required: false,
            marker: null,
            verify(content) {
                const anchor = 'async resolveCustomEditor(';
                const idx = content.indexOf(anchor);
                if (idx === -1) return false;
                const after = content.slice(idx, idx + 300);
                return after.includes('"blossom-black.svg"');
            },
            transform(content) {
                const anchor = `async resolveCustomEditor(${resolveParams ? resolveParams.join(',') : 'e,r,n'}){`;
                const idx = content.indexOf(anchor);
                if (idx === -1) return null;
                const afterBrace = idx + anchor.length;
                const iconAssign = `${panelParam}.iconPath=${makeIconPath(ids.ns)};`;
                return content.substring(0, afterBrace) + iconAssign + content.substring(afterBrace);
            },
        },
        {
            id: 'custom-editor-icon-dedup',
            file: extensionPath,
            required: false,
            marker: null,
            verify(content) {
                const re = new RegExp(
                    String.raw`\w+\.title=` + escapeRegExp(ids.titleFn) + String.raw`\(\w+\),\w+\.iconPath=\{light:`
                );
                return !re.test(content);
            },
            transform(content) {
                const re = new RegExp(
                    String.raw`(\w+\.title=` + escapeRegExp(ids.titleFn) + String.raw`\(\w+\)),\w+\.iconPath=\{[^}]+\},(\w+!=null&&)`
                );
                const m = re.exec(content);
                if (!m) return null;
                return replaceLiteral(content, m[0], m[1] + ',' + m[2]);
            },
        },
    ], report);
}

function patchTabTitles(assetsDir, extensionPath, ids, report) {
    const routeFile = targets.findRouteAssetFile(assetsDir);
    const routePath = routeFile ? path.join(assetsDir, routeFile) : null;
    const navigateFile = targets.findNavigateFile(assetsDir);
    const navigate = navigateFile ? fs.readFileSync(path.join(assetsDir, navigateFile), 'utf8') : null;
    const bus = targets.messageBusImport(navigate);

    return applyPatchGroup([
        {
            // Injected at the local-thread route site: tells the host which
            // conversation the panel now shows, and installs a DOM observer
            // that reports the rendered thread title. Both the dispatcher alias
            // and the bridge live at that site, so no import injection and no
            // assumptions about the module wrapper shape.
            id: 'route-title-bridge',
            file: routePath,
            required: false,
            verify: (content) => targets.titleRouteDispatchApplied(content, navigate) && content.includes(observeThreadTitle.toString()),
            transform(content) {
                if (!bus && navigate && navigate.includes('./message-bus-')) return null;
                const dispatch = bus ? '__codexTabsBus' : discoverDispatcher(content);
                if (!dispatch || (bus && /\b__codexTabsBus(?:Init)?\b/.test(content))) return null;
                const bridge = ROUTE_TITLE_DOM_BRIDGE.replaceAll('__DISPATCH__', () => dispatch);
                if (!bus && targets.titleRouteDispatchApplied(content, navigate)) {
                    const start = content.indexOf('globalThis.__codexNewTabTitleBridge||');
                    const end = content.indexOf('globalThis.__codexNewTabRouteConversationId!==__cv', start);
                    if (start < 0 || end < start || end - start > 2000) return null;
                    return content.slice(0, start) + bridge + content.slice(end);
                }
                const matches = [...content.matchAll(/\{conversationId:([\w$]+)\(([\w$]+)\),[^{}]*routeKind:`local-thread`[^{}]*\}/g)];
                if (matches.length !== 1) return null;
                const m = matches[0];
                const [, convFn, rawId] = m;
                const expression = `conversationId:(()=>{let __cv=${convFn}(${rawId});try{${bus ? '__codexTabsBusInit();' : ''}${bridge}` +
                    `globalThis.__codexNewTabRouteConversationId!==__cv&&(globalThis.__codexNewTabRouteConversationId=__cv,` +
                    `${dispatch}.dispatchMessage(\`codex-route-local-thread\`,{conversationId:__cv})),` +
                    `globalThis.__codexNewTabTitleBridge(__cv)}catch{}return __cv})()`;
                const at = m.index + 1;
                const old = `conversationId:${convFn}(${rawId})`;
                const patched = content.slice(0, at) + expression + content.slice(at + old.length);
                return bus ? `import{n as __codexTabsBusInit,r as __codexTabsBus}from${JSON.stringify(bus)};` + patched : patched;
            },
        },
        {
            id: 'host-title-route-label-parser',
            file: extensionPath,
            required: false,
            marker: 'routeLabel',
            transform(content) {
                const span = findFunctionSpan(content, ids.parserFn);
                if (!span) return null;
                const [startIdx, endIdx] = span;
                const original = content.slice(startIdx, endIdx);
                // The parser has no nested closures; a `function` inside the
                // span means the scan ran past its target, and replacing it
                // would delete live code.
                if (original.indexOf('function ', 1) !== -1) return null;

                const paramMatch = original.match(/^function [\w$]+\(([\w$]+)\)/);
                if (!paramMatch) return null;
                const [, p] = paramMatch;
                const boundNames = new Set([p, ids.schemeConst, ids.authConst]);
                const suffixes = ['Scheme', 'Authority', 'Path', 'Segments', 'Id', 'Label'];
                let prefix = '__codexTabsRoute';
                while (suffixes.some((suffix) => boundNames.has(prefix + suffix))) prefix += '_';
                const [scheme, authority, routePath, segments, id, label] = suffixes.map((suffix) => prefix + suffix);

                // Keep Codex's path and query while adding the decoded title.
                const replacement = `function ${ids.parserFn}(${p}){let{scheme:${scheme},authority:${authority},path:${routePath}}=${p};`
                    + `if(${scheme}!==${ids.schemeConst}||${authority}!==${ids.authConst})return null;`
                    + `let ${segments}=(${routePath}.startsWith("/")?${routePath}.slice(1):${routePath}).split("/"),${id}=null,${label}=null;`
                    + `if(${segments}.length>=2&&(${segments}[0]==="local"||${segments}[0]==="remote"))${id}=${segments}[1];`
                    + `if(${segments}.length>=3)try{${label}=decodeURIComponent(${segments}.slice(2).join("/"))}catch{}`
                    + `return{path:${routePath}+(${p}.query===""?"":"?"+${p}.query),conversationId:${id},routeLabel:${label}}}`;
                return content.substring(0, startIdx) + replacement + content.substring(endIdx);
            },
        },
        {
            id: 'host-title-route-label-init',
            file: extensionPath,
            required: false,
            marker: 'routeLabel:__rl',
            transform(content) {
                const re = /let\{conversationId:([\w$]+)\}=([\w$]+)(,|;)/;
                const resolveIdx = content.indexOf('async resolveCustomEditor(');
                if (resolveIdx === -1) return null;
                const searchSlice = content.slice(resolveIdx, resolveIdx + 2000);
                const m = re.exec(searchSlice);
                if (!m) return null;
                const [full, convId, routeObj, separator] = m;
                const replacement = `let{conversationId:${convId},routeLabel:__rl}=${routeObj}${separator}`;
                const absIdx = resolveIdx + m.index;
                return content.substring(0, absIdx) + replacement + content.substring(absIdx + full.length);
            },
        },
        {
            id: 'host-title-route-label-preview-fallback',
            file: extensionPath,
            required: false,
            marker: '??__rl)',
            transform(content) {
                const start = content.indexOf('async resolveCustomEditor(');
                if (start < 0) return null;
                const end = findBraceSpanEnd(content, content.indexOf('{', start));
                const method = content.slice(start, end + 1);
                if (!method.includes('routeLabel:__rl')) return null;
                const assign = new RegExp(String.raw`(\.title=${escapeRegExp(ids.titleFn)}\()([\w$]+(?:\.get\([\w$]+\))?)\)`, 'g');
                const patched = method.replace(assign, (_, head, value) => head + value + '??__rl)');
                return content.slice(0, start) + patched + content.slice(end + 1);
            },
        },
        {
            id: 'host-title-message-handlers',
            file: extensionPath,
            required: false,
            marker: 'case"codex-route-local-thread-title":',
            // Inserted before an existing case instead of replacing a span of
            // cases: Codex reshuffles the message switch on every release, and
            // a replace would silently drop whatever it renamed in between.
            transform(content) {
                const anchor = 'case"inbox-item-set-read-state":';
                const idx = content.indexOf(anchor);
                if (idx === -1) return null;
                const handlers = titleCases(content, ids);
                if (!handlers) return null;
                const previous = caseSpan(content, 'codex-route-local-thread');
                if (previous) {
                    const title = caseSpan(content, 'codex-route-local-thread-title');
                    if (!title || previous[1] !== title[0]) return null;
                    return content.slice(0, previous[0]) + handlers + content.slice(title[1]);
                }
                return content.slice(0, idx) + handlers + content.slice(idx);
            },
            verify(content) {
                const handlers = titleCases(content, ids);
                return Boolean(handlers && content.includes(handlers));
            },
        },
    ], report);
}

// --- Main ---

function registeredCodexDir() {
    const extension = vscode && vscode.extensions.getExtension(CODEX_EXT_ID);
    return targets.findCodexExtDir(extension && extension.extensionPath);
}

function buildPatches(codexDir, io, report) {
    const previous = fs;
    fs = io;
    try {
        return targets.withSnapshot(io, () => {
            const assetsDir = path.join(codexDir, 'webview', 'assets');
            const extensionPath = path.join(codexDir, 'out', 'extension.js');
            const host = fs.readFileSync(extensionPath, 'utf8');
            const ids = requireDiscovery(discoverHost(host), 'host');
            patchRouteHome(assetsDir, report);
            patchHistoryNavigation(assetsDir, extensionPath, ids, report);
            patchPanelLifecycle(extensionPath, ids, report);
            patchTabTitles(assetsDir, extensionPath, ids, report);
        });
    } finally { fs = previous; }
}

function planPatches(codexDir = registeredCodexDir()) {
    if (!codexDir) throw new Error('Registered OpenAI Codex extension not found');
    codexDir = path.resolve(codexDir);
    const memory = patchEngine.snapshot();
    const codexVersion = targets.withSnapshot(memory.io, () => targets.readCodexVersion(codexDir));
    if (!codexVersion) throw new Error('Invalid Codex package manifest');
    const report = { patched: false, skipped: [], codexVersion, files: [] };
    const originals = patchEngine.originalFiles(codexDir, codexVersion, memory.io);
    for (const [file, original] of originals) memory.io.writeFileSync(file, original);
    const hostFile = path.join(codexDir, 'out', 'extension.js');
    const currentHost = memory.io.readFileSync(hostFile, 'utf8');
    if (!originals.has(hostFile) && /__codexNewTabTitleBridge|case"codex-route-local-thread"|initialRoute:"\/Codex"/.test(currentHost)) {
        throw new Error('Unrecognised legacy Codex patches; reinstall Codex or restore its verified original files before retrying');
    }
    const io = Object.create(memory.io);
    // Legacy helper calls must never create generic .bak files during planning.
    io.copyFileSync = () => {};
    buildPatches(codexDir, io, report);
    for (const [file, before] of memory.reads) {
        if (!file.endsWith('.js') || originals.has(file)) continue;
        if (/__codexNewTabTitleBridge|case"codex-route-local-thread"|\{path:`\/Codex`/.test(before.toString('utf8'))) {
            throw new Error('Unrecognised legacy Codex asset: ' + file + '; restore verified original files before retrying');
        }
    }
    const adoptLegacy = originals.size > 0 && !nativeFs.existsSync(path.join(codexDir, '.codex-tabs', 'manifest.json'));
    for (const [file, after] of memory.writes) {
        const before = memory.reads.get(file).toString('utf8');
        if (before !== after) report.files.push({ file, before, after });
        if (!originals.has(file)) originals.set(file, before);
    }
    report.patched = report.files.length > 0;
    const observations = [...memory.reads].map(([file, value]) => ({ file, before: value.toString('utf8') }));
    Object.defineProperty(report, 'plan', { value: { codexDir, originals, observations, adoptLegacy } });
    return report;
}

function patchCodex(codexDir, { dryRun = false } = {}) {
    const report = planPatches(codexDir);
    if (dryRun || (!report.patched && !report.plan.adoptLegacy)) return report;
    return patchEngine.commitPlan(report.plan.codexDir, report, report.plan.originals, report.plan.observations);
}

// --- Activation ---

let patchedDir = null;      // install the last patch cycle ran against
let warnedDriftDir = null;  // install we already warned needs a reload
let cycleInFlight = null;
let patchedSignature = null;
let retryCount = 0;
let disposed = false;
let repatchTimer = null;

function offerReload(message, kind, extraChoice) {
    const show = kind === 'warning'
        ? vscode.window.showWarningMessage
        : vscode.window.showInformationMessage;
    const choices = extraChoice ? ['Reload', extraChoice] : ['Reload'];
    return show.call(vscode.window, message, ...choices).then((choice) => {
        if (choice === 'Reload') {
            vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
        return choice;
    });
}

// Patches written after the extension host started cannot reach the Codex host
// module: it was require'd at activation, and extensionDependencies guarantees
// Codex activates first, so our write always lands seconds too late. Comparing
// the host file's mtime with the process start catches that — and unlike a
// session flag it also sees writes from apply-patches.js or another window.
function hostFileStale(codexDir) {
    if (!codexDir) return false;
    try {
        const { mtimeMs } = fs.statSync(path.join(codexDir, 'out', 'extension.js'));
        return mtimeMs > Date.now() - process.uptime() * 1000;
    } catch (_) {
        return false;
    }
}

// Both halves of a Codex install have to come from the same version, and only a
// window reload can get there: the host file is in the extension host process,
// while webview assets are re-read per panel. Two ways that pairing breaks —
// Codex updated under a running window, or the patches landed after the window
// had already loaded the stock host file.
function reloadRequired(codexDir, codexVersion) {
    const running = vscode.extensions.getExtension(CODEX_EXT_ID);
    const runningDir = running && running.extensionPath;
    const runningVersion = (running && running.packageJSON && running.packageJSON.version) || 'unknown';

    let differentInstall = runningDir && codexDir && runningDir !== codexDir;
    if (differentInstall) {
        try { differentInstall = fs.realpathSync(runningDir) !== fs.realpathSync(codexDir); }
        catch { /* An updated extension may already have lost its old directory. */ }
    }
    if (differentInstall) {
        return {
            reason: 'version-drift',
            message: `Codex обновился до ${codexVersion || '?'}, окно работает на ${runningVersion}. `
                + 'Патчи для новой версии применены — перезагрузи окно.',
        };
    }
    if (hostFileStale(codexDir)) {
        return {
            reason: 'stale-host',
            message: `Патчи для Codex ${codexVersion || runningVersion} применены, но окно загрузило `
                + 'стоковую версию — перезагрузи окно.',
        };
    }
    return null;
}

function runPatchCycle(codexDir) {
    const { patched, skipped, codexVersion } = patchCodex(codexDir);
    const pending = reloadRequired(codexDir, codexVersion);

    if (pending && warnedDriftDir !== codexDir) {
        warnedDriftDir = codexDir;
        console.warn(`[codex-new-tab] reload required (${pending.reason}): ${pending.message}`);
        offerReload(pending.message, 'warning');
    } else if (patched && !pending) {
        offerReload('Codex tab patches applied. Reload window to apply.');
    } else if (!patched && !pending) {
        // Nothing to write means the install is already patched. Say so in
        // the log — silence here reads as "the extension did nothing".
        console.log(`[codex-new-tab] patches already applied (Codex ${codexVersion || 'unknown'})`);
    }

    if (skipped.length > 0) {
        for (const s of skipped) {
            console.warn(`[codex-new-tab] skipped ${s.id} (${s.file}): ${s.reason}`);
        }
        const version = codexVersion ? ` Codex ${codexVersion}` : '';
        vscode.window.showWarningMessage(
            `Codex tabs: работает частично.${version} не применились: `
            + `${skipped.map((s) => s.id).join(', ')}. Причины — в Developer Tools console.`
        );
    }
}

// A just-installed Codex is still being written when the registry change
// arrives — patching a half-written bundle would leave it broken and the
// marker check would not notice. Require the manifest to parse and the host
// file's size to hold still; an unsettled install is retried on the next event.
function installationSignature(codexDir) {
    try {
        return ['package.json', 'out/extension.js', 'webview/assets'].map((relative) => {
            const stat = nativeFs.statSync(path.join(codexDir, relative));
            return [stat.size, stat.mtimeMs, stat.ino].join(':');
        }).join('|');
    } catch (_) { return null; }
}

async function installSettled(codexDir) {
    if (!targets.readCodexVersion(codexDir)) return false;
    const before = installationSignature(codexDir);
    if (!before) return false;
    await delay(INSTALL_SETTLE_MS);
    return installationSignature(codexDir) === before;
}

function scheduleRetry() {
    if (disposed || retryCount >= 3 || repatchTimer) return;
    retryCount++;
    repatchTimer = setTimeout(() => {
        repatchTimer = null;
        void maybeRepatch();
    }, REPATCH_DEBOUNCE_MS);
}

function maybeRepatch() {
    if (disposed) return Promise.resolve(false);
    if (cycleInFlight) return cycleInFlight;
    const codexDir = registeredCodexDir();
    const signature = codexDir && installationSignature(codexDir);
    if (codexDir && codexDir === patchedDir && signature === patchedSignature) return Promise.resolve(true);
    cycleInFlight = (async () => {
        try {
            if (!codexDir) throw new Error('Registered OpenAI Codex extension not found');
            if (!(await installSettled(codexDir))) { scheduleRetry(); return false; }
            if (disposed) return false;
            runPatchCycle(codexDir);
            patchedDir = codexDir;
            patchedSignature = installationSignature(codexDir);
            retryCount = 0;
            return true;
        } catch (error) {
            console.error('[codex-new-tab] patch failed:', error.message);
            vscode.window.showErrorMessage('Codex tab patch failed: ' + error.message);
            scheduleRetry();
            return false;
        } finally { cycleInFlight = null; }
    })();
    return cycleInFlight;
}

function activate(context) {
    disposed = false;
    context.subscriptions.push(
        vscode.commands.registerCommand('codexNewTab.home', openCodexTab),
        vscode.commands.registerCommand('codexNewTab.addToThread', addToThreadKeepExplorer),
    );

    const scheduleRepatch = () => {
        retryCount = 0;
        patchedSignature = null;
        if (repatchTimer) clearTimeout(repatchTimer);
        repatchTimer = setTimeout(() => {
            repatchTimer = null;
            void maybeRepatch();
        }, REPATCH_DEBOUNCE_MS);
    };

    context.subscriptions.push(
        // Codex updates in the background while the window keeps running, and
        // activation fires once — so patching only at startup leaves the window
        // on a version that no longer matches the disk. The registry change is
        // the signal; window focus is the fallback for when it does not fire.
        vscode.extensions.onDidChange(scheduleRepatch),
        vscode.window.onDidChangeWindowState((state) => {
            if (state.focused) void maybeRepatch();
        }),
        new vscode.Disposable(() => {
            disposed = true;
            if (repatchTimer) clearTimeout(repatchTimer);
            repatchTimer = null;
        }),
    );

    void maybeRepatch();
}

function deactivate() {
    disposed = true;
    if (repatchTimer) clearTimeout(repatchTimer);
    repatchTimer = null;
}

module.exports = { activate, deactivate, planPatches, patchCodex };
