'use strict';

const createProbe = require('./ui-readiness-probe');

// Embedded verbatim in the native provider. No dependency is loaded on an unarmed
// fixture/provider without a real extensionUri; no synchronous runtime file I/O.
function createReadinessHost(provider, dependencies) {
    let claim;
    let claimedExpiry = 0;
    const counts = { 'native-panel': 0, 'editor-tab': 0 };
    const reserved = { 'native-panel': 0, 'editor-tab': 0 };
    const views = new WeakMap();
    const now = dependencies?.now || Date.now;
    const log = dependencies?.log || ((value) => console.info('[codex-tabs ui-readiness]', value));
    const milestones = new Set([
        'renderer-start', 'history-list-visible', 'composer-enabled', 'model-control-enabled', 'model-choices-available',
        'history-list-already-present', 'composer-already-present', 'model-control-already-present', 'model-choices-already-present',
        'history-messages-visible', 'stopped',
    ]);

    async function consume() {
        try {
            const root = provider.extensionUri?.fsPath;
            if (typeof root !== 'string' || !root) return false;
            const io = dependencies?.io || require('node:fs').promises;
            const path = dependencies?.path || require('node:path');
            if (!path.isAbsolute(root) || await io.realpath(root) !== root) return false;
            const dir = path.join(root, '.codex-tabs');
            const directory = await io.lstat(dir);
            if (!directory.isDirectory() || directory.isSymbolicLink()
                || directory.uid !== process.getuid?.() || (directory.mode & 0o022) !== 0) return false;
            const flag = path.join(dir, 'ui-readiness.arm');
            const stat = await io.lstat(flag);
            const age = now() - stat.mtimeMs;
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 0 || age < 0 || age > 86400000
                || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return false;
            await io.unlink(flag);
            return stat.mtimeMs + 86400000;
        } catch { return false; }
    }

    function prepare() {
        return claim ??= consume().then(expiry => { claimedExpiry = expiry || 0; });
    }

    function meta(view, role, started) {
        const expiresAt = claimedExpiry;
        if (!expiresAt || now() >= expiresAt) return '';
        const panel = role === 'panel' ? provider.findPanelByWebview(view) : null;
        const surface = role === 'sidebar' ? 'native-panel'
            : panel && provider.editorPanels.get(panel)?.codexTabsDocumentId ? 'editor-tab' : null;
        if (!surface || !view || typeof view !== 'object') return '';
        if (reserved[surface] >= 2 || views.has(view)) return '';
        const ordinal = ++reserved[surface];
        views.set(view, { surface, ordinal: 0, started, expiresAt, received: 0, last: 0, seen: new Set() });
        const deadline = Math.floor(Math.min(now() + 120000, expiresAt));
        return '<meta name="codex-tabs-ui-readiness" content="' + surface + ':' + ordinal + ':' + deadline + '">';
    }

    function receive(view, event) {
        const state = views.get(view);
        if (!state || now() >= state.expiresAt || now() - state.started > 180000 || state.received >= 32) return;
        if (!event || Object.keys(event).some(key => !['type', 'milestone', 'elapsedMs', 'sequence', 'documentAgeMs', 'rendererHeapBytes'].includes(key))
            || event.type !== 'codex-tabs-ui-readiness' || !milestones.has(event.milestone)
            || !Number.isInteger(event.sequence) || event.sequence !== state.last + 1
            || !Number.isFinite(event.elapsedMs) || event.elapsedMs < 0 || event.elapsedMs > 180000) return;
        if (event.documentAgeMs !== undefined && (event.milestone !== 'renderer-start'
            || !Number.isFinite(event.documentAgeMs) || event.documentAgeMs < 0 || event.documentAgeMs > 86400000)) return;
        const memoryMark = ['renderer-start', 'stopped'].includes(event.milestone);
        if (event.rendererHeapBytes !== undefined && (!memoryMark || (event.rendererHeapBytes !== null
            && (!Number.isSafeInteger(event.rendererHeapBytes) || event.rendererHeapBytes < 0)))) return;
        if (!state.ordinal) {
            if (event.milestone !== 'renderer-start' || counts[state.surface] >= 2) return;
            state.ordinal = ++counts[state.surface];
        }
        if (event.milestone !== 'history-messages-visible' && state.seen.has(event.milestone)) return;
        state.seen.add(event.milestone);
        state.received++;
        state.last = event.sequence;
        const value = {
            hostScope: 'initialize-to-receipt',
            rendererScope: event.milestone === 'history-messages-visible' ? 'history-click-to-message' : 'route-effect-to-observation',
            surface: state.surface,
            observation: state.ordinal === 1 ? 'first' : 'repeat', milestone: event.milestone,
            sequence: event.sequence, rendererElapsedMs: event.elapsedMs, hostElapsedMs: now() - state.started,
        };
        if (event.documentAgeMs !== undefined) value.documentAgeMs = event.documentAgeMs;
        if (memoryMark) {
            const memory = (dependencies?.memory || (() => process.memoryUsage()))();
            value.hostHeapUsedBytes = memory.heapUsed;
            value.hostRssBytes = memory.rss;
            value.rendererHeapBytes = event.rendererHeapBytes ?? null;
            value.memoryScope = 'shared-host-process/shared-renderer-isolate';
        }
        try { log(value); } catch { /* Diagnostics must not interrupt native message handling. */ }
        if (event.milestone === 'stopped') views.delete(view);
    }
    return { prepare, meta, receive };
}

function hostMethods(namespace) {
    const output = namespace ? `,{log:value=>{
        if(!this.codexTabsUiPerformanceOutput){
            this.codexTabsUiPerformanceOutput=${namespace}.window.createOutputChannel('Codex Tabs Performance',{log:true});
            this.subscriptions.push(this.codexTabsUiPerformanceOutput);
        }
        this.codexTabsUiPerformanceOutput.info(JSON.stringify(value));
    }}` : '';

    return `codexTabsUiReadinessPrepare() {
        this.codexTabsUiReadiness ??= (${createReadinessHost.toString()})(this${output});
        void this.codexTabsUiReadiness.prepare();
    }
    codexTabsUiReadinessMeta(view, role, started) {
        return this.codexTabsUiReadiness?.meta(view, role, started) ?? '';
    }
    codexTabsUiReadinessMessage(view, event) { this.codexTabsUiReadiness?.receive(view, event); }`;
}

function patchHost(content, findBraceSpanEnd, namespace) {
    const head = /async initializeWebview\(([\w$]+),([\w$]+),[^)]*\)\{/.exec(content);
    if (!head) return null;
    const end = findBraceSpanEnd(content, head.index + head[0].length - 1);
    if (end < 0) return null;
    let method = content.slice(head.index, end + 1);
    const [view, role] = head.slice(1);
    const html = `this.webviewMetaTags(${view})`;
    if (method.includes(html)) {
        method = method.replace(head[0], head[0] + 'const __codexTabsUiStarted=Date.now();');
        method = method.replace(html, html + `+this.codexTabsUiReadinessMeta(${view},${role},__codexTabsUiStarted)`);
    }
    const result = content.slice(0, head.index) + hostMethods(namespace) + method + content.slice(end + 1);
    const constructor = /constructor\(([\w$]+),[^)]*\)\{this\.extensionUri=\1;this\.codexMcpConnection=/g;
    const matches = [...result.matchAll(constructor)];
    if (matches.length !== 1) return null;
    return result.replace(matches[0][0], matches[0][0].replace('this.codexMcpConnection=', 'this.codexTabsUiReadinessPrepare();this.codexMcpConnection='));
}

function rendererBootstrap(dispatch) {
    return `function __codexTabsUiReadinessV1(dispatch) {
        const meta=document.querySelector('meta[name="codex-tabs-ui-readiness"]');
        if(!meta || document.__codexTabsUiReadinessStarted)return;
        const match=/^(native-panel|editor-tab):([12]):([0-9]{13})$/.exec(meta.content);
        if(!match || Number(match[3])<=Date.now() || Number(match[3])-Date.now()>120000)return;
        if(document.visibilityState!=='visible'){
            if(document.__codexTabsUiReadinessPending)return;
            document.__codexTabsUiReadinessPending=true;
            const deadline=Number(match[3]);
            const cleanup=()=>{document.removeEventListener('visibilitychange',show);clearTimeout(timer);};
            const show=()=>{if(document.visibilityState==='visible'){cleanup();document.__codexTabsUiReadinessPending=false;
                if(deadline>Date.now())__codexTabsUiReadinessV1(dispatch);}};
            const timer=setTimeout(()=>{cleanup();document.__codexTabsUiReadinessStarted=true;},deadline-Date.now());
            document.addEventListener('visibilitychange',show);
            return;
        }
        document.__codexTabsUiReadinessStarted=true;
        let sequence=0, started=false, completed=0;
        const seen=new Set();
        const send=(milestone,elapsedMs,documentAgeMs,rendererHeapBytes)=>{
            if(sequence>=32 || (sequence>=31 && milestone!=='stopped'))return;
            const value={milestone,elapsedMs,sequence:++sequence};
            if(documentAgeMs!==undefined)value.documentAgeMs=documentAgeMs;
            if(rendererHeapBytes!==undefined)value.rendererHeapBytes=rendererHeapBytes;
            dispatch.dispatchMessage('codex-tabs-ui-readiness',value);
        };
        const names={historyListVisible:'history-list',composerEnabled:'composer',modelControlEnabled:'model-control',modelChoicesAvailable:'model-choices'};
        try {
            (${createProbe.toString()})(globalThis,{
                surface:match[1],scenario:match[2]==='1'?'cold':'warm',scenarioSource:'surface-view-order',boundary:'renderer-route-effect',durationMs:Number(match[3])-Date.now()
            },report=>{
                if(!started){started=true;send('renderer-start',0,report.documentAgeAtStartMs,report.rendererHeapBytes);}
                for(const [key,value] of Object.entries(report.marks))if(!seen.has(key)){
                    seen.add(key);
                    const ready={historyListVisible:'visible',composerEnabled:'enabled',modelControlEnabled:'enabled',modelChoicesAvailable:'available'};
                    send(names[key]+(value.alreadyPresentAtStart?'-already-present':'-'+ready[key]),value.observedAfterMs);
                }
                const selections=report.selections.filter(value=>value.status==='fresh-message-visible');
                for(;completed<selections.length;completed++)send('history-messages-visible',selections[completed].messagesVisibleAfterMs);
                if(report.stopReason)send('stopped',report.durationMs,undefined,report.rendererHeapBytes);
            });
        } catch { send('stopped',0); }
    }
    `;
}

function patchRenderer(content, dispatch) {
    const anchor = `${dispatch}.dispatchMessage(\`codex-tabs-route-changed\`,{path,__codexTabsRouteBridgeV3:true});`;
    if (!content.includes(anchor)) return null;
    return content.replace(anchor, `__codexTabsUiReadinessV1(${dispatch});` + anchor) + '\n' + rendererBootstrap();
}

module.exports = { createReadinessHost, patchHost, patchRenderer };
