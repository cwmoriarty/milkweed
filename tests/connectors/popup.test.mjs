import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { ShopAppConnector } from "../../extension/src/connectors/shopAppConnector.js";
import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";
import { ConnectorRegistry } from "../../extension/src/connectors/registry.js";
import { NormalizedReceipt } from "../../extension/src/engine/models.js";
import { MonarchClient } from "../../extension/src/clients/monarchClient.js";
import { AmazonClient } from "../../extension/src/clients/amazonClient.js";
import { handleMonarchRetailSyncMessage } from "../../extension/src/background/retailSyncBridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../../extension");

const ORIGINAL_GLOBALS = { chrome: globalThis.chrome, browser: globalThis.browser, fetch: globalThis.fetch };
afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_GLOBALS)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

test("Consolidated Monarch launcher: toolbar icon focuses Monarch & SPA-navigates to Milkweed, or opens Monarch directly", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));
  assert.equal(manifest.action.default_popup, undefined);
  assert.ok(manifest.action.default_title);

  const { openOrFocusMilkweedTab, openPermissionsHelperTab } = await import(
    "../../extension/src/background/serviceWorker.js"
  );

  const store = {};
  const calls = { created: [], updated: [], focused: [], sent: [] };
  let queryTabs = [];
  let savedTabLookup = null;
  let sendMessageResult = { ok: true };

  globalThis.browser = {
    runtime: { getURL: (p) => `chrome-extension://milkweed/${p}` },
    storage: {
      local: {
        get: async (k) => (typeof k === "string" ? { [k]: store[k] } : { ...store }),
        set: async (obj) => Object.assign(store, obj),
      },
    },
    tabs: {
      query: async () => queryTabs,
      get: async (id) => (savedTabLookup && savedTabLookup.id === id ? savedTabLookup : null),
      create: async ({ url }) => {
        const tab = { id: 42, windowId: 7, url };
        calls.created.push(tab);
        return tab;
      },
      update: async (id, opts) => {
        calls.updated.push({ id, opts });
        return { id, ...opts };
      },
      sendMessage: async (id, msg) => {
        calls.sent.push({ id, msg });
        if (sendMessageResult instanceof Error) throw sendMessageResult;
        return sendMessageResult;
      },
    },
    windows: {
      update: async (windowId, opts) => {
        calls.focused.push({ windowId, opts });
      },
    },
  };

  // 1. No Monarch tab open -> opens Monarch directly on Retail Sync
  const created = await openOrFocusMilkweedTab();
  assert.equal(created.id, 42);
  assert.equal(created.url, "https://app.monarch.com/transactions/retail-sync");
  assert.equal(store.milkweed_monarch_tab_id, 42);
  assert.equal(calls.created.length, 1);

  // 2. Monarch tab open on /dashboard -> focuses it and SPA-navigates via MILKWEED_NAVIGATE without reloading
  queryTabs = [{ id: 10, windowId: 2, active: true, url: "https://app.monarch.com/dashboard" }];
  const focused = await openOrFocusMilkweedTab();
  assert.equal(focused.id, 10);
  assert.deepEqual(calls.updated.at(-1), { id: 10, opts: { active: true } });
  assert.deepEqual(calls.focused.at(-1), { windowId: 2, opts: { focused: true } });
  assert.deepEqual(calls.sent.at(-1), {
    id: 10,
    msg: { type: "MILKWEED_NAVIGATE", route: "/transactions/retail-sync" },
  });

  // 3. Monarch tab already on Milkweed Map -> focuses it and preserves current Milkweed route
  const sentBefore = calls.sent.length;
  queryTabs = [{ id: 11, windowId: 2, active: false, url: "https://app.monarch.com/transactions?view=milkweed-map" }];
  const preserved = await openOrFocusMilkweedTab();
  assert.equal(preserved.id, 11);
  assert.equal(calls.sent.length, sentBefore, "Already on Milkweed route: must not hijack route");

  // 4. Fallback to tabs.update({ url }) if MILKWEED_NAVIGATE sendMessage fails
  sendMessageResult = new Error("Receiving end does not exist");
  queryTabs = [{ id: 12, windowId: 3, active: true, url: "https://app.monarchmoney.com/accounts" }];
  await openOrFocusMilkweedTab();
  assert.deepEqual(calls.updated.at(-1), {
    id: 12,
    opts: { active: true, url: "https://app.monarchmoney.com/transactions/retail-sync" },
  });

  // 5. Fallback via saved milkweed_monarch_tab_id when tabs.query returns empty
  sendMessageResult = { ok: true };
  queryTabs = [];
  savedTabLookup = { id: 42, windowId: 7, url: "https://app.monarch.com/transactions/retail-sync" };
  const fromSaved = await openOrFocusMilkweedTab();
  assert.equal(fromSaved.id, 42);
  assert.equal(calls.created.length, 1);

  // 6. openPermissionsHelperTab builds allowlisted ?grant=maps&returnTabId=17 and rejects unknown grant values
  queryTabs = [];
  const helper = await openPermissionsHelperTab({ grant: "maps", returnTabId: 17 });
  assert.equal(helper.url, "chrome-extension://milkweed/src/popup/popup.html?grant=maps&returnTabId=17");

  const helperInvalid = await openPermissionsHelperTab({ grant: "evil<script>", returnTabId: 17 });
  assert.equal(helperInvalid.url, "chrome-extension://milkweed/src/popup/popup.html?returnTabId=17");
});

test("Minimal MV3 permissions helper (src/popup/popup.*) has no innerHTML, syncs permissions.request, and covers all optional hosts", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, "src/popup/popup.html"), "utf8");
  const popupCss = fs.readFileSync(path.join(EXT_DIR, "src/popup/popup.css"), "utf8");
  const popupJs = fs.readFileSync(path.join(EXT_DIR, "src/popup/popup.js"), "utf8");

  assert.doesNotMatch(popupJs, /\.innerHTML\s*=/, "popup.js must never use innerHTML");
  assert.doesNotMatch(popupJs, /insertAdjacentHTML/, "popup.js must never use insertAdjacentHTML");
  assert.match(popupHtml, /id="open-monarch-btn"/);
  assert.match(popupHtml, /id="grant-card"/);
  assert.match(popupHtml, /id="permissions-list"/);
  assert.match(popupCss, /color-scheme:\s*light dark/);
  assert.match(popupCss, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(popupJs, /requestOriginsSync\(origins\)/);
  assert.match(popupJs, /milkweed_permissions_updated_at/);

  const { MAP_OPTIONAL_ORIGINS } = await import("../../extension/src/popup/popup.js");
  const reg = new ConnectorRegistry();
  const helperOrigins = new Set([
    ...MAP_OPTIONAL_ORIGINS,
    ...reg.getAll().filter((c) => c.id !== "amazon").flatMap((c) => c.requiredOrigins),
  ]);
  for (const optOrigin of manifest.optional_host_permissions || []) {
    assert.ok(helperOrigins.has(optOrigin), `Permission helper must cover optional origin ${optOrigin}`);
  }
});

test("retailSyncBridge exposes hasMapPermissions and handles MONARCH_RS_SET_MANUAL_TOKEN cleanly", async () => {
  const store = {};
  const mockBrowser = {
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
        },
        set: async (obj) => Object.assign(store, obj),
        remove: async (keys) => {
          for (const k of [].concat(keys)) delete store[k];
        },
      },
    },
    permissions: {
      contains: async () => true,
    },
  };
  globalThis.fetch = async (_url, opts) => {
    const auth = opts?.headers?.Authorization || "";
    if (auth.includes("valid-tok")) {
      return { ok: true, status: 200, json: async () => ({ data: { categories: [{ id: "c1", name: "Shopping" }] } }) };
    }
    return { ok: false, status: 401, text: async () => "Unauthorized" };
  };

  const setRes = await handleMonarchRetailSyncMessage(
    { type: "MONARCH_RS_SET_MANUAL_TOKEN", token: "valid-tok" },
    { browserAPI: mockBrowser }
  );
  assert.equal(setRes.ok, true);
  assert.equal(setRes.monarchConnected, true);
  assert.equal(store.monarch_token, "valid-tok");

  const stateRes = await handleMonarchRetailSyncMessage(
    { type: "MONARCH_RS_GET_STATE", checkRetailers: false },
    { browserAPI: mockBrowser }
  );
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.hasMapPermissions, true);
  assert.equal(stateRes.hasStoredMonarchToken, true);

  const clearRes = await handleMonarchRetailSyncMessage(
    { type: "MONARCH_RS_SET_MANUAL_TOKEN", token: "" },
    { browserAPI: mockBrowser }
  );
  assert.equal(clearRes.ok, true);
  assert.equal(clearRes.cleared, true);
  assert.equal(store.monarch_token, undefined);
});

test("Background serviceWorker & Monarch progress formatting work with full verbose logs and ConnectorRegistry", async () => {
  const serviceWorkerJs = fs.readFileSync(path.join(EXT_DIR, "src/background/serviceWorker.js"), "utf8");
  assert.match(serviceWorkerJs, /message\?\.type === "OPEN_PERMISSIONS_HELPER"/);
  assert.match(serviceWorkerJs, /message\?\.type === "OPEN_MONARCH_MILKWEED"/);
  assert.match(serviceWorkerJs, /message\?\.type === "GET_SCAN_STATUS"/);
  assert.match(serviceWorkerJs, /message\?\.type === "CANCEL_SCAN"/);
  assert.match(serviceWorkerJs, /setBadgeBackgroundColor\(\{\s*color:\s*"#2d6a4f"\s*\}\)/);
  assert.match(serviceWorkerJs, /setTitle\?\.\(\{\s*title\s*\}\)/);
  assert.match(serviceWorkerJs, /last_badge_state/);

  const monarchProgress = [];
  const mc = new MonarchClient("test-token");
  mc._fetchTransactionsPageWithRetry = async ({ offset }) => {
    if (offset === 0) {
      return {
        allTransactions: {
          totalCount: 22015,
          results: Array.from({ length: 1600 }, (_, idx) => ({
            id: `tx-${idx}`,
            date: "2026-11-28",
            amount: -10,
            pending: false,
            merchant: { name: "Other" },
            tags: [],
          })),
        },
      };
    }
    return { allTransactions: { totalCount: 22015, results: [] } };
  };
  await mc.fetchUntaggedRetailTransactions({
    daysBack: 30,
    merchantPatterns: ["amazon"],
    onProgress: (msg) => monarchProgress.push(msg),
  });
  assert.ok(
    monarchProgress.includes("Fetched 7% of ~22k Monarch transactions"),
    `Expected compact Monarch progress, got: ${JSON.stringify(monarchProgress)}`
  );

  const progressLines = [];
  const reg = new ConnectorRegistry();
  reg.connectors.clear();
  reg.register({
    id: "amazon",
    displayName: "Amazon",
    supportedMerchants: ["amazon"],
    fetchRecentReceipts: async ({ onProgress }) => {
      onProgress?.("Amazon: test progress line");
      return [];
    },
  });
  await reg.fetchAllReceipts({ lookbackDays: 30, onProgress: (msg) => progressLines.push(msg) });
  assert.ok(progressLines.some((l) => l.includes("Active retail connectors")));
  assert.ok(progressLines.some((l) => l.includes("Amazon: test progress line")));
});

test("Deep audit fixes: security guards, no PII bodySnippet, no hardcoded 7416, partial undo, undated paste skip", async () => {
  const modelsSrc = fs.readFileSync(path.join(EXT_DIR, "src/engine/models.js"), "utf8");
  const monarchSrc = fs.readFileSync(path.join(EXT_DIR, "src/clients/monarchClient.js"), "utf8");
  const enhSrc = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchEnhancements.js"), "utf8");

  assert.doesNotMatch(modelsSrc, /7416/, "No personal card digits in models.js");
  assert.doesNotMatch(monarchSrc, /bodySnippet/, "No raw GraphQL response bodySnippet in monarchClient.js");
  assert.doesNotMatch(enhSrc, /Open Full Tab/, "Monarch Settings must not link to a separate full-tab UI");

  for (const proxyFile of ["monarchTokenSync.js", "amazonProxy.js", "retailerProxy.js", "shopPayProxy.js"]) {
    const src = fs.readFileSync(path.join(EXT_DIR, `src/content/${proxyFile}`), "utf8");
    assert.match(src, /isTrustedExtensionSender/, `${proxyFile} must validate sender via isTrustedExtensionSender`);
  }

  const { parseOfficialRetailSyncPaste, normalizeOfficialRetailOrder } = await import(
    "../../extension/src/engine/officialRetailSync.js"
  );
  const undated = parseOfficialRetailSyncPaste("Target\t12345678\tNotADate\t$42.00\tUnmatched\tPaper Towels");
  assert.equal(undated.length, 0, "Undated pasted rows must be skipped");
  const targetRec = normalizeOfficialRetailOrder({
    id: "ro-99",
    vendor: "Target",
    vendorOrderId: "TGT-99",
    date: "2026-11-20",
    grandTotal: 19.99,
  });
  assert.equal(targetRec.orderUrl, "", "Non-HTTP rawRef must not become orderUrl");

  const { pushUndoEntry, peekUndoEntry, replaceTopUndoEntry } = await import(
    "../../extension/src/utils/undoStack.js"
  );
  const store = {};
  globalThis.browser = {
    storage: {
      local: {
        get: async () => ({ ...store }),
        set: async (o) => Object.assign(store, o),
        remove: async (k) => delete store[k],
      },
    },
  };
  await pushUndoEntry({
    source: "manual",
    items: [{ transactionId: "tx-1" }, { transactionId: "tx-2" }],
  });
  await replaceTopUndoEntry([{ transactionId: "tx-2" }]);
  const top = await peekUndoEntry();
  assert.equal(top.items.length, 1);
  assert.equal(top.items[0].transactionId, "tx-2");
});

test("AmazonClient._parseOrdersHtml preserves scraped Fresh/Whole Foods orderUrl", () => {
  const client = new AmazonClient();
  const parsedOrders = client._parseOrdersHtml(`
    <div class="order-card">
      <a href="/uff/your-account/order-details?orderID=114-7777777-8888888">View order details</a>
      <span class="order-date-invoice-item"><span>November 23, 2026</span></span>
      <span class="yohtmlc-order-total"><span class="value">$78.45</span></span>
      <div class="yohtmlc-item">
        <a class="yohtmlc-product-title" href="/dp/B001">Counter Culture Whole Bean Coffee</a>
        <span class="yohtmlc-item-price">$18.49</span>
      </div>
    </div>
  `);
  assert.equal(parsedOrders.length, 1);
  assert.equal(
    parsedOrders[0].orderUrl,
    "https://www.amazon.com/uff/your-account/order-details?orderID=114-7777777-8888888"
  );
});

test("Safari & full-tab MessageSender validation accepts Safari omitted sender.id + case-differing safari-web-extension:// tab URLs while rejecting web-page senders", async () => {
  const runContentScriptInVm = (relPath, pageUrl, extraGlobals = {}) => {
    const src = fs.readFileSync(path.join(EXT_DIR, relPath), "utf8");
    let listener = null;
    const u = new URL(pageUrl);
    const ctx = vm.createContext({
      console,
      URL,
      URLSearchParams,
      Promise,
      Headers,
      AbortController,
      setTimeout,
      clearTimeout,
      atob: (s) => Buffer.from(s, "base64").toString("binary"),
      DOMParser: class {
        parseFromString(html) {
          return {
            URL: pageUrl,
            readyState: "complete",
            body: {
              textContent: html,
              cloneNode: () => ({ querySelectorAll: () => [], innerHTML: html }),
            },
            querySelectorAll: () => [],
            querySelector: () => null,
          };
        }
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        url: pageUrl,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ deliveriesOrdersList: { nodes: [] }, data: {} }),
      }),
      location: {
        href: u.href,
        origin: u.origin,
        protocol: u.protocol,
        hostname: u.hostname,
        pathname: u.pathname,
        search: u.search,
      },
      document: {
        cookie: "csrftoken=abc123",
        body: { textContent: "" },
        querySelectorAll: () => [],
        querySelector: () => null,
      },
      localStorage: {
        length: 0,
        getItem: () => null,
        setItem() {},
        removeItem() {},
        key: () => null,
      },
      sessionStorage: {
        length: 0,
        getItem: () => null,
        key: () => null,
      },
      browser: {
        runtime: {
          id: "com.cwmoriarty.Milkweed.Extension",
          getURL: (p = "") =>
            `safari-web-extension://D4D4C005-E5FD-4C89-9991-61D0D605C306/${String(p).replace(/^\//, "")}`,
          onMessage: {
            addListener(fn) {
              listener = fn;
            },
          },
        },
        storage: {
          local: {
            get: async () => ({ monarch_token: "existing-valid-token" }),
            set: async () => {},
            remove: async () => {},
          },
          onChanged: { addListener() {} },
        },
      },
      ...extraGlobals,
    });
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.runInContext(src, ctx);
    return { listener, ctx };
  };

  const safariFullTabPopupSender = {
    tab: { id: 17, windowId: 1 },
    url: "safari-web-extension://d4d4c005-e5fd-4c89-9991-61d0d605c306/src/popup/popup.html",
  };
  const safariBgWorkerSender = {
    url: "safari-web-extension://d4d4c005-e5fd-4c89-9991-61d0d605c306/_generated_background_page.html",
  };
  const webContentScriptSender = {
    id: "com.cwmoriarty.Milkweed.Extension",
    tab: { id: 88, url: "https://www.amazon.com/gp/css/homepage.html" },
    url: "https://www.amazon.com/gp/css/homepage.html",
  };

  const amz = runContentScriptInVm("src/content/amazonProxy.js", "https://www.amazon.com/your-orders/orders");
  assert.ok(amz.listener, "amazonProxy must register onMessage listener");
  const amzFromPopup = await amz.listener(
    { type: "AMAZON_FETCH_PROXY", url: "https://www.amazon.com/your-orders/orders", allowIframeHydration: false },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(amzFromPopup?.ok, true, "amazonProxy must accept full-tab Safari extension sender");
  assert.equal(
    amz.listener(
      { type: "AMAZON_FETCH_PROXY", url: "https://www.amazon.com/your-orders/orders" },
      webContentScriptSender,
      () => {}
    ),
    false,
    "amazonProxy must reject web-page content-script sender"
  );

  const ret = runContentScriptInVm("src/content/retailerProxy.js", "https://www.walmart.com/orders");
  const retFromPopup = await ret.listener(
    { type: "RETAILER_FETCH_PROXY", url: "https://www.walmart.com/orders" },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(retFromPopup?.ok, true, "retailerProxy must accept full-tab Safari extension sender");
  assert.equal(
    ret.listener(
      { type: "RETAILER_FETCH_PROXY", url: "https://www.walmart.com/orders" },
      webContentScriptSender,
      () => {}
    ),
    false,
    "retailerProxy must reject web-page content-script sender"
  );

  const shop = runContentScriptInVm("src/content/shopPayProxy.js", "https://shop.app/orders");
  const shopFromPopup = await shop.listener(
    { type: "SHOP_APP_FETCH_PROXY", path: "/web/api/orders", method: "POST", body: "{}" },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(shopFromPopup?.ok, true, "shopPayProxy must accept full-tab Safari extension sender");
  const shopBg = await shop.listener(
    { type: "SHOP_APP_FETCH_PROXY", path: "/web/api/orders", method: "POST", body: "{}" },
    safariBgWorkerSender,
    () => {}
  );
  assert.equal(shopBg?.ok, true, "shopPayProxy must accept Safari background worker sender without sender.id");

  let removedMonarchToken = false;
  var monListener;
  runContentScriptInVm("src/content/monarchTokenSync.js", "https://app.monarch.com/dashboard", {
    browser: {
      runtime: {
        id: "com.cwmoriarty.Milkweed.Extension",
        getURL: (p = "") =>
          `safari-web-extension://D4D4C005-E5FD-4C89-9991-61D0D605C306/${String(p).replace(/^\//, "")}`,
        onMessage: {
          addListener(fn) {
            monListener = fn;
          },
        },
      },
      storage: {
        local: {
          get: async () => ({ monarch_token: "saved-token-123" }),
          set: async () => {},
          remove: async (k) => {
            if (k === "monarch_token") removedMonarchToken = true;
          },
        },
        onChanged: { addListener() {} },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    removedMonarchToken,
    false,
    "monarchTokenSync must NOT delete monarch_token when a cookie-authenticated /dashboard tab has no localStorage bearer token"
  );
  const monGqlFromPopup = await monListener(
    { type: "MONARCH_GQL_PROXY", query: "query { me { id } }" },
    safariFullTabPopupSender,
    () => {}
  );
  assert.equal(monGqlFromPopup?.ok, true, "monarchTokenSync must accept MONARCH_GQL_PROXY from Safari extension sender");
});

test("0-receipt & scan-hang root-cause fixes: LiteNode.previousElementSibling dates, Costco MSAL opaque RefreshToken vs idToken, Shop Pay empty-200 failover, and hung-tab/connector timeouts", async () => {
  const prevDomParser = globalThis.DOMParser;
  try {
    delete globalThis.DOMParser;
    const amzClient = new AmazonClient();
    const paymentsHtml = `
      <div class="pmts-portal-component">
        <div class="apx-transaction-date-container"><span>December 10, 2026</span></div>
        <div class="pmts-transactions-list">
          <div class="apx-transaction-line-item-container">
            <span>Visa ****4242</span>
            <span>Order #113-5555555-7777777</span>
            <span>-$34.99</span>
          </div>
        </div>
      </div>
    `;
    const swipes = amzClient._parsePaymentsFeedHtml(paymentsHtml);
    assert.equal(swipes.length, 1);
    assert.ok(swipes[0].date instanceof Date && !Number.isNaN(swipes[0].date.getTime()));
    assert.equal(swipes[0].date.toISOString().slice(0, 10), "2026-12-10");
  } finally {
    if (prevDomParser !== undefined) globalThis.DOMParser = prevDomParser;
  }

  const retailerProxySrc = fs.readFileSync(path.join(EXT_DIR, "src/content/retailerProxy.js"), "utf8");
  let costcoListener = null;
  const expiredPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 3600 })).toString("base64url");
  const freshPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, email: "member@example.com" })).toString("base64url");
  const expiredJwt = `eyJhbGciOiJSUzI1NiJ9.${expiredPayload}.sig`;
  const mintedFreshJwt = `eyJhbGciOiJSUzI1NiJ9.${freshPayload}.sig`;
  const storeEntries = [
    ["msal.idtoken.1", JSON.stringify({ credentialType: "IdToken", secret: expiredJwt })],
    ["msal.custom.cache", JSON.stringify({ credentialType: " OpaqueSession ", secret: "0.AXEA_opaque_non_jwt_secret_value_123456789" })],
    ["msal.refreshtoken.1", JSON.stringify({ credentialType: "RefreshToken", secret: "0.AXEA_real_msal_refresh_token_secret_987654321", clientId: "a3a5186b-7c89-4b4c-93a8-dd604e930757" })],
  ];
  let msalRefreshCalls = 0;
  const rpCtx = vm.createContext({
    console,
    URL,
    URLSearchParams,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    fetch: async (url) => {
      if (String(url).includes("signin.costco.com")) {
        msalRefreshCalls++;
        return { ok: true, status: 200, text: async () => JSON.stringify({ id_token: mintedFreshJwt }) };
      }
      return { ok: false, status: 404, text: async () => "" };
    },
    location: {
      href: "https://www.costco.com/myaccount/",
      origin: "https://www.costco.com",
      protocol: "https:",
      hostname: "www.costco.com",
      pathname: "/myaccount/",
    },
    document: { cookie: "" },
    localStorage: {
      length: storeEntries.length,
      key: (i) => storeEntries[i]?.[0] || null,
      getItem: (k) => storeEntries.find(([ek]) => ek === k)?.[1] ?? null,
    },
    sessionStorage: { length: 0, key: () => null, getItem: () => null },
    browser: {
      runtime: {
        id: "mw-id",
        getURL: (p = "") => `safari-web-extension://UUID/${p}`,
        onMessage: { addListener: (fn) => { costcoListener = fn; } },
      },
    },
  });
  rpCtx.window = rpCtx;
  rpCtx.globalThis = rpCtx;
  vm.runInContext(retailerProxySrc, rpCtx);

  const sessionRes = await costcoListener({ type: "COSTCO_SESSION_SYNC" }, { id: "mw-id" }, () => {});
  assert.equal(msalRefreshCalls, 1, "Expired Costco IdToken must trigger MSAL refresh instead of using opaque token");
  assert.equal(sessionRes?.idToken, mintedFreshJwt);

  globalThis.browser = {
    cookies: { getAll: async () => [{ name: "WC_PERSISTENT", value: "anonymous_guest_cookie_value_123456" }] },
    tabs: { query: async () => [] },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  };
  const costco = new CostcoConnector();
  const costcoGuestAuth = await costco.checkAuthStatus();
  assert.equal(costcoGuestAuth.authenticated, false, "Guest WC_PERSISTENT cookie must not report Costco connected");

  const shopConn = new ShopAppConnector();
  assert.equal(shopConn._isAuthenticatedPayload("/web/api/orders", {}), false);
  assert.equal(shopConn._isAuthenticatedPayload("/web/api/orders", { errors: [{ message: "Unauthenticated" }] }), false);
  assert.equal(shopConn._isAuthenticatedPayload("/web/api/orders", { deliveriesOrdersList: { nodes: [] } }), true);

  globalThis.browser = { tabs: { sendMessage: () => new Promise(() => {}) } };
  const hungAmz = new AmazonClient();
  hungAmz.proxyMessageTimeoutMs = 40;
  const tStart = Date.now();
  const hungRes = await hungAmz._sendProxyMessageWithInject(55, "https://www.amazon.com/your-orders/orders");
  assert.equal(hungRes, null);
  assert.ok(Date.now() - tStart < 1000, "_sendProxyMessageWithInject must time out on frozen tabs");

  const reg = new ConnectorRegistry();
  reg.connectorTimeoutMs = 50;
  reg.connectors.clear();
  reg.register({
    id: "target",
    displayName: "Target & Target Circle",
    supportedMerchants: ["target"],
    fetchRecentReceipts: async () => [
      new NormalizedReceipt({
        sourcePlatform: "target",
        merchantName: "Target",
        orderId: "TGT-1",
        orderDate: "2026-12-10",
        totalAmount: 42.5,
      }),
    ],
  });
  reg.register({
    id: "amazon",
    displayName: "Amazon",
    supportedMerchants: ["amazon"],
    fetchRecentReceipts: () => new Promise(() => {}),
  });
  globalThis.browser = {
    storage: {
      local: {
        get: async () => ({ enabled_connectors: ["target", "amazon"] }),
        set: async () => {},
      },
    },
  };
  const progressMsgs = [];
  const partialReceipts = await reg.fetchAllReceipts({ lookbackDays: 60, onProgress: (m) => progressMsgs.push(m) });
  assert.equal(partialReceipts.length, 1);
  assert.equal(partialReceipts[0].orderId, "TGT-1");
  assert.ok(progressMsgs.some((m) => /Amazon.*timed out/i.test(m)));
});

test("ConnectorRegistry defaults all 5 connectors enabled", async () => {
  const mem = {};
  globalThis.browser = {
    storage: {
      local: {
        get: async () => ({ ...mem }),
        set: async (patch) => Object.assign(mem, patch),
      },
    },
    permissions: { request: async () => true, contains: async () => true },
  };
  const reg = new ConnectorRegistry();
  const defaultIds = await reg.getEnabledConnectorIds();
  assert.deepEqual(defaultIds, ["amazon", "target", "shop_app", "walmart", "costco"]);
});
