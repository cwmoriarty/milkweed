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

test("v2.2.0 upgrades: multi-year Monarch search roots, note preservation, ignoredTxIds, invoice enrichment, Safari retailer tab proxy, and per-item split overrides", async () => {
  // 1. Minimal search roots deduplication + multi-year server-side search + ignoredTxIds
  const roots = computeMinimalSearchRoots([
    "amazon",
    "amazon.com",
    "amazon fresh",
    "target",
    "target circle",
    "target.com",
    "costco",
    "costco wholesale",
    "sp *",
  ]);
  assert.deepEqual(roots.sort(), ["amazon", "costco", "target"]);

  const searchQueries = [];
  const mc = new MonarchClient("mock-token");
  mc._fetchTransactionsPageWithRetry = async ({ search }) => {
    if (!search) {
      // Unfiltered count probe: a large household ledger makes server-side search the cheaper strategy
      return { allTransactions: { totalCount: 22000, results: [] } };
    }
    searchQueries.push(search);
    return {
      allTransactions: {
        totalCount: 2,
        results: [
          { id: "tx-keep", date: "2026-10-01", amount: -34.99, pending: false, merchant: { name: "Amazon" }, tags: [] },
          { id: "tx-ignored", date: "2026-10-02", amount: -14.99, pending: false, merchant: { name: "Amazon Prime" }, tags: [] },
        ],
      },
    };
  };
  const multiYearTxs = await mc.fetchUntaggedRetailTransactions({
    daysBack: 1095,
    merchantPatterns: ["amazon", "amazon fresh", "costco", "costco gas"],
    ignoredTxIds: ["tx-ignored"],
  });
  assert.deepEqual(searchQueries.sort(), ["amazon", "costco"]);
  assert.equal(multiYearTxs.length, 1);
  assert.equal(multiYearTxs[0].id, "tx-keep");

  // 2. Handwritten Monarch note preservation
  assert.equal(
    mergeReceiptNoteWithExisting("Birthday gift for Sam", "1 x Lego Set - $49.99"),
    "Birthday gift for Sam\n---\n1 x Lego Set - $49.99"
  );
  assert.equal(
    mergeReceiptNoteWithExisting("Birthday gift for Sam\n---\n1 x Old Note", "1 x Lego Set - $49.99"),
    "Birthday gift for Sam\n---\n1 x Lego Set - $49.99"
  );
  assert.equal(
    mergeReceiptNoteWithExisting("1 x Previous Auto Receipt - $10.00", "1 x Updated Receipt - $10.00"),
    "1 x Updated Receipt - $10.00"
  );

  // 3. Amazon printable invoice parser + AmazonConnector lazy multi-item enrichment
  const amzClient = new AmazonClient();
  const sampleInvoiceHtml = `
    <html><body>
      <table>
        <tr><td>1 of: Organic Espresso Beans 2lb Sold by: Amazon.com</td><td>$24.50</td></tr>
        <tr><td>2 of: USB-C Braided Cable 6ft Sold by: AnkerDirect</td><td>$9.99</td></tr>
      </table>
      <div>Item(s) Subtotal: $44.48</div>
      <div>Shipping & Handling: $0.00</div>
      <div>Estimated tax to be collected: $3.56</div>
      <div>Gift Card Amount: -$10.00</div>
      <div>Grand Total: $38.04</div>
      <div>Visa ending in 4242: November 28, 2026: $19.00</div>
      <div>Visa ending in 4242: November 29, 2026: $19.04</div>
    </body></html>
  `;
  const parsedInv = amzClient._parseInvoiceHtml(sampleInvoiceHtml, "113-7777777-8888888");
  assert.equal(parsedInv.items.length, 2);
  assert.equal(parsedInv.items[0].unitPrice, 24.50);
  assert.equal(parsedInv.items[1].quantity, 2);
  assert.equal(parsedInv.items[1].unitPrice, 9.99);
  assert.equal(parsedInv.tax, 3.56);
  assert.equal(parsedInv.giftCardAmount, 10.00);
  assert.equal(parsedInv.swipes.length, 2);
  assert.deepEqual(parsedInv.paymentMethod, { cardBrand: "Visa", last4: "4242" });

  const amzConnector = new AmazonConnector();
  amzConnector.client.fetchRecentOrders = async () => [
    new NormalizedReceipt({
      orderId: "113-7777777-8888888",
      orderDate: new Date().toISOString(),
      totalAmount: 48.04,
      lineItems: [
        new NormalizedItem({ name: "Organic Espresso Beans 2lb", unitPrice: null }),
        new NormalizedItem({ name: "USB-C Braided Cable 6ft", unitPrice: null, quantity: 2 }),
      ],
    }),
  ];
  amzConnector.client.fetchPaymentsFeed = async () => [];
  amzConnector.client.fetchOrderInvoiceDetails = async () => parsedInv;

  const enrichedReceipts = await amzConnector.fetchRecentReceipts({ lookbackDays: 60 });
  assert.equal(enrichedReceipts.length, 1);
  assert.equal(enrichedReceipts[0].items[0].unitPrice, 24.50);
  assert.equal(enrichedReceipts[0].items[1].unitPrice, 9.99);
  assert.equal(enrichedReceipts[0].shipments.length, 2);
  assert.equal(enrichedReceipts[0].paymentMethod.last4, "4242");

  // 4. Safari retailer tab proxy fallback (TargetConnector -> RETAILER_FETCH_PROXY)
  const prevBrowser = globalThis.browser;
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 401, url: "https://www.target.com/login" });
    globalThis.browser = {
      cookies: { getAll: async () => [] },
      tabs: {
        query: async () => [{ id: 55 }],
        sendMessage: async (_tabId, msg) => {
          if (msg.type === "RETAILER_FETCH_PROXY") {
            return {
              ok: true,
              status: 200,
              url: "https://www.target.com/orders",
              contentType: "application/json",
              text: JSON.stringify({
                orders: [
                  {
                    order_number: "TGT-PROXY-1",
                    placed_date: new Date().toISOString(),
                    grand_total: 29.99,
                    lines: [{ item_description: "Target Towel", quantity: 1, unit_price: 29.99 }],
                  },
                ],
              }),
            };
          }
          return null;
        },
      },
    };
    const tgt = new TargetConnector();
    const tgtReceipts = await tgt.fetchRecentReceipts({ lookbackDays: 60 });
    assert.equal(tgtReceipts.length, 1);
    assert.equal(tgtReceipts[0].orderId, "TGT-PROXY-1");
  } finally {
    globalThis.browser = prevBrowser;
    globalThis.fetch = origFetch;
  }

  // 5. Per-item split category overrides in buildSplitsForOrder (strict Monarch GraphQL shape)
  const categories = [
    { id: "cat-groc", name: "Groceries" },
    { id: "cat-tech", name: "Electronics" },
    { id: "cat-home", name: "Home Improvement" },
  ];
  const tx = new Transaction({ id: "tx-split-ov", date: "2026-11-29", amount: -48.04, merchant: "Amazon" });
  const splits = buildSplitsForOrder(
    enrichedReceipts[0],
    tx,
    categories,
    "cat-groc",
    {},
    ["cat-groc", "cat-home"]
  );
  assert.equal(splits.length, 2);
  assert.equal(splits[0].categoryId, "cat-groc");
  assert.equal(splits[1].categoryId, "cat-home");
  assert.deepEqual(Object.keys(splits[0]).sort(), ["amount", "categoryId", "merchantName", "notes"]);
});
