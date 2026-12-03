'use strict';

const { PANEL_PREFIX } = require('./workspace-tabs');

const SLOT_PREFIX = PANEL_PREFIX + 'slot-';

// Cursor retains a browser origin per view type. Keep document identity in the
// workspace inventory and recycle a view type once the close has settled.
function createPanelSlots(execute) {
    const slotTypes = new Map();
    const byUri = new Map();
    const available = [];
    let next = 1;
    let initialized = false;

    function initialize() {
        if (initialized) return;
        for (const [type, uri] of slotTypes) {
            byUri.set(uri, Number(type.slice(SLOT_PREFIX.length)));
        }
        initialized = true;
    }

    function acquire(key) {
        initialize();
        let slot = byUri.get(key);
        if (slot !== undefined) return slot;
        slot = available.pop();
        if (slot === undefined) {
            while (slotTypes.has(SLOT_PREFIX + next)) next++;
            slot = next++;
        }
        slotTypes.set(SLOT_PREFIX + slot, key);
        byUri.set(key, slot);
        return slot;
    }

    function release(key) {
        initialize();
        const slot = byUri.get(key);
        if (slot === undefined) return;
        byUri.delete(key);
        slotTypes.delete(SLOT_PREFIX + slot);
        available.push(slot);
    }

    const pending = new Map();
    function open(uri, options) {
        const key = uri.toString();
        if (pending.has(key)) return pending.get(key);
        const slot = acquire(key);
        const opening = Promise.resolve().then(() => execute(uri, { ...options, slot }))
            .then(opened => {
                if (opened !== true && byUri.get(key) === slot) release(key);
                return opened;
            }, error => {
                if (byUri.get(key) === slot) release(key);
                throw error;
            }).finally(() => pending.delete(key));
        pending.set(key, opening);
        return opening;
    }
    return { slotTypes, open, release };
}

module.exports = { createPanelSlots };
