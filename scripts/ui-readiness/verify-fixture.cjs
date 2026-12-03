'use strict';

// Offline renderer fixture only. This never attaches to or launches Cursor.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function verify() {
    const [playwrightPath, browserExecutable] = process.argv.slice(2);
    if (!playwrightPath || !browserExecutable) {
        throw new Error('Usage: node verify-fixture.cjs <playwright-core path> <Chrome executable>');
    }
    const { chromium } = require(path.resolve(playwrightPath));
    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
    try {
        const page = await browser.newPage();
        await page.route('**/*', route => route.abort());
        await page.setContent(fs.readFileSync(path.join(__dirname, 'fixture.html'), 'utf8'));
        await page.addScriptTag({ path: path.join(__dirname, '../../lib/ui-readiness-probe.js') });
        await page.evaluate(() => {
            window.codexUiReadiness.start({
                surface: 'native-panel', scenario: 'cold',
            });
        });
        assert.equal(await page.evaluate(() => !!window.codexUiReadiness.snapshot().marks.historyListVisible), false);
        await page.evaluate(() => {
            document.querySelector('.history').hidden = false;
            document.querySelector('[data-codex-composer-root]').removeAttribute('aria-disabled');
            document.querySelector('.model-menu').hidden = false;
        });
        await page.waitForFunction(() => window.codexUiReadiness.snapshot().marks.composerEnabled);
        assert.equal(await page.evaluate(() => !!window.codexUiReadiness.snapshot().marks.modelChoicesAvailable), false);
        await page.evaluate(() => { document.querySelector('.model-menu button:disabled').disabled = false; });
        await page.waitForFunction(() => window.codexUiReadiness.snapshot().marks.modelChoicesAvailable);
        await page.click('.history-row');
        assert.equal(await page.evaluate(() => window.codexUiReadiness.snapshot().selections[0].status), 'pending');
        await page.waitForFunction(() => window.codexUiReadiness.snapshot().selections[0].status === 'fresh-message-visible');
        const report = await page.evaluate(() => window.codexUiReadiness.stop());
        assert.equal(report.host.status, 'not-measured');
        assert.equal(report.bootstrap.status, 'not-measured');
        assert.equal(report.marks.historyListVisible.alreadyPresentAtStart, false);
        assert.ok(report.selections[0].messagesVisibleAfterMs >= 90);
        assert.equal(/Synthetic|history-row|model-menu/.test(JSON.stringify(report)), false);
        await page.evaluate(() => window.codexUiReadiness.start({
            surface: 'editor-tab', scenario: 'warm',
        }));
        const warm = await page.evaluate(() => window.codexUiReadiness.uninstall());
        assert.equal(warm.marks.composerEnabled.alreadyPresentAtStart, true);
        assert.equal(await page.evaluate(() => 'codexUiReadiness' in window), false);
        const create = require('./probe');
        await page.addScriptTag({ content: `globalThis.receipts = []; globalThis.embeddedProbe = (${create.toString()})(globalThis, {surface:'editor-tab', scenario:'warm', boundary:'renderer-bootstrap-script'}, report => globalThis.receipts.push(report));` });
        await page.evaluate(() => window.embeddedProbe.stop());
        assert.equal(await page.evaluate(() => window.receipts.length), 6);
        assert.equal(await page.evaluate(() => window.receipts[0].boundary), 'renderer-bootstrap-script');
        console.log(JSON.stringify({ ok: true, scope: 'offline-dom-fixture', checks: [
            'delayed-history-and-composer', 'disabled-model-choice', 'fresh-message-after-click',
            'existing-message-rejected', 'already-present-warm', 'numeric-report-only', 'cleanup', 'self-contained-startup-sink',
        ] }));
    } finally { await browser.close(); }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
