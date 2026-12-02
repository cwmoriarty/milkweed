import test from "node:test";
import assert from "node:assert/strict";
import {
  mapOfficialVendorToPlatform,
  isOfficialRetailOrderUnmatched,
  normalizeOfficialRetailOrder,
  mergeAndDeduplicateReceipts,
  parseOfficialRetailSyncPaste,
} from "../extension/src/engine/officialRetailSync.js";
import { NormalizedReceipt, Transaction } from "../extension/src/engine/models.js";
import { matchDirect } from "../extension/src/engine/matcher.js";

test("isOfficialRetailOrderUnmatched identifies Unmatched status and unlinked retailTransactions", () => {
  assert.equal(isOfficialRetailOrderUnmatched({ displayStatus: "Unmatched", retailTransactions: [] }), true);
  assert.equal(
    isOfficialRetailOrderUnmatched({
      displayStatus: "Credits applied",
      retailTransactions: [{ id: "rt1", transactionUpdateSkipped: true, transaction: { id: "tx1" } }],
    }),
    true
  );
  assert.equal(
    isOfficialRetailOrderUnmatched({
      displayStatus: "Matched",
      retailTransactions: [{ id: "rt1", transactionUpdateSkipped: false, transaction: { id: "tx1" } }],
    }),
    false
  );
});

test("normalizeOfficialRetailOrder preserves giftCardAmount, tip, tax, shipping, and item categories", () => {
  const receipt = normalizeOfficialRetailOrder({
    id: "ro-1",
    vendor: "AMAZON",
    vendorOrderId: "114-1234567-8901234",
    date: "2026-11-20",
    displayStatus: "Unmatched",
    inStorePurchase: false,
    totalForProducts: 45.0,
    shipping: 3.99,
    deliveryFee: 0,
    tax: 3.01,
    tip: 2.0,
    giftCardAmount: 10.0,
    grandTotal: 52.0,
    retailLineItems: [
      {
        id: "li-1",
        title: "Lavazza Espresso Whole Bean Coffee",
        quantity: 1,
        price: 25.0,
        total: 25.0,
        refunded: false,
        category: { id: "cat-1", name: "Groceries" },
      },
      {
        id: "li-2",
        title: "USB-C Braided Cable",
        quantity: 2,
        price: 10.0,
        total: 20.0,
        refunded: false,
        category: { id: "cat-2", name: "Electronics" },
      },
    ],
    retailTransactions: [],
  });

  assert.equal(receipt.sourcePlatform, "amazon");
  assert.equal(receipt.orderId, "114-1234567-8901234");
  assert.equal(receipt.totalAmount, 52.0);
  assert.equal(receipt.giftCardAmount, 10.0);
  assert.equal(receipt.netChargedAmount, 42.0);
  assert.equal(receipt.tip, 2.0);
  assert.equal(receipt.items.length, 2);
  assert.equal(receipt.items[0].inferredCategory, "Groceries");
});

test("mergeAndDeduplicateReceipts prefers direct Milkweed receipts over official duplicates", () => {
  const direct = [
    new NormalizedReceipt({
      orderId: "114-1234567-8901234",
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderDate: "2026-11-20",
      totalAmount: 52.0,
      rawRef: "direct-amazon",
    }),
  ];
  const official = [
    new NormalizedReceipt({
      orderId: "114-1234567-8901234",
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderDate: "2026-11-20",
      totalAmount: 52.0,
      rawRef: "monarch-retail-sync:ro-1",
    }),
    new NormalizedReceipt({
      orderId: "TGT-99887766",
      sourcePlatform: "target",
      merchantName: "Target",
      orderDate: "2026-11-22",
      totalAmount: 34.5,
      rawRef: "monarch-retail-sync:ro-2",
    }),
  ];

  const merged = mergeAndDeduplicateReceipts(direct, official);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].rawRef, "direct-amazon");
  assert.equal(merged[1].orderId, "TGT-99887766");
});

test("parseOfficialRetailSyncPaste parses TSV rows and HTML tables", () => {
  const tsv = [
    "Vendor\tOrder ID\tDate\tTotal\tStatus\tItems",
    "Target\tTGT-10203040\t2026-11-21\t$42.18\tUnmatched\tTide Pods & Paper Towels",
  ].join("\n");

  const parsed = parseOfficialRetailSyncPaste(tsv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].sourcePlatform, "target");
  assert.equal(parsed[0].orderId, "TGT-10203040");
  assert.equal(parsed[0].totalAmount, 42.18);
  assert.equal(parsed[0].items[0].title, "Tide Pods & Paper Towels");
});

test("Unmatched official Retail Sync order with gift card reconciles via Milkweed matchDirect", () => {
  const receipt = normalizeOfficialRetailOrder({
    id: "ro-gc",
    vendor: "AMAZON",
    vendorOrderId: "113-5555555-1111111",
    date: "2026-11-18",
    displayStatus: "Unmatched",
    grandTotal: 60.0,
    giftCardAmount: 15.0,
    retailLineItems: [{ id: "li-gc", title: "KitchenAid Whisk", quantity: 1, price: 60.0, total: 60.0 }],
    retailTransactions: [],
  });

  // Bank charge posted 6 days later for the net $45.00 after $15.00 gift card
  const tx = new Transaction({
    id: "tx-gc",
    amount: -45.0,
    date: "2026-11-24",
    merchantName: "AMZN Mktp US",
  });

  const result = matchDirect([receipt], [tx], 0.01, 14, {});
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].order.orderId, "113-5555555-1111111");
});
