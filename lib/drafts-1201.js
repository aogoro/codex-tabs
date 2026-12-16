'use strict';

const fs = require('node:fs');
const { DraftArchive } = require('./draft-archive');
const { draftKeyHelper: HELPER, draftKeyMarker: MARKER, draftKeyRuntime: RUNTIME } = require('./draft-identity');
const LIMIT_MARKER = '/*codex-tabs-owned-draft-limits-v1*/';
const OWNER = DraftArchive.prototype.owner.toString().replace(/^owner\(/, 'function __codexTabsDraftOwner(').replace(/this\.owner\(/g, '__codexTabsDraftOwner(');
const LIMIT_RUNTIME = LIMIT_MARKER + OWNER;
const id = '[\\w$]+';
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function one(matches, label) {
    if (matches.length !== 1) throw new Error(`Unsupported Codex 1201 ${label}: found ${matches.length}`);
    return matches[0];
}
function composer(source) {
    return one([...source.matchAll(new RegExp('function (' + id + ')\\((' + id + ')\\)\\{switch\\(\\2.kind\\)\\{case"new":switch\\(\\2.entrypoint\\)\\{case"home":return \\2.homeDraftKey\\?\\?\\2.draftThreadLocationId\\?\\?[^;]+;case"panel":return[^;]+;case"pull-request-review":[\\s\\S]+?case"other":return"other"\\}\\}', 'g'))], 'composer key');
}
function chat(source) {
    return one([...source.matchAll(new RegExp('function (' + id + ')\\((' + id + '),(' + id + '),(' + id + ')\\)\\{let\\{accountId:[^}]+authMethod:[^}]+\\}=[^;]+;return"comparison"!==\\4[\\s\\S]+?JSON.stringify\\(\\[[^;]+?\\):null\\}', 'g'))].filter(m => m[0].includes(`${m[3]}??"new-conversation"`) || m[0].includes(`${m[3]}??${HELPER}("new-conversation")`)), 'ChatGPT key');
}
function retainedDirect(route, table, key) {
    const start = route.indexOf('Sd8U(');
    if (start < 0 || !route.slice(start, start + 8000).includes(',e:' + key + ',')) return false;
    const storage = /HWdm\([\w$]+,[\w$]+,[\w$]+\)\{[^}]{0,500}let ([\w$]+)="composer-retained-documents-v1",([\w$]+)=[\w$]+\.m\(\1,void 0\);[\s\S]{0,600}?,M:\2,N:\1,/.test(table);
    if (!storage) return false;
    // The attachment module also defines a key helper. Only accept the one
    // used to read the retained document through the HWdm storage exports.
    const lookup = /function ([\w$]+)\(([\w$]+)\)\{return"local"===\2\.value\.kind&&null!=\2\.value\.conversationId\?[\w$]+\.\$\(\2\.value\.conversationId\):([\w$]+)\.e\(\2\.value\)\}/g;
    for (const match of table.matchAll(lookup)) {
        const prefix = table.slice(Math.max(0, match.index - 20000), match.index);
        const factory = [...prefix.matchAll(/(?:^|[,{])[\w$]{4}\([\w$]+,[\w$]+,([\w$]+)\)\{/g)].at(-1);
        if (!factory) continue;
        const body = prefix.slice(factory.index);
        const read = new RegExp('let (' + id + ')=' + escape(match[1]) + '\\((' + id + ')\\),' + id + '=\\(\\2\\.get\\((' + id + ')\\.M\\)\\?\\?' + id + '\\.T\\(\\3\\.N,\\{\\}\\)\\)\\[\\1\\]').exec(body);
        const imported = (alias, module) => new RegExp('(?:var |,)' + escape(alias) + '=' + escape(factory[1]) + '\\("' + module + '"\\)').test(body);
        if (read && imported(match[3], 'Sd8U') && imported(read[3], 'HWdm')) return true;
    }
    return false;
}
function retained(route, table) {
    const key = composer(route)[1];
    // Webpack exports must connect the retained key to the same composer key,
    // and the retained read must actually use that local function's result.
    if (!route.includes(`eL:${key},`)) return retainedDirect(route, table, key);
    const lookup = new RegExp('function (' + id + ')\\((' + id + ')\\)\\{return"local"===\\2.value.kind&&null!=\\2.value.conversationId\\?\\(0,' + id + '\\.s8\\)\\(\\2.value.conversationId\\):\\(0,(' + id + ')\\.eL\\)\\(\\2.value\\)\\}', 'g');
    return [...table.matchAll(lookup)].some(m => {
        const alias = escape(m[3]);
        if (!new RegExp('(?:var |,)' + alias + '=n\\("Sd8U"\\)').test(table)) return false;
        return new RegExp('let (' + id + ')=' + escape(m[1]) + '\\((' + id + ')\\),(' + id + ')=\\(\\2.get\\((' + id + ')\\.Mj\\)\\?\\?\\(0,' + id + '\\.TB\\)\\(\\4.Nx,\\{\\}\\)\\)\\[\\1\\]').test(table)
            && table.includes('let u="composer-retained-documents-v1",c=');
    });
}
function identityApplied(source, kind) {
    if (!source.includes(RUNTIME)) return false;
    try {
        const m = kind === 'composer' ? composer(source) : chat(source);
        if (kind === 'chat') return m[0].includes(`${m[3]}??${HELPER}("new-conversation")`);
        return m[0].includes(`${m[2]}.homeDraftKey??${m[2]}.draftThreadLocationId??${HELPER}(`)
            && m[0].includes(`case"panel":return ${HELPER}(`);
    } catch { return false; }
}
function patchIdentity(source, kind) {
    if (identityApplied(source, kind)) return source;
    if (source.includes(MARKER)) throw new Error('Partial Codex 1201 draft identity patch');
    const m = kind === 'composer' ? composer(source) : chat(source);
    let next;
    if (kind === 'chat') next = m[0].replace(`${m[3]}??"new-conversation"`, `${m[3]}??${HELPER}("new-conversation")`);
    else {
        const pattern = new RegExp('(' + escape(m[2]) + '\\.homeDraftKey\\?\\?' + escape(m[2]) + '\\.draftThreadLocationId\\?\\?)([^;]+)(;case"panel":return)([^;]+)(;case"pull-request-review":)');
        next = m[0].replace(pattern, (_, prefix, home, panel, fallback, rest) => `${prefix}${HELPER}(${home})${panel} ${HELPER}(${fallback})${rest}`);
    }
    let result = source.slice(0, m.index) + next + source.slice(m.index + m[0].length);
    if (!result.includes(RUNTIME)) result = RUNTIME + result;
    if (!identityApplied(result, kind)) throw new Error('Codex 1201 draft identity verification failed');
    return result;
}
const BYTE_LIMIT = /for\(let\[([\w$]+),([\w$]+)\]of Object\.entries\(([\w$]+)\)\.reverse\(\)\)\{(if\(__codexTabsDraftOwner\(\1\)!==undefined\)continue;)?let ([\w$]+)=new TextEncoder/g;
// In the split reducer, both inline helper calls must trim the same record.
const SPLIT_LIMIT = /null!=(?<maxEntries>[\w$]+)&&function\((?<entryRecord>[\w$]+),(?<entryLimit>[\w$]+),[\w$]+\)\{(?<entries>let (?<keys>[\w$]+)=Object\.keys\(\k<entryRecord>\)(?<filter>\.filter\(key=>__codexTabsDraftOwner\(key\)===undefined\))?,[\w$]+=Math\.max\(0,\k<keys>.length-\k<entryLimit>\);)[\s\S]{1,500}?\}\((?<record>[\w$]+),\k<maxEntries>,[\w$]+\),null!=(?<options>[\w$]+)\.maxBytes&&function\((?<byteRecord>[\w$]+),[\w$]+\)\{let [\w$]+=2;/g;

function hasDraftLimits(source) {
    return source.includes('maxEntries') && source.includes('maxBytes') && !source.matchAll(BYTE_LIMIT).next().done;
}

function limitAnchors(source) {
    const bytes = one([...source.matchAll(BYTE_LIMIT)], 'record byte limit');
    const inline = [...source.matchAll(/if\(null!=(?<limit>[\w$]+)\)\{(?<entries>let (?<keys>[\w$]+)=Object\.keys\((?<record>[\w$]+)\)(?<filter>\.filter\(key=>__codexTabsDraftOwner\(key\)===undefined\))?,[\w$]+=Math\.max\(0,\k<keys>.length-\k<limit>\);)/g)];
    if (inline.length) {
        const { entries, record, filter } = one(inline, 'record entry limit').groups;
        if (record !== bytes[3]) throw new Error('Codex draft limits use different records');
        return { entries, record, filter, bytes };
    }
    const split = one([...source.matchAll(SPLIT_LIMIT)], 'split record limits');
    const { entries, entryRecord, filter, record, byteRecord, options } = split.groups;
    const start = bytes.index + bytes[0].length;
    const end = source.slice(start, start + 280);
    if (split.index + split[0].length !== bytes.index || byteRecord !== bytes[3] ||
        !end.includes('}}(' + record + ',' + options + '.maxBytes),' + record)) {
        throw new Error('Codex draft limits use different records');
    }
    return { entries, record: entryRecord, filter, bytes };
}
function limitsApplied(source) {
    if (!source.includes(LIMIT_RUNTIME)) return false;
    try { const { filter, bytes } = limitAnchors(source); return !!filter && !!bytes[4]; } catch { return false; }
}
function patchLimits(source) {
    if (limitsApplied(source)) return source;
    if (source.includes(LIMIT_MARKER)) throw new Error('Partial Codex 1201 draft limit patch');
    const { entries, record, bytes } = limitAnchors(source);
    const next = source.replace(entries, entries.replace(`Object.keys(${record})`, `Object.keys(${record}).filter(key=>__codexTabsDraftOwner(key)===undefined)`))
        .replace(bytes[0], bytes[0].replace('){let ', `){if(__codexTabsDraftOwner(${bytes[1]})!==undefined)continue;let `));
    const result = LIMIT_RUNTIME + next;
    if (!limitsApplied(result)) throw new Error('Codex 1201 draft limit verification failed');
    return result;
}
function patchDrafts(assetsDir, applyGroup, report, io = fs, files) {
    if (!files?.route || !files?.draftChat || !files?.draftLimits) throw new Error('Missing Codex 1201 draft assets');
    if (!retained(io.readFileSync(files.route, 'utf8'), io.readFileSync(files.draftChat, 'utf8'))) throw new Error('Unsupported Codex 1201 retained draft lookup');
    return applyGroup([
        { id: 'renderer-composer-draft-key', file: files.route, verify: s => identityApplied(s, 'composer'), transform: s => patchIdentity(s, 'composer') },
        { id: 'renderer-chatgpt-home-draft-key', file: files.draftChat, verify: s => identityApplied(s, 'chat'), transform: s => patchIdentity(s, 'chat') },
        { id: 'renderer-owned-draft-limits', file: files.draftLimits, verify: limitsApplied, transform: patchLimits },
    ], report);
}
function checkDrafts(files) {
    try {
        const route = fs.readFileSync(files.route, 'utf8'), table = fs.readFileSync(files.draftChat, 'utf8');
        return { documentDrafts: identityApplied(route, 'composer') && identityApplied(table, 'chat') && retained(route, table),
            archivedDrafts: limitsApplied(fs.readFileSync(files.draftLimits, 'utf8')) };
    } catch { return { documentDrafts: false, archivedDrafts: false }; }
}
module.exports = { patchDrafts, checkDrafts, hasDraftLimits };
