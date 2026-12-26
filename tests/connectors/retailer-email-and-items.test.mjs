import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../../extension");

import { AmazonConnector } from "../../extension/src/connectors/amazonConnector.js";
import { TargetConnector } from "../../extension/src/connectors/targetConnector.js";
import { ShopAppConnector } from "../../extension/src/connectors/shopAppConnector.js";
import { WalmartConnector } from "../../extension/src/connectors/walmartConnector.js";
import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";
import { renderRetailerStatusRows, buildRedactedDebugReports, RETAILER_SIGNIN_URLS, RETAILER_LOGOUT_URLS } from "../../extension/src/popup/helpers.js";

const ORIGINAL_GLOBALS = {
  chrome: globalThis.chrome,
  browser: globalThis.browser,
  fetch: globalThis.fetch,
  document: globalThis.document,
};

afterEach(() => {
  for (const [k, v] of Object.entries(ORIGINAL_GLOBALS)) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
});

function makeMemoryStorage() {
  const data = {};
  return {
    data,
    local: {
      get: async (k) => (typeof k === "string" ? { [k]: data[k] } : { ...data }),
      set: async (obj) => Object.assign(data, obj),
      remove: async (k) => delete data[k],
    },
  };
}

function makeFakeJwt(payloadObj) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payloadObj)}.sig`;
}

test("Shop Pay extracts nested product/variant/merchandise item titles and prices instead of 'Item'", () => {
  const connector = new ShopAppConnector();
  const normalized = connector._normalizeOrder(
    {
      id: "shop-koala-1",
      createdAt: "2026-11-30T12:00:00Z",
      effectiveTotalPrice: { amount: "3851.57" },
      shop: { name: "Koala" },
      _mergedItems: [
        { quantity: 1, product: { title: "Koala Sofa Bed (3-Seater)" }, discountedTotalPrice: { amount: "2499.00" } },
        { quantity: 1, variant: { product: { title: "Koala Ottoman" }, price: { amount: "599.00" } } },
        { quantity: 1, merchandise: { product: { title: "Koala Throw Blanket" } }, originalTotalPrice: { amount: "149.00" } },
      ],
    },
    "https://shop.app"
  );

  assert.equal(normalized.items.length, 3);
  assert.equal(normalized.items[0].name, "Koala Sofa Bed (3-Seater)");
  assert.equal(normalized.items[0].unitPrice, 2499);
  assert.equal(normalized.items[1].name, "Koala Ottoman");
  assert.equal(normalized.items[1].unitPrice, 599);
  assert.equal(normalized.items[2].name, "Koala Throw Blanket");
  assert.equal(normalized.items[2].unitPrice, 149);
});

test("Walmart extracts orderHistoryV2 orders and signed-in email from __NEXT_DATA__ and cookies", async () => {
  const storage = makeMemoryStorage();
  globalThis.browser = {
    storage,
    cookies: {
      getAll: async () => [
        { name: "type", value: "REGISTERED" },
        { name: "customer", value: '{"email":"cwm@milkweed-test.net","type":"REGISTERED"}' },
      ],
    },
  };

  const wm = new WalmartConnector();
  const auth = await wm.checkAuthStatus();
  assert.equal(auth.authenticated, true);
  assert.equal(auth.email, "cwm@milkweed-test.net");

  const nextHtml = `
    <html><body>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            initialData: {
              data: {
                profile: { email: "cwm@example.com", userType: "REGISTERED" },
                orderHistoryV2: {
                  orders: [
                    {
                      displayId: "WM-2026-999",
                      orderDate: "2026-11-25",
                      priceDetails: { grandTotal: { value: 44.5 } },
                      groups: [
                        {
                          items: [
                            {
                              quantity: 2,
                              productInfo: { name: "Organic Milk", canonicalUrl: "/ip/123" },
                              priceInfo: { linePrice: { value: 12.25 } },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      })}</script>
    </body></html>
  `;
  const orders = wm._extractOrdersFromHtml(nextHtml);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].displayId, "WM-2026-999");
});

test("Amazon, Target, Shop Pay, and Costco extract signed-in emails and redact them in debug reports", async () => {
  const storage = makeMemoryStorage();

  // 1. Amazon via lastAccountEmail captured during checkAuthStatus
  globalThis.browser = { storage };
  const amz = new AmazonConnector();
  amz.client.checkAuthStatus = async () => {
    amz.client.lastAccountEmail = "amazon-user@milkweed-test.net";
    return true;
  };
  const amzAuth = await amz.checkAuthStatus();
  assert.equal(amzAuth.authenticated, true);
  assert.equal(amzAuth.email, "amazon-user@milkweed-test.net");

  // 2. Target via guestLogonId cookie
  globalThis.browser = {
    storage,
    cookies: {
      getAll: async () => [{ name: "guestLogonId", value: "target-user%40example.net" }],
    },
  };
  const tgt = new TargetConnector();
  const tgtAuth = await tgt.checkAuthStatus();
  assert.equal(tgtAuth.authenticated, true);
  assert.equal(tgtAuth.email, "target-user@example.net");

  // 3. Costco via idToken JWT email claim
  const costcoJwt = makeFakeJwt({ emails: ["costco-member@example.net"], exp: Math.floor(Date.now() / 1000) + 3600 });
  globalThis.browser = {
    storage,
    tabs: { query: async () => [] },
    cookies: {
      getAll: async () => [{ name: "idToken", value: costcoJwt }],
    },
  };
  const costco = new CostcoConnector();
  const costcoAuth = await costco.checkAuthStatus();
  assert.equal(costcoAuth.authenticated, true);
  assert.equal(costcoAuth.email, "costco-member@example.net");

  // 4. Shop Pay via /web/api/orders + /web/api/user
  globalThis.browser = { storage, tabs: { query: async () => [] } };
  const shop = new ShopAppConnector();
  shop._fetchShopEndpoint = async (endpoint) => {
    if (endpoint === "/web/api/orders") {
      return { ok: true, status: 200, via: "direct", origin: "https://shop.app", data: { deliveriesOrdersList: { nodes: [] } } };
    }
    return { ok: true, status: 200, via: "direct", origin: "https://shop.app", data: { currentUser: { email: "shop-user@example.net" } } };
  };
  const shopAuth = await shop.checkAuthStatus();
  assert.equal(shopAuth.authenticated, true);
  assert.equal(shopAuth.email, "shop-user@example.net");

  // 5. Debug report redacts raw emails
  const checks = [
    { id: "amazon", displayName: "Amazon", authenticated: true, email: amzAuth.email, reason: null },
    { id: "target", displayName: "Target & Target Circle", authenticated: true, email: tgtAuth.email, reason: null },
  ];
  const { retailerReport } = buildRedactedDebugReports({}, checks, "TestUA");
  const serialized = JSON.stringify(retailerReport);
  assert.doesNotMatch(serialized, /amazon-user@milkweed-test\.net/);
  assert.doesNotMatch(serialized, /target-user@example\.net/);
  assert.equal(retailerReport.connectorChecks[0].hasEmail, true);

  // 6. renderRetailerStatusRows renders the signed-in email cleanly
  const makeNode = (tag) => ({
    tagName: String(tag || "").toUpperCase(),
    className: "",
    title: "",
    href: "",
    target: "",
    rel: "",
    childNodes: [],
    attrs: {},
    _text: "",
    get textContent() {
      return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join("") : this._text;
    },
    set textContent(v) {
      this.childNodes = [];
      this._text = String(v ?? "");
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(c) {
      if (c?.tagName === "#FRAGMENT") {
        this.childNodes.push(...c.childNodes);
        c.childNodes = [];
      } else {
        this.childNodes.push(c);
      }
      return c;
    },
    append(...ns) { ns.forEach((n) => this.appendChild(n)); },
    replaceChildren(...ns) { this.childNodes = []; this.append(...ns); },
  });
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode("#fragment"),
    createTextNode: (t) => ({ tagName: "#TEXT", textContent: String(t ?? "") }),
  };
  const container = makeNode("div");
  renderRetailerStatusRows(
    container,
    checks.map((c, idx) => ({ ...c, enabled: true, lastScanCount: idx === 0 ? 12 : 0 })),
    RETAILER_SIGNIN_URLS,
    { logoutUrls: RETAILER_LOGOUT_URLS, includeToggle: true }
  );
  assert.match(container.textContent, /amazon-user@milkweed-test\.net/);
  assert.match(container.textContent, /target-user@example\.net/);
  assert.match(container.textContent, /12 transactions/);
  assert.match(container.textContent, /0 transactions/);
  assert.doesNotMatch(container.textContent, /Open ↗/);
});

test("Amazon email extraction ignores <script> developer emails, skips order-history pages, and clears stale cache once", async () => {
  // 1. One-time cache reset drops any previously cached bogus email
  const storage = makeMemoryStorage();
  storage.data.retailer_account_emails = { amazon: "dev@jpillora.com", walmart: "shopper@example.net" };
  globalThis.browser = { storage };
  const amz = new AmazonConnector();
  amz.client.checkAuthStatus = async () => true;
  amz.client.fetchAccountEmailDirect = async () => null;
  const auth1 = await amz.checkAuthStatus();
  assert.equal(auth1.authenticated, true);
  assert.equal(auth1.email, undefined);
  assert.equal(storage.data.retailer_account_emails.amazon, undefined);
  assert.equal(storage.data.retailer_account_emails.walmart, "shopper@example.net");
  assert.equal(storage.data.amazon_email_cache_v2, true);

  // 2. amazonClient.checkAuthStatus does not scan proxied.html for emails
  const amzClient = new AmazonConnector().client;
  amzClient._queryAmazonTabs = async () => [{ id: 1, url: "https://www.amazon.com/your-orders/orders" }];
  amzClient._tryTabProxyFetch = async () => ({
    ok: true,
    accountEmail: null,
    html: "<div>/*! Jaime Pillora <dev@jpillora.com> */</div>",
  });
  assert.equal(await amzClient.checkAuthStatus(), true);
  assert.equal(amzClient.lastAccountEmail, null);

  // 3. amazonProxy strips <script>/<style> when extracting on /gp/cpc/homepage and skips /your-orders/orders
  const proxySrc = fs.readFileSync(path.join(EXT_DIR, "src/content/amazonProxy.js"), "utf8");
  let messageHandler = null;
  const makeFakeDoc = (scriptText, visibleText, inputValue = "") => {
    const junkNode = { removed: false, remove() { this.removed = true; } };
    const clone = {
      removedJunk: false,
      querySelectorAll(sel) {
        if (/script/.test(sel)) return [junkNode];
        return [];
      },
      get textContent() {
        return junkNode.removed ? visibleText : `${scriptText} ${visibleText}`;
      },
    };
    return {
      body: {
        textContent: `${scriptText} ${visibleText}`,
        cloneNode: () => clone,
        innerHTML: visibleText,
      },
      querySelectorAll(sel) {
        if (sel === "input[value]" && inputValue) {
          return [{ getAttribute: (k) => (k === "value" ? inputValue : null) }];
        }
        return [];
      },
      querySelector: () => null,
      title: "Amazon",
    };
  };
  let nextDoc = makeFakeDoc("/*! dev@jpillora.com */", "Your Orders");
  const ctx = vm.createContext({
    console,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    location: { origin: "https://www.amazon.com", href: "https://www.amazon.com/gp/css/homepage.html" },
    DOMParser: class { parseFromString() { return nextDoc; } },
    document: { body: { innerHTML: "" }, querySelector: () => null, querySelectorAll: () => [], createElement: () => ({}) },
    fetch: async (url) => ({
      ok: true,
      status: 200,
      url,
      text: async () => "<html><body>ok</body></html>",
    }),
    chrome: {
      runtime: {
        id: "milkweed-test-id",
        onMessage: { addListener: (fn) => { messageHandler = fn; } },
      },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(proxySrc, ctx);
  assert.equal(typeof messageHandler, "function");

  const sendProxy = (url) => new Promise((resolve) => {
    messageHandler(
      { type: "AMAZON_FETCH_PROXY", url, allowIframeHydration: false },
      { id: "milkweed-test-id" },
      resolve
    );
  });

  // Orders page must return null even if a script contains dev@jpillora.com
  const ordersRes = await sendProxy("https://www.amazon.com/your-orders/orders?timeFilter=year-2026");
  assert.equal(ordersRes.ok, true);
  assert.equal(ordersRes.accountEmail, null);

  // Communication Preferences page strips <script> and finds real user email
  nextDoc = makeFakeDoc("/*! dev@jpillora.com */", "Preferences for real-buyer@example.net");
  const cpcRes = await sendProxy("https://www.amazon.com/gp/cpc/homepage");
  assert.equal(cpcRes.ok, true);
  assert.equal(cpcRes.accountEmail, "real-buyer@example.net");
});

test("TargetConnector extracts first_name from order addresses[] array and memoizes 404 profile endpoint", async () => {
  const storage = makeMemoryStorage();
  globalThis.browser = {
    storage,
    tabs: { query: async () => [] },
    cookies: { getAll: async () => [{ name: "SECTOK", value: "member-session-token-123456" }] },
  };
  const tgt = new TargetConnector();
  let profileHits = 0;
  tgt._fetchTargetApiJson = async (url) => {
    if (url.includes("/guest_profile/v1/profile")) {
      profileHits += 1;
      return { ok: false, status: 404, url, data: null };
    }
    return {
      ok: true,
      status: 200,
      url,
      data: {
        orders: [
          {
            order_number: "999999999",
            addresses: [{ address_id: "1", first_name: "Christopher", last_name: "M", state: "MA", zip_code: "01923" }],
          },
        ],
      },
    };
  };

  const first = await tgt.checkAuthStatus();
  assert.equal(first.authenticated, true);
  assert.equal(first.userIdentifier, "Christopher");
  assert.equal(profileHits, 1);

  const second = await tgt.checkAuthStatus();
  assert.equal(second.userIdentifier, "Christopher");
  assert.equal(profileHits, 1, "404 profile endpoint must be memoized and not queried again");

  // Store-pickup / in-store register receipts with types:["STORE"] must never be mistaken for the user's name
  assert.equal(
    tgt._extractNameFromOrderPayload({
      addresses: [{ first_name: "Danvers", city: "Danvers", types: ["STORE"] }],
    }),
    null,
    "Target store address city must not be extracted as user's first name"
  );
});
