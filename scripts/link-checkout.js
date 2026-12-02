#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registeredExtension } = require('../lib/registry');

function linkCheckout(source = path.join(__dirname, '..'), cursorRoot = path.join(os.homedir(), '.cursor')) {
    source = fs.realpathSync(source);
    const extensionRoot = path.join(cursorRoot, 'extensions');
    const registration = registeredExtension('aogoro.codex-tabs', extensionRoot);
    if (!registration || path.dirname(registration.dir) !== extensionRoot) {
        throw new Error('Install the Codex Tabs VSIX in Cursor before linking this checkout.');
    }
    const installed = registration.dir;
    const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    if (pkg.publisher + '.' + pkg.name !== 'aogoro.codex-tabs' || pkg.version !== registration.version) {
        throw new Error('Checkout and registered extension must have the same ID and version.');
    }
    if (!fs.existsSync(path.join(source, '.git'))) throw new Error('Expected a Git checkout.');
    if (fs.lstatSync(installed).isSymbolicLink()) {
        if (fs.realpathSync(installed) !== source) throw new Error('Registered path already links to a different checkout.');
        return { installed, source, linked: true };
    }
    if (source === installed || source.startsWith(installed + path.sep) || installed.startsWith(source + path.sep)) {
        throw new Error('The checkout must be separate from the installed extension directory.');
    }

    // Keep VSIX registration metadata reachable through the link. A normal Git
    // checkout does not include the installer-generated .vsixmanifest.
    const manifest = '.vsixmanifest';
    const metadata = fs.readFileSync(path.join(installed, manifest));
    const localManifest = path.join(source, manifest);
    if (fs.existsSync(localManifest)) {
        if (!fs.readFileSync(localManifest).equals(metadata)) throw new Error('Checkout has a different VSIX manifest.');
    } else {
        fs.writeFileSync(localManifest, metadata, {flag: 'wx', mode: 0o600});
    }
    const backupRoot = path.join(cursorRoot, 'codex-tabs-backups');
    fs.mkdirSync(backupRoot, {recursive: true, mode: 0o700});
    const backup = path.join(fs.mkdtempSync(path.join(backupRoot, 'install-')), path.basename(installed));
    fs.renameSync(installed, backup);
    try {
        fs.symlinkSync(source, installed, 'dir');
    } catch (error) {
        if (!fs.existsSync(installed)) fs.renameSync(backup, installed);
        throw error;
    }
    return { installed, source, linked: true, backup };
}

if (require.main === module) {
    try {
        console.log(JSON.stringify(linkCheckout(), null, 2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
module.exports = { linkCheckout };
