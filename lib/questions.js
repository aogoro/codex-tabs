'use strict';

// Embedded in the Codex webview. Keep the question content and the entire
// submission path in Codex. Only opaque history keys survive a reload here.
function createQuestionStore(document, storage) {
    const enabled = !!document.querySelector('meta[name="codex-tabs-questions"]');
    const memory = new Map();
    const key = thread => 'codex-tabs.questions.v1:' + JSON.stringify([thread.hostId, thread.threadId]);
    function read(thread) {
        const name = key(thread);
        if (memory.has(name)) return memory.get(name);
        let rows = [];
        try {
            const data = JSON.parse(storage().getItem(name));
            if (Array.isArray(data)) rows = data.filter(row => row && typeof row.entityKey === 'string'
                && typeof row.itemId === 'string' && typeof row.skipped === 'boolean');
        } catch { /* Storage may be unavailable in private webviews. */ }
        memory.set(name, rows);
        return rows;
    }
    function write(thread, rows) {
        const name = key(thread);
        memory.set(name, rows);
        try {
            if (rows.length) storage().setItem(name, JSON.stringify(rows));
            else storage().removeItem(name);
        } catch { /* Keep the in-memory fallback. */ }
    }
    function skip(item) {
        if (!enabled || 'backend' in item) return;
        const rows = read(item).filter(row => row.itemId !== item.itemId);
        rows.push({ entityKey: item.entityKey, itemId: item.itemId, skipped: true });
        write(item, rows);
    }
    function candidates(thread, latest) {
        const rows = read(thread);
        const keys = new Map(rows.map(row => [row.itemId, row]));
        for (const itemId of latest?.questionIds ?? []) {
            if (!keys.get(itemId)?.skipped) keys.set(itemId, { entityKey: latest.entityKey, itemId, skipped: false });
        }
        return [...keys.values()].filter(row => !row.skipped)
            .map(({ entityKey, itemId }) => ({ ...thread, entityKey, itemId }));
    }
    function watch(scope, thread, state, history, selectors, threads, bus) {
        if (!enabled || !thread?.threadId) return;
        let last, disposed = false, previous;
        function setPending(pending) {
            if (previous === pending) return;
            previous = pending;
            bus.dispatchMessage('codex-tabs-questions', { threadId: thread.threadId, hostId: thread.hostId, pending });
        }
        const stop = scope.watch(({ get }) => {
            const summary = get(threads.hO, thread);
            if (!summary || get(history.w, thread) !== 'enabled') {
                last = undefined;
                setPending(false);
                return;
            }
            const latest = summary.unansweredAsyncQuestions;
            const keys = candidates(thread, latest);
            // Subscribe to the native history reconciler even if the drawer
            // was closed before the webview mounted.
            for (const entityKey of new Set(keys.map(k => k.entityKey))) {
                get(history._, { ...thread, entityKey });
            }
            const pending = get(selectors.U, thread);
            const selected = get(state.A, thread);
            const rows = read(thread).filter(row => row.skipped && (!latest || latest.questionIds.includes(row.itemId)));
            for (const item of keys) {
                const value = get(state.T, item);
                if (value?.submission.answer != null || value?.isSkipped) continue;
                rows.push({ entityKey: item.entityKey, itemId: item.itemId, skipped: false });
            }
            if (JSON.stringify(rows) !== JSON.stringify(read(thread))) write(thread, rows);
            // Keep unresolved keys for later hydration, but only badge a question the panel can offer.
            const next = pending.find(item => get(state.T, item)?.submission.phase === 'unanswered');
            setPending(!!next);
            if (!next) { last = undefined; return; }
            if (selected && pending.some(item => item.itemId === selected.itemId)) { last = selected.itemId; return; }
            if (last === next.itemId && !selected) return; // respect manual minimize
            last = next.itemId;
            queueMicrotask(() => {
                if (!disposed && scope.get(selectors.W, next) && scope.get(state.A, thread) === selected) {
                    state.f(scope, next);
                }
            });
        });
        return () => { disposed = true; stop(); };
    }
    return { enabled, skip, candidates, watch };
}

function replaceUnique(source, anchor, replacement) {
    const start = source.indexOf(anchor);
    if (start < 0 || source.indexOf(anchor, start + 1) >= 0) throw new Error('Unsupported Codex question anchor: ' + anchor);
    return source.slice(0, start) + replacement + source.slice(start + anchor.length);
}

const marker = '/*codex-tabs-questions-v1*/';
function patchState(source) {
    const start = 'a24E(e,t,n){n.d(t,{N:()=>M,';
    const guard = '(e.question.askedAtTurnEnd||null!=e.draft)';
    const skip = 'return c.Y(e,()=>{e.set(y,t,e=>null==e?null:{...e,draft:p.Q(t)?e.draft:null,isSkipped:!0})';
    source = replaceUnique(source, start, 'a24E(e,t,n){' + marker +
        'const __tabsQuestions=(' + createQuestionStore.toString() + ')(document,()=>localStorage);n.d(t,{__tabs:()=>__tabsQuestions,N:()=>M,');
    source = replaceUnique(source, guard, '(__tabsQuestions.enabled||' + guard + ')');
    return replaceUnique(source, skip, '__tabsQuestions.skip(t);' + skip);
}

function patchSelector(source) {
    const start = 'let e=n(a.hO,t),r=e?.unansweredAsyncQuestions;if(null==e||null==r||';
    const list = 'let i=[];for(let e of r.questionIds){let l={...t,entityKey:r.entityKey,itemId:e},a=n(u.T,l);';
    source = replaceUnique(source, start, marker + start.replace('null==r||', '(!u.__tabs.enabled&&null==r)||'));
    return replaceUnique(source, list, 'if(u.__tabs.enabled)return u.__tabs.candidates(t,r).filter(key=>{const value=n(u.T,key);return value!=null&&!value.isSkipped&&value.submission.answer==null});' + list);
}

function patchComposer(source) {
    const start = 'var s2=n("Avyg"),s3=n("ehfG");function s4(e){';
    const hook = 'let m=l.L(r.W(sF.A,n));return i[5]';
    for (const binding of ['sF=n("a24E")','sO=n("Lezo")','sY=n("mufc")','x=n("Biv6")','m=n("PsLZ")','eW=n("TL6G")']) {
        if (!source.includes(binding)) throw new Error('Missing question binding: ' + binding);
    }
    source = replaceUnique(source, start, marker +
        'function __tabsWatchQuestions(thread){const scope=r.g(eE.P);(0,m.useEffect)(()=>sF.__tabs.watch(scope,thread,sF,sO,sY,x,eW.O),[scope,thread?.hostId,thread?.threadId])}' + start);
    return replaceUnique(source, hook, '__tabsWatchQuestions(n);' + hook);
}

function patchQuestions(apply, report, files, namespace) {
    if (!files.questionState && !files.questionSelector && !files.questionComposer) return;
    if (!files.questionState || !files.questionSelector || !files.questionComposer) throw new Error('Incomplete Codex question modules');
    const meta = 'webviewMetaTags(t){let r=[],n=this.findPanelByWebview(t);';
    apply([
        { id: 'question-setting', file: files.host, marker, transform: source => replaceUnique(source, meta,
            meta + marker + `if(${namespace}.workspace.getConfiguration("codexTabs").get("keepUnansweredQuestions",true))r.push('<meta name="codex-tabs-questions" content="1">');`) },
        { id: 'question-state', file: files.questionState, marker, transform: patchState },
        { id: 'question-selector', file: files.questionSelector, marker, transform: patchSelector },
        { id: 'question-composer', file: files.questionComposer, marker, transform: patchComposer },
    ], report);
}

module.exports = { createQuestionStore, patchQuestions, patchState, patchSelector, patchComposer, marker };
