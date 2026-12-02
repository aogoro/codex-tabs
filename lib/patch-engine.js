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
    if (typeof relative !== 'string' || path.isAbsolute(relative)) throw new Error('Invalid backup path');
    const file = path.resolve(root, relative);
    if (!file.startsWith(path.resolve(root) + path.sep)) throw new Error('Backup path escapes installation');
    // Never follow a symlink outside the installation, including parent dirs.
    if (!fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep)) throw new Error('Backup symlink escapes installation');
    return file;
}

function readState(root) {
    const file = path.join(root, STATE, 'manifest.json');
    if (!fs.existsSync(file)) return { version: 1, files: [] };
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.version !== 1 || !Array.isArray(state.files)) throw new Error('Unknown Codex Tabs backup manifest');
    const seen = new Set();
    for (const entry of state.files) {
        if (seen.has(entry.file)) throw new Error('Duplicate backup entry');
        seen.add(entry.file);
        const original = fs.readFileSync(safePath(root, entry.backup), 'utf8');
        safePath(root, entry.file);
        if (hash(original) !== entry.originalHash) throw new Error(`Backup integrity failed: ${entry.file}`);
    }
    return state;
}

function snapshot() {
    const reads = new Map();
    const writes = new Map();
    const directories = new Map();
    const texts = new Map();
    const io = Object.create(fs);
    io.readFileSync = (file, encoding) => {
        file = path.resolve(file);
        if (!reads.has(file)) reads.set(file, fs.readFileSync(file));
        if (encoding === 'utf8') {
            if (writes.has(file)) return writes.get(file);
            if (!texts.has(file)) texts.set(file, reads.get(file).toString('utf8'));
            return texts.get(file);
        }
        const value = writes.has(file) ? Buffer.from(writes.get(file)) : reads.get(file);
        return encoding ? value.toString(typeof encoding === 'string' ? encoding : encoding.encoding) : value;
    };
    io.writeFileSync = (file, text) => {
        file = path.resolve(file);
        io.readFileSync(file);
        writes.set(file, text);
    };
    io.readdirSync = (dir) => {
        if (!directories.has(dir)) directories.set(dir, fs.readdirSync(dir));
        return directories.get(dir);
    };
    return { io, reads, writes };
}

function atomicWrite(file, text) {
    const temp = `${file}.codex-tabs-${crypto.randomBytes(8).toString('hex')}`;
    try {
        fs.writeFileSync(temp, text, { flag: 'wx', mode: fs.existsSync(file) ? fs.statSync(file).mode : 0o600 });
        fs.renameSync(temp, file);
    } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
}

function withLock(root, callback) {
    const lock = path.join(root, '.codex-tabs.lock');
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch (error) {
        if (error.code === 'EEXIST') throw new Error('Codex Tabs patch transaction is busy; retry after the other window finishes');
        throw error;
    }
    try { return callback(); }
    finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

function assertUnchanged(files) {
    for (const entry of files) {
        if (fs.readFileSync(entry.file, 'utf8') !== entry.before) {
            throw new Error(`Codex changed during patch preparation: ${entry.file}`);
        }
    }
}

function commitFiles(files, finish) {
    assertUnchanged(files);
    const applied = [];
    try {
        for (const entry of files) {
            assertUnchanged([entry]);
            atomicWrite(entry.file, entry.after);
            applied.push(entry);
        }
        finish();
    } catch (error) {
        const failures = [];
        for (const entry of applied.reverse()) {
            try {
                // A foreign writer must never be overwritten by rollback.
                if (fs.readFileSync(entry.file, 'utf8') !== entry.after) throw new Error('file changed concurrently');
                atomicWrite(entry.file, entry.before);
            } catch (rollback) { failures.push(`${entry.file}: ${rollback.message}`); }
        }
        if (failures.length) error.message += `; rollback incomplete: ${failures.join('; ')}`;
        throw error;
    }
}

function commitPlan(root, report, originals, observations) {
    return withLock(root, () => {
        assertUnchanged(observations);
        const state = readState(root);
        const dir = path.join(root, STATE);
        if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, 'manifest.json'))) {
            throw new Error('Unowned .codex-tabs directory; preserving it');
        }
        let createdDir = false;
        const created = [];
        const next = { version: 1, files: [] };
        try {
            if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { mode: 0o700 }); createdDir = true; }
            for (const [file, original] of originals) {
                const relative = path.relative(root, file);
                safePath(root, relative);
                const old = state.files.find((entry) => entry.file === relative);
                const name = `${hash(relative)}.original`;
                const backup = path.join(dir, name);
                if (!old) {
                    fs.writeFileSync(backup, original, { flag: 'wx', mode: 0o600 });
                    created.push(backup);
                }
                const after = report.files.find((entry) => entry.file === file);
                next.files.push({ file: relative, backup: old ? old.backup : path.join(STATE, name), originalHash: hash(original), appliedHash: hash(after ? after.after : fs.readFileSync(file, 'utf8')) });
            }
            const manifest = path.join(dir, 'manifest.json');
            commitFiles(report.files, () => {
                atomicWrite(manifest, JSON.stringify(next, null, 2));
            });
        } catch (error) {
            for (const file of created) fs.unlinkSync(file);
            if (createdDir) fs.rmdirSync(dir);
            throw error;
        }
        return report;
    });
}

function restoreOwnedBackups(root, { dryRun = false } = {}) {
    const run = () => {
        const state = readState(root);
        if (!state.files.length) {
            const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
            const legacy = originalFiles(root, version, fs);
            const files = [...legacy].map(([file, after]) => ({ file, before: fs.readFileSync(file, 'utf8'), after }));
            if (!dryRun) commitFiles(files, () => {});
            return { codexDir: root, restored: files.map((entry) => path.relative(root, entry.file)), dryRun };
        }
        const files = state.files.map((entry) => {
            const file = safePath(root, entry.file);
            const before = fs.readFileSync(file, 'utf8');
            const after = fs.readFileSync(safePath(root, entry.backup), 'utf8');
            if (![entry.appliedHash, entry.originalHash].includes(hash(before))) throw new Error(`Refusing to overwrite modified file: ${entry.file}`);
            return { file, before, after };
        }).filter((entry) => entry.before !== entry.after);
        if (!dryRun) commitFiles(files, () => {});
        return { codexDir: root, restored: files.map((entry) => path.relative(root, entry.file)), dryRun };
    };
    return dryRun ? run() : withLock(root, run);
}

module.exports = { originalFiles, hash, readState, safePath, snapshot, commitPlan, restoreOwnedBackups };
