'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installationMetadata, implementationMetadata } = require('../lib/runtime-verification');

function directory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-verification-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('runtime metadata uses only stat calls and deduplicates verified paths', t => {
    const dir = directory(t);
    fs.mkdirSync(path.join(dir, 'out'));
    fs.writeFileSync(path.join(dir, 'out/extension.js'), '// owned');
    t.mock.method(fs, 'readFileSync', () => assert.fail('the host must not read file content'));
    t.mock.method(fs, 'readdirSync', () => assert.fail('the host must not enumerate asset directories'));
    assert.equal(installationMetadata(dir, ['out/extension.js', 'out/extension.js']),
        installationMetadata(dir, ['out/extension.js']));
});

for (const [name, relative] of [['absolute', path.resolve('outside.js')], ['traversal', '../outside.js'], ['empty component', 'out//extension.js']]) {
    test(`runtime metadata rejects a verified path containing ${name}`, t => {
        assert.throws(() => installationMetadata(directory(t), [relative]), /Invalid verified path/);
    });
}

test('runtime metadata refuses a symlink among owned files', t => {
    const dir = directory(t), outside = directory(t);
    fs.writeFileSync(path.join(outside, 'original.js'), '// original');
    fs.symlinkSync(path.join(outside, 'original.js'), path.join(dir, 'owned.js'));
    assert.throws(() => installationMetadata(dir, ['owned.js']), /Symlink in verified installation/);
    assert.equal(fs.readFileSync(path.join(outside, 'original.js'), 'utf8'), '// original');
});

test('runtime metadata detects an in-place owned edit with preserved size and mtime', t => {
    const dir = directory(t), file = path.join(dir, 'owned.js');
    fs.writeFileSync(file, '// initial');
    const initial = fs.statSync(file), before = installationMetadata(dir, ['owned.js']);
    fs.writeFileSync(file, '// changed');
    fs.utimesSync(file, initial.atime, initial.mtime);
    assert.equal(fs.statSync(file).ino, initial.ino);
    assert.notEqual(installationMetadata(dir, ['owned.js']), before);
});

test('runtime implementation metadata includes changes to the worker entrypoint', t => {
    const dir = directory(t), lib = path.join(dir, 'lib');
    fs.mkdirSync(lib);
    const file = path.join(lib, 'patch-worker.js');
    fs.writeFileSync(file, '// initial worker');
    const before = implementationMetadata(dir);
    fs.appendFileSync(file, '\n// changed worker');
    assert.notEqual(implementationMetadata(dir), before);
});
