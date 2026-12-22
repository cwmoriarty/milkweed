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

test("matchDirect: enforces configurable windowDays and flags cent-variance matches unchecked with justification", () => {
  const glueOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "114-0004080-1234567",
    orderDate: "2026-12-11",
    totalAmount: 4.08,
    lineItems: [new NormalizedItem({ name: "Elmer's Wood Glue", unitPrice: 3.84 })],
  });
  const butterTx = new Transaction({
    id: "260035543158464479",
    date: "2026-12-24",
    amount: -4.04,
    merchant: "Amazon.com",
  });

  // Strict 7-day window prevents a 13-day-apart coincidence
  const strict = matchDirect([glueOrder], [butterTx], 0.05, 7);
  assert.equal(strict.matches.length, 0);

  // Wider 14-day window surfaces it as a Variance match, unchecked by default with explanation
  const wide = matchDirect([glueOrder], [butterTx], 0.05, 14);
  assert.equal(wide.matches.length, 1);
  assert.equal(wide.matches[0].tier, "Direct Match");
  assert.equal(Math.round(wide.matches[0].delta * 100), 4);
  assert.equal(wide.matches[0].signedDelta, -0.04);
  assert.equal(wide.matches[0].dayDiff, 13);
  assert.equal(wide.matches[0].checked, false);
  assert.match(wide.matches[0].reason, /-\$0\.04, 13d apart/);
});
