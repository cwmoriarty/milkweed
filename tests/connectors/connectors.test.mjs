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

test("ShopAppConnector & popup options: supports Safari Promise permissions, SHOP_APP_FETCH_PROXY, 1/3/5-year lookbacks, and 25c tolerance", async () => {
  const popupHtml = fs.readFileSync(
    path.resolve(__dirname, "../../extension/src/popup/popup.html"),
    "utf8"
  );
  assert.match(popupHtml, /<option value="365">1 year<\/option>/);
  assert.match(popupHtml, /<option value="1095">3 years<\/option>/);
  assert.match(popupHtml, /<option value="1825">5 years<\/option>/);
  assert.match(popupHtml, /<option value="0.25">±\$0\.25<\/option>/);

  const shop = new ShopAppConnector();
  assert.ok(shop.requiredOrigins.includes("*://shop.app/*"));
  assert.ok(shop.requiredOrigins.includes("*://*.shop.app/*"));

  const prevBrowser = globalThis.browser;
  const originalFetch = globalThis.fetch;
  try {
    // Simulate Safari Promise-only browser.permissions API (throws if callback passed or returns Promise)
    globalThis.browser = {
      permissions: {
        request: ({ origins }) => {
          assert.ok(origins.includes("*://shop.app/*"));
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
                    created_at: "2026-11-26T10:00:00Z",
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
