'use strict';

// This class is also embedded into the native host bundle. Keep it self-contained.
class DraftArchive {
    constructor(storage, claimsRoot) {
        this.storage = storage;
        this.claimsRoot = claimsRoot;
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
                keys() {
                    let files;
                    try { files = fs.readdirSync(root); } catch (error) { if (error.code === 'ENOENT') return storage.keys().filter(key => !owned(key)); throw error; }
                    return [...storage.keys().filter(key => !owned(key)), ...files.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')).key)];
                },
                async update(key, value) {
                    if (!owned(key)) return storage.update(key, value);
                    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
                    const target = file(key);
                    if (value === undefined) { try { fs.unlinkSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
                    else {
                        const temp = target + '.' + require('node:crypto').randomUUID();
                        const fd = fs.openSync(temp, 'wx', 0o600);
                        try { fs.writeFileSync(fd, JSON.stringify({ key, value })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
                        try { fs.renameSync(temp, target); } finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
                    }
                    const dir = fs.openSync(root, 'r');
                    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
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
    record(id) {
        const record = this.storage.get(this.key(id));
        return record ?? { version: 1, atoms: {} };
    }
    draftAtom(atom) { return /^(?:composer-(?:retained-documents-v1|(?:prompt|pull-request-attachment|presentation-suggestion|response-annotation)-drafts-v[12])|chatgpt-conversation-prompt-drafts-v[12])$/.test(atom); }
    ownedEntries(value) {
        return value && typeof value === 'object' && !Array.isArray(value)
            ? Object.entries(value).filter(([key]) => this.owner(key) !== undefined) : [];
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
            const record = structuredClone(this.record(id));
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
    access(id, record, allowLegacy = false) {
        if (this.claimsRoot && !this.workspaceId) throw new Error('Draft workspace is not configured');
        if (record.workspaceId && this.workspaceId && record.workspaceId !== this.workspaceId) throw new Error('Draft belongs to another workspace');
        if (Object.keys(record.atoms).length && this.claimsRoot && !allowLegacy && !this.activeIds?.has(id)) throw new Error(!record.workspaceId ? 'Legacy draft requires explicit recovery' : 'Draft is not active in this window');
    }
    decorate(atom, shared, id) {
        if (id == null) return shared;
        const record = this.record(id);
        this.access(id, record);
        const owned = record.atoms[atom];
        return owned ? { ...shared, ...owned } : shared;
    }
    async update(state, atom, value, change, reduce) {
        const shared = { ...await this.migrate(state) };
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
            if (!this.storage.get(this.key(id)) && change && Object.values(ownEntries).every(entry => entry == null || entry.delete)) continue;
            await this.locked(id, async () => {
                const record = structuredClone(this.record(id));
                this.access(id, record);
                this.claim(id, true);
                const old = record.atoms[atom] ?? record.atoms[change?.legacyStorageKey] ?? {};
                record.atoms[atom] = change ? reduce(old, { ...change, entries: ownEntries,
                    maxEntries: undefined, maxBytes: undefined }, key => this.decorate(key, shared[key], id))
                    : { ...old, ...ownEntries };
                if (Object.values(record.atoms).every(entries => Object.keys(entries).length === 0)) {
                    await this.storage.update(this.key(id), undefined);
                    this.claim(id, false);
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
        if (result === undefined) delete shared[atom]; else shared[atom] = result;
        return shared;
    }
    snapshot(state, id) {
        const result = { ...state };
        const record = id == null ? null : this.record(id);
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
    }
    claimDirectory(id) {
        const path = require('node:path');
        const hash = require('node:crypto').createHash('sha256').update(id).digest('hex');
        return path.join(this.claimsRoot ?? require('node:os').tmpdir(), 'codex-tabs-draft-claims-v1', hash);
    }
    lease(dir, name = 'lock', depth = 0) {
        if (depth > 8) throw new Error('Draft lock recovery is uncertain');
        const fs = require('node:fs'), path = require('node:path');
        const file = path.join(dir, name);
        const owner = JSON.stringify({ pid: process.pid, token: require('node:crypto').randomBytes(16).toString('hex') });
        const temp = file + '.' + require('node:crypto').randomUUID();
        const fd = fs.openSync(temp, 'wx', 0o600);
        try { fs.writeFileSync(fd, owner); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        try {
            try { fs.linkSync(temp, file); return () => { if (fs.readFileSync(file, 'utf8') === owner) fs.unlinkSync(file); }; }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
            const previousText = fs.readFileSync(file, 'utf8');
            let previous;
            try { previous = JSON.parse(previousText); } catch { throw new Error('Draft lock owner is unknown'); }
            if (!Number.isSafeInteger(previous.pid) || previous.pid <= 0 || !/^[a-f0-9]{32}$/.test(previous.token)) throw new Error('Draft lock owner is unknown');
            try { process.kill(previous.pid, 0); throw new Error('Draft is busy in another window'); }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
            const release = this.lease(dir, name + '.reclaim', depth + 1);
            try {
                if (fs.readFileSync(file, 'utf8') !== previousText) throw new Error('Draft lock changed during recovery');
                fs.unlinkSync(file);
                fs.linkSync(temp, file);
            } finally { release(); }
            return () => { if (fs.readFileSync(file, 'utf8') === owner) fs.unlinkSync(file); };
        } finally { fs.unlinkSync(temp); }
    }
    async locked(id, task) {
        const fs = require('node:fs');
        const dir = this.claimDirectory(id);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const release = this.lease(dir);
        try { return await task(); } finally {
            release();
            try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOTEMPTY') throw error; }
        }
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
            if (this.claimed(id)) throw new Error('Draft is open in another window');
            const record = this.record(id);
            if (expectedRevision != null && record.revision !== expectedRevision) throw new Error('Draft changed in another window; refresh the list');
            await this.storage.update(this.key(id), undefined);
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
    const replacement = `async updatePersistedAtomValue(${atom},${value},${change}){let ${key}=${constants}.PERSISTED_ATOM_STATE;try{await this.enqueueUpdate(${key},async()=>{const archive=__codexTabsArchive(this);const state=await archive.update(this.storage.get(${key})??{},${atom},${value},${change},${reducer});await this.storage.update(${key},state);this.onDidUpdateEntryEmitter.fire({key:${key},value:state});this.pendingPersistedAtomUpdates.set(${atom},state[${atom}])})}finally{this.pendingUpdates.has(${key})||(this.pendingPersistedAtomUpdates.forEach((value,key)=>{this.onDidUpdatePersistedAtomEmitter.fire({key,value})}),this.pendingPersistedAtomUpdates.clear())}}`;
    let result = source.replace(found[0], replacement);
    const sync = /async sendPersistedAtomState\(([\w$]+)\)\{let ([\w$]+)=await this\.readPersistedAtomState\(\);/;
    const match = sync.exec(result);
    if (!match) throw new Error('Unsupported native persisted atom sync');
    result = result.replace(match[0], match[0] + `await this.globalState.enqueueUpdate("persisted-atom-state",async()=>{const archive=__codexTabsArchive(this.globalState);const before=await this.readPersistedAtomState();${match[2]}=await archive.migrate(before);if(${match[2]}!==before)await this.globalState.storage.update("persisted-atom-state",${match[2]})});`);
    const post = /postMessageToWebview\(([\w$]+),([\w$]+)\)\{/;
    const postMatch = post.exec(result);
    if (!postMatch) throw new Error('Unsupported native webview delivery');
    const [, view, message] = postMatch;
    result = result.replace(postMatch[0], postMatch[0] + `if(${message}.type==="persisted-atom-sync"||${message}.type==="persisted-atom-updated"){const panel=this.findPanelByWebview(${view});const id=panel&&this.editorPanels.get(panel)?.codexTabsDocumentId;const archive=__codexTabsArchive(this.globalState);if(id!=null&&(${message}.type==="persisted-atom-sync"||archive.record(id).atoms[${message}.key]!==undefined)){${message}=${message}.type==="persisted-atom-sync"?{...${message},state:archive.snapshot(${message}.state,id)}:{...${message},value:archive.decorate(${message}.key,${message}.value,id),deleted:false}}}`);
    const methods = manageDrafts.toString().replace('async function manageDrafts', 'async codexTabsManageDrafts');
    result = result.replace('async readPersistedAtomState(){', methods + 'async readPersistedAtomState(){');
    return marker + 'const __CodexTabsDraftArchive=' + DraftArchive.toString() + ';function __codexTabsArchive(state){return state.__codexTabsArchive??=new __CodexTabsDraftArchive(state.storage,typeof state.queuedFollowUpsPath==="string"?require("node:path").dirname(state.queuedFollowUpsPath):undefined)};' + result;
}
module.exports.patchDraftArchiveHost = patchDraftArchiveHost;

async function manageDrafts(options = {}) {
    return this.globalState.enqueueUpdate('persisted-atom-state', async () => {
        const archive = __codexTabsArchive(this.globalState);
        if (options.workspaceId) archive.workspaceId = options.workspaceId;
        archive.activeIds ??= new Set();
        async function opened(id, allowLegacy = false) {
            if (!archive.storage.get(archive.key(id))) { archive.activeIds.add(id); return; }
            return archive.locked(id, async () => {
                const record = structuredClone(archive.record(id));
                archive.access(id, record, allowLegacy);
                archive.claim(id, true);
                archive.activeIds.add(id);
                record.workspaceId ??= archive.workspaceId;
                record.closed = false;
                await archive.writeRecord(id, record);
            });
        }
        if (options.action === 'configure') {
            for (const id of options.activeIds ?? []) await opened(id, true);
            return [];
        }
        if (options.action === 'opened') { await opened(options.id, options.recover === true); return []; }
        if (options.action === 'closed') {
            archive.activeIds.delete(options.id);
            if (!archive.storage.get(archive.key(options.id))) return [];
            await archive.locked(options.id, async () => {
                archive.claim(options.id, false);
                const record = structuredClone(archive.record(options.id));
                if (record.workspaceId !== archive.workspaceId) return;
                record.closed = true;
                record.revision = (record.revision ?? 0) + 1;
                await archive.writeRecord(options.id, record);
            });
            return [];
        }
        const source = await this.readPersistedAtomState();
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
