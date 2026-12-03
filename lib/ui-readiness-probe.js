/* Self-contained renderer probe. No host bridge, storage, network or content reads. */
function createCodexUiReadiness(global, startupOptions = null, sink = null) {
    const document = global.document;
    let active = null;
    const defaults = {
        history: '[data-app-action-sidebar-thread-row], [data-title-aligned-trailing-rail]:has([data-thread-title])',
        models: '[data-model-picker-view] [role="menuitemradio"]:not([aria-describedby])',
        modelControl: 'button:has([data-model-selection-label])',
        composer: '[data-codex-composer-root] [contenteditable="true"], [data-composer-input] [contenteditable="true"]',
        messages: '[data-user-message-bubble][data-user-message-has-prompt], [data-markdown-text-style="assistant-message"]',
    };

    function visible(node) {
        if (!node.isConnected || document.visibilityState !== 'visible') return false;
        if (node.closest('[hidden], [inert], [aria-hidden="true"], [aria-busy="true"]')) return false;
        for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
            const style = global.getComputedStyle(ancestor);
            if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
        }
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0
            && box.top < global.innerHeight && box.left < global.innerWidth;
    }

    function enabled(node) {
        return visible(node) && !node.matches(':disabled, [aria-disabled="true"], [data-disabled]')
            && !node.closest('[aria-disabled="true"]');
    }

    function start(options) {
        if (active) throw new Error('Stop the previous run first');
        if (!options || !['native-panel', 'editor-tab'].includes(options.surface)
            || !['cold', 'warm'].includes(options.scenario)) throw new Error('Choose surface and scenario');
        const selectors = { ...defaults };
        if (options.historyRows) selectors.history = options.historyRows;
        if (options.modelChoices) selectors.models = options.modelChoices;
        // Validate selectors before installing observers. Never include selector values in reports.
        try {
            for (const selector of Object.values(selectors)) document.querySelectorAll(selector);
        } catch { throw new Error('Invalid readiness selector'); }
        const started = global.performance.now();
        const report = {
            schema: 1, selectorProfile: 'codex-26.1123.92249', surface: options.surface, scenario: options.scenario,
            boundary: ['renderer-bootstrap-script', 'renderer-route-effect'].includes(options.boundary) ? options.boundary : 'renderer-probe-start', scenarioSource: options.scenarioSource === 'surface-view-order' ? 'surface-view-order' : 'operator-label', documentAgeAtStartMs: round(started),
            host: { status: 'not-measured' }, bootstrap: { status: 'not-measured' },
            marks: {}, selections: [], stopReason: null, rendererHeapBytes: rendererHeap(),
        };
        const run = { report, selectors, started, selection: null, raf: null, timer: null, scheduled: null, candidates: {} };
        run.click = event => captureSelection(run, event);
        run.visibility = () => { if (document.visibilityState !== 'visible') stop('document-hidden'); };
        if (document.visibilityState !== 'visible') throw new Error('Show the webview before starting');
        active = run;
        document.addEventListener('click', run.click, true);
        document.addEventListener('visibilitychange', run.visibility);
        run.observer = new global.MutationObserver(() => schedule(run));
        run.observer.observe(document, {
            subtree: true, childList: true, attributes: true,
            attributeFilter: ['class', 'style', 'hidden', 'inert', 'disabled', 'aria-hidden', 'aria-busy', 'aria-disabled', 'data-disabled'],
        });
        run.timer = global.setInterval(() => schedule(run), 250);
        const duration = Number.isFinite(options.durationMs) ? Math.max(1, Math.min(120000, options.durationMs)) : 120000;
        run.timeout = global.setTimeout(() => stop('timeout'), duration);
        publish(run);
        sample(run, true);
        return snapshot();
    }

    function rendererHeap() {
        const value = global.performance.memory?.usedJSHeapSize;
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
    }

    function round(value) { return Math.round(value * 10) / 10; }
    function nodes(selector) { return Array.from(document.querySelectorAll(selector)); }
    function elapsed(run) { return round(global.performance.now() - run.started); }
    function mark(run, name, ready, initial) {
        if (!ready) { delete run.candidates[name]; return; }
        if (run.report.marks[name]) return;
        if (initial || run.candidates[name] !== undefined) {
            run.report.marks[name] = { observedAfterMs: elapsed(run), alreadyPresentAtStart: initial };
            publish(run);
        } else {
            run.candidates[name] = true;
            schedule(run);
        }
    }

    function sample(run, initial = false) {
        if (active !== run) return;
        if (!run.report.marks.historyListVisible) mark(run, 'historyListVisible', nodes(run.selectors.history).some(visible), initial);
        if (!run.report.marks.composerEnabled) mark(run, 'composerEnabled', nodes(run.selectors.composer).some(enabled), initial);
        if (!run.report.marks.modelControlEnabled) mark(run, 'modelControlEnabled', nodes(run.selectors.modelControl).some(enabled), initial);
        if (!run.report.marks.modelChoicesAvailable) mark(run, 'modelChoicesAvailable', nodes(run.selectors.models).filter(enabled).length >= 2, initial);
        if (!run.selection) return;
        const fresh = nodes(run.selectors.messages).find(node => visible(node) && !run.selection.before.has(node));
        if (!fresh) { run.selection.candidate = null; return; }
        if (run.selection.candidate !== fresh) { run.selection.candidate = fresh; schedule(run); return; }
        run.selection.result.messagesVisibleAfterMs = round(global.performance.now() - run.selection.started);
        run.selection.result.status = 'fresh-message-visible';
        publish(run);
        run.selection = null;
    }

    function schedule(run) {
        if (active !== run || run.scheduled !== null || run.raf !== null) return;
        run.scheduled = global.setTimeout(() => {
            run.scheduled = null;
            run.raf = global.requestAnimationFrame(() => {
                run.raf = null;
                sample(run);
            });
        }, 100);
    }

    function captureSelection(run, event) {
        if (!event.isTrusted || event.button !== 0 || event.defaultPrevented
            || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const row = event.target?.closest?.(run.selectors.history);
        if (!row || !enabled(row)) return;
        const action = event.target.closest('button, a, [role="button"]');
        if (action && action !== row && !action.matches('[data-interactive-row-button], [data-interactive-row-link]')) return;
        if (run.report.selections.length >= 100) { stop('selection-limit'); return; }
        if (run.selection) run.selection.result.status = 'superseded';
        const result = { clickedAfterMs: elapsed(run), messagesVisibleAfterMs: null, status: 'pending' };
        run.report.selections.push(result);
        run.selection = {
            result, started: global.performance.now(), candidate: null,
            before: new WeakSet(nodes(run.selectors.messages)),
        };
    }

    function publish(run) {
        if (typeof sink !== 'function') return;
        try { sink(JSON.parse(JSON.stringify(run.report))); }
        catch { sink = null; stop('sink-error'); }
    }

    function snapshot() {
        return active ? JSON.parse(JSON.stringify(active.report)) : null;
    }

    function stop(reason = 'manual') {
        if (!active) return null;
        const run = active;
        run.report.stopReason = ['manual', 'timeout', 'selection-limit', 'uninstall', 'document-hidden', 'sink-error'].includes(reason) ? reason : 'manual';
        if (run.selection) run.selection.result.status = 'unresolved';
        run.report.durationMs = elapsed(run);
        run.report.rendererHeapBytes = rendererHeap();
        run.report.unobserved = ['historyListVisible', 'composerEnabled', 'modelControlEnabled', 'modelChoicesAvailable']
            .filter(name => !run.report.marks[name]);
        run.observer.disconnect();
        document.removeEventListener('click', run.click, true);
        document.removeEventListener('visibilitychange', run.visibility);
        global.clearInterval(run.timer);
        global.clearTimeout(run.timeout);
        global.clearTimeout(run.scheduled);
        if (run.raf !== null) global.cancelAnimationFrame(run.raf);
        active = null;
        const report = JSON.parse(JSON.stringify(run.report));
        publish(run);
        return report;
    }

    const api = Object.freeze({
        start, snapshot, stop,
        uninstall() {
            const report = stop('uninstall');
            if (global.codexUiReadiness === api) delete global.codexUiReadiness;
            return report;
        },
    });
    if (startupOptions) start(startupOptions);
    return api;
}

if (typeof module !== 'undefined' && module.exports) module.exports = createCodexUiReadiness;
else {
    if (globalThis.codexUiReadiness) throw new Error('Probe already installed; uninstall it first');
    globalThis.codexUiReadiness = createCodexUiReadiness(globalThis);
}
