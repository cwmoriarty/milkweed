import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  MatchResult,
  MatchTier,
  NormalizedItem,
  NormalizedReceipt,
  Transaction,
  TransactionUpdate,
} from "../../extension/src/engine/models.js";
import {
  extractCardLast4FromAccount,
  matchDirect,
  matchRefunds,
  buildSplitsForOrder,
} from "../../extension/src/engine/matcher.js";
import { MonarchClient } from "../../extension/src/clients/monarchClient.js";
import { AmazonClient } from "../../extension/src/clients/amazonClient.js";
import { WalmartConnector } from "../../extension/src/connectors/walmartConnector.js";
import { TargetConnector } from "../../extension/src/connectors/targetConnector.js";
import { ShopAppConnector } from "../../extension/src/connectors/shopAppConnector.js";
import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";
import { AmazonConnector } from "../../extension/src/connectors/amazonConnector.js";
import { normalizeAccountEmail, findEmailInText } from "../../extension/src/utils/accountEmail.js";
import {
  pushUndoEntry,
  peekUndoEntry,
  popUndoEntry,
  replaceTopUndoEntry,
} from "../../extension/src/utils/undoStack.js";
import {
  createMonarchRequestPacer,
  SHARED_COOLDOWN_STORAGE_KEY,
} from "../../extension/src/utils/monarchRequestQueue.js";
import { redactDiagMessage } from "../../extension/src/utils/diag.js";
import { buildMatchesCsv } from "../../extension/src/popup/helpers.js";
import { renderMatchesRows } from "../../extension/src/popup/tableRenderer.js";
import { executeApplyMatches, executeUndoLastSync } from "../../extension/src/popup/syncActions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../../extension");

const ORIGINAL_GLOBALS = {
  chrome: globalThis.chrome,
  browser: globalThis.browser,
  fetch: globalThis.fetch,
  document: globalThis.document,
  localStorage: globalThis.localStorage,
};

afterEach(() => {
  for (const [k, v] of Object.entries(ORIGINAL_GLOBALS)) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
});

function makeMemStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    local: {
      get: async (keys) => {
        if (keys == null) return { ...data };
        const arr = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(arr.filter((k) => k in data).map((k) => [k, data[k]]));
      },
      set: async (obj) => Object.assign(data, obj),
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete data[k];
      },
    },
  };
}

test("C1: extractCardLast4FromAccount and matchDirect ignore store numbers in transaction description", () => {
  const txTargetStore = new Transaction({
    id: "tx-tgt-1",
    date: "2026-12-01",
    amount: -42.18,
    merchant: "Target",
    description: "TARGET T-1234 BOSTON MA",
    accountName: "Checking Account",
  });
  assert.deepEqual(extractCardLast4FromAccount(txTargetStore.accountName), []);

  const targetOrder = new NormalizedReceipt({
    sourcePlatform: "target",
    merchantName: "Target",
    orderId: "TGT-STORE-1234",
    orderDate: "2026-12-01",
    totalAmount: 42.18,
    paymentMethod: { cardBrand: "Visa", last4: "4242" },
    lineItems: [new NormalizedItem({ name: "Coffee", unitPrice: 42.18 })],
  });
  const res = matchDirect([targetOrder], [txTargetStore], 0.01, 14);
  assert.equal(res.matches.length, 1, "Store number T-1234 in description must not block card match when accountName lacks last4");

  const txWithCard = new Transaction({
    id: "tx-tgt-2",
    date: "2026-12-01",
    amount: -42.18,
    merchant: "Target",
    description: "TARGET T-1234 BOSTON MA",
    accountName: "Chase Sapphire (...4242)",
  });
  assert.deepEqual(extractCardLast4FromAccount(txWithCard.accountName), ["4242"]);
});

test("C3: refund-only receipts never match debit charges in matchDirect and match credits in matchRefunds", () => {
  const refundReceipt = new NormalizedReceipt({
    sourcePlatform: "costco",
    merchantName: "Costco Wholesale",
    orderId: "REF-100",
    orderDate: "2026-12-01",
    totalAmount: 45.99,
    refundAmount: 45.99,
    status: "REFUND",
    lineItems: [new NormalizedItem({ name: "Returned Item", unitPrice: 45.99 })],
  });
  assert.equal(refundReceipt.isRefundOnly, true);

  const debitTx = new Transaction({
    id: "tx-debit-4599",
    date: "2026-12-01",
    amount: -45.99,
    merchant: "Costco Wholesale",
  });
  const creditTx = new Transaction({
    id: "tx-credit-4599",
    date: "2026-12-02",
    amount: 45.99,
    merchant: "Costco Wholesale",
  });

  const direct = matchDirect([refundReceipt], [debitTx, creditTx], 0.01, 14);
  assert.equal(direct.matches.length, 0, "Refund-only receipt must not match debit charge");

  const refunds = matchRefunds([refundReceipt], [debitTx, creditTx], new Set(), new Set(), 0.01);
  assert.equal(refunds.matches.length, 1);
  assert.equal(refunds.matches[0].transactions[0].id, "tx-credit-4599");
});

test("C2 & C4 & C5 & C6: partial refund never splits, undo uses entry ID, and undo clears table state", async () => {
  const store = makeMemStorage();
  globalThis.browser = { storage: store };
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ setAttribute() {}, replaceChildren() {} }),
    createTextNode: (t) => ({ textContent: t }),
  };

  // 1. Undo stack ID isolation: concurrent auto-sync push does not get clobbered when popping manual entry by ID
  const manualEntry = await pushUndoEntry({ source: "manual", items: [{ transactionId: "tx-m1" }] });
  const autoEntry = await pushUndoEntry({ source: "auto", items: [{ transactionId: "tx-a1" }] });
  assert.ok(manualEntry.id && autoEntry.id && manualEntry.id !== autoEntry.id);

  await popUndoEntry(manualEntry.id);
  const topAfterPop = await peekUndoEntry();
  assert.equal(topAfterPop.id, autoEntry.id, "Popping manual ID must leave newer auto entry intact");

  await replaceTopUndoEntry([{ transactionId: "tx-a1-retry" }], autoEntry.id);
  assert.equal((await peekUndoEntry()).items[0].transactionId, "tx-a1-retry");

  // 2. executeApplyMatches: partial refund on multi-item order MUST NOT call splitTransaction
  let splitCalls = 0;
  let updateCalls = 0;
  const refundOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "111-REFUND-SPLIT",
    orderDate: "2026-12-01",
    totalAmount: 100.0,
    refundAmount: 25.0,
    lineItems: [
      new NormalizedItem({ name: "Item A", unitPrice: 60.0 }),
      new NormalizedItem({ name: "Item B", unitPrice: 40.0 }),
    ],
  });
  const creditTx = new Transaction({
    id: "tx-ref-25",
    date: "2026-12-03",
    amount: 25.0,
    merchant: "Amazon",
  });
  const match = new MatchResult({
    order: refundOrder,
    transactions: [creditTx],
    tier: MatchTier.REFUND_MATCH,
    categoryId: "Shopping",
    notes: "Refund",
    updates: [new TransactionUpdate({ transactionId: creditTx.id, categoryId: "Shopping", notes: "Refund" })],
  });

  const cbMock = { dataset: { index: "0" }, checked: true, disabled: false };
  let matchesArr = [match];
  const elements = {
    tableContainerEl: { hidden: false },
    filterBarEl: { hidden: false },
    matchesTbody: {
      querySelectorAll: () => [cbMock],
      replaceChildren: () => {},
    },
    applyBtn: { disabled: false, textContent: "" },
    scanBtn: { disabled: false },
    exportCsvBtn: { disabled: false, hidden: false },
    undoBtn: { disabled: false, textContent: "" },
    customTagSelect: { value: "" },
    splitModeSelect: { value: "split" },
    statusMessageEl: { textContent: "" },
  };
  const monarchClient = {
    resolveCategoryId: async () => "cat-shop",
    splitTransaction: async () => {
      splitCalls += 1;
    },
    updateTransaction: async () => {
      updateCalls += 1;
    },
    restoreTransaction: async () => {},
  };
  let updateApplyCalled = 0;
  const ctx = {
    browserAPI: globalThis.browser,
    monarchClient,
    getCurrentMatches: () => matchesArr,
    getAvailableCategories: () => [{ id: "cat-shop", name: "Shopping" }],
    getLearnedCategoryRules: () => ({}),
    elements,
    callbacks: {
      clearStatusAction: () => {},
      setStatusBanner: () => {},
      showMonarchRecoveryBanner: () => false,
      checkUndoState: async () => {},
      refreshPinBadgeCount: () => {},
      updateApplyButton: () => {
        updateApplyCalled += 1;
      },
      clearCurrentMatches: () => {
        matchesArr = [];
      },
      retryApply: () => {},
      retryUndo: () => {},
    },
  };

  await executeApplyMatches(ctx, { skipConfirm: true });
  assert.equal(splitCalls, 0, "Partial refund match must NEVER call splitTransaction");
  assert.equal(updateCalls, 1);
  assert.equal(match.syncState, "synced");
  assert.equal(match.checked, false);

  // 3. executeUndoLastSync clears currentMatches and updates Apply button
  await executeUndoLastSync(ctx, { skipConfirm: true });
  assert.equal(matchesArr.length, 0, "Undo must clear currentMatches");
  assert.equal(elements.tableContainerEl.hidden, true);
  assert.ok(updateApplyCalled >= 2, "Undo must refresh Apply button state");
});

test("C7 & C9: monarchRequestQueue uses monotonic cooldowns and aborts queued requests immediately", async () => {
  const store = makeMemStorage();
  globalThis.browser = { storage: store };
  const pacer = createMonarchRequestPacer({ maxConcurrent: 1, minIntervalMs: 0 });
  const now = Date.now();
  const longUntil = pacer.noteRateLimitMs(30_000);
  const afterShort = pacer.noteRateLimitMs(5_000);
  assert.ok(longUntil >= now + 29_000);
  assert.equal(afterShort, longUntil, "Shorter cooldown must NOT shrink active cooldown");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(store.data[SHARED_COOLDOWN_STORAGE_KEY] >= longUntil);

  const ac = new AbortController();
  const pending = pacer.schedule(async () => "never", { signal: ac.signal });
  ac.abort();
  await assert.rejects(pending, (err) => err.name === "AbortError");
});

test("C8 & C10: MonarchClient rethrows 429 in fetchUntaggedRetailTransactions and never retries mutations on 503", async () => {
  const mc = new MonarchClient("tok-123");
  let fullPageCalled = false;
  mc._fetchTransactionsPageWithRetry = async () => {
    const err = new Error("Monarch busy (429)");
    err.status = 429;
    throw err;
  };
  mc._fetchAllPages = async () => {
    fullPageCalled = true;
    return { rows: [], truncated: false };
  };
  await assert.rejects(
    mc.fetchUntaggedRetailTransactions({ daysBack: 365, merchantPatterns: ["amazon"] }),
    (e) => e.status === 429
  );
  assert.equal(fullPageCalled, false, "429 must rethrow immediately instead of falling back to _fetchAllPages");

  // Mutation must NOT retry on HTTP 503
  let mutationCalls = 0;
  globalThis.fetch = async () => {
    mutationCalls += 1;
    return {
      ok: false,
      status: 503,
      headers: { get: () => null },
      text: async () => "Service Unavailable",
    };
  };
  await assert.rejects(
    mc._gql("mutation UpdateTransaction($input: UpdateTransactionMutationInput!) { updateTransaction(input: $input) { transaction { id } } }", { input: { id: "1" } }),
    (e) => e.status === 503
  );
  assert.equal(mutationCalls, 1, "GraphQL mutation must never auto-retry on 503");
});

test("C11: AmazonClient parses title when thumbnail <a> precedes title and handles nested invoice <tr>", () => {
  const client = new AmazonClient();
  const recentDateStr = new Date(Date.now() - 3 * 86_400_000).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const html = `
    <div class="order-card">
      <a href="/your-orders/order-details?orderID=114-1234567-7654321">Order details</a>
      <div class="order-date-invoice-item"><span>Order placed</span><span>${recentDateStr}</span></div>
      <div class="yohtmlc-order-total"><span class="value">$24.99</span></div>
      <div class="yohtmlc-item">
        <a href="/dp/B001"><img src="thumb.jpg" alt="thumb" /></a>
        <a href="/dp/B001">OXO Good Grips Silicone Spatula</a>
      </div>
    </div>
  `;
  const orders = client._parseOrdersHtml(html);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].items[0].name, "OXO Good Grips Silicone Spatula");

  const invoiceHtml = `
    <html><body>
      <table>
        <tr>
          <td>
            <table><tr><td>1 of: Stainless Steel Kettle</td><td>$39.99</td></tr></table>
          </td>
        </tr>
      </table>
      <div>Grand Total: $42.99</div>
    </body></html>
  `;
  const details = client._parseInvoiceHtml(invoiceHtml, "114-1234567-7654321");
  assert.equal(details.items.length, 1);
  assert.equal(details.items[0].name, "Stainless Steel Kettle");
  assert.equal(details.items[0].unitPrice, 39.99);
});

test("C12: WalmartConnector falls back to autoTab when direct fetch returns HTTP 200 captcha/guest HTML", async () => {
  const recentIso = new Date(Date.now() - 4 * 86_400_000).toISOString();
  let removedTabs = [];
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.walmart.com/orders",
    headers: { get: () => "text/html" },
    text: async () => "<html><body>Robot or human? px-captcha</body></html>",
  });
  globalThis.browser = {
    cookies: {
      getAll: async () => [{ name: "type", value: "REGISTERED" }],
    },
    tabs: {
      query: async () => [],
      create: async () => ({ id: 909, status: "complete", url: "https://www.walmart.com/orders" }),
      remove: async (id) => removedTabs.push(id),
      sendMessage: async (tabId, msg) => {
        if (tabId === 909 && msg.type === "RETAILER_FETCH_PROXY") {
          return {
            ok: true,
            status: 200,
            url: "https://www.walmart.com/orders",
            contentType: "application/json",
            text: JSON.stringify({
              orders: [
                {
                  orderId: "WM-AUTOTAB-1",
                  orderDate: recentIso,
                  totalAmount: 20.0,
                  items: [{ productName: "Paper Towels", quantity: 2, linePrice: 20.0 }],
                },
              ],
            }),
          };
        }
        return null;
      },
    },
  };

  const wm = new WalmartConnector();
  const receipts = await wm.fetchRecentReceipts({ lookbackDays: 30 });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].orderId, "WM-AUTOTAB-1");
  // H13: linePrice 20 with quantity 2 => unitPrice 10, totalPrice 20 (NOT 40!)
  assert.equal(receipts[0].lineItems[0].unitPrice, 10.0);
  assert.equal(receipts[0].lineItems[0].totalPrice, 20.0);
  assert.deepEqual(removedTabs, [909]);
});

test("H6: accountEmail rejects Retina asset filenames like icon@2x.png", () => {
  assert.equal(normalizeAccountEmail("sprite@2x.png"), null);
  assert.equal(normalizeAccountEmail("logo@3x.webp"), null);
  assert.equal(normalizeAccountEmail("bundle@1x.js"), null);
  assert.equal(findEmailInText("assets/hero@2x.png and alice@acme.org"), "alice@acme.org");
});

test("H12 & H14: retailerProxy rejects soon-expiring quoted Costco JWTs, never writes localStorage, and ignores English words as order IDs", async () => {
  const proxyCode = fs.readFileSync(path.join(EXT_DIR, "src/content/retailerProxy.js"), "utf8");
  const soonExp = Math.floor(Date.now() / 1000) + 10; // < 30s left -> stale
  const staleJwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: soonExp })).toString("base64url")}.sig`;
  let wroteStorage = false;
  let listener = null;
  const storageMap = { idToken: `"${staleJwt}"` };
  const sandbox = {
    location: { protocol: "https:", hostname: "www.costco.com", href: "https://www.costco.com/myaccount/" },
    localStorage: {
      get length() { return Object.keys(storageMap).length; },
      key: (i) => Object.keys(storageMap)[i] ?? null,
      getItem: (k) => storageMap[k] ?? null,
      setItem: () => { wroteStorage = true; },
    },
    sessionStorage: { length: 0, key: () => null, getItem: () => null },
    document: {
      cookie: "",
      querySelectorAll: () => [
        {
          textContent: "Order Number Placed 11/15/2025 Total $49.99",
          querySelectorAll: () => [],
        },
      ],
    },
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    setTimeout,
    clearTimeout,
    URL,
    browser: {
      runtime: {
        id: "milkweed-test",
        onMessage: { addListener: (fn) => { listener = fn; } },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(proxyCode, sandbox);

  const domRes = await listener({ type: "COSTCO_DOM_SCRAPE" }, { id: "milkweed-test" });
  assert.equal(domRes.ok, true);
  assert.equal(domRes.orders.length, 1);
  assert.notEqual(domRes.orders[0].orderNumber, "Number", "English word 'Number' must not be scraped as orderNumber");
  assert.equal(wroteStorage, false);
});

test("H18: buildSplitsForOrder preserves Object.keys and skips $0 items cleanly with _itemIndex", () => {
  const order = new NormalizedReceipt({
    orderId: "111-FREEBIE",
    orderDate: "2026-12-01",
    totalAmount: 30.0,
    lineItems: [
      new NormalizedItem({ name: "Coffee", unitPrice: 10.0, quantity: 1 }),
      new NormalizedItem({ name: "Free Sample", unitPrice: 0, quantity: 1 }),
      new NormalizedItem({ name: "Mug", unitPrice: 20.0, quantity: 1 }),
    ],
  });
  const tx = new Transaction({ id: "tx-30", date: "2026-12-01", amount: -30.0, merchant: "Amazon" });
  const splits = buildSplitsForOrder(
    order,
    tx,
    [{ id: "cat-1", name: "Groceries" }, { id: "cat-2", name: "Shopping" }],
    "cat-2"
  );
  assert.equal(splits.length, 2);
  assert.deepEqual(Object.keys(splits[0]).sort(), ["amount", "categoryId", "merchantName", "notes"]);
  assert.equal(splits[0]._itemIndex, 0);
  assert.equal(splits[1]._itemIndex, 2);
});

test("L1 & M2: CSV formula neutralization and diagnostic secret/email redaction", () => {
  const match = new MatchResult({
    order: new NormalizedReceipt({
      merchantName: "=HYPERLINK(\"http://evil\",\"Click\")",
      orderId: "+12345",
      orderDate: "2026-12-01",
      totalAmount: 10.0,
      lineItems: [new NormalizedItem({ name: "@SUM(A1:A2)", unitPrice: 10.0 })],
    }),
    transactions: [new Transaction({ id: "tx-1", date: "2026-12-01", amount: -10.0, merchant: "Shop" })],
    tier: MatchTier.DIRECT_MATCH,
    categoryId: "-Formula",
  });
  const csv = buildMatchesCsv([match]);
  assert.ok(csv.includes(`"'=HYPERLINK`), "Formula merchant must be neutralized with leading apostrophe");
  assert.ok(csv.includes(`"'+12345"`), "Leading + order ID must be neutralized");
  assert.ok(csv.includes(`"'-Formula"`), "Leading - category must be neutralized");
  assert.ok(csv.includes(`"-10.00"`), "Signed numeric Bank Amount stays unprefixed");

  const scrubbed = redactDiagMessage(
    "Bearer superSecretToken12345 failed for alice@example.org on ?api_key=abc12345&x=1"
  );
  assert.ok(!scrubbed.includes("superSecretToken12345"));
  assert.ok(!scrubbed.includes("alice@example.org"));
  assert.ok(!scrubbed.includes("abc12345"));
});

test("H2: manifest.json uses exact HTTPS origins only and covers every connector's requiredOrigins", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));
  const allPerms = [...(manifest.host_permissions || []), ...(manifest.optional_host_permissions || [])];
  for (const origin of allPerms) {
    assert.ok(origin.startsWith("https://"), `Expected https:// origin, got ${origin}`);
    assert.ok(!origin.startsWith("https://*."), `Expected exact host without wildcard, got ${origin}`);
  }
  const connectors = [
    new AmazonConnector(),
    new TargetConnector(),
    new ShopAppConnector(),
    new WalmartConnector(),
    new CostcoConnector(),
  ];
  for (const conn of connectors) {
    for (const reqOrigin of conn.requiredOrigins) {
      assert.ok(
        allPerms.includes(reqOrigin),
        `Connector ${conn.id} requires ${reqOrigin} which is missing from manifest.json`
      );
    }
  }
});
