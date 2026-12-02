#!/usr/bin/env node
'use strict';

const targets = require('../lib/targets');
const { patchCodex } = require('../extension');

try {
    const dryRun = process.argv.includes('--dry-run');
    const explicit = process.argv.find((arg, index) => index > 1 && !arg.startsWith('--'));
    const codexDir = explicit || targets.findCodexExtDir();
    if (!codexDir) throw new Error('Registered OpenAI Codex extension not found');
    const report = patchCodex(codexDir, { dryRun });
    console.log(JSON.stringify({ codexDir, codexVersion: report.codexVersion, dryRun,
        patched: report.patched, files: report.files.map((entry) => entry.file), skipped: report.skipped }, null, 2));
    if (report.skipped.length) process.exitCode = 1;
} catch (error) {
    console.error('PATCH_FAILED:', error.message);
    process.exitCode = 1;
}
