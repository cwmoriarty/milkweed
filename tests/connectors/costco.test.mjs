import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";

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

test("Issue #2: CostcoConnector never references retired /AjaxOrderHistoryLookupView endpoint", () => {
  const src = fs.readFileSync(path.join(extSrcDir, "connectors/costcoConnector.js"), "utf8");
  assert.ok(
    !src.includes("AjaxOrderHistoryLookupView"),
    "Retired /AjaxOrderHistoryLookupView endpoint must not remain in costcoConnector.js"
  );
});

test("Issue #2: CostcoConnector injects retailerProxy on Chrome tab, reads localStorage idToken/clientID, and queries GraphQL", async () => {
  const recentIso = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
  let injectedTabs = [];
  let proxyLoaded = false;

  globalThis.chrome = {
    cookies: {
      // Simulate Chrome Costco session where idToken is NOT in cookies (only in localStorage)
      getAll: async () => [{ name: "ak_bmsc", value: "akamai-cookie" }],
    },
    tabs: {
      query: async () => [{ id: 42, url: "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases" }],
      sendMessage: async (_tabId, msg) => {
        if (!proxyLoaded) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        if (msg.type === "COSTCO_SESSION_SYNC") {
          return {
            ok: true,
            idToken: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature_costco_jwt_token",
            clientID: "4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf",
            warehouseNumber: "847",
          };
        }
        return { ok: false };
      },
    },
    scripting: {
      executeScript: async ({ target, files }) => {
        injectedTabs.push({ tabId: target.tabId, files });
        proxyLoaded = true;
      },
    },
  };
  delete globalThis.browser;

  const gqlCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    assert.ok(
      !String(url).includes("AjaxOrderHistoryLookupView"),
      `Unexpected call to retired endpoint: ${url}`
    );
    const body = JSON.parse(opts.body);
    gqlCalls.push({ url, headers: opts.headers, body });

    if (body.query.includes("receiptsWithCounts")) {
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({
          data: {
            receiptsWithCounts: {
              inWarehouse: 1,
              gasStation: 0,
              receipts: [
                {
                  warehouseName: "SEATTLE #1",
                  receiptType: "In-Warehouse",
                  transactionBarcode: "20261125000199",
                  transactionDateTime: `${recentIso}T14:22:00`,
                  total: 145.5,
                  subTotal: 135.0,
                  taxes: 10.5,
                  itemArray: [
                    { itemNumber: "123456", itemDescription01: "KIRKLAND OLIVE OIL", unit: 1, amount: 24.99 },
                    { itemNumber: "789012", itemDescription01: "ORGANIC BLUEBERRIES", unit: 2, amount: 15.98 },
                  ],
                  tenderArray: [
                    { tenderTypeCode: "SC", tenderDescription: "Costco Shop Card", amountTender: 25.0 },
                    {
                      tenderTypeCode: "VI",
                      tenderDescription: "Visa",
                      amountTender: 120.5,
                      displayAccountNumber: "************4321",
                    },
                  ],
                },
              ],
            },
          },
        }),
      };
    }

    if (body.query.includes("getOnlineOrders")) {
      return {
        ok: true,
        status: 200,
        url,
        json: async () => ({
          data: {
            getOnlineOrders: {
              pageNumber: 1,
              pageSize: 50,
              totalNumberOfRecords: 1,
              bcOrders: [
                {
                  orderHeaderId: "hdr-1",
                  orderPlacedDate: `${recentIso}T09:15:00Z`,
                  orderNumber: "1098765432",
                  orderTotal: 89.99,
                  status: "Delivered",
                  orderLineItems: [
                    { itemNumber: "555111", itemDescription: "Sonicare Replacement Brush Heads" },
                  ],
                },
              ],
            },
          },
        }),
      };
    }

    return { ok: false, status: 400, json: async () => ({}) };
  };

  const connector = new CostcoConnector();
  const auth = await connector.checkAuthStatus();
  assert.equal(auth.authenticated, true);
  assert.equal(injectedTabs.length, 1, "Should dynamically inject retailerProxy.js once when missing");
  assert.deepEqual(injectedTabs[0], { tabId: 42, files: ["src/content/retailerProxy.js"] });

  const receipts = await connector.fetchRecentReceipts({ lookbackDays: 30 });
  assert.equal(receipts.length, 2);
  assert.ok(gqlCalls.length >= 2);

  for (const call of gqlCalls) {
    assert.equal(call.url, "https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql");
    assert.equal(call.headers["client-identifier"], "481b1aec-aa3b-454b-b81b-48187e28f205");
    assert.equal(
      call.headers["costco-x-authorization"],
      "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature_costco_jwt_token"
    );
    assert.equal(call.headers["costco-x-wcs-clientid"], "4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf");
    assert.equal(call.headers["costco.env"], "ecom");
    assert.equal(call.headers["costco.service"], "restOrders");
  }

  const wh = receipts.find(r => r.orderId === "20261125000199");
  assert.ok(wh);
  assert.equal(wh.totalAmount, 145.5);
  assert.equal(wh.giftCardAmount, 25.0);
  assert.equal(wh.netChargedAmount, 120.5);
  assert.deepEqual(wh.paymentMethod, { cardBrand: "Visa", last4: "4321" });
  assert.equal(wh.lineItems.length, 2);

  const online = receipts.find(r => r.orderId === "1098765432");
  assert.ok(online);
  assert.equal(online.totalAmount, 89.99);
  assert.equal(online.lineItems[0].name, "Sonicare Replacement Brush Heads");
});

test("Issue #2: retailerProxy extracts Costco localStorage/MSAL tokens only on costco.com", async () => {
  const proxyCode = fs.readFileSync(path.join(extSrcDir, "content/retailerProxy.js"), "utf8");
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const payloadB64 = Buffer.from(JSON.stringify({ exp: futureExp })).toString("base64url");
  const validJwt = `eyJhbGciOiJSUzI1NiJ9.${payloadB64}.sig_part`;

  function runProxyInHost(hostname, storageMap) {
    let registeredListener = null;
    const store = {
      get length() { return Object.keys(storageMap).length; },
      key: (i) => Object.keys(storageMap)[i] ?? null,
      getItem: (k) => (Object.prototype.hasOwnProperty.call(storageMap, k) ? storageMap[k] : null),
    };
    const sandbox = {
      location: { hostname, href: `https://${hostname}/myaccount/` },
      localStorage: store,
      sessionStorage: { length: 0, key: () => null, getItem: () => null },
      atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
      browser: {
        runtime: {
          id: "milkweed-test",
          onMessage: {
            addListener: (fn) => { registeredListener = fn; },
          },
        },
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(proxyCode, sandbox);
    return registeredListener;
  }

  const costcoListener = runProxyInHost("www.costco.com", {
    clientID: "client-uuid-12345",
    "msal.idtoken.entry": JSON.stringify({ credentialType: "IdToken", secret: validJwt }),
  });
  const sessionRes = await costcoListener({ type: "COSTCO_SESSION_SYNC" }, { id: "milkweed-test" });
  assert.equal(sessionRes.ok, true);
  assert.equal(sessionRes.idToken, validJwt);
  assert.equal(sessionRes.clientID, "client-uuid-12345");
  assert.equal(costcoListener({ type: "COSTCO_SESSION_SYNC" }, { id: "other-ext" }), false);

  const nonCostcoListener = runProxyInHost("www.target.com", { idToken: validJwt });
  const rejected = await nonCostcoListener({ type: "COSTCO_SESSION_SYNC" }, { id: "milkweed-test" });
  assert.equal(rejected.ok, false);
});

test("Warehouse modal receipt parser extracts items, multi-qty, coupons, taxes, and normalizes cleanly", () => {
  const proxyCode = fs.readFileSync(path.join(extSrcDir, "content/retailerProxy.js"), "utf8");
  const sandbox = {
    location: { hostname: "www.costco.com", href: "https://www.costco.com/myaccount/" },
    browser: { runtime: { id: "milkweed-test", onMessage: { addListener: () => {} } } },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(proxyCode, sandbox);

  const rawModalText = [
    "DANVERS #301",
    "180 COMMONWEALTH AVE",
    "DANVERS, MA 01923",
    "21030100300932610101018",
    "E 33666 BEEF RIBEYE 59.00 N",
    "390142 /33666 6.50-",
    "2 @ 7.49 E 57554 BLUEBERRIES 14.98 N",
    "E 1901573 BATH MAT 13.99 Y",
    "SUBTOTAL 81.47",
    "TAX 0.87",
    "**** TOTAL 82.34",
    "10/10/2026 10:18 301 3 93 45",
    "VISA 82.34",
  ].join("\n");

  const parsed = sandbox.__milkweedRetailerProxyHelpers.parseCostcoWarehouseReceiptText(rawModalText);
  assert.equal(parsed.transactionBarcode, "21030100300932610101018");
  assert.equal(parsed.warehouseName, "DANVERS");
  assert.equal(parsed.date, "10/10/2026");
  assert.equal(parsed.subTotal, 81.47);
  assert.equal(parsed.taxes, 0.87);
  assert.equal(parsed.orderTotal, 82.34);
  assert.equal(parsed.tenderArray[0].tenderDescription, "VISA");

  const conn = new CostcoConnector();
  const [normalized] = conn._normalizeRawOrders([
    {
      orderNumber: parsed.transactionBarcode,
      transactionBarcode: parsed.transactionBarcode,
      receiptType: "In-Warehouse",
      orderPlacedDate: parsed.date,
      orderTotal: parsed.orderTotal,
      subTotal: parsed.subTotal,
      taxes: parsed.taxes,
      itemArray: parsed.itemArray,
      tenderArray: parsed.tenderArray,
    },
  ]);

  assert.equal(normalized.orderId, "21030100300932610101018");
  assert.equal(normalized.totalAmount, 82.34);
  assert.equal(normalized.subtotal, 81.47);
  assert.equal(normalized.tax, 0.87);
  assert.equal(normalized.lineItems.length, 3);
  assert.equal(normalized.lineItems[0].name, "BEEF RIBEYE");
  assert.equal(normalized.lineItems[0].unitPrice, 52.5);
  assert.equal(normalized.lineItems[1].name, "BLUEBERRIES");
  assert.equal(normalized.lineItems[1].quantity, 2);
  assert.equal(normalized.lineItems[2].name, "BATH MAT");
  assert.equal(normalized.lineItems[2].unitPrice, 13.99);
});
