# Codex Tabs for Cursor

Open Codex conversations in separate editor tabs. Select a conversation from the shared history to open it in the current tab. Codex Tabs remembers the open tabs for each workspace. Cursor saves their positions in the editor layout. After a reload, each tab returns to its last conversation. If a tab is missing from the layout, Codex Tabs can reopen it from the workspace’s saved list. An empty tab shows the Codex icon and “Codex”. A conversation tab shows the conversation title without an icon. Local titles update when a conversation is renamed.

Codex-чаты во вкладках Cursor. Выбор чата из общей истории меняет текущую вкладку. Пустая вкладка показывает значок и подпись «Codex». Во вкладке с диалогом видно его название без значка. После перезагрузки окна каждая вкладка восстанавливает свой диалог.

This unofficial extension requires the [OpenAI Codex extension](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt). Codex Tabs opens editor panels using the native Codex conversation interface and its existing connection to the Codex app server. It modifies installed Codex JavaScript bundles to add in-tab navigation, persistence and title updates. Connector icons use Codex's normal loading behaviour.

After a restart, restored tabs can show their saved titles before the Codex interface loads. Opening a restored tab loads its conversation. Once you have opened it, switching tabs keeps the editor in memory so you can return to an unfinished message or attachment.

On Codex **26.1218.51550**, unanswered mid-turn questions stay open when the agent finishes. A ❓ marks conversation tabs with pending questions. Answer in the question panel or choose **Skip** to clear a question. Codex Tabs uses the chat history to reopen pending questions after a reload. It stores question identifiers and skip status locally. It does not copy the question or answer text. To restore the original behavior, turn off `codexTabs.keepUnansweredQuestions` in Cursor settings and run **Developer: Reload Window**.

Each new Codex Tabs home tab has its own draft. To continue an unfinished message after closing its tab, run **Codex Tabs: Reopen Closed Draft** from the Command Palette. Select the draft by its first line. To remove a saved draft, use **Codex Tabs: Delete Closed Draft…** and confirm the selection. If you had an unsent message in the shared home draft before upgrading, you can still find it on the home screen of the native Codex extension.

| Command | macOS shortcut | Action |
| --- | --- | --- |
| Codex: Open | `Cmd+Shift+J` | Open another Codex home tab in the current editor group. |
| Codex: Add to Thread | `Cmd+J` in a file editor | Add the selected file and line range to the conversation. |

## Install from source on macOS

You need Cursor, the official OpenAI Codex extension and Node.js 22 or later. Run the following in a terminal to create the checkout and package it for installation:

```sh
git clone https://github.com/aogoro/codex-tabs.git
cd codex-tabs
npx --yes --package @vscode/vsce@3 -- vsce package --no-dependencies --out /tmp/codex-tabs.vsix
cursor --install-extension /tmp/codex-tabs.vsix
```

If Cursor already has this version of Codex Tabs installed, use the existing registration and continue from your checkout:

```sh
node scripts/link-checkout.js
node scripts/verify-clean-apply.js
node scripts/apply-patches.js
node scripts/verify-installed.js
```

`link-checkout.js` saves the previous installation under `~/.cursor/codex-tabs-backups/`, preserves its VSIX manifest and links the registered extension directory to this checkout. Keep the checkout at this location. Changes to its JavaScript take effect after **Developer: Reload Window** in Cursor.

## Updating

When upgrading from a version that did not remember open tabs, you can import the current workspace’s saved editor layout before the first reload. On macOS, run `node scripts/capture-open-tabs.js "/path/to/your/open/workspace"` from the updated checkout. It reads the saved Codex Tabs document IDs and editor groups. Tabs from older releases that had no saved document ID need to be reopened from history once.

Run `git pull --ff-only` in the linked checkout. After updating either extension, run the three verification and apply commands above, then reload the current window. OpenAI Codex loads its host code before Codex Tabs can apply changes during startup. The reload loads the patched host and webview together.

An older running copy of Codex Tabs may ask you to reload after this upgrade. The patch ownership format prevents it from writing old changes over the new installation.

Codex Tabs also checks for Codex updates while Cursor is running. It reports patches that no longer match the installed Codex build. To check a new build, start with the dry run below. If a previous release left unrecognized patches or a verified backup has changed, reinstall the matching official Codex extension before applying the new patches.

## Checks and rollback

Run these commands from the checkout:

| Command | What it checks or changes |
| --- | --- |
| `npm test` | Runs the regression suite on test fixtures. |
| `node scripts/verify-clean-apply.js` | Copies the target bundles to a temporary directory, applies the patches, checks their placement and syntax, applies them a second time and compares the rollback with the original files. |
| `node scripts/apply-patches.js --dry-run` | Lists planned changes to the registered Codex installation. Omit `--dry-run` to apply them. |
| `node scripts/verify-installed.js` | Checks Cursor's registrations, the link to the checkout and the patch locations in the installed bundles. |
| `node scripts/restore-backups.js` | Restores files owned by Codex Tabs from verified backups. For a lasting rollback, disable Codex Tabs first, run the command, then reload. |

The compatibility checks were exercised on OpenAI Codex **26.1123.91003** and **26.1123.92249** for macOS arm64. For an interface check, open two Codex tabs, choose different conversations, change the conversation in one tab and reload the current window. Each tab should restore its own last conversation. Rename one local conversation to check its tab title. Remote routes preserve their host and query parameters.

## Performance diagnostics

On Codex **26.1123.92249**, you can time the appearance of history rows, the message editor, the model selector and messages after opening a conversation. The measurements distinguish the native sidebar from Codex editor tabs. See the [readiness probe instructions](scripts/ui-readiness/README.md).

Run `node --expose-gc scripts/memory-lifecycle.cjs` to check whether the extension host releases panels, webviews and their listeners after repeated cycles of 1, 5 and 15 tabs. The test runs in an isolated Node process with simulated VS Code and renderer services. Pass `--bundle /path/to/installed/out/extension.js` to exercise the lifecycle methods from a patched 26.1123.92249 host.

## License

The extension code uses the MIT license. The two blossom icons belong to OpenAI. See [LICENSE](LICENSE).
