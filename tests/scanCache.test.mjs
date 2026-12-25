import test from "node:test";
import assert from "node:assert/strict";

import {
  createMemoryScanCache,
  setScanCacheEntry,
  getScanCacheEntry,
  RETAIL_FRESH_TTL_MS,
} from "../extension/src/utils/scanCache.js";
import { ConnectorRegistry } from "../extension/src/connectors/registry.js";
import { AmazonConnector } from "../extension/src/connectors/amazonConnector.js";
import { MonarchClient } from "../extension/src/clients/monarchClient.js";
import { NormalizedReceipt } from "../extension/src/engine/models.js";

test("ConnectorRegistry reuses fresh cache, runs 45d delta sync when stale, honors forceRefresh, and skips caching warned/empty scans", async () => {
  const cache = createMemoryScanCache();
  const registry = new ConnectorRegistry();
  const calls = [];

  const mockConnector = {
    id: "mockshop",
    displayName: "MockShop",
    supportedMerchants: ["mockshop"],
    lastFetchWarnings: [],
    hasPermissions: async () => true,
    fetchRecentReceipts: async ({ lookbackDays }) => {
      calls.push(lookbackDays);
      if (lookbackDays === 45) {
        return [
          new NormalizedReceipt({
            sourcePlatform: "mockshop",
            merchantName: "MockShop",
            orderId: "NEW-1",
            orderDate: new Date(),
            totalAmount: 19.99,
          }),
        ];
      }
      return [
        new NormalizedReceipt({
          sourcePlatform: "mockshop",
          merchantName: "MockShop",
          orderId: "OLD-1",
          orderDate: new Date(Date.now() - 120 * 86_400_000),
          totalAmount: 42.5,
        }),
      ];
    },
  };
  registry.connectors = new Map([["mockshop", mockConnector]]);
  registry.getEnabledConnectorIds = async () => ["mockshop"];

  // 1. Cold cache -> full fetch
  const r1 = await registry.fetchAllReceipts({ lookbackDays: 365, cache });
  assert.deepEqual(calls, [365]);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].orderId, "OLD-1");

  // 2. Fresh hit (<20m) -> 0 fetches
  const r2 = await registry.fetchAllReceipts({ lookbackDays: 365, cache });
  assert.deepEqual(calls, [365]);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].orderId, "OLD-1");
  assert.ok(r2[0].orderDate instanceof Date);

  // 3. Age cache past 20m (but <24h) -> 45d delta sync merges NEW-1 + OLD-1
  const entry = cache._map.get("receipts:mockshop");
  entry.savedAt = Date.now() - (RETAIL_FRESH_TTL_MS + 60_000);
  const r3 = await registry.fetchAllReceipts({ lookbackDays: 365, cache });
  assert.deepEqual(calls, [365, 45]);
  assert.deepEqual(r3.map((r) => r.orderId).sort(), ["NEW-1", "OLD-1"]);

  // 4. forceRefresh bypasses cache
  await registry.fetchAllReceipts({ lookbackDays: 365, forceRefresh: true, cache });
  assert.deepEqual(calls, [365, 45, 365]);

  // 5. Empty or warned response never overwrites healthy cache
  mockConnector.fetchRecentReceipts = async () => [];
  await registry.fetchAllReceipts({ lookbackDays: 365, forceRefresh: true, cache });
  const stillHealthy = await getScanCacheEntry("receipts:mockshop", { cache });
  assert.equal(stillHealthy.data.receipts.length, 1);
});

test("AmazonConnector reuses cached printable order invoices across scans", async () => {
  const cache = createMemoryScanCache();
  const amz = new AmazonConnector();
  let invoiceFetches = 0;

  amz.client.fetchRecentOrders = async () => [
    {
      orderId: "111-2222222-3333333",
      orderDate: new Date(),
      totalAmount: null,
      items: [{ name: "Widget", quantity: 1, unitPrice: null }],
    },
  ];
  amz.client.fetchPaymentsFeed = async () => [];
  amz.client.fetchOrderInvoiceDetails = async () => {
    invoiceFetches += 1;
    return { totalAmount: 24.99, items: [{ name: "Widget", quantity: 1, unitPrice: 24.99 }], swipes: [] };
  };

  const first = await amz.fetchRecentReceipts({ lookbackDays: 60, cache });
  assert.equal(first.length, 1);
  assert.equal(invoiceFetches, 1);

  const second = await amz.fetchRecentReceipts({ lookbackDays: 60, cache });
  assert.equal(second.length, 1);
  assert.equal(invoiceFetches, 1, "Second scan must reuse cached invoice");
});

test("MonarchClient persists transaction windows across instances and skips cache when forceRefresh=true", async () => {
  const cache = createMemoryScanCache();
  const rows = [
    { id: "tx-1", amount: -15, date: new Date().toISOString().split("T")[0], merchant: { name: "Amazon" }, tags: [], notes: "" },
  ];
  let fetchCount = 0;
  const makeClient = () => {
    const c = new MonarchClient("tok");
    c._fetchAllPages = async () => {
      fetchCount += 1;
      return { rows, truncated: false };
    };
    return c;
  };

  const c1 = makeClient();
  const res1 = await c1.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"], cache });
  assert.equal(res1.length, 1);
  assert.equal(fetchCount, 1);

  // Fresh client (simulates MV3 service worker restart) hits persistent cache
  const c2 = makeClient();
  const res2 = await c2.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"], cache });
  assert.equal(res2.length, 1);
  assert.equal(fetchCount, 1);

  // forceRefresh bypasses persistent cache
  const c3 = makeClient();
  await c3.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"], forceRefresh: true, cache });
  assert.equal(fetchCount, 2);

  // Cache entry exists
  const keys = Array.from(cache._map.keys()).filter((k) => k.startsWith("monarch:"));
  assert.equal(keys.length, 1);
  await setScanCacheEntry("monarch:stale", { rows: [], truncated: false }, { cache });
  assert.ok(cache._map.has("monarch:stale"));
});
