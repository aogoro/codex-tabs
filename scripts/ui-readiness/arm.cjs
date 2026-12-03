#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { registeredExtension } = require('../../lib/registry');
const { readState, safePath, hash, implementationFingerprint } = require('../../lib/patch-engine');

function armInstallation(root) {
    if (!root || !path.isAbsolute(root) || fs.realpathSync(root) !== root) throw new Error('Registered installation must be a canonical directory');
    const owner = JSON.parse(fs.readFileSync(safePath(root, '.codex-tabs/owner.json'), 'utf8'));
    if (owner.owner !== 'codex-tabs' || ![1, 2].includes(owner.version)) throw new Error('Unrecognized Codex Tabs state owner');
    const state = readState(root);
    const fingerprint = implementationFingerprint();
    if (!state.complete || state.version !== 2 || state.implementation !== fingerprint
        || state.codexVersion !== '26.1123.92249') throw new Error('Install and verify this supported probe build before arming');
    for (const entry of state.files) {
        if (hash(fs.readFileSync(safePath(root, entry.file))) !== entry.appliedHash) throw new Error('Installed patch fingerprint changed');
    }
    const directory = safePath(root, '.codex-tabs');
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) throw new Error('State directory ownership mismatch');
    const flag = safePath(root, '.codex-tabs/ui-readiness.arm');
    if (fs.existsSync(flag)) {
        const existing = fs.lstatSync(flag);
        if (existing.isFile() && existing.size === 0 && existing.uid === process.getuid?.()
            && (existing.mode & 0o077) === 0 && Date.now() - existing.mtimeMs > 86400000) fs.unlinkSync(flag);
    }
    const fd = fs.openSync(flag, 'wx', 0o600);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return { armed: true, expiresAfterHours: 24, maximumViewsPerSurface: 2, implementationFingerprint: fingerprint };
}

if (require.main === module) {
    try {
        const installed = registeredExtension('openai.chatgpt');
        if (!installed) throw new Error('Codex is not registered in Cursor');
        console.log(JSON.stringify(armInstallation(installed.dir)));
    } catch (error) {
        console.error(error.code === 'EEXIST' ? 'Readiness is already armed; the next eligible provider consumes the flag' : error.message);
        process.exitCode = 1;
    }
}
module.exports = { armInstallation };
