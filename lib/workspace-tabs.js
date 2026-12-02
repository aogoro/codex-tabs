'use strict';

const WORKSPACE_TABS_KEY = 'codex-tabs.workspace.v1';
const CUSTOM_EDITOR = 'chatgpt.conversationEditor';
const CLOSE_DELAY_MS = 1500;
const PANEL_PREFIX = 'codex-tabs.document.';
const OPEN_PANEL = 'codexTabs.openDocument';
const stateQueues = new WeakMap();

function isOwnedUri(uri) {
    return uri?.scheme === 'openai-codex' && uri.authority === 'route'
        && uri.path === '/Codex' && !!new URLSearchParams(uri.query).get('codexOpen');
}

function isNativeNew(uri) {
    return uri?.scheme === 'openai-codex' && uri.authority === 'route'
        && uri.path === '/extension/panel/new' && !uri.query && !uri.fragment;
}

// Cursor exposes the workbench prefix on TabInputWebview. The native provider
// uses the very same document key for the route before and after the upgrade.
function tabUri(vscode, tab) {
    const input = tab.input;
    if (input?.uri) return input.uri;
    const type = input?.viewType?.replace(/^mainThreadWebview-/, '');
    if (!type?.startsWith(PANEL_PREFIX)) return;
    try {
        const uri = vscode.Uri.parse(decodeURIComponent(type.slice(PANEL_PREFIX.length)));
        if (isOwnedUri(uri) || isNativeNew(uri)) return uri;
    } catch { /* An unrelated or invalid view type is not a Codex tab. */ }
}

async function importHomeUri(workspaceState, source) {
    const key = 'codex-tabs.native-new-id.v1';
    let id = workspaceState.get(key);
    if (!id) {
        id = require('node:crypto').randomUUID();
        await workspaceState.update(key, id);
    }
    return source.with({path: '/Codex', query: 'codexOpen=import-' + id});
}

function validEntries(vscode, value) {
    if (value?.version !== 1 || !Array.isArray(value.tabs)) return [];
    return value.tabs.filter(entry => {
        if (typeof entry?.uri !== 'string' || !Number.isSafeInteger(entry.viewColumn)
            || entry.viewColumn < 1) return false;
        try {
            const uri = vscode.Uri.parse(entry.uri);
            return isOwnedUri(uri) || isNativeNew(uri);
        } catch { return false; }
    }).map(entry => ({ uri: entry.uri, viewColumn: entry.viewColumn }));
}

function snapshot(vscode) {
    const tabs = [];
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            const uri = tabUri(vscode, tab);
            if ((isOwnedUri(uri) || isNativeNew(uri)) && (!tab.input.uri || !tab.input.viewType || tab.input.viewType === CUSTOM_EDITOR)) {
                tabs.push({ uri: uri.toString(), viewColumn: group.viewColumn });
            }
        }
    }
    return tabs;
}

function presentUris(vscode) {
    return new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs)
        .map(tab => tabUri(vscode, tab)?.toString()));
}

// Missing tabs are retained until an explicit close event settles. In particular,
// an empty startup snapshot must never replace the previous process's inventory.
function createWorkspaceTabs(vscode, workspaceState, options = {}) {
    const onError = options.onError || (error => console.error('[codex-tabs] workspace restore:', error));
    const closeDelayMs = options.closeDelayMs ?? CLOSE_DELAY_MS;
    const saved = stateQueues.get(workspaceState)?.value ?? workspaceState.get(WORKSPACE_TABS_KEY);
    const inventory = new Map(validEntries(vscode, saved === undefined ? options.initialState : saved)
        .map(entry => [entry.uri, entry]));
    const closing = new Set();
    const replacements = new Map();
    const subscriptions = [];
    let disposed = false;
    let closeTimer;
    let writes = Promise.resolve();

    function persist() {
        const value = { version: 1, tabs: [...inventory.values()] };
        const signature = JSON.stringify(value);
        const previous = stateQueues.get(workspaceState);
        if (previous?.signature === signature && previous.status !== 'failed') {
            writes = previous.writes;
            return writes;
        }
        const queued = { value, signature, status: 'pending' };
        writes = (previous?.writes ?? writes).then(async () => {
            await workspaceState.update(WORKSPACE_TABS_KEY, value);
            queued.status = 'saved';
        }).catch(error => { queued.status = 'failed'; onError(error); });
        queued.writes = writes;
        stateQueues.set(workspaceState, queued);
        return writes;
    }

    function capture() {
        if (disposed) return writes;
        for (const entry of snapshot(vscode)) {
            inventory.set(entry.uri, entry);
            closing.delete(entry.uri);
        }
        return persist();
    }

    function flush() {
        clearTimeout(closeTimer);
        closeTimer = undefined;
        if (disposed) return writes;
        const present = presentUris(vscode);
        for (const uri of closing) if (!present.has(uri)) inventory.delete(uri);
        closing.clear();
        return capture();
    }

    function changed(event) {
        if (disposed) return;
        for (const tab of event.closed || []) {
            const uri = tabUri(vscode, tab);
            if (isOwnedUri(uri) || isNativeNew(uri)) closing.add(uri.toString());
        }
        void capture();
        if (replacements.size) void finishReplacements().catch(onError);
        if (closing.size) {
            clearTimeout(closeTimer);
            closeTimer = setTimeout(flush, closeDelayMs);
        }
    }

    function legacyTab(key) {
        return vscode.window.tabGroups.all.flatMap(group => group.tabs)
            .find(tab => tab.input?.viewType === CUSTOM_EDITOR && tab.input.uri?.toString() === key && !tab.isDirty);
    }

    async function finishReplacements() {
        for (const [source, { legacy, target }] of replacements) {
            if (disposed || legacyTab(source) !== legacy) { replacements.delete(source); continue; }
            const visible = vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
                !tab.input?.uri && tabUri(vscode, tab)?.toString() === target));
            if (!visible) continue;
            replacements.delete(source);
            await vscode.window.tabGroups.close(legacy, true);
            if (source !== target && !presentUris(vscode).has(source)) {
                inventory.delete(source);
                await capture();
            }
        }
    }

    async function restore() {
        await writes;
        const entries = [...inventory.values()].sort((a, b) => a.viewColumn - b.viewColumn);
        const present = presentUris(vscode);
        if (!entries.some(entry => !present.has(entry.uri) || legacyTab(entry.uri))) return;
        try {
            if (options.beforeRestore && !(await options.beforeRestore())) return;
        } catch (error) { onError(error); return; }
        for (const entry of entries) {
            if (disposed) break;
            if (!inventory.has(entry.uri) || closing.has(entry.uri)) continue;
            const legacy = legacyTab(entry.uri);
            if (!legacy && presentUris(vscode).has(entry.uri)) continue;
            try {
                const source = vscode.Uri.parse(entry.uri);
                const importing = isNativeNew(source);
                const target = importing ? await importHomeUri(workspaceState, source) : source;
                if (disposed || closing.has(entry.uri)) continue;
                const opened = await vscode.commands.executeCommand(OPEN_PANEL, target, {
                    importNativeNew: importing,
                    viewColumn: entry.viewColumn, preserveFocus: !legacy?.isActive || !legacy.group?.isActive,
                });
                if (legacy && opened === true) {
                    replacements.set(entry.uri, { legacy, target: target.toString() });
                    await finishReplacements();
                } else if (importing && opened === true && !presentUris(vscode).has(entry.uri)) {
                    inventory.delete(entry.uri);
                }
            } catch (error) { onError(error); }
        }
        if (!disposed) await capture();
    }

    // Subscribe before the first write/await so a user closing a restored tab
    // while another panel is opening cannot bring it back later in the loop.
    subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(changed));
    if (vscode.window.tabGroups.onDidChangeTabGroups) {
        subscriptions.push(vscode.window.tabGroups.onDidChangeTabGroups(() => { void capture(); }));
    }
    void capture();
    const ready = restore();
    return {
        ready, capture, flush,
        dispose() {
            disposed = true;
            clearTimeout(closeTimer);
            for (const subscription of subscriptions) subscription.dispose();
            return writes;
        },
    };
}

module.exports = { createWorkspaceTabs, WORKSPACE_TABS_KEY, isOwnedUri, validEntries, OPEN_PANEL, PANEL_PREFIX };
