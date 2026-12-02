#!/usr/bin/env node
'use strict';

const targets = require('../lib/targets');
const { restoreOwnedBackups } = require('../lib/patch-engine');

try {
    const dryRun = process.argv.includes('--dry-run');
    const explicit = process.argv.find((arg, index) => index > 1 && !arg.startsWith('--'));
    const codexDir = explicit || targets.findCodexExtDir();
    if (!codexDir) throw new Error('Registered OpenAI Codex extension not found');
    const report = restoreOwnedBackups(codexDir, { dryRun });
    console.log(JSON.stringify({ ...report, codexVersion: targets.readCodexVersion(codexDir) }, null, 2));
    if (!report.restored.length) process.exitCode = 1;
} catch (error) {
    console.error('RESTORE_FAILED:', error.message);
    process.exitCode = 1;
}
