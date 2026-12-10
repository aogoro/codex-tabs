'use strict';

const path = require('node:path');
const { safePath } = require('./patch-engine');

// Each audited build pins its chunk hashes. Patch every GKsW registration
// because Rspack can load independent copies of the title component.
const builds = {
    '26.1201.41126': {
        scopeModule: 'Q840',
        route: '868997.ddf4768d67.js',
        table: '620631.16c95d0933.js',
        draftChat: '212434.678d4a1ce4.js',
        draftLimits: '620631.16c95d0933.js',
        titles: [
            '108251.723c31a85e.js',
            '161394.cb88d39400.js',
            '23689.3213399220.js',
            '261787.0e761bb3c3.js',
            '281862.9e94a46fdf.js',
            '308497.a99ac6abc1.js',
            '375481.07b9696705.js',
            '404374.729ec9a1da.js',
            '404777.565967d7db.js',
            '454139.116993f583.js',
            '454282.63cee7cc10.js',
            '479026.eec87ca3d3.js',
            '612523.b73c7fbfbc.js',
            '629411.83237a2c07.js',
            '677003.eabaf5cd3c.js',
            '759164.87f6956e79.js',
            '759393.1d38f629e3.js',
            '774920.a79dca8c59.js',
            '830151.ca82efd89e.js',
            '84210.80206cff3d.js',
            '843390.cb72fc101f.js',
            '943395.87105ce779.js',
            '945532.1dd9ed63db.js',
            '971172.37a1582093.js',
        ],
    },
    '26.1204.51411': {
        scopeModule: 'xIlt',
        route: '394061.34dc222c9d.js',
        table: '96668.3abf0f42ca.js',
        draftChat: '13096.13b4b85d8a.js',
        draftLimits: '96668.3abf0f42ca.js',
        titles: [
            '13485.50b3e1ddbd.js',
            '254439.85dd3ff5c9.js',
            '368134.9c31115ec2.js',
            '380511.1f3736edb1.js',
            '404777.ae7d5f4b67.js',
            '416464.3d2ae36dfd.js',
            '471736.8cee909777.js',
            '479026.395bfa37c2.js',
            '497515.31dc899aba.js',
            '505409.aac619cf2f.js',
            '552657.4f77870247.js',
            '575296.54ec595e8e.js',
            '669113.34cc42d525.js',
            '677003.f61415f489.js',
            '759164.cfc631c3b5.js',
            '773456.5ccfaef9ab.js',
            '774920.31a6e4b181.js',
            '912348.dc18b20f9e.js',
            '914360.47de2448d0.js',
            '933239.fc54575a2d.js',
            '95533.3bb9539553.js',
            '971172.21e10fdd06.js',
            '976372.0c10a65ad9.js',
            '981481.7d12564fef.js',
        ],
    },
};

function forVersion(version) {
    return Object.hasOwn(builds, version) ? builds[version] : null;
}

function locate(root, { scopeModule, titles, ...chunks }) {
    chunks.navigate = chunks.route;
    titles.forEach((name, i) => { chunks[i === 0 ? 'title' : 'title' + (i + 1)] = name; });
    const files = { host: safePath(root, 'out/extension.js') };
    for (const [key, name] of Object.entries(chunks)) {
        files[key] = safePath(root, path.join('webview/assets/async', name));
    }
    return files;
}

module.exports = { forVersion, locate };
