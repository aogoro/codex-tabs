'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
    DRAFT_IDENTITY_META, findComposerDraftKey, findChatGptHomeDraftKey,
    patchComposerDraftIdentity, patchChatGptHomeDraftIdentity, draftIdentityApplied,
    retainedDraftLookupUsesComposerKey,
} = require('../lib/draft-identity');

const { COMPOSER_KEY_FIXTURE: composer, CHATGPT_HOME_KEY_FIXTURE: chatgpt } = require('./draft-fixtures.cjs');

function run(code, nonce) {
    const context = vm.createContext({
        document: { querySelector(selector) {
            assert.equal(selector, `meta[name="${DRAFT_IDENTITY_META}"]`);
            return nonce == null ? null : { content: nonce };
        } },
        auth: {}, location: ({ entrypoint }) => entrypoint === 'home' ? 'new-conversation' : 'panel-new-conversation',
        preview: (draft, view) => JSON.stringify([draft, view]),
    });
    vm.runInContext(code, context);
    return context;
}

const home = { kind: 'new', entrypoint: 'home' };
const panel = { kind: 'new', entrypoint: 'panel' };
const account = { get: () => ({ accountId: 'account', authenticatedAccountId: 'account', userId: 'user', authMethod: 'chatgpt' }) };

test('isolates managed home drafts, including retained document lookups, across reused slots', () => {
    const patched = patchComposerDraftIdentity(composer);
    const a = run(patched, 'document-A'), restoredA = run(patched, 'document-A'), b = run(patched, 'document-B');
    const hostState = new Map([['new-conversation', 'EXISTING_SHARED_DRAFT']]);
    hostState.set(a.key(home), 'SYNTHETIC_DRAFT_A');
    assert.equal(hostState.get(restoredA.key(home)), 'SYNTHETIC_DRAFT_A');
    assert.equal(hostState.get(b.key(home)), undefined);
    assert.equal(hostState.get('new-conversation'), 'EXISTING_SHARED_DRAFT');
    // Native Mhi uses the same composer key for retained documents on a new thread.
    const retained = new Map([[a.key(home), { document: 'SYNTHETIC_DOCUMENT_A' }]]);
    assert.equal(retained.get(restoredA.key(home)).document, 'SYNTHETIC_DOCUMENT_A');
    assert.equal(retained.get(b.key(home)), undefined);
    assert.notEqual(a.key(home), a.key(panel));
    assert.notEqual(a.key({ ...home, gptId: 'gpt' }), b.key({ ...home, gptId: 'gpt' }));
});

test('preserves explicit draft identifiers, actual conversations and stock Codex without a nonce', () => {
    const patched = patchComposerDraftIdentity(composer);
    const managed = run(patched, 'document-A'), stock = run(composer), unmanaged = run(patched);
    for (const value of [home, panel, { ...home, homeDraftKey: 'locked-project' }, { ...home, draftThreadLocationId: 'named-draft' },
        { kind: 'local', clientThreadId: 'local-client' }, { kind: 'cloud', taskId: 'task' },
        { kind: 'chatgpt', conversationId: 'chat' }, { kind: 'new', entrypoint: 'pull-request-review', draftThreadLocationId: 'review' }]) {
        assert.equal(unmanaged.key(value), stock.key(value));
        if (value !== home && value !== panel) assert.equal(managed.key(value), stock.key(value));
    }
});

test('ChatGPT home drafts are per document; account, surface and real thread keys remain distinct', () => {
    const patched = patchChatGptHomeDraftIdentity(chatgpt);
    const a = run(patched, 'A'), b = run(patched, 'B'), stock = run(chatgpt), unmanaged = run(patched);
    assert.notEqual(a.homeKey(account, null), b.homeKey(account, null));
    assert.notEqual(a.homeKey(account, null), a.homeKey(account, null, 'panel'));
    assert.equal(a.homeKey(account, 'server-thread'), stock.homeKey(account, 'server-thread'));
    assert.equal(unmanaged.homeKey(account, null), stock.homeKey(account, null));
    assert.equal(a.homeKey(account, null, 'comparison'), null);
});

test('handles dollar identifiers and punctuation in an opaque nonce', () => {
    const stock = composer.replace(/\bkey\b/g, '$key').replace(/\be\b/g, '$e');
    const patched = patchComposerDraftIdentity(stock);
    const nonce = 'nonce%22%3E%3Cscript%3E';
    assert.equal(findComposerDraftKey(stock).name, '$key');
    assert.notEqual(run(patched, nonce).$key(home), run(patched, 'other').$key(home));
});

test('caches the static meta once, including absence in stock Codex', () => {
    for (const nonce of ['nonce', null]) {
        let reads = 0;
        const context = run(patchComposerDraftIdentity(composer), nonce);
        context.document.querySelector = () => { reads++; return nonce == null ? null : { content: nonce }; };
        const first = context.key(home);
        for (let i = 0; i < 10; i++) assert.equal(context.key(home), first);
        assert.equal(reads, 1);
    }
});

test('shares one helper when both native generators live in the same asset', () => {
    const first = patchComposerDraftIdentity(composer + chatgpt);
    const both = patchChatGptHomeDraftIdentity(first);
    assert.equal(draftIdentityApplied(both, 'composer'), true);
    assert.equal(draftIdentityApplied(both, 'chatgpt'), true);
    assert.equal(both.split('function __codexTabsHomeDraftKeyV1').length, 2);
    const context = run(both, 'nonce');
    assert.notEqual(context.key(home), 'new-conversation');
    assert.notEqual(context.homeKey(account, null), run(chatgpt).homeKey(account, null));
});

test('requires retained documents to use the actual imported composer key', () => {
    const main = composer + 'export{key as nativeKey};';
    const secondary = 'import{nativeKey as keyAlias}from"./main.js";'
        + 'function retained(e){return e.value.kind===`local`&&e.value.conversationId!=null?threadKey(e.value.conversationId):keyAlias(e.value)}'
        + 'const restore=(get(store)??read(`composer-retained-documents-v1`,{}))[retained(scope)];';
    assert.equal(retainedDraftLookupUsesComposerKey(main, secondary, 'main.js'), true);
    assert.equal(retainedDraftLookupUsesComposerKey(main, secondary.replace('from"./main.js"', 'from"./other.js"'), 'main.js'), false);
    assert.equal(retainedDraftLookupUsesComposerKey(main, secondary.replace(':keyAlias(e.value)', ':another(e.value)'), 'main.js'), false);
    assert.equal(retainedDraftLookupUsesComposerKey(main, secondary.replace('[retained(scope)]', '[another(scope)]'), 'main.js'), false);
});

test('patches are idempotent and reject missing, ambiguous or partial anchors', () => {
    for (const [stock, patch, kind, find] of [[composer, patchComposerDraftIdentity, 'composer', findComposerDraftKey],
        [chatgpt, patchChatGptHomeDraftIdentity, 'chatgpt', findChatGptHomeDraftKey]]) {
        const patched = patch(stock);
        assert.equal(draftIdentityApplied(patched, kind), true);
        assert.equal(patch(patched), patched);
        assert.ok(find(stock));
        assert.equal(find(stock + stock), null);
        assert.throws(() => patch(stock + stock), /Expected one/);
        assert.throws(() => patch('function other(){}'), /Expected one/);
        assert.throws(() => patch(patched.replace('function __codexTabsHomeDraftKeyV1', 'function broken')), /partial/);
    }
});
