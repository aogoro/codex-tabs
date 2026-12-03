'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDraftCommands } = require('../lib/draft-commands');
const { uri } = require('./helpers.cjs');

function setup() {
    const entries = [{ id: 'tab + 1', revision: 3, label: 'Первая строка', canDelete: true }];
    const calls = [], opened = [], errors = [];
    let confirm = false;
    const vscode = { ViewColumn: { Active: -1 }, Uri: { file: p => uri(p) },
        commands: { async executeCommand(command, args) {
            assert.equal(command, 'codexTabs.drafts');
            calls.push(args);
            return args.action === 'list' ? entries : [];
        } },
        window: {
            showQuickPick: async choices => choices[0],
            showWarningMessage: async () => confirm ? 'Удалить' : undefined,
            showErrorMessage: async text => { errors.push(text); }, showInformationMessage() {},
        },
    };
    const service = createDraftCommands(vscode, { storageUri: { toString: () => 'file:///test-workspace' } },
        async (...args) => { opened.push(args); return true; });
    return { service, calls, opened, errors, entries, confirm() { confirm = true; } };
}

test('recovery opens the saved document ID and preserves reserved query characters', async () => {
    const f = setup();
    await f.service.reopen();
    assert.equal(f.opened.length, 1);
    const [target, opts] = f.opened[0];
    assert.equal(target.path, '/Codex');
    assert.equal(new URLSearchParams(target.query).get('codexOpen'), 'tab + 1');
    assert.equal(opts.recoverDraft, true);
    assert.deepEqual(f.errors, []);
});

test('deletion requires an eligible record, local confirmation and its expected revision', async () => {
    const f = setup();
    await f.service.remove();
    assert.deepEqual(f.calls.map(x => x.action), ['list']);
    f.confirm();
    await f.service.remove();
    const last = f.calls.at(-1);
    assert.equal(last.id, 'tab + 1');
    assert.equal(last.revision, 3);
    assert.equal(last.action, 'delete');
    assert.ok(last.workspaceId);
    f.entries[0].canDelete = false;
    await f.service.remove();
    assert.equal(f.calls.at(-1).action, 'list');
});

test('configure runs once and an immediate close/reopen preserves event order', async () => {
    const f = setup();
    const document = uri('/Codex', 'codexOpen=saved');
    await Promise.all([f.service.configure([document]), f.service.configure([document])]);
    await f.service.opened(document);
    const close = f.service.closed(document), reopen = f.service.opened(document);
    await Promise.all([close, reopen]);
    assert.deepEqual(f.calls.map(x => x.action), ['configure', 'closed', 'opened']);
    assert.deepEqual(f.calls[0].activeIds, ['saved']);
});
