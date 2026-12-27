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
import { runReconciliationScan } from "../../extension/src/engine/scanPipeline.js";
import { pushUndoEntry, peekUndoEntry, popUndoEntry } from "../../extension/src/utils/undoStack.js";
import { logDiag } from "../../extension/src/utils/diag.js";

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


const SRC = path.resolve(__dirname, "../../extension/src");
const readSrc = rel => fs.readFileSync(path.join(SRC, rel), "utf8");

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    local: {
      get: async keys => {
        const list = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(list.filter(k => k in data).map(k => [k, data[k]]));
      },
      set: async obj => { Object.assign(data, obj); },
      remove: async k => { for (const key of [].concat(k)) delete data[key]; },
    },
  };
}

test("#4 (finding 3): undated receipts are skipped instead of defaulting to today", async () => {
  // Walmart order without a date is dropped, not stamped with today's date
  globalThis.fetch = async () => ({
    ok: true, url: "https://www.walmart.com/orders",
    headers: { get: () => "application/json" },
    json: async () => ({ orders: [{ orderId: "WM-NODATE", totalAmount: 25, items: [{ productName: "Soap", quantity: 1, unitPrice: 25 }] }] }),
  });
  const wm = await new WalmartConnector().fetchRecentReceipts({ lookbackDays: 60 });
  assert.equal(wm.length, 0);

  // Amazon payment swipes without a date are not synthesized into receipts
  const amz = new AmazonConnector();
  amz.client.fetchRecentOrders = async () => [];
  amz.client.fetchPaymentsFeed = async () => [{ orderId: "111-0000000-0000001", amount: 12.5, isRefund: false, date: null }];
  amz.client.fetchOrderInvoiceDetails = async () => null;
  assert.equal((await amz.fetchRecentReceipts({ lookbackDays: 60 })).length, 0);

  // Sources contain no `|| new Date()` fallbacks for order dates
  for (const rel of ["clients/amazonClient.js", "connectors/costcoConnector.js", "connectors/walmartConnector.js", "connectors/targetConnector.js", "connectors/shopAppConnector.js"]) {
    assert.doesNotMatch(readSrc(rel), /orderDate[^\n]*\|\|\s*new Date\(\)/, rel);
  }
});

test("#5 (finding 4): multi-year scans use server-side search even with Shop Pay's 19+ search terms", async () => {
  const mc = new MonarchClient("tok");
  const calls = [];
  mc._fetchTransactionsPageWithRetry = async ({ search, limit, offset }) => {
    calls.push({ search, limit, offset });
    if (!search) return { allTransactions: { totalCount: 22000, results: [] } };
    return { allTransactions: { totalCount: 1, results: [{ id: `tx-${search}`, date: "2026-10-01", amount: -10, pending: false, merchant: { name: search }, tags: [] }] } };
  };
  const reg = new ConnectorRegistry();
  const patterns = reg.getAll().flatMap(c => c.supportedMerchants);
  const txs = await mc.fetchUntaggedRetailTransactions({ daysBack: 1825, merchantPatterns: patterns, ignoredTxIds: [] });
  const searched = calls.filter(c => c.search).map(c => c.search);
  assert.ok(searched.length > 18, `expected >18 search roots, got ${searched.length}`);
  assert.equal(calls.filter(c => !c.search && c.limit === 200).length, 0, "must not page the full ledger");
  assert.ok(txs.length > 18);
});

test("#5 (finding 4): falls back to full pagination when the server ignores `search`", async () => {
  const mc = new MonarchClient("tok");
  let fullPages = 0;
  mc._fetchTransactionsPageWithRetry = async ({ search, limit, offset }) => {
    if (!search && limit === 200) fullPages++;
    const rows = offset < 400 && limit === 200 ? Array.from({ length: 200 }, (_, i) => ({ id: `r-${offset + i}`, date: "2026-10-01", amount: -5, pending: false, merchant: { name: "Amazon" }, tags: [] })) : [];
    return { allTransactions: { totalCount: 400, results: limit === 1 ? [] : rows } };
  };
  const txs = await mc.fetchUntaggedRetailTransactions({ daysBack: 400, merchantPatterns: ["amazon"], ignoredTxIds: [] });
  assert.equal(fullPages, 2);
  assert.equal(txs.length, 400);
});

test("#6 (finding 5): server-side search pages past 1,200 results and flags the transaction cap", async () => {
  const mc = new MonarchClient("tok");
  mc._fetchTransactionsPageWithRetry = async ({ search, limit, offset }) => {
    if (!search) return { allTransactions: { totalCount: 50000, results: [] } };
    const total = 1500;
    const n = Math.max(0, Math.min(limit, total - offset));
    return { allTransactions: { totalCount: total, results: Array.from({ length: n }, (_, i) => ({ id: `a-${offset + i}`, date: "2026-10-01", amount: -3, pending: false, merchant: { name: "Amazon" }, tags: [] })) } };
  };
  const txs = await mc.fetchUntaggedRetailTransactions({ daysBack: 1825, merchantPatterns: ["amazon"], ignoredTxIds: [] });
  assert.equal(txs.length, 1500);
  assert.equal(mc.lastFetchTruncated, false);

  // Over the 10,000 cap for a 120-day window: truncation is reported
  const mc2 = new MonarchClient("tok");
  const progress = [];
  mc2._fetchTransactionsPageWithRetry = async ({ search, limit, offset }) => {
    if (!search) return { allTransactions: { totalCount: 90000, results: [] } };
    return { allTransactions: { totalCount: 12000, results: Array.from({ length: limit }, (_, i) => ({ id: `b-${offset + i}`, date: "2026-10-01", amount: -1, pending: false, merchant: { name: "Amazon" }, tags: [] })) } };
  };
  await mc2.fetchUntaggedRetailTransactions({ daysBack: 120, merchantPatterns: ["amazon"], ignoredTxIds: [], onProgress: m => progress.push(m) });
  assert.equal(mc2.lastFetchTruncated, true);
  assert.ok(progress.some(m => /Warning: stopped at 10,000 Monarch transactions/.test(m)));
});

test("#7/#9 (findings 6, 8): one shared pipeline; signed-in status comes from scan results, not re-checks", async () => {
  const order = new NormalizedReceipt({ sourcePlatform: "amazon", merchantName: "Amazon", orderId: "112-1111111-1111111", orderDate: new Date().toISOString(), totalAmount: 20, lineItems: [new NormalizedItem({ name: "Filters", unitPrice: 20 })] });
  const registry = { fetchAllReceipts: async () => [order], getActiveMerchantPatterns: async () => ["amazon"] };
  const monarchClient = {
    lastFetchTruncated: false,
    fetchUntaggedRetailTransactions: async () => [
      new Transaction({ id: "tx-match", date: new Date().toISOString(), amount: -20, merchant: "Amazon" }),
      new Transaction({ id: "tx-orphan", date: "2026-01-02", amount: -99.99, merchant: "Amazon" }),
    ],
  };
  let untagged = null;
  const { state } = await runReconciliationScan({ registry, monarchClient, lookbackDays: 60, tolerance: 0.01, onUntaggedCount: n => { untagged = n; } });
  assert.equal(untagged, 2);
  assert.equal(state.counts.direct, 1);
  assert.equal(state.orphanCharges.length, 1);
  assert.doesNotMatch(state.orphanCharges[0].reason, /sign in/i);

  const sw = readSrc("background/serviceWorker.js");
  assert.match(sw, /runReconciliationScan\(/);
  assert.doesNotMatch(sw, /checkAuthStatus/);
  assert.match(readSrc("background/retailSyncBridge.js"), /runBackgroundScan\(/);
  assert.doesNotMatch(readSrc("popup/popup.js"), /matchSplitShipments\(/);
});

test("#8 (finding 7): service worker restores cached badge state and UI lives consolidated inside Monarch", () => {
  const sw = readSrc("background/serviceWorker.js");
  assert.match(sw, /restoreBadgeFromStorage/);
  assert.match(sw, /last_badge_state/);
  assert.doesNotMatch(readSrc("popup/popup.js"), /runReconciliationScan/);
});

test("#10 (finding 9): cancellation aborts the pipeline, registry, and Monarch pagination", async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    runReconciliationScan({ registry: {}, monarchClient: {}, signal: ac.signal }),
    err => err.name === "AbortError"
  );

  let seenSignal = null;
  const reg = new ConnectorRegistry();
  reg.connectors.clear();
  reg.register({ id: "amazon", displayName: "Amazon", supportedMerchants: ["amazon"], fetchRecentReceipts: async ({ signal }) => { seenSignal = signal; return []; } });
  const live = new AbortController();
  await reg.fetchAllReceipts({ lookbackDays: 30, signal: live.signal });
  assert.ok(seenSignal instanceof AbortSignal, "connector receives an AbortSignal");
  assert.equal(seenSignal.aborted, false);
  const live2 = new AbortController();
  let abortedInConnector = false;
  reg.connectors.clear();
  reg.register({
    id: "amazon",
    displayName: "Amazon",
    supportedMerchants: ["amazon"],
    fetchRecentReceipts: async ({ signal }) => {
      live2.abort();
      abortedInConnector = signal.aborted;
      return [];
    },
  });
  await assert.rejects(
    reg.fetchAllReceipts({ lookbackDays: 30, signal: live2.signal }),
    err => err.name === "AbortError"
  );
  assert.equal(abortedInConnector, true, "parent abort propagates to child connector signal");

  const mc = new MonarchClient("tok");
  const ctl = new AbortController();
  let pages = 0;
  mc._fetchTransactionsPageWithRetry = async ({ limit, offset }) => {
    pages++;
    if (pages === 1) ctl.abort();
    return { allTransactions: { totalCount: 1000, results: Array.from({ length: limit }, (_, i) => ({ id: `c-${offset + i}`, date: "2026-11-01", amount: -1, pending: false, merchant: { name: "Amazon" }, tags: [] })) } };
  };
  await assert.rejects(mc.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"], ignoredTxIds: [], signal: ctl.signal }), err => err.name === "AbortError");
  assert.equal(pages, 1);
});

test("#11 (finding 10): manual and auto syncs stack instead of overwriting each other", async () => {
  const store = memoryStorage({ last_sync_backup: { timestamp: Date.now(), items: [{ transactionId: "legacy" }] } });
  globalThis.browser = { storage: store };
  await pushUndoEntry({ source: "manual", items: [{ transactionId: "m1" }] });
  await pushUndoEntry({ source: "auto", items: [{ transactionId: "a1" }] });
  assert.equal((await peekUndoEntry()).source, "auto");
  await popUndoEntry();
  assert.equal((await peekUndoEntry()).items[0].transactionId, "m1");
  await popUndoEntry();
  assert.equal((await peekUndoEntry()).items[0].transactionId, "legacy");
  assert.equal("last_sync_backup" in store.data, false, "legacy key migrated");
});

test("#12 (finding 11): toolbar badge reads merchant patterns from ConnectorRegistry", () => {
  const sw = readSrc("background/serviceWorker.js");
  assert.doesNotMatch(sw, /CONNECTOR_PATTERNS/);
  assert.match(sw, /getActiveMerchantPatterns\(\)/);
});

test("#13 (finding 12): unmatched list reports how many charges were left out", () => {
  const txs = Array.from({ length: 5 }, (_, i) => new Transaction({ id: `o${i}`, date: "2026-11-0" + (i + 1), amount: -(10 + i), merchant: "Target" }));
  const res = findClosestCandidates([], txs, new Set(), new Set(), {}, 2);
  assert.equal(res.orphanCharges.length, 2);
  assert.equal(res.truncatedCount, 3);
  assert.match(readSrc("content/monarchRetailSyncPage.js"), /orphanCharges/);
});

test("#14 (finding 13): monarchClient is modular and duplicate standalone popup UI is consolidated into Monarch", () => {
  assert.ok(fs.existsSync(path.join(SRC, "clients/monarchQueries.js")));
  assert.ok(fs.existsSync(path.join(SRC, "clients/monarchUtils.js")));
  assert.ok(fs.existsSync(path.join(SRC, "engine/scanPipeline.js")));
  assert.ok(fs.existsSync(path.join(SRC, "background/retailSyncBridge.js")));
  assert.ok(readSrc("clients/monarchClient.js").split("\n").length < 1200);
  assert.ok(readSrc("popup/popup.js").split("\n").length < 450, "popup.js should stay a minimal permission helper");
  for (const removed of [
    "popup/helpers.js",
    "popup/tableRenderer.js",
    "popup/syncActions.js",
    "popup/reasonTooltip.js",
    "popup/scanLogPanel.js",
    "popup/mapsView.js",
    "utils/quickActions.js",
  ]) {
    assert.equal(fs.existsSync(path.join(SRC, removed)), false, `Duplicate standalone UI file ${removed} must be deleted`);
  }
});

test("#15 (finding 14): caught errors are recorded to error_log instead of swallowed", async () => {
  const store = memoryStorage();
  globalThis.browser = { storage: store };
  logDiag("test.scope", new Error("boom"));
  await new Promise(r => setTimeout(r, 1700));
  assert.equal(store.data.error_log?.at(-1)?.scope, "test.scope");
  assert.equal(store.data.error_log?.at(-1)?.message, "boom");

  for (const rel of ["popup/popup.js", "background/serviceWorker.js", "clients/monarchClient.js", "clients/amazonClient.js", "connectors/shopAppConnector.js", "connectors/registry.js"]) {
    assert.doesNotMatch(readSrc(rel), /catch \(_\) \{\}/, rel);
  }
});

test("#16 (finding 15): version comes only from manifest.json", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, "../manifest.json"), "utf8"));
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.doesNotMatch(readSrc("popup/popup.html"), /header-version">v\d/);
  assert.doesNotMatch(readSrc("popup/popup.js"), /version: "\d+\.\d+\.\d+"/);
});

test("#17 (finding 16): globals stubbed in one test are restored before the next (part 1)", () => {
  globalThis.browser = { leakedFromPreviousTest: true };
});

test("#17 (finding 16): globals stubbed in one test are restored before the next (part 2)", () => {
  assert.notEqual(globalThis.browser?.leakedFromPreviousTest, true);
});

test("#18 (finding 17): Monarch debug output no longer includes a token prefix", () => {
  assert.doesNotMatch(readSrc("content/monarchTokenSync.js"), /extractedTokenPrefix/);
});

test("#19 (finding 18): Amazon live-tab fallback only reuses the tab when the year matches", () => {
  const proxy = readSrc("content/amazonProxy.js");
  assert.match(proxy, /requestedYear/);
  assert.match(proxy, /onOrdersTab && sameYear/);
});
