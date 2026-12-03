'use strict';

// Read-only compatibility evidence; this is not a live DOM readiness result.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const targets = require('../../lib/targets');

const directory = process.argv[2];
if (!directory) throw new Error('Provide the installed Codex extension directory');
const version = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).version;
assert.equal(version, '26.1123.92249', 'Unsupported selector profile');
const assets = path.join(directory, 'webview', 'assets');
const names = [targets.findNavigateFile(assets), 'app-initial-d7a6e3999896.js', 'local-conversation-thread-8f7311d95468.js'];
const sources = names.map(name => fs.readFileSync(path.join(assets, name), 'utf8'));
const [navigation, shared, thread] = sources;
for (const marker of ['"data-thread-title":!0', '"data-title-aligned-trailing-rail":', '"data-sidebar-indicator":']) {
    assert.ok(navigation.includes(marker), 'Missing history row marker');
}
for (const marker of [
    'sidebarThreadRow:`data-app-action-sidebar-thread-row`', '"data-composer-input":`',
    '"data-model-picker-view":', '"data-model-selection-label":', 'role:`menuitemradio`',
    '"aria-describedby":e.isRateLimited?W:e.isLocked&&U||void 0',
]) assert.ok(shared.includes(marker), 'Missing shared readiness marker');
assert.ok(thread.includes('[data-user-message-bubble][data-user-message-has-prompt]'), 'Missing user message marker');
assert.ok(thread.includes('[data-markdown-text-style="assistant-message"]'), 'Missing assistant message marker');
console.log(JSON.stringify({ ok: true, scope: 'source-markers-only', version,
    sourceSha256: sources.map(source => crypto.createHash('sha256').update(source).digest('hex')),
}));
