import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { abortableSleep } from "../extension/src/utils/resilience.js";
import { MatchResult, NormalizedReceipt, NormalizedItem, Transaction, MatchTier } from "../extension/src/engine/models.js";
import { MonarchClient, bumpSharedMonarchMutationEpoch } from "../extension/src/clients/monarchClient.js";
import { matchDirect, matchRefunds, inferItemCategory } from "../extension/src/engine/matcher.js";
import { resolveTransactionLocations } from "../extension/src/engine/locationResolver.js";
import { buildMerchantLeaderboardFrames, normalizeAnalyticsTransactions, isTransferTransaction } from "../extension/src/engine/vendorAnalytics.js";
import { ConnectorRegistry } from "../extension/src/connectors/registry.js";
import { createMemoryScanCache, getScanCacheEntry, setScanCacheEntry, RETAIL_PARTIAL_FRESH_TTL_MS } from "../extension/src/utils/scanCache.js";
import { TargetConnector } from "../extension/src/connectors/targetConnector.js";
import { WalmartConnector } from "../extension/src/connectors/walmartConnector.js";
import { ShopAppConnector } from "../extension/src/connectors/shopAppConnector.js";
import { CostcoConnector } from "../extension/src/connectors/costcoConnector.js";
import { AmazonClient } from "../extension/src/clients/amazonClient.js";
import { buildMatchesCsv } from "../extension/src/popup/helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../extension");

const ORIG_GLOBALS = {
  chrome: globalThis.chrome,
  browser: globalThis.browser,
  fetch: globalThis.fetch,
};

afterEach(() => {
  for (const [k, v] of Object.entries(ORIG_GLOBALS)) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
});

test("v2.7.1 resilience: abortableSleep resolves cleanly and honors AbortSignal", async () => {
  const start = Date.now();
  await abortableSleep(25);
  assert.ok(Date.now() - start >= 15);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(() => abortableSleep(500, ac.signal), (err) => err?.name === "AbortError");
});

test("v2.7.1 models: MatchResult.fromJSON preserves explicit empty selectedCategoryId ('Keep current')", () => {
  const raw = {
    order: { orderId: "ORD-1", merchantName: "Amazon", totalAmount: 19.99, orderDate: "2026-12-01" },
    transactions: [{ id: "tx-1", date: "2026-12-01", amount: -19.99, merchant: "Amazon" }],
    tier: MatchTier.DIRECT_MATCH,
    categoryId: "Shopping",
    selectedCategoryId: "",
  };
  const hydrated = MatchResult.fromJSON(raw);
  assert.equal(hydrated.selectedCategoryId, "");
});

test("v2.7.1 monarchClient: cross-instance mutation epoch invalidates cached windows, non-JSON 200 throws safely, and official orders error returns null", async () => {
  const c1 = new MonarchClient("tok_abcdefghijklmnopqrstuvwxyz");
  const c2 = new MonarchClient("tok_abcdefghijklmnopqrstuvwxyz");
  const memCache = createMemoryScanCache();
  let gqlCalls = 0;
  c1._gql = async () => {
    gqlCalls += 1;
    return { allTransactions: { totalCount: 1, results: [{ id: "tx-fresh", date: "2026-12-01", amount: -10, merchant: { name: "Amazon" }, account: { displayName: "Card" }, category: { id: "c1", name: "Shopping" }, tags: [] }] } };
  };
  await c1.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"], cache: memCache });
  assert.equal(gqlCalls, 1);
  // Warm in-memory cache hit (0 GraphQL calls)
  await c1.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"], cache: memCache });
  assert.equal(gqlCalls, 1);

  // Another client / background action bumps shared mutation epoch & clears persistent cache -> c1 must re-fetch!
  bumpSharedMonarchMutationEpoch();
  memCache._map.clear();
  await c1.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"], cache: memCache });
  assert.equal(gqlCalls, 2, "Bumping sharedMutationEpoch must invalidate cached window on other MonarchClient instances");

  // Non-JSON 200 HTML response must reject cleanly instead of raw SyntaxError
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://api.monarch.com/graphql",
    headers: { get: () => "text/html" },
    text: async () => "<html><body>Sign in</body></html>",
  });
  await assert.rejects(
    () => c2._gql("query GetCategories { categories { id name } }", {}),
    /non-JSON|HTML|sign in|authentication/i
  );

  // fetchUnmatchedOfficialRetailOrders returns null on GraphQL failure so scanPipeline won't cache []
  c2._gql = async () => {
    throw new Error("Transient 503");
  };
  const offRes = await c2.fetchUnmatchedOfficialRetailOrders({ daysBack: 30 });
  assert.equal(offRes, null);
});

test("v2.7.1 monarchClient: auto-proxy tab fallback recovers CSRF 403 when 0 Monarch tabs are open", async () => {
  let createdTabId = null;
  let removedTabId = null;
  globalThis.chrome = {
    cookies: {
      getAll: async () => [{ name: "session_id", value: "sess_value_1234567890abcdef" }],
    },
    tabs: {
      query: async () => [],
      create: async () => {
        createdTabId = 777;
        return { id: 777, status: "complete", url: "https://app.monarch.com/dashboard" };
      },
      get: async (id) => ({ id, status: "complete", url: "https://app.monarch.com/dashboard" }),
      sendMessage: async (tabId, msg) => {
        if (tabId === 777 && msg.type === "MONARCH_GQL_PROXY") {
          return {
            ok: true,
            status: 200,
            text: JSON.stringify({ data: { categories: [{ id: "cat-1", name: "Groceries" }] } }),
          };
        }
        return null;
      },
      remove: async (id) => {
        removedTabId = id;
      },
    },
    storage: { local: { get: async () => ({}), set: async () => ({}) } },
  };
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify({ detail: "CSRF Failed" }),
  });

  const client = new MonarchClient();
  const cats = await client.loadCategoriesList();
  assert.equal(createdTabId, 777);
  assert.equal(cats.length, 1);
  assert.equal(cats[0].name, "Groceries");
  await client.cleanupAutoProxyTab();
  assert.equal(removedTabId, 777);
});

test("v2.7.1 matcher & categoryMapper: guards merchant false matches, tipIncludedInTotal, partial gift cards, refunds, and category keywords", () => {
  // 1. Word-boundary & merchant guards
  const awsOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "111-1111111-1111111",
    orderDate: "2026-12-05",
    totalAmount: 42.18,
    lineItems: [new NormalizedItem({ name: "USB Cable", unitPrice: 42.18 })],
  });
  const shawsTx = new Transaction({ id: "tx-shaws", date: "2026-12-05", amount: -42.18, merchant: "Shaw's" });
  const rShaws = matchDirect([awsOrder], [shawsTx], 0.01);
  assert.equal(rShaws.matches.length, 0, "Shaw's must never match Amazon/AWS keyword");

  const wfOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Whole Foods Market",
    orderId: "112-2222222-2222222",
    orderDate: "2026-12-05",
    totalAmount: 85.0,
    tip: 5.0,
    tipIncludedInTotal: true,
    lineItems: [new NormalizedItem({ name: "Organic Produce", unitPrice: 80.0 })],
  });
  const costcoTx = new Transaction({ id: "tx-costco", date: "2026-12-05", amount: -85.0, merchant: "Costco Wholesale" });
  const wfPlusTipTx = new Transaction({ id: "tx-wftip", date: "2026-12-05", amount: -90.0, merchant: "Whole Foods" });
  assert.equal(matchDirect([wfOrder], [costcoTx], 0.01).matches.length, 0, "Whole Foods must not match Costco Wholesale");
  assert.equal(matchDirect([wfOrder], [wfPlusTipTx], 0.01).matches.length, 0, "tipIncludedInTotal must not create phantom total+tip target");

  // 2. Shop Pay cross-brand conflict guard
  const quinceOrder = new NormalizedReceipt({
    sourcePlatform: "shop_app",
    merchantName: "Quince",
    orderId: "Q-100",
    orderDate: "2026-12-05",
    totalAmount: 68.0,
    lineItems: [new NormalizedItem({ name: "Cashmere Sweater", unitPrice: 68.0 })],
  });
  const otherShopTx = new Transaction({ id: "tx-sp", date: "2026-12-05", amount: -68.0, merchant: "SHOP PAY * OTHERBRAND" });
  assert.equal(matchDirect([quinceOrder], [otherShopTx], 0.01).matches.length, 0);

  // 3. Partial gift card receipt must not match gross total
  const gcOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "113-3333333-3333333",
    orderDate: "2026-12-05",
    totalAmount: 58.45,
    giftCardAmount: 10.0,
    netChargedAmount: 48.45,
    lineItems: [new NormalizedItem({ name: "Desk Lamp", unitPrice: 58.45 })],
  });
  const grossTx = new Transaction({ id: "tx-gross", date: "2026-12-05", amount: -58.45, merchant: "Amazon" });
  assert.equal(matchDirect([gcOrder], [grossTx], 0.01).matches.length, 0, "Partial gift-card order must not match gross charge");

  // 4. Tax-adjusted partial item refund matches post-tax credit
  const taxOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "114-4444444-4444444",
    orderDate: "2026-12-01",
    totalAmount: 55.0,
    subtotal: 50.0,
    tax: 5.0,
    lineItems: [
      new NormalizedItem({ name: "Item A", unitPrice: 20.0 }),
      new NormalizedItem({ name: "Item B", unitPrice: 30.0 }),
    ],
  });
  const taxRefundTx = new Transaction({ id: "tx-ref", date: "2026-12-08", amount: 22.0, merchant: "Amazon" });
  const refRes = matchRefunds([taxOrder], [taxRefundTx], new Set(), new Set(), 0.01);
  assert.equal(refRes.matches.length, 1, "Tax-adjusted item refund ($20 + 10% tax = $22) must match credit");

  // 5. Category mapper improvements
  assert.equal(inferItemCategory({ name: "Costco Gas Unleaded" }, {}, { merchantName: "Costco Gas" }), "Gas");
  assert.equal(inferItemCategory({ name: "Organic Avocados" }), "Groceries");
  assert.equal(inferItemCategory({ name: "Original Formula Toothpaste" }), "Personal Care");
  assert.equal(inferItemCategory({ name: "Microfiber Bath Towel" }), "Home Supplies");
});

test("v2.7.1 locationResolver: avoids ambiguous state/brand/airport/transit false positives and scopes non-gazetteer town cache keys", () => {
  const res = resolveTransactionLocations([
    { id: "1", date: "2026-12-01", amount: -12, merchant: "SONIC DRIVE IN", plaidName: "SONIC DRIVE IN" },
    { id: "2", date: "2026-12-01", amount: -8, merchant: "BLUE BOTTLE CO", plaidName: "BLUE BOTTLE CO" },
    { id: "3", date: "2026-12-01", amount: -15, merchant: "OYSTER BAR", plaidName: "OYSTER BAR" },
    { id: "4", date: "2026-12-01", amount: -25, merchant: "CLIPPER BARBER", plaidName: "CLIPPER BARBER" },
    { id: "5", date: "2026-12-01", amount: -50, merchant: "DELTA DENTAL", plaidName: "DELTA DENTAL" },
    { id: "6", date: "2026-12-01", amount: -90, merchant: "BEVERLY HILLS HOTEL", plaidName: "BEVERLY HILLS HOTEL" },
    { id: "7", date: "2026-12-01", amount: -14, merchant: "TST* HARBOR COFFEE", plaidName: "TST* HARBOR COFFEE HALF MOON BAY CA" },
    { id: "8", date: "2026-12-01", amount: -20, merchant: "JOE CAFE", plaidName: "JOE CAFE SMALLVILLE NY" },
    { id: "9", date: "2026-12-01", amount: -30, merchant: "BOB HARDWARE", plaidName: "BOB HARDWARE SMALLVILLE NY" },
  ]);
  const byId = new Map(res.transactions.map((t) => [t.id, t]));
  assert.equal(byId.get("1").lat, null, "SONIC DRIVE IN must not resolve to Indiana");
  assert.equal(byId.get("2").lat, null, "BLUE BOTTLE CO must not resolve to Colorado");
  assert.equal(byId.get("3").lat, null, "OYSTER BAR must not resolve to London");
  assert.equal(byId.get("4").lat, null, "CLIPPER BARBER must not resolve to San Francisco");
  assert.equal(byId.get("5").lat, null, "DELTA DENTAL must not resolve to airport");
  assert.match(String(byId.get("6").label || ""), /Beverly Hills/i);
  assert.match(String(byId.get("7").label || ""), /Half Moon Bay|CA/i);

  // Two distinct merchants in the same non-gazetteer town must NOT share a single pendingGeocode cacheKey
  const key8 = byId.get("8").geocodeKey;
  const key9 = byId.get("9").geocodeKey;
  assert.ok(key8 && key9);
  assert.notEqual(key8, key9, "Distinct merchants in non-gazetteer town must have distinct geocodeKeys");
});

test("v2.7.1 vendorAnalytics: filters plural transfers/group.type, keeps utility AutoPay, and supports All-Time multi-year leaderboards", () => {
  const rawTxs = [
    { id: "t1", date: "2023-03-10", amount: -500, merchant: { name: "Chase" }, category: { name: "Credit Card Payments", group: { type: "transfer" } } },
    { id: "t2", date: "2023-06-15", amount: -120, merchant: { name: "Transfer Out" }, category: { name: "Transfers" } },
    { id: "t3", date: "2023-08-20", amount: -85, merchant: { name: "VERIZON WIRELESS AUTOPAY" }, category: { name: "Phone" } },
    { id: "t4", date: "2025-11-10", amount: -95, merchant: { name: "VERIZON WIRELESS AUTOPAY" }, category: { name: "Phone" } },
    { id: "t5", date: "2026-12-01", amount: -60, merchant: { name: "Trader Joe's" }, category: { name: "Groceries" } },
  ];
  assert.equal(isTransferTransaction(rawTxs[0]), true);
  assert.equal(isTransferTransaction(rawTxs[1]), true);
  assert.equal(isTransferTransaction(rawTxs[2]), false, "Utility AutoPay bill must not be dropped as transfer");

  const normalized = normalizeAnalyticsTransactions(rawTxs);
  const kept = normalized.filter((t) => !t.isTransfer);
  assert.equal(kept.length, 3);
  assert.ok(kept.some((t) => t.id === "t3"), "Utility AutoPay bill must survive normalization");

  const lb = buildMerchantLeaderboardFrames(kept, {
    startDate: "2000-01-01",
    endDate: "2026-12-15",
    windowMode: "cumulative",
  });
  assert.ok(lb.frames.length >= 2, "All-time leaderboard must produce multi-year frames");
  assert.ok(lb.frames[0].date >= "2023-01-01", `All-time leaderboard should start near earliest tx, got ${lb.frames[0].date}`);
});

test("v2.7.1 registry cache: stale partial cache runs full fetch, narrower lookback preserves partial flag, and refund stub never clobbers purchase", async () => {
  const cache = createMemoryScanCache();
  const registry = new ConnectorRegistry();
  const calls = [];

  const mockConn = {
    id: "mockret",
    displayName: "Mock Retail",
    supportedMerchants: ["mock"],
    lastFetchWarnings: [],
    hasPermissions: async () => true,
    fetchRecentReceipts: async ({ lookbackDays }) => {
      calls.push(lookbackDays);
      if (calls.length === 1) {
        mockConn.lastFetchWarnings = ["Partial warning"];
        return [
          new NormalizedReceipt({
            sourcePlatform: "mockret",
            merchantName: "Mock",
            orderId: "ORD-1",
            orderDate: new Date(),
            totalAmount: 50,
            lineItems: [new NormalizedItem({ name: "Rich Item", unitPrice: 50 })],
          }),
        ];
      }
      mockConn.lastFetchWarnings = [];
      return [
        new NormalizedReceipt({
          sourcePlatform: "mockret",
          merchantName: "Mock",
          orderId: "ORD-1",
          orderDate: new Date(),
          totalAmount: null,
          refundAmount: 50,
          status: "REFUND",
        }),
      ];
    },
  };
  registry.connectors = new Map([["mockret", mockConn]]);
  registry.getEnabledConnectorIds = async () => ["mockret"];

  // 1. Seed partial 365d cache
  await registry.fetchAllReceipts({ lookbackDays: 365, cache });
  const c1 = await getScanCacheEntry("receipts:mockret", { cache });
  assert.equal(c1.data.partial, true);
  assert.deepEqual(c1.data.warnings, ["Partial warning"]);

  // 2. Tier 1 hit restores warnings
  const tier1 = await registry.fetchAllReceipts({ lookbackDays: 365, cache });
  assert.equal(tier1.length, 1);
  assert.ok(registry.lastFetchWarnings.some((w) => w.includes("Partial warning")));

  // 3. Narrower clean lookback (30d) after partial cache expiry must preserve partial=true on 365d cache AND keep rich purchase instead of refund stub
  cache._map.get("receipts:mockret").savedAt = Date.now() - (RETAIL_PARTIAL_FRESH_TTL_MS + 5000);
  await registry.fetchAllReceipts({ lookbackDays: 30, cache });
  const c2 = await getScanCacheEntry("receipts:mockret", { cache });
  assert.equal(c2.data.partial, true, "Shrinking lookback must not erase partial flag on wider cache");
  const ord1 = c2.data.receipts.find((r) => r.orderId === "ORD-1");
  assert.equal(ord1.totalAmount, 50, "Refund-only stub must not overwrite cached full purchase");

  // 4. Stale partial cache (>90d) must run full 365d fetch, NOT 45d delta sync!
  cache._map.get("receipts:mockret").savedAt = Date.now() - (RETAIL_PARTIAL_FRESH_TTL_MS + 5000);
  await registry.fetchAllReceipts({ lookbackDays: 365, cache });
  assert.equal(calls[calls.length - 1], 365, "Stale partial cache must not enter 45d delta sync");
});

test("v2.7.1 amazon & retailerProxy: gift-card purchase kept, Fine Tip not tip, WFM UPC safe, Costco DOM no double-count", () => {
  const client = new AmazonClient();
  const invoiceHtml = `
    <html><body>
      <table>
        <tr><td>1 of: Apple Gift Card $50.00</td><td>$50.00</td></tr>
        <tr><td>1 of: Fine Tip Sharpie Markers</td><td>$8.99</td></tr>
      </table>
      <div>Item(s) Subtotal: $58.99</div>
      <div>Estimated tax to be collected: $0.54</div>
      <div>Grand Total: $59.53</div>
    </body></html>
  `;
  const parsed = client._parseInvoiceHtml(invoiceHtml, "111-1234567-1234567");
  assert.equal(parsed.giftCardAmount, null, "Gift card product title must not be parsed as deduction");
  assert.equal(parsed.tip, null, "Fine Tip product title must not be parsed as delivery tip");
  assert.equal(parsed.totalAmount, 59.53);

  const wfmHtml = `
    <html><body>
      <div class="a-row ufpo-item-row">
        <img class="ufpo-itemListWidget-image" alt="Organic Milk" src="milk.jpg">
        <a href="/dp/B001">Organic Milk</a>
        <span>$4.99 each</span>
        <span>Qty: 2.5 lb</span>
        <span id="001234567890-item-total-price">$4.99</span>
      </div>
      <div id="wfm-grand-total-amount">$4.99</div>
    </body></html>
  `;
  const wfmParsed = client._parseInvoiceHtml(wfmHtml, "112-1234567-1234567", { sourceUrl: "https://www.amazon.com/fopo/order-details?orderID=112-1234567-1234567" });
  assert.ok(wfmParsed);
  assert.equal(wfmParsed.items.length, 1);
  assert.equal(wfmParsed.items[0].quantity, 1, "$4.99 each / 2.5 lb must not misparse integer qty");

  // amazonProxy allowlist check
  const amzProxySrc = fs.readFileSync(path.join(EXT_DIR, "src/content/amazonProxy.js"), "utf8");
  assert.match(amzProxySrc, /\/fopo\//);
  assert.match(amzProxySrc, /\/uff\//);

  // retailerProxy Costco trailing-minus refund total check
  const retProxySrc = fs.readFileSync(path.join(EXT_DIR, "src/content/retailerProxy.js"), "utf8");
  const sandbox = {
    location: { hostname: "www.costco.com", href: "https://www.costco.com/myaccount/" },
    browser: { runtime: { id: "mw-test", onMessage: { addListener: () => {} } } },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(retProxySrc, sandbox);
  const retText = "DANVERS #301\n21030100300932610101018\nE 1901573 BATH MAT 13.99-\nSUBTOTAL 13.99-\nTAX 0.87-\n**** TOTAL 14.86-\n10/10/2026\nVISA 14.86-";
  const parsedRet = sandbox.__milkweedRetailerProxyHelpers.parseCostcoWarehouseReceiptText(retText);
  assert.equal(parsedRet.orderTotal, -14.86, "Trailing-minus return total must stay negative");
});

test("v2.7.1 connectors: Target, Walmart, Shop Pay, and Costco accuracy fixes", async () => {
  // 1. Target: ignore shipping/recipient identity, prefer paid unit_price over list_price, parse returns
  const tgt = new TargetConnector();
  assert.equal(
    tgt._extractEmailFromOrderPayload({ shipping_address: { email: "gift@milkweed-user.org" }, billing_address: { email: "owner@milkweed-user.org" } }),
    "owner@milkweed-user.org"
  );
  assert.equal(
    tgt._extractEmailFromOrderPayload({ fulfillments: [{ recipient: { email: "gift@milkweed-user.org" } }] }),
    null
  );
  const tgtParsed = tgt._parseJsonOrder({
    order_number: "9001",
    placed_date: "2026-12-01",
    summary: { grand_total: 12.0 },
    order_lines: [{ quantity: 1, unit_price: 12.0, item: { description: "Sale Shirt", list_price: 29.99 } }],
  });
  assert.equal(tgtParsed.lineItems[0].unitPrice, 12.0, "Paid line.unit_price must win over MSRP list_price");
  const tgtReturn = tgt._parseJsonOrder({
    order_number: "9002",
    placed_date: "2026-12-02",
    summary: { grand_total: -15.5 },
    order_lines: [{ quantity: 1, unit_price: 15.5, item: { description: "Returned Mug" } }],
  });
  assert.equal(tgtReturn.status, "REFUND");
  assert.equal(tgtReturn.refundAmount, 15.5);
  assert.equal(tgtReturn.isRefundOnly, true);

  // 2. Walmart: PerimeterX /blocked and HTTP 403 stay cookie-authenticated instead of false logout
  globalThis.chrome = {
    cookies: { getAll: async () => [{ name: "type", value: "REGISTERED" }, { name: "CID", value: "1234567890abcdef1234" }] },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => ({}) } },
  };
  globalThis.fetch = async () => ({ ok: false, status: 403, url: "https://www.walmart.com/blocked" });
  const wm = new WalmartConnector();
  const wmAuth = await wm.checkAuthStatus();
  assert.equal(wmAuth.authenticated, true, "PerimeterX 403 /blocked must not mark Walmart logged out");
  assert.equal(wmAuth.authStrength, "cookie");

  // 3. Shop Pay: cross-store order #1001 collision prevented, delivery + order items merged, refund derived on delivered partial refund
  const shop = new ShopAppConnector();
  const extracted = shop._extractOrdersFromPayload({
    deliveriesOrdersList: {
      nodes: [
        {
          __typename: "Delivery",
          deliveryLineItems: [{ lineItem: { id: "li-1", title: "Shipped Shirt", quantity: 1, price: "30.00" } }],
          order: {
            id: "1001",
            shop: { name: "Quince" },
            createdAt: "2026-12-01T10:00:00Z",
            displayStatus: "Delivered",
            totalPriceAfterOfferApplied: "80.00",
            effectiveTotalPrice: "50.00",
            lineItems: { nodes: [{ id: "li-1", title: "Shipped Shirt", quantity: 1, price: "30.00" }, { id: "li-2", title: "Backordered Pants", quantity: 1, price: "50.00" }] },
          },
        },
        {
          __typename: "Order",
          id: "1001",
          shop: { name: "Vuori" },
          createdAt: "2026-12-02T10:00:00Z",
          effectiveTotalPrice: "98.00",
          lineItems: { nodes: [{ id: "li-9", title: "Joggers", quantity: 1, price: "98.00" }] },
        },
      ],
    },
  });
  assert.equal(extracted.length, 2, "Two stores sharing orderId 1001 must not collide");
  const quinceNorm = shop._normalizeOrder(extracted[0]);
  assert.equal(quinceNorm.lineItems.length, 2, "Both deliveryLineItems and unshipped order.lineItems must be preserved");
  assert.equal(quinceNorm.refundAmount, 30, "Partial refund on Delivered order must set refundAmount");

  // 4. Costco: canceled orders skipped, 100% cash -> netChargedAmount=0, debit cashback -> netChargedAmount=cardCharged, multi-card -> shipments
  const costco = new CostcoConnector();
  const normalizedCostco = costco._normalizeRawOrders([
    { orderNumber: "C-CANCEL", status: "Canceled", orderTotal: 99, orderPlacedDate: "2026-12-01" },
    {
      orderNumber: "C-CASH",
      orderTotal: 45.0,
      orderPlacedDate: "2026-12-01",
      tenderArray: [{ tenderDescription: "CASH", amountTender: 45.0 }],
    },
    {
      orderNumber: "C-CASHBACK",
      orderTotal: 100.0,
      orderPlacedDate: "2026-12-02",
      tenderArray: [{ tenderDescription: "DEBIT", amountTender: 120.0, displayAccountNumber: "****1111" }],
    },
    {
      orderNumber: "C-SPLIT",
      orderTotal: 200.0,
      orderPlacedDate: "2026-12-03",
      tenderArray: [
        { tenderDescription: "VISA", amountTender: 120.0, displayAccountNumber: "****1111" },
        { tenderDescription: "MASTERCARD", amountTender: 80.0, displayAccountNumber: "****2222" },
      ],
    },
  ]);
  assert.equal(normalizedCostco.length, 3, "Canceled online order must be filtered out");
  assert.equal(normalizedCostco.find((r) => r.orderId === "C-CASH").netChargedAmount, 0);
  assert.equal(normalizedCostco.find((r) => r.orderId === "C-CASHBACK").netChargedAmount, 120.0);
  const splitRec = normalizedCostco.find((r) => r.orderId === "C-SPLIT");
  assert.equal(splitRec.shipments.length, 2);
  assert.equal(splitRec.shipments[1].last4, "2222");
});

test("v2.7.1 exports & privacy: CPA CSV formats paymentMethod/category/totals cleanly and mapsView gates direct tiles on hasTiles", () => {
  const match = new MatchResult({
    order: new NormalizedReceipt({
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderId: "111-7777777-7777777",
      orderDate: "2026-12-01",
      totalAmount: 35.0,
      subtotal: 32.0,
      tax: 3.0,
      paymentMethod: { cardBrand: "Visa", last4: "4242" },
      lineItems: [
        new NormalizedItem({ name: "Coffee", quantity: 1, unitPrice: 12.0 }),
        new NormalizedItem({ name: "Filter", quantity: 1, unitPrice: 20.0 }),
      ],
    }),
    transactions: [new Transaction({ id: "tx-1", date: "2026-12-02", amount: -35.0, merchant: "Amazon" })],
    tier: MatchTier.DIRECT_MATCH,
    selectedCategoryId: "cat-groc",
  });
  const csv = buildMatchesCsv([match], [{ id: "cat-groc", name: "Groceries" }]);
  assert.ok(!csv.includes("[object Object]"), "Payment method must never serialize as [object Object]");
  assert.ok(csv.includes('"Visa ••••4242"'));
  assert.ok(csv.includes('"Groceries"'));
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 3, "Header + 2 item rows");
  assert.ok(lines[1].includes('"35.00"'), "Row 0 includes order total");
  assert.ok(!lines[2].includes('"35.00"'), "Row 1 omits duplicate order total");

  const mapsViewSrc = fs.readFileSync(path.join(EXT_DIR, "src/popup/mapsView.js"), "utf8");
  assert.match(mapsViewSrc, /if\s*\(\s*!state\.hasTiles\b/, "mapsView must block direct tile loads when tile permission is off");
});
