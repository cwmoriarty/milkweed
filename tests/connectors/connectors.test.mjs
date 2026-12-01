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
  matchDeliveryTips,
  matchRefunds,
  findClosestCandidates,
  buildSplitsForOrder,
  findMatchingCategory,
} from "../../extension/src/engine/matcher.js";
import { mapItemToCategory } from "../../extension/src/engine/categoryMapper.js";
import { MonarchClient } from "../../extension/src/clients/monarchClient.js";
import { parseLightweightHtml } from "../../extension/src/utils/htmlParser.js";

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
  assert.equal(updateCall.variables.input.category, "uuid-groceries-111");
  assert.equal("categoryId" in updateCall.variables.input, false);
  assert.ok(updateCall.query.includes("fieldErrors"));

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
  assert.ok(splits.every(s => s.merchantName === "Amazon"));
  assert.equal(findMatchingCategory(categories, "Electronics & Software")?.id, "uuid-electronics");
});

test("MonarchClient: paginates untagged transactions via results(limit, offset), skips pending, and throws on PayloadError", async () => {
  const client = new MonarchClient("mock-token-12345678901234567890");
  let pageRequests = 0;

  client._gql = async (query, variables) => {
    if (query.includes("GetRetailTransactions")) {
      // Regression check: limit & offset MUST be on results(...), NEVER on allTransactions(...)
      assert.match(query, /allTransactions\(\s*filters:\s*\$filters\s*\)/);
      assert.match(query, /results\(\s*offset:\s*\$offset,\s*limit:\s*\$limit,\s*orderBy:\s*\$orderBy\s*\)/);
      assert.ok(variables.filters?.startDate);
      assert.ok(variables.filters?.endDate);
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
          errors: {
            message: null,
            fieldErrors: [{ field: "category", messages: ["Invalid category"] }],
          },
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
    /updateTransaction failed: category: Invalid category/
  );
});

test("parseLightweightHtml: parses scripts, classes, attributes, and :last-child in worker environments without DOMParser", () => {
  const html = `
    <div class="order-card js-order-card">
      <div class="yohtmlc-order-id"><span>Order #</span><span>114-2222222-3333333</span></div>
      <div class="order-date-invoice-item"><span>Ordered</span><span>November 20, 2026</span></div>
      <div class="yohtmlc-order-total"><span class="value">$68.45</span></div>
      <div>Gift Card Amount: -$10.00</div>
      <div class="yohtmlc-item">
        <a class="a-link-normal" href="/dp/B001">Counter Culture Coffee</a>
        <span class="yohtmlc-item-price">$28.45</span>
      </div>
      <div class="yohtmlc-item">
        <a class="a-link-normal" href="/dp/B002">Anker USB-C Charger</a>
        <span class="yohtmlc-item-price">$40.00</span>
      </div>
    </div>
    <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"ok":true}}}</script>
  `;
  const doc = parseLightweightHtml(html);
  const cards = doc.querySelectorAll(".js-order-card");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].querySelector(".yohtmlc-order-id span:last-child")?.textContent.trim(), "114-2222222-3333333");
  assert.equal(cards[0].querySelectorAll("a.a-link-normal").length, 2);
  const nextScript = doc.querySelector("script#__NEXT_DATA__");
  assert.deepEqual(JSON.parse(nextScript.textContent), { props: { pageProps: { ok: true } } });
});

test("AmazonConnector: wires fetchPaymentsFeed to resolve gift-card net charges and deterministic split swipes", async () => {
  const connector = new AmazonConnector();
  const orderDate = new Date();
  orderDate.setDate(orderDate.getDate() - 3);

  connector.client.fetchRecentOrders = async () => [
    new NormalizedReceipt({
      orderId: "114-GC-ORDER",
      orderDate,
      totalAmount: 68.45,
      lineItems: [
        new NormalizedItem({ name: "Coffee Beans", unitPrice: 28.45 }),
        new NormalizedItem({ name: "USB-C Cable", unitPrice: 40.00 }),
      ],
    }),
    new NormalizedReceipt({
      orderId: "114-SPLIT-SWIPE",
      orderDate,
      totalAmount: 95.00,
      lineItems: [
        new NormalizedItem({ name: "Kettlebell", unitPrice: 60.00 }),
        new NormalizedItem({ name: "Yoga Strap", unitPrice: 35.00 }),
      ],
    }),
  ];

  connector.client.fetchPaymentsFeed = async () => [
    // $10 gift card used -> card only charged $58.45
    { orderId: "114-GC-ORDER", amount: 58.45, isRefund: false, date: orderDate, last4: "7416", cardBrand: "Discover" },
    // 2 explicit shipment swipes on card 4242
    { orderId: "114-SPLIT-SWIPE", amount: 60.00, isRefund: false, date: orderDate, last4: "4242", cardBrand: "Visa" },
    { orderId: "114-SPLIT-SWIPE", amount: 35.00, isRefund: false, date: orderDate, last4: "4242", cardBrand: "Visa" },
  ];

  const receipts = await connector.fetchRecentReceipts({ lookbackDays: 30 });
  assert.equal(receipts.length, 2);

  const gcReceipt = receipts.find(r => r.orderId === "114-GC-ORDER");
  assert.equal(gcReceipt.netChargedAmount, 58.45);
  assert.equal(gcReceipt.giftCardAmount, 10.00);
  assert.equal(gcReceipt.paymentMethod?.last4, "7416");

  const splitReceipt = receipts.find(r => r.orderId === "114-SPLIT-SWIPE");
  assert.equal(splitReceipt.shipments.length, 2);
  assert.equal(splitReceipt.shipments[0].amount, 60.00);
  assert.equal(splitReceipt.shipments[1].amount, 35.00);
});

test("Matcher: reconciles gift-card net charges, standalone delivery tips, and learned category overrides", () => {
  const walmartOrder = new NormalizedReceipt({
    sourcePlatform: "walmart",
    merchantName: "Walmart",
    orderId: "WM-TIP-100",
    orderDate: "2026-11-20",
    totalAmount: 75.00,
    giftCardAmount: 15.00,
    tip: 7.00,
    lineItems: [
      new NormalizedItem({ name: "Organic Spinach", unitPrice: 40.00 }),
      new NormalizedItem({ name: "Dishwasher Pods", unitPrice: 35.00 }),
    ],
  });

  const txs = [
    new Transaction({ id: "tx-wm-net", date: "2026-11-21", amount: -60.00, merchant: "Walmart" }),
    new Transaction({ id: "tx-wm-tip", date: "2026-11-22", amount: -7.00, merchant: "Walmart Grocery" }),
  ];

  const learnedRules = { "mystery gadget x99": "Electronics & Software" };
  assert.equal(mapItemToCategory("Mystery Gadget X99", learnedRules), "Electronics & Software");
  assert.equal(mapItemToCategory("Ibuprofen Tablets 200mg"), "Healthcare & Medical");
  assert.equal(mapItemToCategory("Huggies Baby Wipes"), "Kids & Baby");

  const tier1 = matchDirect([walmartOrder], txs, 0.01, 14, learnedRules);
  assert.equal(tier1.matches.length, 1);
  assert.equal(tier1.matches[0].transactions[0].id, "tx-wm-net");
  assert.ok(tier1.matches[0].notes.includes("Gift card / rewards applied: -$15.00"));

  const tierTip = matchDeliveryTips(
    [walmartOrder],
    txs,
    tier1.matchedOrderIds,
    tier1.matchedTxIds,
    0.01,
    tier1.tipConsumedOrderIds,
    learnedRules
  );
  assert.equal(tierTip.matches.length, 1);
  assert.equal(tierTip.matches[0].tier, "Delivery Tip");
  assert.equal(tierTip.matches[0].transactions[0].id, "tx-wm-tip");
  assert.ok(tierTip.matches[0].notes.includes("Delivery Tip for Walmart Order #WM-TIP-100 - $7.00"));
});

test("MonarchClient.autoDetectToken: detects token from active app.monarchmoney.com tab via READ_MONARCH_TOKEN", async () => {
  const savedStorage = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: savedStorage[key] }),
        set: async obj => Object.assign(savedStorage, obj),
      },
    },
    tabs: {
      query: async () => [{ id: 42 }],
      sendMessage: async (tabId, msg) => {
        assert.equal(tabId, 42);
        assert.equal(msg.type, "READ_MONARCH_TOKEN");
        return { token: "live_localstorage_monarch_token_abcdef123456" };
      },
    },
  };

  const client = new MonarchClient();
  const detected = await client.autoDetectToken();
  assert.equal(detected, "live_localstorage_monarch_token_abcdef123456");
  assert.equal(savedStorage.monarch_token, "live_localstorage_monarch_token_abcdef123456");
});

test("MonarchClient: retries transient 503s, falls back across query variants and live __type introspection on 400, and pinpoints failing GraphQL lines", async () => {
  const savedStorage = {};
  const proxyCalls = [];
  let transientCount = 0;

  globalThis.chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: savedStorage[key] }),
        set: async obj => Object.assign(savedStorage, obj),
        remove: async key => { delete savedStorage[key]; },
      },
    },
    cookies: {
      getAll: async () => [{ name: "csrftoken", value: "csrf1234567890123456789012345678", domain: ".monarch.com" }],
    },
    tabs: {
      query: async () => [{ id: 68 }],
      sendMessage: async (_tabId, msg) => {
        if (msg.type === "READ_MONARCH_TOKEN") return { token: null };
        if (msg.type === "MONARCH_GQL_PROXY") {
          proxyCalls.push(msg);
          assert.ok(msg.operationName, "Every GraphQL proxy call must include operationName");

          // Simulate one transient 503 on first call to verify transport retry
          if (transientCount === 0) {
            transientCount++;
            return { ok: false, status: 503, statusText: "Service Unavailable", text: "upstream overload", origin: "https://app.monarch.com", hadCsrf: true };
          }

          // Simulate primary & minimal variants failing with 400, then __type introspection succeeding and custom schema query succeeding!
          if (msg.operationName === "IntrospectMonarchSchema") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              origin: "https://app.monarch.com",
              hadCsrf: true,
              text: JSON.stringify({
                data: {
                  queryType: {
                    fields: [
                      {
                        name: "allTransactions",
                        args: [{ name: "filters", type: { name: "TransactionFilterInput", kind: "INPUT_OBJECT", ofType: null } }],
                      },
                    ],
                  },
                  allTxConn: {
                    fields: [
                      { name: "totalCount", args: [] },
                      {
                        name: "results",
                        args: [
                          { name: "limit", type: { name: "Int", kind: "SCALAR", ofType: null } },
                          { name: "offset", type: { name: "Int", kind: "SCALAR", ofType: null } },
                        ],
                      },
                    ],
                  },
                  txType: {
                    fields: [
                      { name: "id" },
                      { name: "amount" },
                      { name: "date" },
                      { name: "pending" },
                      { name: "isSplitTransaction" },
                      { name: "notes" },
                      { name: "plaidName" },
                      { name: "merchant" },
                      { name: "category" },
                      { name: "account" },
                      { name: "tags" },
                    ],
                  },
                  filterInput: {
                    inputFields: [{ name: "startDate" }, { name: "endDate" }],
                  },
                },
              }),
            };
          }

          if (msg.operationName === "GetTransactionsDynamic") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              origin: "https://app.monarch.com",
              hadCsrf: true,
              text: JSON.stringify({
                data: {
                  allTransactions: {
                    totalCount: 1,
                    results: [
                      {
                        id: "tx-dyn-1",
                        amount: -42.5,
                        date: "2026-11-28",
                        pending: false,
                        isSplitTransaction: false,
                        notes: "",
                        plaidName: "AMZN Mktp US",
                        merchant: { name: "Amazon" },
                        category: { id: "cat-1", name: "Shopping" },
                        account: { displayName: "Visa" },
                        tags: [],
                      },
                    ],
                  },
                },
              }),
            };
          }

          // Otherwise simulate 400 with GraphQL locations
          return {
            ok: false,
            status: 400,
            statusText: "Bad Request",
            origin: "https://app.monarch.com",
            hadCsrf: true,
            text: JSON.stringify({
              errors: [{ message: "Something went wrong while processing: None", locations: [{ line: 3, column: 5 }] }],
            }),
          };
        }
        return null;
      },
    },
  };

  const client = new MonarchClient();
  const txs = await client.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"] });
  assert.equal(txs.length, 1);
  assert.equal(txs[0].id, "tx-dyn-1");
  assert.ok(proxyCalls.some(c => c.operationName === "IntrospectMonarchSchema"));
  assert.ok(proxyCalls.some(c => c.operationName === "GetTransactionsDynamic"));
});

test("findClosestCandidates: surfaces closest near-match receipts and 0-receipt orphan charges with Monarch/store links", () => {
  const order = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "114-9999999-8888888",
    orderDate: "2026-11-20",
    totalAmount: 50.00,
    lineItems: [new NormalizedItem({ name: "Chemex Paper Filters", unitPrice: 50.00 })],
  });

  const nearTx = new Transaction({
    id: "tx-near-1",
    date: "2026-11-22",
    amount: -52.45, // $2.45 off (e.g. post-order adjustment)
    merchant: "Amazon.com",
    accountName: "Visa ...1234",
  });

  const orphanTargetTx = new Transaction({
    id: "tx-orphan-target",
    date: "2026-11-23",
    amount: -31.10,
    merchant: "Target",
  });

  const { nearMatches, orphanCharges } = findClosestCandidates([order], [nearTx, orphanTargetTx]);
  assert.equal(nearMatches.length, 1);
  assert.equal(nearMatches[0].tier, "Near Match");
  assert.equal(nearMatches[0].order.orderId, "114-9999999-8888888");
  assert.match(nearMatches[0].reason, /Δ \+\$2\.45/);

  assert.equal(orphanCharges.length, 1);
  assert.equal(orphanCharges[0].id, "tx-orphan-target");
  assert.ok(orphanCharges[0].monarchUrl.includes("tx-orphan-target"));
  assert.equal(orphanCharges[0].storeUrl, "https://www.target.com/orders");
  assert.match(orphanCharges[0].reason, /0 Target Orders receipts loaded/);
});

test("AmazonConnector: falls back to AMAZON_FETCH_PROXY when Safari strips SameSite=Lax cookies on extension fetch", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    url: "https://www.amazon.com/ap/signin",
    text: async () => '<form name="signIn"></form>',
  });

  const orderHtml = `
    <div class="order-card js-order-card">
      <div class="yohtmlc-order-id"><span>Order #</span><span>112-7654321-0000001</span></div>
      <div class="order-date-invoice-item"><span>Ordered</span><span>November 25, 2026</span></div>
      <div class="yohtmlc-order-total"><span class="value">$29.99</span></div>
      <div class="yohtmlc-item">
        <a class="a-link-normal" href="/dp/B009">Aeropress Go Travel Coffee Press</a>
        <span class="yohtmlc-item-price">$29.99</span>
      </div>
    </div>
  `;

  globalThis.chrome = {
    storage: { local: { set: async () => {} } },
    tabs: {
      query: async () => [{ id: 77 }],
      sendMessage: async (_tabId, msg) => {
        if (msg.type === "AMAZON_FETCH_PROXY") {
          if (msg.url.includes("startIndex=0") && msg.url.includes("year-2026")) {
            return { ok: true, status: 200, redirectedToSignin: false, html: orderHtml };
          }
          return { ok: true, status: 200, redirectedToSignin: false, html: "<div></div>" };
        }
        return null;
      },
    },
  };

  try {
    const connector = new AmazonConnector();
    const receipts = await connector.fetchRecentReceipts({ lookbackDays: 30 });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].orderId, "112-7654321-0000001");
    assert.equal(receipts[0].totalAmount, 29.99);
  } finally {
    globalThis.fetch = originalFetch;
  }
});





