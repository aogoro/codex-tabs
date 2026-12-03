'use strict';

// This class is also embedded into the native host bundle. Keep it self-contained.
class DraftArchive {
    constructor(storage, claimsRoot) {
        this.storage = storage;
        this.claimsRoot = claimsRoot;
        this.records = new Map();
        if (claimsRoot) {
            const fs = require('node:fs'), path = require('node:path');
            const root = path.join(claimsRoot, 'codex-tabs-draft-archive-v2');
            const owned = key => key.startsWith('codex-tabs.draft-archive.v1:');
            const file = key => path.join(root, require('node:crypto').createHash('sha256').update(key).digest('hex') + '.json');
            this.storage = {
                get(key) {
                    if (!owned(key)) return storage.get(key);
                    try { const data = JSON.parse(fs.readFileSync(file(key), 'utf8')); if (data.key !== key) throw new Error('Archive identity mismatch'); return data.value; }
                    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
                },
                async getAsync(key) {
                    if (!owned(key)) return storage.get(key);
                    try {
                        const data = JSON.parse(await fs.promises.readFile(file(key), 'utf8'));
                        if (data.key !== key) throw new Error('Archive identity mismatch');
                        return data.value;
                    } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
                },
                keys() {
                    let files;
                    try { files = fs.readdirSync(root); } catch (error) { if (error.code === 'ENOENT') return storage.keys().filter(key => !owned(key)); throw error; }
                    return [...storage.keys().filter(key => !owned(key)), ...files.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')).key)];
                },
                async update(key, value) {
                    if (!owned(key)) return storage.update(key, value);
                    const io = fs.promises;
                    await io.mkdir(root, { recursive: true, mode: 0o700 });
                    const target = file(key);
                    if (value === undefined) { try { await io.unlink(target); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
                    else {
                        const temp = target + '.' + require('node:crypto').randomUUID();
                        try {
                            const handle = await io.open(temp, 'wx', 0o600);
                            try { await handle.writeFile(JSON.stringify({ key, value })); await handle.sync(); }
                            finally { await handle.close(); }
                            await io.rename(temp, target);
                        } finally { try { await io.unlink(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
                    }
                    const dir = await io.open(root, 'r');
                    try { await dir.sync(); } finally { await dir.close(); }
                },
            };
        }
    }
    owner(key) {
        if (typeof key !== 'string') return;
        if (key.startsWith('[')) {
            try {
                const parts = JSON.parse(key);
                if (Array.isArray(parts)) for (const part of parts) {
                    const owner = typeof part === 'string' ? this.owner(part) : undefined;
                    if (owner !== undefined) return owner;
                }
            } catch { /* Not a ChatGPT compound key. */ }
        }
        const match = /^codex-tabs-home-v1:(\["(?:[^"\\]|\\.)*"\]):/.exec(key);
        if (match) {
            const value = JSON.parse(match[1])[0];
            // Meta contents are URI encoded; early opaque IDs remain recoverable.
            try { return decodeURIComponent(value); } catch { return value; }
        }
    }
    key(id) { return 'codex-tabs.draft-archive.v1:' + encodeURIComponent(id); }
    // Native delivery uses the last successful read/write; public reads stay fresh.
    record(id, committed = false) {
        const record = committed && this.records.has(id) ? this.records.get(id) : this.storage.get(this.key(id));
        return record ?? { version: 1, atoms: {} };
    }
    async recordAsync(id, fallback = { version: 1, atoms: {} }) {
        const key = this.key(id);
        const record = this.storage.getAsync ? await this.storage.getAsync(key) : this.storage.get(key);
        if (this.activeIds?.has(id)) this.records.set(id, record ?? { version: 1, atoms: {} });
        return record ?? fallback;
    }
    draftAtom(atom) { return /^(?:composer-(?:retained-documents-v1|(?:prompt|pull-request-attachment|presentation-suggestion|response-annotation)-drafts-v[12])|chatgpt-conversation-prompt-drafts-v[12])$/.test(atom); }
    ownedEntries(value) {
        return value && typeof value === 'object' && !Array.isArray(value)
            ? Object.entries(value).filter(([key]) => this.owner(key) !== undefined) : [];
    }
    needsMigration(state) {
        return Object.keys(state).some(atom => this.draftAtom(atom) && this.ownedEntries(state[atom]).length > 0);
    }
    enqueue(state, task) {
        const key = 'persisted-atom-state';
        return state.enqueueUpdate(key, task).finally(() => {
            // A native writer lets the last operation in the queue broadcast
            // pending updates. A draft operation may be that last operation.
            if (state.pendingUpdates.has(key)) return;
            state.pendingPersistedAtomUpdates.forEach((value, key) => {
                state.onDidUpdatePersistedAtomEmitter.fire({ key, value });
            });
            state.pendingPersistedAtomUpdates.clear();
        });
    }
    async migrate(state) {
        const shared = { ...state };
        const groups = new Map();
        for (const [atom, value] of Object.entries(state)) {
            if (!this.draftAtom(atom)) continue;
            const entries = this.ownedEntries(value);
            if (!entries.length) continue;
            shared[atom] = { ...value };
            for (const [key, entry] of entries) {
                const id = this.owner(key);
                const atoms = groups.get(id) ?? {};
                (atoms[atom] ??= {})[key] = entry;
                groups.set(id, atoms);
                delete shared[atom][key];
            }
        }
        for (const [id, atoms] of groups) await this.locked(id, async () => {
            const record = structuredClone(await this.recordAsync(id));
            let changed = false;
            for (const [atom, entries] of Object.entries(atoms)) for (const [key, entry] of Object.entries(entries)) {
                const target = record.atoms[atom] ??= {};
                if (Object.hasOwn(target, key)) {
                    if (JSON.stringify(target[key]) !== JSON.stringify(entry)) throw new Error('Conflicting archived draft copies; source was preserved');
                } else { target[key] = entry; changed = true; }
            }
            if (changed) await this.writeRecord(id, record);
        });
        return groups.size ? shared : state;
    }
    async activate(state, id, allowLegacy = false) {
        const source = {};
        for (const [atom, value] of Object.entries(state)) {
            if (!this.draftAtom(atom)) continue;
            const entries = this.ownedEntries(value).filter(([key]) => this.owner(key) === id);
            if (entries.length) source[atom] = Object.fromEntries(entries);
        }
        if (!Object.keys(source).length && !await this.recordAsync(id, null)) {
            this.activeIds ??= new Set();
            this.activeIds.add(id);
            this.records.set(id, { version: 1, atoms: {} });
            return state;
        }
        return this.locked(id, async () => {
            const record = structuredClone(await this.recordAsync(id));
            for (const [atom, entries] of Object.entries(source)) for (const [key, value] of Object.entries(entries)) {
                const target = record.atoms[atom] ??= {};
                if (Object.hasOwn(target, key) && JSON.stringify(target[key]) !== JSON.stringify(value)) throw new Error('Conflicting archived draft copies; source was preserved');
                target[key] = value;
            }
            // Activation itself grants access; only an explicit recovery or saved
            // document inventory may adopt a legacy record without an owner.
            if (!record.workspaceId && Object.keys(record.atoms).length && !allowLegacy) throw new Error('Legacy draft requires explicit recovery');
            this.access(id, record, true);
            await this.claimAsync(id, true);
            record.workspaceId ??= this.workspaceId;
            record.closed = false;
            await this.writeRecord(id, record);
            this.activeIds ??= new Set();
            this.activeIds.add(id);
            this.records.set(id, record);
            if (!Object.keys(source).length) return state;
            const shared = { ...state };
            for (const [atom, entries] of Object.entries(source)) {
                shared[atom] = { ...state[atom] };
                for (const key of Object.keys(entries)) delete shared[atom][key];
            }
            return shared;
        });
    }
    access(id, record, allowLegacy = false) {
        if (this.claimsRoot && !this.workspaceId) throw new Error('Draft workspace is not configured');
        if (record.workspaceId && this.workspaceId && record.workspaceId !== this.workspaceId) throw new Error('Draft belongs to another workspace');
        if (Object.keys(record.atoms).length && this.claimsRoot && !allowLegacy && !this.activeIds?.has(id)) throw new Error(!record.workspaceId ? 'Legacy draft requires explicit recovery' : 'Draft is not active in this window');
    }
    decorate(atom, shared, id, committed = false) {
        if (id == null || !this.draftAtom(atom)) return shared;
        const record = this.record(id, committed);
        this.access(id, record);
        const owned = record.atoms[atom];
        return owned ? { ...shared, ...owned } : shared;
    }
    async update(state, atom, value, change, reduce) {
        const migrated = await this.migrate(state);
        const shared = { ...migrated };
        if (!this.draftAtom(atom)) {
            const result = change ? reduce(shared[atom] ?? shared[change.legacyStorageKey], change, key => shared[key]) : value;
            if (result === undefined) delete shared[atom]; else shared[atom] = result;
            return shared;
        }
        const entries = change?.entries ?? value;
        const owners = new Set(this.ownedEntries(entries).map(([key]) => this.owner(key)));
        const stockEntries = entries && typeof entries === 'object' && !Array.isArray(entries) ? Object.fromEntries(
            Object.entries(entries).filter(([key]) => this.owner(key) === undefined)) : entries;
        for (const id of owners) {
            const ownEntries = Object.fromEntries(Object.entries(entries).filter(([key]) => this.owner(key) === id));
            // Native empty-draft cleanup must not create an empty archive or lease.
            if (change && Object.values(ownEntries).every(entry => entry == null || entry.delete)
                && !Object.keys((await this.recordAsync(id)).atoms).length) continue;
            await this.locked(id, async () => {
                const record = structuredClone(await this.recordAsync(id));
                this.access(id, record);
                await this.claimAsync(id, true);
                const old = record.atoms[atom] ?? record.atoms[change?.legacyStorageKey] ?? {};
                record.atoms[atom] = change ? reduce(old, { ...change, entries: ownEntries,
                    maxEntries: undefined, maxBytes: undefined }, key => record.atoms[key] ? { ...shared[key], ...record.atoms[key] } : shared[key])
                    : { ...old, ...ownEntries };
                if (Object.values(record.atoms).every(entries => Object.keys(entries).length === 0)) {
                    await this.storage.update(this.key(id), undefined);
                    if (this.activeIds?.has(id)) this.records.set(id, { version: 1, atoms: {} });
                    await this.claimAsync(id, false);
                    return;
                }
                record.workspaceId ??= this.workspaceId;
                record.updatedAt = Date.now();
                record.closed = false;

                await this.writeRecord(id, record);
            });
        }
        // Native rules (including its 100-entry attachment cap) apply to stock
        // entries alone. Owned entries are durable until explicitly deleted.
        const result = change ? reduce(shared[atom] ?? shared[change.legacyStorageKey],
            { ...change, entries: stockEntries }, key => shared[key]) : stockEntries;
        if (result === undefined || (owners.size && change && shared[atom] === undefined && result && !Object.keys(result).length)) delete shared[atom]; else shared[atom] = result;
        return JSON.stringify(shared[atom]) === JSON.stringify(migrated[atom]) ? migrated : shared;
    }
    snapshot(state, id, committed = false) {
        const result = { ...state };
        const record = id == null ? null : this.record(id, committed);
        if (record) this.access(id, record);
        if (record) for (const [atom, entries] of Object.entries(record.atoms)) {
            result[atom] = { ...result[atom], ...entries };
        }
        return result;
    }
    preview(value) {
        let visited = 0, text = '';
        function walk(node) {
            if (++visited > 256 || text.length >= 80 || node == null) return;
            if (typeof node === 'string') { text += node; return; }
            if (Array.isArray(node)) { for (const child of node) walk(child); return; }
            if (typeof node !== 'object') return;
            if (typeof node.text === 'string') walk(node.text);
            else if (node.document) walk(node.document);
            else if (node.content) walk(node.content);
        }
        walk(value);
        return text;
    }
    list() {
        return this.storage.keys().filter(key => key.startsWith('codex-tabs.draft-archive.v1:'))
            .map(key => {
                const id = decodeURIComponent(key.slice('codex-tabs.draft-archive.v1:'.length));
                const record = this.record(id);
                let label;
                for (const atom of Object.values(record.atoms)) for (const value of Object.values(atom)) {
                    const prompt = this.preview(typeof value === 'string' ? value : value?.prompt ?? value?.document);
                    if (!label && typeof prompt === 'string' && prompt.trim()) label = prompt.trim().split(/[\r\n]/)[0].replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80);
                }
                return { id, label: label ?? 'Draft with attachments', updatedAt: record.updatedAt, workspaceId: record.workspaceId, revision: record.revision ?? 0, canDelete: !!record.workspaceId && !this.claimed(id), entries: Object.values(record.atoms).reduce((n, atom) => n + Object.keys(atom).length, 0) };
            }).filter(item => item.entries > 0);
    }
    async writeRecord(id, record) {
        record.revision = require('node:crypto').randomUUID();
        await this.storage.update(this.key(id), record);
        if (this.activeIds?.has(id)) this.records.set(id, record);
    }
    claimDirectory(id) {
        const path = require('node:path');
        const hash = require('node:crypto').createHash('sha256').update(id).digest('hex');
        return path.join(this.claimsRoot ?? require('node:os').tmpdir(), 'codex-tabs-draft-claims-v1', hash);
    }
    async lease(dir, name = 'lock', depth = 0) {
        if (depth > 8) throw new Error('Draft lock recovery is uncertain');
        const fs = require('node:fs').promises, path = require('node:path');
        const file = path.join(dir, name);
        const owner = JSON.stringify({ pid: process.pid, token: require('node:crypto').randomBytes(16).toString('hex') });
        const temp = file + '.' + require('node:crypto').randomUUID();
        const handle = await fs.open(temp, 'wx', 0o600);
        const releaseOwned = async () => { if (await fs.readFile(file, 'utf8') === owner) await fs.unlink(file); };
        try {
            try { await handle.writeFile(owner); await handle.sync(); } finally { await handle.close(); }
            try { await fs.link(temp, file); return releaseOwned; }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
            const previousText = await fs.readFile(file, 'utf8');
            let previous;
            try { previous = JSON.parse(previousText); } catch { throw new Error('Draft lock owner is unknown'); }
            if (!Number.isSafeInteger(previous.pid) || previous.pid <= 0 || !/^[a-f0-9]{32}$/.test(previous.token)) throw new Error('Draft lock owner is unknown');
            try { process.kill(previous.pid, 0); throw new Error('Draft is busy in another window'); }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
            const release = await this.lease(dir, name + '.reclaim', depth + 1);
            try {
                if (await fs.readFile(file, 'utf8') !== previousText) throw new Error('Draft lock changed during recovery');
                await fs.unlink(file);
                await fs.link(temp, file);
            } finally { await release(); }
            return releaseOwned;
        } finally { await fs.unlink(temp); }
    }
    async locked(id, task) {
        this.locks ??= new Map();
        const previous = this.locks.get(id) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(async () => {
            const fs = require('node:fs').promises;
            const dir = this.claimDirectory(id);
            await fs.mkdir(dir, { recursive: true, mode: 0o700 });
            const release = await this.lease(dir);
            try { return await task(); } finally {
                await release();
                try { await fs.rmdir(dir); } catch (error) { if (error.code !== 'ENOTEMPTY') throw error; }
            }
        });
        this.locks.set(id, next);
        try { return await next; } finally { if (this.locks.get(id) === next) this.locks.delete(id); }
    }
    async claimAsync(id, opened) {
        const fs = require('node:fs').promises, path = require('node:path');
        const dir = this.claimDirectory(id);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, String(process.pid));
        if (opened) {
            if (await this.claimedAsync(id, true)) throw new Error('Draft is open in another window');
            await fs.writeFile(file, '', { mode: 0o600 });
        } else try { await fs.unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    async claimedAsync(id, othersOnly = false) {
        const fs = require('node:fs').promises;
        let files;
        try { files = await fs.readdir(this.claimDirectory(id)); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
        for (const file of files) {
            if (!/^\d+$/.test(file) || (othersOnly && Number(file) === process.pid)) continue;
            try { process.kill(Number(file), 0); return true; }
            catch (error) { if (error.code !== 'ESRCH') return true; }
        }
        return false;
    }
    claim(id, opened) {
        const fs = require('node:fs'), path = require('node:path');
        const dir = this.claimDirectory(id);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, String(process.pid));
        if (opened) {
            if (this.claimed(id, true)) throw new Error('Draft is open in another window');
            fs.writeFileSync(file, '', { mode: 0o600 });
        }
        else try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    claimed(id, othersOnly = false) {
        const fs = require('node:fs'), path = require('node:path');
        let files;
        try { files = fs.readdirSync(this.claimDirectory(id)); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
        for (const file of files) {
            if (!/^\d+$/.test(file) || (othersOnly && Number(file) === process.pid)) continue;
            try { process.kill(Number(file), 0); return true; }
            catch (error) { if (error.code !== 'ESRCH') return true; }
            // Leave stale files in place; PID reuse therefore fails closed.
        }
        return false;
    }
    async delete(id, expectedRevision) {
        return this.locked(id, async () => {
            if (await this.claimedAsync(id)) throw new Error('Draft is open in another window');
            const record = await this.recordAsync(id);
            if (expectedRevision != null && record.revision !== expectedRevision) throw new Error('Draft changed in another window; refresh the list');
            await this.storage.update(this.key(id), undefined);
            this.records.delete(id);
        });
    }
}

module.exports = { DraftArchive };

function patchDraftArchiveHost(source) {
    const marker = '/*codex-tabs-draft-archive-v1*/';
    if (source.includes(marker)) return source;
    const update = /async updatePersistedAtomValue\((\w+),(\w+),(\w+)\)\{let (\w+)=(\w+)\.PERSISTED_ATOM_STATE;try\{await this\.enqueueUpdate\(\4,async\(\)=>\{let [\s\S]+?\}\)\}finally\{this\.pendingUpdates\.has\(\4\)[\s\S]+?this\.pendingPersistedAtomUpdates\.clear\(\)\)\}\}/;
    const found = update.exec(source);
    if (!found) throw new Error('Unsupported native persisted atom update');
    const reducer = /\?\w+:([\w$]+)\(\w+\[\w+\]\?\?/.exec(found[0])?.[1];
    if (!reducer) throw new Error('Unsupported native record reducer');
    const [, atom, value, change, key, constants] = found;
    const replacement = `async updatePersistedAtomValue(${atom},${value},${change}){let ${key}=${constants}.PERSISTED_ATOM_STATE;try{await this.enqueueUpdate(${key},async()=>{const archive=__codexTabsArchive(this);const before=this.storage.get(${key})??{};const state=await archive.update(before,${atom},${value},${change},${reducer});if(state!==before){await this.storage.update(${key},state);this.onDidUpdateEntryEmitter.fire({key:${key},value:state});this.pendingPersistedAtomUpdates.set(${atom},state[${atom}])}})}finally{this.pendingUpdates.has(${key})||(this.pendingPersistedAtomUpdates.forEach((value,key)=>{this.onDidUpdatePersistedAtomEmitter.fire({key,value})}),this.pendingPersistedAtomUpdates.clear())}}`;
    let result = source.replace(found[0], replacement);
    const sync = /async sendPersistedAtomState\(([\w$]+)\)\{let ([\w$]+)=await this\.readPersistedAtomState\(\);/;
    const match = sync.exec(result);
    if (!match) throw new Error('Unsupported native persisted atom sync');
    // A full active snapshot reads shared and owned data behind the same barrier.
    // An ordinary home, or a panel just activated, keeps the native fast path.
    result = result.replace(match[0], `async sendPersistedAtomState(${match[1]},__tabsJustActivated=false){
        const archive=__codexTabsArchive(this.globalState);
        const __tabsPanel=this.findPanelByWebview(${match[1]});
        const __tabsId=__tabsPanel&&this.editorPanels.get(__tabsPanel)?.codexTabsDocumentId;
        const __tabsRefresh=!__tabsJustActivated&&__tabsId!=null&&archive.activeIds?.has(__tabsId);
        const __tabsReadSnapshot=async()=>{
            if(__tabsRefresh)await archive.recordAsync(__tabsId);
            const stored=this.globalState.storage.get("persisted-atom-state");
            const before=stored&&typeof stored==="object"?stored:{};
            if(!archive.needsMigration(before))return before;
            const migrated=await archive.migrate(before);
            if(migrated!==before)await this.globalState.storage.update("persisted-atom-state",migrated);
            return migrated;
        };
        let ${match[2]};
        if(__tabsRefresh)${match[2]}=await archive.enqueue(this.globalState,__tabsReadSnapshot);
        else{
            ${match[2]}=await this.readPersistedAtomState();
            if(archive.needsMigration(${match[2]}))${match[2]}=await archive.enqueue(this.globalState,__tabsReadSnapshot);
        }`);
    const post = /postMessageToWebview\(([\w$]+),([\w$]+)\)\{/;
    const postMatch = post.exec(result);
    if (!postMatch) throw new Error('Unsupported native webview delivery');
    const [, view, message] = postMatch;
    result = result.replace(postMatch[0], postMatch[0] + `if(${message}.type==="persisted-atom-sync"||${message}.type==="persisted-atom-updated"){const panel=this.findPanelByWebview(${view});const id=panel&&this.editorPanels.get(panel)?.codexTabsDocumentId;const archive=__codexTabsArchive(this.globalState);if(id!=null&&archive.activeIds?.has(id)&&(${message}.type==="persisted-atom-sync"||(archive.draftAtom(${message}.key)&&archive.record(id,true).atoms[${message}.key]!==undefined))){${message}=${message}.type==="persisted-atom-sync"?{...${message},state:archive.snapshot(${message}.state,id,true)}:{...${message},value:archive.decorate(${message}.key,${message}.value,id,true),deleted:false}}}`);
    const handler = /async handleMessage\(([\w$]+),([\w$]+)\)\{/.exec(result);
    if (!handler) throw new Error('Unsupported native persisted atom message handler');
    const [head, sourceView, sourceMessage] = handler;
    result = result.replace(head, head + `if(${sourceMessage}.type==="persisted-atom-update"){const archive=__codexTabsArchive(this.globalState);if(archive.draftAtom(${sourceMessage}.key)&&archive.ownedEntries(${sourceMessage}.recordUpdate?.entries??${sourceMessage}.value).length){const panel=this.findPanelByWebview(${sourceView});const id=panel&&this.editorPanels.get(panel)?.codexTabsDocumentId;if(id==null||!archive.activeIds?.has(id)||archive.ownedEntries(${sourceMessage}.recordUpdate?.entries??${sourceMessage}.value).some(([key])=>archive.owner(key)!==id))throw new Error("Draft update does not belong to this document");await this.globalState.updatePersistedAtomValue(${sourceMessage}.key,${sourceMessage}.deleted?void 0:${sourceMessage}.value,${sourceMessage}.recordUpdate);const shared=await this.readPersistedAtomState();const value=shared[${sourceMessage}.key];this.postMessageToWebview(${sourceView},{type:"persisted-atom-updated",key:${sourceMessage}.key,value:value===undefined?null:value,deleted:value===undefined});return}}`);
    const methods = manageDrafts.toString().replace('async function manageDrafts', 'async codexTabsManageDrafts');
    result = result.replace('async readPersistedAtomState(){', methods + 'async readPersistedAtomState(){');
    return marker + 'const __CodexTabsDraftArchive=' + DraftArchive.toString() + ';function __codexTabsArchive(state){return state.__codexTabsArchive??=new __CodexTabsDraftArchive(state.storage,typeof state.queuedFollowUpsPath==="string"?require("node:path").dirname(state.queuedFollowUpsPath):undefined)};' + result;
}
module.exports.patchDraftArchiveHost = patchDraftArchiveHost;

async function manageDrafts(options = {}) {
    const archive = __codexTabsArchive(this.globalState);
    return archive.enqueue(this.globalState, async () => {
        if (options.workspaceId) archive.workspaceId = options.workspaceId;
        archive.activeIds ??= new Set();
        if (options.action === 'configure' || options.action === 'opened') {
            const stored = this.globalState.storage.get('persisted-atom-state');
            const source = stored && typeof stored === 'object' ? stored : {};
            let state = source;
            const ids = options.action === 'configure' ? options.activeIds ?? [] : [options.id];
            const activated = [];
            let failed = 0;
            for (const id of ids) {
                try { state = await archive.activate(state, id, options.action === 'configure' || options.recover === true); activated.push(id); }
                catch (error) { if (options.action !== 'configure') throw error; failed++; }
            }
            if (failed) console.warn('[codex-tabs] unavailable drafts skipped during workspace configuration:', failed);
            if (state !== source) await this.globalState.storage.update('persisted-atom-state', state);
            // Queue delivery after the storage queue releases; sendPersistedAtomState
            // uses that same queue and cannot be awaited while activation holds it.
            for (const [panel, entry] of this.editorPanels) if (activated.includes(entry.codexTabsDocumentId)) {
                const view = this.getWebviewForPanel(panel);
                if (view) queueMicrotask(() => { void this.sendPersistedAtomState(view, true).catch(error => console.error('[codex-tabs] draft sync failed:', error.message)); });
            }
            return [];
        }
        if (options.action === 'closed') {
            archive.activeIds.delete(options.id);
            archive.records.delete(options.id);
            if (!await archive.recordAsync(options.id, null)) return [];
            await archive.locked(options.id, async () => {
                await archive.claimAsync(options.id, false);
                const record = structuredClone(await archive.recordAsync(options.id));
                if (record.workspaceId !== archive.workspaceId) return;
                record.closed = true;
                await archive.writeRecord(options.id, record);
            });
            return [];
        }
        const stored = this.globalState.storage.get('persisted-atom-state');
        const source = stored && typeof stored === 'object' ? stored : {};
        const state = await archive.migrate(source);
        if (state !== source) await archive.storage.update('persisted-atom-state', state);
        const active = new Set(archive.activeIds);
        for (const entry of this.editorPanels.values()) if (entry.codexTabsDocumentId) active.add(entry.codexTabsDocumentId);
        if (options.action === 'delete') {
            const item = archive.list().find(item => item.id === options.id);
            if (active.has(options.id) || item?.workspaceId !== archive.workspaceId || !item?.canDelete || item.revision !== options.revision) {
                throw new Error('Draft changed or is still open; refresh the list');
            }
            await archive.delete(item.id, options.revision);
        }
        return archive.list().filter(item => !active.has(item.id) && !archive.claimed(item.id)
            && (!item.workspaceId || item.workspaceId === archive.workspaceId));
    });
}

function patchDraftArchiveRenderer(source) {
    const marker = '/*codex-tabs-owned-draft-limits-v1*/';
    if (source.includes(marker)) return source;
    const entries = /if\(([\w$]+)\.maxEntries!=null\)\{let ([\w$]+)=Object\.keys\(([\w$]+)\);/g;
    const matches = [...source.matchAll(entries)];
    if (matches.length !== 1) throw new Error('Unsupported native renderer record entry limit');
    const match = matches[0];
    const replacement = match[0].replace('Object.keys(' + match[3] + ')', 'Object.keys(' + match[3] + ').filter(key=>__codexTabsDraftOwner(key)===undefined)');
    let result = source.replace(match[0], replacement);
    const bytes = /for\(let\[([\w$]+),([\w$]+)\]of Object\.entries\(([\w$]+)\)\.reverse\(\)\)\{let ([\w$]+)=new TextEncoder/g;
    const byteMatches = [...result.matchAll(bytes)];
    if (byteMatches.length !== 1) throw new Error('Unsupported native renderer record byte limit');
    const byteMatch = byteMatches[0];
    result = result.replace(byteMatch[0], byteMatch[0].replace('){let ', '){if(__codexTabsDraftOwner(' + byteMatch[1] + ')!==undefined)continue;let '));
    const owner = DraftArchive.prototype.owner.toString().replace(/^owner\(/, 'function __codexTabsDraftOwner(').replace(/this\.owner\(/g, '__codexTabsDraftOwner(');
    return marker + owner + result;
}
module.exports.patchDraftArchiveRenderer = patchDraftArchiveRenderer;
