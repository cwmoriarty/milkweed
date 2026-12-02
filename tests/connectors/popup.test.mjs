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
  assert.match(popupJs, /data-ignore-idx/);
  assert.match(popupJs, /data-toggle-manual/);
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

  // Status dots must sit to the RIGHT of Monarch and Retailers (N) labels (both initial HTML and dynamic templates)
  assert.match(popupHtml, /id="monarch-status"[^>]*>\s*Monarch\s*<span class="status-dot dot-neutral"><\/span>/);
  assert.match(popupHtml, /id="retailers-status"[^>]*>\s*Retailers \(0\)\s*<span class="status-dot dot-neutral"><\/span>/);
  assert.match(popupJs, /Monarch <span class="status-dot dot-ready"><\/span>/);
  assert.match(popupJs, /Monarch <span class="status-dot dot-alert"><\/span>/);
  assert.match(popupJs, /Retailers \(\$\{authedCount\}\) <span class="status-dot dot-ready"><\/span>/);
  assert.match(popupJs, /Retailers \(0\) <span class="status-dot dot-warning"><\/span>/);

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
