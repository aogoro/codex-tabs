'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createQuestionStore, patchState, patchComposer, patchSelector } = require('../lib/questions');

const thread = { hostId: 'local', threadId: 'chat' };
const latest = { entityKey: 'turn:1', questionIds: ['q1', 'q2'], status: 'completed' };
function setup(storage = new Map(), enabled = true) {
    const store = createQuestionStore({ querySelector: () => enabled }, () => ({
        getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
    }));
    const events = [], opened = [], values = new Map();
    const env = { latest, selected: null, history: 'enabled' };
    const state = { A: 'selected', T: 'value', f(scope, item) { opened.push(item.itemId); env.selected = item; } };
    const history = { w: 'enabled', _: 'hydrate' };
    const selectors = { U: 'pending', W: 'visible' };
    const threads = { hO: 'summary' };
    const bus = { dispatchMessage(type, data) { events.push([type, data]); } };
    const get = (atom, key) => {
        switch (atom) {
        case 'enabled': return env.history;
        case 'summary': return { unansweredAsyncQuestions: env.latest };
        case 'selected': return env.selected;
        case 'value': return values.get(key.itemId);
        case 'pending': return store.candidates(thread, env.latest).filter(item => {
            const value = get('value', item);
            return value && !value.isSkipped && value.submission.answer == null;
        });
        case 'visible': return get('pending').some(item => item.itemId === key.itemId);
        case 'hydrate': return [];
        default: throw new Error(atom);
        }
    };
    const scope = { get, watch(cb) { env.tick = () => cb({ get }); env.tick(); return () => { env.tick = null; }; } };
    const start = () => store.watch(scope, thread, state, history, selectors, threads, bus);
    const add = id => values.set(id, { question: { title: 'Private question' }, submission: { phase: 'unanswered', answer: null } });
    return { start, add, env, values, events, opened, store, storage };
}

test('a stale history key never marks the tab, even after a real question is answered', async () => {
    const f = setup();
    f.env.latest = { entityKey: 'turn:1', questionIds: ['old'] };
    f.start()();
    const reload = setup(f.storage);
    reload.env.latest = null;
    reload.start();
    assert.equal(reload.events.at(-1)[1].pending, false);
    reload.env.latest = { entityKey: 'turn:2', questionIds: ['new'] };
    reload.add('new');
    reload.env.tick();
    await Promise.resolve();
    assert.deepEqual(reload.opened, ['new']);
    reload.values.get('new').submission = { phase: 'answered', answer: 'Reply' };
    reload.env.tick();
    assert.deepEqual(reload.events.map(([, data]) => data.pending), [false, true, false]);
    assert.deepEqual(reload.store.candidates(thread, null).map(item => item.itemId), ['old']);
});

test('a restored question must be actionable and can return after delayed history loading', async () => {
    const f = setup();
    f.add('q1');
    f.start()();
    const reload = setup(f.storage);
    reload.env.latest = null;
    reload.start();
    assert.equal(reload.events.at(-1)[1].pending, false);
    reload.add('q1');
    reload.env.tick();
    await Promise.resolve();
    assert.deepEqual(reload.opened, ['q1']);
    reload.values.get('q1').submission.phase = 'sending';
    reload.env.tick();
    reload.values.get('q1').submission.phase = 'unanswered';
    reload.env.tick();
    reload.env.history = 'disabled';
    reload.env.tick();
    assert.deepEqual(reload.events.map(([, data]) => data.pending), [false, true, false, true, false]);
});

test('reopens after hydration, tracks questions across turns, then clears on answer and skip', async () => {
    const f = setup();
    const stop = f.start();
    assert.deepEqual(f.opened, []);
    f.add('q1'); f.add('q2'); f.env.tick();
    await Promise.resolve();
    assert.deepEqual(f.opened, ['q1']);
    f.env.tick();
    f.env.latest = null;
    f.env.tick();
    assert.equal(f.events.at(-1)[1].pending, true);
    assert.ok(!JSON.stringify([...f.storage]).includes('Private question'));
    stop();
    const reload = setup(f.storage);
    reload.env.latest = null;
    reload.add('q1'); reload.add('q2');
    reload.start();
    await Promise.resolve();
    assert.deepEqual(reload.opened, ['q1']);
    reload.values.get('q1').submission = { phase: 'answered', answer: 'Private reply' };
    reload.env.selected = null;
    reload.env.tick();
    await Promise.resolve();
    assert.deepEqual(reload.opened, ['q1', 'q2']);
    reload.store.skip(reload.env.selected);
    reload.values.get('q2').isSkipped = true;
    reload.env.tick();
    assert.equal(reload.events.at(-1)[1].pending, false);
    assert.deepEqual(JSON.parse([...reload.storage.values()][0]), [
        { entityKey: 'turn:1', itemId: 'q2', skipped: true },
    ]);
    reload.env.latest = { entityKey: 'turn:2', questionIds: ['q3'] };
    reload.env.tick();
    assert.deepEqual(reload.store.candidates(thread, reload.env.latest).map(item => item.itemId), ['q3']);
});

test('skip survives reload and stays scoped to the current host and thread', () => {
    const f = setup();
    f.store.skip({ ...thread, entityKey: latest.entityKey, itemId: 'q1' });
    const reload = setup(f.storage);
    assert.deepEqual(reload.store.candidates(thread, latest).map(item => item.itemId), ['q2']);
    assert.equal(reload.store.candidates({ ...thread, hostId: 'other' }, latest).length, 2);
    assert.equal(reload.store.candidates({ ...thread, threadId: 'other' }, latest).length, 2);
});

test('does not open after unmount, when disabled, or after manual minimize', async () => {
    for (const enabled of [false, true]) {
        const f = setup(new Map(), enabled);
        f.add('q1');
        f.start()?.();
        await Promise.resolve();
        assert.deepEqual(f.opened, []);
        if (!enabled) assert.equal(f.events.length, 0);
    }
    const f = setup();
    f.add('q1'); f.start();
    await Promise.resolve();
    f.env.tick(); f.env.selected = null; f.env.tick();
    await Promise.resolve();
    assert.deepEqual(f.opened, ['q1']);
    assert.equal(f.events.at(-1)[1].pending, true);
});

test('malformed or inaccessible storage cannot break the question panel', () => {
    const store = createQuestionStore({ querySelector: () => true }, () => { throw new Error('disabled'); });
    store.skip({ ...thread, entityKey: latest.entityKey, itemId: 'q1' });
    assert.deepEqual(store.candidates(thread, latest).map(item => item.itemId), ['q2']);
});

test('unsupported bundles fail before application', () => {
    for (const patch of [patchState, patchComposer, patchSelector]) assert.throws(() => patch(''), /question/);
});
