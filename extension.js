let vscode;
try { vscode = require('vscode'); }
catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.includes("'vscode'")) throw error;
    vscode = null;
}
const nativeFs = require('fs');
let fs = nativeFs;
const patchEngine = require('./lib/patch-engine');
const loadedPatchFingerprint = patchEngine.loadedFingerprint;
const { installationMetadata, implementationMetadata } = require('./lib/runtime-verification');
const loadedImplementationMetadata = implementationMetadata();
const path = require('path');
const { wrap } = require('node:module');
const { Script } = require('node:vm');
const targets = require('./lib/targets');
const rspackBuild = require('./lib/bundles-1201');
const { createWorkspaceTabs, WORKSPACE_TABS_KEY, OPEN_PANEL, PANEL_PREFIX, validEntries, isOwnedUri } = require('./lib/workspace-tabs');

const draftIdentity = require('./lib/draft-identity');
const { createDraftCommands } = require('./lib/draft-commands');
const { patchDraftArchiveHost, patchDraftArchiveRenderer } = require('./lib/draft-archive');
const { createPanelSlots } = require('./lib/panel-slots');
const uiReadiness = require('./lib/ui-readiness');

const CODEX_EXT_ID = 'openai.chatgpt';
const PATCH_MARKER = 'path:`/Codex`';
// Codex keeps writing files for a moment after the extension registry reports
// the update, hence the debounce before patching and the settle check after.
const REPATCH_DEBOUNCE_MS = 3000;


// Codex renames both parameters of its dispatch method between builds. Bind
// the actual parameters before introducing locals in the injected case.
function hostMessageCase(content, name, body) {
    const anchor = 'case"navigate-in-new-editor-tab":';
    const index = content.indexOf(anchor);
    const matches = [...content.slice(0, index).matchAll(/async handleMessage\(([\w$]+),([\w$]+)\)\{/g)];
    const params = matches.at(-1);
    if (index < 0 || !params || !content.slice(params.index, index).includes(`switch(${params[2]}.type){`)) return null;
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
            const parsed = ${ids.parserFn}(${ids.uriFn}(route));
            void this.codexTabsSetRoute(panel, route, parsed?.conversationId ?? null, parsed?.hostId);
            this.sendMessageToPanel(panel, {type:"navigate-to-route", path:route, state:__tabsEvent.state});
        } else {
            await ${ids.ns}.commands.executeCommand("vscode.open", ${ids.uriFn}(route));
        }`);
}

function titleCases(content, ids) {
    const routeCase = hostMessageCase(content, 'codex-tabs-route-changed', `
        const panel = this.findPanelByWebview(__tabsView);
        if (panel && typeof __tabsEvent.path === "string") {
            const parsed = ${ids.parserFn}(${ids.uriFn}(__tabsEvent.path));
            if (parsed) await this.codexTabsSetRoute(panel, parsed.path, parsed.conversationId, parsed.hostId);
        }
    `);
    const titleCase = hostMessageCase(content, 'codex-tabs-rendered-title', `
        const panel = this.findPanelByWebview(__tabsView);
        const entry = this.editorPanels.get(panel);
        if (entry?.initialRoute === __tabsEvent.path && typeof __tabsEvent.title === "string" && __tabsEvent.title.trim()) {
            entry.codexTabsTitleSequence = (entry.codexTabsTitleSequence ?? 0) + 1;
            this.codexTabsPresent(panel, entry.initialRoute, entry.codexTabsThread, __tabsEvent.title);
        }
    `);
    const questionCase = hostMessageCase(content, 'codex-tabs-questions', `
        const panel = this.findPanelByWebview(__tabsView);
        const entry = this.editorPanels.get(panel);
        if (entry?.codexTabsThread && entry.codexTabsThread === __tabsEvent.threadId
            && entry.codexTabsHost === __tabsEvent.hostId && typeof __tabsEvent.pending === "boolean") {
            entry.codexTabsPending = __tabsEvent.pending;
            this.codexTabsPresent(panel, entry.initialRoute, entry.codexTabsThread, entry.codexTabsLabel);
            void this.codexTabsStoreRoute(entry);
        }
    `);
    return routeCase && titleCase && questionCase ? routeCase + titleCase + questionCase : null;
}

// Embedded in the native provider: each custom document keeps its own route.
function codexTabsMethods(ids) {
    return `
    codexTabsRegisterDocuments(entries) {
        if (!Array.isArray(entries)) throw new Error("Invalid Codex document bindings");
        this.codexTabsSerializers ??= new Map();
        for (const entry of entries) {
            const uri = ${ids.ns}.Uri.parse(entry.uri);
            if (uri.scheme !== "openai-codex" || uri.authority !== "route" || uri.path !== "/Codex" ||
                !new URLSearchParams(uri.query).get("codexOpen")) throw new Error("Invalid Codex tab URI");
            const slot = entry.slot;
            if (slot !== undefined && (!Number.isSafeInteger(slot) || slot < 1)) throw new Error("Invalid Codex tab slot");
            const type = ${JSON.stringify(PANEL_PREFIX)} + (slot === undefined ? encodeURIComponent(uri.toString()) : "slot-" + slot);
            const occupied = this.codexTabsPanelTypes?.get(type);
            if (occupied && !occupied.closed && occupied.uri !== uri.toString()) throw new Error("Codex tab slot is already occupied");
            const existing = this.codexTabsSerializers.get(type);
            if (existing) { if (existing.uri.toString() !== uri.toString()) existing.uri = uri; continue; }
            const binding = {uri, slot};
            const registration = ${ids.ns}.window.registerWebviewPanelSerializer(type, {
                deserializeWebviewPanel: async panel => {
                    await this.codexTabsOpenDocument(binding.uri, {restore:true, slot:binding.slot,
                        viewColumn:panel.viewColumn, preserveFocus:true}, panel);
                }
            });
            this.codexTabsSerializers.set(type, binding);
            this.subscriptions.push(registration);
        }
        return true;
    }
    async codexTabsRevealDocument(uri, options) {
        const key = uri?.toString();
        const opening = this.codexTabsOpening?.get(key);
        if (opening && !(await opening)) return false;
        const record = this.codexTabsDocuments?.get(key);
        if (!record || record.closed) return false;
        record.panel.reveal(options?.viewColumn, options?.preserveFocus === true);
        return true;
    }
    codexTabsConfirmClosed(uris) {
        if (!Array.isArray(uris)) throw new Error("Invalid Codex close confirmation request");
        const absent = new Set(uris.map(uri=>uri.toString()));
        for (const key of absent) {
            const document = this.codexTabsDocuments?.get(key);
            if (document && !document.closed) absent.delete(key);
        }
        for (const [panel, entry] of this.editorPanels) {
            const key = entry.codexTabsKey?.slice("codex-tabs.route.v2:".length);
            if (absent.has(key) && this.isPanelAlive(panel)) absent.delete(key);
        }
        // Unshown serialized panels have no native record yet. Their view type
        // still identifies the workbench input through the stable binding.
        for (const group of ${ids.ns}.window.tabGroups.all) for (const tab of group.tabs) {
            absent.delete(tab.input?.uri?.toString());
            const type = tab.input?.viewType?.replace(/^mainThreadWebview-/, "");
            absent.delete(this.codexTabsSerializers?.get(type)?.uri.toString());
        }
        return [...absent];
    }
    async codexTabsOpenDocument(uri, options, revivedPanel) {
        if (uri?.scheme !== "openai-codex" || uri.authority !== "route" ||
            !(uri.path === "/Codex" && new URLSearchParams(uri.query).get("codexOpen"))) throw new Error("Invalid Codex tab URI");
        const uriKey = uri.toString();
        const slot = options?.slot;
        if (slot !== undefined && (!Number.isSafeInteger(slot) || slot < 1)) throw new Error("Invalid Codex tab slot");
        const type = ${JSON.stringify(PANEL_PREFIX)} + (slot !== undefined ? "slot-" + slot : encodeURIComponent(uriKey));
        this.codexTabsDocuments ??= new Map();
        this.codexTabsPanelTypes ??= new Map();
        this.codexTabsOpening ??= new Map();
        let existing = this.codexTabsDocuments.get(uriKey);
        if (revivedPanel && existing && existing.panel !== revivedPanel && !existing.closed) {
            if (existing.initialized) { revivedPanel.dispose(); return true; }
            // Prefer the restored workbench input and its position over a racing
            // fallback placeholder. The active renderer, if any, always wins.
            existing.panel.dispose();
            existing = undefined;
        }
        if (existing && !existing.closed && (!existing.initialized || this.isPanelAlive(existing.panel))) {
            // Finish metadata/import and placeholder setup before a foreground
            // open initializes this document. Otherwise a late restore can
            // replace the running renderer with its own loading page.
            const opening = this.codexTabsOpening.get(uriKey);
            if (opening && !(await opening)) return false;
            if (existing.closed || this.codexTabsDocuments.get(uriKey) !== existing) return false;
            if (options?.restore !== true) {
                existing.panel.reveal?.(options?.viewColumn, options?.preserveFocus === true);
                return existing.initialize();
            }
            return true;
        }
        const occupied = this.codexTabsPanelTypes.get(type);
        if (occupied && !occupied.closed && occupied.uri !== uriKey) throw new Error("Codex tab slot is already occupied");
        this.codexTabsWatchClosedTabs();
        this.codexTabsRegisterDocuments([{uri:uriKey, slot}]);
        const panel = revivedPanel ?? ${ids.ns}.window.createWebviewPanel(type, "Codex", {
            viewColumn: options?.viewColumn ?? ${ids.ns}.ViewColumn.Active, preserveFocus: options?.preserveFocus === true
        }, {enableScripts:true, retainContextWhenHidden:true, ...(options?.restore === true ? {localResourceRoots:[]} : {})});
        if (revivedPanel) panel.webview.options = {enableScripts:true, enableCommandUris:false, localResourceRoots:[]};
        const record = {panel, uri:uriKey, type, closed:false, initialized:false};
        const nonce = options?.restore === true ? require("crypto").randomBytes(16).toString("base64") : "";
        const csp = '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;nonce-' + nonce + '&#39;">';
        this.codexTabsDocuments.set(uriKey, record);
        this.codexTabsPanelTypes.set(type, record);
        let timer, initializing, mounted = false;
        const listeners = [];
        const cleanBootstrap = () => {
            if (timer !== undefined) clearTimeout(timer);
            for (const listener of listeners.splice(0)) listener.dispose();
        };
        panel.onDidDispose?.(()=>{
            record.closed = true;
            cleanBootstrap();
            if (this.codexTabsDocuments.get(uriKey) === record) this.codexTabsDocuments.delete(uriKey);
            if (this.codexTabsPanelTypes.get(type) === record) this.codexTabsPanelTypes.delete(type);
            this.codexTabsQueueClosedUri?.(uriKey, this.editorPanels.get(panel)?.codexTabsRouteWrite);
        });
        const initialize = record.initialize = async () => {
            if (record.closed) return false;
            if (initializing) return initializing;
            if (record.initialized) return true;
            initializing = (async()=>{
                try {
                    await this.resolveCustomEditor({uri}, panel, {get isCancellationRequested(){return record.closed}});
                } finally {
                    if (record.closed && this.editorPanels.has(panel)) {
                        this.removePanel?.(panel);
                        this.editorPanels.delete(panel);
                    }
                }
                if (record.closed) return false;
                record.initialized = this.isPanelAlive(panel);
                if (record.initialized) cleanBootstrap();
                return record.initialized;
            })().catch(error=>{
                if (options?.restore !== true) { panel.dispose(); throw error; }
                if (!record.closed) {
                    this.logger.warning("Unable to initialize restored Codex tab", {safe:{}, sensitive:{error}});
                    panel.webview.options = {enableScripts:true, enableCommandUris:false, localResourceRoots:[]};
                    // Retrying creates a fresh native panel so partial native subscriptions are disposed first.
                    panel.webview.html = '<!doctype html><meta charset="utf-8">' + csp + '<p>Не удалось открыть Codex.</p><button id="retry">Повторить</button><script nonce="' + nonce + '">const api=acquireVsCodeApi();document.getElementById("retry").onclick=()=>api.postMessage({type:"codex-tabs-bootstrap-retry"});</script>';
                }
                return false;
            });
            return initializing;
        };
        const schedule = () => {
            if (timer !== undefined) clearTimeout(timer);
            if (!mounted || record.closed || record.initialized || initializing) return;
            // A new panel reports visible before the workbench places it behind another tab.
            // Wait for the mounted bootstrap and a stable visible state, including inactive split groups.
            timer = setTimeout(()=>{
                timer = undefined;
                if (!record.closed && mounted && panel.visible) void initialize();
            }, 100);
        };
        const opening = (async()=>{
            if (options?.recoverDraft === true) {
                await this.globalState.update("codex-tabs.route.v2:" + uriKey, {path:"/Codex"});
            }
            if (options?.importNativeNew === true && uri.query.startsWith("codexOpen=import-")) {
                const key = "codex-tabs.route.v2:" + uriKey;
                if (await this.globalState.getStored(key) == null) {
                    const oldUri = uri.with({path:"/extension/panel/new",query:""});
                    const old = await this.globalState.getStored("codex-tabs.route.v2:" + oldUri.toString());
                    if (old?.path) await this.globalState.update(key, old);
                }
            }
            if (record.closed) return false;
            if (options?.restore !== true) return initialize();
            const saved = await this.globalState.getStored("codex-tabs.route.v2:" + uriKey);
            if (record.closed) return false;
            const path = typeof saved?.path === "string" ? saved.path : uri.path;
            this.codexTabsPresent(panel, path, saved?.conversationId, saved?.title, saved?.confirmedPending);
            listeners.push(panel.webview.onDidReceiveMessage(message=>{
                if (message?.type === "codex-tabs-bootstrap-mounted") { mounted = true; schedule(); }
                if (message?.type === "codex-tabs-bootstrap-retry" && !record.closed) {
                    panel.dispose();
                    void this.codexTabsOpenDocument(uri, {...options, restore:false}).catch(error=>{
                        this.logger.warning("Unable to reopen Codex tab", {safe:{}, sensitive:{error}});
                        void ${ids.ns}.window.showErrorMessage("Не удалось открыть Codex. Попробуйте открыть вкладку снова.");
                    });
                }
            }));
            listeners.push(panel.onDidChangeViewState(()=>schedule()));
            panel.webview.html = '<!doctype html><meta charset="utf-8">' + csp + '<script nonce="' + nonce + '">const api=acquireVsCodeApi();function mounted(){if(document.visibilityState!=="hidden")requestAnimationFrame(()=>requestAnimationFrame(()=>api.postMessage({type:"codex-tabs-bootstrap-mounted"})));}document.addEventListener("visibilitychange",mounted);mounted();</script>';
            return true;
        })().catch(error=>{if (!record.closed) panel.dispose();throw error});
        this.codexTabsOpening.set(uriKey, opening);
        try { return await opening; } finally { if (this.codexTabsOpening.get(uriKey) === opening) this.codexTabsOpening.delete(uriKey); }
    }
    codexTabsPreview(text) {
        return typeof text === "string" ? text.trim().split(/\\r?\\n/, 1)[0].slice(0, 120) : undefined;
    }
    codexTabsPresent(panel, route, id, label, restoredPending) {
        if (panel.viewType && !panel.viewType.startsWith(${JSON.stringify(PANEL_PREFIX)})
            && panel.viewType !== "chatgpt.conversationEditor") return;
        const chat = id || ["/local/", "/remote/", "/c/", "/ca/", "/client/"].some(prefix=>route?.startsWith(prefix));
        const active = panel.iconPath?.id === "codex-tabs-title-only";
        // An unset icon lets file themes supply their generic file glyph.
        if (chat && !active) panel.iconPath = {id:"codex-tabs-title-only"};
        if (!chat && (active || !panel.iconPath)) panel.iconPath = ${makeIconPath(ids.ns)};
        const title = typeof label === "string" && label.replace(/\\s+/g," ").trim();
        const entry = this.editorPanels.get(panel);
        const pending = (entry?.codexTabsPending ?? restoredPending) === true && ${ids.ns}.workspace?.getConfiguration("codexTabs").get("keepUnansweredQuestions",true);
        panel.title = chat ? (pending ? "❓ " : "") + (title || "Conversation") : "Codex";
        if (chat && title && entry?.initialRoute === route && entry.codexTabsLabel !== title) {
            entry.codexTabsLabel = title;
            void this.codexTabsStoreRoute(entry);
        }
    }
    codexTabsStoreRoute(entry) {
        if (!entry.codexTabsKey) return;
        const value = {path:entry.initialRoute, conversationId:entry.codexTabsThread, hostId:entry.codexTabsHost};
        if (entry.codexTabsLabel) value.title = entry.codexTabsLabel;
        if (entry.codexTabsPending) value.confirmedPending = true;
        const signature = JSON.stringify(value);
        if (entry.codexTabsStored === signature) return entry.codexTabsRouteWrite;
        entry.codexTabsStored = signature;
        entry.codexTabsRouteWrite = (entry.codexTabsRouteWrite ?? Promise.resolve())
            .then(()=>this.globalState.update(entry.codexTabsKey, value))
            .catch(error=>{
                if (entry.codexTabsStored === signature) entry.codexTabsStored = undefined;
                this.logger.warning("Unable to save Codex tab route", {safe:{}, sensitive:{error}});
            });
        return entry.codexTabsRouteWrite;
    }
    async codexTabsSetRoute(panel, route, id, hostId) {
        hostId = hostId ?? "local";
        const entry = this.editorPanels.get(panel);
        if (!entry || typeof route !== "string" || !route.startsWith("/")) return;
        if (entry.initialRoute === route && entry.codexTabsThread === id && entry.codexTabsHost === hostId) return;
        if (entry.codexTabsThread !== id || entry.codexTabsHost !== hostId) entry.codexTabsPending = false;
        entry.codexTabsLabel = entry.codexTabsThread === id && id && entry.codexTabsHost === hostId ? entry.codexTabsLabel : undefined;
        entry.initialRoute = route;
        entry.codexTabsThread = id;
        entry.codexTabsHost = hostId;
        const sequence = entry.codexTabsTitleSequence = (entry.codexTabsTitleSequence ?? 0) + 1;
        this.codexTabsPresent(panel, route, id, ${ids.parserFn}(${ids.uriFn}(route))?.routeLabel || entry.codexTabsLabel);
        await this.codexTabsStoreRoute(entry);
        if (this.isPanelAlive(panel) && entry.initialRoute === route && entry.codexTabsTitleSequence === sequence)
            await this.codexTabsRefreshTitle(panel, entry, id, hostId);
    }
    codexTabsReadLocalSummary(id) {
        const connection = this.codexMcpConnection;
        const connections = this.codexTabsSummaryReads ??= new WeakMap();
        let reads = connections.get(connection);
        if (!reads) connections.set(connection, reads = new Map());
        if (reads.has(id)) return reads.get(id);
        const request = Promise.resolve(connection.request("thread/read", {threadId:id, includeTurns:false}))
            .finally(()=>{
                if (reads.get(id) === request) reads.delete(id);
            });
        reads.set(id, request);
        return request;
    }
    async codexTabsRefreshTitle(panel, entry, id, hostId) {
        if (!id || hostId !== "local") return;
        const sequence = entry.codexTabsTitleSequence;
        try {
            const response = await this.codexTabsReadLocalSummary(id);
            if (response.error) throw response.error;
            const thread = response?.result?.thread;
            const label = thread?.name?.trim() || entry.codexTabsLabel || this.codexTabsPreview(thread?.preview);
            if (label && this.isPanelAlive(panel) && this.editorPanels.get(panel) === entry
                && entry.codexTabsThread === id && entry.codexTabsHost === hostId && entry.codexTabsTitleSequence === sequence)
                this.codexTabsPresent(panel, entry.initialRoute, entry.codexTabsThread, label);
        } catch (error) {
            this.logger.warning("Unable to read Codex tab title", {safe:{}, sensitive:{error}});
        }
    }
    codexTabsWatchClosedTabs() {
        if (this.codexTabsCloseWatcher) return;
        const pending = new Map(), tabUris = new WeakMap();
        let timer, disposed = false;
        const owned = uri => uri?.scheme === "openai-codex" && uri.authority === "route" &&
            (uri.path === "/Codex" && new URLSearchParams(uri.query).get("codexOpen") || uri.path === "/extension/panel/new" && !uri.query);
        const tabUri = (tab, closing = false) => {
            if (tabUris.has(tab)) return tabUris.get(tab);
            let uri = tab.input?.uri;
            const type = tab.input?.viewType?.replace(/^mainThreadWebview-/, "");
            if (!uri && type?.startsWith(${JSON.stringify(PANEL_PREFIX)})) {
                const record = this.codexTabsPanelTypes?.get(type);
                if (record && !closing) { tabUris.set(tab, record.uri); return record.uri; }
                if (/^slot-[0-9]+$/.test(type.slice(${PANEL_PREFIX.length}))) return;
                try { uri = ${ids.ns}.Uri.parse(decodeURIComponent(type.slice(${PANEL_PREFIX.length}))); } catch { return; }
            }
            if (owned(uri)) { const value = uri.toString(); tabUris.set(tab, value); return value; }
        };
        const flush = async () => {
            timer = undefined;
            if (disposed) return;
            const now = Date.now(), candidates = [];
            let next = Infinity;
            for (const [uri, close] of pending) {
                if (close.deadline <= now) { candidates.push([uri, close]); pending.delete(uri); }
                else next = Math.min(next, close.deadline);
            }
            if (next !== Infinity) timer = setTimeout(flush, Math.max(0, next - now));
            if (!candidates.length) return;
            await Promise.allSettled(candidates.map(([, close])=>close.write));
            if (disposed) return;
            const live = new Set();
            // One inventory pass per close batch, shared by every candidate URI.
            for (const group of ${ids.ns}.window.tabGroups.all) for (const tab of group.tabs) {
                const uri = tabUri(tab);
                if (uri) live.add(uri);
            }
            for (const [uri] of candidates) {
                if (pending.has(uri) || live.has(uri) || this.codexTabsDocuments?.has(uri)) continue;
                void this.globalState.update("codex-tabs.route.v2:" + uri, undefined).catch(error=>{
                    this.logger.warning("Unable to clear Codex tab route", {safe:{}, sensitive:{error}});
                });
            }
        };
        this.codexTabsQueueClosedUri = (uri, write) => {
            if (disposed) return;
            pending.set(uri, {deadline:Date.now() + 1500, write:write ?? pending.get(uri)?.write});
            if (timer === undefined) timer = setTimeout(flush, 1500);
        };
        this.codexTabsCloseWatcher = ${ids.ns}.window.tabGroups.onDidChangeTabs(event => {
            for (const tab of [...(event.opened ?? []), ...(event.changed ?? [])]) tabUri(tab);
            for (const tab of event.closed ?? []) {
                const uri = tabUri(tab, true);
                if (uri) this.codexTabsQueueClosedUri(uri);
            }
        });
        this.subscriptions.push(this.codexTabsCloseWatcher);
        this.subscriptions.push({dispose:()=>{disposed=true;clearTimeout(timer);pending.clear();this.codexTabsQueueClosedUri=undefined}});
    }
    codexTabsNameUpdated(method, params, hostId) {
        if (method !== "thread/name/updated" || typeof params?.threadId !== "string") return;
        if (hostId === "local") this.codexTabsSummaryReads?.get(this.codexMcpConnection)?.delete(params.threadId);
        const label = params.threadName?.trim();
        if (!label) return;
        for (const [panel, entry] of this.editorPanels) {
            if (entry.codexTabsThread !== params.threadId || entry.codexTabsHost !== hostId || !this.isPanelAlive(panel)) continue;
            entry.codexTabsTitleSequence = (entry.codexTabsTitleSequence ?? 0) + 1;
            this.codexTabsPresent(panel, entry.initialRoute, entry.codexTabsThread, label);
        }
    }
    `;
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
        // The route uri builder. `[^{}]*` tolerates statements before the
        // return — Codex 26.803 splits the query string off the path first —
        // and the `.with({scheme:` tail is what separates it from the several
        // unrelated `*.Uri.file` path helpers in the same bundle.
        uriFn: schemeConst
            ? m(`function (${ID})\\([^)]*\\)\\{[^{}]*return ${ID}\\.Uri\\.file\\([^)]*\\)\\.with\\(\\{scheme:${escapeRegExp(schemeConst)}`)
            : null,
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

    const activeColumn = typeof viewColumn === 'number' ? viewColumn
        : vscode.window.activeTextEditor?.viewColumn;
    if (pending) {
        await vscode.commands.executeCommand('vscode.openWith', makeCodexNewTabUri(), 'chatgpt.conversationEditor', {
            viewColumn: activeColumn || vscode.ViewColumn.Active, preserveFocus: false, preview: false,
        });
        return;
    }
    await panelSlots.open(makeCodexNewTabUri(), {
        viewColumn: activeColumn || vscode.ViewColumn.Active,
        preserveFocus: false,
    });
}

async function addToThreadKeepExplorer() {
    const activeEditor = vscode.window.activeTextEditor;
    const activeColumn = activeEditor && activeEditor.viewColumn;
    const activeSelection = activeEditor && activeEditor.selection;

    await vscode.commands.executeCommand('chatgpt.addToThread', { codexTabsKeepEditor: true });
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
    if (!fs.deferHostValidation && path.basename(file) === 'extension.js' && path.basename(path.dirname(file)) === 'out') {
        try {
            new Script(wrap(result), { filename: file });
        } catch (error) {
            return fail(`invalid host JavaScript: ${error.message}`);
        }
    }

    if (!fs.deferHostValidation && file.endsWith('.js') && path.basename(path.dirname(file)) === 'assets') {
        try { patchEngine.validateJavaScript([{ file, after: result }]); }
        catch (error) { return fail('invalid webview JavaScript: ' + error.message); }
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

function patchHistoryNavigation(assetsDir, extensionPath, ids, report, hostOnly = false) {
    const navigateFile = hostOnly ? null : targets.findNavigateFile(assetsDir);
    const navigatePath = navigateFile ? path.join(assetsDir, navigateFile) : null;

    return applyPatchGroup([
        {
            id: 'history-click-current-panel',
            file: navigatePath,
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
    ].filter(spec => !hostOnly || spec.file === extensionPath), report);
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
            id: 'release-closed-panel', file: extensionPath,
            marker: 'const __codexTabsClosingView=',
            transform(content) {
                const head = /registerOnDidDisposeForWebviewPanel\(([\w$]+),[\w$]+=null\)\{this\.subscriptions\.push\(\1\.onDidDispose\(\(\)=>\{let ([\w$]+)=this\.getWebviewForPanel\(\1\);/.exec(content);
                if (!head) return null;
                const end = findBraceSpanEnd(content, content.indexOf('{', head.index));
                const method = content.slice(head.index, end + 1);
                const [, panel, view] = head;
                if (!method.endsWith('}))}') || !method.includes(`this.workerBusMessageHandler.unregisterWebview(${view})`)) return null;
                // Cursor invalidates panel.webview before onDidDispose fires.
                const signature = method.slice(0, method.indexOf('{') + 1);
                const nativeCleanup = method.slice(head[0].length, -4);
                const replacement = `${signature}const __codexTabsClosingView=this.getWebviewForPanel(${panel});
                    this.codexTabsOnViewDispose(${panel}.onDidDispose,()=>{
                        const ${view}=__codexTabsClosingView;
                        if(this.codexTabsLastPanel===${panel})this.codexTabsLastPanel=undefined;
                        ${nativeCleanup}
                    })}`;
                return content.slice(0, head.index) + replacement + content.slice(end + 1);
            },
        },
        {
            id: 'release-webview-listeners', file: extensionPath,
            marker: 'codexTabsOnViewDispose(event, cleanup, ...listeners)',
            transform(content) {
                const start = content.indexOf('async initializeWebview(');
                if (start < 0) return null;
                const end = findBraceSpanEnd(content, content.indexOf('{', start));
                if (end < 0) return null;
                const method = content.slice(start, end + 1);
                const listeners = /this\.subscriptions\.push\(([\w$]+),([\w$]+)\(\(\)=>\{([\w$]+\.dispose\(\),this\.chunkedMessageSender\.dispose\([\w$]+\))\}\)\)/.exec(method);
                if (!listeners) return null;
                const call = `this.codexTabsOnViewDispose(${listeners[2]},()=>{${listeners[3]}},${listeners[1]})`;
                const result = replaceLiteral(method, listeners[0], call);
                // The provider owns one shutdown hook. Each live view owns its
                // listeners and releases them on close, even if cleanup throws.
                // Create the shutdown closure outside any panel callback's scope.
                const helper = `codexTabsLiveViewListeners() {
                    if (!this.codexTabsViewListeners) {
                        const live = this.codexTabsViewListeners = new Set();
                        this.subscriptions.push({dispose(){ for (const stop of live) stop(); }});
                    }
                    return this.codexTabsViewListeners;
                }
                codexTabsOnViewDispose(event, cleanup, ...listeners) {
                    const live = this.codexTabsLiveViewListeners();
                    const stop = () => {
                        live.delete(stop);
                        for (const listener of listeners.splice(0)) listener.dispose();
                    };
                    listeners.push(event(() => { try { cleanup(); } finally { stop(); } }));
                    live.add(stop);
                }`;
                return content.slice(0, start) + helper + result + content.slice(end + 1);
            },
        },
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
            id: 'panel-create-editor-icon',
            file: extensionPath,
            required: false,
            marker: null,
            verify(content) {
                const nativePanel = content.search(/(?:async )?createEditorPanel\([^)]*\)\{/);
                const cwpIdx = nativePanel < 0 ? -1 : content.indexOf(ids.ns + '.window.createWebviewPanel', nativePanel);
                if (cwpIdx === -1) return false;
                const afterCwp = content.slice(cwpIdx, cwpIdx + 800);
                return afterCwp.includes('"blossom-black.svg"');
            },
            transform(content) {
                const nativePanel = content.search(/(?:async )?createEditorPanel\([^)]*\)\{/);
                const cwpIdx = nativePanel < 0 ? -1 : content.indexOf(ids.ns + '.window.createWebviewPanel', nativePanel);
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

// Read the title from Codex's own title component together with the route that
// produced it. Either its effect or the router's effect can run first.
function patchRenderedTitle(content) {
    const location = /([\w$]+)=([\w$]+)\(([\w$]+)\),[\w$]+=[\w$]+\([\w$]+,`\$\{\1\.value\.pathname\}/.exec(content);
    const component = /function ([\w$]+)\(([\w$]+)\)\{let [^;]{0,180}?\{title:[\w$]+,nativeTitle:[\w$]+\}=\2,/.exec(content);
    if (!location || !component) return null;
    const span = findFunctionSpan(content, component[1]);
    const react = span && /\(0,([\w$]+)\.useEffect\)/.exec(content.slice(...span))?.[1];
    if (!react) return null;
    const insert = content.indexOf('{', span[0]) + 1;
    const hook = `const __location=__codexTabsUseTitleRoute(),__path=__location.pathname+(__location.search??"");
        (0,${react}.useEffect)(()=>{
            const title=${component[2]}.title;
            if(typeof title!=="string"||!title.trim())return;
            const value={path:__path,title};
            document.__codexTabsDocumentTitle=value;
            document.dispatchEvent(new Event("codex-tabs-document-title"));
            return ()=>{if(document.__codexTabsDocumentTitle===value)delete document.__codexTabsDocumentTitle};
        },[__path,${component[2]}.title]);`;
    const getRoute = `function __codexTabsUseTitleRoute(){return ${location[2]}(${location[3]}).value}`;
    return getRoute + content.slice(0, insert) + hook + content.slice(insert);
}

function patchUiReadiness(assetsDir, extensionPath, ids, report) {
    const routePath = path.join(assetsDir, targets.findRouteAssetFile(assetsDir));
    const navigate = fs.readFileSync(path.join(assetsDir, targets.findNavigateFile(assetsDir)), 'utf8');
    const bus = targets.messageBusImport(navigate);
    return applyPatchGroup([
        { id: 'ui-readiness-host-meta', file: extensionPath, marker: 'codexTabsUiReadinessMeta(view, role, started)',
            transform: content => uiReadiness.patchHost(content, findBraceSpanEnd, ids.ns) },
        { id: 'ui-readiness-host-message', file: extensionPath, marker: 'case"codex-tabs-ui-readiness":',
            transform(content) {
                const handler = hostMessageCase(content, 'codex-tabs-ui-readiness', 'this.codexTabsUiReadinessMessage(__tabsView,__tabsEvent);');
                return handler ? replaceLiteral(content, 'case"navigate-in-new-editor-tab":', handler + 'case"navigate-in-new-editor-tab":') : null;
            } },
        { id: 'ui-readiness-renderer', file: routePath, marker: 'function __codexTabsUiReadinessV1(',
            transform: content => uiReadiness.patchRenderer(content, bus ? '__codexTabsBus' : discoverDispatcher(content)) },
    ], report);
}

function patchTabTitles(assetsDir, extensionPath, ids, report, hostOnly = false) {
    const routeFile = hostOnly ? null : targets.findRouteAssetFile(assetsDir);
    const routePath = routeFile ? path.join(assetsDir, routeFile) : null;
    const navigateFile = hostOnly ? null : targets.findNavigateFile(assetsDir);
    const navigate = navigateFile ? fs.readFileSync(path.join(assetsDir, navigateFile), 'utf8') : null;
    const bus = targets.messageBusImport(navigate);
    const titleFile = hostOnly ? null : targets.findFileByPrefix(assetsDir, 'document-title-', '.js');
    return applyPatchGroup([
        {
            id: 'renderer-conversation-title', file: titleFile && path.join(assetsDir, titleFile),
            marker: 'function __codexTabsUseTitleRoute()', transform: patchRenderedTitle,
        },
        {
            id: 'host-title-route-label-parser', file: extensionPath,
            marker: 'routeLabel:__tabsLabel',
            transform(content) {
                const span = findFunctionSpan(content, ids.parserFn);
                if (!span) return null;
                const original = content.slice(...span);
                const param = /^function [\w$]+\(([\w$]+)\)/.exec(original)?.[1];
                const at = original.indexOf('return{path:');
                if (!param || at < 0) return null;
                const label = `let __tabsLabel=null;const __tabsSegments=${param}.path.split("/");if(__tabsSegments[1]==="local"&&__tabsSegments.length>3)try{__tabsLabel=decodeURIComponent(__tabsSegments.slice(3).join("/"))}catch{};`;
                const result = original.slice(0, at) + label + original.slice(at).replace('return{path:', `return{routeLabel:__tabsLabel,hostId:new URLSearchParams(${param}.query).get("hostId")??"local",path:`);
                return content.slice(0, span[0]) + result + content.slice(span[1]);
            },
        },
        {
            id: 'route-title-bridge', file: routePath,
            marker: '__codexTabsRouteBridgeV3',
            transform(content) {
                const dispatch = bus ? '__codexTabsBus' : discoverDispatcher(content);
                if (!dispatch) return null;
                const candidates = [...content.matchAll(/function [\w$]+\(\)\{let [^;]{0,2000};/g)].filter(match => {
                    const nearby = content.slice(match.index, match.index + 16000);
                    return nearby.indexOf('.useEffectEvent)') < 2000 && nearby.includes('.useEffectEvent)')
                        && nearby.slice(0, nearby.indexOf('.useEffectEvent)')).lastIndexOf('function ') === 0
                        && /[\w$]+\(`navigate-to-route`,/.test(nearby);
                });
                if (candidates.length !== 1) return null;
                const head = candidates[0];
                const end = findBraceSpanEnd(content, content.indexOf('{', head.index));
                const body = content.slice(head.index, end + 1);
                const location = /new URLSearchParams\(([\w$]+)\.search\)\.get\(`hostId`\)/.exec(body)?.[1];
                const react = /\(0,([\w$]+)\.useEffect\)/.exec(body)?.[1];
                if (!location || !react) return null;
                const effect = `(0,${react}.useEffect)(()=>{
                    ${bus ? '__codexTabsBusInit();' : ''}
                    const path=${location}.pathname+${location}.search;
                    ${dispatch}.dispatchMessage(\`codex-tabs-route-changed\`,{path,__codexTabsRouteBridgeV3:true});
                    const sendTitle=()=>{const detail=document.__codexTabsDocumentTitle;
                        if(detail?.path===path)${dispatch}.dispatchMessage(\`codex-tabs-rendered-title\`,detail)};
                    document.addEventListener("codex-tabs-document-title",sendTitle);
                    sendTitle();
                    return ()=>document.removeEventListener("codex-tabs-document-title",sendTitle);
                },[${location}.pathname,${location}.search]);`;
                const at = head.index + head[0].length;
                const result = content.slice(0, at) + effect + content.slice(at);
                return bus ? `import{n as __codexTabsBusInit,r as __codexTabsBus}from${JSON.stringify(bus)};` + result : result;
            },
        },
        {
            id: 'host-new-panel-command', file: extensionPath,
            marker: 'executeCommand("codexNewTab.home"',
            transform(content) {
                const anchor = 'async createNewPanel(){';
                const start = content.indexOf(anchor);
                if (start < 0) return null;
                const end = findBraceSpanEnd(content, start + anchor.length - 1);
                const stock = content.slice(start, end + 1);
                if (!stock.includes('"/extension/panel/new"') || !stock.includes('executeCommand("vscode.openWith"')) return null;
                const redirect = `if(${ids.ns}.extensions.getExtension("aogoro.codex-tabs"))return ${ids.ns}.commands.executeCommand("codexNewTab.home");`;
                return content.slice(0, start) + stock.replace(anchor, () => anchor + redirect) + content.slice(end + 1);
            },
        },
        {
            id: 'host-document-panel-command', file: extensionPath,
            marker: 'registerCommand("codexTabs.openDocument",',
            transform(content) {
                const match = /([\w$]+)\.commands\.registerCommand\("chatgpt\.addToThread",async\(\)=>([\w$]+)\(([\w$]+)\)\)/.exec(content);
                if (!match) return null;
                const command = [
                    ['codexTabs.openDocument', '(uri,options)', 'codexTabsOpenDocument(uri,options)'],
                    ['codexTabs.registerDocuments', '(entries)', 'codexTabsRegisterDocuments(entries)'],
                    ['codexTabs.revealDocument', '(uri,options)', 'codexTabsRevealDocument(uri,options)'],
                    ['codexTabs.drafts', '(options)', 'codexTabsManageDrafts(options)'],
                    ['codexTabs.confirmClosed', '(uris)', 'codexTabsConfirmClosed(uris)'],
                ].map(([name, args, call]) => `${match[1]}.commands.registerCommand(${JSON.stringify(name)},${args}=>${match[3]}.${call})`).join(',');
                return replaceLiteral(content, match[0], `(${match[3]}.subscriptions.push(${command}),${match[0]})`);
            },
        },
        {
            id: 'host-tab-route-methods', file: extensionPath,
            marker: 'async codexTabsSetRoute(',
            transform(content) {
                return replaceLiteral(content, 'async resolveCustomEditor(', codexTabsMethods(ids) + 'async resolveCustomEditor(');
            },
        },
        {
            id: 'host-managed-panel-lookup', file: extensionPath,
            marker: 'const __tabsPanel=this.codexTabsPanelsByView?.get(',
            transform(content) {
                const head = /findPanelByWebview\(([\w$]+)\)\{for\(/;
                return content.replace(head, (_, view) =>
                    `findPanelByWebview(${view}){const __tabsPanel=this.codexTabsPanelsByView?.get(${view});if(__tabsPanel&&this.editorPanels.has(__tabsPanel))return __tabsPanel;for(`);
            },
        },
        {
            id: 'host-draft-identity-meta', file: extensionPath,
            marker: '<meta name="codex-tabs-draft-identity"',
            transform(content) {
                const head = /initialRouteMetaTag\(([\w$]+)\)\{(?=[^{}]+?return [\w$]+\?)/;
                const match = head.exec(content);
                if (!match) return null;
                const html = '<meta name="initial-route"';
                const start = content.indexOf(html, match.index);
                if (start < 0 || start - match.index > 350) return null;
                const code = "${__tabsDraft ? '<meta name=\"codex-tabs-draft-identity\" content=\"' + encodeURIComponent(__tabsDraft) + '\">' : ''}";
                return content.slice(0, match.index) + match[0]
                    + `const __tabsDraft=this.editorPanels.get(${match[1]})?.codexTabsDocumentId;`
                    + content.slice(match.index + match[0].length, start) + code + content.slice(start);
            },
        },
        {
            id: 'host-custom-document-restore', file: extensionPath,
            marker: 'codexTabsKey:__tabsKey',
            transform(content) {
                const params = parseParams(content, 'async resolveCustomEditor');
                if (!params) return null;
                const [doc, panel, token] = params;
                const start = content.indexOf('async resolveCustomEditor(');
                const end = findBraceSpanEnd(content, content.indexOf('{', start));
                let method = content.slice(start, end + 1);
                const parse = new RegExp(`let ([\\w$]+)=${escapeRegExp(ids.parserFn)}\\(${escapeRegExp(doc)}\\.uri\\);`);
                const found = parse.exec(method);
                if (!found) return null;
                const route = found[1];
                const init = `this.codexTabsWatchClosedTabs();const __tabsKey="codex-tabs.route.v2:"+${doc}.uri.toString();let ${route}=${ids.parserFn}(${doc}.uri);const __saved=await this.globalState.getStored(__tabsKey);if(${token}?.isCancellationRequested)return;if(${panel}.webview)(this.codexTabsPanelsByView??=new WeakMap()).set(${panel}.webview,${panel});if(__saved&&typeof __saved.path==="string"){const __restored=${ids.parserFn}(${doc}.uri.with({path:__saved.path.split("?")[0],query:__saved.path.includes("?")?__saved.path.slice(__saved.path.indexOf("?")+1):""}));if(__restored)${route}=__restored;}this.codexTabsPresent(${panel},${route}?.path,${route}?.conversationId,__saved?.title??${route}?.routeLabel,__saved?.confirmedPending);`;
                method = replaceLiteral(method, found[0], init);
                method = replaceLiteral(method, `initialRoute:${route}.path`, `initialRoute:${route}.path,codexTabsKey:__tabsKey,codexTabsDocumentId:${doc}.uri.path==="/Codex"?new URLSearchParams(${doc}.uri.query).get("codexOpen"):undefined,codexTabsThread:${route}.conversationId,codexTabsHost:${route}.hostId??"local",codexTabsTitleSequence:0,codexTabsLabel:__saved?.title,codexTabsPending:__saved?.confirmedPending===true`);
                const summary = /let\{summary:([\w$]+)\}=await this\.codexMcpConnection\.getConversationSummary\(([\w$]+)\);/;
                const summaryMatch = summary.exec(method);
                if (!summaryMatch) return null;
                method = replaceLiteral(method, `if(${summaryMatch[2]}!=null)try{`, `if(${summaryMatch[2]}!=null&&(${route}.hostId??"local")==="local")try{`);
                method = replaceLiteral(method, summaryMatch[0], `const __tabsResponse=await this.codexTabsReadLocalSummary(${summaryMatch[2]});if(__tabsResponse.error)throw __tabsResponse.error;const __tabsThread=__tabsResponse.result?.thread;let ${summaryMatch[1]}={preview:__tabsThread?.name?.trim()||__saved?.title||this.codexTabsPreview(__tabsThread?.preview),modelProvider:__tabsThread?.modelProvider};`);
                const titleAssign = new RegExp(`${escapeRegExp(panel)}\\.title=${escapeRegExp(ids.titleFn)}\\(([\\w$]+)\\)`);
                const titleValue = titleAssign.exec(method)?.[1];
                method = method.replace(titleAssign, (_, value) => `this.editorPanels.get(${panel})?.codexTabsTitleSequence===0&&this.codexTabsPresent(${panel},${route}.path,${route}.conversationId,${value}??__saved?.title??${route}.routeLabel)`);
                const dispose = /([\w$]+)!=null&&this.registerOnDidDisposeForWebviewPanel\(([\w$]+),\1\)/.exec(method);
                if (!dispose) return null;
                method = replaceLiteral(method, dispose[0], `this.registerOnDidDisposeForWebviewPanel(${dispose[2]},${dispose[1]})`);
                const tail = method.indexOf('&&(async()=>');
                if (tail < 0 || !/this\.previewLoader\.fetchConversationPreviews\(\)|await [\w$]+\(this\.codexMcpConnection,/.test(method.slice(tail))) return null;
                const tailStart = method.lastIndexOf(',', tail);
                method = method.slice(0, tailStart) + '}';
                const summaryStart = method.indexOf(`if(${summaryMatch[2]}!=null&&(${route}.hostId??"local")==="local")try{`);
                const catchStart = method.indexOf('catch', summaryStart);
                const catchEnd = findBraceSpanEnd(method, method.indexOf('{', catchStart));
                const rendererStart = method.indexOf('this.initializeWebview(', catchEnd);
                const rendererComma = method.lastIndexOf(',', rendererStart);
                if (summaryStart < 0 || catchStart < 0 || catchEnd < 0 || rendererStart < 0 || rendererComma < catchEnd) return null;
                const renderer = method.slice(rendererComma + 1, -1);
                let metadata = method.slice(summaryStart, rendererComma);
                if (titleValue) metadata = replaceLiteral(metadata, `label:${titleValue}??void 0`, `label:__tabsEntry.codexTabsLabel??${titleValue}??void 0`);
                let earlyDispose = '';
                // Older bundles install the close handler after the summary. It
                // must own the panel before the independent renderer can start.
                const disposeCall = `this.registerOnDidDisposeForWebviewPanel(${dispose[2]},${dispose[1]})`;
                if (method.indexOf(disposeCall) > summaryStart) {
                    if (metadata.endsWith(disposeCall)) {
                        metadata = metadata.slice(0, -disposeCall.length);
                        if (metadata.endsWith(',')) metadata = metadata.slice(0, -1);
                    } else metadata = replaceLiteral(metadata, disposeCall + ',', '');
                    earlyDispose = disposeCall + ';';
                }
                const split = catchEnd + 1 - summaryStart;
                metadata = metadata.slice(0, split) + ';if(!__tabsCurrent())return;' + metadata.slice(split);
                const managed = `${doc}.uri.path==="/Codex"&&new URLSearchParams(${doc}.uri.query).get("codexOpen")||${panel}.viewType?.startsWith(${JSON.stringify(PANEL_PREFIX)})`;
                const background = `if(${managed}){${earlyDispose}
                    const __tabsEntry=this.editorPanels.get(${panel});
                    const __tabsCurrent=()=>!${token}?.isCancellationRequested&&this.isPanelAlive(${panel})
                        &&this.editorPanels.get(${panel})===__tabsEntry&&__tabsEntry.initialRoute===${route}.path
                        &&__tabsEntry.codexTabsThread===${route}.conversationId&&__tabsEntry.codexTabsHost===(${route}.hostId??"local");
                    void(async()=>{${metadata}})().catch(error=>this.logger.warning("Unable to restore Codex tab metadata",{safe:{},sensitive:{error}}));
                    ${renderer};return;
                }`;
                method = method.slice(0, summaryStart) + background + method.slice(summaryStart);
                return content.slice(0, start) + method + content.slice(end + 1);
            },
        },
        {
            id: 'host-title-message-handlers', file: extensionPath,
            marker: 'case"codex-tabs-route-changed":',
            transform(content) {
                const handler = titleCases(content, ids);
                return handler ? replaceLiteral(content, 'case"navigate-in-new-editor-tab":', handler + 'case"navigate-in-new-editor-tab":') : null;
            },
        },
        {
            id: 'host-title-name-notification', file: extensionPath,
            marker: 'this.codexTabsNameUpdated(',
            transform(content) {
                const re = /onRawNotification:([\w$]+)=>\{let\{method:([\w$]+),params:([\w$]+)\}=\1;/;
                const match = re.exec(content);
                return match ? replaceLiteral(content, match[0], match[0] + `this.codexTabsNameUpdated(${match[2]},${match[3]},"local");`) : null;
            },
        },
    ].filter(spec => !hostOnly || spec.file === extensionPath), report);
}

function patchScopedSelection(extensionPath, report) {
    return applyPatchGroup([
        {
            id: 'host-scoped-selection', file: extensionPath,
            marker: '__codexTabsScopedSelection',
            transform(content) {
                const command = /registerCommand\("chatgpt.addToThread",async\(\)=>([\w$]+)\(([\w$]+)\)\)/.exec(content);
                if (!command) return null;
                const span = findFunctionSpan(content, command[1]);
                if (!span) return null;
                const original = content.slice(...span);
                const provider = /^function [\w$]+\(([\w$]+)\)/.exec(original)?.[1];
                if (!provider) return null;
                const call = /([\w$]+)\(([\w$]+),[\w$]+,\{startLine:[\w$]+,endLine:[\w$]+\}\)/.exec(original)
                    ?? /([\w$]+)\(([\w$]+),[\w$]+\.document\.uri,\{startLine:([\w$]+)\.line\+1,endLine:([\w$]+)\.character===0&&\4\.line>\3\.line\?\4\.line:\4\.line\+1\}\)/.exec(original);
                if (!call || call[2] !== provider) return null;
                // 26.1212 destructures the URI in the parameter list. Match
                // the complete inline helper before using the brace scanner.
                const inline = /function ([\w$]+)\(([\w$]+),\{fsPath:([\w$]+)\},([\w$]+)\)\{await [\w$]+\(\),\2\.addContextFile\(\{label:[\w$]+\.basename\(\3\),path:\3,fsPath:\3,\.\.\.\4\}\)\}/y;
                inline.lastIndex = content.indexOf('function ' + call[1] + '(');
                const match = inline.exec(content);
                const helperSpan = match && match[1] === call[1] ? [match.index, inline.lastIndex] : findFunctionSpan(content, call[1]);
                if (!helperSpan) return null;
                const helper = content.slice(...helperSpan);
                const params = /^function [\w$]+\(([^)]+)\)/.exec(helper)?.[1];
                const deliver = /await ([\w$]+)\(\),([\w$]+)\.addContextFile\(([\w$]+|\{[^{}]+\})\)/.exec(helper);
                if (!params || !deliver) return null;
                let selected = original.replace(`(${provider})`, `(${provider},__tabsOptions)`);
                selected = replaceLiteral(selected, call[0], call[0].slice(0, -1) + `,__tabsOptions?.codexTabsKeepEditor===true?${provider}.codexTabsLastPanel:undefined)`);
                let wrapped = helper.replace(`(${params})`, `(${params},__tabsPanel)`);
                wrapped = replaceLiteral(wrapped, deliver[0], `if(__tabsPanel&&${deliver[2]}.isPanelAlive(__tabsPanel)){const __codexTabsScopedSelection=__tabsPanel;${deliver[2]}.sendMessageToPanel(__codexTabsScopedSelection,{type:"add-context-file",file:${deliver[3]}});return} ` + deliver[0]);
                let result = content.slice(0, helperSpan[0]) + wrapped + content.slice(helperSpan[1]);
                const current = findFunctionSpan(result, command[1]);
                result = result.slice(0, current[0]) + selected + result.slice(current[1]);
                return replaceLiteral(result, command[0], `registerCommand("chatgpt.addToThread",async __tabsOptions=>${command[1]}(${command[2]},__tabsOptions))`);
            },
        },
        {
            id: 'host-track-selection-panel', file: extensionPath,
            verify: targets.tracksFocusedPanel,
            transform(content) {
                // 26.1201 resolves focus from the source webview inside the native
                // view-focused message instead of a dedicated setter.
                const focused = /case"view-focused":\{this\.focusedView=this\.getFocusedChat\(([\w$]+)\)\?\?this\.focusedView;break\}/.exec(content);
                if (focused) return replaceLiteral(content, focused[0],
                    focused[0].replace(';break}', ';if(this.focusedView?.kind==="panel")this.codexTabsLastPanel=this.focusedView.panel;break}'));
                const start = content.indexOf('setFocusedViewForWebview(');
                if (start < 0) return null;
                const end = findBraceSpanEnd(content, content.indexOf('{', start));
                const method = content.slice(start, end + 1);
                const assignment = /this\.focusedView=\{kind:"panel",panel:([\w$]+)\}/.exec(method);
                if (!assignment) return null;
                const next = replaceLiteral(method, assignment[0], `(this.codexTabsLastPanel=${assignment[1]},${assignment[0]})`);
                return content.slice(0, start) + next + content.slice(end + 1);
            },
        },
    ], report);
}

// The December build splits renderer changes from the stable native provider.
// Reuse the same host specs, without consulting renderer asset discovery.
function patchHost1201(assetsDir, extensionPath, ids, report) {
    patchHistoryNavigation(assetsDir, extensionPath, ids, report, true);
    patchPanelLifecycle(extensionPath, ids, report);
    patchTabTitles(assetsDir, extensionPath, ids, report, true);
    applyPatchGroup([{
        id: 'host-document-draft-archive', file: extensionPath,
        marker: '/*codex-tabs-draft-archive-v1*/', transform: patchDraftArchiveHost,
    }], report);
    patchScopedSelection(extensionPath, report);
}

// --- Main ---

function registeredCodexDir(onRegistered) {
    const extension = vscode && vscode.extensions.getExtension(CODEX_EXT_ID);
    return targets.findCodexExtDir(extension && extension.extensionPath, undefined, onRegistered);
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
            const files = rspackBuild.locate(codexDir, io);
            if (files) {
                patchHost1201(assetsDir, extensionPath, ids, report);
                require('./lib/questions').patchQuestions(applyPatchGroup, report, files, ids.ns);
                require('./lib/renderer-1201').patchRouting(applyPatchGroup, report, files, io);
                require('./lib/drafts-1201').patchDrafts(assetsDir, applyPatchGroup, report, io, files);
                return;
            }
            patchRouteHome(assetsDir, report);
            patchHistoryNavigation(assetsDir, extensionPath, ids, report);
            patchPanelLifecycle(extensionPath, ids, report);
            patchTabTitles(assetsDir, extensionPath, ids, report);
            if (report.codexVersion === '26.1123.92249') patchUiReadiness(assetsDir, extensionPath, ids, report);
            const composerFile = path.join(assetsDir, targets.findRouteAssetFile(assetsDir));
            const chatGptFile = path.join(assetsDir, targets.findRouteTableFile(assetsDir));
            if (!draftIdentity.retainedDraftLookupUsesComposerKey(fs.readFileSync(composerFile, 'utf8'),
                fs.readFileSync(chatGptFile, 'utf8'), path.basename(composerFile))) {
                throw new Error('Unsupported Codex retained draft key');
            }
            applyPatchGroup([
                {
                    id: 'renderer-composer-draft-key',
                    file: composerFile,
                    verify: text => draftIdentity.draftIdentityApplied(text, 'composer'),
                    transform: draftIdentity.patchComposerDraftIdentity,
                },
                {
                    id: 'renderer-chatgpt-home-draft-key',
                    file: chatGptFile,
                    verify: text => draftIdentity.draftIdentityApplied(text, 'chatgpt'),
                    transform: draftIdentity.patchChatGptHomeDraftIdentity,
                },
            ], report);
            applyPatchGroup([{
                id: 'host-document-draft-archive', file: extensionPath,
                marker: '/*codex-tabs-draft-archive-v1*/', transform: patchDraftArchiveHost,
            }, {
                id: 'renderer-owned-draft-limits', file: chatGptFile,
                marker: '/*codex-tabs-owned-draft-limits-v1*/', transform: patchDraftArchiveRenderer,
            }], report);
            patchScopedSelection(extensionPath, report);
        });
    } finally { fs = previous; }
}

function planPatches(codexDir = registeredCodexDir()) {
    if (!codexDir) throw new Error('Registered OpenAI Codex extension not found');
    codexDir = path.resolve(codexDir);
    if (nativeFs.existsSync(patchEngine.safePath(codexDir, '.codex-tabs/journal.json'))) throw new Error('Pending transaction requires recovery before dry-run');
    const fingerprint = patchEngine.assertFresh(loadedPatchFingerprint);
    const memory = patchEngine.snapshot();
    const codexVersion = targets.withSnapshot(memory.io, () => targets.readCodexVersion(codexDir));
    if (!codexVersion) throw new Error('Invalid Codex package manifest');
    const cached = patchEngine.fastReport(codexDir, codexVersion, fingerprint);
    if (cached) return cached;
    const inventory = patchEngine.assetInventory(codexDir);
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
    io.deferHostValidation = true;
    buildPatches(codexDir, io, report);
    try { patchEngine.validateJavaScript([...memory.writes].map(([file, after]) => ({ file, after }))); }
    catch (_) {
        // Retry with precise per-patch errors and optional-patch degradation.
        memory.writes.clear();
        for (const [file, original] of originals) memory.io.writeFileSync(file, original);
        report.skipped.length = 0;
        io.deferHostValidation = false;
        buildPatches(codexDir, io, report);
        patchEngine.validateJavaScript([...memory.writes].map(([file, after]) => ({ file, after })));
    }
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
    Object.defineProperty(report, 'plan', { value: { codexDir, originals, observations, inventory, directories: memory.directories, adoptLegacy, fingerprint, producerFingerprint: loadedPatchFingerprint, refreshCache: originals.size > 0 && report.skipped.length === 0 } });
    return report;
}

function patchCodex(codexDir = registeredCodexDir(), { dryRun = false, beforeWrite } = {}) {
    patchEngine.assertFresh(loadedPatchFingerprint);
    if (!codexDir) throw new Error('Registered OpenAI Codex extension not found');
    if (!dryRun) patchEngine.recoverPending(codexDir, { beforeWrite });
    const report = planPatches(codexDir);
    if (dryRun || report.fastPath || (!report.patched && !report.plan.adoptLegacy && !report.plan.refreshCache)) return report;
    return patchEngine.commitPlan(report.plan.codexDir, report, report.plan.originals, report.plan.observations, { beforeWrite });
}

// --- Activation ---

let patchedDir = null;      // install the last patch cycle ran against
let warnedDriftDir = null;  // install we already warned needs a reload
let cycleInFlight = null;
let patchedSignature = null;
let verifiedFiles = [];
let lifecycleGeneration = 0;
let registryGeneration = 0;
const pendingCycles = new Set();
const pendingWorkers = new Set();
let retryCount = 0;
let disposed = false;
let repatchTimer = null;
let workspaceTabs = null;
let prepareWorkspaceDocuments = null;
let draftCommands;
async function executeOpenPanel(uri, options) {
    const drafts = draftCommands;
    if (drafts) await drafts.opened(uri, options?.recoverDraft === true);
    try {
        const opened = await vscode.commands.executeCommand(OPEN_PANEL, uri, options);
        if (!opened && drafts) await drafts.closed(uri);
        return opened;
    } catch (error) {
        if (drafts) await drafts.closed(uri);
        throw error;
    }
}
async function runDraftCommand(action) {
    if (!draftCommands || !(await maybeRepatch())) return;
    const dir = registeredCodexDir();
    const pending = reloadRequired(dir, dir && targets.readCodexVersion(dir));
    if (pending) { await offerReload(pending.message, 'warning'); return; }
    if (await prepareWorkspaceDocuments()) await draftCommands[action]();
}
let panelSlots = createPanelSlots(executeOpenPanel);

function workspaceTabsSeed(context) {
    if (context.workspaceState.get(WORKSPACE_TABS_KEY) !== undefined || !context.storageUri?.fsPath) return undefined;
    try {
        return JSON.parse(nativeFs.readFileSync(path.join(context.storageUri.fsPath, 'codex-tabs-open-before-upgrade.json'), 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') console.error('[codex-tabs] cannot read pre-upgrade inventory:', error.message);
        return undefined;
    }
}

function offerReload(message, kind, extraChoice) {
    const generation = lifecycleGeneration;
    const show = kind === 'warning'
        ? vscode.window.showWarningMessage
        : vscode.window.showInformationMessage;
    const choices = extraChoice ? ['Reload', extraChoice] : ['Reload'];
    return show.call(vscode.window, message, ...choices).then((choice) => {
        if (choice === 'Reload' && !disposed && lifecycleGeneration === generation) {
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

function runPatchCycle(codexDir, { patched, skipped, codexVersion }) {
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
const assetWatchers = new Map();
let assetWatcherEpoch = 0;
function installationSignature(codexDir, files = verifiedFiles) {
    try {
        if (implementationMetadata() !== loadedImplementationMetadata) return null;
        let watch = assetWatchers.get(codexDir);
        const identity = ['webview/assets', 'out', '.codex-tabs'].map(relative => {
            try {
                const stat = nativeFs.lstatSync(path.join(codexDir, relative));
                if (stat.isSymbolicLink()) throw new Error('Symlink watch directory');
                return stat.dev + ':' + stat.ino;
            } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        }).join('|');
        if (watch && (watch.identity !== identity || watch.failed)) {
            for (const watcher of watch.watchers) watcher.close();
            assetWatchers.delete(codexDir);
            watch = null;
        }
        if (!watch) {
            watch = { generation: 0, epoch: ++assetWatcherEpoch, identity, watchers: [] };
            try {
                for (const relative of ['webview/assets', 'out', '.codex-tabs']) {
                    const dir = path.join(codexDir, relative);
                    if (!nativeFs.existsSync(dir)) continue;
                    const watcher = nativeFs.watch(dir, { persistent: false }, () => { watch.generation++; });
                    watcher.on('error', () => { watch.failed = true; watch.generation++; });
                    watch.watchers.push(watcher);
                }
            } catch (error) {
                for (const watcher of watch.watchers) watcher.close();
                throw error;
            }
            assetWatchers.set(codexDir, watch);
        }
        if (watch.failed) return null;
        return installationMetadata(codexDir, files) + '|' + watch.epoch + ':' + watch.generation;
    } catch (_) { return null; }
}

function startPatchWorker(codexDir, revalidate = false, runtimeGuard, readOnly = false) {
    return new Promise((resolve, reject) => {
        const { Worker } = require('node:worker_threads');
        const cancellation = new Int32Array(new SharedArrayBuffer(4));
        pendingWorkers.add(cancellation);
        let worker;
        try { worker = new Worker(path.join(__dirname, 'lib', 'patch-worker.js'), {
            workerData: { codexDir, fingerprint: loadedPatchFingerprint, revalidate, runtimeGuard, readOnly, cancellation: cancellation.buffer },
        });
        } catch (error) { pendingWorkers.delete(cancellation); reject(error); return; }
        let result;
        worker.on('message', message => { result = message; });
        worker.on('error', reject);
        worker.on('exit', code => {
            pendingWorkers.delete(cancellation);
            if (code !== 0) reject(new Error('Codex patch worker exited with code ' + code));
            else if (!result) reject(new Error('Codex patch worker returned no verification result'));
            else resolve(result);
        });
        // Do not terminate on deactivate: the worker may hold a transaction lock.
    });
}


function scheduleRetry() {
    if (disposed || retryCount >= 3 || repatchTimer) return;
    retryCount++;
    repatchTimer = setTimeout(() => {
        repatchTimer = null;
        void maybeRepatch();
    }, REPATCH_DEBOUNCE_MS);
}

function resumeWorkspaceRecovery() {
    if (disposed || !prepareWorkspaceDocuments) return;
    const generation = lifecycleGeneration;
    void prepareWorkspaceDocuments().then(prepared => {
        if (disposed || lifecycleGeneration !== generation) return;
        if (prepared) return workspaceTabs?.retryRestore();
        if (!prepared) scheduleRetry();
    }).catch(error => {
        if (disposed || lifecycleGeneration !== generation) return;
        console.error('[codex-tabs] workspace registration:', error);
        scheduleRetry();
    });
}

function maybeRepatch() {
    if (disposed) return Promise.resolve(false);
    if (cycleInFlight) return cycleInFlight;
    let runtimeGuard;
    let readOnly = false;
    let selectionError;
    const codexDir = registeredCodexDir(selected => {
        if (!selected) { readOnly = true; return; }
        try { runtimeGuard = require('./lib/registry').runtimeGuard(selected, __dirname, loadedPatchFingerprint); }
        catch (error) { selectionError = error; }
    });
    const signature = codexDir && installationSignature(codexDir);
    if (!selectionError && codexDir && signature && codexDir === patchedDir && signature === patchedSignature) {
        resumeWorkspaceRecovery();
        return Promise.resolve(true);
    }
    const generation = lifecycleGeneration;
    const registry = registryGeneration;
    const current = () => !disposed && lifecycleGeneration === generation;
    let cancel;
    const cycle = (async () => {
        try {
            if (!codexDir) throw new Error('Registered OpenAI Codex extension not found');
            if (selectionError) throw selectionError;
            if (implementationMetadata() !== loadedImplementationMetadata) throw new Error('Codex Tabs implementation changed on disk; reload the extension before patching');
            for (let attempt = 0; attempt < 2; attempt++) {
                installationSignature(codexDir);
                const watch = assetWatchers.get(codexDir);
                const watchGeneration = watch?.generation;
                const result = await Promise.race([startPatchWorker(codexDir, attempt > 0, runtimeGuard, readOnly), new Promise(resolve => {
                    cancel = () => resolve(null);
                    pendingCycles.add(cancel);
                })]);
                pendingCycles.delete(cancel);
                // Watch notifications are asynchronous. Drain queued events
                // before accepting the worker's receipt for this activation.
                await new Promise(resolve => require('node:timers').setImmediate(resolve));
                if (!current()) return false;
                if (registryGeneration !== registry || registeredCodexDir() !== codexDir || result.unsettled) {
                    scheduleRetry();
                    return false;
                }
                if (attempt === 0) runPatchCycle(codexDir, result.report);
                const receipt = result.signature;
                const after = installationSignature(codexDir, result.files);
                const activeWatch = assetWatchers.get(codexDir);
                if (receipt && after && activeWatch === watch && activeWatch.generation === watchGeneration &&
                    installationMetadata(codexDir, result.files) === receipt) {
                    verifiedFiles = result.files;
                    patchedDir = codexDir;
                    patchedSignature = result.cacheable === false ? null : after;
                    retryCount = 0;
                    return true;
                }
                // Own transaction writes also notify the watchers. Revalidate
                // once inside the original gate so an early hotkey still opens.
                patchedSignature = null;
            }
            scheduleRetry();
            return false;
        } catch (error) {
            if (!current()) return false;
            console.error('[codex-new-tab] patch failed:', error.message);
            vscode.window.showErrorMessage('Codex tab patch failed: ' + error.message);
            patchedSignature = null;
            scheduleRetry();
            return false;
        }
    })().finally(() => {
        pendingCycles.delete(cancel);
        if (cycleInFlight === cycle) cycleInFlight = null;
    });
    cycleInFlight = cycle;
    void cycle.then(success => {
        if (success && current()) resumeWorkspaceRecovery();
    });
    return cycle;
}

function activate(context) {
    lifecycleGeneration++;
    for (const cancel of pendingCycles) cancel();
    for (const cancellation of pendingWorkers) Atomics.store(cancellation, 0, 1);
    cycleInFlight = null;
    patchedSignature = null;
    disposed = false;
    const generation = lifecycleGeneration;
    const current = () => !disposed && lifecycleGeneration === generation;
    if (context.workspaceState && vscode.window.tabGroups) {
        workspaceTabs?.dispose();
        panelSlots = createPanelSlots(executeOpenPanel);
        draftCommands = createDraftCommands(vscode, context, panelSlots.open);
        const initialState = workspaceTabsSeed(context);
        const savedEntries = validEntries(vscode, context.workspaceState.get(WORKSPACE_TABS_KEY) ?? initialState);
        let registration;
        let registeredSignature;
        prepareWorkspaceDocuments = () => {
            if (!current()) return Promise.resolve(false);
            if (registration) return registration;
            const dir = registeredCodexDir();
            if (reloadRequired(dir, dir && targets.readCodexVersion(dir))) return Promise.resolve(false);
            const bindings = new Map(savedEntries.filter(entry => !entry.slot && isOwnedUri(vscode.Uri.parse(entry.uri)))
                .map(entry => [entry.uri, {uri:entry.uri}]));
            for (const [type, uri] of panelSlots.slotTypes) {
                if (!isOwnedUri(vscode.Uri.parse(uri))) continue;
                bindings.set(type, {uri, slot:Number(type.slice((PANEL_PREFIX + 'slot-').length))});
            }

            const signature = JSON.stringify([...bindings.values()]);
            if (signature === registeredSignature) return Promise.resolve(true);
            const documents = [...bindings.values()];
            registration = draftCommands.configure(documents.map(entry => vscode.Uri.parse(entry.uri)))
                .then(() => current() && (!documents.length || vscode.commands.executeCommand('codexTabs.registerDocuments', documents)))
                .then(result => { if (current() && result === true) registeredSignature = signature; return current() && result === true; })
                .finally(() => { registration = undefined; });
            return registration;
        };
        let resolveModel;
        const modelReady = vscode.window.tabGroups.all.length ? Promise.resolve(true) : new Promise(resolve => { resolveModel = resolve; });
        if (resolveModel) {
            const modelListener = vscode.window.tabGroups.onDidChangeTabGroups(() => {
                if (!vscode.window.tabGroups.all.length) return;
                resolveModel(true);
                modelListener.dispose();
            });
            context.subscriptions.push(modelListener, {dispose() { resolveModel(false); }});
        }
        workspaceTabs = createWorkspaceTabs(vscode, context.workspaceState, {
            initialState,
            slotTypes: panelSlots.slotTypes,
            openPanel: panelSlots.open,
            releaseSlot: panelSlots.release,
            revealPanel: (uri, options) => vscode.commands.executeCommand('codexTabs.revealDocument', uri, options),
            onClosed: uri => draftCommands?.closed(uri),
            confirmClosed: uris => vscode.commands.executeCommand('codexTabs.confirmClosed', uris),
            async beforeRestore() {
                if (!(await maybeRepatch())) return false;
                if (!current()) return false;
                if (!(await prepareWorkspaceDocuments())) return false;
                // Register serializers first: native revival may itself cause
                // the first complete tab model to arrive.
                return await modelReady && current();
            },
        });
        context.subscriptions.push(workspaceTabs);
    }
    context.subscriptions.push(
        vscode.commands.registerCommand('codexNewTab.home', openCodexTab),
        vscode.commands.registerCommand('codexNewTab.reopenDraft', () => runDraftCommand('reopen')),
        vscode.commands.registerCommand('codexNewTab.deleteDraft', () => runDraftCommand('remove')),
        vscode.commands.registerCommand('codexNewTab.addToThread', addToThreadKeepExplorer),
    );

    const scheduleRepatch = () => {
        if (!current()) return;
        registryGeneration++;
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
            if (!current()) return;
            disposed = true;
            for (const cancel of pendingCycles) cancel();
            for (const cancellation of pendingWorkers) Atomics.store(cancellation, 0, 1);
            if (repatchTimer) clearTimeout(repatchTimer);
            repatchTimer = null;
        }),
    );

    void maybeRepatch();
}

function deactivate() {
    lifecycleGeneration++;
    for (const cancel of pendingCycles) cancel();
    for (const cancellation of pendingWorkers) Atomics.store(cancellation, 0, 1);
    cycleInFlight = null;
    patchedSignature = null;
    disposed = true;
    for (const watch of assetWatchers.values()) for (const watcher of watch.watchers) watcher.close();
    assetWatchers.clear();
    const pending = workspaceTabs?.dispose();
    workspaceTabs = null;
    prepareWorkspaceDocuments = null;
    draftCommands = null;
    if (repatchTimer) clearTimeout(repatchTimer);
    repatchTimer = null;
    return pending;
}

module.exports = { activate, deactivate, planPatches, patchCodex, patchHost1201 };
