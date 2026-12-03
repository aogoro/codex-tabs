# Codex renderer readiness probe

`lib/ui-readiness-probe.js` is the opt-in observer for the native Codex panel and Codex editor tabs in the same Cursor window. Loading the standalone browser script installs an API but starts no measurement. The standalone core does not change installed bundles, open a window, reload Cursor, enable remote debugging, create a port, send messages, or store reports. The installed opt-in integration described below uses the existing Codex message dispatcher and a local output channel.

The selector profile comes from installed Codex **26.1123.92249**. Run `verify-source.cjs <installed-extension-directory>` before using it on a build. The check reads bundle bytes and checks static markers; it does not prove that the loaded UI uses those bytes. Other builds need a separately checked profile. Missing milestones remain unobserved, never PASS.

## Arm the next normal provider load

The optional integration is included in Codex Tabs' normal patch plan only for Codex **26.1123.92249**. It is omitted on other versions, including 91003. Installing or applying a candidate remains a separate action; these scripts do not install it.

After installing and verifying a compatible build, run from that same checkout:

```sh
node scripts/ui-readiness/arm.cjs
```

The command selects the registered native Codex installation, validates its owned patch manifest, current applied hashes and implementation fingerprint, then writes one empty private `.codex-tabs/ui-readiness.arm` file. No chat data is read. An existing fresh flag is preserved; an expired owned empty flag can be replaced. The command prints only the implementation fingerprint and fixed limits.

The next compatible native provider starts a shared asynchronous preflight in its constructor and consumes the flag once. HTML generation never awaits diagnostic filesystem work: meta injection is synchronous and only uses an already verified result. A first HTML prepared before preflight completes is skipped; a later normally created view can still be observed. An unresolved preflight cannot delay native HTML or trigger panel lookup in the unarmed path. A provider that already checked an absent flag keeps that negative result; arm before the next normal reload/provider load. The command does not reload or open Cursor. There is no flag watcher and no remote debugging endpoint.

At most two native-panel and two tracked editor webviews reserve a probe per provider, including hidden views. A hidden view waits for visibility for at most 120 seconds; if it never becomes visible, that reservation remains unobserved and is not retried. Other editor webviews are excluded. The first and repeat labels reflect the order of validated renderer starts within each surface; they do not prove cache or process coldness. The flag expires after 24 hours, and its expiry is rechecked at each meta injection and event receipt. A probe cannot run beyond that deadline or 120 seconds after HTML preparation, whichever comes first.

After the next normal load, keep the target view visible, open history, select an idle conversation and open its model list within the observation period. Read JSON lines in **Output → Codex Tabs Performance**. This dedicated local log channel is created only on the first validated event and disposed with the provider. No native telemetry logger is called. The host accepts only fixed milestone names, finite bounded numeric fields and a consecutive sequence, from an armed owned view, with a maximum of 32 events per view.

Host elapsed time starts at entry to native `initializeWebview` and ends at each metric receipt. Renderer elapsed time starts at the route bridge's React effect; history-message latency starts at its history-row click. These exclude earlier extension/process startup and are not a full command-to-ready measurement. The route-effect boundary can see controls that were already rendered; those events carry an `already-present` milestone instead of a loading latency.

Only `renderer-start` and `stopped` include memory samples: host `process.memoryUsage().heapUsed`/RSS and Chromium `performance.memory.usedJSHeapSize` when available (otherwise null). Host memory belongs to the shared extension-host process; renderer memory belongs to a shared renderer isolate and is not per-tab memory. `stopped` usually precedes actual tab closure; it does not demonstrate memory release after closing tabs.

## Startup embedding

The CommonJS export at `scripts/ui-readiness/probe.js` aliases the self-contained function in `lib/ui-readiness-probe.js`. An existing, authorized renderer bootstrap can embed its `toString()` and call it in that webview's global context:

```js
const createCodexUiReadiness = require('./scripts/ui-readiness/probe');
// Inside the selected webview, after opt-in has been checked:
const probe = createCodexUiReadiness(globalThis, {
    surface: 'editor-tab', // or 'native-panel'; supplied by the owning host
    scenario: 'cold',     // or 'warm'; an operator/host label, not auto-detected
    boundary: 'renderer-bootstrap-script',
}, report => existingSanitizedMetricsSink(report));
```

The sink receives a fresh JSON copy at start, each first milestone, completed history observation, and stop. No `postMessage` bridge is provided. A host integrating this function must validate incoming reports, authenticate their owning webview, check the installed version, and supply its own gated transport. `lib/ui-readiness.js` supplies the gated existing-dispatcher integration used by the normal patch plan. A failing sink stops observation without throwing into application event handlers.

The function returns `{start, snapshot, stop, uninstall}`. `start(options)` can begin another observation after a stop; reports are not retained by the probe after stopping. Observation stops after 120 seconds, when the document becomes hidden, on explicit stop, or after 100 history selections. `stop()` returns the final report and removes observers, listeners and timers. `uninstall()` also removes the standalone global API when it owns that API.

## Manual use in the current window

Open **Developer: Open Webview Developer Tools** in the existing Cursor window and select the target Codex webview context. Use the Sources Snippets editor to run `lib/ui-readiness-probe.js`. Do not select the workbench, a Bro frame, or an unrelated Codex tab. Then run:

```js
codexUiReadiness.start({surface: 'native-panel', scenario: 'warm'});
```

Keep that panel visible. Open its history, select a conversation, and open the model picker to its model list. The probe never clicks controls, changes a model, sends a prompt, or reads a chat. Retrieve only the sanitized report:

```js
codexUiReadiness.snapshot();
const result = codexUiReadiness.stop();
codexUiReadiness.uninstall();
```

Repeat with `surface: 'editor-tab'` in the selected tab's own context. For repeated warm observations, start before opening history/model lists and before selecting history again. Already visible controls are explicitly marked `alreadyPresentAtStart: true`; their observed latency does not measure loading. Each run has an independent clock and no chat, document or tab identifier.

## What the numbers mean

All elapsed times use the selected renderer's `performance.now()`. Zero is the timing initialization inside `start`, after selector validation. It excludes the host command, extension activation, network requests and process launch. `documentAgeAtStartMs` is the renderer clock value at entry, useful for identifying late attachment. It does not recover milestones that occurred before attachment. `boundary: 'renderer-bootstrap-script'` is accepted only as a caller's declaration of placement; the probe does not verify its own injection site.

A manually attached run cannot measure cold renderer bootstrap. An early bootstrap embed can observe subsequent DOM readiness from script entry; it still excludes earlier HTML generation, extension activation and host IPC. `host.status` and `bootstrap.status` remain `not-measured`. Keep native `app_start`/`marksMs` spans separate: these clocks and boundaries are not interchangeable. `cold` and `warm` are labels for the reproduction conditions; the probe does not clear caches or claim a cold process start.

| Field | Observation |
| --- | --- |
| `historyListVisible` | At least one visible history row. Sidebar rows use `data-app-action-sidebar-thread-row`. Shared task rows use the root `data-title-aligned-trailing-rail` containing `data-thread-title`; unrelated sidebar controls do not match. This does not imply the complete list has loaded. |
| `composerEnabled` | A visible, enabled editable element under `data-codex-composer-root` or `data-composer-input`. This does not prove prompt submission. |
| `modelControlEnabled` | An enabled button containing `data-model-selection-label`. A trigger alone does not establish available model choices. |
| `modelChoicesAvailable` | At least two visible enabled `menuitemradio` options under `data-model-picker-view`, excluding `aria-describedby` rows. In this build, locked/rate-limited options carry that attribute. This measures the open model list, not successful backend model selection. |
| `messagesVisibleAfterMs` | Time from a trusted unmodified primary history-row click to a newly mounted visible user/assistant message element. An element already present at the click cannot satisfy the observation. |

New readiness observations require two samples on separate animation frames, with at least 100 ms between them. The mutation observer only schedules coalesced work; scans happen at most once per 100 ms plus an animation frame, and finished milestones are no longer queried. A 250 ms timer also checks visibility changes without DOM mutations. The automatic integration may shorten the 120-second limit to respect the HTML-preparation deadline and arming expiry. Times are conservative observation latencies, not exact paint timestamps. DevTools and the probe add overhead. Geometry/visibility checks do not prove that another surface does not cover the element.

History selection attribution is temporal and structural. Nested action buttons and modified clicks are excluded. Because no chat identifier or route is read, an unrelated concurrent message mount can confound the result. Test an idle conversation and make one selection at a time. Reused DOM nodes, empty conversations, cancelled navigation and unsupported markup remain unresolved. The probe does not infer successful conversation identity, full transcript load, keyboard-only navigation, or complete rendering of rich attachments.

The probe reads structure, geometry, computed styles and fixed boolean state attributes. It does not read text, input values, URLs, routes, model names, chat IDs, filesystem paths, React state, network traffic or message payloads. Reports contain only fixed labels, numeric timings/statuses and the numeric or null renderer memory sample. Optional `historyRows` and `modelChoices` overrides are local selectors and are never included in reports; use static attributes only.

## Offline validation

`verify-fixture.cjs` uses an existing local `playwright-core` installation and Chrome executable. It launches an isolated headless Chrome for the synthetic `fixture.html`, blocks page requests, then closes it. It does not launch or connect to Cursor. It uses Playwright's browser pipe solely for this fixture; the live probe has no browser automation dependency.

```sh
node scripts/ui-readiness/verify-fixture.cjs /absolute/path/to/playwright-core /absolute/path/to/Chrome
node scripts/ui-readiness/verify-source.cjs /absolute/path/to/installed-codex-extension
node scripts/ui-readiness/verify-wiring.cjs
node --check lib/ui-readiness-probe.js
```

The fixture checks delayed history/editor readiness, disabled model choices, fresh-message observation after a real browser click, rejection of existing message nodes, warm already-present flags, output privacy and cleanup. The provider wiring fixture checks empty arming, fingerprint validation, cached absence, single claim, per-surface reservations, TTL after claim, event allowlisting, budgets, local output wiring and the unarmed no-observer path. The source check and fixtures passed locally. Neither is live Cursor UI acceptance, and no installed extension was changed for these checks.
