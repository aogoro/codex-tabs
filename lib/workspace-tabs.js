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
function tabUri(vscode, tab, slotTypes) {
    const input = tab.input;
    if (input?.uri) return input.uri;
    const type = input?.viewType?.replace(/^mainThreadWebview-/, '');
    if (!type?.startsWith(PANEL_PREFIX)) return;
    try {
        const mapped = slotTypes?.get(type);
        if (type.startsWith(PANEL_PREFIX + 'slot-') && !mapped) return;
        const uri = vscode.Uri.parse(mapped ?? decodeURIComponent(type.slice(PANEL_PREFIX.length)));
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
    }).map(entry => ({ uri: entry.uri, viewColumn: entry.viewColumn,
        ...(Number.isSafeInteger(entry.slot) && entry.slot > 0 ? { slot: entry.slot } : {}) }));
}

// Missing tabs are retained until an explicit close event settles. In particular,
// an empty startup snapshot must never replace the previous process's inventory.
function createWorkspaceTabs(vscode, workspaceState, options = {}) {
    const onError = options.onError || (error => console.error('[codex-tabs] workspace restore:', error));
    const closeDelayMs = options.closeDelayMs ?? CLOSE_DELAY_MS;
    const saved = stateQueues.get(workspaceState)?.value ?? workspaceState.get(WORKSPACE_TABS_KEY);
    const inventory = new Map(validEntries(vscode, saved === undefined ? options.initialState : saved)
        .map(entry => [entry.uri, entry]));
    for (const entry of inventory.values()) {
        if (entry.slot && options.slotTypes && !options.slotTypes.has(PANEL_PREFIX + 'slot-' + entry.slot)) {
            options.slotTypes.set(PANEL_PREFIX + 'slot-' + entry.slot, entry.uri);
        }
    }
    const closing = new Map();
    const replacements = new Map();
    const subscriptions = [];
    // Keep tab identity as well as URI: a closed slot may already have been
    // rebound by the native provider before its close event reaches us.
    const observed = new Map();
    const byUri = new Map();
    const groupColumns = new Map();
    let restoring = false;
    let dirty = true;
    let disposed = false;
    let closeTimer;
    let writes = Promise.resolve();

    function persist() {
        if (restoring || !dirty) return writes;
        dirty = false;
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
        }).catch(error => { queued.status = 'failed'; dirty = true; onError(error); });
        queued.writes = writes;
        stateQueues.set(workspaceState, queued);
        return writes;
    }

    function forget(tab) {
        const old = observed.get(tab);
        if (!old) return;
        const tabs = byUri.get(old.key);
        tabs.delete(tab);
        if (!tabs.size) byUri.delete(old.key);
        observed.delete(tab);
    }

    function observe(tab, group) {
        if (group && !groupColumns.has(group)) groupColumns.set(group, group.viewColumn);
        forget(tab);
        const uri = tabUri(vscode, tab, options.slotTypes);
        if (!isOwnedUri(uri) && !isNativeNew(uri)) return;
        const key = uri.toString();
        const column = group?.viewColumn ?? tab.group?.viewColumn;
        observed.set(tab, { key });
        if (!byUri.has(key)) byUri.set(key, new Set());
        byUri.get(key).add(tab);
        if ((!tab.input.uri || !tab.input.viewType || tab.input.viewType === CUSTOM_EDITOR)
            && Number.isSafeInteger(column) && column > 0) {
            const type = tab.input.viewType?.replace(/^mainThreadWebview-/, '');
            const slot = type?.match(/^codex-tabs\.document\.slot-([1-9]\d*)$/);
            const old = inventory.get(key);
            const number = slot ? Number(slot[1]) : tab.input.uri ? old?.slot : undefined;
            const entry = { uri: key, viewColumn: column,
                ...(Number.isSafeInteger(number) ? { slot: number } : {}) };
            if (old?.viewColumn !== column || old?.slot !== entry.slot) {
                inventory.set(key, entry);
                dirty = true;
            }
            closing.delete(key);
        }
    }

    function refresh() {
        observed.clear();
        byUri.clear();
        groupColumns.clear();
        for (const group of vscode.window.tabGroups.all) {
            groupColumns.set(group, group.viewColumn);
            for (const tab of group.tabs) observe(tab, group);
        }
    }

    function capture() {
        if (disposed) return writes;
        refresh();
        return persist();
    }

    function scheduleClose() {
        if (closeTimer !== undefined || !closing.size || disposed) return;
        // Deadlines retain insertion order. Later tab activity must not postpone
        // an older close, and every new close still receives its own grace.
        const deadline = closing.values().next().value;
        closeTimer = setTimeout(() => { void settleClosures(false); }, Math.max(0, deadline - Date.now()));
    }

    function settleClosures(force) {
        clearTimeout(closeTimer);
        closeTimer = undefined;
        if (disposed) return writes;
        const now = Date.now();
        if (force || (closing.size && closing.values().next().value <= now)) refresh();
        for (const [uri, deadline] of closing) {
            if (!force && deadline > now) break;
            if (!byUri.has(uri) && inventory.delete(uri)) {
                dirty = true;
                options.releaseSlot?.(uri);
            }
            closing.delete(uri);
        }
        scheduleClose();
        return persist();
    }

    function flush() { return settleClosures(true); }

    function changed(event) {
        if (disposed) return;
        for (const tab of event.closed || []) {
            let key = observed.get(tab)?.key;
            if (!key) {
                const uri = tabUri(vscode, tab, options.slotTypes);
                if (isOwnedUri(uri) || isNativeNew(uri)) key = uri.toString();
            }
            if (key) {
                closing.delete(key);
                closing.set(key, Date.now() + closeDelayMs);
            }
            forget(tab);
        }
        for (const tab of [...event.opened || [], ...event.changed || []]) {
            const group = tab.group ?? vscode.window.tabGroups.all.find(group => group.tabs.includes(tab));
            if (group) observe(tab, group);
        }
        void persist();
        if (replacements.size) void finishReplacements().catch(onError);
        scheduleClose();
    }

    function legacyTab(key) {
        return [...byUri.get(key) || []]
            .find(tab => tab.input?.viewType === CUSTOM_EDITOR && !tab.isDirty);
    }

    async function finishReplacements() {
        for (const [source, { legacy, target }] of replacements) {
            if (disposed || legacyTab(source) !== legacy) { replacements.delete(source); continue; }
            const visible = [...byUri.get(target) || []].some(tab => !tab.input?.uri);
            if (!visible) continue;
            replacements.delete(source);
            await vscode.window.tabGroups.close(legacy, true);
            if (source !== target && !byUri.has(source)) {
                if (inventory.delete(source)) dirty = true;
                options.releaseSlot?.(source);
                await persist();
            }
        }
    }

    async function restore() {
        await writes;
        const entries = [...inventory.values()].sort((a, b) => a.viewColumn - b.viewColumn);
        if (!entries.some(entry => !byUri.has(entry.uri) || legacyTab(entry.uri))) return;
        try {
            if (options.beforeRestore && !(await options.beforeRestore())) return;
        } catch (error) { onError(error); return; }
        for (const entry of entries) {
            if (disposed) break;
            if (!inventory.has(entry.uri) || closing.has(entry.uri)) continue;
            const legacy = legacyTab(entry.uri);
            if (!legacy && byUri.has(entry.uri)) continue;
            try {
                const source = vscode.Uri.parse(entry.uri);
                const importing = isNativeNew(source);
                const target = importing ? await importHomeUri(workspaceState, source) : source;
                if (disposed || closing.has(entry.uri)) continue;
                const openPanel = options.openPanel ?? ((uri, opts) => vscode.commands.executeCommand(OPEN_PANEL, uri, opts));
                const opened = await openPanel(target, {
                    restore: true,
                    importNativeNew: importing,
                    viewColumn: entry.viewColumn, preserveFocus: !legacy?.isActive || !legacy.group?.isActive,
                });
                if (legacy && opened === true) {
                    replacements.set(entry.uri, { legacy, target: target.toString() });
                    await finishReplacements();
                } else if (importing && opened === true && !byUri.has(entry.uri)) {
                    if (inventory.delete(entry.uri)) dirty = true;
                }
            } catch (error) { onError(error); }
        }
    }

    // Subscribe before the first write/await so a user closing a restored tab
    // while another panel is opening cannot bring it back later in the loop.
    subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(changed));
    if (vscode.window.tabGroups.onDidChangeTabGroups) {
        subscriptions.push(vscode.window.tabGroups.onDidChangeTabGroups(event => {
            if (disposed) return;
            for (const group of [...event.opened || [], ...event.changed || []]) {
                if (groupColumns.get(group) === group.viewColumn) continue;
                groupColumns.set(group, group.viewColumn);
                for (const tab of group.tabs) observe(tab, group);
            }
            for (const group of event.closed || []) groupColumns.delete(group);
            void persist();
        }));
    }
    void capture();
    // Restoration emits one open event per document. Update the in-memory
    // inventory immediately, but write its final placement once the loop ends.
    restoring = true;
    const ready = restore().finally(() => {
        restoring = false;
        if (!disposed) return persist();
    });
    return {
        ready, capture, flush,
        dispose() {
            restoring = false;
            void persist();
            disposed = true;
            clearTimeout(closeTimer);
            for (const subscription of subscriptions) subscription.dispose();
            return writes;
        },
    };
}

module.exports = { createWorkspaceTabs, WORKSPACE_TABS_KEY, isOwnedUri, validEntries, OPEN_PANEL, PANEL_PREFIX, tabUri };
