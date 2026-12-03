'use strict';

const WORKSPACE_TABS_KEY = 'codex-tabs.workspace.v1';
const CUSTOM_EDITOR = 'chatgpt.conversationEditor';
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
        ...(entry.active === true ? { active: true } : {}),
        ...(Number.isSafeInteger(entry.index) && entry.index >= 0 ? { index: entry.index } : {}),
        ...(Number.isSafeInteger(entry.slot) && entry.slot > 0 ? { slot: entry.slot } : {}) }));
}

// Missing tabs are retained until an explicit workbench close event. In particular,
// an empty startup snapshot must never replace the previous process's inventory.
function createWorkspaceTabs(vscode, workspaceState, options = {}) {
    const onError = options.onError || (error => console.error('[codex-tabs] workspace restore:', error));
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
    const replacementClosures = new WeakSet();
    const subscriptions = [];
    // Keep tab identity as well as URI: a closed slot may already have been
    // rebound by the native provider before its close event reaches us.
    const observed = new Map();
    const byUri = new Map();
    const groupColumns = new Map();
    const groupFocus = new Map();
    const activeByColumn = new Map();
    const requested = new Set();
    const pendingClosures = new Map();
    let closureTimer;
    let confirmationInFlight = false;
    const confirmationDelays = [50, 100, 250, 1000];
    let restoring = false;
    let dirty = true;
    let disposed = false;
    let restoreInFlight;
    let retryTimer;
    let retryAttempts = 0;
    let selectionEpoch = 0;
    let restoreActivation;
    const restoreTargets = new Map();
    let pendingSelection;
    let selectionInFlight = false;
    let writes = Promise.resolve();

    function persist(force = false) {
        if ((!force && restoring) || !dirty) return writes;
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

    function observe(tab, group, index) {
        if (group && !groupColumns.has(group)) groupColumns.set(group, group.viewColumn);
        if (group) groupFocus.set(group, group.isActive);
        forget(tab);
        const uri = tabUri(vscode, tab, options.slotTypes);
        if (!isOwnedUri(uri) && !isNativeNew(uri)) {
            if (tab.isActive === true) {
                const column = group?.viewColumn ?? tab.group?.viewColumn;
                const previousKey = activeByColumn.get(column);
                const previous = inventory.get(previousKey);
                if (previous?.active) {
                    const { active, ...inactive } = previous;
                    inventory.set(previousKey, inactive);
                    dirty = true;
                }
                activeByColumn.delete(column);
            }
            return;
        }
        const key = uri.toString();
        pendingClosures.delete(key);
        if (!pendingClosures.size) { clearTimeout(closureTimer); closureTimer = undefined; }
        requested.delete(key);
        const column = group?.viewColumn ?? tab.group?.viewColumn;
        observed.set(tab, { key, index, group, active: tab.isActive, label: tab.label });
        if (!byUri.has(key)) byUri.set(key, new Set());
        byUri.get(key).add(tab);
        if ((!tab.input.uri || !tab.input.viewType || tab.input.viewType === CUSTOM_EDITOR)
            && Number.isSafeInteger(column) && column > 0) {
            const type = tab.input.viewType?.replace(/^mainThreadWebview-/, '');
            const slot = type?.match(/^codex-tabs\.document\.slot-([1-9]\d*)$/);
            const old = inventory.get(key);
            if (tab.isActive === true) {
                const previousKey = activeByColumn.get(column);
                const previous = inventory.get(previousKey);
                if (previousKey !== key && previous?.active) {
                    const { active, ...inactive } = previous;
                    inventory.set(previousKey, inactive);
                    dirty = true;
                }
                activeByColumn.set(column, key);
            }
            const number = slot ? Number(slot[1]) : tab.input.uri ? old?.slot : undefined;
            const entry = { uri: key, viewColumn: column,
                ...(tab.isActive === true ? { active: true } : {}),
                ...(index !== undefined && typeof tab.isActive === 'boolean' ? { index } : old?.index !== undefined ? { index: old.index } : {}),
                ...(Number.isSafeInteger(number) ? { slot: number } : {}) };
            if (old?.viewColumn !== column || old?.slot !== entry.slot || old?.active !== entry.active || old?.index !== entry.index) {
                inventory.set(key, entry);
                dirty = true;
            }
            closing.delete(key);
        }
    }

    function refresh(reorder = false) {
        observed.clear();
        byUri.clear();
        groupColumns.clear();
        groupFocus.clear();
        activeByColumn.clear();
        for (const group of vscode.window.tabGroups.all) {
            groupColumns.set(group, group.viewColumn);
            group.tabs.forEach((tab, index) => observe(tab, group, index));
        }
        if (reorder && !restoring) {
            const previous = [...inventory.keys()];
            const ordered = [...byUri.keys(), ...previous.filter(key => !byUri.has(key))];
            if (ordered.some((key, index) => key !== previous[index])) {
                const entries = new Map(inventory);
                inventory.clear();
                for (const key of ordered) if (entries.has(key)) inventory.set(key, entries.get(key));
                dirty = true;
            }
        }
    }

    function capture() {
        if (disposed) return writes;
        refresh();
        return persist();
    }

    function finalizedClose(uri, notify) {
        options.releaseSlot?.(uri);
        if (notify && options.onClosed) {
            try { void Promise.resolve(options.onClosed(vscode.Uri.parse(uri))).catch(onError); }
            catch (error) { onError(error); }
        }
    }

    function scheduleConfirmation() {
        if (disposed || confirmationInFlight || closureTimer !== undefined || !pendingClosures.size) return;
        let attempts = confirmationDelays.length;
        for (const closing of pendingClosures.values()) attempts = Math.min(attempts, closing.attempts);
        if (attempts >= confirmationDelays.length) return;
        // A move can arrive as separate TabClose/TabOpen operations. Keep its
        // binding until native disposal/absence confirms an actual close.
        closureTimer = setTimeout(() => {
            closureTimer = undefined;
            confirmationInFlight = true;
            const batch = [...pendingClosures];
            for (const [, closing] of batch) closing.attempts++;
            void Promise.resolve().then(() => options.confirmClosed(batch.map(([uri]) => vscode.Uri.parse(uri))))
                .then(result => {
                    if (disposed) return;
                    if (!Array.isArray(result)) throw new Error('Invalid Codex close confirmation response');
                    const confirmed = new Set(result);
                    for (const [uri, closing] of batch) {
                        if (pendingClosures.get(uri) !== closing) continue;
                        if (byUri.has(uri)) { pendingClosures.delete(uri); continue; }
                        if (!confirmed.has(uri)) continue;
                        pendingClosures.delete(uri);
                        finalizedClose(uri, closing.notify);
                    }
                }).catch(error => { if (!disposed) onError(error); })
                .finally(() => { confirmationInFlight = false; scheduleConfirmation(); });
        }, confirmationDelays[attempts]);
    }

    function settleClosures() {
        if (disposed) return writes;
        const explicitClose = closing.size > 0;
        for (const [uri, notify] of closing) {
            if (!byUri.has(uri) && inventory.delete(uri)) {
                dirty = true;
                if (options.confirmClosed) pendingClosures.set(uri, {notify, attempts:0});
                else finalizedClose(uri, notify);
            }
            closing.delete(uri);
        }
        scheduleConfirmation();
        return persist(explicitClose);
    }

    function flush() { return settleClosures(); }

    function expectedRestoreActivation(tab, group) {
        if (!restoreActivation && !restoreTargets.size) return false;
        const selected = tab.isActive ? tab : group.activeTab ?? group.tabs.find(tab => tab.isActive);
        if (!selected) return false;
        const key = observed.get(selected)?.key ?? tabUri(vscode, selected, options.slotTypes)?.toString();
        return (key === restoreActivation?.uri && group.viewColumn === restoreActivation.viewColumn)
            || restoreTargets.get(key) === group.viewColumn;
    }

    async function finishSelection() {
        const plan = pendingSelection;
        if (!plan || disposed || selectionInFlight) return;
        if (selectionEpoch === plan.epoch && [...plan.waiting]
            .some(([source, target]) => inventory.has(source) && !byUri.has(target))) return;
        selectionInFlight = true;
        try {
            for (const entry of plan.entries) {
                if (disposed || selectionEpoch !== plan.epoch) break;
                if (!entry.active || !plan.restored.has(entry.uri) || plan.occupied.has(entry.viewColumn)
                    || !inventory.has(entry.uri) || !byUri.has(entry.uri)) continue;
                try {
                    restoreActivation = {uri:entry.uri, viewColumn:entry.viewColumn};
                    await options.revealPanel(vscode.Uri.parse(entry.uri), {viewColumn:entry.viewColumn, preserveFocus:true});
                } catch (error) { onError(error); }
                finally { restoreActivation = undefined; }
            }
        } finally {
            if (pendingSelection === plan) { pendingSelection = undefined; restoreTargets.clear(); }
            selectionInFlight = false;
        }
    }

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
                closing.set(key, !replacementClosures.has(tab));
            }
            forget(tab);
        }
        for (const tab of [...event.opened || [], ...event.changed || []]) {
            const old = observed.get(tab);
            const group = tab.group ?? old?.group ?? vscode.window.tabGroups.all.find(group => group.tabs.includes(tab));
            if (group) {
                const selectionChanged = (old && old.active !== tab.isActive)
                    || (!old && (event.changed || []).includes(tab) && tab.isActive);
                if (selectionChanged && !expectedRestoreActivation(tab, group)) selectionEpoch++;
                // Cursor's tabs getter materializes the entire group. A title
                // change has no ordering effect, so avoid that getter entirely.
                const titleChanged = old && old.label !== tab.label && old.active === tab.isActive;
                if (!groupColumns.has(group) || (!titleChanged && old?.index !== undefined && group.tabs[old.index] !== tab)
                    || (old && old.active !== tab.isActive)) {
                    refresh(true);
                } else {
                    const index = old?.index ?? (group.tabs.at(-1) === tab ? group.tabs.length - 1 : group.tabs.indexOf(tab));
                    observe(tab, group, index >= 0 ? index : undefined);
                }
            }
        }
        // A workbench TabClose operation is an explicit editor close. Native
        // webview disposal on extension-host shutdown is not a TabClose.
        void settleClosures();
        if (replacements.size) void finishReplacements().catch(onError);
        void finishSelection().catch(onError);
    }

    function legacyTab(key) {
        return [...byUri.get(key) || []]
            .find(tab => tab.input?.viewType === CUSTOM_EDITOR && !tab.isDirty);
    }

    async function finishReplacements() {
        for (const [source, { target }] of replacements) {
            // A full Cursor model replaces the legacy tab object too. Resolve
            // its current clean identity before asking the workbench to close.
            const legacy = legacyTab(source);
            if (disposed || !legacy) { replacements.delete(source); continue; }
            const visible = [...byUri.get(target) || []].some(tab => !tab.input?.uri);
            if (!visible) continue;
            replacements.delete(source);
            replacementClosures.add(legacy);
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
        let failed = false;
        const selectionAtStart = selectionEpoch;
        const occupiedColumns = new Set(vscode.window.tabGroups.all
            .filter(group => group.tabs.some(tab => tab.isActive)).map(group => group.viewColumn));
        const restored = new Set();
        const waiting = new Map();
        const entries = [...inventory.values()].sort((a, b) => a.viewColumn - b.viewColumn);
        if (!entries.some(entry => !byUri.has(entry.uri) || legacyTab(entry.uri))) return;
        try {
            if (options.beforeRestore && !(await options.beforeRestore())) return;
        } catch (error) { onError(error); return; }
        for (const entry of entries) {
            if (disposed) break;
            if (!inventory.has(entry.uri) || closing.has(entry.uri)) continue;
            if (requested.has(entry.uri)) continue;
            const legacy = legacyTab(entry.uri);
            if (!legacy && byUri.has(entry.uri)) continue;
            try {
                const source = vscode.Uri.parse(entry.uri);
                const importing = isNativeNew(source);
                const target = importing ? await importHomeUri(workspaceState, source) : source;
                if (disposed || !inventory.has(entry.uri) || closing.has(entry.uri)) continue;
                const openPanel = options.openPanel ?? ((uri, opts) => vscode.commands.executeCommand(OPEN_PANEL, uri, opts));
                restoreActivation = {uri:target.toString(), viewColumn:entry.viewColumn};
                restoreTargets.set(target.toString(), entry.viewColumn);
                const opened = await openPanel(target, {
                    restore: true,
                    importNativeNew: importing,
                    viewColumn: entry.viewColumn, preserveFocus: !legacy?.isActive || !legacy.group?.isActive,
                    ...(entry.index !== undefined ? { index: entry.index } : {}),
                });
                if (opened === true && !byUri.has(target.toString())) requested.add(entry.uri);
                if (opened === true) { restored.add(entry.uri); waiting.set(entry.uri, target.toString()); }
                if (opened !== true) { failed = true; restoreTargets.delete(target.toString()); }
                if (legacy && opened === true) {
                    replacements.set(entry.uri, { legacy, target: target.toString() });
                    await finishReplacements();
                } else if (importing && opened === true && !byUri.has(entry.uri)) {
                    if (inventory.delete(entry.uri)) dirty = true;
                }
            } catch (error) { failed = true; restoreTargets.delete(restoreActivation?.uri); onError(error); }
            finally { restoreActivation = undefined; }
        }
        if (options.revealPanel && !disposed && restored.size) {
            if (!pendingSelection) pendingSelection = {entries, epoch:selectionAtStart, occupied:occupiedColumns,
                restored:new Set(), waiting:new Map()};
            for (const source of restored) pendingSelection.restored.add(source);
            for (const [source, target] of waiting) pendingSelection.waiting.set(source, target);
            await finishSelection();
        } else if (!pendingSelection) {
            restoreTargets.clear();
        }
        return failed;
    }

    // Subscribe before the first write/await so a user closing a restored tab
    // while another panel is opening cannot bring it back later in the loop.
    subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(changed));
    if (vscode.window.tabGroups.onDidChangeTabGroups) {
        subscriptions.push(vscode.window.tabGroups.onDidChangeTabGroups(event => {
            if (disposed) return;
            for (const group of event.changed || []) {
                if (groupFocus.has(group) && groupFocus.get(group) !== group.isActive) {
                    const activeGroup = (restoreActivation || restoreTargets.size) && (vscode.window.tabGroups.activeTabGroup
                        ?? vscode.window.tabGroups.all.find(group => group.isActive));
                    const selected = activeGroup && (activeGroup.activeTab ?? activeGroup.tabs.find(tab => tab.isActive));
                    if (!selected || !expectedRestoreActivation(selected, activeGroup)) selectionEpoch++;
                }
                groupFocus.set(group, group.isActive);
            }
            // Cursor rebuilds every Group and Tab on a full model update, even
            // when group columns have not changed. Reconcile against the live
            // model once, dropping all stale identities.
            if ((event.closed || []).length || [...event.opened || [], ...event.changed || []]
                .some(group => groupColumns.get(group) !== group.viewColumn)) refresh(true);
            void persist();
            if (replacements.size) void finishReplacements().catch(onError);
            void finishSelection().catch(onError);
        }));
    }
    void capture();
    // Restoration emits one open event per document. Update the in-memory
    // inventory immediately, but write its final placement once the loop ends.
    function retryRestore() {
        if (disposed) return Promise.resolve();
        if (restoreInFlight) return restoreInFlight;
        // A later successful host repair/focus recovery can retry unresolved
        // confirmations; ordinary tab/title events cannot restart polling.
        for (const closing of pendingClosures.values()) {
            if (closing.attempts >= confirmationDelays.length) closing.attempts = 0;
        }
        scheduleConfirmation();
        restoring = true;
        clearTimeout(retryTimer);
        restoreInFlight = restore().then(failed => {
            if (failed && !disposed && retryAttempts++ < 3) {
                retryTimer = setTimeout(() => { void retryRestore().catch(onError); }, 1000 * retryAttempts);
            }
        }).finally(() => {
            restoring = false;
            restoreInFlight = undefined;
            if (!disposed) return persist();
        });
        return restoreInFlight;
    }
    const ready = retryRestore();
    return {
        ready, capture, flush, retryRestore,
        dispose() {
            restoring = false;
            void persist();
            disposed = true;
            clearTimeout(retryTimer);
            clearTimeout(closureTimer);
            pendingClosures.clear();
            pendingSelection = undefined;
            restoreTargets.clear();
            for (const subscription of subscriptions) subscription.dispose();
            return writes;
        },
    };
}

module.exports = { createWorkspaceTabs, WORKSPACE_TABS_KEY, isOwnedUri, validEntries, OPEN_PANEL, PANEL_PREFIX, tabUri };
