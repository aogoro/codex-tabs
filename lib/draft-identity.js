'use strict';

// The nonce belongs to the logical document, never to its reusable webview slot.
const DRAFT_IDENTITY_META = 'codex-tabs-draft-identity';
const HELPER = '__codexTabsHomeDraftKeyV1';
const MARKER = '/*codex-tabs-home-draft-identity-v1*/';
const RUNTIME = `${MARKER}var __codexTabsHomeDraftPrefixV1;function ${HELPER}(key){if(__codexTabsHomeDraftPrefixV1===void 0){const id=typeof document==='undefined'?null:document.querySelector('meta[name="${DRAFT_IDENTITY_META}"]')?.content;__codexTabsHomeDraftPrefixV1=typeof id==='string'&&id.length>0?'codex-tabs-home-v1:'+JSON.stringify([id])+':':null}return __codexTabsHomeDraftPrefixV1===null?key:__codexTabsHomeDraftPrefixV1+key}`;
const id = '[\\w$]+';

function exactlyOne(matches, description) {
    if (matches.length !== 1) throw new Error(`Expected one ${description}, found ${matches.length}`);
    return matches[0];
}

function composerCandidates(source) {
    const pattern = new RegExp('function (' + id + ')\\((' + id + ')\\)\\{switch\\(\\2.kind\\)\\{case`new`:switch\\(\\2.entrypoint\\)\\{case`home`:return ', 'g');
    return [...source.matchAll(pattern)].map(match => {
        const start = match.index;
        const end = source.indexOf('function ', start + match[0].length);
        const text = source.slice(start, end < 0 ? undefined : end);
        return { name: match[1], arg: match[2], start, text };
    }).filter(({ arg, text }) => text.includes(`${arg}.homeDraftKey??${arg}.draftThreadLocationId??`)
        && text.includes('case`panel`:return ') && text.includes('case`local`:return '));
}

function chatGptCandidates(source) {
    const pattern = new RegExp('function (' + id + ')\\((' + id + '),(' + id + '),(' + id + ')\\)\\{let\\{accountId:[^}]+authMethod:[^}]+\\}=[^;]+;return [^}]+\\}', 'g');
    return [...source.matchAll(pattern)].filter(match => match[0].includes('JSON.stringify([')
        && (match[0].includes(`${match[3]}??\`new-conversation\``)
            || match[0].includes(`${match[3]}??${HELPER}(\`new-conversation\`)`)))
        .map(match => ({ name: match[1], threadArg: match[3], start: match.index, text: match[0] }));
}

function findComposerDraftKey(source) {
    const candidates = composerCandidates(source);
    return candidates.length === 1 ? { name: candidates[0].name, arg: candidates[0].arg } : null;
}

function findChatGptHomeDraftKey(source) {
    const candidates = chatGptCandidates(source);
    return candidates.length === 1 ? { name: candidates[0].name, threadArg: candidates[0].threadArg } : null;
}

function retainedDraftLookupUsesComposerKey(mainSource, secondarySource, mainBasename) {
    const composer = findComposerDraftKey(mainSource);
    if (!composer || typeof mainBasename !== 'string' || !mainBasename) return false;
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const aliases = new Set([...mainSource.matchAll(/export\{([^}]+)\}/g)].flatMap(match =>
        match[1].split(',').flatMap(entry => {
            const found = entry.trim().match(new RegExp('^' + escape(composer.name) + ' as (' + id + ')$'));
            return found ? [found[1]] : [];
        })));
    const locals = new Set([...secondarySource.matchAll(/import\{([^}]+)\}from["']([^"']+)["']/g)].flatMap(match => {
        if (match[2] !== './' + mainBasename) return [];
        return match[1].split(',').flatMap(entry => {
            const found = entry.trim().match(new RegExp('^(' + id + ') as (' + id + ')$'));
            return found && aliases.has(found[1]) ? [found[2]] : [];
        });
    }));
    const pattern = new RegExp('function (' + id + ')\\((' + id + ')\\)\\{return \\2.value.kind===`local`&&\\2.value.conversationId!=null\\?' + id + '\\(\\2.value.conversationId\\):(' + id + ')\\(\\2.value\\)\\}', 'g');
    const candidates = [...secondarySource.matchAll(pattern)].filter(match => locals.has(match[3])
        && new RegExp('`composer-retained-documents-v1`,\\{\\}\\)\\)\\[' + escape(match[1]) + '\\(').test(secondarySource));
    return candidates.length === 1;
}

function draftIdentityApplied(source, kind) {
    if (!source.includes(RUNTIME)) return false;
    const candidates = kind === 'composer' ? composerCandidates(source) : kind === 'chatgpt' ? chatGptCandidates(source) : [];
    if (candidates.length !== 1) return false;
    const text = candidates[0].text;
    if (kind === 'composer') {
        const arg = candidates[0].arg;
        return text.includes(`${arg}.homeDraftKey??${arg}.draftThreadLocationId??${HELPER}(`)
            && text.includes(`case\`panel\`:return ${HELPER}(`);
    }
    return text.includes(`${candidates[0].threadArg}??${HELPER}(\`new-conversation\`)`);
}

function replaceCandidate(source, candidate, replacement) {
    return source.slice(0, candidate.start) + replacement + source.slice(candidate.start + candidate.text.length);
}

function addRuntime(source) {
    if (source.includes(MARKER) && !source.includes(RUNTIME)) throw new Error('Unrecognised partial draft identity patch');
    return source.includes(RUNTIME) ? source : RUNTIME + source;
}

function patchComposerDraftIdentity(source) {
    if (draftIdentityApplied(source, 'composer')) return source;
    addRuntime(source);
    const candidate = exactlyOne(composerCandidates(source), 'native composer draft key function');
    const { arg } = candidate;
    const home = new RegExp('(' + arg.replace(/\$/g, '\\$') + '\\.homeDraftKey\\?\\?' + arg.replace(/\$/g, '\\$') + '\\.draftThreadLocationId\\?\\?)([^;]+)(;case`panel`:return )([^;]+)(;case`pull-request-review`:)');
    const matches = [...candidate.text.matchAll(new RegExp(home.source, 'g'))];
    exactlyOne(matches, 'native home and panel draft fallbacks');
    const replacement = candidate.text.replace(home, (_, prefix, fallback, panel, panelFallback, next) =>
        `${prefix}${HELPER}(${fallback})${panel}${HELPER}(${panelFallback})${next}`);
    const patched = addRuntime(replaceCandidate(source, candidate, replacement));
    if (!draftIdentityApplied(patched, 'composer')) throw new Error('Composer draft identity verification failed');
    return patched;
}

function patchChatGptHomeDraftIdentity(source) {
    if (draftIdentityApplied(source, 'chatgpt')) return source;
    addRuntime(source);
    const candidate = exactlyOne(chatGptCandidates(source), 'native ChatGPT home draft key function');
    const stock = `${candidate.threadArg}??\`new-conversation\``;
    const replacement = candidate.text.replace(stock, `${candidate.threadArg}??${HELPER}(\`new-conversation\`)`);
    const patched = addRuntime(replaceCandidate(source, candidate, replacement));
    if (!draftIdentityApplied(patched, 'chatgpt')) throw new Error('ChatGPT draft identity verification failed');
    return patched;
}

module.exports = {
    draftKeyRuntime: RUNTIME, draftKeyMarker: MARKER, draftKeyHelper: HELPER,
    DRAFT_IDENTITY_META, findComposerDraftKey, findChatGptHomeDraftKey,
    patchComposerDraftIdentity, patchChatGptHomeDraftIdentity, draftIdentityApplied,
    retainedDraftLookupUsesComposerKey,
};
