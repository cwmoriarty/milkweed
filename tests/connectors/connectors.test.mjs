import test from "node:test";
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
  matchRefunds,
  buildSplitsForOrder,
  findMatchingCategory,
} from "../../extension/src/engine/matcher.js";
import { mapItemToCategory } from "../../extension/src/engine/categoryMapper.js";
import { MonarchClient } from "../../extension/src/clients/monarchClient.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, "../fixtures");

test("TargetConnector: parses JSON orders and extracts line items and payment info", () => {
  const targetFixture = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, "target_orders.json"), "utf8")
  );
  const connector = new TargetConnector();

  assert.equal(connector.id, "target");
  assert.equal(connector.displayName, "Target & Target Circle");
  assert.ok(connector.supportedMerchants.includes("target"));
  assert.ok(connector.supportedMerchants.includes("target circle"));

  const rawOrder = targetFixture.orders[0];
  const receipt = connector._parseJsonOrder(rawOrder);

  assert.equal(receipt.merchantName, "Target");
  assert.equal(receipt.orderId, "9876543210123");
  assert.equal(receipt.totalAmount, 42.18);
  assert.equal(receipt.subtotal, 38.98);
  assert.equal(receipt.tax, 3.20);
  assert.equal(receipt.lineItems.length, 3);

  // Line item checks
  assert.equal(receipt.lineItems[0].name, "Good & Gather Organic Whole Milk - 1gal");
  assert.equal(receipt.lineItems[0].quantity, 1);
  assert.equal(receipt.lineItems[0].unitPrice, 4.29);
  assert.equal(receipt.lineItems[0].inferredCategory, "Groceries");
  assert.ok(receipt.lineItems[0].itemUrl.includes("12345678"));

  assert.equal(receipt.lineItems[1].name, "Threshold Bath Towel 30x54");
  assert.equal(receipt.lineItems[1].quantity, 2);
  assert.equal(receipt.lineItems[1].unitPrice, 12.00);

  // Payment check
  assert.deepEqual(receipt.paymentMethod, { cardBrand: "Visa", last4: "4242" });
});

test("TargetConnector: fetchRecentReceipts handles mocked API responses", async () => {
  const targetFixture = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, "target_orders.json"), "utf8")
  );
  const connector = new TargetConnector();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    return {
      ok: true,
      headers: {
        get: (h) => (h.toLowerCase() === "content-type" ? "application/json" : null),
      },
      json: async () => targetFixture,
    };
  };

  try {
    const receipts = await connector.fetchRecentReceipts({ lookbackDays: 90 });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].merchantName, "Target");
    assert.equal(receipts[0].orderId, "9876543210123");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ShopAppConnector: parses DTC orders across multiple Shopify storefronts", async () => {
  const shopFixture = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, "shop_app_orders.json"), "utf8")
  );
  const connector = new ShopAppConnector();

  assert.equal(connector.id, "shop_app");
  assert.ok(connector.supportedMerchants.includes("quince"));
  assert.ok(connector.supportedMerchants.includes("vuori"));
  assert.ok(connector.supportedMerchants.includes("allbirds"));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    return {
      ok: true,
      headers: {
        get: () => "application/json",
      },
      json: async () => shopFixture,
    };
  };

  try {
    const receipts = await connector.fetchRecentReceipts({ lookbackDays: 90 });
    assert.equal(receipts.length, 2);

    // First order: Quince
    const quinceReceipt = receipts[0];
    assert.equal(quinceReceipt.merchantName, "Quince");
    assert.equal(quinceReceipt.orderId, "shop_order_1001");
    assert.equal(quinceReceipt.totalAmount, 89.40);
    assert.equal(quinceReceipt.tax, 5.40);
    assert.equal(quinceReceipt.shipping, 4.00);
    assert.equal(quinceReceipt.lineItems.length, 2);
    assert.equal(quinceReceipt.lineItems[0].name, "Mongolian Cashmere Crewneck Sweater - Heather Grey");
    assert.equal(quinceReceipt.lineItems[0].unitPrice, 60.00);
    assert.equal(quinceReceipt.rawRef, "https://www.quince.com/orders/Q-882910");

    // Second order: Vuori
    const vuoriReceipt = receipts[1];
    assert.equal(vuoriReceipt.merchantName, "Vuori");
    assert.equal(vuoriReceipt.orderId, "shop_order_1002");
    assert.equal(vuoriReceipt.totalAmount, 78.00);
    assert.equal(vuoriReceipt.lineItems[0].name, "Kore Short 7 inch - Charcoal");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WalmartConnector: parses orchestra grocery and retail orders", async () => {
  const walmartFixture = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, "walmart_orders.json"), "utf8")
  );
  const connector = new WalmartConnector();

  assert.equal(connector.id, "walmart");
  assert.ok(connector.supportedMerchants.includes("walmart"));
  assert.ok(connector.supportedMerchants.includes("walmart grocery"));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    return {
      ok: true,
      headers: {
        get: () => "application/json",
      },
      json: async () => walmartFixture,
    };
  };

  try {
    const receipts = await connector.fetchRecentReceipts({ lookbackDays: 90 });
    assert.equal(receipts.length, 1);

    const receipt = receipts[0];
    assert.equal(receipt.merchantName, "Walmart");
    assert.equal(receipt.orderId, "WM-2026-991823");
    assert.equal(receipt.totalAmount, 54.75);
    assert.equal(receipt.tax, 4.25);
    assert.equal(receipt.lineItems.length, 2);
    assert.equal(receipt.lineItems[0].name, "Great Value Purified Drinking Water, 16.9 fl oz, 40 Count");
    assert.equal(receipt.lineItems[0].quantity, 2);
    assert.equal(receipt.lineItems[0].unitPrice, 5.98);
    assert.ok(receipt.lineItems[0].itemUrl.includes("/ip/Great-Value-Purified-Drinking-Water/123456"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("CostcoConnector: declares correct wholesale metadata and keywords", () => {
  const connector = new CostcoConnector();
  assert.equal(connector.id, "costco");
  assert.equal(connector.displayName, "Costco Wholesale");
  assert.ok(connector.supportedMerchants.includes("costco"));
  assert.ok(connector.supportedMerchants.includes("costco whse"));
  assert.ok(connector.requiredOrigins.includes("*://*.costco.com/*"));
});

test("ConnectorRegistry: manages registration, active state, and merchant aggregation", async () => {
  // Mock chrome storage
  const mockStorage = { enabled_connectors: ["amazon", "target"] };
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: mockStorage[key] }),
        set: async (obj) => Object.assign(mockStorage, obj),
      },
    },
  };

  const registry = new ConnectorRegistry();

  // Amazon and Target are enabled
  const initialIds = await registry.getEnabledConnectorIds();
  assert.deepEqual(initialIds, ["amazon", "target"]);

  const activeConnectors = await registry.getActiveConnectors();
  const activeIds = activeConnectors.map((c) => c.id);
  assert.deepEqual(activeIds, ["amazon", "target"]);

  // Merchant patterns aggregation across active connectors
  const patterns = await registry.getActiveMerchantPatterns();
  assert.ok(patterns.includes("amazon"));
  assert.ok(patterns.includes("target"));
  assert.ok(patterns.includes("target circle"));
  assert.ok(!patterns.includes("costco")); // Inactive

  // Enable Costco
  await registry.setEnabledConnectorIds(["amazon", "target", "costco"]);
  const updatedActive = await registry.getActiveConnectors();
  assert.deepEqual(
    updatedActive.map((c) => c.id),
    ["amazon", "target", "costco"]
  );

  const updatedPatterns = await registry.getActiveMerchantPatterns();
  assert.ok(updatedPatterns.includes("costco"));
});

test("ConnectorRegistry: fetchAllReceipts ingests across connectors with error isolation", async () => {
  const registry = new ConnectorRegistry();

  // Mock Target succeeding and Walmart throwing
  const mockTargetReceipt = {
    merchantName: "Target",
    orderId: "TGT-123",
    totalAmount: 25.00,
  };

  registry.connectors.get("target").fetchRecentReceipts = async () => [mockTargetReceipt];
  registry.connectors.get("walmart").fetchRecentReceipts = async () => {
    throw new Error("Network timeout on Walmart endpoint");
  };

  // Enable only target and walmart
  registry.getEnabledConnectorIds = async () => ["target", "walmart"];

  const receipts = await registry.fetchAllReceipts({ lookbackDays: 30 });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].merchantName, "Target");
  assert.equal(receipts[0].orderId, "TGT-123");
  assert.equal(registry.findConnectorForMerchant("Target T-1234")?.id, "target");
  assert.equal(registry.findConnectorForMerchant("SP * QUINCE")?.id, "shop_app");
});

test("NormalizedReceipt: generates default Amazon orderUrl when not explicitly provided", () => {
  const receipt = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "113-1234567-7654321",
    orderDate: "2026-11-10",
    totalAmount: 29.99,
  });

  assert.equal(
    receipt.orderUrl,
    "https://www.amazon.com/gp/your-account/order-details?orderID=113-1234567-7654321"
  );
});

test("Matcher: prevents cross-retailer false matches, credit-as-debit bugs, and supports 4-way splits", () => {
  const targetOrder = new NormalizedReceipt({
    sourcePlatform: "target",
    merchantName: "Target",
    orderId: "TGT-001",
    orderDate: "2026-11-10",
    totalAmount: 35.00,
    paymentMethod: { cardBrand: "Visa", last4: "4242" },
    lineItems: [new NormalizedItem({ name: "Target Dish Soap", unitPrice: 35.00, inferredCategory: "Home Supplies" })],
  });

  const amazonSplitOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "111-4444444-4444444",
    orderDate: "2026-11-10",
    totalAmount: 100.00,
    lineItems: [new NormalizedItem({ name: "4-Box Amazon Order", unitPrice: 100.00 })],
  });

  // 1. An Amazon charge of $35.00 and a Target refund credit of +$35.00 MUST NOT match the $35.00 Target purchase
  const amazonTxSameAmt = new Transaction({
    id: "tx-amz-35",
    date: "2026-11-11",
    amount: -35.00,
    merchant: "Amazon.com",
    description: "AMZN Mktp US",
  });
  const targetCreditSameAmt = new Transaction({
    id: "tx-tgt-credit",
    date: "2026-11-11",
    amount: 35.00, // Positive credit inflow
    merchant: "Target",
    description: "Target T-1234",
  });
  // Actual Target debit on the matching Visa 4242 card
  const targetDebitCorrect = new Transaction({
    id: "tx-tgt-debit",
    date: "2026-11-11",
    amount: -35.00,
    merchant: "Target",
    description: "Target T-1234",
    accountName: "Chase Visa ...4242",
  });

  // 4 separate Amazon shipment charges summing to $100.00
  const splitTxs = [
    new Transaction({ id: "tx-s1", date: "2026-11-11", amount: -40.00, merchant: "Amazon" }),
    new Transaction({ id: "tx-s2", date: "2026-11-12", amount: -30.00, merchant: "Amazon" }),
    new Transaction({ id: "tx-s3", date: "2026-11-12", amount: -20.00, merchant: "Amazon" }),
    new Transaction({ id: "tx-s4", date: "2026-11-13", amount: -10.00, merchant: "Amazon" }),
  ];

  const allTxs = [amazonTxSameAmt, targetCreditSameAmt, targetDebitCorrect, ...splitTxs];

  const tier1 = matchDirect([targetOrder, amazonSplitOrder], allTxs, 0.01, 14);
  assert.equal(tier1.matches.length, 1);
  assert.equal(tier1.matches[0].order.orderId, "TGT-001");
  assert.equal(tier1.matches[0].transactions[0].id, "tx-tgt-debit");
  assert.equal(tier1.matches[0].categoryId, "Home Supplies");

  const tier2 = matchSplitShipments(
    [targetOrder, amazonSplitOrder],
    allTxs,
    tier1.matchedOrderIds,
    tier1.matchedTxIds,
    0.01,
    28
  );
  assert.equal(tier2.matches.length, 1);
  assert.equal(tier2.matches[0].order.orderId, "111-4444444-4444444");
  assert.equal(tier2.matches[0].transactions.length, 4);

  const tier3 = matchRefunds(
    [targetOrder],
    allTxs,
    tier2.matchedOrderIds,
    tier2.matchedTxIds,
    0.01
  );
  assert.equal(tier3.matches.length, 1);
  assert.equal(tier3.matches[0].transactions[0].id, "tx-tgt-credit");
});

test("MonarchClient: resolves category names to UUIDs and executes SetTransactionTags on update and restore", async () => {
  const client = new MonarchClient("mock-token-12345678901234567890");
  const executedCalls = [];

  client._gql = async (query, variables) => {
    executedCalls.push({ query, variables });
    if (query.includes("GetCategories")) {
      return {
        categories: [
          { id: "uuid-groceries-111", name: "Groceries" },
          { id: "uuid-shopping-222", name: "Shopping" },
        ],
      };
    }
    if (query.includes("GetHouseholdTransactionTags")) {
      return {
        householdTransactionTags: [
          { id: "tag-uuid-sync", name: "Retail Sync" },
          { id: "tag-uuid-direct", name: "Direct Match" },
          { id: "tag-uuid-user", name: "Tax Deductible" },
        ],
      };
    }
    if (query.includes("UpdateTransaction(")) {
      return { updateTransaction: { transaction: { id: variables.input.id } } };
    }
    if (query.includes("SetTransactionTags(")) {
      return { setTransactionTags: { transaction: { id: variables.input.transactionId } } };
    }
    return {};
  };

  // Passing human-readable categoryName "Groceries" into categoryId parameter
  await client.updateTransaction({
    transactionId: "tx-999",
    categoryId: "Groceries",
    notes: "1 x Organic Coffee - $18.00",
    syncTag: "Direct Match",
    existingTags: ["Tax Deductible"],
  });

  const updateCall = executedCalls.find(c => c.query.includes("UpdateTransaction("));
  assert.ok(updateCall);
  assert.equal(updateCall.variables.input.categoryId, "uuid-groceries-111");

  const setTagsCall = executedCalls.find(c => c.query.includes("SetTransactionTags("));
  assert.ok(setTagsCall);
  assert.equal(setTagsCall.variables.input.transactionId, "tx-999");
  assert.deepEqual(
    setTagsCall.variables.input.tagIds.sort(),
    ["tag-uuid-direct", "tag-uuid-sync", "tag-uuid-user"].sort()
  );

  // Now test restoreTransaction restores previous tags
  executedCalls.length = 0;
  await client.restoreTransaction({
    transactionId: "tx-999",
    categoryId: "uuid-shopping-222",
    notes: "Original note",
    previousTags: ["Tax Deductible"],
    wasSplit: false,
  });

  const restoreTagsCall = executedCalls.find(c => c.query.includes("SetTransactionTags("));
  assert.ok(restoreTagsCall);
  assert.deepEqual(restoreTagsCall.variables.input.tagIds, ["tag-uuid-user"]);
});

test("TargetConnector: ignores anonymous guest cookies when checking auth status", async () => {
  globalThis.chrome = {
    cookies: {
      getAll: async () => [{ name: "guestLocation", value: "xyz" }, { name: "guest_id", value: "123" }],
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, url: "https://www.target.com/login" });

  try {
    const connector = new TargetConnector();
    const status = await connector.checkAuthStatus();
    assert.equal(status.authenticated, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("CategoryMapper: uses word-boundary matching to avoid false substring matches", () => {
  assert.equal(mapItemToCategory("Teak Cutting Board"), "Shopping");
  assert.equal(mapItemToCategory("Carpet Cleaner Spray"), "Home Supplies");
  assert.equal(mapItemToCategory("Organic Green Tea"), "Groceries");
});

test("buildSplitsForOrder: balances penny rounding with integer cents and resolves fallback categories", () => {
  const order = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "111-1111111-1111111",
    orderDate: "2026-11-15",
    totalAmount: 0.03,
    lineItems: [
      new NormalizedItem({ name: "Teak Item A", unitPrice: 0.01 }),
      new NormalizedItem({ name: "Coffee Sample B", unitPrice: 0.01 }),
      new NormalizedItem({ name: "USB Cable C", unitPrice: 0.01 }),
    ],
  });
  const tx = new Transaction({
    id: "tx-cents",
    date: "2026-11-16",
    amount: -0.02, // Discounted down to $0.02 across 3 items
    merchant: "Amazon",
    categoryId: "uuid-shopping",
  });
  const categories = [
    { id: "uuid-shopping", name: "Shopping" },
    { id: "uuid-groceries", name: "Groceries" },
    { id: "uuid-electronics", name: "Electronics" },
  ];

  const splits = buildSplitsForOrder(order, tx, categories, "uuid-shopping");
  const total = splits.reduce((acc, s) => acc + s.amount, 0);
  assert.equal(Math.round(total * 100), -2);
  assert.ok(splits.every(s => s.amount < 0));
  assert.ok(splits.every(s => Boolean(s.categoryId)));
  assert.equal(findMatchingCategory(categories, "Electronics & Software")?.id, "uuid-electronics");
});

test("MonarchClient: paginates untagged transactions, skips pending, and throws on mutation payload errors", async () => {
  const client = new MonarchClient("mock-token-12345678901234567890");
  let pageRequests = 0;

  client._gql = async (query, variables) => {
    if (query.includes("GetRetailTransactions")) {
      pageRequests++;
      if (variables.offset === 0) {
        return {
          allTransactions: {
            totalCount: 2,
            results: [
              { id: "tx-p1", date: "2026-11-10", amount: -10.0, pending: true, merchant: { name: "Amazon" }, tags: [] },
            ],
          },
        };
      }
      return {
        allTransactions: {
          totalCount: 2,
          results: [
            { id: "tx-p2", date: "2026-11-09", amount: -15.0, pending: false, merchant: { name: "Amazon" }, tags: [] },
          ],
        },
      };
    }
    if (query.includes("UpdateTransaction(")) {
      return {
        updateTransaction: {
          transaction: null,
          errors: [{ field: "categoryId", messages: ["Invalid category"] }],
        },
      };
    }
    return {};
  };

  const txs = await client.fetchUntaggedRetailTransactions({
    daysBack: 30,
    merchantPatterns: ["amazon"],
  });
  assert.equal(pageRequests, 2);
  assert.equal(txs.length, 1);
  assert.equal(txs[0].id, "tx-p2");

  await assert.rejects(
    () => client.updateTransaction({ transactionId: "tx-p2", notes: "test" }),
    /updateTransaction failed: categoryId: Invalid category/
  );
});



