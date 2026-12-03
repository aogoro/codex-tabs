#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { registeredExtension } = require('../lib/registry');
const { locateBundles, checkBundles } = require('./check-bundles');
const engine = require('../lib/patch-engine');

function verifyInstalled(source = path.join(__dirname, '..')) {
    const wrapper = registeredExtension('aogoro.codex-tabs');
    const codex = registeredExtension('openai.chatgpt');
    if (!wrapper || !codex) throw new Error('Cursor must register both aogoro.codex-tabs and openai.chatgpt.');
    const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    const state = engine.readState(codex.dir);
    const fingerprint = engine.assertFresh();
    const checks = {
        linkedCheckout: fs.lstatSync(wrapper.dir).isSymbolicLink() && fs.realpathSync(source) === fs.realpathSync(wrapper.dir),
        registeredVersion: pkg.version === wrapper.version,
        ownedImplementation: state.version === 2 && state.implementation === fingerprint,
        ownedFiles: !!engine.fastReport(codex.dir, codex.version, fingerprint),
        ...checkBundles(locateBundles(codex.dir), path.join(wrapper.dir, 'extension.js')),
    };
    return { ok: Object.values(checks).every(Boolean), source: fs.realpathSync(source), wrapper, codex, checks };
}

if (require.main === module) {
    try {
        const result = verifyInstalled(process.argv[2]);
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
module.exports = { verifyInstalled };
