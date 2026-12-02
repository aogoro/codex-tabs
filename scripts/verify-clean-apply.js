#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { patchCodex } = require('../extension');
const { originalFiles, restoreOwnedBackups } = require('../lib/patch-engine');
const { registeredExtension } = require('../lib/registry');
const { locateBundles, checkBundles } = require('./check-bundles');

function verifyCleanApply(codexDir) {
    if (!codexDir) throw new Error('OpenAI Codex is not registered in Cursor.');
    const manifest = fs.readFileSync(path.join(codexDir, 'package.json'), 'utf8');
    const { version } = JSON.parse(manifest);
    const originals = originalFiles(codexDir, version, fs);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tabs-check-'));
    try {
        const files = {};
        const copies = new Map();
        for (const [key, file] of Object.entries(locateBundles(codexDir))) {
            const dest = path.join(tmp, path.relative(codexDir, file));
            if (!copies.has(dest)) {
                const stock = originals.get(file) ?? fs.readFileSync(file, 'utf8');
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.writeFileSync(dest, stock);
                copies.set(dest, stock);
            }
            files[key] = dest;
        }
        fs.writeFileSync(path.join(tmp, 'package.json'), manifest);
        const first = patchCodex(tmp);
        const checks = checkBundles(files, path.join(__dirname, '..', 'extension.js'));
        checks.applied = first.patched;
        checks.syntaxValid = [...copies.keys()].every(file => {
            const type = file === files.host ? 'commonjs' : 'module';
            const check = spawnSync(process.execPath, ['--check', '--input-type=' + type], {input: fs.readFileSync(file), encoding: 'utf8'});
            if (check.status !== 0) console.error(file, check.error?.message || check.stderr);
            return check.status === 0;
        });
        const second = patchCodex(tmp);
        checks.idempotent = !second.patched && second.skipped.length === 0;
        restoreOwnedBackups(tmp);
        checks.rollback = [...copies].every(([file, stock]) => fs.readFileSync(file, 'utf8') === stock);
        return {ok: Object.values(checks).every(Boolean) && first.skipped.length === 0, codexVersion: version, checks, skipped: first.skipped};
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

if (require.main === module) {
    try {
        const result = verifyCleanApply(process.argv[2] || registeredExtension('openai.chatgpt')?.dir);
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
module.exports = { verifyCleanApply };
