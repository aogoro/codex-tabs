'use strict';

const fs = require('node:fs');
const path = require('node:path');

const implementationFiles = ['extension.js', ...['patch-engine', 'targets', 'registry', 'workspace-tabs',
    'panel-slots', 'draft-identity', 'draft-commands', 'draft-archive', 'patch-worker', 'runtime-verification',
    'ui-readiness', 'ui-readiness-probe', 'bundles-1201', 'renderer-1201', 'drafts-1201', 'questions'].map(name => 'lib/' + name + '.js')];

function metadata(file) {
    try {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) throw new Error('Symlink in verified installation');
        return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs];
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

// Only the small owned set is walked here. Asset discovery and content hashes
// belong to the isolated worker; the host only compares its verified receipt.
function installationMetadata(root, files = []) {
    const names = new Set(['', 'package.json', 'out', 'out/extension.js', 'webview', 'webview/assets',
        '.codex-tabs', '.codex-tabs/manifest.json', '.codex-tabs/owner.json', '.codex-tabs/journal.json', '.codex-tabs.lock']);
    for (const relative of files) {
        if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(path.sep).some(part => !part || part === '..')) throw new Error('Invalid verified path');
        let current = '';
        for (const part of relative.split(path.sep)) {
            current = current ? path.join(current, part) : part;
            names.add(current);
        }
    }
    return JSON.stringify([...names].sort().map(name => [name, metadata(path.join(root, name))]));
}

function implementationMetadata(root = path.join(__dirname, '..')) {
    return JSON.stringify(implementationFiles.map(file => [file, metadata(path.join(root, file))]));
}

module.exports = { installationMetadata, implementationMetadata, implementationFiles };
