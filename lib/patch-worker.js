'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const engine = require('./patch-engine');
const targets = require('./targets');
const { installationMetadata } = require('./runtime-verification');

function verifiedInstall(root, version, fingerprint, allowIncomplete = false) {
    const baseline = installationMetadata(root);
    const state = engine.readState(root, false);
    const files = state.files.flatMap(entry => [entry.file, entry.backup]);
    const signature = installationMetadata(root, files);
    if (installationMetadata(root) !== baseline || targets.readCodexVersion(root) !== version) return null;
    const report = engine.fastReport(root, version, fingerprint, { allowIncomplete });
    if (!report || installationMetadata(root, files) !== signature) return null;
    return { report, files, signature, cacheable: state.complete === true };
}

async function run() {
    const { codexDir, fingerprint, settleMs = 1500, revalidate = false, runtimeGuard, cancellation, readOnly = false } = workerData;
    const cancelled = cancellation && new Int32Array(cancellation);
    const beforeWrite = () => {
        if (readOnly) throw new Error('Codex runtime registration is unavailable; refusing writes to fallback installation');
        if (cancelled && Atomics.load(cancelled, 0)) throw new Error('Codex runtime verification was cancelled before transaction');
        engine.assertFresh(fingerprint, codexDir);
        require('./registry').assertRuntimeGuard(runtimeGuard, codexDir, fingerprint);
    };
    // A worker loads fresh modules. It must not silently upgrade a host that
    // still has a previous implementation loaded in its require cache.
    if (cancelled && Atomics.load(cancelled, 0)) throw new Error('Codex runtime verification was cancelled before transaction');
    engine.assertFresh(fingerprint, codexDir);
    require('./registry').assertRuntimeGuard(runtimeGuard, codexDir, fingerprint);
    let version = targets.readCodexVersion(codexDir);
    let result = verifiedInstall(codexDir, version, fingerprint, revalidate);
    if (!result) {
        if (readOnly) beforeWrite();
        const before = installationMetadata(codexDir);
        if (!version) throw new Error('Invalid Codex package manifest');
        await new Promise(resolve => setTimeout(resolve, settleMs));
        if (installationMetadata(codexDir) !== before) {
            parentPort.postMessage({ unsettled: true });
            return;
        }
        const report = require('../extension').patchCodex(codexDir, { beforeWrite });
        version = report.codexVersion;
        result = verifiedInstall(codexDir, version, fingerprint, true);
        // Partial patches are reported but never cached as a complete install.
        if (!result) result = { report, files: [], signature: null };
        result.report = report;
    }
    const { patched, skipped, codexVersion, fastPath } = result.report;
    parentPort.postMessage({ ...result, report: { patched, skipped, codexVersion, fastPath } });
}

run().catch(error => { throw error; });
