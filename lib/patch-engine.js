'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATE = '.codex-tabs';
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

// Audited legacy install: both sides must match, not just the filename or marker.
const LEGACY = [
    ['out/extension.js', '80f5bc329c39b5f545972a2036ae6916e0b402174f06c61934b80b49f229c153', 'e5e2a1aa5e46435fe09129c5b2ad768e2ef340b33734408c329e5dcb970707bd'],
    ['webview/assets/app-initial-5e0f1e6c7c14.js', 'b103d5e26b44f1da3036c78737fd64d0652649606729a7519a61643249869dea', '2cc0da4eb3a44221c89635b2badca3ea51287b980b561f89d87b564903272c23'],
    ['webview/assets/app-initial-76cafbf16fdf.js', '0c3f63cb14dd1946443a1380ab9de5d025fee493eb38a4a775def1025fc2a2ee', 'bd9de6ae455df658a6921e7ceb3906b99dbaf207c1d72d0e624a1445b5cfafd2'],
];

function originalFiles(root, version, io) {
    const originals = new Map();
    const state = readState(root);
    for (const entry of state.files) {
        const file = safePath(root, entry.file);
        const current = io.readFileSync(file, 'utf8');
        if (![entry.appliedHash, entry.originalHash].includes(hash(current))) {
            throw new Error('Owned Codex file changed externally: ' + entry.file + '; restore the matching Codex version before retrying');
        }
        originals.set(file, io.readFileSync(safePath(root, entry.backup), 'utf8'));
    }
    if (state.files.length || version !== '26.1123.91003') return originals;
    for (const [relative, originalHash, appliedHash] of LEGACY) {
        const file = path.join(root, relative);
        if (!io.existsSync(file)) continue;
        const currentHash = hash(io.readFileSync(file, 'utf8'));
        if (currentHash !== appliedHash) continue;
        const backup = file + '.bak';
        if (!io.existsSync(backup) || hash(io.readFileSync(backup, 'utf8')) !== originalHash) {
            throw new Error('Legacy backup is missing or unrecognised: ' + relative + '; reinstall Codex before retrying');
        }
        originals.set(file, io.readFileSync(backup, 'utf8'));
    }
    return originals;
}

function safePath(root, relative) {
    if (fs.lstatSync(root).isSymbolicLink()) throw new Error('Symlink installation root is forbidden for patch transactions');
    if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(path.sep).some(part => part === '..' || !part)) throw new Error('Invalid backup path');
    const file = path.resolve(root, relative);
    if (!file.startsWith(path.resolve(root) + path.sep)) throw new Error('Backup path escapes installation');
    let current = root;
    for (const part of relative.split(path.sep)) {
        current = path.join(current, part);
        try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Symlinks are forbidden in Codex Tabs state and targets'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return file;
}

function statePath(root, name) { return safePath(root, path.join(STATE, name)); }

function validateState(root, state, checkBackups = true) {
    if (![1, 2].includes(state.version) || !Array.isArray(state.files)) throw new Error('Unknown Codex Tabs backup manifest');
    const seen = new Set();
    for (const entry of state.files) {
        if (seen.has(entry.file) || entry.file.startsWith(STATE) || !/^[a-f0-9]{64}$/.test(entry.originalHash) || !/^[a-f0-9]{64}$/.test(entry.appliedHash)) throw new Error('Invalid backup entry');
        seen.add(entry.file);
        safePath(root, entry.file);
        if (!new RegExp('^\\.codex-tabs/[a-f0-9]{64}\\.original$').test(entry.backup)) throw new Error('Invalid owned backup path');
        const backup = safePath(root, entry.backup);
        if (checkBackups && hash(fs.readFileSync(backup)) !== entry.originalHash) throw new Error('Backup integrity failed: ' + entry.file);
    }
    return state;
}

function readManifest(root) {
    const owner = statePath(root, 'owner.json');
    if (fs.existsSync(owner)) {
        const value = JSON.parse(fs.readFileSync(owner, 'utf8'));
        if (value.owner !== 'codex-tabs' || ![1, 2].includes(value.version)) throw new Error('Unrecognised state directory owner');
    }
    const file = statePath(root, 'manifest.json');
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function readState(root, checkBackups = true) {
    const manifest = readManifest(root);
    return manifest ? validateState(root, JSON.parse(manifest), checkBackups) : { version: 1, files: [] };
}

function snapshot() {
    const reads = new Map();
    const writes = new Map();
    const directories = new Map();
    const io = Object.create(fs);
    io.readFileSync = (file, encoding) => {
        file = path.resolve(file);
        if (!reads.has(file)) reads.set(file, fs.readFileSync(file, 'utf8'));
        const value = writes.has(file) ? writes.get(file) : reads.get(file);
        if (encoding === 'utf8') return value;
        return encoding ? Buffer.from(value).toString(typeof encoding === 'string' ? encoding : encoding.encoding) : Buffer.from(value);
    };
    io.writeFileSync = (file, text) => {
        file = path.resolve(file);
        io.readFileSync(file);
        writes.set(file, text);
    };
    io.probeTextSync = (file, retain) => {
        if (!retain) return io.readFileSync(file, 'utf8');
        file = path.resolve(file);
        const stock = reads.get(file) ?? fs.readFileSync(file, 'utf8');
        const text = writes.get(file) ?? stock;
        if (retain(text)) reads.set(file, stock);
        return text;
    };
    io.readdirSync = (dir) => {
        if (!directories.has(dir)) directories.set(dir, fs.readdirSync(dir));
        return directories.get(dir);
    };
    return { io, reads, writes, directories };
}

function syncDirectory(dir) {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function durableFile(file, text, mode = 0o600) {
    const fd = fs.openSync(file, 'wx', mode);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicWrite(file, text) {
    const temp = `${file}.codex-tabs-${crypto.randomBytes(8).toString('hex')}`;
    try {
        durableFile(temp, text, fs.existsSync(file) ? fs.statSync(file).mode : 0o600);
        fs.renameSync(temp, file);
        syncDirectory(path.dirname(file));
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

function lease(root, relative, depth = 0) {
    if (depth > 8) throw new Error('Lock recovery chain is uncertain; preserving all files');
    const file = safePath(root, relative);
    const owner = { pid: process.pid, token: crypto.randomBytes(16).toString('hex') };
    const text = JSON.stringify(owner);
    const temp = `${file}.${owner.token}`;
    durableFile(temp, text);
    try {
        try { fs.linkSync(temp, file); return () => { if (fs.readFileSync(file, 'utf8') === text) fs.unlinkSync(file); }; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const previousText = fs.readFileSync(file, 'utf8');
        let previous;
        try { previous = JSON.parse(previousText); } catch { throw new Error('Codex Tabs patch transaction is busy or lock owner is unrecognised; preserving it'); }
        if (!Number.isSafeInteger(previous.pid) || previous.pid <= 0 || !/^[a-f0-9]{32}$/.test(previous.token)) throw new Error('Unrecognised Codex Tabs lock');
        try { process.kill(previous.pid, 0); throw new Error('Codex Tabs patch transaction is busy'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
        const release = lease(root, relative + '.reclaim', depth + 1);
        try {
            if (fs.readFileSync(file, 'utf8') !== previousText) throw new Error('Codex Tabs lock changed during recovery');
            fs.unlinkSync(file);
            fs.linkSync(temp, file);
        } finally { release(); }
        return () => { if (fs.readFileSync(file, 'utf8') === text) fs.unlinkSync(file); };
    } finally { fs.unlinkSync(temp); }
}

function withLock(root, callback) {
    const release = lease(root, '.codex-tabs.lock');
    try { return callback(); } finally { release(); }
}

function assertUnchanged(files) {
    for (const entry of files) {
        if (fs.readFileSync(entry.file, 'utf8') !== entry.before) throw new Error(`Codex changed during patch preparation: ${entry.file}`);
    }
}

function readJournal(root) {
    const file = statePath(root, 'journal.json');
    if (!fs.existsSync(file)) return null;
    const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (![1, 2].includes(journal.version) || !Array.isArray(journal.files) || !Array.isArray(journal.originals)) throw new Error('Invalid transaction journal');
    if (journal.previousManifest !== null) validateState(root, journal.previousManifest, false);
    validateState(root, journal.nextManifest, false);
    const seen = new Set();
    for (const entry of journal.files) {
        if (seen.has(entry.file) || entry.file.startsWith(STATE) || typeof entry.before !== 'string' || hash(entry.before) !== entry.beforeHash || !/^[a-f0-9]{64}$/.test(entry.afterHash)) throw new Error('Invalid transaction file');
        seen.add(entry.file);
        safePath(root, entry.file);
    }
    for (const entry of journal.originals) {
        if (typeof entry.text !== 'string' || hash(entry.text) !== entry.hash || !journal.nextManifest.files.some(item => item.backup === entry.backup && item.originalHash === entry.hash)) throw new Error('Invalid journal original');
        safePath(root, entry.backup);
    }
    return journal;
}

function recoverLocked(root, beforeWrite) {
    const journal = readJournal(root);
    if (!journal) return false;
    const manifest = statePath(root, 'manifest.json');
    const current = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : null;
    const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
    if (!same(current, journal.previousManifest) && !same(current, journal.nextManifest)) throw new Error('Manifest changed during interrupted transaction; preserving journal and backups');
    const states = journal.files.map(entry => ({ entry, actual: hash(fs.readFileSync(safePath(root, entry.file))) }));
    if (states.some(({ entry, actual }) => actual !== entry.beforeHash && actual !== entry.afterHash)) throw new Error('Foreign changes during recovery; preserving journal and backups');
    const committed = same(current, journal.nextManifest) && states.every(({ entry, actual }) => actual === entry.afterHash);
    if (committed) readState(root);
    beforeWrite?.();
    if (!committed) {
        for (const { entry, actual } of states.reverse()) {
            if (actual === entry.beforeHash) continue;
            const file = safePath(root, entry.file);
            if (hash(fs.readFileSync(file)) !== actual) throw new Error('Foreign change while recovering; preserving journal');
            atomicWrite(file, entry.before);
        }
        if (journal.previousManifest) atomicWrite(manifest, JSON.stringify(journal.previousManifest, null, 2));
        else if (fs.existsSync(manifest)) { fs.unlinkSync(manifest); syncDirectory(path.dirname(manifest)); }
    }
    fs.unlinkSync(statePath(root, 'journal.json'));
    syncDirectory(safePath(root, STATE));
    return true;
}

function recoverPending(root, { beforeWrite } = {}) {
    assertFresh(undefined, root);
    beforeWrite?.();
    if (!fs.existsSync(statePath(root, 'journal.json')) && !fs.existsSync(safePath(root, '.codex-tabs.lock'))) return false;
    return withLock(root, () => { assertFresh(undefined, root); beforeWrite?.(); return recoverLocked(root, beforeWrite); });
}

function ensureState(root, journal) {
    const dir = safePath(root, STATE);
    if (fs.existsSync(dir)) {
        if (!fs.existsSync(statePath(root, 'manifest.json')) && !fs.existsSync(statePath(root, 'owner.json'))) throw new Error('Unowned .codex-tabs directory; preserving it');
        // Fence v1 clients before publishing any recoverable transaction.
        atomicWrite(statePath(root, 'owner.json'), JSON.stringify({ owner: 'codex-tabs', version: 2 }));
        atomicWrite(statePath(root, 'journal.json'), JSON.stringify(journal));
        return;
    }
    const stage = `${dir}.stage-${crypto.randomBytes(8).toString('hex')}`;
    fs.mkdirSync(stage, { mode: 0o700 });
    durableFile(path.join(stage, 'owner.json'), JSON.stringify({ owner: 'codex-tabs', version: 2 }));
    durableFile(path.join(stage, 'journal.json'), JSON.stringify(journal));
    syncDirectory(stage);
    fs.renameSync(stage, dir);
    syncDirectory(root);
}

function transact(root, files, nextManifest, originals = [], validateDiscovery, beforeWrite) {
    assertFresh(undefined, root);
    assertUnchanged(files);
    const manifest = statePath(root, 'manifest.json');
    const previousManifest = fs.existsSync(manifest) ? readState(root) : null;
    const journal = { version: 2, previousManifest, nextManifest, originals,
        files: files.map(entry => ({ file: path.relative(root, entry.file), before: entry.before, beforeHash: hash(entry.before), afterHash: hash(entry.after) })) };
    // The durable journal becomes visible before any backup or target changes.
    beforeWrite?.();
    ensureState(root, journal);
    readJournal(root);
    try {
        for (const entry of originals) {
            const backup = safePath(root, entry.backup);
            if (fs.existsSync(backup)) {
                if (hash(fs.readFileSync(backup)) !== entry.hash) throw new Error('Backup collision; preserving original');
            } else durableFile(backup, entry.text);
        }
        syncDirectory(safePath(root, STATE));
        for (const entry of files) {
            assertUnchanged([entry]);
            atomicWrite(entry.file, entry.after);
        }
        validateDiscovery?.();
        atomicWrite(manifest, JSON.stringify(nextManifest, null, 2));
        fs.unlinkSync(statePath(root, 'journal.json'));
        syncDirectory(safePath(root, STATE));
    } catch (error) {
        try { recoverLocked(root); }
        catch (recovery) { error.message += '; rollback incomplete: ' + recovery.message; }
        // Originals and journal remain available whenever recovery is uncertain.
        throw error;
    }
}

function commitPlan(root, report, originals, observations, { beforeWrite } = {}) {
    if (report.plan?.producerFingerprint !== loadedFingerprint) throw new Error('Unrecognised or stale Codex Tabs planner; reload the extension before patching');
    assertFresh(report.plan?.fingerprint, root);
    beforeWrite?.();
    return withLock(root, () => {
        assertFresh(report.plan?.fingerprint, root);
        beforeWrite?.();
        recoverLocked(root, beforeWrite);
        assertUnchanged(observations);
        if (report.plan?.inventory && JSON.stringify(assetInventory(root)) !== JSON.stringify(report.plan.inventory)) throw new Error('Codex assets changed during patch preparation');
        for (const [dir, names] of report.plan?.directories || []) {
            if (JSON.stringify(fs.readdirSync(dir).sort()) !== JSON.stringify([...names].sort())) throw new Error('Codex assets changed during patch preparation: ' + dir);
        }
        const state = readState(root);
        const next = { version: 2, codexVersion: report.codexVersion, implementation: report.plan?.fingerprint,
            complete: report.skipped?.length === 0, files: [] };
        const backups = [];
        for (const [file, original] of originals) {
            const relative = path.relative(root, file);
            safePath(root, relative);
            const old = state.files.find(entry => entry.file === relative);
            const backup = old?.backup || path.join(STATE, hash(relative) + '.original');
            const after = report.files.find(entry => entry.file === file)?.after ?? fs.readFileSync(file, 'utf8');
            next.files.push({ file: relative, backup, originalHash: hash(original), appliedHash: hash(after) });
            backups.push({ backup, hash: hash(original), text: original });
        }
        // Cache the discovery result that produced this plan. A concurrent
        // native update must require a fresh plan, even if it lands during commit.
        const ownedAssets = new Set(next.files.map(entry => entry.file));
        next.inventory = report.plan.inventory.map(entry =>
            ownedAssets.has('webview/assets/' + entry[0]) ? [entry[0]] : entry);
        transact(root, report.files, next, backups, () => {
            if (JSON.stringify(assetInventory(root, next.files)) !== JSON.stringify(next.inventory))
                throw new Error('Codex assets changed during patch commit');
        }, beforeWrite);
        return report;
    });
}

function validateJavaScript(files) {
    const modules = [];
    for (const entry of files) {
        if (!entry.file.endsWith('.js')) continue;
        if (path.basename(path.dirname(entry.file)) === 'out') {
            new (require('node:vm').Script)(require('node:module').wrap(entry.after), { filename: entry.file });
        } else modules.push(entry);
    }
    if (!modules.length) return;
    const script = 'const fs=require("fs"),vm=require("vm");for(const entry of JSON.parse(fs.readFileSync(0,"utf8")))new vm.SourceTextModule(entry.after,{identifier:entry.file});';
    const result = require('node:child_process').spawnSync(process.execPath,
        ['--experimental-vm-modules', '-e', script],
        { input: JSON.stringify(modules), encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30000, maxBuffer: 1024 * 1024 });
    if (result.status !== 0) throw new Error('Invalid webview JavaScript: ' + (result.error?.message || result.stderr));
}

function implementationFingerprint(root = path.join(__dirname, '..')) {
    return hash(require('./runtime-verification').implementationFiles
        .map(file => hash(fs.readFileSync(path.join(root, file)))).join(':'));
}

const loadedFingerprint = implementationFingerprint();
function assertFresh(expected = loadedFingerprint, targetRoot) {
    if (expected !== loadedFingerprint || implementationFingerprint() !== loadedFingerprint) throw new Error('Codex Tabs implementation changed on disk; reload the extension before patching');
    const registry = require('./registry');
    const codex = targetRoot && registry.registeredExtension('openai.chatgpt');
    const registered = codex && fs.realpathSync(codex.dir) === fs.realpathSync(targetRoot) && registry.registeredExtension('aogoro.codex-tabs');
    if (registered && implementationFingerprint(registered.dir) !== loadedFingerprint) throw new Error('A different Codex Tabs implementation is registered; use the registered checkout and reload the extension');
    return loadedFingerprint;
}

function assetInventory(root, owned = []) {
    const ownedPaths = new Set(owned.map(entry => entry.file));
    function list(prefix) {
        const relative = 'webview/assets' + (prefix ? '/' + prefix : '');
        const dir = safePath(root, relative);
        if (prefix && !fs.existsSync(dir)) return [];
        const before = fs.lstatSync(dir);
        const entries = fs.readdirSync(dir).filter(name => name.endsWith('.js')).sort().map(name => {
            const stat = fs.lstatSync(path.join(dir, name));
            if (stat.isSymbolicLink()) throw new Error('Symlinks are forbidden in Codex Tabs state and targets');
            const key = prefix ? prefix + '/' + name : name;
            if (ownedPaths.has('webview/assets/' + key)) return [key];
            return [key, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino];
        });
        const after = fs.lstatSync(safePath(root, relative));
        if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs)
            throw new Error('Codex assets changed during inventory');
        return entries;
    }

    const inventory = list('');
    inventory.push(...list('async'));
    return inventory;
}

function fastReport(root, codexVersion, fingerprint, { allowIncomplete = false } = {}) {
    assertFresh(fingerprint);
    if (fs.existsSync(statePath(root, 'journal.json')) || fs.existsSync(safePath(root, '.codex-tabs.lock'))) return null;
    const manifest = readManifest(root);
    if (!manifest) return null;
    const state = validateState(root, JSON.parse(manifest), false);
    if (state.version !== 2 || (!state.complete && !allowIncomplete) || state.codexVersion !== codexVersion || state.implementation !== fingerprint || !state.files.length) return null;
    const inventory = assetInventory(root, state.files);
    if (!Array.isArray(state.inventory) || inventory.length !== state.inventory.length) return null;
    for (let i = 0; i < inventory.length; i++) {
        const actual = inventory[i], saved = state.inventory[i];
        if (!Array.isArray(saved) || saved.length !== actual.length || actual.some((value, j) => value !== saved[j])) return null;
    }
    for (const entry of state.files) {
        if (hash(fs.readFileSync(safePath(root, entry.file))) !== entry.appliedHash || hash(fs.readFileSync(safePath(root, entry.backup))) !== entry.originalHash) return null;
    }
    if (fs.existsSync(statePath(root, 'journal.json')) || fs.existsSync(safePath(root, '.codex-tabs.lock'))) return null;
    const latest = readManifest(root);
    if (!latest || !manifest.equals(latest)) return null;
    // The manifest bytes are stable. Recheck the paths in case a parent became a symlink.
    validateState(root, state, false);
    return { patched: false, skipped: [], files: [], codexVersion, fastPath: true };
}

function restoreOwnedBackups(root, { dryRun = false } = {}) {
    assertFresh(undefined, dryRun ? undefined : root);
    const run = () => {
        assertFresh(undefined, dryRun ? undefined : root);
        if (!dryRun) recoverLocked(root);
        else if (fs.existsSync(statePath(root, 'journal.json'))) throw new Error('Pending transaction requires recovery before dry-run');
        const state = readState(root);
        const files = state.files.length ? state.files.map(entry => {
            const file = safePath(root, entry.file);
            const before = fs.readFileSync(file, 'utf8');
            if (![entry.appliedHash, entry.originalHash].includes(hash(before))) throw new Error('Refusing to overwrite modified file: ' + entry.file);
            return { file, before, after: fs.readFileSync(safePath(root, entry.backup), 'utf8') };
        }) : [...originalFiles(root, JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, fs)]
            .map(([file, after]) => ({ file, before: fs.readFileSync(file, 'utf8'), after }));
        const changed = files.filter(entry => entry.before !== entry.after);
        if (!dryRun && changed.length) {
            const next = { ...state, version: 2, complete: false };
            const backups = files.map(entry => ({ backup: path.join(STATE, hash(path.relative(root, entry.file)) + '.original'), hash: hash(entry.after), text: entry.after }));
            if (!state.files.length) next.files = files.map((entry, index) => ({ file: path.relative(root, entry.file), backup: backups[index].backup, originalHash: hash(entry.after), appliedHash: hash(entry.before) }));
            transact(root, changed, next, backups);
        }
        return { codexDir: root, restored: changed.map(entry => path.relative(root, entry.file)), dryRun };
    };
    return dryRun ? run() : withLock(root, run);
}

module.exports = { originalFiles, hash, readState, safePath, snapshot, commitPlan, restoreOwnedBackups, recoverPending, fastReport, implementationFingerprint, assertFresh, assetInventory, validateJavaScript, loadedFingerprint };
