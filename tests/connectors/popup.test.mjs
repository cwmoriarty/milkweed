import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TargetConnector } from "../../extension/src/connectors/targetConnector.js";
import { ShopAppConnector } from "../../extension/src/connectors/shopAppConnector.js";
import { WalmartConnector } from "../../extension/src/connectors/walmartConnector.js";
import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";
import { AmazonConnector } from "../../extension/src/connectors/amazonConnector.js";
import { ConnectorRegistry } from "../../extension/src/connectors/registry.js";
import { NormalizedReceipt, NormalizedItem, Transaction } from "../../extension/src/engine/models.js";
import {
  matchDirect,
  matchSplitShipments,
  matchDeliveryTips,
  matchRefunds,
  findClosestCandidates,
  buildSplitsForOrder,
  findMatchingCategory,
} from "../../extension/src/engine/matcher.js";
import { mapItemToCategory } from "../../extension/src/engine/categoryMapper.js";
import { MonarchClient } from "../../extension/src/clients/monarchClient.js";
import { computeMinimalSearchRoots, mergeReceiptNoteWithExisting } from "../../extension/src/clients/monarchUtils.js";
import { AmazonClient } from "../../extension/src/clients/amazonClient.js";
import { parseLightweightHtml } from "../../extension/src/utils/htmlParser.js";
import { computeQuickActionStores } from "../../extension/src/utils/quickActions.js";
import { renderMatchesRows } from "../../extension/src/popup/tableRenderer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, "../fixtures");

// Restore globals that tests stub (chrome/browser/fetch) so tests cannot leak into each other.
const ORIGINAL_GLOBALS = { chrome: globalThis.chrome, browser: globalThis.browser, fetch: globalThis.fetch };
afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_GLOBALS)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

test("Popup UI & verbose scan: gear button, header italic version, white verbose log box, and synchronous listener setup", async () => {
  const popupHtml = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.html"),
    "utf8"
  );
  const popupCss = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.css"),
    "utf8"
  );
  const popupJs = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.js"),
    "utf8"
  );
  const serviceWorkerJs = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/background/serviceWorker.js"),
    "utf8"
  );

  // Header version right next to Milkweed title + top-right gear + white verbose log box + cancel button
  // Version is read from the manifest at runtime (single source of truth)
  assert.match(popupHtml, /<h1>Milkweed<\/h1>\s*<span class="header-version"><\/span>/);
  assert.match(popupJs, /getExtensionVersion\(\)/);
  assert.doesNotMatch(popupJs, /version: "\d+\.\d+\.\d+"/);
  assert.match(popupHtml, /id="brand-home-btn"/);
  assert.match(popupHtml, /id="view-monarch"/);
  assert.match(popupHtml, /id="view-retailers"/);
  assert.match(popupHtml, /id="view-settings"/);
  assert.match(popupHtml, /id="monarch-debug-output"/);
  assert.match(popupHtml, /id="retailer-debug-output"/);
  assert.match(popupHtml, /id="settings-gear-btn"/);
  assert.match(popupHtml, /id="scan-verbose-log"/);
  assert.match(popupHtml, /id="cancel-scan-btn"/);
  assert.match(popupHtml, /id="quick-action-bar"/);
  assert.match(popupHtml, /id="clear-ignored-btn"/);
  assert.doesNotMatch(popupHtml, /Pin icon badge/);
  assert.match(popupHtml, /<button id="status-message"[^>]*aria-controls="scan-verbose-wrap"/);
  assert.match(popupCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(popupCss, /\.header-version\s*\{[^}]*font-style:\s*italic/s);
  assert.match(popupCss, /\.scan-verbose-log\s*\{[^}]*background-color:\s*#ffffff/s);
  assert.match(popupJs, /type:\s*"RUN_SCAN"/);
  assert.match(popupJs, /msg\?\.type === "SCAN_PROGRESS"/);
  assert.match(popupJs, /item-category-select/);
  assert.match(popupJs, /drawer-note-input/);
  assert.match(popupJs, /dataset\.ignoreIdx/);
  assert.match(popupJs, /dataset\.toggleManual/);
  assert.doesNotMatch(popupJs, /\.innerHTML\s*=/, "popup.js should not use innerHTML");
  assert.match(popupJs, /type:\s*"GET_SCAN_STATUS"/);
  assert.match(popupJs, /type:\s*"CANCEL_SCAN"/);
  assert.match(serviceWorkerJs, /message\?\.type === "GET_SCAN_STATUS"/);
  assert.match(serviceWorkerJs, /message\?\.type === "CANCEL_SCAN"/);
  assert.match(serviceWorkerJs, /type:\s*"SCAN_PROGRESS"/);

  // Verify Monarch compact percentage progress message ("Fetched 7% of ~22k Monarch transactions")
  const monarchProgress = [];
  const mc = new MonarchClient("test-token");
  mc._fetchTransactionsPageWithRetry = async ({ offset }) => {
    if (offset === 0) {
      return {
        allTransactions: {
          totalCount: 22015,
          results: Array.from({ length: 1600 }, (_, idx) => ({
            id: `tx-${idx}`,
            date: "2026-11-28",
            amount: -10,
            pending: false,
            merchant: { name: "Other" },
            tags: [],
          })),
        },
      };
    }
    return { allTransactions: { totalCount: 22015, results: [] } };
  };
  await mc.fetchUntaggedRetailTransactions({
    daysBack: 30,
    merchantPatterns: ["amazon"],
    onProgress: msg => monarchProgress.push(msg),
  });
  assert.ok(
    monarchProgress.includes("Fetched 7% of ~22k Monarch transactions"),
    `Expected compact Monarch progress, got: ${JSON.stringify(monarchProgress)}`
  );

  // Status dots must sit to the RIGHT of Monarch and Retailers (N) labels (both initial HTML and dynamic DOM builder)
  assert.match(popupHtml, /id="monarch-status"[^>]*>\s*Monarch\s*<span class="status-dot dot-neutral"><\/span>/);
  assert.match(popupHtml, /id="retailers-status"[^>]*>\s*Retailers \(0\)\s*<span class="status-dot dot-neutral"><\/span>/);
  assert.match(popupJs, /setStatusPill\(monarchStatusEl,\s*"Monarch",\s*"dot-ready"\)/);
  assert.match(popupJs, /setStatusPill\(monarchStatusEl,\s*"Monarch",\s*"dot-alert"\)/);
  assert.match(popupJs, /setStatusPill\(retailersStatusEl,\s*`Retailers \(\$\{authedCount\}\)`,\s*"dot-ready"\)/);
  assert.match(popupJs, /setStatusPill\(retailersStatusEl,\s*"Retailers \(0\)",\s*"dot-warning"\)/);

  // Toolbar pin icon badge meaning is surfaced in popup panel + action tooltip + milkweed.app green badge color
  assert.match(popupHtml, /id="pin-badge-bar"/);
  assert.match(popupHtml, /id="pin-badge-pill"/);
  assert.match(popupHtml, /id="pin-badge-text"/);
  assert.match(serviceWorkerJs, /setBadgeBackgroundColor\(\{\s*color:\s*"#2d6a4f"\s*\}\)/);
  assert.match(serviceWorkerJs, /setTitle\?\.\(\{\s*title\s*\}\)/);
  assert.match(serviceWorkerJs, /last_badge_state/);

  // Event listeners MUST be attached before any `await` in DOMContentLoaded
  const domReadyBlock = popupJs.match(/document\.addEventListener\("DOMContentLoaded",\s*async\s*\(\)\s*=>\s*\{([\s\S]*?)\}\);/);
  assert.ok(domReadyBlock, "DOMContentLoaded handler found");
  const setupPos = domReadyBlock[1].indexOf("setupEventListeners()");
  const firstAwaitPos = domReadyBlock[1].indexOf("await ");
  assert.ok(setupPos !== -1 && setupPos < firstAwaitPos, "setupEventListeners() must run before any await");

  // Verify ConnectorRegistry streams verbose progress lines
  const progressLines = [];
  const reg = new ConnectorRegistry();
  reg.connectors.clear();
  reg.register({
    id: "amazon",
    displayName: "Amazon",
    supportedMerchants: ["amazon"],
    fetchRecentReceipts: async ({ onProgress }) => {
      onProgress?.("Amazon: test progress line");
      return [];
    },
  });
  await reg.fetchAllReceipts({ lookbackDays: 30, onProgress: msg => progressLines.push(msg) });
  assert.ok(progressLines.some(l => l.includes("Active retail connectors")));
  assert.ok(progressLines.some(l => l.includes("Amazon: test progress line")));
});

test("computeQuickActionStores: hides bar when all sites logged in and excludes logged-in sites", () => {
  const signinUrls = {
    amazon: "https://www.amazon.com/your-orders/orders",
    target: "https://www.target.com/orders",
    shop_app: "https://shop.com/orders",
  };

  // 1. All enabled sites logged in OK -> MUST return [] (hide bar), even if receiptCount === 0 or orphanCharges exist
  const allAuthed = computeQuickActionStores({
    state: { receiptCount: 0 },
    orphanCharges: [
      {
        platform: "amazon",
        storeLabel: "Amazon Orders",
        storeUrl: signinUrls.amazon,
        reason: "0 Amazon Orders receipts loaded — sign in to amazon.com in this browser",
      },
      {
        platform: "shop_app",
        storeLabel: "Shop Pay Orders",
        storeUrl: signinUrls.shop_app,
        reason: "0 Shop Pay Orders receipts loaded — sign in to shop.com in this browser",
      },
    ],
    retailerChecks: [
      { id: "amazon", displayName: "Amazon", authenticated: true },
      { id: "target", displayName: "Target & Target Circle", authenticated: true },
      { id: "shop_app", displayName: "Shop Pay (Shopify DTC)", authenticated: true },
    ],
    signinUrls,
  });
  assert.deepEqual(allAuthed, []);

  // 2. Mixed auth (Amazon & Target OK, Shop Pay signed out) -> MUST include ONLY Shop Pay, excluding Amazon & Target
  const partialAuthed = computeQuickActionStores({
    state: { receiptCount: 0 },
    orphanCharges: [
      {
        platform: "amazon",
        storeLabel: "Amazon Orders",
        storeUrl: signinUrls.amazon,
        reason: "0 Amazon Orders receipts loaded",
      },
      {
        platform: "target",
        storeLabel: "Target Orders",
        storeUrl: signinUrls.target,
        reason: "0 Target Orders receipts loaded",
      },
      {
        platform: "shop_app",
        storeLabel: "Shop Pay Orders",
        storeUrl: signinUrls.shop_app,
        reason: "0 Shop Pay Orders receipts loaded",
      },
    ],
    retailerChecks: [
      { id: "amazon", displayName: "Amazon", authenticated: true },
      { id: "target", displayName: "Target & Target Circle", authenticated: true },
      { id: "shop_app", displayName: "Shop Pay (Shopify DTC)", authenticated: false },
    ],
    signinUrls,
  });
    assert.equal(partialAuthed.length, 1);
    assert.equal(partialAuthed[0].id, "shop_app");
    assert.equal(partialAuthed[0].url, "https://shop.com/orders");

    // 3. Before session checks complete (retailerChecks === []), never flash sign-in buttons
    assert.deepEqual(
      computeQuickActionStores({
        state: { receiptCount: 0 },
        orphanCharges: [{ storeUrl: signinUrls.amazon, reason: "0 Amazon Orders receipts loaded" }],
        retailerChecks: [],
        signinUrls,
      }),
      []
    );

    // 4. Legacy cached orphanCharges without `platform` field still exclude logged-in sites by URL
    assert.deepEqual(
      computeQuickActionStores({
        state: { receiptCount: 2 },
        orphanCharges: [{ storeUrl: signinUrls.amazon, reason: "0 Amazon Orders receipts loaded" }],
        retailerChecks: [{ id: "amazon", displayName: "Amazon", authenticated: true }],
        signinUrls,
      }),
      []
    );
  });

test("Full-tab mode: manifest omits default_popup, action.onClicked opens/focuses tab, and layout is fluid/resizable", async () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../extension/manifest.json"), "utf8")
  );
  const popupHtml = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.html"),
    "utf8"
  );
  const popupCss = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.css"),
    "utf8"
  );

  // 1. No fixed toolbar popover — action.onClicked opens a full resizable browser tab
  assert.equal(manifest.action.default_popup, undefined);
  assert.ok(manifest.action.default_title);
  assert.match(popupHtml, /<meta name="color-scheme" content="light dark">/);
  assert.match(popupCss, /color-scheme:\s*light dark/);
  assert.match(popupCss, /min-height:\s*100dvh/);
  assert.doesNotMatch(popupCss, /body\s*\{[^}]*width:\s*620px/s);
  assert.doesNotMatch(popupCss, /body\s*\{[^}]*max-height:\s*620px/s);
  assert.match(popupCss, /container-type:\s*inline-size/);
  assert.match(popupCss, /@container\s*\(width\s*<\s*580px\)/);

  // 2. openOrFocusMilkweedTab creates a tab, reuses an existing tab, and supports Safari tab-ID fallback
  const { openOrFocusMilkweedTab } = await import("../../extension/src/background/serviceWorker.js");
  const appUrl = "safari-web-extension://milkweed/src/popup/popup.html";
  const store = {};
  const calls = { created: [], updated: [], focused: [] };
  let queryResult = [];
  let savedTabLookup = null;

  globalThis.browser = {
    runtime: { getURL: (p) => `safari-web-extension://milkweed/${p}` },
    storage: {
      local: {
        get: async (k) => (typeof k === "string" ? { [k]: store[k] } : { ...store }),
        set: async (obj) => Object.assign(store, obj),
      },
    },
    tabs: {
      query: async () => queryResult,
      get: async (id) => (savedTabLookup && savedTabLookup.id === id ? savedTabLookup : null),
      create: async ({ url }) => {
        const tab = { id: 42, windowId: 7, url };
        calls.created.push(tab);
        return tab;
      },
      update: async (id, opts) => {
        calls.updated.push({ id, opts });
        return { id, ...opts };
      },
    },
    windows: {
      update: async (windowId, opts) => {
        calls.focused.push({ windowId, opts });
      },
    },
  };

  // Creates a tab when none exists and records milkweed_tab_id
  const created = await openOrFocusMilkweedTab();
  assert.equal(created.id, 42);
  assert.equal(created.url, appUrl);
  assert.equal(store.milkweed_tab_id, 42);
  assert.equal(calls.created.length, 1);

  // Reuses existing tab via tabs.query without creating a duplicate
  queryResult = [{ id: 42, windowId: 7, url: appUrl }];
  const reused = await openOrFocusMilkweedTab();
  assert.equal(reused.id, 42);
  assert.equal(calls.created.length, 1);
  assert.deepEqual(calls.updated.at(-1), { id: 42, opts: { active: true } });
  assert.deepEqual(calls.focused.at(-1), { windowId: 7, opts: { focused: true } });

  // Safari fallback: when tabs.query returns empty, focuses savedTabId if URL still matches appUrl
  queryResult = [];
  savedTabLookup = { id: 42, windowId: 7, url: appUrl };
  const fallback = await openOrFocusMilkweedTab();
  assert.equal(fallback.id, 42);
  assert.equal(calls.created.length, 1);
});

test("Deep audit fixes: security guards, no PII bodySnippet, no hardcoded 7416, partial undo, undated paste skip, debug_mode off", async () => {
  const modelsSrc = fs.readFileSync(path.resolve(__dirname, "../../extension/src/engine/models.js"), "utf8");
  const monarchSrc = fs.readFileSync(path.resolve(__dirname, "../../extension/src/clients/monarchClient.js"), "utf8");
  const popupHtml = fs.readFileSync(path.resolve(__dirname, "../../extension/src/popup/popup.html"), "utf8");
  const popupJs = fs.readFileSync(path.resolve(__dirname, "../../extension/src/popup/popup.js"), "utf8");

  assert.doesNotMatch(modelsSrc, /7416/, "No personal card digits in models.js");
  assert.doesNotMatch(monarchSrc, /bodySnippet/, "No raw GraphQL response bodySnippet in monarchClient.js");
  assert.doesNotMatch(popupHtml, /id="debug-mode-toggle"[^>]*checked/, "Debug mode must default to unchecked");
  assert.match(popupJs, /debugModeToggle\.checked\s*=\s*data\.debug_mode\s*!==\s*undefined\s*\?\s*Boolean\(data\.debug_mode\)\s*:\s*false/);
  assert.doesNotMatch(popupJs, /\.innerHTML\s*=/, "Zero innerHTML assignments in popup.js");

  for (const proxyFile of ["monarchTokenSync.js", "amazonProxy.js", "retailerProxy.js", "shopPayProxy.js"]) {
    const src = fs.readFileSync(path.resolve(__dirname, `../../extension/src/content/${proxyFile}`), "utf8");
    assert.match(src, /if\s*\(sender\?\.tab\)\s*return false/, `${proxyFile} must reject content-script senders`);
  }

  // officialRetailSync: undated paste rows are skipped and non-URL rawRef does not pollute orderUrl
  const { parseOfficialRetailSyncPaste, normalizeOfficialRetailOrder } = await import(
    "../../extension/src/engine/officialRetailSync.js"
  );
  const undated = parseOfficialRetailSyncPaste("Target\t12345678\tNotADate\t$42.00\tUnmatched\tPaper Towels");
  assert.equal(undated.length, 0, "Undated pasted rows must be skipped");
  const targetRec = normalizeOfficialRetailOrder({
    id: "ro-99",
    vendor: "Target",
    vendorOrderId: "TGT-99",
    date: "2026-11-20",
    grandTotal: 19.99,
  });
  assert.equal(targetRec.orderUrl, "", "Non-HTTP rawRef must not become orderUrl");

  // replaceTopUndoEntry retains only failed items on partial undo
  const { pushUndoEntry, peekUndoEntry, replaceTopUndoEntry } = await import(
    "../../extension/src/utils/undoStack.js"
  );
  const store = {};
  globalThis.browser = {
    storage: {
      local: {
        get: async () => ({ ...store }),
        set: async (o) => Object.assign(store, o),
        remove: async (k) => delete store[k],
      },
    },
  };
  await pushUndoEntry({
    source: "manual",
    items: [{ transactionId: "tx-1" }, { transactionId: "tx-2" }],
  });
  await replaceTopUndoEntry([{ transactionId: "tx-2" }]);
  const top = await peekUndoEntry();
  assert.equal(top.items.length, 1);
  assert.equal(top.items[0].transactionId, "tx-2");
});

test("Receipt / Order column & Amazon card scraping: preserves scraped orderUrl and renders Grand total, breakdown, and item previews", () => {
  // 1. AmazonClient._parseOrdersHtml preserves the actual scraped order-details href (e.g. Fresh/Whole Foods /uff/)
  const client = new AmazonClient();
  const parsedOrders = client._parseOrdersHtml(`
    <div class="order-card">
      <a href="/uff/your-account/order-details?orderID=114-7777777-8888888">View order details</a>
      <span class="order-date-invoice-item"><span>November 23, 2026</span></span>
      <span class="yohtmlc-order-total"><span class="value">$78.45</span></span>
      <div class="yohtmlc-item">
        <a class="yohtmlc-product-title" href="/dp/B001">Counter Culture Whole Bean Coffee</a>
        <span class="yohtmlc-item-price">$18.49</span>
      </div>
    </div>
  `);
  assert.equal(parsedOrders.length, 1);
  assert.equal(
    parsedOrders[0].orderUrl,
    "https://www.amazon.com/uff/your-account/order-details?orderID=114-7777777-8888888"
  );

  // 2. tableRenderer.js & popup.html surface Monarch Charge col, MM-DD dates, side-by-side simplified total + tax, merchant order link without order ID, and numbered item list without item count
  const rendererSrc = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/tableRenderer.js"),
    "utf8"
  );
  const popupHtml = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.html"),
    "utf8"
  );
  const popupJs = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.js"),
    "utf8"
  );
  assert.match(popupHtml, /<th scope="col">Monarch Charge<\/th>/);
  assert.doesNotMatch(popupHtml, /Bank charge/);
  assert.doesNotMatch(rendererSrc, /Grand total/);
  assert.doesNotMatch(rendererSrc, /item\(s\)/);
  assert.match(rendererSrc, /function formatMonthDay\(/);
  assert.match(rendererSrc, /charge-amount charge-link/);
  assert.match(rendererSrc, /merchant-badge merchant-link/);
  assert.match(rendererSrc, /-\$\{formatMoney\(order\.giftCardAmount\)\} gift card/);
  assert.match(rendererSrc, /→ \$\{formatMoney\(order\.netChargedAmount\)\} net/);
  assert.match(rendererSrc, /createElement\("ol"\)/);
  assert.match(rendererSrc, /order-preview-item-num/);
  assert.match(rendererSrc, /order-items-preview/);
  assert.match(rendererSrc, /order-preview-item-name/);
  assert.match(popupJs, /browserAPI\.tabs\.create\(\{\s*url:\s*anchor\.href\s*\}\)/);

  // 3. Execute renderMatchesRows and verify rendered DOM text and link structure
  const prevDoc = globalThis.document;
  try {
    const makeNode = (tag) => {
      const attrs = new Map();
      const node = {
        tagName: String(tag || "").toUpperCase(),
        className: "",
        id: "",
        href: "",
        type: "",
        value: "",
        checked: false,
        hidden: false,
        dataset: {},
        style: {},
        childNodes: [],
        _text: "",
        get textContent() {
          if (this.childNodes.length === 0) return this._text;
          return this.childNodes.map(c => c.textContent ?? "").join("");
        },
        set textContent(v) {
          this.childNodes = [];
          this._text = String(v ?? "");
        },
        setAttribute(k, v) {
          attrs.set(k, String(v));
        },
        getAttribute(k) {
          return attrs.has(k) ? attrs.get(k) : null;
        },
        appendChild(child) {
          if (child?.tagName === "#FRAGMENT") {
            this.childNodes.push(...child.childNodes);
            child.childNodes = [];
          } else {
            this.childNodes.push(child);
          }
          return child;
        },
        append(...nodes) {
          for (const n of nodes) this.appendChild(n);
        },
        replaceChildren(...nodes) {
          this.childNodes = [];
          this.append(...nodes);
        },
        cloneNode() {
          const copy = makeNode(tag);
          copy.className = this.className;
          copy.childNodes = this.childNodes.map(c => c.cloneNode());
          return copy;
        },
        get options() {
          return this.childNodes;
        },
      };
      return node;
    };

    globalThis.document = {
      createElement: (tag) => makeNode(tag),
      createDocumentFragment: () => makeNode("#fragment"),
      createTextNode: (txt) => ({ tagName: "#TEXT", textContent: String(txt ?? ""), cloneNode() { return { tagName: "#TEXT", textContent: this.textContent }; } }),
    };

    const tbody = makeNode("tbody");
    const order = new NormalizedReceipt({
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderId: "111-9449922-7950610",
      orderDate: "2026-11-30",
      totalAmount: 9.54,
      subtotal: 8.98,
      tax: 0.56,
      lineItems: [
        new NormalizedItem({ name: "Voniko CR123A 3V Lithium Battery", price: 4.98, quantity: 1 }),
        new NormalizedItem({ name: "USB-C Braided Cable", price: 4.0, quantity: 1 }),
      ],
    });
    const tx = new Transaction({
      id: "tx-mon-42",
      date: "2026-12-02",
      amount: -9.55,
      merchant: "Amazon",
    });

    renderMatchesRows(
      tbody,
      [{ order, transactions: [tx], tier: "Direct Match", categoryId: "Electronics", updates: [] }],
      { availableCategories: [{ id: "cat-1", name: "Electronics" }], categorySelectTemplateRef: { node: null } }
    );

    const rowTr = tbody.childNodes[0];
    const [, tdCharge, tdOrder] = rowTr.childNodes;

    // Col 2 (Monarch Charge): linked price + MM-DD date, no "Monarch ↗" or YYYY-
    assert.equal(tdCharge.childNodes[0].childNodes[0].tagName, "A");
    assert.equal(
      tdCharge.childNodes[0].childNodes[0].href,
      "https://app.monarch.com/transactions?transactionId=tx-mon-42"
    );
    assert.equal(tdCharge.childNodes[0].childNodes[0].textContent, "-$9.55 ↗");
    assert.equal(tdCharge.childNodes[0].childNodes[1].textContent, "12-02");
    assert.doesNotMatch(tdCharge.textContent, /Monarch/);
    assert.doesNotMatch(tdCharge.textContent, /2026-/);

    // Col 3 (Receipt / Order): starts with $9.54 ($8.98 + $0.56 tax), links "Amazon ↗", hides orderId, MM-DD date, numbered <ol>, no count
    const headerLine = tdOrder.childNodes[0];
    assert.equal(headerLine.childNodes[0].childNodes[0].textContent, "$9.54");
    assert.equal(headerLine.childNodes[0].childNodes[1].textContent, "($8.98 + $0.56 tax)");
    assert.doesNotMatch(tdOrder.textContent, /111-9449922-7950610/);
    assert.doesNotMatch(tdOrder.textContent, /Grand total/i);
    assert.doesNotMatch(tdOrder.textContent, /Subtotal/i);
    assert.doesNotMatch(tdOrder.textContent, /item\(s\)/i);
    assert.match(headerLine.textContent, /Amazon ↗/);
    assert.match(headerLine.textContent, /11-30/);

    const ol = tdOrder.childNodes[1];
    assert.equal(ol.tagName, "OL");
    assert.equal(ol.childNodes.length, 2);
    assert.equal(ol.childNodes[0].childNodes[0].textContent, "1.");
    assert.equal(ol.childNodes[1].childNodes[0].textContent, "2.");
    assert.equal(tdOrder.childNodes[2].textContent, "›Splits & note");
  } finally {
    globalThis.document = prevDoc;
  }
});
