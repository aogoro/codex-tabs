'use strict';

const fs = require('node:fs');
const path = require('node:path');
const targets = require('../lib/targets');
const rspackBuild = require('../lib/bundles-1201');
const { draftIdentityApplied, retainedDraftLookupUsesComposerKey } = require('../lib/draft-identity');
const { snapshot } = require('../lib/patch-engine');

function locateBundles(dir) {
    const rspack = rspackBuild.locate(dir);
    if (rspack) return rspack;
    const assets = path.join(dir, 'webview', 'assets');
    const { io } = snapshot();
    return targets.withSnapshot(io, () => {
        const route = targets.findRouteAssetFile(assets);
        const names = {
            route,
            table: targets.findRouteTableFile(assets),
            predicate: targets.findHomePredicateFile(assets, route),
            navigate: targets.findNavigateFile(assets),
        };
        const title = targets.findFileByPrefix(assets, 'document-title-', '.js');
        names.title = title;
        const files = { host: path.join(dir, 'out', 'extension.js') };
        for (const [key, name] of Object.entries(names)) {
            if (!name) throw new Error('Missing Codex bundle: ' + key);
            files[key] = path.join(assets, name);
        }
        return files;
    });
}

function checkBundles(files, wrapperPath) {
    const read = file => fs.readFileSync(file, 'utf8');
    const host = read(files.host);
    const route = read(files.route);
    const table = read(files.table);
    const history = host.split('case"navigate-in-current-editor-tab":')[1]?.split('case"navigate-in-new-editor-tab":')[0] || '';
    const wrapper = read(wrapperPath);
    const version = targets.readCodexVersion(path.dirname(path.dirname(files.host)));
    const probeSupported = version === '26.1123.92249';
    const rspack = Boolean(files.draftChat);
    const routing = rspack ? require('../lib/renderer-1201').checkRouting(files) : null;
    if (files.questionState) routing.unansweredQuestions = [files.questionState, files.questionSelector, files.questionComposer, files.host]
        .every(file => file && read(file).includes(require('../lib/questions').marker)) && host.includes('case"codex-tabs-questions":');
    const drafts = rspack ? require('../lib/drafts-1201').checkDrafts(files) : null;
    const command = wrapper.slice(wrapper.indexOf('async function openCodexTab('), wrapper.indexOf('async function addToThread'));
    return {
        separateHomeDocuments: wrapper.includes("Uri.file('/Codex')") && wrapper.includes('codexOpen=')
            && wrapper.includes("executeCommand(OPEN_PANEL,") && command.includes("panelSlots.open(") && command.includes('makeCodexNewTabUri()'),
        reusablePanels: command.includes('panelSlots.open(') && host.includes('this.codexTabsPanelTypes')
            && host.includes('codex-tabs-bootstrap-mounted'),
        restoredEditorLayout: host.includes('registerCommand("codexTabs.registerDocuments",')
            && host.includes('window.registerWebviewPanelSerializer(type,')
            && host.includes('deserializeWebviewPanel: async panel')
            && host.includes('const panel = revivedPanel ??'),
        archivedDrafts: host.includes('/*codex-tabs-draft-archive-v1*/')
            && host.includes('registerCommand("codexTabs.drafts",')
            && host.includes('codexTabsManageDrafts(options')
            && host.includes('archive.update(before,')
            && host.includes('state:archive.snapshot(') && host.includes('value:archive.decorate(')
            && (drafts?.archivedDrafts ?? table.includes('/*codex-tabs-owned-draft-limits-v1*/')),
        documentDrafts: host.includes('<meta name="codex-tabs-draft-identity"')
            && (drafts?.documentDrafts ?? (draftIdentityApplied(route, 'composer') && draftIdentityApplied(table, 'chatgpt')
            && retainedDraftLookupUsesComposerKey(route, table, path.basename(files.route)))),
        dynamicPanelLabels: host.includes('registerCommand("codexTabs.openDocument",') && host.includes('window.createWebviewPanel(type, "Codex"') && host.includes('panel.iconPath = {id:"codex-tabs-title-only"}'),
        ...(files.questionState ? { unansweredQuestions: routing.unansweredQuestions } : {}),
        homeRoute: routing?.homeRoute ?? targets.routeHomeKindApplied(route, read(files.predicate), path.dirname(files.route)),
        homeRouteTable: routing?.homeRouteTable ?? table.includes('path:`/Codex`'),
        historyDispatch: routing?.historyDispatch ?? /\.dispatchMessage\(`navigate-in-current-editor-tab`/.test(read(files.navigate)),
        historyInSourcePanel: history.includes('findPanelByWebview') && history.includes('sendMessageToPanel') && history.includes('codexTabsSetRoute'),
        uiReadiness: !probeSupported || host.includes('codexTabsUiReadinessMeta(view, role, started)')
            && /this\.webviewMetaTags\(([\w$]+)\)\+this\.codexTabsUiReadinessMeta\(\1,/.test(host)
            && host.includes('this.codexTabsUiReadinessPrepare();this.codexMcpConnection=')
            && host.includes('case"codex-tabs-ui-readiness":')
            && route.includes('function __codexTabsUiReadinessV1(')
            && /__codexTabsUiReadinessV1\([\w$]+\);[\w$]+\.dispatchMessage\(`codex-tabs-route-changed`/.test(route),
        routeBridge: routing?.routeBridge ?? (route.includes('__codexTabsRouteBridgeV3') && route.includes('dispatchMessage(`codex-tabs-route-changed`')),
        restoredRoute: host.includes('codexTabsKey:__tabsKey') && host.includes('codexTabsSetRoute('),
        renderedTitle: (routing?.renderedTitle ?? (read(files.title).includes('function __codexTabsUseTitleRoute()')
            && route.includes('document.__codexTabsDocumentTitle'))) && host.includes('case"codex-tabs-rendered-title":'),
        titleNotification: host.includes('this.codexTabsNameUpdated(') && host.includes('"thread/name/updated"'),
        scopedSelection: targets.tracksFocusedPanel(host) && host.includes('.sendMessageToPanel(__codexTabsScopedSelection,{type:"add-context-file"'),
        panelIcon: targets.panelIconOnResolve(host) && targets.panelIconOnCreate(host),
        titleIconDeduplicated: targets.titleIconDedupApplied(host),
        closedPanelCleanup: host.includes('const __codexTabsClosingView=this.getWebviewForPanel(')
            && host.includes('codexTabsOnViewDispose(event, cleanup, ...listeners)'),
        homeFollower: targets.homeFollowerIsolated(host),
        nativeSession: targets.hostAppViewIntact(host),
        nativeLogos: !host.includes('/^\\/aip\\/connectors\\/[^/]+\\/logo\\?/.test('),
    };
}

module.exports = { locateBundles, checkBundles };
