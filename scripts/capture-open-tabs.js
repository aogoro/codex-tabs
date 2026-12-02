#!/usr/bin/env node
'use strict';

// One-time upgrade aid for macOS. Read only the saved editor grid for the
// requested workspace. Browser history and chat contents are not needed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { execFileSync } = require('node:child_process');

const gridQuery = `
WITH layout AS (
    SELECT json_extract(value, '$."editorpart.state".serializedGrid.root') AS grid
    FROM ItemTable WHERE key = 'memento/workbench.parts.editor'
), groupsInOrder AS (
    SELECT row_number() OVER (ORDER BY tree.id) AS viewColumn, tree.value AS editors
    FROM layout, json_tree(layout.grid) tree
    WHERE tree.key = 'editors' AND tree.type = 'array'
), documents AS (
    SELECT viewColumn, json_extract(e.value, '$.value') AS doc
    FROM groupsInOrder, json_each(editors) e
    WHERE json_extract(e.value, '$.id') = 'workbench.editors.webviewEditor'
)
SELECT viewColumn, json_extract(doc, '$.editorResource.query') AS query
FROM documents
WHERE json_extract(doc, '$.viewType') = 'chatgpt.conversationEditor'
  AND json_extract(doc, '$.editorResource.scheme') = 'openai-codex'
  AND json_extract(doc, '$.editorResource.authority') = 'route'
  AND json_extract(doc, '$.editorResource.path') = '/Codex'
`;

function findWorkspace(target, storageRoot) {
    const matches = [];
    for (const entry of fs.readdirSync(storageRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(storageRoot, entry.name);
        const metadata = path.join(dir, 'workspace.json');
        if (!fs.existsSync(metadata)) continue;
        const { folder, workspace } = JSON.parse(fs.readFileSync(metadata, 'utf8'));
        const url = folder || workspace;
        if (typeof url !== 'string' || !url.startsWith('file:')) continue;
        const localPath = fileURLToPath(url);
        if (fs.existsSync(localPath) && fs.realpathSync(localPath) === target) matches.push(dir);
    }
    if (matches.length !== 1) throw new Error('Expected exactly one saved Cursor workspace for the supplied path.');
    return matches[0];
}

function captureOpenTabs(target, storageRoot = path.join(os.homedir(), 'Library/Application Support/Cursor/User/workspaceStorage')) {
    if (!target) throw new Error('Pass the folder or .code-workspace file open in Cursor.');
    const workspace = findWorkspace(fs.realpathSync(target), storageRoot);
    const db = path.join(workspace, 'state.vscdb');
    const read = query => JSON.parse(execFileSync('/usr/bin/sqlite3', ['-readonly', '-json', db, query], { encoding: 'utf8' }).trim() || '[]');
    const initialized = read(`SELECT 1 FROM ItemTable WHERE key='aogoro.codex-tabs'
        AND json_type(value, '$."codex-tabs.workspace.v1"') IS NOT NULL`);
    if (initialized.length) return { captured: 0, message: 'Codex Tabs already tracks this workspace.' };
    const seen = new Set();
    const tabs = [];
    for (const { query, viewColumn } of read(gridQuery)) {
        if (!/^codexOpen=\d+-[a-z0-9]+$/.test(query) || !Number.isInteger(viewColumn) || viewColumn < 1 || seen.has(query)) continue;
        seen.add(query);
        tabs.push({ uri: 'openai-codex://route/Codex?' + encodeURIComponent(query), viewColumn });
    }
    if (!tabs.length) return { captured: 0, message: 'No Codex Tabs documents in the saved editor grid.' };
    const dir = path.join(workspace, 'aogoro.codex-tabs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(workspace), 'aogoro.codex-tabs')) throw new Error('Unexpected storage directory.');
    const file = path.join(dir, 'codex-tabs-open-before-upgrade.json');
    const data = JSON.stringify({ version: 1, tabs });
    if (fs.existsSync(file)) {
        if (fs.lstatSync(file).isSymbolicLink() || fs.readFileSync(file, 'utf8') !== data) throw new Error('An upgrade snapshot is already pending.');
    } else {
        const temp = path.join(dir, '.capture-' + require('node:crypto').randomUUID());
        try {
            fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
            fs.linkSync(temp, file);
        } finally {
            fs.rmSync(temp, { force: true });
        }
    }
    return { captured: tabs.length, message: 'Saved for the next activation in this workspace.' };
}

if (require.main === module) {
    try { console.log(JSON.stringify(captureOpenTabs(process.argv[2]))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { captureOpenTabs };
