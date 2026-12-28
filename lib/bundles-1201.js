'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { safePath } = require('./patch-engine');
const { bundleAnchors } = require('./renderer-1201');
const { hasDraftLimits } = require('./drafts-1201');

function locate(root, io = fs) {
    const dir = safePath(root, 'webview/assets/async');
    if (!io.existsSync(dir)) return null;

    const files = { host: safePath(root, 'out/extension.js') };
    const titles = [];
    // Chunk hashes change between builds. Read large non-target chunks only
    // during discovery and keep only the bytes the planner uses.
    for (const name of io.readdirSync(dir).sort()) {
        if (!name.endsWith('.js')) continue;
        const file = path.join(dir, name);
        const stat = io.lstatSync(file);
        if (!stat.isFile()) throw new Error('Expected a regular Codex Rspack chunk: ' + name);
        function collect(source) {
            const sections = {
                route: bundleAnchors.route(source),
                table: bundleAnchors.table(source),
                draftChat: source.includes('="composer-retained-documents-v1",') && source.includes('new-conversation"'),
                draftLimits: hasDraftLimits(source),
                questionState: source.includes('a24E(e,t,n){') && source.includes('.askedAtTurnEnd'),
                questionSelector: source.includes('mufc(e,t,n){') && source.includes('unansweredAsyncQuestions'),
                questionComposer: source.includes('nJgF(e,t,n){') && source.includes('send_user_message_async_question'),
            };
            for (const [section, matches] of Object.entries(sections)) {
                if (!matches) continue;
                if (files[section]) throw new Error('Ambiguous Codex Rspack chunk: ' + section);
                files[section] = file;
            }
            const isTitle = bundleAnchors.title(source);
            if (isTitle) titles.push(file);
            return isTitle || Object.values(sections).some(Boolean);
        }
        if (io.probeTextSync) io.probeTextSync(file, collect);
        else collect(io.readFileSync(file, 'utf8'));
    }
    for (const section of ['route', 'table', 'draftChat', 'draftLimits']) {
        if (!files[section]) throw new Error('Missing Codex Rspack chunk: ' + section);
    }
    if (!titles.length) throw new Error('Missing Codex Rspack document title chunks');
    titles.forEach((file, i) => { files[i === 0 ? 'title' : 'title' + (i + 1)] = file; });
    files.navigate = files.route;
    return files;
}

module.exports = { locate };
