import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";
import { TargetConnector } from "../../extension/src/connectors/targetConnector.js";
import { WalmartConnector } from "../../extension/src/connectors/walmartConnector.js";
import { filterScanLogLines, createScanLogPanel } from "../../extension/src/popup/scanLogPanel.js";
import { runBackgroundScan } from "../../extension/src/background/serviceWorker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_SRC_DIR = path.resolve(__dirname, "../../extension/src");

const ORIGINAL_GLOBALS = {
  chrome: globalThis.chrome,
  browser: globalThis.browser,
  fetch: globalThis.fetch,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  localStorage: globalThis.localStorage,
};

afterEach(() => {
  for (const [k, v] of Object.entries(ORIGINAL_GLOBALS)) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
});

test("CostcoConnector: chunks 5-year `query receipts`, hydrates warehouse barcodes from summary, and paginates `getOnlineOrders` even when server batch < pageSize", async () => {
  const mkJwt = () => {
    const hdr = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "member", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    return `${hdr}.${body}.sig`;
  };
  const validJwt = mkJwt();

  globalThis.browser = {
    cookies: { getAll: async () => [] },
    tabs: {
      query: async () => [{ id: 1, url: "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases" }],
      sendMessage: async (_tabId, msg) => {
        if (msg.type === "COSTCO_SESSION_SYNC") {
          return { ok: true, idToken: validJwt, clientID: "client-1", warehouseNumber: "847" };
        }
        return { ok: false };
      },
    },
  };

  const recentIso = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10);
  const oldWhIso = new Date(Date.now() - 1500 * 86_400_000).toISOString().slice(0, 10); // ~4.1 years ago
  const summaryWhIso = new Date(Date.now() - 200 * 86_400_000).toISOString().slice(0, 10);
  const onlineIso = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);

  const onlinePages = [
    Array.from({ length: 10 }, (_, i) => ({
      orderHeaderId: `OH-1-${i}`,
      orderPlacedDate: onlineIso,
      orderNumber: `ON-1-${i}`,
      orderTotal: 25 + i,
      orderLineItems: [{ itemNumber: `SKU-${i}`, itemDescription: `Online Item P1 ${i}` }],
    })),
    Array.from({ length: 5 }, (_, i) => ({
      orderHeaderId: `OH-2-${i}`,
      orderPlacedDate: onlineIso,
      orderNumber: `ON-2-${i}`,
      orderTotal: 45 + i,
      orderLineItems: [{ itemNumber: `SKU2-${i}`, itemDescription: `Online Item P2 ${i}` }],
    })),
  ];

  const receiptChunkCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const payload = JSON.parse(opts.body || "{}");
    const q = String(payload.query || "");
    const vars = payload.variables || {};

    if (/\bquery\s+receipts\s*\(/.test(q)) {
      receiptChunkCalls.push({ startDate: vars.startDate, endDate: vars.endDate });
      const rows = [];
      if (vars.endDate >= recentIso && vars.startDate <= recentIso) {
        rows.push({
          documentType: "WarehouseReceipt",
          receiptType: "In-Warehouse",
          transactionBarcode: "WH-RECENT-1",
          transactionDate: recentIso,
          total: 50.0,
          itemArray: [{ itemNumber: "1", itemDescription01: "RECENT WH", unit: 1, amount: 50.0 }],
        });
      }
      if (vars.endDate >= oldWhIso && vars.startDate <= oldWhIso) {
        rows.push({
          documentType: "WarehouseReceipt",
          receiptType: "In-Warehouse",
          transactionBarcode: "WH-OLD-1500D",
          transactionDate: oldWhIso,
          total: 99.0,
          itemArray: [{ itemNumber: "2", itemDescription01: "4YO WH RECEIPT", unit: 1, amount: 99.0 }],
        });
      }
      return { ok: true, status: 200, url, json: async () => ({ data: { receipts: rows } }) };
    }

    if (q.includes("receiptsWithCounts") && !q.includes("$barcode")) {
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({
          data: {
            receiptsWithCounts: {
              receipts: [
                {
                  receiptType: "In-Warehouse",
                  documentType: "WarehouseReceipt",
                  transactionBarcode: "WH-SUMMARY-ONLY",
                },
              ],
            },
          },
        }),
      };
    }

    if (q.includes("receiptsWithCounts") && q.includes("$barcode") && vars.barcode === "WH-SUMMARY-ONLY") {
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({
          data: {
            receiptsWithCounts: {
              receipts: [
                {
                  documentType: "WarehouseReceipt",
                  receiptType: "In-Warehouse",
                  transactionBarcode: "WH-SUMMARY-ONLY",
                  transactionDate: summaryWhIso,
                  total: 74.25,
                  itemArray: [{ itemNumber: "3", itemDescription01: "SUMMARY HYDRATED", unit: 1, amount: 74.25 }],
                },
              ],
            },
          },
        }),
      };
    }

    if (q.includes("getOnlineOrders")) {
      const inWindow = onlineIso >= vars.startDate && onlineIso <= vars.endDate;
      const batch = inWindow && vars.pageNumber >= 1 && vars.pageNumber <= onlinePages.length
        ? onlinePages[vars.pageNumber - 1]
        : [];
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({
          data: {
            getOnlineOrders: {
              pageNumber: vars.pageNumber,
              pageSize: vars.pageSize,
              totalNumberOfRecords: inWindow ? 15 : 0,
              bcOrders: batch,
            },
          },
        }),
      };
    }

    return { ok: false, status: 404, url, json: async () => ({}) };
  };

  const conn = new CostcoConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 1825 });

  assert.ok(receiptChunkCalls.length >= 4, "Should query multiple <=1y chunks across 5-year lookback");
  assert.ok(receipts.some((r) => r.orderId === "WH-OLD-1500D"), "Must include 4+ year old warehouse receipt");
  assert.ok(receipts.some((r) => r.orderId === "WH-SUMMARY-ONLY"), "Must hydrate missing warehouse barcode from summary");
  assert.equal(
    receipts.filter((r) => r.orderId.startsWith("ON-")).length,
    15,
    "Must paginate page 2 of getOnlineOrders even when page 1 returned 10 < pageSize(50)"
  );
});

test("TargetConnector: falls back to guest_order_aggregations when post_orders repeats page 1 IDs before cutoff", async () => {
  const mkOrder = (id, daysAgo) => ({
    order_number: id,
    placed_date: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    summary: { grand_total: "25.00" },
    order_lines: [{ order_line_id: `L-${id}`, quantity: 1, item: { description: `Item ${id}` } }],
  });

  const postOrdersPage1 = Array.from({ length: 20 }, (_, i) => mkOrder(`PO-1-${i}`, 5 + i));
  const guestAggPage1 = postOrdersPage1;
  const guestAggPage2 = Array.from({ length: 20 }, (_, i) => mkOrder(`GA-2-${i}`, 80 + i));

  globalThis.browser = { cookies: { getAll: async () => [] }, tabs: { query: async () => [] } };
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/orders/active")) {
      return { ok: true, status: 200, url: u.href, json: async () => ({ orders: [] }) };
    }
    if (u.searchParams.get("order_purchase_type") === "STORE") {
      return { ok: true, status: 200, url: u.href, json: async () => ({ orders: [] }) };
    }
    if (u.pathname.includes("/post_orders/v1/orders/history")) {
      // Simulate server ignoring page_number and repeating page 1!
      return { ok: true, status: 200, url: u.href, json: async () => ({ orders: postOrdersPage1 }) };
    }
    if (u.pathname.includes("/guest_order_aggregations/v1/order_history")) {
      const page = Number(u.searchParams.get("page_number") || "1");
      return {
        ok: true,
        status: 200,
        url: u.href,
        json: async () => ({ orders: page === 1 ? guestAggPage1 : page === 2 ? guestAggPage2 : [] }),
      };
    }
    return { ok: false, status: 404, url: u.href, json: async () => ({}) };
  };

  const conn = new TargetConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 1825 });
  assert.equal(receipts.length, 40, `Expected 40 unique orders after fallback to guest_order_aggregations, got ${receipts.length}`);
});

test("WalmartConnector: falls back to WALMART_DOM_SCRAPE when SSR /orders returns an empty registered Next.js shell", async () => {
  const recentIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const emptyRegisteredShell = `
    <html><body>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { initialData: { authFrame: { isLoggedIn: true, userType: "REGISTERED" } } } },
      })}</script>
    </body></html>
  `;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/orchestra/cph/graphql")) {
      return { ok: false, status: 400, url: u, headers: { get: () => "application/json" }, text: async () => '{"errors":[{"message":"PersistedQueryNotFound"}]}' };
    }
    return {
      ok: true,
      status: 200,
      url: "https://www.walmart.com/orders",
      headers: { get: () => "text/html" },
      text: async () => emptyRegisteredShell,
    };
  };

  let scrapedCalls = 0;
  globalThis.browser = {
    cookies: { getAll: async () => [{ name: "type", value: "REGISTERED" }, { name: "CID", value: "1234567890abcdef" }, { name: "hasCID", value: "true" }] },
    tabs: {
      query: async () => [{ id: 88, url: "https://www.walmart.com/orders" }],
      sendMessage: async (_tabId, msg) => {
        if (msg.type === "WALMART_DOM_SCRAPE") {
          scrapedCalls += 1;
          return {
            ok: true,
            orders: [
              {
                orderId: "WM-DOM-555",
                orderDate: recentIso,
                totalAmount: 63.45,
                items: [{ productName: "Paper Towels", quantity: 2, unitPrice: 15.0 }],
              },
            ],
          };
        }
        return { ok: false, status: 200, url: "https://www.walmart.com/orders", contentType: "text/html", text: emptyRegisteredShell };
      },
    },
  };

  const conn = new WalmartConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 365 });
  assert.ok(scrapedCalls >= 1, "Must invoke WALMART_DOM_SCRAPE when SSR shell contains 0 orders");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].orderId, "WM-DOM-555");
  assert.equal(receipts[0].totalAmount, 63.45);
});

test("ServiceWorker retains >60 scan log lines end-to-end without slicing", async () => {
  const storageData = {
    monarch_token: "test-monarch-token-valid-12345",
    enabled_connectors: ["target"],
  };
  globalThis.browser = {
    storage: {
      local: {
        get: async (keys) => {
          const arr = Array.isArray(keys) ? keys : keys ? [keys] : Object.keys(storageData);
          return Object.fromEntries(arr.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
        },
        set: async (obj) => Object.assign(storageData, obj),
        remove: async (keys) => {
          for (const k of [].concat(keys)) delete storageData[k];
        },
      },
    },
    tabs: { query: async () => [] },
    cookies: { getAll: async () => [] },
    runtime: { sendMessage: async () => {}, getPlatformInfo: () => {} },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {}, setTitle: () => {} },
  };

  // Emit 85 Target pages (generating >85 lines across pagination + Monarch)
  const mkOrder = (id, daysAgo) => ({
    order_number: id,
    placed_date: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    summary: { grand_total: "12.00" },
    order_lines: [{ order_line_id: `L-${id}`, quantity: 1, item: { description: `Item ${id}` } }],
  });

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.monarch.com/graphql")) {
      const body = JSON.parse(opts.body || "{}");
      if (body.query?.includes("allTransactions")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { allTransactions: { totalCount: 0, results: [] } } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: { retailOrdersConnection: { edges: [], pageInfo: { hasNextPage: false } } } }) };
    }
    if (u.includes("/post_orders/v1/orders/history")) {
      const parsedUrl = new URL(u);
      const kind = parsedUrl.searchParams.get("order_purchase_type") || "ONLINE";
      const page = Number(parsedUrl.searchParams.get("page_number") || "1");
      if (page <= 160) {
        return {
          ok: true,
          status: 200,
          url: u,
          json: async () => ({ orders: [mkOrder(`T-${kind}-${page}`, page)] }),
        };
      }
      return { ok: true, status: 200, url: u, json: async () => ({ orders: [] }) };
    }
    if (u.includes("/post_orders/")) {
      return { ok: true, status: 200, url: u, json: async () => ({ orders: [] }) };
    }
    return { ok: false, status: 404, url: u, json: async () => ({}) };
  };

  // Emit enough pages to trigger > 60 log lines (>13 page-5 logs + other logs);
  // Wait: Target logs every 5th page -> let's also count lines from the state.
  // 310 / 5 = 62 progress lines? Or trigger via runBackgroundScan!
  const finalState = await runBackgroundScan({ lookbackDays: 1825, tolerance: 0.01 });
  assert.ok(finalState.verboseLog.length > 60, `Expected >60 log lines preserved, got ${finalState.verboseLog.length}`);
  assert.match(finalState.verboseLog[0], /^\[0\.0s\] Background scan started/, "Line 0 must never be sliced away");

  // Verify the code itself has zero slice(-60) truncations anywhere in serviceWorker.js or popup.js
  const swSrc = fs.readFileSync(path.join(EXT_SRC_DIR, "background/serviceWorker.js"), "utf8");
  const popupSrc = fs.readFileSync(path.join(EXT_SRC_DIR, "popup/popup.js"), "utf8");
  assert.doesNotMatch(swSrc, /slice\(-60\)/, "serviceWorker.js must retain full verboseLog without .slice(-60)");
  assert.doesNotMatch(popupSrc, /slice\(-60\)/, "popup.js must retain full verboseLog without .slice(-60)");
});

test("scanLogPanel: filters by category pills & search tokens, toggles Copy all, and copies filtered text", async () => {
  const sampleLines = [
    "[0.0s] Background scan started (lookback: 1825d, tolerance: ±$0.01).",
    "[0.1s] Amazon: starting receipt fetch (1825d lookback)...",
    "[1.2s] Target (online): 40 receipt(s) from /post_orders/v1/orders/history (3 page(s), empty_page).",
    "[2.4s] Walmart: skipped 2 order(s) without a readable date.",
    "[3.5s] Monarch: fetched 120 transaction(s) in window.",
    "[4.0s] Result: 5 direct, 0 split, 0 tip, 0 refund, 1 near-match, 2 unmatched.",
  ];

  assert.equal(filterScanLogLines(sampleLines, { category: "all", query: "" }).length, 6);
  assert.equal(filterScanLogLines(sampleLines, { category: "retailers" }).length, 3);
  assert.equal(filterScanLogLines(sampleLines, { category: "monarch" }).length, 2);
  assert.deepEqual(
    filterScanLogLines(sampleLines, { category: "issues" }),
    ["[2.4s] Walmart: skipped 2 order(s) without a readable date."]
  );
  assert.deepEqual(
    filterScanLogLines(sampleLines, { category: "all", query: "target empty" }),
    ["[1.2s] Target (online): 40 receipt(s) from /post_orders/v1/orders/history (3 page(s), empty_page)."]
  );

  // Build minimal mock DOM to verify UI controller wiring
  const mkEl = (tag, attrs = {}) => {
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      attributes: { ...attrs },
      children: [],
      hidden: false,
      value: "",
      textContent: "",
      tabIndex: 0,
      scrollTop: 0,
      scrollHeight: 100,
      getAttribute(k) { return this.attributes[k] ?? null; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      dispatch(evt, eventObj = {}) {
        for (const fn of listeners.get(evt) || []) fn(eventObj);
      },
      querySelectorAll() { return []; },
      focus() {},
    };
    return el;
  };

  const chipAll = mkEl("button", { "data-log-filter": "all", "aria-pressed": "true" });
  const chipIssues = mkEl("button", { "data-log-filter": "issues", "aria-pressed": "false" });
  const filterGroupEl = mkEl("div");
  filterGroupEl.querySelectorAll = (sel) => (sel.includes("data-log-filter") ? [chipAll, chipIssues] : [chipAll, chipIssues]);
  const filterInputEl = mkEl("input");
  const countEl = mkEl("span");
  const logEl = mkEl("pre");
  const wrapEl = mkEl("div");
  const copyAllBtn = mkEl("button");
  copyAllBtn.hidden = true;
  const statusEl = mkEl("span");

  const copiedCalls = [];
  const panel = createScanLogPanel({
    wrapEl,
    logEl,
    toolbarEl: filterGroupEl,
    filterInputEl,
    filterGroupEl,
    countEl,
    copyAllBtn,
    statusEl,
    copyFn: async (_btn, text, label) => copiedCalls.push({ text, label }),
  });

  panel.setLines(sampleLines);
  assert.equal(countEl.textContent, "6 lines");
  assert.equal(copyAllBtn.hidden, true);
  assert.equal(panel.getCopyText().split("\n").length, 6);

  // Activate Issues filter pill
  chipIssues.dispatch("click");
  assert.equal(chipIssues.getAttribute("aria-pressed"), "true");
  assert.equal(chipAll.getAttribute("aria-pressed"), "false");
  assert.equal(countEl.textContent, "1 / 6");
  assert.equal(copyAllBtn.hidden, false, "Copy all button must appear when log is filtered");
  assert.equal(panel.getCopyText(), "[2.4s] Walmart: skipped 2 order(s) without a readable date.");

  // Copy all grabs all 6 lines even while filtered
  await copyAllBtn.dispatch("click");
  assert.equal(copiedCalls.length, 1);
  assert.equal(copiedCalls[0].text.split("\n").length, 6);

  // Search query narrows further to empty state
  filterInputEl.value = "nonexistent-token";
  filterInputEl.dispatch("input");
  assert.equal(logEl.textContent, "No matching lines.");
  assert.equal(countEl.textContent, "0 / 6");
});

test("monarchRetailSyncPage includes modern filter chips, search input, Copy text, and Copy all controls", () => {
  const rsSrc = fs.readFileSync(path.join(EXT_SRC_DIR, "content/monarchRetailSyncPage.js"), "utf8");
  assert.match(rsSrc, /mw-rs-log-filter-input/);
  assert.match(rsSrc, /mw-rs-log-chips/);
  assert.match(rsSrc, /"Retailers"/);
  assert.match(rsSrc, /"Monarch"/);
  assert.match(rsSrc, /"Issues"/);
  assert.match(rsSrc, /"Copy all"/);
  assert.match(rsSrc, /mw-rs-log-status/);
  assert.match(rsSrc, /mw-rs-export-csv/);
  assert.match(rsSrc, /mw-rs-print-ledger/);
  assert.match(rsSrc, /mw-rs-refresh-btn/);
  assert.match(rsSrc, /exportCpaItemizedCsv/);
  assert.match(rsSrc, /printReconciliationLedger/);
});

test("Walmart fixes: captures yearless DOM dates, purchaseDate/totals/lineItems, _next/data buildId, and emits verbose logs", async () => {
  const proxyCode = fs.readFileSync(path.join(EXT_SRC_DIR, "content/retailerProxy.js"), "utf8");
  const today = new Date();
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthDayNoYear = `${monthNames[today.getMonth()]} ${today.getDate()}`;

  // 1. Test WALMART_DOM_SCRAPE with a card missing a 4-digit year ("Dec 22")
  let proxyListener = null;
  const orderLink = {
    getAttribute: (k) => (k === "href" ? "/orders/20001234567890" : null),
    querySelector: () => null,
    parentElement: {
      textContent: `Delivered ${monthDayNoYear} Order #20001234567890 Total $38.92 Paper Towels`,
      querySelectorAll: () => [{ tagName: "SPAN", textContent: "Paper Towels", getAttribute: () => null }],
    },
  };
  const domSandbox = {
    console,
    Date,
    URL,
    RegExp,
    JSON,
    setTimeout,
    clearTimeout,
    document: {
      title: "Purchase History - Walmart.com",
      cookie: "",
      body: { textContent: "Your purchases" },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes("/orders/") ? [orderLink] : []),
    },
    location: { protocol: "https:", hostname: "www.walmart.com", href: "https://www.walmart.com/orders" },
    browser: {
      runtime: {
        id: "milkweed-ext",
        getURL: (p) => `chrome-extension://milkweed-ext/${p || ""}`,
        onMessage: { addListener: (fn) => { proxyListener = fn; } },
      },
    },
  };
  domSandbox.globalThis = domSandbox;
  vm.runInNewContext(proxyCode, domSandbox);
  const domRes = await proxyListener({ type: "WALMART_DOM_SCRAPE" }, { id: "milkweed-ext" });
  assert.equal(domRes.ok, true);
  assert.equal(domRes.orders.length, 1, "Yearless current-year date must be scraped from Walmart card");
  assert.equal(domRes.orders[0].orderId, "20001234567890");
  assert.equal(domRes.orders[0].totalAmount, 38.92);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(domRes.orders[0].orderDate));

  // 2. Test _next/data/<buildId>/orders.json fallback + purchaseDate/totals/lineItems + verbose log lines
  const emptySsrHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    buildId: "wm-build-42",
    props: { pageProps: { initialData: { authFrame: { isLoggedIn: true, userType: "REGISTERED" } } } },
  })}</script></body></html>`;
  const recentIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

  globalThis.browser = {
    permissions: { contains: async () => true },
    cookies: { getAll: async () => [{ name: "type", value: "REGISTERED" }, { name: "hasCID", value: "true" }] },
    tabs: { query: async () => [] },
  };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/orchestra/cph/graphql")) {
      return { ok: false, status: 412, url: u, headers: { get: () => "application/json" }, text: async () => "{}" };
    }
    if (u.includes("/_next/data/wm-build-42/orders.json")) {
      return {
        ok: true,
        status: 200,
        url: u,
        headers: { get: () => "application/json" },
        json: async () => ({
          pageProps: {
            initialData: {
              data: {
                purchaseHistoryV2: {
                  orders: [
                    {
                      purchaseOrderId: "WM-NEXTDATA-1",
                      purchaseDate: recentIso,
                      totals: { grandTotal: 51.2 },
                      lineItems: [{ name: "Coffee Beans", qty: 2, unitPrice: 12.5 }],
                    },
                  ],
                },
              },
            },
          },
        }),
      };
    }
    return { ok: true, status: 200, url: "https://www.walmart.com/orders", headers: { get: () => "text/html" }, text: async () => emptySsrHtml };
  };

  const logs = [];
  const wm = new WalmartConnector();
  const receipts = await wm.fetchRecentReceipts({ lookbackDays: 30, onProgress: (m) => logs.push(m) });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].orderId, "WM-NEXTDATA-1");
  assert.equal(receipts[0].totalAmount, 51.2);
  assert.equal(receipts[0].lineItems[0].quantity, 2);
  assert.ok(logs.some((l) => /auth check — permission=true/i.test(l)));
  assert.ok(logs.some((l) => /HTTP 412/.test(l)));
  assert.ok(logs.some((l) => /_next\/data JSON/.test(l)));
});

test("Costco fixes: ignores expired cookie JWT, retries HTTP 401 via autoTab MSAL refresh, falls back to slash receipts & RECEIPT/ALL summary, and logs verbose telemetry", async () => {
  const mkJwt = (expOffsetSec) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "member", exp: Math.floor(Date.now() / 1000) + expOffsetSec })).toString("base64url");
    return `${hdr}.${body}.sig`;
  };
  const expiredCookieJwt = mkJwt(-3600);
  const freshTabJwt = mkJwt(3600);
  const recentIso = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);

  let tabCreated = 0;
  let removedTabs = [];
  globalThis.browser = {
    permissions: { contains: async () => true },
    cookies: {
      getAll: async () => [
        { name: "idToken", value: expiredCookieJwt },
        { name: "WC_PERSISTENT", value: "session-cookie-val-1234" },
      ],
    },
    tabs: {
      query: async () => [],
      create: async () => {
        tabCreated += 1;
        return { id: 707, status: "complete", url: "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases" };
      },
      get: async (id) => ({ id, status: "complete", url: "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases" }),
      remove: async (id) => removedTabs.push(id),
      sendMessage: async (_id, msg) => {
        if (msg.type === "COSTCO_SESSION_SYNC") {
          return {
            ok: true,
            idToken: freshTabJwt,
            clientID: "wcs-12345678",
            warehouseNumber: "847",
            diag: { msalStatus: 200, hadExpiredJwt: true, hasRefreshToken: true },
          };
        }
        return { ok: false };
      },
    },
  };

  let isoReceiptsCalls = 0;
  let slashReceiptsCalls = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const hdrs = Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    // Expired token MUST NOT be accepted even if sent directly
    if (hdrs["costco-x-authorization"] !== `Bearer ${freshTabJwt}`) {
      return { ok: false, status: 401, url, text: async () => '{"error":"expired"}' };
    }
    const payload = JSON.parse(opts.body || "{}");
    const q = String(payload.query || "");
    const vars = payload.variables || {};
    if (/\bquery\s+receipts\s*\(/.test(q)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(vars.startDate))) {
        isoReceiptsCalls += 1;
        return { ok: true, status: 200, url, json: async () => ({ data: { receipts: null }, errors: [{ message: "Use MM/DD/YYYY" }] }) };
      }
      slashReceiptsCalls += 1;
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({
          data: {
            receipts: [
              {
                documentType: "WarehouseReceipt",
                receiptType: "In-Warehouse",
                transactionBarcode: "COSTCO-SLASH-1",
                transactionDate: recentIso,
                total: 88.5,
                itemArray: [{ itemNumber: "101", itemDescription01: "KS OLIVE OIL", unit: 1, amount: 88.5 }],
              },
            ],
          },
        }),
      };
    }
    if (q.includes("receiptsWithCounts") && !q.includes("$barcode")) {
      return { ok: true, status: 200, url, json: async () => ({ data: { receiptsWithCounts: { receipts: [] } } }) };
    }
    if (q.includes("getOnlineOrders")) {
      return { ok: true, status: 200, url, json: async () => ({ data: { getOnlineOrders: { totalNumberOfRecords: 0, bcOrders: [] } } }) };
    }
    return { ok: false, status: 404, url, json: async () => ({}) };
  };

  const logs = [];
  const conn = new CostcoConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 30, onProgress: (m) => logs.push(m) });
  assert.equal(tabCreated, 1, "Expired cookie JWT must trigger background tab MSAL sync");
  assert.equal(isoReceiptsCalls, 1, "Must not repeat identical ISO query twice for <= 3y lookback");
  assert.equal(slashReceiptsCalls, 1, "Must fall back to MM/DD/YYYY format on query receipts");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].orderId, "COSTCO-SLASH-1");
  assert.deepEqual(removedTabs, [707]);
  assert.ok(logs.some((l) => /expired cookie JWT ignored/.test(l)));
  assert.ok(logs.some((l) => /msalHTTP=200/.test(l)));
  assert.ok(logs.some((l) => /query receipts\): returned 1/.test(l)));
});
