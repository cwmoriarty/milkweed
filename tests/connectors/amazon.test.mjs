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

test("AmazonConnector: falls back to AMAZON_FETCH_PROXY when Safari strips SameSite=Lax cookies on extension fetch", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    url: "https://www.amazon.com/ap/signin",
    text: async () => '<form name="signIn"></form>',
  });

  const recentDate = new Date(Date.now() - 5 * 86_400_000);
  const recentDateStr = recentDate.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const recentYear = recentDate.getFullYear();

  const orderHtml = `
    <div class="order-card js-order-card">
      <div class="yohtmlc-order-id"><span>Order #</span><span>112-7654321-0000001</span></div>
      <div class="order-date-invoice-item"><span>Ordered</span><span>${recentDateStr}</span></div>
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
          if (msg.url.includes("startIndex=0") && msg.url.includes(`year-${recentYear}`)) {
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

test("v2.2.2 Amazon Safari fixes: >60KB sign-in page detection, quoted `>` in htmlParser, payment-swipe receipt synthesis, and accurate orphan reason", async () => {
  // 1. parseLightweightHtml handles `>` inside quoted JSON attributes without breaking child tree
  const trickyHtml = `
    <div class="order-card" data-a-state='{"expr":"a > b && c > d"}'>
      <span class="val">113-5555555-7777777</span>
    </div>
  `;
  const doc = parseLightweightHtml(trickyHtml);
  assert.equal(doc.querySelector(".order-card .val")?.textContent, "113-5555555-7777777");

  // 2. Direct fetch returning 200 OK with >65KB <head> before <form name="signIn"> MUST fall back to AMAZON_FETCH_PROXY
  const prevBrowser = globalThis.browser;
  const origFetch = globalThis.fetch;
  try {
    const giantHeadPadding = "<!-- pad -->".repeat(6000); // > 72KB before sign-in form
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      url: "https://www.amazon.com/your-orders/orders",
      text: async () => `<html><head>${giantHeadPadding}</head><body><form name="signIn"></form></body></html>`,
    });

    globalThis.browser = {
      tabs: {
        query: async () => [{ id: 12, url: "https://www.amazon.com/your-orders/orders" }],
        sendMessage: async (_tabId, msg) => {
          if (msg.type === "AMAZON_FETCH_PROXY") {
            return {
              ok: true,
              status: 200,
              parsedOrders: [
                {
                  orderId: "113-8888888-9999999",
                  orderDateStr: new Date(Date.now() - 4 * 86_400_000).toLocaleDateString("en-US", {
                    month: "long",
                    day: "numeric",
                    year: "numeric",
                  }),
                  totalAmount: 36.12,
                  giftCardAmount: null,
                  tip: null,
                  items: [{ title: "Chemex Pour-Over Carafe", unitPrice: 36.12, quantity: 1 }],
                },
              ],
              html: "<div>113-8888888-9999999</div>",
            };
          }
          return null;
        },
      },
      storage: { local: { set: async () => {} } },
    };

    const client = new AmazonClient();
    const orders = await client.fetchRecentOrders({ lookbackDays: 60, includeDigital: false });
    assert.equal(orders.length, 1);
    assert.equal(orders[0].orderId, "113-8888888-9999999");
    assert.equal(orders[0].totalAmount, 36.12);
  } finally {
    globalThis.browser = prevBrowser;
    globalThis.fetch = origFetch;
  }

  // 3. Payment-swipe synthesis when `/your-orders/orders` returns 0 cards
  const amzConn = new AmazonConnector();
  amzConn.client.fetchRecentOrders = async () => [];
  amzConn.client.fetchPaymentsFeed = async () => [
    {
      orderId: "112-2222222-3333333",
      amount: 44.20,
      isRefund: false,
      date: new Date(),
      last4: "4242",
      cardBrand: "Visa",
    },
  ];
  amzConn.client.fetchOrderInvoiceDetails = async () => ({
    orderId: "112-2222222-3333333",
    totalAmount: 44.20,
    items: [new NormalizedItem({ name: "Aeropress Filters", unitPrice: 44.20, quantity: 1 })],
    swipes: [],
  });
  const synthesized = await amzConn.fetchRecentReceipts({ lookbackDays: 60 });
  assert.equal(synthesized.length, 1);
  assert.equal(synthesized[0].orderId, "112-2222222-3333333");
  assert.equal(synthesized[0].items[0].name, "Aeropress Filters");

  // 4. Authenticated retailer with 0 receipts does NOT tell user to sign in
  const orphanRes = findClosestCandidates(
    [],
    [new Transaction({ id: "tx-amz-1", date: "2026-11-28", amount: -19.99, merchant: "Amazon" })],
    new Set(),
    new Set(),
    {},
    50,
    new Set(["amazon"])
  );
  assert.doesNotMatch(orphanRes.orphanCharges[0].reason, /sign in to/i);
});

test("Safari Amazon auth & scan: detects at-main/sess-at-main cookies with 0 open tabs, ignores guest cookies, auto-injects amazonProxy, and cleans up background scan helper tab", async () => {
  // Direct extension fetch always strips SameSite=Lax cookies in Safari -> returns sign-in HTML
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.amazon.com/ap/signin",
    text: async () => '<form name="signIn"></form>',
  });

  // 1. Anonymous guest cookies only (no at-main / sess-at-main) + 0 open tabs -> NOT authenticated
  globalThis.browser = {
    cookies: {
      getAll: async () => [
        { name: "session-id", value: "135-1234567-1234567" },
        { name: "ubid-main", value: "131-7654321-7654321" },
        { name: "session-token", value: "guest-cart-session-token-value-long" },
      ],
    },
    tabs: { query: async () => [], sendMessage: async () => null },
  };
  const guestConn = new AmazonConnector();
  assert.equal((await guestConn.checkAuthStatus()).authenticated, false);

  // 2. Signed-in Safari cookie jar (at-main present) + 0 open tabs -> authenticated === true
  globalThis.browser = {
    cookies: {
      getAll: async () => [
        { name: "session-id", value: "135-1234567-1234567" },
        { name: "at-main", value: "Atza|IwEBIBvalidAmazonAuthSessionCookieTokenValue12345" },
      ],
    },
    tabs: { query: async () => [], sendMessage: async () => null },
  };
  const authedConn = new AmazonConnector();
  assert.equal((await authedConn.checkAuthStatus()).authenticated, true);

  // 3. Pre-existing open Amazon tab missing content script -> auto-injects amazonProxy.js and succeeds
  let injectedFiles = null;
  let sendAttempts = 0;
  globalThis.browser = {
    cookies: { getAll: async () => [] },
    scripting: {
      executeScript: async ({ files }) => {
        injectedFiles = files;
      },
    },
    tabs: {
      query: async () => [{ id: 55, url: "https://www.amazon.com/your-orders/orders" }],
      sendMessage: async () => {
        sendAttempts++;
        if (sendAttempts === 1) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        return {
          ok: true,
          status: 200,
          redirectedToSignin: false,
          html: "<div>114-1111111-2222222</div>",
        };
      },
    },
  };
  const reinjectConn = new AmazonConnector();
  assert.equal((await reinjectConn.checkAuthStatus()).authenticated, true);
  assert.deepEqual(injectedFiles, ["src/content/amazonProxy.js"]);
  assert.equal(sendAttempts, 2);

  // 4. Scan in Safari with valid at-main cookie and 0 open Amazon tabs -> opens background helper tab, fetches orders, and closes helper tab
  const createdTabs = [];
  const removedTabIds = [];
  let liveTabs = [];
  const orderDateStr = new Date().toISOString().split("T")[0];

  globalThis.browser = {
    storage: { local: { set: async () => {} } },
    cookies: {
      getAll: async () => [
        { name: "sess-at-main", value: "valid-safari-https-amazon-session-cookie-token" },
      ],
    },
    tabs: {
      query: async () => liveTabs,
      create: async (opts) => {
        const t = { id: 901, url: opts.url, active: opts.active, status: "complete" };
        createdTabs.push(t);
        liveTabs = [t];
        return t;
      },
      get: async (id) => liveTabs.find((t) => t.id === id) || null,
      remove: async (id) => {
        removedTabIds.push(id);
        liveTabs = liveTabs.filter((t) => t.id !== id);
      },
      sendMessage: async (_tabId, msg) => {
        if (msg.type === "AMAZON_FETCH_PROXY" && msg.url.includes("startIndex=0")) {
          return {
            ok: true,
            status: 200,
            redirectedToSignin: false,
            parsedOrders: [
              {
                orderId: "114-9999999-8888888",
                orderUrl: "https://www.amazon.com/your-orders/order-details?orderID=114-9999999-8888888",
                orderDateStr,
                totalAmount: 42.5,
                giftCardAmount: null,
                tip: null,
                items: [{ title: "OXO Good Grips Scale", unitPrice: 42.5, quantity: 1 }],
              },
            ],
            html: "<div>114-9999999-8888888</div>",
          };
        }
        return { ok: true, status: 200, redirectedToSignin: false, parsedOrders: [], html: "<div></div>" };
      },
    },
  };

  const scanConn = new AmazonConnector();
  const receipts = await scanConn.fetchRecentReceipts({ lookbackDays: 30 });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].orderId, "114-9999999-8888888");
  assert.equal(createdTabs.length, 1);
  assert.equal(createdTabs[0].active, false);
  assert.deepEqual(removedTabIds, [901]);
});

test("Firefox for Android: detects mobile /nojavascript and /ax/claim sign-in redirects and ships gecko_android + options_ui", async () => {
  // Mobile Amazon redirects unauthenticated /your-orders/orders -> /ap/signin -> 307 /nojavascript?__rx_crp=https%3A%2F%2Fwww.amazon.com%2Fap%2Fsignin...
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.amazon.com/nojavascript?__rx_crp=https%3A%2F%2Fwww.amazon.com%2Fap%2Fsignin%3Fopenid.mode%3Dcheckid_setup",
    text: async () => "<html><head><title>Amazon.com. Spend less. Smile more.</title></head><body></body></html>",
  });
  globalThis.browser = {
    cookies: { getAll: async () => [] },
    tabs: { query: async () => [], sendMessage: async () => null },
  };

  const mobileConn = new AmazonConnector();
  assert.equal((await mobileConn.checkAuthStatus()).authenticated, false);

  // Also detects Amazon mobile /ax/claim passkey/email sign-in URLs
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.amazon.com/ax/claim?openid.assoc_handle=amzn_retail_yourorders_us",
    text: async () => '<html><body><input id="ap_email_login"></body></html>',
  });
  assert.equal((await mobileConn.checkAuthStatus()).authenticated, false);

  const manifest = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../extension/manifest.json"), "utf8")
  );
  assert.equal(manifest.options_ui?.page, "src/popup/popup.html");
  assert.equal(manifest.options_ui?.open_in_tab, true);
  assert.ok(manifest.browser_specific_settings?.gecko_android?.strict_min_version);
});

test("Whole Foods /fopo/order-details: parses ufpo-itemListWidget grocery items, savings, grand total, and account greeting fallback", async () => {
  const { AmazonClient } = await import("../../extension/src/clients/amazonClient.js");
  const { AmazonConnector } = await import("../../extension/src/connectors/amazonConnector.js");

  const fopoUrl =
    "https://www.amazon.com/fopo/order-details?orderID=113-5555555-1234567&ref=ppx_yo2ov_dt_b_fed_wwgs_wfm_ATVPDKIKX0DER";
  const fopoHtml = `
    <html><body>
      <h2>Whole Foods Market Beverly Store</h2>
      <div class="a-row a-spacing-base">
        <img class="ufpo-itemListWidget-image" alt="Cabot Cheddar" src="https://m.media-amazon.com/a.jpg" />
        <a class="a-size-small a-link-normal" href="/dp/B0001">Cabot Vermont, Cheddar Seriously Sharp Bar, 8 Ounce</a>
        <span class="a-size-small">$8.38</span>
        <span>Qty: 2 @ $4.19 each</span>
      </div>
      <div class="a-row a-spacing-base">
        <img class="ufpo-itemListWidget-image" alt="Honeycrisp Apples" src="https://m.media-amazon.com/b.jpg" />
        <a class="a-size-small a-link-normal" href="/dp/B0002">Organic Honeycrisp Apples</a>
        <span class="a-size-small">$6.45</span>
        <span>1.62 lb @ $3.99/lb</span>
      </div>
      <div id="wfm-subtotal-amount">$14.83</div>
      <div id="wfm-total-savings-amount">-$1.20</div>
      <div id="wfm-grand-total-amount">$13.63</div>
    </body></html>
  `;

  const client = new AmazonClient();
  const parsed = client._parseInvoiceHtml(fopoHtml, "113-5555555-1234567", { sourceUrl: fopoUrl });
  assert.equal(parsed.merchantName, "Whole Foods Market");
  assert.equal(parsed.subtotal, 14.83);
  assert.equal(parsed.savings, 1.2);
  assert.equal(parsed.totalAmount, 13.63);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].title, "Cabot Vermont, Cheddar Seriously Sharp Bar, 8 Ounce");
  assert.equal(parsed.items[0].quantity, 2);
  assert.equal(parsed.items[0].unitPrice, 4.19);
  assert.equal(parsed.items[1].title, "Organic Honeycrisp Apples");
  assert.equal(parsed.items[1].quantity, 1);
  assert.equal(parsed.items[1].unitPrice, 6.45);

  // Verify AmazonConnector passes orderUrl to fetchOrderInvoiceDetails and classifies as Whole Foods Market / Groceries
  const fetchedUrls = [];
  const origFetch = globalThis.fetch;
  const origBrowser = globalThis.browser;
  try {
    globalThis.browser = {
      cookies: {
        getAll: async () => [{ name: "at-main", value: "Atza|valid_session_token_1234567890" }],
      },
      tabs: { query: async () => [], sendMessage: async () => null },
      storage: { local: { get: async () => ({ amazon_email_cache_v2: true }), set: async () => {} } },
    };
    globalThis.fetch = async (url) => {
      const s = String(url);
      fetchedUrls.push(s);
      if (s.includes("/gp/css/homepage.html")) {
        return {
          ok: true,
          status: 200,
          url: s,
          text: async () => '<html><body><span id="nav-link-accountList-nav-line-1">Hello, Christopher</span></body></html>',
        };
      }
      if (s.includes("/fopo/order-details")) {
        return { ok: true, status: 200, url: s, text: async () => fopoHtml };
      }
      return { ok: true, status: 200, url: s, text: async () => "<html><body></body></html>" };
    };

    const conn = new AmazonConnector();
    const auth = await conn.checkAuthStatus();
    assert.equal(auth.authenticated, true);
    assert.equal(auth.userIdentifier, "Christopher", "Greeting fallback must surface account name instead of generic session");

    const inv = await conn.client.fetchOrderInvoiceDetails("113-5555555-1234567", { orderUrl: fopoUrl });
    assert.equal(inv.merchantName, "Whole Foods Market");
    assert.equal(inv.items.length, 2);
    assert.ok(fetchedUrls.some((u) => u.includes("/fopo/order-details")), "FOPO orderUrl must be fetched first");

    // Whole Foods Delivery (/uff/your-account/order-details) parser
    const uffHtml = `
      <html><body>
        <img alt="Whole Foods Market" class="ufpo-brand-logo" />
        <div role="row">
          <a class="a-link-normal" href="/gp/product/B07R7CVMM4?ref_=uff_od_product"><span>Seafood Jumbo Cooked White Shrimp</span></a>
          <span id="B07R7CVMM4-item-priced-by-quantity">0.60 lb</span>
          <span id="B07R7CVMM4-item-total-price">$9.44</span>
        </div>
        <div role="row">
          <a class="a-link-normal" href="/gp/product/B000000002?ref_=uff_od_product"><span>Organic Milk</span></a>
          <span id="B000000002-item-priced-by-quantity">2</span>
          <span id="B000000002-item-total-price">$11.98</span>
        </div>
        <div>Grand Total: $21.42</div>
      </body></html>
    `;
    const uffParsed = client._parseInvoiceHtml(uffHtml, "114-0162938-6440259", {
      sourceUrl: "https://www.amazon.com/uff/your-account/order-details?orderID=114-0162938-6440259",
    });
    assert.equal(uffParsed.merchantName, "Whole Foods Market");
    assert.equal(uffParsed.items.length, 2);
    assert.equal(uffParsed.items[0].title, "Seafood Jumbo Cooked White Shrimp");
    assert.equal(uffParsed.items[0].unitPrice, 9.44);
    assert.equal(uffParsed.items[1].quantity, 2);
    assert.equal(uffParsed.items[1].unitPrice, 5.99);

    // Regular Amazon order with "Whole Foods Market" in global footer must NOT be misclassified as Whole Foods
    const regularAmzHtml = `
      <html><body>
        <table><tr><td>1 of: Smart Bird Feeder with Camera $68.00</td></tr></table>
        <div>Grand Total: $68.00</div>
        <footer><a href="/wholefoods">Whole Foods Market</a></footer>
      </body></html>
    `;
    const regParsed = client._parseInvoiceHtml(regularAmzHtml, "111-0000000-0000001", {
      sourceUrl: "https://www.amazon.com/gp/css/summary/print.html?orderID=111-0000000-0000001",
    });
    assert.equal(regParsed.merchantName, null, "Global Amazon footer must not mislabel regular orders as Whole Foods");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.browser = origBrowser;
  }
});
