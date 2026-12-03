const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Use Cursor's selection. Several versions can coexist in the extensions folder.
function registryEntries(extensionsRoot) {
    let entries;
    try {
        entries = JSON.parse(fs.readFileSync(path.join(extensionsRoot, 'extensions.json'), 'utf8'));
    } catch {
        return null;
    }
    return Array.isArray(entries) ? entries : null;
}

function selectExtension(entries, id, extensionsRoot) {
    if (!entries) return null;
    const matches = entries.filter(entry => entry?.identifier?.id?.toLowerCase() === id.toLowerCase());
    if (matches.length !== 1) return null;
    const entry = matches[0];
    if (entry.location?.scheme && entry.location.scheme !== 'file') return null;
    let dir = entry.location?.fsPath || entry.location?.path;
    if (!dir && entry.relativeLocation && path.basename(entry.relativeLocation) === entry.relativeLocation) {
        dir = path.join(extensionsRoot, entry.relativeLocation);
    }
    if (!dir || !path.isAbsolute(dir) || !entry.version) return null;
    return { dir, version: entry.version };
}

function registeredExtension(id, extensionsRoot = path.join(os.homedir(), '.cursor', 'extensions')) {
    return selectExtension(registryEntries(extensionsRoot), id, extensionsRoot);
}

function identity(entry) {
    const realpath = fs.realpathSync(entry.dir);
    const stat = fs.statSync(realpath);
    return { dir: path.resolve(entry.dir), version: entry.version, realpath, dev: stat.dev, ino: stat.ino };
}

function runtimeGuard(native, producerDir, fingerprint, extensionsRoot) {
    const wrapper = registeredExtension('aogoro.codex-tabs', extensionsRoot);
    if (!wrapper) throw new Error('Registered Codex Tabs producer not found');
    const producer = identity({ dir: producerDir });
    const guard = { native: identity(native), wrapper: identity(wrapper), producer, fingerprint, extensionsRoot };
    assertRuntimeGuard(guard, native.dir, fingerprint);
    return guard;
}

function assertRuntimeGuard(guard, targetDir, fingerprint) {
    if (!guard) return;
    const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
    const root = guard.extensionsRoot || path.join(os.homedir(), '.cursor', 'extensions');
    const entries = registryEntries(root);
    const native = selectExtension(entries, 'openai.chatgpt', root);
    const wrapper = selectExtension(entries, 'aogoro.codex-tabs', root);
    if (!native || !wrapper || guard.fingerprint !== fingerprint ||
        !same(identity(native), guard.native) || !same(identity(wrapper), guard.wrapper) ||
        !same(identity({ dir: targetDir, version: native.version }), guard.native) ||
        !same(identity({ dir: path.join(__dirname, '..') }), guard.producer) ||
        guard.wrapper.realpath !== guard.producer.realpath)
        throw new Error('Codex runtime registration changed; refusing stale target or producer');
}

module.exports = { registeredExtension, runtimeGuard, assertRuntimeGuard };
