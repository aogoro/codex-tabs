'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPanelSlots } = require('../lib/panel-slots');
const { PANEL_PREFIX } = require('../lib/workspace-tabs');

test('slots bound Cursor origins by simultaneous panels and never identify a conversation', async () => {
    const used = new Set();
    const pool = createPanelSlots(async (uri, { slot }) => {
        assert.equal(pool.slotTypes.get(PANEL_PREFIX + 'slot-' + slot), uri);
        used.add(slot);
        return true;
    });
    await pool.open('keep', {});
    for (let i = 0; i < 500; i++) {
        const uri = 'chat-' + i;
        await pool.open(uri, {});
        pool.release(uri);
    }
    assert.deepEqual([...used], [1, 2]);
    assert.deepEqual([...pool.slotTypes.values()], ['keep']);
});

test('hydration tolerates gaps and pending duplicate opens share a single allocation', async () => {
    const opened = [];
    let finish;
    const pool = createPanelSlots(async (uri, { slot }) => {
        opened.push([uri, slot]);
        if (uri === 'saved') await new Promise(resolve => { finish = resolve; });
        return true;
    });
    pool.slotTypes.set(PANEL_PREFIX + 'slot-2', 'saved');
    const pending = pool.open('saved', {});
    assert.equal(pool.open('saved', {}), pending);
    await pool.open('first', {});
    finish();
    await pending;
    await pool.open('third', {});
    pool.release('saved');
    await pool.open('fourth', {});
    assert.deepEqual(opened, [['saved', 2], ['first', 1], ['third', 3], ['fourth', 2]]);
});

test('a failed creation returns its slot for the next document', async () => {
    const slots = [];
    const pool = createPanelSlots(async (uri, { slot }) => {
        slots.push(slot);
        if (uri === 'error') throw Error('failed');
        return uri !== 'closed';
    });
    await assert.rejects(pool.open('error', {}), /failed/);
    assert.equal(await pool.open('closed', {}), false);
    await pool.open('new', {});
    assert.deepEqual(slots, [1, 1, 1]);
});
