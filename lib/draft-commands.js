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

    // Close, move and reopen notifications can cross while Memento writes are
    // pending. Apply the last observed workspace transition in event order.
    let pending = Promise.resolve();
    let configured = false;
    const active = new Set();
    function enqueue(task) {
        const next = pending.then(task);
        pending = next.catch(() => {});
        return next;
    }

    async function choose(deleting) {
        try {
            await pending;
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
                if (!await openDocument(uri, { recoverDraft: true, viewColumn: vscode.ViewColumn.Active, preserveFocus: false }))
                    throw new Error('Вкладка не открылась. Черновик сохранён.');
            }
        } catch (error) {
            await vscode.window.showErrorMessage('Не удалось выполнить действие с черновиком Codex Tabs. ' + error.message);
        }
    }

    return {
        configure(uris) {
            if (configured) return pending;
            return enqueue(async () => {
                if (configured) return;
                const ids = [...new Set(uris.map(documentId).filter(Boolean))];
                await run('configure', { activeIds: ids });
                for (const id of ids) active.add(id);
                configured = true;
            });
        },
        opened(uri, recover = false) {
            const id = documentId(uri);
            return enqueue(async () => {
                if (!id || active.has(id)) return;
                await run('opened', { id, recover });
                active.add(id);
            });
        },
        closed(uri) {
            const id = documentId(uri);
            return enqueue(async () => {
                if (!id) return;
                await run('closed', { id });
                active.delete(id);
            });
        },
        reopen: () => choose(false),
        remove: () => choose(true),
    };
}

module.exports = { createDraftCommands };
