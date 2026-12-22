import test, { afterEach } from "node:test";
import assert from "node:assert/strict";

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
