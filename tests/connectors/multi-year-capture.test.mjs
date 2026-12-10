import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { AmazonClient } from "../../extension/src/clients/amazonClient.js";
import { AmazonConnector } from "../../extension/src/connectors/amazonConnector.js";
import { ShopAppConnector } from "../../extension/src/connectors/shopAppConnector.js";
import { TargetConnector } from "../../extension/src/connectors/targetConnector.js";
import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";
import { parseHtmlDocument } from "../../extension/src/utils/htmlParser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extSrcDir = path.resolve(__dirname, "../../extension/src");

const ORIGINAL_GLOBALS = {
  chrome: globalThis.chrome,
  browser: globalThis.browser,
  fetch: globalThis.fetch,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_GLOBALS)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

test("Amazon multi-year & multi-page: hydrates client-rendered pages via same-origin iframe, parses 2026 order-header__header-list-item dates without false cutoff from old dates in book titles, and paginates 2026 page 2 + 2025..2024", async () => {
  const proxyCode = fs.readFileSync(path.join(extSrcDir, "content/amazonProxy.js"), "utf8");

  // Build realistic hydrated DOM HTML for each requested URL
  const now = new Date();
  const curYear = now.getFullYear();
  const prevYear = curYear - 1;
  const twoYearsAgo = curYear - 2;

  const buildModern2026Card = ({ orderId, placedDate, total, productTitle, topBanner = "" }) => `
    <div class="order-card js-order-card">
      ${topBanner ? `<div class="delivery-box"><span>${topBanner}</span></div>` : ""}
      <div class="order-header">
        <ul class="order-header__header-list">
          <li class="order-header__header-list-item">
            <div class="a-row"><span class="a-size-mini">Order placed</span></div>
            <div class="a-row"><span>${placedDate}</span></div>
          </li>
          <li class="order-header__header-list-item">
            <div class="a-row"><span class="a-size-mini">Total</span></div>
            <div class="a-row"><span>$${total}</span></div>
          </li>
        </ul>
        <div class="yohtmlc-order-id"><span dir="ltr">${orderId}</span></div>
        <a href="/your-orders/order-details?orderID=${orderId}">View order details</a>
      </div>
      <div class="yohtmlc-item">
        <a class="a-link-normal" href="/dp/B00TEST">${productTitle}</a>
      </div>
    </div>
  `;

  const hydratedHtmlByUrl = new Map();
  // Current year Page 1: 10 orders; order #3 has a 2015 publication date in its book title!
  const curYearP1Cards = [];
  for (let i = 1; i <= 10; i++) {
    const title =
      i === 3
        ? "Classic Algorithms Textbook (Published May 12, 2015) Hardcover"
        : `Current Year Page 1 Item ${i}`;
    curYearP1Cards.push(
      buildModern2026Card({
        orderId: `111-2026001-00000${String(i).padStart(2, "0")}`,
        placedDate: `November ${10 + i}, ${curYear}`,
        total: `${(20 + i).toFixed(2)}`,
        productTitle: title,
        topBanner: i === 3 ? "Edition originally released May 12, 2015" : "",
      })
    );
  }
  // Current year Page 2: 4 orders
  const curYearP2Cards = [];
  for (let i = 1; i <= 4; i++) {
    curYearP2Cards.push(
      buildModern2026Card({
        orderId: `111-2026002-000000${i}`,
        placedDate: `March ${10 + i}, ${curYear}`,
        total: `${(45 + i).toFixed(2)}`,
        productTitle: `Current Year Page 2 Item ${i}`,
      })
    );
  }
  // Previous year Page 1: 10 orders, Page 2: 3 orders
  const prevYearP1Cards = Array.from({ length: 10 }, (_, idx) =>
    buildModern2026Card({
      orderId: `112-2025001-00000${String(idx + 1).padStart(2, "0")}`,
      placedDate: `August ${10 + idx}, ${prevYear}`,
      total: `${(30 + idx).toFixed(2)}`,
      productTitle: `Prev Year P1 Item ${idx + 1}`,
    })
  );
  const prevYearP2Cards = Array.from({ length: 3 }, (_, idx) =>
    buildModern2026Card({
      orderId: `112-2025002-000000${idx + 1}`,
      placedDate: `February ${10 + idx}, ${prevYear}`,
      total: `${(60 + idx).toFixed(2)}`,
      productTitle: `Prev Year P2 Item ${idx + 1}`,
    })
  );
  // Two years ago Page 1: 2 orders
  const twoYrP1Cards = Array.from({ length: 2 }, (_, idx) =>
    buildModern2026Card({
      orderId: `113-2024001-000000${idx + 1}`,
      placedDate: `June ${15 + idx}, ${twoYearsAgo}`,
      total: `${(75 + idx).toFixed(2)}`,
      productTitle: `Two Years Ago Item ${idx + 1}`,
    })
  );

  const resolveHydratedBody = (targetUrl) => {
    if (targetUrl.includes("orderFilter=digital") || targetUrl.includes("opt=digital") || targetUrl.includes("digitalOrders=1")) {
      return `<div>0 orders placed in</div>`;
    }
    if (targetUrl.includes(`year-${curYear}`) && targetUrl.includes("startIndex=0")) {
      return curYearP1Cards.join("\n");
    }
    if (targetUrl.includes(`year-${curYear}`) && targetUrl.includes("startIndex=10")) {
      return curYearP2Cards.join("\n");
    }
    if (targetUrl.includes(`year-${prevYear}`) && targetUrl.includes("startIndex=0")) {
      return prevYearP1Cards.join("\n");
    }
    if (targetUrl.includes(`year-${prevYear}`) && targetUrl.includes("startIndex=10")) {
      return prevYearP2Cards.join("\n");
    }
    if (targetUrl.includes(`year-${twoYearsAgo}`) && targetUrl.includes("startIndex=0")) {
      return twoYrP1Cards.join("\n");
    }
    return `<div class="your-orders-content-container">0 orders placed in this period</div>`;
  };

  // Set up an isolated sandbox simulating amazonProxy.js inside a www.amazon.com tab where:
  // - raw `fetch()` ALWAYS returns an unhydrated CSA shell (`<div id="yourOrdersApp"></div>`)
  // - creating a same-origin `<iframe>` hydrates `iframe.contentDocument` asynchronously after 30ms!
  let proxyListener = null;
  let activeIframes = 0;

  function addDomHelpers(node) {
    if (!node || typeof node === "string") return;
    if (node.parent && !node.parentElement) node.parentElement = node.parent;
    if (!node.closest) {
      node.closest = function (sel) {
        let curr = this;
        while (curr && curr.tagName && curr.tagName !== "#document") {
          const parent = curr.parent || curr.parentElement;
          if (parent && parent.querySelectorAll && parent.querySelectorAll(sel).includes(curr)) {
            return curr;
          }
          curr = parent;
        }
        return null;
      };
    }
    for (const c of node.children || []) addDomHelpers(c);
  }

  function makeDomFromHtml(html, url = "https://www.amazon.com/your-orders/orders") {
    const parsed = parseHtmlDocument(`<html><body>${html}</body></html>`);
    addDomHelpers(parsed);
    parsed.readyState = "complete";
    parsed.URL = url;
    parsed.documentURI = url;
    parsed.body = parsed.querySelector("body") || parsed;
    const domChildren = [];
    parsed.body.appendChild = (el) => {
      el.parentNode = parsed.body;
      domChildren.push(el);
      return el;
    };
    parsed.body.insertBefore = (el) => parsed.body.appendChild(el);
    parsed.body.cloneNode = () => ({
      querySelectorAll: () => [],
      innerHTML: html,
    });
    return parsed;
  }

  const hostDoc = makeDomFromHtml(`<div>${curYearP1Cards.join("\n")}</div>`);
  const containers = new Map();
  hostDoc.getElementById = (id) => containers.get(id) || null;
  hostDoc.createElement = (tag) => {
    const t = String(tag).toLowerCase();
    if (t === "iframe") {
      let srcVal = "";
      const iframeObj = {
        style: {},
        parentNode: null,
        contentDocument: makeDomFromHtml(""),
        contentWindow: { location: { href: "about:blank" } },
        setAttribute(k, v) {
          if (k === "src") this.src = v;
        },
        get src() {
          return srcVal;
        },
        set src(v) {
          srcVal = String(v);
          activeIframes += 1;
          setTimeout(() => {
            const hydrated = resolveHydratedBody(srcVal);
            iframeObj.contentWindow.location.href = srcVal;
            iframeObj.contentDocument = makeDomFromHtml(hydrated, srcVal);
          }, 25);
        },
        remove() {
          if (activeIframes > 0) activeIframes -= 1;
          if (this.parentNode && Array.isArray(this.parentNode.children)) {
            this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
          }
        },
      };
      return iframeObj;
    }
    const box = {
      id: "",
      style: {},
      children: [],
      parentNode: null,
      setAttribute(k, v) {
        if (k === "id") {
          this.id = v;
          containers.set(v, this);
        }
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      remove() {
        if (this.id) containers.delete(this.id);
      },
    };
    return box;
  };

  const sandbox = {
    location: {
      href: "https://www.amazon.com/your-orders/orders",
      pathname: "/your-orders/orders",
      search: "",
    },
    document: hostDoc,
    DOMParser: class {
      parseFromString(raw) {
        return makeDomFromHtml(raw);
      }
    },
    // Raw fetch returns an unhydrated CSA shell with 0 order cards!
    fetch: async (targetUrl) => ({
      ok: true,
      status: 200,
      url: targetUrl,
      text: async () => `<html><body><div id="yourOrdersApp"><script>hydrate()</script></div></body></html>`,
    }),
    setTimeout,
    clearTimeout,
    URL,
    browser: {
      runtime: {
        id: "milkweed-test",
        onMessage: {
          addListener: (fn) => {
            proxyListener = fn;
          },
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(proxyCode, sandbox);

  // Extension direct fetch gets sign-in redirect (Safari SameSite=Lax) -> forces tab proxy
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://www.amazon.com/ap/signin",
    text: async () => '<form name="signIn"></form>',
  });
  globalThis.browser = {
    storage: { local: { set: async () => {} } },
    tabs: {
      query: async () => [{ id: 101, url: "https://www.amazon.com/your-orders/orders" }],
      sendMessage: async (_tabId, msg) => proxyListener(msg, { id: "milkweed-test" }),
    },
  };

  const client = new AmazonClient();
  const orders = await client.fetchRecentOrders({ lookbackDays: 1095, includeDigital: false });

  // Must capture: 10 (curYear p1) + 4 (curYear p2) + 10 (prevYear p1) + 3 (prevYear p2) + 2 (twoYearsAgo p1) = 29 orders!
  assert.equal(orders.length, 29, `Expected all 29 multi-page/multi-year orders, got ${orders.length}`);
  const bookOrder = orders.find((o) => o.orderId === "111-2026001-0000003");
  assert.ok(bookOrder, "Order #3 with 2015 publication date in book title must NOT be dropped as older than cutoff");
  assert.equal(bookOrder.orderDate.getFullYear(), curYear);
  assert.equal(bookOrder.totalAmount, 23.0);
  assert.equal(activeIframes, 0, "All temporary hydration iframes must be removed after extraction");
});

test("Amazon fetchPaymentsFeed: paginates beyond the first 20 payment swipe/refund entries across older pages", async () => {
  const now = new Date();
  const fmtDate = (daysAgo) => {
    const d = new Date(now.getTime() - daysAgo * 86_400_000);
    return d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  };

  const page1Entries = Array.from({ length: 20 }, (_, idx) => ({
    orderId: `114-1000001-00000${String(idx + 1).padStart(2, "0")}`,
    formattedAmount: `-$${(15 + idx).toFixed(2)}`,
    paymentMethodName: "Visa ****4242",
    transactionDate: fmtDate(idx + 1),
  }));
  const page2Entries = Array.from({ length: 15 }, (_, idx) => ({
    orderId: `114-1000002-00000${String(idx + 1).padStart(2, "0")}`,
    formattedAmount: `-$${(40 + idx).toFixed(2)}`,
    paymentMethodName: "Visa ****4242",
    transactionDate: fmtDate(25 + idx),
  }));

  const page1Html = `
    <html><body>
      <script>"transactionList":${JSON.stringify(page1Entries)},"commonOrderDisplayStrings":{}</script>
      <form action="/cpe/yourpayments/transactions" method="post">
        <input type="hidden" name="ppw-widgetState" value="STATE_TOKEN_PAGE_1" />
        <input type="hidden" name="ie" value="UTF8" />
        <input type="submit" name="ppw-widgetEvent:DefaultNextPageNavigationEvent" value="Next Page" />
      </form>
    </body></html>
  `;
  const page2Html = `
    <html><body>
      <script>"transactionList":${JSON.stringify(page2Entries)},"commonOrderDisplayStrings":{}</script>
    </body></html>
  `;

  globalThis.browser = { tabs: { query: async () => [] } };
  globalThis.fetch = async (url, opts = {}) => {
    const method = String(opts.method || "GET").toUpperCase();
    if (method === "POST" && String(opts.body || "").includes("STATE_TOKEN_PAGE_1")) {
      return { ok: true, status: 200, url, text: async () => page2Html };
    }
    return { ok: true, status: 200, url, text: async () => page1Html };
  };

  const client = new AmazonClient();
  const swipes = await client.fetchPaymentsFeed({ lookbackDays: 365 });
  assert.equal(swipes.length, 35, `Expected 35 payment swipes across 2 pages, got ${swipes.length}`);
  assert.equal(swipes[34].orderId, "114-1000002-0000015");
});

test("ShopAppConnector: continues onto POST /web/api/order-history when /web/api/orders hits its 100-node (99-order) server ceiling", async () => {
  // Simulate live shop.com behavior:
  // - /web/api/orders returns 100 nodes (99 unique orders, all from the last 180 days) and then returns hasNextPage: false!
  // - /web/api/order-history has all 255 active/past orders + 10 archived orders across 5 years (265 total).
  const totalUnarchived = 255;
  const allUnarchivedNodes = Array.from({ length: totalUnarchived }, (_, idx) => {
    const daysAgo = 2 + idx * 5; // 2..1277 days ago (all within 1825d!)
    return {
      __typename: "Order",
      id: `gid://shop/Order/${1000 + idx}`,
      createdAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
      shop: { name: idx % 2 === 0 ? "Quince" : "Vuori" },
      effectiveTotalPrice: { amount: `${(25 + (idx % 70)).toFixed(2)}`, currencyCode: "USD" },
      lineItems: { nodes: [{ id: `li-${idx}`, title: `Shop Item ${idx + 1}`, quantity: 1 }] },
    };
  });
  const archivedHistoryNodes = Array.from({ length: 10 }, (_, idx) => ({
    __typename: "Order",
    id: `gid://shop/Order/ARCH-${idx + 1}`,
    createdAt: new Date(Date.now() - (300 + idx * 20) * 86_400_000).toISOString(),
    shop: { name: "Oura" },
    effectiveTotalPrice: { amount: "299.00", currencyCode: "USD" },
    lineItems: { nodes: [{ id: `li-arch-${idx}`, title: `Archived Oura ${idx + 1}`, quantity: 1 }] },
  }));

  // /web/api/orders hard-caps at the first 99 unique orders!
  const cappedOverviewNodes = allUnarchivedNodes.slice(0, 99);

  globalThis.browser = { tabs: { query: async () => [] } };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const body = JSON.parse(opts.body || "{}");

    if (u.endsWith("/web/api/orders")) {
      if (body.status === "archived") {
        return {
          ok: true,
          status: 200,
          url: "https://shop.com/web/api/orders",
          json: async () => ({ deliveriesOrdersList: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }),
        };
      }
      const offset = body.after ? parseInt(String(body.after).replace("ov_", ""), 10) : 0;
      const slice = cappedOverviewNodes.slice(offset, offset + 10);
      const nextOffset = offset + slice.length;
      const hasNextPage = nextOffset < cappedOverviewNodes.length; // False at 99!
      return {
        ok: true,
        status: 200,
        url: "https://shop.com/web/api/orders",
        json: async () => ({
          deliveriesOrdersList: {
            nodes: slice,
            pageInfo: { hasNextPage, endCursor: hasNextPage ? `ov_${nextOffset}` : null },
          },
        }),
      };
    }

    if (u.endsWith("/web/api/order-history")) {
      const isArchived = String(body.archived) === "true";
      const source = isArchived ? archivedHistoryNodes : allUnarchivedNodes;
      const pageSize = Number(body.pageSize) || 10;
      const offset = body.after ? parseInt(String(body.after).replace("hist_", ""), 10) : 0;
      const slice = source.slice(offset, offset + pageSize);
      const nextOffset = offset + slice.length;
      const hasNextPage = nextOffset < source.length;
      return {
        ok: true,
        status: 200,
        url: "https://shop.com/web/api/order-history",
        json: async () => ({
          deliveriesOrdersList: {
            nodes: slice,
            pageInfo: { hasNextPage, endCursor: hasNextPage ? `hist_${nextOffset}` : null },
          },
        }),
      };
    }

    return { ok: false, status: 404, json: async () => ({}) };
  };

  const conn = new ShopAppConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 1825 });
  assert.equal(
    receipts.length,
    265,
    `ShopAppConnector must paginate /web/api/order-history past 99 orders and capture all 265 orders (got ${receipts.length})`
  );
});

test("TargetConnector: paginates past page 1 when batch.length (19) < pageSize (20) and total_pages is omitted, and does not abort STORE stream on Drive-Up IDs shared with ONLINE", async () => {
  // Simulate live Target /post_orders/v1/orders/history behavior observed in user's 1825d scan:
  // - Page 1 of ONLINE returns 19 orders (< pageSize 20) with NO top-level `total_pages`
  // - Pages 2..4 of ONLINE return 19 orders each (4 * 19 = 76 ONLINE orders)
  // - Page 1 of STORE returns 19 orders; Page 2 of STORE happens to be 19 Drive-Up pickup orders already seen in ONLINE;
  //   Pages 3..4 of STORE return 19 pure Target Circle register receipts each (19 + 0 new + 19 + 19 = 57 new STORE orders)
  // Total expected unique receipts = 76 + 57 = 133 (NOT 38!).
  const mkOrder = (id, daysAgo, isStore = false) => ({
    ...(isStore ? { store_receipt_id: id, order_date: new Date(Date.now() - daysAgo * 86_400_000).toISOString() } : { order_number: id, placed_date: new Date(Date.now() - daysAgo * 86_400_000).toISOString() }),
    summary: { grand_total: "34.50", total_product_price: "32.00", total_tax: "2.50" },
    order_lines: [
      {
        order_line_id: `L-${id}`,
        quantity: 1,
        item: { tcin: "11223344", description: `Target Item ${id}`, unit_price: "32.00" },
      },
    ],
  });

  const onlinePages = [
    Array.from({ length: 19 }, (_, i) => mkOrder(`900100${i + 1}`, 5 + i)),
    Array.from({ length: 19 }, (_, i) => mkOrder(`900200${i + 1}`, 40 + i)),
    Array.from({ length: 19 }, (_, i) => mkOrder(`900300${i + 1}`, 200 + i)),
    Array.from({ length: 19 }, (_, i) => mkOrder(`900400${i + 1}`, 600 + i)),
  ];
  const storePages = [
    Array.from({ length: 19 }, (_, i) => mkOrder(`ST-100-${i + 1}`, 10 + i, true)),
    // Page 2 of STORE shares IDs with onlinePages[0] (Drive-Up pickup overlap!)
    Array.from({ length: 19 }, (_, i) => mkOrder(`900100${i + 1}`, 5 + i, true)),
    Array.from({ length: 19 }, (_, i) => mkOrder(`ST-300-${i + 1}`, 350 + i, true)),
    Array.from({ length: 19 }, (_, i) => mkOrder(`ST-400-${i + 1}`, 900 + i, true)),
  ];

  globalThis.browser = { cookies: { getAll: async () => [] }, tabs: { query: async () => [] } };
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/orders/active")) {
      return { ok: true, status: 200, url: u.href, json: async () => ({ orders: [] }) };
    }
    if (u.pathname.includes("/post_orders/v1/orders/history")) {
      const page = Number(u.searchParams.get("page_number") || "1");
      const type = u.searchParams.get("order_purchase_type");
      const pages = type === "STORE" ? storePages : onlinePages;
      const orders = page >= 1 && page <= pages.length ? pages[page - 1] : [];
      // Intentionally omit `total_pages` and return 19 items (< page_size=20)!
      return {
        ok: true,
        status: 200,
        url: u.href,
        json: async () => ({ orders }),
      };
    }
    return { ok: false, status: 404, url: u.href, json: async () => ({}) };
  };

  const conn = new TargetConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 1825 });
  assert.equal(
    receipts.length,
    133,
    `TargetConnector must paginate all 4 pages of ONLINE and STORE instead of stopping at 38 on page 1 (got ${receipts.length})`
  );
});

test("CostcoConnector: refreshes expired 15-min idToken via MSAL RefreshToken, always sends fallback costco-x-wcs-clientid, and uses gateway-whitelisted receipts + fuel receiptsWithCounts + getOnlineOrders queries when strict gateway 403s non-whitelisted fields", async () => {
  const proxyCode = fs.readFileSync(path.join(extSrcDir, "content/retailerProxy.js"), "utf8");

  const mkJwt = (expSec) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "costco-member", exp: expSec })).toString("base64url");
    return `${hdr}.${body}.sig`;
  };
  const expiredJwt = mkJwt(Math.floor(Date.now() / 1000) - 3600);
  const refreshedJwt = mkJwt(Math.floor(Date.now() / 1000) + 900);

  let proxyListener = null;
  const storageMap = {
    // Expired idToken (>15m old) and NO clientID in localStorage!
    idToken: expiredJwt,
    "msal.refreshtoken.entry": JSON.stringify({
      credentialType: "RefreshToken",
      secret: "msal-valid-refresh-token-secret",
      clientId: "a3a5186b-7c89-4b4c-93a8-dd604e930757",
    }),
  };

  const whDateIso = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
  const gasDateIso = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
  const onlineDateIso = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);

  const handleCostcoGateway = async (targetUrl, opts = {}) => {
    // 1. Azure AD B2C MSAL token refresh endpoint
    if (String(targetUrl).includes("signin.costco.com") && String(targetUrl).includes("/oauth2/v2.0/token")) {
      const bodyStr = String(opts.body || "");
      if (bodyStr.includes("grant_type=refresh_token") && bodyStr.includes("msal-valid-refresh-token-secret")) {
        return {
          ok: true,
          status: 200,
          url: targetUrl,
          text: async () => JSON.stringify({ id_token: refreshedJwt }),
          json: async () => ({ id_token: refreshedJwt }),
        };
      }
      return { ok: false, status: 400, url: targetUrl, text: async () => "{}", json: async () => ({}) };
    }

    // 2. Strict Costco GraphQL API Gateway (`ecom-api.costco.com`)
    const hdrs = Object.fromEntries(
      Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    if (!hdrs["costco-x-wcs-clientid"]) {
      return { ok: false, status: 401, url: targetUrl, text: async () => '{"error":"missing wcs clientid"}', json: async () => ({}) };
    }
    if (hdrs["costco-x-authorization"] !== `Bearer ${refreshedJwt}`) {
      return { ok: false, status: 401, url: targetUrl, text: async () => '{"error":"expired token"}', json: async () => ({}) };
    }

    const payload = JSON.parse(typeof opts.body === "string" ? opts.body : "{}");
    const q = String(payload.query || "");
    const vars = payload.variables || {};

    // Strict gateway rule A: `receiptsWithCounts(startDate, endDate, ...)` 403s if `itemDescription01` is requested!
    // Only `query receipts($startDate, $endDate)` or `receiptsWithCounts(barcode, documentType)` allows `itemDescription01`!
    if (q.includes("receiptsWithCounts") && !q.includes("$barcode") && q.includes("itemDescription01")) {
      return { ok: false, status: 403, url: targetUrl, text: async () => "Forbidden by Gateway", json: async () => ({}) };
    }

    // Strict gateway rule B: `getOnlineOrders` 403s if non-schema `orderedTotalQuantity` or `merchandiseTotalAmount` is requested!
    if (q.includes("getOnlineOrders") && (q.includes("orderedTotalQuantity") || q.includes("merchandiseTotalAmount"))) {
      return { ok: false, status: 403, url: targetUrl, text: async () => "Forbidden by Gateway", json: async () => ({}) };
    }

    // Whitelisted 1: `query receipts($startDate: String!, $endDate: String!)` -> returns warehouse receipts with couponArray
    if (/\bquery\s+receipts\s*\(/.test(q)) {
      return {
        ok: true,
        status: 200,
        url: targetUrl,
        text: async () =>
          JSON.stringify({
            data: {
              receipts: [
                {
                  documentType: "WarehouseReceipt",
                  receiptType: "In-Warehouse",
                  membershipNumber: "111886764284",
                  warehouseName: "DANVERS",
                  warehouseNumber: "301",
                  transactionBarcode: "21030100303122608101420",
                  transactionDate: whDateIso,
                  transactionDateTime: `${whDateIso}T14:20:00`,
                  subTotal: 44.98,
                  taxes: 2.81,
                  total: 47.79,
                  itemArray: [
                    { itemNumber: "1863139", itemDescription01: "CRANBRY FIZZ", unit: 1, amount: 19.99 },
                    { itemNumber: "1990011", itemDescription01: "KS MIXED NUTS", unit: 1, amount: 29.99 },
                  ],
                  // Structured couponArray discount (not duplicated as negative row in itemArray)
                  couponArray: [
                    { couponNumber: "364446", associatedItemNumber: "1863139", amountCoupon: 5.0 },
                  ],
                  tenderArray: [
                    { tenderTypeName: "COSTCO ANYWHERE VISA", amountTender: 47.79, displayAccountNumber: "************7711" },
                  ],
                },
              ],
            },
          }),
        json: async () => JSON.parse(await (await handleCostcoGateway(targetUrl, opts)).text()),
      };
    }

    // Whitelisted 2: `receiptsWithCounts(startDate, endDate, ...)` summary -> returns gas station barcode stub
    if (q.includes("receiptsWithCounts") && !q.includes("$barcode")) {
      return {
        ok: true,
        status: 200,
        url: targetUrl,
        text: async () =>
          JSON.stringify({
            data: {
              receiptsWithCounts: {
                inWarehouse: 1,
                gasStation: 1,
                carWash: 0,
                gasAndCarWash: 0,
                receipts: [
                  {
                    receiptType: "Gas Station",
                    documentType: "FuelReceipts",
                    membershipNumber: "111886764284",
                    transactionBarcode: "21030100901122610100915",
                  },
                ],
              },
            },
          }),
      };
    }

    // Whitelisted 3: `receiptsWithCounts(barcode, documentType: "fuel")` -> returns itemized gas receipt
    if (q.includes("receiptsWithCounts") && q.includes("$barcode") && vars.barcode === "21030100901122610100915") {
      return {
        ok: true,
        status: 200,
        url: targetUrl,
        text: async () =>
          JSON.stringify({
            data: {
              receiptsWithCounts: {
                receipts: [
                  {
                    documentType: "FuelReceipts",
                    receiptType: "Gas Station",
                    warehouseName: "DANVERS",
                    transactionBarcode: "21030100901122610100915",
                    transactionDate: gasDateIso,
                    transactionDateTime: `${gasDateIso}T09:15:00`,
                    subTotal: 38.42,
                    taxes: 0,
                    total: 38.42,
                    itemArray: [
                      { itemNumber: "800877", itemDescription01: "REGULAR GASOLINE", unit: 12.1, amount: 38.42 },
                    ],
                    tenderArray: [
                      { tenderTypeName: "COSTCO ANYWHERE VISA", amountTender: 38.42, displayAccountNumber: "************7711" },
                    ],
                  },
                ],
              },
            },
          }),
      };
    }

    // Whitelisted 4: `getOnlineOrders` minimal whitelisted schema
    if (q.includes("getOnlineOrders")) {
      const inChunk = onlineDateIso >= vars.startDate && onlineDateIso <= vars.endDate;
      const bcOrders =
        inChunk && vars.pageNumber === 1
          ? [
              {
                orderHeaderId: "OH-900",
                orderPlacedDate: onlineDateIso,
                orderNumber: "1099887766",
                orderTotal: 159.99,
                status: "Delivered",
                orderLineItems: [{ itemNumber: "778899", itemDescription: "Vitamix Immersion Blender", status: "Delivered" }],
              },
            ]
          : [];
      return {
        ok: true,
        status: 200,
        url: targetUrl,
        text: async () =>
          JSON.stringify({
            data: {
              getOnlineOrders: {
                pageNumber: vars.pageNumber,
                pageSize: vars.pageSize,
                totalNumberOfRecords: bcOrders.length,
                bcOrders,
              },
            },
          }),
      };
    }

    return { ok: false, status: 400, url: targetUrl, text: async () => "{}" };
  };

  const sandbox = {
    location: { hostname: "www.costco.com", href: "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases" },
    document: { cookie: "" },
    localStorage: {
      get length() {
        return Object.keys(storageMap).length;
      },
      key: (i) => Object.keys(storageMap)[i] ?? null,
      getItem: (k) => (Object.prototype.hasOwnProperty.call(storageMap, k) ? storageMap[k] : null),
      setItem: (k, v) => {
        storageMap[k] = String(v);
      },
    },
    sessionStorage: { length: 0, key: () => null, getItem: () => null },
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    fetch: handleCostcoGateway,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    browser: {
      runtime: {
        id: "milkweed-test",
        onMessage: {
          addListener: (fn) => {
            proxyListener = fn;
          },
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(proxyCode, sandbox);

  // Direct extension fetch is blocked by Akamai WAF -> forces tab proxy
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    url: "https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql",
    text: async () => "Akamai Denied",
    json: async () => ({}),
  });

  // Simulate background auto-tab starting on signin.costco.com OIDC redirect for 1 poll, then settling on www.costco.com
  let openTabs = [];
  let tabPolls = 0;
  globalThis.browser = {
    cookies: {
      getAll: async () => [{ name: "WC_PERSISTENT", value: "valid-costco-persistent-cookie" }],
    },
    tabs: {
      query: async () => openTabs.filter((t) => !t.url.includes("signin.costco.com")),
      create: async ({ url, active }) => {
        const t = { id: 606, url: "https://signin.costco.com/e0714dd4/oauth2/v2.0/authorize", active, status: "loading" };
        openTabs = [t];
        return t;
      },
      get: async (id) => {
        tabPolls += 1;
        const t = openTabs.find((x) => x.id === id);
        if (t && tabPolls >= 2) {
          t.url = "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases";
          t.status = "complete";
        }
        return t || null;
      },
      remove: async (id) => {
        openTabs = openTabs.filter((x) => x.id !== id);
      },
      sendMessage: async (_tabId, msg) => proxyListener(msg, { id: "milkweed-test" }),
    },
  };

  const conn = new CostcoConnector();
  const receipts = await conn.fetchRecentReceipts({ lookbackDays: 1825 });

  assert.equal(receipts.length, 3, `Expected warehouse + gas + online = 3 receipts, got ${receipts.length}`);
  const wh = receipts.find((r) => r.orderId === "21030100303122608101420");
  assert.ok(wh, "Warehouse receipt from `query receipts` must be captured");
  const cranbry = wh.lineItems.find((i) => i.name === "CRANBRY FIZZ");
  assert.equal(cranbry.unitPrice, 14.99, "Structured couponArray $5.00 discount must be folded onto CRANBRY FIZZ");

  const gas = receipts.find((r) => r.orderId === "21030100901122610100915");
  assert.ok(gas, "Gas station receipt from `receiptsWithCounts` summary + fuel detail must be captured");
  assert.equal(gas.merchantName, "Costco Gas");
  assert.equal(gas.totalAmount, 38.42);

  const online = receipts.find((r) => r.orderId === "1099887766");
  assert.ok(online, "Online order from gateway-whitelisted `getOnlineOrders` must be captured");
  assert.equal(online.totalAmount, 159.99);
});
