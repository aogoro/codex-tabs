"use strict";

// Exercise host lifecycle methods with test doubles for VS Code, transport and HTML.
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
}
const root = path.resolve(option("--root", path.join(__dirname, "..")));
if (args.includes("--help")) {
  console.log("node --expose-gc scripts/memory-lifecycle.cjs [--root REPO] [--bundle HOST_JS] [--output JSON]\nWithout --bundle, creates and patches an isolated fixture. Never reads the live Cursor registry.");
  process.exit(0);
}
if (typeof global.gc !== "function") throw Error("Run with node --expose-gc");
for (let i = 0; i < args.length; i += 2) if (!["--root", "--bundle", "--output"].includes(args[i]) || args[i + 1] === undefined) throw Error("Unknown or incomplete option: " + args[i]);
const helper = require(root + "/tests/helpers.cjs");
const endBrace = vm.runInContext("findBraceSpanEnd", helper.load().context);
let fixtureDir;
process.on("exit", () => {
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
});
let sourcePath = option("--bundle");
const isFixture = !sourcePath;
if (isFixture) {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-memory-fixture-"));
  const files = { "package.json": JSON.stringify({ version: "memory-fixture" }), "out/extension.js": helper.host, "webview/assets/route-scope-a.js": helper.nativeRoute, "webview/assets/app-main-a.js": helper.nativeTable, "webview/assets/document-title-a.js": helper.documentTitle, "webview/assets/use-navigate-to-local-conversation-a.js": helper.hook };
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(fixtureDir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  const report = helper.load().api.patchCodex(fixtureDir);
  assert.deepEqual(Array.from(report.skipped), []);
  sourcePath = path.join(fixtureDir, "out/extension.js");
}
const source = fs.readFileSync(sourcePath, "utf8");
const sha256 = crypto.createHash("sha256").update(source).digest("hex");
function method(name) {
  const matches = [...source.matchAll(new RegExp("(?<![\\w$.])(?:async )?" + name + "\\([^)]*\\)\\s*\\{", "g"))];
  if (isFixture && !matches.length && name === "getWebviewForPanel") return "getWebviewForPanel(panel){return panel.webview}";
  if (isFixture && !matches.length && name === "removePanel") return "removePanel(panel){this.editorPanels.delete(panel)}";
  assert.equal(matches.length, 1, name + " definition must be unique");
  const start = matches[0].index;
  const end = endBrace(source, source.indexOf("{", start));
  const text = source.slice(start, end + 1);
  new vm.Script("class Probe {" + text + "}");
  return text;
}
const methodNames = ["codexTabsRegisterDocuments", "codexTabsOpenDocument", "codexTabsPresent", "codexTabsWatchClosedTabs", "codexTabsOnViewDispose", "registerOnDidDisposeForWebviewPanel", "getWebviewForPanel", "removePanel", "initializeWebview"];
if (/codexTabsLiveViewListeners\(\)\s*\{/.test(source)) methodNames.push("codexTabsLiveViewListeners");
const methods = methodNames.map(method).join("\n");
function event() {
  const callbacks = new Set();
  return { listen(fn) {
    callbacks.add(fn);
    return { dispose() {
      callbacks.delete(fn);
    } };
  }, fire(value) {
    for (const fn of [...callbacks]) fn(value);
  }, clear() {
    callbacks.clear();
  } };
}
const weakPanels = [], weakViews = [], livePanels = new Set(), serializers = new Map(), timers = new Set(), workerViews = new Set(), coordinationViews = new Set(), chunkViews = new Set(), store = new Map();
const closed = event();
let now = 0, heavy = 0, ready = 0;
const uri = (value) => {
  const url = new URL(value);
  return helper.uri(url.pathname, url.search.slice(1));
};
const dt = { Uri: { parse: uri, joinPath: (...parts) => parts.join("/") }, ViewColumn: { Active: 1 }, window: {
  tabGroups: { all: [{ tabs: [] }], onDidChangeTabs: closed.listen },
  showErrorMessage() {
  },
  registerWebviewPanelSerializer(type, serializer) {
    serializers.set(type, serializer);
    return { dispose() {
      serializers.delete(type);
    } };
  },
  createWebviewPanel(type, title, placement, options) {
    const disposed = event(), changed = event(), messages = event();
    let dead = false;
    const view = { html: "", onDidReceiveMessage: messages.listen };
    const panel = {
      viewType: type,
      title,
      visible: true,
      active: false,
      options,
      viewColumn: placement.viewColumn,
      get webview() {
        if (dead) throw Error("Disposed webview");
        return view;
      },
      onDidDispose: disposed.listen,
      onDidChangeViewState: changed.listen,
      reveal() {
        this.visible = true;
        changed.fire({ webviewPanel: this });
      },
      mount() {
        messages.fire({ type: "codex-tabs-bootstrap-mounted" });
      },
      ready() {
        messages.fire({ type: "ready" });
        ready++;
      },
      hide() {
        this.visible = false;
        changed.fire({ webviewPanel: this });
      },
      dispose() {
        if (dead) return;
        dead = true;
        livePanels.delete(panel);
        disposed.fire();
        disposed.clear();
        changed.clear();
        messages.clear();
      }
    };
    livePanels.add(panel);
    weakPanels.push(new WeakRef(panel));
    weakViews.push(new WeakRef(view));
    return panel;
  }
} };
class RendererReadyTimer {
  markMessageReceived() {
  }
  start() {
  }
  dispose() {
  }
}
// These native import aliases belong to the verified 26.1123.92249 host.
// An incompatible bundle should fail the probe rather than report zero retention.
const context = {
  dt,
  v: dt,
  URLSearchParams,
  require,
  Date: class extends Date {
    static now() {
      return now;
    }
  },
  setTimeout(fn, ms) {
    const timer = { fn, deadline: now + ms };
    timers.add(timer);
    return timer;
  },
  clearTimeout(timer) {
    timers.delete(timer);
  },
  _q: RendererReadyTimer,
  Pq: async () => "<!doctype html><title>memory probe boundary</title>",
  lT: () => ({ type: "connection-status" }),
  ker: { safeParse: () => ({ success: false }) }
};
const host = vm.runInNewContext("new (class Host {" + methods + "})()", context);
Object.assign(host, {
  editorPanels: new Map(),
  subscriptions: [],
  extensionUri: "probe",
  logger: { warning() {
  }, error() {
  } },
  rendererTimer: { dispose() {
  } },
  globalState: { async getStored(key) {
    return store.get(key);
  }, async update(key, value) {
    if (value === undefined) store.delete(key);
    else store.set(key, value);
  } },
  isPanelAlive(panel) {
    return this.editorPanels.has(panel);
  },
  getActivePanelFocusedView() {
    return undefined;
  },
  clearPendingRequestsForWebview() {
  },
  disposeClientCoordinationForWebview(view) {
    coordinationViews.delete(view);
  },
  registerClientCoordinationForWebview(view) {
    coordinationViews.add(view);
  },
  workerBusMessageHandler: { registerWebview(view) {
    workerViews.add(view);
  }, unregisterWebview(view) {
    workerViews.delete(view);
  } },
  chunkedMessageSender: { dispose(view) {
    chunkViews.delete(view);
  } },
  webviewMetaTags() {
    return "";
  },
  codexTabsUiReadinessMeta() {
    return "";
  },
  getChatFontSettings() {
    return {};
  },
  sendChatFontSettings() {
  },
  postMessageToWebview() {
  },
  sendCustomPrompts() {
  },
  sendPersistedAtomState() {
  },
  handleMessage() {
  },
  codexMcpConnection: { getAppServerVersion() {
    return "probe";
  }, getRequestUserInputAutoResolutionSnapshot() {
    return [];
  } },
  async resolveCustomEditor(document, panel, token) {
    assert.equal(token.isCancellationRequested, false);
    heavy++;
    this.editorPanels.set(panel, { uri: document.uri, initialRoute: "/Codex" });
    this.registerOnDidDisposeForWebviewPanel(panel);
    chunkViews.add(panel.webview);
    await this.initializeWebview(panel.webview, "editor", panel.onDidDispose);
  }
});
async function tick(ms) {
  now += ms;
  for (const timer of [...timers]) if (timer.deadline <= now && timers.delete(timer)) await timer.fn();
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
async function collect() {
  for (let i = 0; i < 4; i++) {
    await new Promise(setImmediate);
    global.gc();
  }
}
function counts() {
  return { documents: host.codexTabsDocuments?.size ?? 0, panelTypes: host.codexTabsPanelTypes?.size ?? 0, opening: host.codexTabsOpening?.size ?? 0, editorPanels: host.editorPanels.size, viewListeners: host.codexTabsViewListeners?.size ?? 0, workerViews: workerViews.size, coordinationViews: coordinationViews.size, chunkViews: chunkViews.size, timers: timers.size, routeStore: store.size, serializers: serializers.size, providerSubscriptions: host.subscriptions.length, heldPanels: weakPanels.filter((ref) => ref.deref()).length, heldWebviews: weakViews.filter((ref) => ref.deref()).length };
}
async function openVisit(width, cycle) {
  for (let index = 0; index < width; index++) {
    const document = helper.uri("/Codex", "codexOpen=memory-" + cycle + "-" + index);
    await host.codexTabsOpenDocument(document, { slot: index + 1, restore: true, preserveFocus: true });
  }
  for (const panel of livePanels) {
    panel.mount();
    await tick(100);
    panel.ready();
    panel.hide();
  }
  assert.equal(host.editorPanels.size, width);
  assert.equal(workerViews.size, isFixture ? 0 : width);
  assert.equal(host.codexTabsDocuments.size, width);
  assert.equal(host.codexTabsViewListeners.size, width * 2);
  await collect();
  return { heapUsed: process.memoryUsage().heapUsed, ...counts() };
}
async function closeAll() {
  for (const panel of [...livePanels]) panel.dispose();
  await tick(1500);
}
(async () => {
  for (let i = 0; i < 3; i++) {
    await openVisit(15, "warm-" + i);
    await closeAll();
    await collect();
  }
  const rows = [];
  for (const width of [1, 5, 15]) {
    await collect();
    const baselineHeap = process.memoryUsage().heapUsed;
    const samples = [];
    for (let cycle = 1; cycle <= 10; cycle++) {
      const opened = await openVisit(width, width + "-" + cycle);
      await closeAll();
      await collect();
      const after = { heapUsed: process.memoryUsage().heapUsed, ...counts() };
      for (const key of ["documents", "panelTypes", "opening", "editorPanels", "viewListeners", "workerViews", "coordinationViews", "chunkViews", "timers", "routeStore"]) assert.equal(after[key], 0, key + " leaked after close");
      assert.equal(after.heldPanels, 0, "unexpected retained panels");
      assert.equal(after.heldWebviews, 0, "unexpected retained webviews");
      assert.equal(after.serializers, 15);
      assert.equal(after.providerSubscriptions, 18);
      samples.push({ cycle, opened, after, deltaHeap: after.heapUsed - baselineHeap });
    }
    rows.push({ width, cycles: 10, baselineHeap, samples });
  }
  for (const subscription of host.subscriptions.splice(0)) subscription.dispose();
  await collect();
  const afterProviderShutdown = counts();
  for (const [key, value] of Object.entries(afterProviderShutdown)) assert.equal(value, 0, key + " retained after provider shutdown");
  const result = { kind: "host-lifecycle-with-boundary-doubles", fixture: isFixture, sha256, methods: methodNames, node: process.version, warmupCycles: 3, warmupWidth: 15, totalOpened: heavy, totalReady: ready, rows, afterProviderShutdown, limitations: ["No real Electron renderer, DOM, React tree, Chromium heap or GPU allocation is exercised.", "resolveCustomEditor is a boundary double; listed extracted lifecycle methods including initializeWebview and disposal execute verbatim; fixture mode supplies getWebviewForPanel/removePanel boundaries.", "HTML loader, readiness timer, transport and VS Code API are boundary doubles. Heap values represent isolated Node host lifecycle overhead, not production per-tab memory. Heap also includes telemetry and WeakRef records accumulated across cycles."] };
  if (option("--output")) fs.writeFileSync(path.resolve(option("--output")), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ kind: result.kind, sha256, totalOpened: heavy, totalReady: ready, rows: rows.map((row) => ({ width: row.width, cycles: row.cycles, baselineHeap: row.baselineHeap, closedHeapFirst: row.samples[0].after.heapUsed, closedHeapLast: row.samples.at(-1).after.heapUsed, minClosedHeap: Math.min(...row.samples.map((x) => x.after.heapUsed)), maxClosedHeap: Math.max(...row.samples.map((x) => x.after.heapUsed)), maxOpenHeap: Math.max(...row.samples.map((x) => x.opened.heapUsed)), maxRetainedPanels: Math.max(...row.samples.map((x) => x.after.heldPanels)), maxRetainedWebviews: Math.max(...row.samples.map((x) => x.after.heldWebviews)), lastCounts: row.samples.at(-1).after })), afterProviderShutdown: result.afterProviderShutdown }, null, 2));
})().catch((error) => {
  console.error(error.stack);
  process.exitCode = 1;
}).finally(() => {
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
});
