'use strict';

// Isolate the real registry reader and observe writes by real worker code.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
os.homedir = () => workerData.testHome;
const append = fs.appendFileSync;
function record(operation, file) {
    if (typeof file !== 'string') return;
    if (workerData.testWriteRoots.some(root => file === root || file.startsWith(root + path.sep))) {
        append(workerData.testWriteLog, JSON.stringify({ operation, file }) + '\n');
    }
}
for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'linkSync', 'unlinkSync']) {
    const original = fs[name];
    fs[name] = (...args) => {
        record(name, args[0]);
        if (name === 'renameSync' || name === 'linkSync') record(name, args[1]);
        return original(...args);
    };
}
const open = fs.openSync;
fs.openSync = (file, flags, ...args) => {
    if (typeof flags === 'string' && /[wa+]/.test(flags)) record('openSync', file);
    return open(file, flags, ...args);
};

// Replace the settle timer with a handshake, so the parent changes the registry
// or deactivates at the exact boundary before patch preparation can start.
const timeout = global.setTimeout;
global.setTimeout = (callback, ms, ...args) => {
    if (ms !== 1500) return timeout(callback, ms, ...args);
    if (workerData.testAutoResume) {
        queueMicrotask(() => callback(...args));
        return { unref() {} };
    }
    const resume = message => {
        if (message?.testResume !== true) return;
        parentPort.off('message', resume);
        callback(...args);
    };
    parentPort.on('message', resume);
    parentPort.postMessage({ testPhase: 'settling' });
    return { unref() {} };
};
