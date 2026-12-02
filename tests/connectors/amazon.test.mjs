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
                  orderDateStr: "November 28, 2026",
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
