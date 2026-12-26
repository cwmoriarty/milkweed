import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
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
import { renderMatchesRows, sortMatchEntries } from "../../extension/src/popup/tableRenderer.js";
import {
  syncFormControlsFromStorageChanges,
  syncCheckAllToggleState,
  bindRetailerListControls,
  RETAILER_SIGNIN_URLS,
  RETAILER_LOGOUT_URLS,
} from "../../extension/src/popup/helpers.js";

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
    assert.match(src, /isTrustedExtensionSender/, `${proxyFile} must validate sender via isTrustedExtensionSender`);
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
  assert.match(popupHtml, /<th scope="col"[^>]*>[\s\S]*?Monarch Charge[\s\S]*?<\/th>/);
  assert.match(popupHtml, /<th scope="col"[^>]*>[\s\S]*?Receipt \/ Order[\s\S]*?<\/th>/);
  assert.match(popupHtml, /<th scope="col"[^>]*>[\s\S]*?Details[\s\S]*?<\/th>/);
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
    const [, tdCharge, tdOrder, tdDiff, tdDetails, ,] = rowTr.childNodes;

    // Col 2 (Monarch Charge): linked price + MM-DD date, no "Monarch ↗" or YYYY-
    assert.equal(tdCharge.childNodes[0].childNodes[0].tagName, "A");
    assert.equal(
      tdCharge.childNodes[0].childNodes[0].href,
      "https://app.monarch.com/transactions/tx-mon-42"
    );
    assert.equal(tdCharge.childNodes[0].childNodes[0].textContent, "-$9.55 ↗");
    assert.equal(tdCharge.childNodes[0].childNodes[1].textContent, "12-02");
    assert.doesNotMatch(tdCharge.textContent, /Monarch/);
    assert.doesNotMatch(tdCharge.textContent, /2026-/);

    // Col 3 (Receipt / Order): dedicated side-by-side grand total + MM-DD date for vertical scanning
    assert.equal(tdOrder.childNodes[0].textContent, "$9.54");
    assert.equal(tdOrder.childNodes[1].textContent, "11-30");

    // Col 4 (Diff): signed price delta over signed date delta
    assert.equal(tdDiff.childNodes[0].textContent, "+$0.01");
    assert.equal(tdDiff.childNodes[1].textContent, "+2d");

    // Col 5 (Details): store link "Amazon ↗", breakdown ($8.98 + $0.56 tax), hides orderId, numbered <ol>, no count
    const headerLine = tdDetails.childNodes[0];
    assert.match(headerLine.textContent, /Amazon ↗/);
    assert.match(headerLine.textContent, /\(\$8\.98 \+ \$0\.56 tax\)/);
    assert.doesNotMatch(tdDetails.textContent, /111-9449922-7950610/);
    assert.doesNotMatch(tdDetails.textContent, /Grand total/i);
    assert.doesNotMatch(tdDetails.textContent, /Subtotal/i);
    assert.doesNotMatch(tdDetails.textContent, /item\(s\)/i);

    const ol = tdDetails.childNodes[1];
    assert.equal(ol.tagName, "OL");
    assert.equal(ol.childNodes.length, 2);
    assert.equal(ol.childNodes[0].childNodes[0].textContent, "1.");
    assert.equal(ol.childNodes[1].childNodes[0].textContent, "2.");
    assert.equal(tdDetails.childNodes[2].textContent, "›Splits & note");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Output menu includes a Copy text button wired to copyTextWithFeedback on #scan-verbose-log", () => {
  const popupHtml = fs.readFileSync(path.resolve(__dirname, "../../extension/src/popup/popup.html"), "utf8");
  const popupCss = fs.readFileSync(path.resolve(__dirname, "../../extension/src/popup/popup.css"), "utf8");
  const popupJs = fs.readFileSync(path.resolve(__dirname, "../../extension/src/popup/popup.js"), "utf8");

  assert.match(
    popupHtml,
    /<div id="scan-verbose-wrap"[\s\S]*?id="copy-scan-log-btn"[^>]*>Copy text<\/button>[\s\S]*?<pre id="scan-verbose-log"/,
    "#scan-verbose-wrap output menu must render #copy-scan-log-btn Copy text button above #scan-verbose-log"
  );
  assert.match(popupCss, /\.scan-verbose-toolbar\b/);
  assert.match(popupJs, /copyScanLogBtn\?\.addEventListener\("click"/);
  assert.match(popupJs, /copyTextWithFeedback\(\s*copyScanLogBtn[\s\S]*?"Copy text"\s*\)/);
});

test("Safari & full-tab MessageSender validation accepts Safari omitted sender.id + case-differing safari-web-extension:// tab URLs while rejecting web-page senders", async () => {
  const extDir = path.resolve(__dirname, "../../extension");

  // 1. Test proxy content scripts (amazonProxy, retailerProxy, shopPayProxy, monarchTokenSync)
  const runContentScriptInVm = (relPath, pageUrl, extraGlobals = {}) => {
    const src = fs.readFileSync(path.join(extDir, relPath), "utf8");
    let listener = null;
    const u = new URL(pageUrl);
    const ctx = vm.createContext({
      console,
      URL,
      URLSearchParams,
      Promise,
      Headers,
      AbortController,
      setTimeout,
      clearTimeout,
      atob: (s) => Buffer.from(s, "base64").toString("binary"),
      DOMParser: class {
        parseFromString(html) {
          return {
            URL: pageUrl,
            readyState: "complete",
            body: {
              textContent: html,
              cloneNode: () => ({ querySelectorAll: () => [], innerHTML: html }),
            },
            querySelectorAll: () => [],
            querySelector: () => null,
          };
        }
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        url: pageUrl,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ deliveriesOrdersList: { nodes: [] }, data: {} }),
      }),
      location: {
        href: u.href,
        origin: u.origin,
        protocol: u.protocol,
        hostname: u.hostname,
        pathname: u.pathname,
        search: u.search,
      },
      document: {
        cookie: "csrftoken=abc123",
        body: { textContent: "" },
        querySelectorAll: () => [],
        querySelector: () => null,
      },
      localStorage: {
        length: 0,
        getItem: () => null,
        setItem() {},
        removeItem() {},
        key: () => null,
      },
      sessionStorage: {
        length: 0,
        getItem: () => null,
        key: () => null,
      },
      browser: {
        runtime: {
          id: "com.cwmoriarty.Milkweed.Extension",
          // Uppercase UUID from getURL vs lowercase UUID in Safari sender.url
          getURL: (p = "") =>
            `safari-web-extension://D4D4C005-E5FD-4C89-9991-61D0D605C306/${String(p).replace(/^\//, "")}`,
          onMessage: {
            addListener(fn) {
              listener = fn;
            },
          },
        },
        storage: {
          local: {
            get: async () => ({ monarch_token: "existing-valid-token" }),
            set: async () => {},
            remove: async () => {},
          },
          onChanged: { addListener() {} },
        },
      },
      ...extraGlobals,
    });
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.runInContext(src, ctx);
    return { listener, ctx };
  };

  // Safari full-tab popup.html sender: sender.id is undefined, sender.tab has no .url (no 'tabs' permission),
  // and sender.url has lowercase Safari extension UUID
  const safariFullTabPopupSender = {
    tab: { id: 17, windowId: 1 },
    url: "safari-web-extension://d4d4c005-e5fd-4c89-9991-61d0d605c306/src/popup/popup.html",
  };
  // Safari background worker sender: sender.id is undefined, no sender.tab
  const safariBgWorkerSender = {
    url: "safari-web-extension://d4d4c005-e5fd-4c89-9991-61d0d605c306/_generated_background_page.html",
  };
  // Untrusted web-page content-script sender
  const webContentScriptSender = {
    id: "com.cwmoriarty.Milkweed.Extension",
    tab: { id: 88, url: "https://www.amazon.com/gp/css/homepage.html" },
    url: "https://www.amazon.com/gp/css/homepage.html",
  };

  // a) amazonProxy.js
  const amz = runContentScriptInVm("src/content/amazonProxy.js", "https://www.amazon.com/your-orders/orders");
  assert.ok(amz.listener, "amazonProxy must register onMessage listener");
  const amzFromPopup = await amz.listener(
    { type: "AMAZON_FETCH_PROXY", url: "https://www.amazon.com/your-orders/orders", allowIframeHydration: false },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(amzFromPopup?.ok, true, "amazonProxy must accept full-tab Safari popup.html sender");
  assert.equal(
    amz.listener(
      { type: "AMAZON_FETCH_PROXY", url: "https://www.amazon.com/your-orders/orders" },
      webContentScriptSender,
      () => {}
    ),
    false,
    "amazonProxy must reject web-page content-script sender"
  );

  // b) retailerProxy.js (Walmart / Target / Costco)
  const ret = runContentScriptInVm("src/content/retailerProxy.js", "https://www.walmart.com/orders");
  const retFromPopup = await ret.listener(
    { type: "RETAILER_FETCH_PROXY", url: "https://www.walmart.com/orders" },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(retFromPopup?.ok, true, "retailerProxy must accept full-tab Safari popup.html sender");
  assert.equal(
    ret.listener(
      { type: "RETAILER_FETCH_PROXY", url: "https://www.walmart.com/orders" },
      webContentScriptSender,
      () => {}
    ),
    false,
    "retailerProxy must reject web-page content-script sender"
  );

  // c) shopPayProxy.js (must accept full-tab Safari sender AND not rewrite /web/api/* onto pay.shop.app)
  const shop = runContentScriptInVm("src/content/shopPayProxy.js", "https://shop.app/orders");
  const shopFromPopup = await shop.listener(
    { type: "SHOP_APP_FETCH_PROXY", path: "/web/api/orders", method: "POST", body: "{}" },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(shopFromPopup?.ok, true, "shopPayProxy must accept full-tab Safari popup.html sender");
  const shopBg = await shop.listener(
    { type: "SHOP_APP_FETCH_PROXY", path: "/web/api/orders", method: "POST", body: "{}" },
    safariBgWorkerSender,
    () => {}
  );
  assert.equal(shopBg?.ok, true, "shopPayProxy must accept Safari background worker sender without sender.id");

  // d) monarchTokenSync.js (must accept full-tab Safari sender AND NOT delete monarch_token on cookie-auth /dashboard tabs)
  let removedMonarchToken = false;
  const mon = runContentScriptInVm("src/content/monarchTokenSync.js", "https://app.monarch.com/dashboard", {
    browser: {
      runtime: {
        id: "com.cwmoriarty.Milkweed.Extension",
        getURL: (p = "") =>
          `safari-web-extension://D4D4C005-E5FD-4C89-9991-61D0D605C306/${String(p).replace(/^\//, "")}`,
        onMessage: {
          addListener(fn) {
            monListener = fn;
          },
        },
      },
      storage: {
        local: {
          get: async () => ({ monarch_token: "saved-token-123" }),
          set: async () => {},
          remove: async (k) => {
            if (k === "monarch_token") removedMonarchToken = true;
          },
        },
        onChanged: { addListener() {} },
      },
    },
  });
  var monListener;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    removedMonarchToken,
    false,
    "monarchTokenSync must NOT delete monarch_token when a cookie-authenticated /dashboard tab has no localStorage bearer token"
  );
  const monGqlFromPopup = await monListener(
    { type: "MONARCH_GQL_PROXY", query: "query { me { id } }" },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(monGqlFromPopup?.ok, true, "monarchTokenSync must accept MONARCH_GQL_PROXY from full-tab Safari popup");
});

test("0-receipt & scan-hang root-cause fixes: LiteNode.previousElementSibling dates, Costco MSAL opaque RefreshToken vs idToken, Shop Pay empty-200 failover, and hung-tab/connector timeouts", async () => {
  // 1. LiteNode.previousElementSibling & parentElement allow AmazonClient._parsePaymentsFeedHtml
  //    to recover sibling transaction dates in MV3 service workers (no DOMParser) so payment swipes synthesize receipts!
  const prevDomParser = globalThis.DOMParser;
  try {
    delete globalThis.DOMParser;
    const amzClient = new AmazonClient();
    const paymentsHtml = `
      <div class="pmts-portal-component">
        <div class="apx-transaction-date-container"><span>December 10, 2026</span></div>
        <div class="pmts-transactions-list">
          <div class="apx-transaction-line-item-container">
            <span>Visa ****4242</span>
            <span>Order #113-5555555-7777777</span>
            <span>-$34.99</span>
          </div>
        </div>
      </div>
    `;
    const swipes = amzClient._parsePaymentsFeedHtml(paymentsHtml);
    assert.equal(swipes.length, 1);
    assert.ok(
      swipes[0].date instanceof Date && !Number.isNaN(swipes[0].date.getTime()),
      "LiteNode must support previousElementSibling/parentElement so Amazon payment swipes retain dates in service workers"
    );
    assert.equal(swipes[0].date.toISOString().slice(0, 10), "2026-12-10");
  } finally {
    if (prevDomParser !== undefined) globalThis.DOMParser = prevDomParser;
  }

  // 2. Costco COSTCO_SESSION_SYNC must NOT mistake an opaque MSAL RefreshToken secret for fallbackJwt/idToken,
  //    allowing refreshCostcoIdTokenViaMsal to run and mint a fresh JWT instead of returning 0 receipts!
  const retailerProxySrc = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/content/retailerProxy.js"),
    "utf8"
  );
  let costcoListener = null;
  const expiredPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 3600 })).toString("base64url");
  const freshPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, email: "member@example.com" })).toString("base64url");
  const expiredJwt = `eyJhbGciOiJSUzI1NiJ9.${expiredPayload}.sig`;
  const mintedFreshJwt = `eyJhbGciOiJSUzI1NiJ9.${freshPayload}.sig`;
  const storeEntries = [
    [
      "msal.idtoken.1",
      JSON.stringify({ credentialType: "IdToken", secret: expiredJwt }),
    ],
    [
      "msal.custom.cache",
      // Non-standard credType or generic secret that is an opaque non-JWT token (must NOT become fallbackJwt!)
      JSON.stringify({ credentialType: " OpaqueSession ", secret: "0.AXEA_opaque_non_jwt_secret_value_123456789" }),
    ],
    [
      "msal.refreshtoken.1",
      JSON.stringify({
        credentialType: "RefreshToken",
        secret: "0.AXEA_real_msal_refresh_token_secret_987654321",
        clientId: "a3a5186b-7c89-4b4c-93a8-dd604e930757",
      }),
    ],
  ];
  let msalRefreshCalls = 0;
  const rpCtx = vm.createContext({
    console,
    URL,
    URLSearchParams,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    fetch: async (url) => {
      if (String(url).includes("signin.costco.com")) {
        msalRefreshCalls++;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id_token: mintedFreshJwt }),
        };
      }
      return { ok: false, status: 404, text: async () => "" };
    },
    location: {
      href: "https://www.costco.com/myaccount/",
      origin: "https://www.costco.com",
      protocol: "https:",
      hostname: "www.costco.com",
      pathname: "/myaccount/",
    },
    document: { cookie: "" },
    localStorage: {
      length: storeEntries.length,
      key: (i) => storeEntries[i]?.[0] || null,
      getItem: (k) => storeEntries.find(([ek]) => ek === k)?.[1] ?? null,
    },
    sessionStorage: { length: 0, key: () => null, getItem: () => null },
    browser: {
      runtime: {
        id: "mw-id",
        getURL: (p = "") => `safari-web-extension://UUID/${p}`,
        onMessage: { addListener: (fn) => { costcoListener = fn; } },
      },
    },
  });
  rpCtx.window = rpCtx;
  rpCtx.globalThis = rpCtx;
  vm.runInContext(retailerProxySrc, rpCtx);

  const sessionRes = await costcoListener({ type: "COSTCO_SESSION_SYNC" }, {}, () => {});
  assert.equal(msalRefreshCalls, 1, "Expired Costco IdToken must trigger MSAL refresh instead of using opaque token");
  assert.equal(sessionRes?.idToken, mintedFreshJwt);

  // Guest WC_PERSISTENT cookie alone must NOT mark Costco authenticated
  globalThis.browser = {
    cookies: {
      getAll: async () => [{ name: "WC_PERSISTENT", value: "anonymous_guest_cookie_value_123456" }],
    },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  };
  const costco = new CostcoConnector();
  const costcoGuestAuth = await costco.checkAuthStatus();
  assert.equal(costcoGuestAuth.authenticated, false, "Guest WC_PERSISTENT cookie must not report Costco connected");

  // 3. ShopAppConnector rejects unauthenticated HTTP 200 {} / { errors } on /web/api/orders so it fails over to shop.app / tab proxy
  const shopConn = new ShopAppConnector();
  assert.equal(shopConn._isAuthenticatedPayload("/web/api/orders", {}), false);
  assert.equal(shopConn._isAuthenticatedPayload("/web/api/orders", { errors: [{ message: "Unauthenticated" }] }), false);
  assert.equal(
    shopConn._isAuthenticatedPayload("/web/api/orders", { deliveriesOrdersList: { nodes: [] } }),
    true
  );

  // 4. AmazonClient._sendProxyMessageWithInject & ConnectorRegistry.fetchAllReceipts time out cleanly instead of hanging Scanning... forever
  globalThis.browser = {
    tabs: {
      sendMessage: () => new Promise(() => {}), // frozen Safari tab that never resolves
    },
  };
  const hungAmz = new AmazonClient();
  hungAmz.proxyMessageTimeoutMs = 40;
  const tStart = Date.now();
  const hungRes = await hungAmz._sendProxyMessageWithInject(55, "https://www.amazon.com/your-orders/orders");
  assert.equal(hungRes, null);
  assert.ok(Date.now() - tStart < 1000, "_sendProxyMessageWithInject must time out on frozen tabs");

  const reg = new ConnectorRegistry();
  reg.connectorTimeoutMs = 50;
  reg.connectors.clear();
  reg.register({
    id: "target",
    displayName: "Target & Target Circle",
    supportedMerchants: ["target"],
    fetchRecentReceipts: async () => [
      new NormalizedReceipt({
        sourcePlatform: "target",
        merchantName: "Target",
        orderId: "TGT-1",
        orderDate: "2026-12-10",
        totalAmount: 42.5,
      }),
    ],
  });
  reg.register({
    id: "amazon",
    displayName: "Amazon",
    supportedMerchants: ["amazon"],
    fetchRecentReceipts: () => new Promise(() => {}), // hung connector
  });
  globalThis.browser = {
    storage: {
      local: {
        get: async () => ({ enabled_connectors: ["target", "amazon"] }),
        set: async () => {},
      },
    },
  };
  const progressMsgs = [];
  const partialReceipts = await reg.fetchAllReceipts({
    lookbackDays: 60,
    onProgress: (m) => progressMsgs.push(m),
  });
  assert.equal(partialReceipts.length, 1, "Target receipts must still be returned even if another connector times out");
  assert.equal(partialReceipts[0].orderId, "TGT-1");
  assert.ok(progressMsgs.some((m) => /Amazon.*timed out/i.test(m)));
});

test("syncFormControlsFromStorageChanges syncs custom_tag and enabled_connectors checkboxes cleanly", () => {
  const createdOptions = [];
  const customTagSelect = {
    value: "",
    children: [{ value: "", textContent: "None" }],
    ownerDocument: {
      createElement(tag) {
        const opt = { tagName: tag.toUpperCase(), value: "", textContent: "" };
        createdOptions.push(opt);
        return opt;
      },
    },
    appendChild(opt) {
      this.children.push(opt);
    },
  };
  const cbAmazon = { value: "amazon", checked: true };
  const cbTarget = { value: "target", checked: false };
  const cbCostco = { value: "costco", checked: false };

  const first = syncFormControlsFromStorageChanges(
    {
      custom_tag: { newValue: "Reimbursable" },
      enabled_connectors: { newValue: ["amazon", "target"] },
    },
    {
      customTagSelect,
      connectorCheckboxes: [cbAmazon, cbTarget, cbCostco],
    }
  );
  assert.equal(first.connectorsChanged, true);
  assert.equal(customTagSelect.value, "Reimbursable");
  assert.equal(createdOptions.length, 1);
  assert.equal(cbAmazon.checked, true);
  assert.equal(cbTarget.checked, true);
  assert.equal(cbCostco.checked, false);

  // Calling again with identical connector set reports connectorsChanged: false (prevents duplicate checkSessions)
  const second = syncFormControlsFromStorageChanges(
    {
      enabled_connectors: { newValue: ["amazon", "target"] },
      custom_tag: { newValue: "" },
    },
    {
      customTagSelect,
      connectorCheckboxes: [cbAmazon, cbTarget, cbCostco],
    }
  );
  assert.equal(second.connectorsChanged, false);
  assert.equal(customTagSelect.value, "");
});

test("Retailer list refactor: defaults all 5 connectors enabled, Check all indeterminate/toggle, and binds inline toggles", async () => {
  const mem = {};
  globalThis.browser = {
    storage: {
      local: {
        get: async () => ({ ...mem }),
        set: async (patch) => Object.assign(mem, patch),
      },
    },
    permissions: {
      request: async () => true,
      contains: async () => true,
    },
  };
  const reg = new ConnectorRegistry();
  const defaultIds = await reg.getEnabledConnectorIds();
  assert.deepEqual(defaultIds, ["amazon", "target", "shop_app", "walmart", "costco"]);

  const checkAllEl = { checked: false, indeterminate: false, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } };
  const cbs = [
    { value: "amazon", checked: true },
    { value: "target", checked: false },
  ];
  const listEl = {
    listeners: {},
    querySelectorAll: () => cbs,
    addEventListener(t, fn) { this.listeners[t] = fn; },
  };
  syncCheckAllToggleState(checkAllEl, listEl);
  assert.equal(checkAllEl.checked, false);
  assert.equal(checkAllEl.indeterminate, true);

  let updatedCalls = 0;
  bindRetailerListControls({
    checkAllEl,
    listEl,
    registry: reg,
    browserAPI: globalThis.browser,
    onUpdated: async () => { updatedCalls += 1; },
  });
  checkAllEl.checked = true;
  await checkAllEl.listeners.change();
  assert.equal(updatedCalls, 1);
  assert.deepEqual(mem.enabled_connectors, ["amazon", "target", "shop_app", "walmart", "costco"]);

  checkAllEl.checked = false;
  await checkAllEl.listeners.change();
  assert.equal(updatedCalls, 2);
  assert.deepEqual(mem.enabled_connectors, []);

  assert.match(RETAILER_LOGOUT_URLS.amazon, /sign-out\.html/);
  assert.match(RETAILER_SIGNIN_URLS.costco, /ordersandpurchases/);
  assert.doesNotMatch(RETAILER_SIGNIN_URLS.costco, /\/app\/uga\//);
});

test("renderMatchesRows: distinguishes Exact Match from Variance (±$X.XX) tooltip & unchecks risky variance by default", () => {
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
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        appendChild(child) {
          if (child?.tagName === "#FRAGMENT") {
            this.childNodes.push(...child.childNodes);
            child.childNodes = [];
          } else {
            this.childNodes.push(child);
          }
          return child;
        },
        append(...nodes) { for (const n of nodes) this.appendChild(n); },
        replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); },
        cloneNode() {
          const copy = makeNode(tag);
          copy.className = this.className;
          copy.childNodes = this.childNodes.map(c => c.cloneNode());
          return copy;
        },
        get options() { return this.childNodes; },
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
      orderId: "114-0004080-9999999",
      orderDate: "2026-12-11",
      totalAmount: 4.08,
      lineItems: [new NormalizedItem({ name: "Wood Glue", unitPrice: 3.84 })],
    });
    const tx = new Transaction({
      id: "260035543158464479",
      date: "2026-12-24",
      amount: -4.04,
      merchant: "Amazon",
    });

    renderMatchesRows(
      tbody,
      [
        {
          order,
          transactions: [tx],
          tier: "Direct Match",
          delta: 0.04,
          signedDelta: -0.04,
          dayDiff: 13,
          matchedAmount: 4.08,
          reason: "Bank charged $4.04 vs receipt $4.08 (-$0.04, 13d apart).",
          categoryId: "Home Improvement",
          updates: [],
        },
      ],
      { availableCategories: [{ id: "cat-home", name: "Home Improvement" }], categorySelectTemplateRef: { node: null } }
    );

    const rowTr = tbody.childNodes[0];
    const [tdCheck, , , tdDiff, , tdStatus] = rowTr.childNodes;
    assert.equal(tdCheck.childNodes[0].checked, false, "Risky cent-variance match must be unchecked by default");
    assert.equal(tdDiff.childNodes[0].textContent, "-$0.04");
    assert.equal(tdDiff.childNodes[1].textContent, "+13d");
    const statusBtn = tdStatus.childNodes[0];
    assert.equal(statusBtn.tagName, "BUTTON");
    assert.equal(statusBtn.textContent, "Variance (±$0.04)?");
    assert.match(statusBtn.dataset.tooltipTitle, /Why it matched despite cent difference/);
    assert.match(statusBtn.dataset.tooltipBody, /-\$0\.04, 13d apart/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("sortMatchEntries: sorts by Monarch date/amount, Retailer date/amount, and Item quantity while preserving indices", () => {
  const mkEntry = (idx, { monDate, monAmt, ordDate, ordAmt, qtys }) => ({
    index: idx,
    match: {
      transactions: [{ id: `tx-${idx}`, date: monDate, absAmount: monAmt }],
      order: {
        orderId: `ord-${idx}`,
        orderDate: new Date(`${ordDate}T12:00:00Z`),
        totalAmount: ordAmt,
        items: qtys.map((q, i) => ({ name: `Item ${i}`, quantity: q })),
      },
    },
  });

  const entries = [
    mkEntry(0, { monDate: "2026-11-10", monAmt: 50, ordDate: "2026-11-08", ordAmt: 50, qtys: [1] }),
    mkEntry(1, { monDate: "2026-12-05", monAmt: 12, ordDate: "2026-12-04", ordAmt: 15, qtys: [2, 3] }),
    mkEntry(2, { monDate: "2026-10-01", monAmt: 90, ordDate: "2026-09-30", ordAmt: 90, qtys: [2] }),
  ];

  assert.deepEqual(sortMatchEntries(entries, "monarch_date_desc").map(e => e.index), [1, 0, 2]);
  assert.deepEqual(sortMatchEntries(entries, "monarch_date_asc").map(e => e.index), [2, 0, 1]);
  assert.deepEqual(sortMatchEntries(entries, "monarch_amount_desc").map(e => e.index), [2, 0, 1]);
  assert.deepEqual(sortMatchEntries(entries, "retailer_date_desc").map(e => e.index), [1, 0, 2]);
  assert.deepEqual(sortMatchEntries(entries, "retailer_amount_asc").map(e => e.index), [1, 0, 2]);
  assert.deepEqual(sortMatchEntries(entries, "retailer_qty_desc").map(e => e.index), [1, 2, 0]);
  assert.deepEqual(sortMatchEntries(entries, "retailer_qty_asc").map(e => e.index), [0, 2, 1]);
  assert.deepEqual(sortMatchEntries(entries, "diff_amount_desc").map(e => e.index), [1, 0, 2]);
  assert.deepEqual(sortMatchEntries(entries, "diff_days_desc").map(e => e.index), [0, 1, 2]);

  const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../extension/src/popup/popup.html"), "utf8");
  for (const val of [
    "monarch_date_desc",
    "monarch_amount_desc",
    "retailer_date_desc",
    "retailer_amount_desc",
    "diff_amount_desc",
    "diff_days_desc",
    "details_merchant_asc",
    "retailer_qty_desc",
    "match_type_asc",
    "category_asc",
  ]) {
    assert.ok(html.includes(`value="${val}"`), `popup.html #sort-matches must include ${val}`);
    assert.ok(html.includes(`data-sort-desc="${val}"`) || html.includes(`data-sort-asc="${val}"`), `popup.html thead must include header sort button for ${val}`);
  }
});
