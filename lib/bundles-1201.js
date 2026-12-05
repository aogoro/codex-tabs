'use strict';

const path = require('node:path');
const { safePath } = require('./patch-engine');

const version = '26.1201.41126';

// Rspack gives each chunk a numeric ID and a content hash. Pin the layout to
// the audited build. In particular, lazy chunks can carry independent copies
// of the same title component.
function locate(root) {
    const { titleChunks } = require('./renderer-1201');
    const chunks = {
        route: '868997.ddf4768d67.js',
        table: '620631.16c95d0933.js',
        navigate: '868997.ddf4768d67.js',
        draftChat: '212434.678d4a1ce4.js',
        draftLimits: '620631.16c95d0933.js',
    };
    titleChunks.forEach((name, i) => { chunks[i === 0 ? 'title' : 'title' + (i + 1)] = name; });
    const files = { host: safePath(root, 'out/extension.js') };
    for (const [key, name] of Object.entries(chunks)) {
        files[key] = safePath(root, path.join('webview/assets/async', name));
    }
    return files;
}

module.exports = { version, locate };
