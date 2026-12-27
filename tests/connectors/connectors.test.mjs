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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, "../fixtures");
const daysAgoIso = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

// Restore globals that tests stub (chrome/browser/fetch) so tests cannot leak into each other.
const ORIGINAL_GLOBALS = { chrome: globalThis.chrome, browser: globalThis.browser, fetch: globalThis.fetch };
afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_GLOBALS)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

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
  targetFixture.orders.forEach((o, i) => {
    o.placed_date = daysAgoIso(5 + i);
  });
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
  shopFixture.orders.forEach((o, i) => {
    o.created_at = daysAgoIso(5 + i * 3);
  });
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
  walmartFixture.orders.forEach((o, i) => {
    o.orderDate = daysAgoIso(6 + i * 2);
  });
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
  assert.ok(connector.requiredOrigins.includes("https://www.costco.com/*"));
  assert.ok(connector.requiredOrigins.includes("https://ecom-api.costco.com/*"));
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
    orderId: "#113-1234567-7654321",
    orderDate: "2026-11-10",
    totalAmount: 29.99,
  });

  assert.equal(receipt.orderId, "113-1234567-7654321");
  assert.equal(
    receipt.orderUrl,
    "https://www.amazon.com/your-orders/order-details?orderID=113-1234567-7654321"
  );

  // Digital D01-* orders link to Amazon's digital order summary route (including self-healing cached legacy links)
  const digitalReceipt = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "D01-9876543-1234567",
    orderDate: "2026-11-12",
    totalAmount: 4.99,
    orderUrl: "https://www.amazon.com/gp/your-account/order-details?orderID=D01-9876543-1234567",
  });
  assert.equal(
    digitalReceipt.orderUrl,
    "https://www.amazon.com/gp/digital/your-account/order-summary.html?orderID=D01-9876543-1234567"
  );

  // Scraped special routes (e.g. Whole Foods / Amazon Fresh /uff/ order-details) are preserved
  const freshReceipt = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Whole Foods",
    orderId: "114-5555555-6666666",
    orderDate: "2026-11-14",
    totalAmount: 64.12,
    orderUrl: "https://www.amazon.com/uff/your-account/order-details?orderID=114-5555555-6666666",
  });
  assert.equal(
    freshReceipt.orderUrl,
    "https://www.amazon.com/uff/your-account/order-details?orderID=114-5555555-6666666"
  );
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

test("ShopAppConnector & Monarch Retail Sync options: supports Safari Promise permissions, SHOP_APP_FETCH_PROXY, 1/3/5/10-year lookbacks, and 25c tolerance", async () => {
  const rsPageSrc = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/content/monarchRetailSyncPage.js"),
    "utf8"
  );
  assert.match(rsPageSrc, /value:\s*"365",\s*label:\s*"1 year"/);
  assert.match(rsPageSrc, /value:\s*"1095",\s*label:\s*"3 years"/);
  assert.match(rsPageSrc, /value:\s*"1825",\s*label:\s*"5 years"/);
  assert.match(rsPageSrc, /value:\s*"3650",\s*label:\s*"10 years"/);
  assert.match(rsPageSrc, /value:\s*"0\.25",\s*label:\s*"±\$0\.25"/);

  const shop = new ShopAppConnector();
  assert.ok(shop.requiredOrigins.includes("https://shop.app/*"));
  assert.ok(shop.requiredOrigins.includes("https://shop.com/*"));

  const prevBrowser = globalThis.browser;
  const originalFetch = globalThis.fetch;
  try {
    // Simulate Safari Promise-only browser.permissions API (throws if callback passed or returns Promise)
    globalThis.browser = {
      permissions: {
        request: ({ origins }) => {
          assert.ok(origins.includes("https://shop.app/*"));
          return Promise.resolve(true);
        },
        contains: () => Promise.resolve(true),
      },
      tabs: {
        query: async () => [{ id: 91 }],
        sendMessage: async (_tabId, msg) => {
          if (msg.type === "SHOP_APP_FETCH_PROXY") {
            return {
              ok: true,
              status: 200,
              text: JSON.stringify({
                orders: [
                  {
                    id: "SHP-2026-1",
                    created_at: daysAgoIso(4),
                    total_price: "48.00",
                    shop: { name: "Vuori" },
                    line_items: [{ title: "Kore Short", quantity: 1, price: "48.00" }],
                  },
                ],
              }),
            };
          }
          return null;
        },
      },
    };
    globalThis.fetch = async () => ({ ok: false, status: 401 });

    const granted = await shop.requestPermissions();
    assert.equal(granted, true);

    const receipts = await shop.fetchRecentReceipts({ lookbackDays: 365 });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].merchantName, "Vuori");
    assert.equal(receipts[0].totalAmount, 48.0);
  } finally {
    globalThis.browser = prevBrowser;
    globalThis.fetch = originalFetch;
  }
});

test("ShopAppConnector: authenticates and paginates live shop.com /web/api/orders via Safari tab proxy, and rejects UNAUTHORIZED", async () => {
  const prevBrowser = globalThis.browser;
  const origFetch = globalThis.fetch;
  const recentDate = new Date().toISOString();

  try {
    // Direct fetch stripped by Safari SameSite=Lax -> returns 401 UNAUTHORIZED
    globalThis.fetch = async () => ({
      ok: false,
      status: 401,
      json: async () => ({ deliveriesOrdersList: null, error: "UNAUTHORIZED" }),
    });

    // 1. With no open tab (and anonymous guest cookies only), must report authenticated: false
    globalThis.browser = {
      cookies: {
        getAll: async () => [
          { name: "_shop_app_essential", value: "anon" },
          { name: "_shop_app_analytics", value: "anon" },
        ],
      },
      tabs: { query: async () => [], sendMessage: async () => null },
      storage: { local: { set: async () => {} } },
    };
    const loggedOutConn = new ShopAppConnector();
    const outStatus = await loggedOutConn.checkAuthStatus();
    assert.equal(outStatus.authenticated, false);

    // 2. With an open https://shop.com/orders tab proxying POST /web/api/orders (paginated Order + Delivery nodes)
    const sentBodies = [];
    globalThis.browser = {
      tabs: {
        query: async () => [{ id: 91, url: "https://shop.com/orders" }],
        sendMessage: async (_tabId, msg) => {
          assert.equal(msg.type, "SHOP_APP_FETCH_PROXY");
          assert.equal(msg.path, "/web/api/orders");
          assert.equal(msg.url, "https://shop.com/web/api/orders");
          const body = JSON.parse(msg.body);
          sentBodies.push(body);
          if (!body.after) {
            return {
              ok: true,
              status: 200,
              origin: "https://shop.com",
              text: JSON.stringify({
                deliveriesOrdersList: {
                  nodes: [
                    {
                      __typename: "Order",
                      id: "ord-shop-1",
                      createdAt: recentDate,
                      shop: { name: "Quince" },
                      effectiveTotalPrice: { amount: "59.90", currencyCode: "USD" },
                      lineItems: { nodes: [{ title: "Organic Cotton Tee", quantity: 1 }] },
                    },
                  ],
                  pageInfo: { hasNextPage: true, endCursor: "cursor-page-2" },
                },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            origin: "https://shop.com",
            text: JSON.stringify({
              deliveriesOrdersList: {
                nodes: [
                  {
                    __typename: "Delivery",
                    id: "del-shop-2",
                    order: {
                      id: "ord-shop-2",
                      createdAt: recentDate,
                      shop: { name: "Vuori" },
                      totalPriceAfterOfferApplied: { amount: "98.00", currencyCode: "USD" },
                    },
                    deliveryLineItems: [
                      { lineItem: { title: "Ponto Performance Pant", quantity: 1 } },
                    ],
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            }),
          };
        },
      },
      storage: { local: { set: async () => {} } },
    };

    const conn = new ShopAppConnector();
    const auth = await conn.checkAuthStatus();
    assert.equal(auth.authenticated, true);

    const receipts = await conn.fetchRecentReceipts({ lookbackDays: 60 });
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].merchantName, "Quince");
    assert.equal(receipts[0].totalAmount, 59.9);
    assert.equal(receipts[0].lineItems[0].unitPrice, 59.9);
    assert.equal(receipts[0].rawRef, "https://shop.com/orders/ord-shop-1");
    assert.equal(receipts[1].merchantName, "Vuori");
    assert.equal(receipts[1].totalAmount, 98);
    assert.equal(receipts[1].lineItems[0].name, "Ponto Performance Pant");
    assert.ok(sentBodies.some(b => b.after === "cursor-page-2"), "Should paginate with `after` cursor");
  } finally {
    globalThis.browser = prevBrowser;
    globalThis.fetch = origFetch;
  }
});

test("ShopAppConnector: injects shopPayProxy.js on pre-existing shop.com/orders tab and auto-proxies when 0 tabs open in Safari", async () => {
  const prevBrowser = globalThis.browser;
  const origFetch = globalThis.fetch;
  const recentDate = new Date().toISOString();

  try {
    // Safari strips SameSite=Lax cookies on extension fetch -> 401 UNAUTHORIZED
    globalThis.fetch = async () => ({
      ok: false,
      status: 401,
      json: async () => ({ deliveriesOrdersList: null, error: "UNAUTHORIZED" }),
    });

    // Case 1: Pre-existing https://shop.com/orders tab does NOT have shopPayProxy.js loaded yet
    // (because shop.com is in optional_host_permissions, not manifest content_scripts),
    // and combined tabs.query({ url: [shop.com, shop.app] }) throws when shop.app is ungranted.
    const injectedTabs = new Set();
    const injectedFiles = [];
    globalThis.browser = {
      scripting: {
        executeScript: async ({ target, files }) => {
          injectedTabs.add(target.tabId);
          injectedFiles.push(...files);
        },
      },
      tabs: {
        query: async (q) => {
          if (Array.isArray(q?.url) && q.url.some((u) => u.includes("shop.app"))) {
            throw new Error("Missing host permission for *://shop.app/*");
          }
          return [{ id: 204, url: "https://shop.com/orders" }];
        },
        sendMessage: async (tabId, msg) => {
          if (!injectedTabs.has(tabId)) {
            throw new Error("Could not establish connection. Receiving end does not exist.");
          }
          assert.equal(msg.type, "SHOP_APP_FETCH_PROXY");
          return {
            ok: true,
            status: 200,
            origin: "https://shop.com",
            text: JSON.stringify({
              deliveriesOrdersList: {
                nodes: [
                  {
                    __typename: "Order",
                    id: "ord-live-1",
                    createdAt: recentDate,
                    displayStatus: "refunded_partially",
                    shop: { name: "Allbirds" },
                    totalPriceAfterOfferApplied: { amount: "120.00", currencyCode: "USD" },
                    effectiveTotalPrice: { amount: "80.00", currencyCode: "USD" },
                    lineItems: {
                      nodes: [
                        { id: "li-1", image: { url: "https://cdn.shopify.com/shoe.png", altText: "Tree Runner" } },
                      ],
                    },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            }),
          };
        },
      },
      storage: { local: { set: async () => {} } },
    };

    const openTabConn = new ShopAppConnector();
    const openTabAuth = await openTabConn.checkAuthStatus();
    assert.equal(openTabAuth.authenticated, true);
    assert.ok(injectedFiles.includes("src/content/shopPayProxy.js"));

    const openTabReceipts = await openTabConn.fetchRecentReceipts({ lookbackDays: 60 });
    assert.equal(openTabReceipts.length, 1);
    assert.equal(openTabReceipts[0].merchantName, "Allbirds");
    assert.equal(openTabReceipts[0].totalAmount, 120);
    assert.equal(openTabReceipts[0].refundAmount, 40);
    assert.equal(openTabReceipts[0].lineItems[0].name, "Tree Runner");

    // Case 2: 0 open Shop tabs in Safari, active _shop_app_session cookie present ->
    // checkAuthStatus detects cookie without opening a tab; fetchRecentReceipts opens & closes background helper tab
    const autoTabInjected = new Set();
    let openTabs = [];
    const createdTabs = [];
    const removedTabIds = [];
    globalThis.browser = {
      cookies: {
        getAll: async (filter) => {
          const dom = String(filter?.domain || filter?.url || "");
          if (dom.includes("shop.com")) {
            return [
              { name: "_shop_app_essential", value: "anon" },
              { name: "_shop_app_session", value: "authenticated-session-token-12345" },
            ];
          }
          return [];
        },
      },
      scripting: {
        executeScript: async ({ target, files }) => {
          if (files.includes("src/content/shopPayProxy.js")) {
            autoTabInjected.add(target.tabId);
          }
        },
      },
      tabs: {
        query: async () => [...openTabs],
        create: async ({ url, active }) => {
          const tab = { id: 505, url, active, status: "complete" };
          createdTabs.push(tab);
          openTabs.push(tab);
          return tab;
        },
        get: async (id) => openTabs.find((t) => t.id === id) || null,
        remove: async (id) => {
          removedTabIds.push(id);
          openTabs = openTabs.filter((t) => t.id !== id);
        },
        sendMessage: async (tabId, msg) => {
          if (!autoTabInjected.has(tabId)) {
            throw new Error("Could not establish connection. Receiving end does not exist.");
          }
          assert.equal(msg.type, "SHOP_APP_FETCH_PROXY");
          return {
            ok: true,
            status: 200,
            origin: "https://shop.com",
            text: JSON.stringify({
              deliveriesOrdersList: {
                nodes: [
                  {
                    __typename: "Order",
                    id: "ord-cookie-1",
                    createdAt: recentDate,
                    shop: { name: "Bombas" },
                    effectiveTotalPrice: { amount: "44.00", currencyCode: "USD" },
                    lineItems: { nodes: [{ title: "Merino Sock 4-Pack", quantity: 1 }] },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            }),
          };
        },
      },
      storage: { local: { set: async () => {} } },
    };

    const zeroTabConn = new ShopAppConnector();
    const cookieAuth = await zeroTabConn.checkAuthStatus();
    assert.equal(cookieAuth.authenticated, true);
    assert.equal(createdTabs.length, 0, "checkAuthStatus must not open a tab when session cookie is found");

    const cookieReceipts = await zeroTabConn.fetchRecentReceipts({ lookbackDays: 60 });
    assert.equal(cookieReceipts.length, 1);
    assert.equal(cookieReceipts[0].merchantName, "Bombas");
    assert.equal(createdTabs.length, 1);
    assert.equal(createdTabs[0].active, false);
    assert.deepEqual(removedTabIds, [505], "Temporary background Shop Pay proxy tab must be closed after scan");
  } finally {
    globalThis.browser = prevBrowser;
    globalThis.fetch = origFetch;
  }
});

test("TargetConnector: ingests post_orders/v1 ONLINE + Target Circle STORE receipts with x-api-key, enriches unit prices, ignores guest JWT, and proxies via background tab in Safari", async () => {
  const mkJwt = (payload) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${hdr}.${body}.sig`;
  };
  const recentIso = new Date(Date.now() - 3 * 86400_000).toISOString();
  const recentStoreDate = new Date(Date.now() - 5 * 86400_000).toISOString().slice(0, 10);

  // 1. Anonymous guest idToken (subjectType === "G") must NOT falsely report authenticated
  globalThis.browser = {
    cookies: {
      getAll: async () => [
        {
          name: "idToken",
          value: mkJwt({ subjectType: "G", exp: Math.floor(Date.now() / 1000) + 3600 }),
        },
      ],
    },
    tabs: { query: async () => [] },
  };
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    url: "https://api.target.com/post_orders/v1/orders/history",
    headers: { get: () => "application/json" },
    text: async () => '{"error":"Unauthorized"}',
    json: async () => ({ error: "Unauthorized" }),
  });

  const guestConn = new TargetConnector();
  const guestAuth = await guestConn.checkAuthStatus();
  assert.equal(guestAuth.authenticated, false, "Guest subjectType=G JWT must not count as signed in");

  // 2. Signed-in Safari session (subjectType === "R") with 0 open Target tabs and SameSite=Lax direct fetch 401
  const createdTabs = [];
  const removedTabIds = [];
  const injectedTabs = new Set();
  const proxiedUrls = [];
  let openTabs = [];

  globalThis.browser = {
    cookies: {
      getAll: async () => [
        {
          name: "idToken",
          value: mkJwt({ subjectType: "R", exp: Math.floor(Date.now() / 1000) + 3600 }),
        },
      ],
    },
    scripting: {
      executeScript: async ({ target, files }) => {
        if (files.includes("src/content/retailerProxy.js")) {
          injectedTabs.add(target.tabId);
        }
      },
    },
    tabs: {
      query: async () => [...openTabs],
      create: async ({ url, active }) => {
        const tab = { id: 707, url, active, status: "complete" };
        createdTabs.push(tab);
        openTabs.push(tab);
        return tab;
      },
      get: async (id) => openTabs.find((t) => t.id === id) || null,
      remove: async (id) => {
        removedTabIds.push(id);
        openTabs = openTabs.filter((t) => t.id !== id);
      },
      sendMessage: async (tabId, msg) => {
        if (!injectedTabs.has(tabId)) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        if (msg.type === "TARGET_SESSION_SYNC") {
          return {
            ok: true,
            apiKey: "live_cfg_target_key_0123456789abcdef0123",
            url: "https://www.target.com/orders",
          };
        }
        assert.equal(msg.type, "RETAILER_FETCH_PROXY");
        assert.equal(msg.headers?.["x-api-key"], "live_cfg_target_key_0123456789abcdef0123");
        proxiedUrls.push(msg.url);

        const u = new URL(msg.url);
        if (u.pathname === "/post_orders/v1/orders/history" && u.searchParams.get("order_purchase_type") === "ONLINE") {
          return {
            ok: true,
            status: 200,
            url: msg.url,
            contentType: "application/json",
            text: JSON.stringify({
              total_orders: 1,
              total_pages: 1,
              request: { page_number: 1, order_purchase_type: "ONLINE" },
              orders: [
                {
                  order_number: "911000047097990",
                  placed_date: recentIso,
                  summary: {
                    grand_total: "64.48",
                    total_product_price: "59.98",
                    total_tax: "4.50",
                    total_shipping_charges: "0.00",
                  },
                  packages: [
                    {
                      order_lines: [
                        {
                          order_line_id: "L1",
                          quantity: 1,
                          item: {
                            tcin: "88112233",
                            description: "Good &#38; Gather Organic Roast Coffee",
                          },
                        },
                        {
                          order_line_id: "L2",
                          quantity: 1,
                          item: {
                            tcin: "99445566",
                            description: "Up &#38; Up Paper Towels 8pk",
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          };
        }

        if (u.pathname === "/post_orders/v1/orders/history" && u.searchParams.get("order_purchase_type") === "STORE") {
          return {
            ok: true,
            status: 200,
            url: msg.url,
            contentType: "application/json",
            text: JSON.stringify({
              total_orders: 1,
              total_pages: 1,
              request: { page_number: 1, order_purchase_type: "STORE" },
              orders: [
                {
                  store_receipt_id: "2345-0199-8877-6655",
                  order_date: recentStoreDate,
                  summary: {
                    grand_total: 31.45,
                    total_product_price: 29.5,
                    total_tax: 1.95,
                  },
                  payment_transactions: [
                    {
                      guest_display_payment_type: "Target GiftCard",
                      payment_type: "GIFTCARD",
                      amount: "10.00",
                    },
                    {
                      guest_display_payment_type: "Target Circle Card",
                      payment_type: "CARD",
                      card_number: "8899",
                      amount: "21.45",
                    },
                  ],
                  packages: [
                    {
                      order_lines: [
                        {
                          order_line_id: "SL1",
                          quantity: 2,
                          item: {
                            tcin: "54321098",
                            description: "Cat &#38; Jack Kids Tee",
                            unit_price: "14.75",
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          };
        }

        if (u.pathname === "/post_orders/v1/orders/active") {
          return {
            ok: true,
            status: 200,
            url: msg.url,
            contentType: "application/json",
            text: JSON.stringify({ orders: [] }),
          };
        }

        if (u.pathname === "/post_orders/v1/orders/911000047097990") {
          return {
            ok: true,
            status: 200,
            url: msg.url,
            contentType: "application/json",
            text: JSON.stringify({
              order_number: "911000047097990",
              placed_date: recentIso,
              summary: {
                grand_total: "64.48",
                total_product_price: "59.98",
                total_tax: "4.50",
              },
              payment_transactions: [
                {
                  guest_display_payment_type: "Visa",
                  payment_type: "CARD",
                  card_number: "4242",
                  amount: "64.48",
                },
              ],
              packages: [
                {
                  order_lines: [
                    {
                      order_line_id: "L1",
                      quantity: 1,
                      item: {
                        tcin: "88112233",
                        description: "Good &#38; Gather Organic Roast Coffee",
                        unit_price: "19.99",
                      },
                    },
                    {
                      order_line_id: "L2",
                      quantity: 1,
                      item: {
                        tcin: "99445566",
                        description: "Up &#38; Up Paper Towels 8pk",
                        unit_price: "39.99",
                      },
                    },
                  ],
                },
              ],
            }),
          };
        }

        return { ok: false, status: 404, url: msg.url, text: "{}" };
      },
    },
  };

  const authedConn = new TargetConnector();
  const authRes = await authedConn.checkAuthStatus();
  assert.equal(authRes.authenticated, true);
  assert.equal(createdTabs.length, 0, "checkAuthStatus must not spawn a background tab");

  const receipts = await authedConn.fetchRecentReceipts({ lookbackDays: 30 });
  assert.equal(receipts.length, 2);
  assert.equal(createdTabs.length, 1);
  assert.equal(createdTabs[0].active, false);
  assert.deepEqual(removedTabIds, [707], "Temporary Target proxy tab must be closed after scan");

  const online = receipts.find((r) => r.orderId === "911000047097990");
  assert.ok(online);
  assert.equal(online.totalAmount, 64.48);
  assert.equal(online.subtotal, 59.98);
  assert.equal(online.tax, 4.5);
  assert.deepEqual(online.paymentMethod, { cardBrand: "Visa", last4: "4242" });
  assert.equal(online.lineItems.length, 2);
  assert.equal(online.lineItems[0].name, "Good & Gather Organic Roast Coffee");
  assert.equal(online.lineItems[0].unitPrice, 19.99);
  assert.equal(online.lineItems[1].name, "Up & Up Paper Towels 8pk");
  assert.equal(online.lineItems[1].unitPrice, 39.99);
  assert.equal(online.rawRef, "https://www.target.com/orders/911000047097990");

  const store = receipts.find((r) => r.orderId === "2345-0199-8877-6655");
  assert.ok(store);
  assert.equal(store.totalAmount, 31.45);
  assert.equal(store.giftCardAmount, 10);
  assert.equal(store.netChargedAmount, 21.45);
  assert.deepEqual(store.paymentMethod, { cardBrand: "Target Circle Card", last4: "8899" });
  assert.equal(store.lineItems.length, 1);
  assert.equal(store.lineItems[0].name, "Cat & Jack Kids Tee");
  assert.equal(store.lineItems[0].quantity, 2);
  assert.equal(store.lineItems[0].unitPrice, 14.75);
  assert.equal(store.rawRef, "https://www.target.com/orders/stores/2345-0199-8877-6655");
});

test("TargetConnector: handles raw Target `sut` JWT claim (guest sut='G' vs refreshable expired member sut='R') and retries transient 401 during AUTH_INIT refresh", async () => {
  const mkJwt = (payload) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${hdr}.${body}.sig`;
  };

  // 1. Raw Target anonymous guest JWT uses `sut: "G"` (not `subjectType`)
  globalThis.browser = {
    cookies: {
      getAll: async () => [
        {
          name: "idToken",
          value: mkJwt({ sut: "G", exp: Math.floor(Date.now() / 1000) + 3600 }),
        },
      ],
    },
    tabs: { query: async () => [] },
  };
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    url: "https://api.target.com/post_orders/v1/orders/history",
    headers: { get: () => "application/json" },
    text: async () => '{"error":"Unauthorized"}',
    json: async () => ({ error: "Unauthorized" }),
  });

  const guestConn = new TargetConnector();
  assert.equal(
    (await guestConn.checkAuthStatus()).authenticated,
    false,
    "Raw Target guest idToken with sut='G' must not report authenticated"
  );

  // 2. Signed-in user returning hours later: short-lived idToken expired (`exp` in past) with `sut: "R"`
  //    Opening background /orders tab triggers Target AUTH_INIT refresh; first proxy fetch gets 401, retry gets 200.
  let openTabs = [];
  let proxyAttempts = 0;
  const recentIso = new Date(Date.now() - 2 * 86400_000).toISOString();

  globalThis.browser = {
    cookies: {
      getAll: async () => [
        {
          name: "idToken",
          value: mkJwt({ sut: "R", exp: Math.floor(Date.now() / 1000) - 7200 }),
        },
      ],
    },
    tabs: {
      query: async () => [...openTabs],
      create: async ({ url, active }) => {
        const tab = { id: 808, url, active, status: "complete" };
        openTabs.push(tab);
        return tab;
      },
      get: async (id) => openTabs.find((t) => t.id === id) || null,
      remove: async (id) => {
        openTabs = openTabs.filter((t) => t.id !== id);
      },
      sendMessage: async (_tabId, msg) => {
        if (msg.type === "TARGET_SESSION_SYNC") {
          return { ok: true, apiKey: "ff457966e64d5e877fdbad070f276d18ecec4a01" };
        }
        if (msg.type === "RETAILER_FETCH_PROXY") {
          proxyAttempts += 1;
          if (proxyAttempts === 1) {
            return { ok: false, status: 401, url: msg.url, text: '{"error":"token_refreshing"}' };
          }
          if (msg.url.includes("order_purchase_type=ONLINE")) {
            return {
              ok: true,
              status: 200,
              url: msg.url,
              text: JSON.stringify({
                total_pages: 1,
                orders: [
                  {
                    order_number: "911000099988877",
                    placed_date: recentIso,
                    summary: { grand_total: "24.99", total_product_price: "22.99", total_tax: "2.00" },
                    packages: [
                      {
                        order_lines: [
                          {
                            order_line_id: "A1",
                            quantity: 1,
                            item: { tcin: "12345678", description: "Threshold Bath Towel", unit_price: "22.99" },
                          },
                        ],
                      },
                    ],
                  },
                ],
              }),
            };
          }
          return { ok: true, status: 200, url: msg.url, text: JSON.stringify({ total_pages: 0, orders: [] }) };
        }
        return null;
      },
    },
  };

  const refreshConn = new TargetConnector();
  assert.equal(
    (await refreshConn.checkAuthStatus()).authenticated,
    true,
    "Refreshable member idToken (sut='R') should report authenticated"
  );
  const receipts = await refreshConn.fetchRecentReceipts({ lookbackDays: 30 });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].orderId, "911000099988877");
  assert.equal(openTabs.length, 0, "Helper tab cleaned up after refresh scan");
});

test("ShopAppConnector: paginates well past 99 orders on 1-year (365d) and multi-year lookbacks, merges cross-page split deliveries, ignores single old pinned active delivery, and includes archived orders", async () => {
  // Build 235 active/past unique orders within the last 300 days + 1 old pinned active order (500d ago) on page 1
  const allNodes = [];
  const pinnedOldIso = new Date(Date.now() - 500 * 86400_000).toISOString();
  allNodes.push({
    __typename: "Delivery",
    id: "del-pinned-old",
    deliveryLineItems: [{ lineItem: { id: "li-old", title: "Old Pinned Preorder", quantity: 1 } }],
    order: {
      id: "ord-pinned-old",
      createdAt: pinnedOldIso,
      shop: { name: "Kickstarter Shop" },
      effectiveTotalPrice: { amount: "59.00", currencyCode: "USD" },
    },
  });

  // 8 regular orders on page 1 (indices 1..8)
  for (let i = 1; i <= 8; i++) {
    const iso = new Date(Date.now() - i * 86400_000).toISOString();
    allNodes.push({
      __typename: "Order",
      id: `ord-bulk-${i}`,
      createdAt: iso,
      shop: { name: "Vuori" },
      effectiveTotalPrice: { amount: `${20 + (i % 50)}.00`, currencyCode: "USD" },
      lineItems: { nodes: [{ id: `li-${i}`, title: `Vuori Item ${i}`, quantity: 1 }] },
    });
  }

  // Cross-page split delivery straddling end of page 1 (index 9) and start of page 2 (index 10)
  const splitIso = new Date(Date.now() - 10 * 86400_000).toISOString();
  const sharedSplitOrder = {
    id: "ord-split-cross-page",
    createdAt: splitIso,
    shop: { name: "Quince" },
    effectiveTotalPrice: { amount: "148.00", currencyCode: "USD" },
  };
  allNodes.push({
    __typename: "Delivery",
    id: "del-split-part-1",
    deliveryLineItems: [{ lineItem: { id: "li-split-a", title: "Cashmere Sweater", quantity: 1 } }],
    order: sharedSplitOrder,
  });
  allNodes.push({
    __typename: "Delivery",
    id: "del-split-part-2",
    deliveryLineItems: [{ lineItem: { id: "li-split-b", title: "Linen Pants", quantity: 1 } }],
    order: sharedSplitOrder,
  });

  // Remaining 226 unique orders within 300 days (bringing recent `status: "all"` orders to 8 + 1 + 226 = 235)
  for (let i = 9; i <= 234; i++) {
    const daysAgo = 11 + Math.floor((i * 280) / 235);
    const iso = new Date(Date.now() - daysAgo * 86400_000).toISOString();
    allNodes.push({
      __typename: "Order",
      id: `ord-bulk-${i}`,
      createdAt: iso,
      shop: { name: "Brooklinen" },
      effectiveTotalPrice: { amount: `${35 + (i % 40)}.00`, currencyCode: "USD" },
      lineItems: { nodes: [{ id: `li-${i}`, title: `Sheet Set ${i}`, quantity: 1 }] },
    });
  }

  // Trailing page of orders older than 365 days so cutoff terminates pagination cleanly
  for (let k = 1; k <= 10; k++) {
    const oldIso = new Date(Date.now() - (400 + k) * 86400_000).toISOString();
    allNodes.push({
      __typename: "Order",
      id: `ord-ancient-${k}`,
      createdAt: oldIso,
      shop: { name: "Old Brand" },
      effectiveTotalPrice: { amount: "15.00", currencyCode: "USD" },
      lineItems: { nodes: [{ id: `li-anc-${k}`, title: "Old Item", quantity: 1 }] },
    });
  }

  // 5 recent archived orders under `status: "archived"`
  const archivedNodes = [];
  for (let a = 1; a <= 5; a++) {
    const iso = new Date(Date.now() - (20 + a) * 86400_000).toISOString();
    archivedNodes.push({
      __typename: "Order",
      id: `ord-archived-${a}`,
      createdAt: iso,
      shop: { name: "Oura" },
      effectiveTotalPrice: { amount: "299.00", currencyCode: "USD" },
      lineItems: { nodes: [{ id: `li-arch-${a}`, title: `Archived Ring ${a}`, quantity: 1 }] },
    });
  }

  const pageSize = 10;
  globalThis.browser = { tabs: { query: async () => [] } };
  globalThis.fetch = async (url, opts) => {
    assert.ok(String(url).endsWith("/web/api/orders"));
    const body = JSON.parse(opts.body || "{}");
    const stream = body.status === "archived" ? archivedNodes : allNodes;
    const offset = body.after ? parseInt(String(body.after).replace("cur_", ""), 10) : 0;
    const slice = stream.slice(offset, offset + pageSize);
    const nextOffset = offset + slice.length;
    const hasNextPage = nextOffset < stream.length;
    return {
      ok: true,
      status: 200,
      url: "https://shop.com/web/api/orders",
      headers: { get: () => "application/json" },
      json: async () => ({
        deliveriesOrdersList: {
          nodes: slice,
          pageInfo: {
            hasNextPage,
            endCursor: hasNextPage ? `cur_${nextOffset}` : null,
          },
        },
      }),
    };
  };

  const conn = new ShopAppConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 365 });

  // Expect all 235 recent `all` orders + 5 recent `archived` orders = 240 total (excluding >365d orders)
  assert.equal(receipts.length, 240);

  const crossPageOrder = receipts.find((r) => r.orderId === "ord-split-cross-page");
  assert.ok(crossPageOrder, "Cross-page split delivery order must be present");
  assert.deepEqual(
    crossPageOrder.lineItems.map((it) => it.name),
    ["Cashmere Sweater", "Linen Pants"],
    "Deliveries spanning a page boundary must merge all line items into one receipt"
  );

  assert.ok(
    receipts.some((r) => r.orderId === "ord-archived-1"),
    "Archived Shop Pay orders within lookback window must be included"
  );
  assert.ok(
    !receipts.some((r) => r.orderId === "ord-pinned-old"),
    "Pinned order older than 365d cutoff must still be filtered out of final receipts"
  );
});

test("CostcoConnector: parses Danvers warehouse coupon discounts (/sku 5.00-), bottle deposits (EE/sku), register voids, returns, multi-year older chunks, and 0-tab Safari auto-proxy", async () => {
  // Dates relative to today so test remains deterministic regardless of wall-clock date:
  // - 390 days ago (~13 months ago, matching the user's 11/15/2025 Danvers receipt on a 3-year scan)
  // - 780 days ago (~26 months ago, multi-year older chunk)
  // - 45 days ago (recent refund receipt + multi-page online orders)
  const fmtSlash = (d) =>
    `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`;
  const fmtIso = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  const danversDate = new Date(Date.now() - 390 * 86400_000);
  const older2YrDate = new Date(Date.now() - 780 * 86400_000);
  const refundDate = new Date(Date.now() - 45 * 86400_000);
  const onlineDate1 = new Date(Date.now() - 25 * 86400_000);
  const onlineDate2 = new Date(Date.now() - 210 * 86400_000);

  let openTabs = [];
  const createdTabs = [];
  const removedTabIds = [];
  const injectedTabs = new Set();

  // Direct extension-origin fetch gets 403 from Akamai WAF -> must use tab proxy
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    url: "https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql",
    headers: { get: () => "text/html" },
    text: async () => "Access Denied",
    json: async () => ({}),
  });

  globalThis.browser = {
    cookies: {
      getAll: async () => [
        { name: "WC_PERSISTENT", value: "authenticated-wcs-session-cookie-value" },
        { name: "C_WCS_CLIENT_ID", value: "49007120-costco-client" },
      ],
    },
    scripting: {
      executeScript: async ({ target, files }) => {
        if (files.includes("src/content/retailerProxy.js")) {
          injectedTabs.add(target.tabId);
        }
      },
    },
    tabs: {
      query: async () => [...openTabs],
      create: async ({ url, active }) => {
        const tab = { id: 909, url, active, status: "complete" };
        createdTabs.push(tab);
        openTabs.push(tab);
        return tab;
      },
      get: async (id) => openTabs.find((t) => t.id === id) || null,
      remove: async (id) => {
        removedTabIds.push(id);
        openTabs = openTabs.filter((t) => t.id !== id);
      },
      sendMessage: async (tabId, msg) => {
        if (!injectedTabs.has(tabId)) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        if (msg.type === "COSTCO_SESSION_SYNC") {
          return {
            ok: true,
            idToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMTE4ODY3NjQyODQiLCJleHAiOjQxMDI0NDQ4MDB9.sig",
            clientID: "49007120-costco-client",
            warehouseNumber: "301",
          };
        }
        if (msg.type === "RETAILER_FETCH_PROXY") {
          assert.equal(msg.headers["costco-x-wcs-clientid"], "49007120-costco-client");
          const body = JSON.parse(msg.body || "{}");
          const q = String(body.query || "");
          const vars = body.variables || {};

          if (q.includes("receiptsWithCounts")) {
            // Parse slash dates MM/DD/YYYY
            const [sm, sd, sy] = String(vars.startDate).split("/").map(Number);
            const [em, ed, ey] = String(vars.endDate).split("/").map(Number);
            const wStart = new Date(sy, sm - 1, sd, 0, 0, 0);
            const wEnd = new Date(ey, em - 1, ed, 23, 59, 59);
            const inWin = (d) => d >= wStart && d <= wEnd;

            const receipts = [];
            if (inWin(danversDate)) {
              receipts.push({
                warehouseName: "DANVERS",
                warehouseNumber: 301,
                receiptType: "In-Warehouse",
                documentType: "CostcoReceipt",
                transactionBarcode: "21030100303122511151643",
                // Exact UI/API date format with `- 04:43pm` to verify Safari-safe date parser!
                transactionDateTime: `${fmtSlash(danversDate)} - 04:43pm`,
                total: 121.37,
                subTotal: 116.37,
                taxes: 5.0,
                itemArray: [
                  { itemNumber: "1857160", itemDescription01: "KS BEEF STKS", unit: 1, amount: 12.99 },
                  { itemNumber: "1984559", itemDescription01: "RXBAR BITES", unit: 1, amount: 17.99 },
                  { itemNumber: "1863139", itemDescription01: "CRANBRY FIZZ", unit: 1, amount: 19.99 },
                  { itemNumber: "364446", itemDescription01: "/1863139", unit: 0, amount: "5.00-" },
                  {
                    itemNumber: "1759",
                    itemDescription01: "MA BOTTLE DEPST",
                    itemDescription02: "EE/1863139",
                    unit: 1,
                    amount: 0.75,
                  },
                  // Double-scan + cashier void (`unit: -1, amount: -13.39`) leaving 1 net PIRATE 40CT
                  { itemNumber: "1331206", itemDescription01: "PIRATE 40CT", unit: 1, amount: 13.39 },
                  { itemNumber: "1331206", itemDescription01: "PIRATE 40CT", unit: 1, amount: 13.39 },
                  { itemNumber: "1331206", itemDescription01: "PIRATE 40CT", unit: -1, amount: -13.39 },
                  { itemNumber: "1937131", itemDescription01: "TANDYPROTEIN", unit: 1, amount: 13.99 },
                  { itemNumber: "1557588", itemDescription01: "MANGO NECTAR", unit: 1, amount: 12.99 },
                  { itemNumber: "512515", itemDescription01: "ORG STRAWBRY", unit: 1, amount: 14.99 },
                  { itemNumber: "9440", itemDescription01: "COCONUT MILK", unit: 1, amount: 10.29 },
                  { itemNumber: "57554", itemDescription01: "BLUEBERRIES", unit: 1, amount: 6.49 },
                  { itemNumber: "367020", itemDescription01: "/ 57554", unit: -1, amount: -1.5 },
                ],
                tenderArray: [
                  { tenderDescription: "Costco Shop Card", amountTender: 20.0 },
                  {
                    tenderDescription: "COSTCO ANYWHERE VISA",
                    amountTender: 101.37,
                    displayAccountNumber: "XXXXXXXXXXXX7711",
                  },
                ],
              });
            }
            if (inWin(older2YrDate)) {
              receipts.push({
                warehouseName: "DANVERS",
                receiptType: "In-Warehouse",
                transactionBarcode: "21030100303122410201115",
                transactionDateTime: `${fmtIso(older2YrDate)} 11:15:00`,
                total: 88.5,
                subTotal: 88.5,
                taxes: 0,
                itemArray: [
                  {
                    itemNumber: "998877",
                    itemDescription01: "KIRKLAND SIGNATURE",
                    itemDescription02: "PAPER TOWELS 12PK",
                    unit: 2,
                    amount: 39.98,
                  },
                  { itemNumber: "445566", itemDescription01: "ROTISSERIE CHICKEN", unit: 1, amount: 48.52 },
                ],
                tenderArray: [{ tenderDescription: "VISA", amountTender: 88.5, displayAccountNumber: "****7711" }],
              });
            }
            if (inWin(refundDate)) {
              receipts.push({
                warehouseName: "DANVERS",
                receiptType: "In-Warehouse",
                transactionType: "Refund",
                transactionBarcode: "21030100999999999999999",
                transactionDate: fmtSlash(refundDate),
                total: -45.99,
                subTotal: -43.39,
                taxes: -2.6,
                itemArray: [
                  { itemNumber: "776655", itemDescription01: "KIRKLAND JACKET", unit: -1, amount: -43.39 },
                ],
                tenderArray: [{ tenderDescription: "VISA", amountTender: -45.99, displayAccountNumber: "7711" }],
              });
            }
            return {
              ok: true,
              status: 200,
              url: msg.url,
              text: JSON.stringify({ data: { receiptsWithCounts: { inWarehouse: receipts.length, receipts } } }),
            };
          }

          if (q.includes("getOnlineOrders")) {
            const wStart = new Date(`${vars.startDate}T00:00:00`);
            const wEnd = new Date(`${vars.endDate}T23:59:59`);
            const inWin = (d) => d >= wStart && d <= wEnd;

            // Simulate 2 pages in the recent online window + 1 order in the older >6mo online window
            let bcOrders = [];
            let totalNumberOfRecords = 0;
            if (inWin(onlineDate1)) {
              totalNumberOfRecords = 51;
              if (vars.pageNumber === 1) {
                bcOrders = Array.from({ length: 50 }, (_, idx) => ({
                  orderHeaderId: `OH-${idx + 1}`,
                  orderPlacedDate: fmtIso(onlineDate1),
                  orderNumber: `1099000${idx + 1}`,
                  orderTotal: 65.0 + idx,
                  status: "Delivered",
                  orderLineItems: [
                    {
                      itemNumber: "112233",
                      itemDescription: `Kirkland Coffee Bag #${idx + 1}`,
                      orderedTotalQuantity: 2,
                      unitPrice: 29.99,
                    },
                  ],
                }));
              } else if (vars.pageNumber === 2) {
                bcOrders = [
                  {
                    orderHeaderId: "OH-51",
                    orderPlacedDate: fmtIso(onlineDate1),
                    orderNumber: "109900051",
                    orderTotal: 199.99,
                    status: "Delivered",
                    orderLineItems: [
                      {
                        itemNumber: "554433",
                        itemDescription: "AirPods Pro 2",
                        orderedTotalQuantity: 1,
                        unitPrice: 189.99,
                      },
                    ],
                  },
                ];
              }
            } else if (inWin(onlineDate2) && vars.pageNumber === 1) {
              totalNumberOfRecords = 1;
              bcOrders = [
                {
                  orderHeaderId: "OH-OLD-1",
                  orderPlacedDate: fmtIso(onlineDate2),
                  orderNumber: "108800001",
                  orderTotal: 349.0,
                  status: "Delivered",
                  orderLineItems: [
                    {
                      itemNumber: "887766",
                      itemDescription: "Dyson Stick Vacuum",
                      orderedTotalQuantity: 1,
                      unitPrice: 329.99,
                    },
                  ],
                },
              ];
            }

            return {
              ok: true,
              status: 200,
              url: msg.url,
              text: JSON.stringify({
                data: {
                  getOnlineOrders: {
                    pageNumber: vars.pageNumber,
                    pageSize: vars.pageSize,
                    totalNumberOfRecords,
                    bcOrders,
                  },
                },
              }),
            };
          }
        }
        return null;
      },
    },
  };

  const conn = new CostcoConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 1095 });

  // 3 warehouse receipts (Danvers 13mo ago, Danvers 26mo ago, Refund 45d ago) + 52 online orders (50 + 1 + 1) = 55
  assert.equal(receipts.length, 55);
  assert.equal(createdTabs.length, 1);
  assert.equal(createdTabs[0].active, false);
  assert.deepEqual(removedTabIds, [909], "Temporary Costco helper tab must be closed after scan");

  const danvers = receipts.find((r) => r.orderId === "21030100303122511151643");
  assert.ok(danvers, "13-month-old Danvers warehouse receipt must be captured and parsed");
  assert.equal(danvers.totalAmount, 121.37);
  assert.equal(danvers.giftCardAmount, 20.0);
  assert.equal(danvers.netChargedAmount, 101.37);
  assert.deepEqual(danvers.paymentMethod, { cardBrand: "COSTCO ANYWHERE VISA", last4: "7711" });
  // Verify exact 9 real product items (no raw `/1863139`, `/ 57554`, `MA BOTTLE DEPST`, or voided duplicate!)
  assert.equal(danvers.lineItems.length, 9);
  const cranbry = danvers.lineItems.find((i) => i.name === "CRANBRY FIZZ");
  assert.ok(cranbry);
  assert.equal(cranbry.unitPrice, 15.74, "CRANBRY FIZZ must net 19.99 - 5.00 coupon + 0.75 EE/1863139 bottle deposit");
  const blueberries = danvers.lineItems.find((i) => i.name === "BLUEBERRIES");
  assert.ok(blueberries);
  assert.equal(blueberries.unitPrice, 4.99, "BLUEBERRIES must net 6.49 - 1.50 coupon");
  const pirate = danvers.lineItems.filter((i) => i.name === "PIRATE 40CT");
  assert.equal(pirate.length, 1);
  assert.equal(pirate[0].quantity, 1, "Double-scanned and voided PIRATE 40CT must net to quantity 1");
  assert.equal(pirate[0].unitPrice, 13.39);

  const olderWh = receipts.find((r) => r.orderId === "21030100303122410201115");
  assert.ok(olderWh, "26-month-old warehouse receipt with SQL space timestamp must be captured");
  assert.equal(olderWh.lineItems[0].name, "KIRKLAND SIGNATURE PAPER TOWELS 12PK");
  assert.equal(olderWh.lineItems[0].quantity, 2);
  assert.equal(olderWh.lineItems[0].unitPrice, 19.99);

  const refund = receipts.find((r) => r.orderId === "21030100999999999999999");
  assert.ok(refund, "In-warehouse return receipt must be captured");
  assert.equal(refund.totalAmount, 45.99);
  assert.equal(refund.refundAmount, 45.99);
  assert.equal(refund.lineItems[0].unitPrice, 43.39);
  assert.equal(refund.lineItems[0].quantity, 1);

  const page2Online = receipts.find((r) => r.orderId === "109900051");
  assert.ok(page2Online, "Page 2 of getOnlineOrders must be paginated");
  assert.equal(page2Online.lineItems[0].unitPrice, 189.99);
  const firstPageOnline = receipts.find((r) => r.orderId === "10990001");
  assert.equal(firstPageOnline.lineItems[0].quantity, 2);
  assert.equal(firstPageOnline.lineItems[0].unitPrice, 29.99);
});

test("WalmartConnector.checkAuthStatus: rejects anonymous ACID/hasACID/guest auth cookies, /blocked redirects, and unauthenticated SSR shells while recognizing REGISTERED sessions", async () => {
  const conn = new WalmartConnector();

  // 1. Anonymous guest visitor cookies (`ACID`, `hasACID`, `hasCID=false`, `type=GUEST`, guest `auth`)
  globalThis.browser = {
    cookies: {
      getAll: async () => [
        { name: "ACID", value: "f0123456-789a-4bcd-8ef0-123456789abc" },
        { name: "hasACID", value: "true" },
        { name: "hasCID", value: "false" },
        { name: "type", value: "GUEST" },
        { name: "auth", value: "guest-encrypted-auth-cookie-payload-12345" },
        { name: "_pxhd", value: "px-token" },
      ],
    },
    tabs: { query: async () => [] },
  };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.walmart.com/blocked?url=L29yZGVycw==",
    headers: { get: () => "text/html" },
    text: async () => "<html><title>Robot or human?</title></html>",
  });

  const guestRes = await conn.checkAuthStatus();
  assert.equal(
    guestRes.authenticated,
    false,
    "Anonymous Walmart guest cookies (ACID, hasACID, type=GUEST, guest auth) must NOT report signed in"
  );

  // 2. Zero cookies + 200 OK `/blocked` page (live curl behavior when signed out!)
  globalThis.browser = {
    cookies: { getAll: async () => [] },
    tabs: { query: async () => [] },
  };
  const blockedRes = await conn.checkAuthStatus();
  assert.equal(
    blockedRes.authenticated,
    false,
    "HTTP 200 /blocked redirect on /orders must NOT report signed in"
  );

  // 3. Zero cookies + 200 OK empty Next.js App Shell / sign-in HTML at /orders
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.walmart.com/orders",
    headers: { get: () => "text/html; charset=utf-8" },
    text: async () =>
      '<html><body><h1>Sign in or create account</h1><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}}}</script></body></html>',
  });
  const emptyShellRes = await conn.checkAuthStatus();
  assert.equal(
    emptyShellRes.authenticated,
    false,
    "Unauthenticated Next.js /orders shell without registered profile or orderHistory must NOT report signed in"
  );

  // 4. Signed-in registered Walmart customer cookies (`type=REGISTERED`, `CID`, `hasCID=true`)
  globalThis.browser = {
    cookies: {
      getAll: async () => [
        { name: "ACID", value: "f0123456-789a-4bcd-8ef0-123456789abc" },
        { name: "CID", value: "c9876543-210f-4eed-9cba-9876543210fe" },
        { name: "hasCID", value: "true" },
        { name: "type", value: "REGISTERED" },
        { name: "auth", value: "registered-encrypted-auth-cookie-payload-99999" },
      ],
    },
    tabs: { query: async () => [] },
  };
  const regRes = await conn.checkAuthStatus();
  assert.equal(regRes.authenticated, true, "Registered Walmart cookies (type=REGISTERED + CID) must report signed in");

  // 5. Fallback authenticated JSON / __NEXT_DATA__ with real orderHistory array
  globalThis.browser = {
    cookies: { getAll: async () => [] },
    tabs: { query: async () => [] },
  };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.walmart.com/orders",
    headers: { get: () => "application/json" },
    json: async () => ({ data: { orderHistory: { orders: [] } } }),
    text: async () => '{"data":{"orderHistory":{"orders":[]}}}',
  });
  const authedPayloadRes = await conn.checkAuthStatus();
  assert.equal(authedPayloadRes.authenticated, true, "Valid authenticated orderHistory JSON payload must report signed in");
});
