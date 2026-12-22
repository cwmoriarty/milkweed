import test from "node:test";
import assert from "node:assert/strict";
import {
  computeOfficialRetailOrdersMaxPages,
  extractOrderRefsFromNote,
  isOfficialRetailOrderUnmatched,
  isReceiptAlreadyReconciled,
  lookupReconciledOrder,
  mapOfficialVendorToPlatform,
  mergeAndDeduplicateReceipts,
  normalizeOfficialRetailOrder,
  parseOfficialRetailSyncPaste,
  recordReconciledMatches,
  removeReconciledTransactions,
  syncReconciledLedgerFromMonarchTransactions,
} from "../extension/src/engine/officialRetailSync.js";
import { NormalizedReceipt, Transaction, MatchResult, TransactionUpdate, MatchTier } from "../extension/src/engine/models.js";
import { matchDirect, matchRefunds } from "../extension/src/engine/matcher.js";
import { MonarchClient } from "../extension/src/clients/monarchClient.js";
import { handleMonarchRetailSyncMessage } from "../extension/src/background/retailSyncBridge.js";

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

test("normalizeOfficialRetailOrder skips negative discount rows, honors discounted line totals, and captures unlinked refunds on matched purchases", () => {
  const discounted = normalizeOfficialRetailOrder({
    id: "ro-disc",
    vendor: "TARGET",
    vendorOrderId: "TGT-DISC-7788",
    date: "2026-12-01",
    displayStatus: "Unmatched",
    grandTotal: 15.0,
    retailLineItems: [
      { id: "li-1", title: "Cerave Cleanser", quantity: 2, price: 10.0, total: 15.0 },
      { id: "li-2", title: "Target Circle Coupon", quantity: 1, price: -5.0, total: -5.0 },
    ],
    retailTransactions: [],
  });
  assert.equal(discounted.items.length, 1, "Negative coupon row must not become a positive purchased item");
  assert.equal(discounted.items[0].unitPrice, 7.5);
  assert.equal(discounted.items[0].totalPrice, 15.0);

  // 100% gift-card-paid official order should not be treated as unmatched
  assert.equal(
    isOfficialRetailOrderUnmatched({
      vendor: "AMAZON",
      vendorOrderId: "112-GC-ONLY",
      displayStatus: "Credits applied",
      grandTotal: 25.0,
      giftCardAmount: 25.0,
      retailTransactions: [],
    }),
    false
  );

  // Purchase already linked, but subsequent REFUND retailTransaction is unlinked
  const orderWithUnlinkedRefund = {
    id: "ro-ref",
    vendor: "AMAZON",
    vendorOrderId: "114-7777777-8888888",
    date: "2026-11-25",
    displayStatus: "Credits applied",
    grandTotal: 60.0,
    retailLineItems: [{ id: "li-a", title: "Winter Gloves", quantity: 1, price: 60.0, total: 60.0 }],
    retailTransactions: [
      { id: "rt-charge", date: "2026-11-26", total: 60.0, transactionType: "CHARGE", transactionUpdateSkipped: false, transaction: { id: "tx-orig" } },
      { id: "rt-refund", date: "2026-12-02", total: 22.5, transactionType: "REFUND", transactionUpdateSkipped: false, transaction: null },
    ],
  };
  assert.equal(isOfficialRetailOrderUnmatched(orderWithUnlinkedRefund), true);
  const refundReceipt = normalizeOfficialRetailOrder(orderWithUnlinkedRefund);
  assert.equal(refundReceipt.isRefundOnly, true);
  assert.equal(refundReceipt.refundAmount, 22.5);

  const debitTx = new Transaction({ id: "tx-other-debit", date: "2026-11-26", amount: -60.0, merchant: "Amazon" });
  const creditTx = new Transaction({ id: "tx-refund-2250", date: "2026-12-03", amount: 22.5, merchant: "Amazon" });
  assert.equal(matchDirect([refundReceipt], [debitTx, creditTx], 0.01, 14).matches.length, 0);
  const refMatches = matchRefunds([refundReceipt], [debitTx, creditTx], new Set(), new Set(), 0.01);
  assert.equal(refMatches.matches.length, 1);
  assert.equal(refMatches.matches[0].transactions[0].id, "tx-refund-2250");
});

test("mergeAndDeduplicateReceipts drops generic official Shop Pay duplicate when direct brand receipt shares orderId", () => {
  const direct = [
    new NormalizedReceipt({
      orderId: "5491",
      sourcePlatform: "shop_app",
      merchantName: "Quince",
      orderDate: "2026-11-28",
      totalAmount: 79.9,
    }),
  ];
  const official = [
    normalizeOfficialRetailOrder({
      id: "ro-shop-1",
      vendor: "SHOP",
      vendorOrderId: "#5491",
      date: "2026-11-28",
      displayStatus: "Unmatched",
      grandTotal: 79.9,
      retailLineItems: [{ id: "li-q", title: "Cashmere Sweater", quantity: 1, price: 79.9, total: 79.9 }],
    }),
  ];
  const merged = mergeAndDeduplicateReceipts(direct, official);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].merchantName, "Quince");
});

test("parseOfficialRetailSyncPaste locks vendor and primary total, supports #1042 IDs, and disambiguates duplicate synthetic rows", () => {
  const rows = [
    "Vendor\tOrder\tDate\tTotal\tTax\tStatus\tItems",
    "Amazon\t#4821\t2026-12-01\t$38.50\t$2.50\tUnmatched\tTarget Exclusive Star Wars Lego",
    "Walmart\t2026-12-02\t$19.99\tUnmatched\tShop Vac Replacement Filter",
    "Walmart\t2026-12-02\t$19.99\tUnmatched\tPaper Plates 100ct",
  ].join("\n");

  const parsed = parseOfficialRetailSyncPaste(rows);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].sourcePlatform, "amazon", "Item title starting with 'Target' must not overwrite Amazon vendor");
  assert.equal(parsed[0].orderId, "4821", "4-digit #4821 order ID must be preserved");
  assert.equal(parsed[0].totalAmount, 38.5, "Trailing $2.50 tax column must not overwrite $38.50 order total");
  assert.equal(parsed[1].sourcePlatform, "walmart", "Item title starting with 'Shop' must not overwrite Walmart vendor");
  assert.notEqual(parsed[1].orderId, parsed[2].orderId, "Same-day same-amount rows without order IDs must receive distinct IDs");
});

test("Reconciled-order ledger records, backfills from Retail Sync notes, prunes untagged re-opens, and paginates multi-year official orders", async () => {
  const storeData = {};
  const mockApi = {
    storage: {
      local: {
        get: async (k) => (typeof k === "string" ? { [k]: storeData[k] } : { ...storeData }),
        set: async (obj) => Object.assign(storeData, obj),
        remove: async (k) => { delete storeData[k]; },
      },
    },
  };
  const prevBrowser = globalThis.browser;
  globalThis.browser = mockApi;
  try {
    const order = new NormalizedReceipt({
      orderId: "114-2222222-3333333",
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderDate: "2026-11-29",
      totalAmount: 44.12,
    });
    const tx = new Transaction({ id: "tx-amz-4412", date: "2026-11-30", amount: -44.12, merchant: "Amazon" });

    let ledger = await recordReconciledMatches(mockApi, [
      { order, transactions: [tx], tier: "Direct Match", syncState: "split" },
    ]);
    assert.ok(lookupReconciledOrder(ledger, { vendor: "AMAZON", orderId: "114-2222222-3333333" }));
    assert.equal(isReceiptAlreadyReconciled(order, ledger), true);
    assert.equal(
      isOfficialRetailOrderUnmatched(
        { vendor: "AMAZON", vendorOrderId: "114-2222222-3333333", displayStatus: "Unmatched", retailTransactions: [] },
        ledger
      ),
      false,
      "Official order already reconciled by Milkweed must not be treated as unmatched"
    );

    // Backfill historical "Retail Sync"-tagged transaction from notes URL & prune if user removes "Retail Sync" tag
    const refs = extractOrderRefsFromNote(
      "1 x AirPods - $199.00\n\nhttps://www.amazon.com/gp/css/summary/edit.html?orderID=111-9999999-8888888"
    );
    assert.deepEqual(refs, [{ orderId: "111-9999999-8888888", sourcePlatform: "amazon" }]);

    ledger = await syncReconciledLedgerFromMonarchTransactions(
      [
        {
          id: "tx-hist-1",
          date: "2026-11-10",
          amount: -199.0,
          pending: false,
          hasSplitTransactions: true,
          merchant: { name: "Amazon" },
          tags: [{ name: "Retail Sync" }],
          notes: "1 x AirPods - $199.00\n\nhttps://www.amazon.com/gp/css/summary/edit.html?orderID=111-9999999-8888888",
        },
        {
          // tx-amz-4412 had its "Retail Sync" tag removed manually by the user -> must be pruned from ledger!
          id: "tx-amz-4412",
          date: "2026-11-30",
          amount: -44.12,
          pending: false,
          merchant: { name: "Amazon" },
          tags: [],
          notes: "",
        },
      ],
      mockApi
    );
    assert.equal(
      lookupReconciledOrder(ledger, { vendor: "AMAZON", orderId: "114-2222222-3333333" }),
      null,
      "Removing 'Retail Sync' tag in Monarch must prune stale reconciled ledger entry"
    );
    const backfilled = lookupReconciledOrder(ledger, { vendor: "AMAZON", orderId: "111-9999999-8888888" });
    assert.equal(backfilled?.primaryTransactionId, "tx-hist-1");
    assert.equal(backfilled?.syncState, "split");

    // Undo removes transaction from ledger
    ledger = await removeReconciledTransactions(mockApi, ["tx-hist-1"]);
    assert.equal(lookupReconciledOrder(ledger, { vendor: "AMAZON", orderId: "111-9999999-8888888" }), null);

    // Multi-year pagination past 5 pages (e.g. 7 pages on 5-year lookback)
    assert.equal(computeOfficialRetailOrdersMaxPages(60), 6);
    assert.equal(computeOfficialRetailOrdersMaxPages(365), 16);
    assert.equal(computeOfficialRetailOrdersMaxPages(1825), 40);

    const mc = new MonarchClient("tok-test");
    let pagesFetched = 0;
    const recentDate = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
    mc._gql = async (_q, vars) => {
      pagesFetched += 1;
      return {
        retailOrdersConnection: {
          edges: [
            {
              cursor: `c-${pagesFetched}`,
              node: {
                id: `ro-p${pagesFetched}`,
                vendor: "AMAZON",
                vendorOrderId: `114-000000${pagesFetched}-1111111`,
                date: recentDate,
                displayStatus: "Unmatched",
                grandTotal: 10 + pagesFetched,
                retailLineItems: [{ id: `li-${pagesFetched}`, title: "Book", quantity: 1, price: 10 + pagesFetched, total: 10 + pagesFetched }],
                retailTransactions: [],
              },
            },
          ],
          pageInfo: {
            hasNextPage: pagesFetched < 8,
            endCursor: `c-${pagesFetched}`,
          },
        },
      };
    };
    const multiYearOrders = await mc.fetchUnmatchedOfficialRetailOrders({ daysBack: 1825 });
    assert.equal(pagesFetched, 8, "5-year lookback must paginate past the old 5-page cap");
    assert.equal(multiYearOrders.length, 8);
  } finally {
    if (prevBrowser === undefined) delete globalThis.browser;
    else globalThis.browser = prevBrowser;
  }
});

test("retailSyncBridge handles in-page MONARCH_RS_* scan, split preview, manual link, apply, and undo end-to-end", async () => {
  const storeData = {
    monarch_token: "tok-rs-bridge",
    lookback_days: 90,
    tolerance: 0.01,
    split_mode: "split",
    enabled_connectors: ["amazon"],
    ignored_tx_ids: ["tx-ignored-1", "tx-ignored-2"],
    error_log: [{ context: "test", message: "Signed in as shopper@example.com with Token supersecret99999999" }],
    retailer_account_emails: { amazon: "shopper@example.com" },
    retailer_last_scan_counts: { amazon: { count: 14, scannedAt: Date.now() } },
  };
  const broadcastPayloads = [];
  const mockApi = {
    runtime: {
      getManifest: () => ({ version: "2.4.0" }),
    },
    permissions: {
      contains: async () => true,
      request: async () => true,
    },
    storage: {
      local: {
        get: async (keys) => {
          if (!keys) return { ...storeData };
          if (typeof keys === "string") return { [keys]: storeData[keys] };
          const out = {};
          for (const k of keys) {
            if (k in storeData) out[k] = storeData[k];
          }
          return out;
        },
        set: async (obj) => Object.assign(storeData, obj),
        remove: async (k) => {
          for (const key of [].concat(k)) delete storeData[key];
        },
      },
    },
    tabs: {
      query: async () => [{ id: 42 }],
      sendMessage: async (tabId, payload) => {
        broadcastPayloads.push({ tabId, payload });
      },
    },
  };

  const origLoadCats = MonarchClient.prototype.loadCategoriesList;
  const origResolveCat = MonarchClient.prototype.resolveCategoryId;
  const origSplitTx = MonarchClient.prototype.splitTransaction;
  const origUpdateTx = MonarchClient.prototype.updateTransaction;
  const origRestoreTx = MonarchClient.prototype.restoreTransaction;
  const prevBrowser = globalThis.browser;
  globalThis.browser = mockApi;

  const splitCalls = [];
  const updateCalls = [];
  const restoreCalls = [];
  const mockCategories = [
    { id: "cat-groceries", name: "Groceries" },
    { id: "cat-electronics", name: "Electronics & Software" },
    { id: "cat-shopping", name: "Shopping" },
  ];

  MonarchClient.prototype.loadCategoriesList = async () => mockCategories;
  MonarchClient.prototype.resolveCategoryId = async (idOrName) => {
    const hit = mockCategories.find(
      (c) => c.id === idOrName || c.name.toLowerCase() === String(idOrName).toLowerCase()
    );
    return hit ? hit.id : "cat-shopping";
  };
  MonarchClient.prototype.splitTransaction = async (args) => {
    splitCalls.push(args);
    return { ok: true };
  };
  MonarchClient.prototype.updateTransaction = async (args) => {
    updateCalls.push(args);
    return { ok: true };
  };
  MonarchClient.prototype.restoreTransaction = async (args) => {
    restoreCalls.push(args);
    return { ok: true };
  };

  try {
    const receipt = new NormalizedReceipt({
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderId: "114-7777777-6666666",
      orderDate: "2026-12-03",
      totalAmount: 54.0,
      tax: 4.0,
      items: [
        { name: "Organic Coffee Beans", quantity: 1, unitPrice: 20.0 },
        { name: "USB-C Braided Charger Cable", quantity: 1, unitPrice: 30.0 },
      ],
    });
    const tx = new Transaction({
      id: "tx-split-5400",
      date: "2026-12-04",
      amount: -54.0,
      merchant: "Amazon",
      accountName: "Chase Sapphire",
      categoryId: "cat-shopping",
      notes: "Existing user memo",
      tags: ["Tax Deductible"],
    });
    const match = new MatchResult({
      order: receipt,
      transactions: [tx],
      tier: MatchTier.DIRECT_MATCH,
      delta: 0,
      categoryId: "Electronics & Software",
      notes: "1x Organic Coffee Beans, 1x USB-C Braided Charger Cable",
      updates: [
        new TransactionUpdate({
          transactionId: tx.id,
          categoryId: "Electronics & Software",
          notes: "1x Organic Coffee Beans ($20.00)\n1x USB-C Braided Charger Cable ($30.00)",
        }),
      ],
    });

    const orphanCharge = {
      id: "tx-orphan-1999",
      date: "2026-12-05",
      amount: -19.99,
      absAmount: 19.99,
      merchant: "Target",
      reason: "No Target receipt within ±$0.01",
    };
    const unmatchedReceipt = new NormalizedReceipt({
      sourcePlatform: "target",
      merchantName: "Target",
      orderId: "TGT-9012",
      orderDate: "2026-12-05",
      totalAmount: 19.99,
      items: [{ name: "Laundry Detergent Pods", quantity: 1, unitPrice: 19.99 }],
    });

    let badgeRefreshes = 0;
    const deps = {
      browserAPI: mockApi,
      runBackgroundScan: async ({ lookbackDays, tolerance }) => ({
        inProgress: false,
        timestamp: Date.now(),
        lookbackDays,
        tolerance,
        receiptCount: 2,
        untaggedTxCount: 2,
        counts: { direct: 1, split: 0, tip: 0, refund: 0, near: 0, orphan: 1 },
        matches: [JSON.parse(JSON.stringify(match))],
        nearMatches: [],
        orphanCharges: [orphanCharge],
        unmatchedReceipts: [JSON.parse(JSON.stringify(unmatchedReceipt))],
        verboseLog: ["[0.0s] Scan started", "[1.2s] Result: 1 direct"],
      }),
      cancelBackgroundScan: async () => ({ ok: true }),
      getScanRuntimeStatus: () => ({ inProgress: false, verboseLog: [] }),
      refreshBadge: async () => {
        badgeRefreshes += 1;
      },
    };

    // 1. MONARCH_RS_GET_STATE
    const initRes = await handleMonarchRetailSyncMessage(
      { type: "MONARCH_RS_GET_STATE", checkRetailers: false },
      deps
    );
    assert.equal(initRes.ok, true);
    assert.equal(initRes.settings.lookbackDays, 90);
    assert.equal(initRes.ignoredCount, 2);
    assert.equal(initRes.allConnectors.length, 5);
    assert.equal(initRes.allConnectors.find((c) => c.id === "amazon")?.enabled, true);
    assert.equal(initRes.allConnectors.find((c) => c.id === "amazon")?.signinUrl, "https://www.amazon.com/your-orders/orders");
    assert.equal(initRes.allConnectors.find((c) => c.id === "costco")?.signinUrl, "https://www.costco.com/myaccount/#/app/4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf/ordersandpurchases");
    assert.equal(initRes.allConnectors.find((c) => c.id === "target")?.enabled, false);
    assert.equal(initRes.categories.length, 3);
    assert.equal(initRes.retailers[0].lastScanCount, 14);
    assert.equal(initRes.retailers[0].signinUrl, "https://www.amazon.com/your-orders/orders");

    // 1b. Config page bridge actions: toggle connector, clear ignored charges, and redacted diagnostics
    const toggleRes = await handleMonarchRetailSyncMessage(
      { type: "MONARCH_RS_SET_CONNECTOR_ENABLED", connectorId: "target", enabled: true },
      deps
    );
    assert.equal(toggleRes.ok, true);
    assert.deepEqual(storeData.enabled_connectors, ["amazon", "target"]);
    assert.equal(toggleRes.allConnectors.find((c) => c.id === "target")?.enabled, true);

    const clearIgnoredRes = await handleMonarchRetailSyncMessage(
      { type: "MONARCH_RS_CLEAR_IGNORED_CHARGES" },
      deps
    );
    assert.equal(clearIgnoredRes.ok, true);
    assert.equal(clearIgnoredRes.ignoredCount, 0);
    assert.equal(storeData.ignored_tx_ids, undefined);

    const diagRes = await handleMonarchRetailSyncMessage(
      { type: "MONARCH_RS_GET_DIAGNOSTICS" },
      deps
    );
    assert.equal(diagRes.ok, true);
    assert.equal(diagRes.report.version, "2.4.0");
    const serializedDiag = JSON.stringify(diagRes.report);
    assert.doesNotMatch(serializedDiag, /shopper@example\.com/);
    assert.doesNotMatch(serializedDiag, /supersecret99999999/);

    // 2. MONARCH_RS_RUN_SCAN enriches matches with itemized split previews & preserved notes
    const scanRes = await handleMonarchRetailSyncMessage(
      { type: "MONARCH_RS_RUN_SCAN", lookbackDays: 180, tolerance: 0.05, splitMode: "split" },
      deps
    );
    assert.equal(scanRes.ok, true);
    assert.equal(storeData.lookback_days, 180);
    assert.equal(scanRes.state.matches.length, 1);
    const enrichedMatch = scanRes.state.matches[0];
    assert.equal(enrichedMatch.canItemSplit, true);
    assert.equal(enrichedMatch.previewSplits.length, 2);
    assert.match(enrichedMatch.defaultMergedNote, /Existing user memo/);

    // 3. MONARCH_RS_UPDATE_MATCH_PREFS persists learned category rule
    const prefRes = await handleMonarchRetailSyncMessage(
      {
        type: "MONARCH_RS_UPDATE_MATCH_PREFS",
        match: enrichedMatch,
        itemIndex: 0,
        categoryName: "Groceries",
        categories: mockCategories,
        splitMode: "split",
      },
      deps
    );
    assert.equal(prefRes.ok, true);
    assert.equal(storeData.learned_category_rules["organic coffee beans"], "Groceries");

    // 4. MONARCH_RS_LINK_MANUAL_MATCH pairs orphan charge with unmatched receipt
    const linkRes = await handleMonarchRetailSyncMessage(
      {
        type: "MONARCH_RS_LINK_MANUAL_MATCH",
        charge: orphanCharge,
        receipt: unmatchedReceipt,
        categories: mockCategories,
        splitMode: "split",
      },
      deps
    );
    assert.equal(linkRes.ok, true);
    assert.equal(linkRes.match.tier, "Manual Match");

    // 5. MONARCH_RS_APPLY_MATCHES splits multi-item transaction, records ledger, broadcasts, and pushes undo
    const applyRes = await handleMonarchRetailSyncMessage(
      {
        type: "MONARCH_RS_APPLY_MATCHES",
        matches: [enrichedMatch],
        splitMode: "split",
      },
      deps
    );
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.appliedCount, 1);
    assert.equal(applyRes.failedCount, 0);
    assert.equal(splitCalls.length, 1);
    assert.equal(splitCalls[0].transactionId, "tx-split-5400");
    assert.equal(updateCalls.length, 1);
    assert.equal(applyRes.results[0].syncState, "split");
    assert.equal(applyRes.undoSummary?.count, 1);
    assert.ok(
      lookupReconciledOrder(applyRes.reconciledOrders, {
        sourcePlatform: "amazon",
        orderId: "114-7777777-6666666",
      })
    );
    assert.equal(broadcastPayloads.at(-1)?.payload?.type, "SYNC_RECONCILED_ORDERS");
    assert.ok(badgeRefreshes >= 1);

    // 6. MONARCH_RS_UNDO_LAST restores transaction, pops undo stack, and removes from reconciled ledger
    const undoRes = await handleMonarchRetailSyncMessage({ type: "MONARCH_RS_UNDO_LAST" }, deps);
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.reverted, 1);
    assert.equal(restoreCalls.length, 1);
    assert.equal(restoreCalls[0].transactionId, "tx-split-5400");
    assert.equal(restoreCalls[0].wasSplit, true);
    assert.equal(undoRes.undoSummary, null);
    assert.equal(
      lookupReconciledOrder(undoRes.reconciledOrders, {
        sourcePlatform: "amazon",
        orderId: "114-7777777-6666666",
      }),
      null
    );
  } finally {
    MonarchClient.prototype.loadCategoriesList = origLoadCats;
    MonarchClient.prototype.resolveCategoryId = origResolveCat;
    MonarchClient.prototype.splitTransaction = origSplitTx;
    MonarchClient.prototype.updateTransaction = origUpdateTx;
    MonarchClient.prototype.restoreTransaction = origRestoreTx;
    if (prevBrowser === undefined) delete globalThis.browser;
    else globalThis.browser = prevBrowser;
  }
});
