const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Use Cursor's selection. Several versions can coexist in the extensions folder.
function registeredExtension(id, extensionsRoot = path.join(os.homedir(), '.cursor', 'extensions')) {
    let entries;
    try {
        entries = JSON.parse(fs.readFileSync(path.join(extensionsRoot, 'extensions.json'), 'utf8'));
    } catch {
        return null;
    }
    if (!Array.isArray(entries)) return null;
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

module.exports = { registeredExtension };
