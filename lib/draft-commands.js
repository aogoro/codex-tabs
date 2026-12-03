'use strict';

const { createHash, randomUUID } = require('node:crypto');

function workspaceIdentity(vscode, context) {
    const resource = vscode.workspace?.workspaceFile ?? vscode.workspace?.workspaceFolders?.[0]?.uri ?? context.storageUri;
    if (resource) return Promise.resolve(createHash('sha256').update(resource.toString()).digest('hex'));
    const key = 'codex-tabs.draft-workspace-id.v1';
    const previous = context.workspaceState.get(key);
    if (previous) return Promise.resolve(previous);
    const id = randomUUID();
    return context.workspaceState.update(key, id).then(() => id);
}

function createDraftCommands(vscode, context, openDocument) {
    const workspaceId = workspaceIdentity(vscode, context);
    const run = async (action, options = {}) =>
        vscode.commands.executeCommand('codexTabs.drafts', { action, workspaceId: await workspaceId, ...options });
    const documentId = uri => new URLSearchParams(uri.query).get('codexOpen');

    async function choose(deleting) {
        try {
            const drafts = await run('list');
            const choices = drafts.filter(draft => !deleting || draft.canDelete).map(draft => ({
                label: draft.label || 'Черновик без текста',
                description: draft.updatedAt ? new Date(draft.updatedAt).toLocaleString() : undefined,
                draft,
            }));
            if (!choices.length) {
                await vscode.window.showInformationMessage(deleting
                    ? 'В этом рабочем пространстве нет закрытых черновиков для удаления.'
                    : 'Сохранённых закрытых черновиков Codex Tabs пока нет.');
                return;
            }
            const picked = await vscode.window.showQuickPick(choices, {
                title: deleting ? 'Удалить закрытый черновик Codex Tabs' : 'Открыть сохранённый черновик Codex Tabs',
                matchOnDescription: true,
            });
            if (!picked) return;
            const { id, revision } = picked.draft;
            if (deleting) {
                const confirmed = await vscode.window.showWarningMessage('Удалить выбранный черновик Codex Tabs?',
                    { modal: true, detail: picked.label }, 'Удалить');
                if (confirmed === 'Удалить') await run('delete', { id, revision });
            } else {
                const uri = vscode.Uri.file('/Codex').with({
                    scheme: 'openai-codex', authority: 'route', query: new URLSearchParams({ codexOpen: id }).toString(),
                });
                await openDocument(uri, { recoverDraft: true, viewColumn: vscode.ViewColumn.Active, preserveFocus: false });
            }
        } catch (error) {
            await vscode.window.showErrorMessage('Не удалось выполнить действие с черновиком Codex Tabs. ' + error.message);
        }
    }

    return {
        configure(uris) { return run('configure', { activeIds: uris.map(documentId).filter(Boolean) }); },
        opened(uri) { const id = documentId(uri); return id && run('opened', { id }); },
        closed(uri) { const id = documentId(uri); return id && run('closed', { id }); },
        reopen: () => choose(false),
        remove: () => choose(true),
    };
}

module.exports = { createDraftCommands };
