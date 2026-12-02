'use strict';

const WORKSPACE_TABS_KEY = 'codex-tabs.workspace.v1';
const CUSTOM_EDITOR = 'chatgpt.conversationEditor';
const CLOSE_DELAY_MS = 1500;
const stateQueues = new WeakMap();

function isOwnedUri(uri) {
    return uri?.scheme === 'openai-codex' && uri.authority === 'route'
        && uri.path === '/Codex' && !!new URLSearchParams(uri.query).get('codexOpen');
}

function validEntries(vscode, value) {
    if (value?.version !== 1 || !Array.isArray(value.tabs)) return [];
    return value.tabs.filter(entry => {
        if (typeof entry?.uri !== 'string' || !Number.isInteger(entry.viewColumn)
            || entry.viewColumn < 1 || entry.viewColumn > 9) return false;
        try { return isOwnedUri(vscode.Uri.parse(entry.uri)); }
        catch { return false; }
    }).map(entry => ({ uri: entry.uri, viewColumn: entry.viewColumn }));
}

function snapshot(vscode) {
    const tabs = [];
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            if (isOwnedUri(tab.input?.uri) && (!tab.input.viewType || tab.input.viewType === CUSTOM_EDITOR)) {
                tabs.push({ uri: tab.input.uri.toString(), viewColumn: group.viewColumn });
            }
        }
    }
    return tabs;
}

function presentUris(vscode) {
    return new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs)
        .map(tab => tab.input?.uri?.toString()));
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
            if (isOwnedUri(tab.input?.uri)) closing.add(tab.input.uri.toString());
        }
        void capture();
        if (closing.size) {
            clearTimeout(closeTimer);
            closeTimer = setTimeout(flush, closeDelayMs);
        }
    }

    async function restore() {
        await writes;
        const entries = [...inventory.values()].sort((a, b) => a.viewColumn - b.viewColumn);
        if (!entries.some(entry => !presentUris(vscode).has(entry.uri))) return;
        try {
            if (options.beforeRestore && !(await options.beforeRestore())) return;
        } catch (error) { onError(error); return; }
        for (const entry of entries) {
            if (disposed) break;
            if (!inventory.has(entry.uri) || closing.has(entry.uri) || presentUris(vscode).has(entry.uri)) continue;
            try {
                await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.parse(entry.uri), CUSTOM_EDITOR, {
                    viewColumn: entry.viewColumn, preview: false, preserveFocus: true,
                });
            } catch (error) { onError(error); }
        }
        if (!disposed) await capture();
    }

    // Subscribe before the first write/await so a user closing a restored tab
    // while another openWith is pending cannot bring it back later in the loop.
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

module.exports = { createWorkspaceTabs, WORKSPACE_TABS_KEY, isOwnedUri, validEntries };
