/**
 * Costco Connector.
 * Ingests Costco Wholesale warehouse in-store register receipts (including instant savings
 * `/sku` coupon rows, `EE/sku` bottle deposits, register voids, returns, and gas receipts)
 * and Costco.com online orders via Costco's Order & Receipt GraphQL API
 * (`ecom-api.costco.com/ebusiness/order/v1/orders/graphql`), with Safari/0-tab background
 * session harvesting and live Orders & Purchases DOM fallback.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";
import { logDiag, throwIfAborted, fetchWithTimeout } from "../utils/diag.js";
import {
  normalizeAccountEmail,
  extractEmailFromJwt,
  cacheConnectorEmail,
  getCachedConnectorEmail,
} from "../utils/accountEmail.js";

const COSTCO_GQL_URL = "https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql";
const COSTCO_WEB_CLIENT_IDENTIFIER = "481b1aec-aa3b-454b-b81b-48187e28f205";
const COSTCO_DEFAULT_WCS_CLIENT_ID = "4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf";
const COSTCO_ORDERS_PAGE_URL = "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases";
const COSTCO_DEFAULT_ECOM_WAREHOUSE = "847";

// Gateway-whitelisted query for full itemized In-Warehouse merchandise receipts
const COSTCO_LIST_RECEIPTS_GQL = `
  query receipts($startDate: String!, $endDate: String!) {
    receipts(startDate: $startDate, endDate: $endDate) {
      documentType
      receiptType
      membershipNumber
      transactionType
      transactionDateTime
      transactionDate
      warehouseShortName
      warehouseNumber
      warehouseName
      warehouseCity
      warehouseState
      warehouseAddress1
      warehouseAddress2
      warehousePostalCode
      transactionBarcode
      totalItemCount
      instantSavings
      subTotal
      taxes
      total
      registerNumber
      transactionNumber
      operatorNumber
      itemArray {
        itemNumber
        itemDescription01
        itemDescription02
        itemDepartmentNumber
        itemUnitPriceAmount
        unit
        amount
        taxFlag
        refundFlag
        voidFlag
        entryMethod
        fuelUnitQuantity
        fuelUomCode
        fuelGradeCode
      }
      couponArray {
        couponNumber
        associatedItemNumber
        amountCoupon
      }
      tenderArray {
        tenderTypeName
        amountTender
        walletType
        displayAccountNumber
        approvalNumber
        entryMethod
      }
    }
  }
`;

// Gateway-whitelisted summary query for category counts + Gas Station receipt barcodes
const COSTCO_RECEIPT_SUMMARY_GQL = `
  query receiptsWithCounts($startDate: String!, $endDate: String!, $documentType: String!, $documentSubType: String!) {
    receiptsWithCounts(startDate: $startDate, endDate: $endDate, documentType: $documentType, documentSubType: $documentSubType) {
      inWarehouse
      gasStation
      carWash
      gasAndCarWash
      receipts {
        receiptType
        documentType
        membershipNumber
        transactionBarcode
      }
    }
  }
`;

// Gateway-whitelisted per-barcode detail query (used for Gas Station / FuelReceipts)
const COSTCO_RECEIPT_DETAIL_GQL = `
  query receiptsWithCounts($barcode: String!, $documentType: String!) {
    receiptsWithCounts(barcode: $barcode, documentType: $documentType) {
      receipts {
        documentType
        receiptType
        membershipNumber
        transactionType
        transactionDateTime
        transactionDate
        warehouseShortName
        warehouseNumber
        warehouseName
        warehouseCity
        warehouseState
        warehouseAddress1
        warehouseAddress2
        warehousePostalCode
        transactionBarcode
        totalItemCount
        instantSavings
        subTotal
        taxes
        total
        registerNumber
        transactionNumber
        operatorNumber
        itemArray {
          itemNumber
          itemDescription01
          itemDescription02
          itemDepartmentNumber
          itemUnitPriceAmount
          unit
          amount
          taxFlag
          refundFlag
          voidFlag
          entryMethod
          fuelUnitQuantity
          fuelUomCode
          fuelGradeCode
        }
        couponArray {
          couponNumber
          associatedItemNumber
          amountCoupon
        }
        tenderArray {
          tenderTypeName
          amountTender
          walletType
          displayAccountNumber
          approvalNumber
          entryMethod
        }
      }
    }
  }
`;

// Gateway-whitelisted query for Costco.com online orders
const COSTCO_ONLINE_ORDERS_WHITELISTED_GQL = `
  query getOnlineOrders($startDate: String!, $endDate: String!, $pageNumber: Int, $pageSize: Int, $warehouseNumber: String!) {
    getOnlineOrders(startDate: $startDate, endDate: $endDate, pageNumber: $pageNumber, pageSize: $pageSize, warehouseNumber: $warehouseNumber) {
      pageNumber
      pageSize
      totalNumberOfRecords
      bcOrders {
        orderHeaderId
        orderPlacedDate: orderedDate
        orderNumber: sourceOrderNumber
        orderTotal
        status
        orderLineItems {
          itemNumber
          itemDescription
          status
        }
      }
    }
  }
`;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function fmtSlashDate(d) {
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`;
}

function fmtIsoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Parse Costco monetary values including register trailing-minus strings (`"5.00-"`, `"1.50-"`).
 */
function parseCostcoMoney(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "object") {
    if (value.amount !== undefined) return parseCostcoMoney(value.amount, fallback);
    if (value.value !== undefined) return parseCostcoMoney(value.value, fallback);
  }
  const raw = String(value).trim();
  if (!raw) return fallback;
  const trailingNegative = /-\s*$/.test(raw) || /^\(.*\)$/.test(raw);
  const cleaned = raw.replace(/[^0-9.-]/g, "").replace(/-$/, "");
  if (!cleaned) return fallback;
  const num = parseFloat(cleaned);
  if (!Number.isFinite(num)) return fallback;
  return trailingNegative && num > 0 ? -num : num;
}

function normalizeSku(sku) {
  const raw = String(sku ?? "").trim();
  if (!raw) return "";
  const stripped = raw.replace(/^0+/, "");
  return stripped || raw;
}

/**
 * Safari/WebKit-safe Costco date parser supporting:
 * - `"11/15/2025 - 04:43pm"` (Warehouse UI/receipt timestamp)
 * - `"2025-11-15 11:15:00"` (space-separated SQL datetime)
 * - `"11/15/2025"`, ISO-8601 strings, and 23-digit `transactionBarcode` date fallback.
 */
function parseCostcoDate(rawValue, transactionBarcode = "") {
  if (rawValue instanceof Date) {
    return isNaN(rawValue.getTime()) ? null : rawValue;
  }
  const str = String(rawValue || "").trim();
  if (str) {
    // 1. `MM/DD/YYYY` with optional `- 04:43pm` or `16:43`
    const slashMatch = str.match(
      /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s*(?:-|,)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?$/i
    );
    if (slashMatch) {
      const month = Number(slashMatch[1]);
      const day = Number(slashMatch[2]);
      const year = Number(slashMatch[3]);
      let hour = slashMatch[4] != null ? Number(slashMatch[4]) : 12;
      const min = slashMatch[5] != null ? Number(slashMatch[5]) : 0;
      const sec = slashMatch[6] != null ? Number(slashMatch[6]) : 0;
      const meridiem = (slashMatch[7] || "").toLowerCase();
      if (meridiem === "pm" && hour < 12) hour += 12;
      if (meridiem === "am" && hour === 12) hour = 0;
      const constructed = new Date(year, month - 1, day, hour, min, sec);
      if (!isNaN(constructed.getTime())) return constructed;
    }

    // 2. Space-separated ISO/SQL timestamp (`YYYY-MM-DD HH:mm:ss` -> `YYYY-MM-DDTHH:mm:ss`)
    const sqlIso = str.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?)/, "$1T$2");
    const direct = parseValidDate(sqlIso);
    if (direct) return direct;
  }

  // 3. Fallback: 23-digit Costco warehouse barcode embeds YYMMDD at index 12..18
  //    e.g. `21030100303122511151643` -> `251115` -> `2025-11-15`
  const bc = String(transactionBarcode || "").trim();
  if (/^\d{23}$/.test(bc)) {
    const yy = Number(bc.slice(12, 14));
    const mm = Number(bc.slice(14, 16));
    const dd = Number(bc.slice(16, 18));
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      const d = new Date(2000 + yy, mm - 1, dd, 12, 0, 0);
      if (!isNaN(d.getTime())) return d;
    }
  }

  return null;
}

const COSTCO_AUTH_COOKIE_RE =
  /^(WC_AUTHENTICATION_|WC_USERACTIVITY_|C_WCS_|CS_USER|Logon|costcoAuth|userToken|idToken|jwt_token)/i;

export class CostcoConnector extends BaseConnector {
  constructor() {
    super({
      id: "costco",
      displayName: "Costco Wholesale",
      supportedMerchants: [
        "costco",
        "costco wholesale",
        "costco.com",
        "costco gas",
        "costco whse",
      ],
      requiredOrigins: [
        "https://www.costco.com/*",
        "https://ecom-api.costco.com/*",
        "https://signin.costco.com/*",
      ],
      supportsReverseLookup: false,
    });
    this.baseUrl = "https://www.costco.com";
    this.ordersUrl = COSTCO_ORDERS_PAGE_URL;
    this.preferTabProxy = false;
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
    this._autoTabGen = 0;
    this._lastAuthDiag = null;
  }

  async _queryCostcoTabs() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query) return [];
    try {
      const tabs = await browserAPI.tabs.query({ url: this.requiredOrigins });
      return (tabs || [])
        .filter((t) => t?.id && !/signin\.costco\.com|signin-ui\.costco\.com|\/LogonForm/i.test(String(t.url || "")))
        .sort((a, b) => {
          const aAcct = /myaccount|orders/i.test(String(a.url || "")) ? 0 : 1;
          const bAcct = /myaccount|orders/i.test(String(b.url || "")) ? 0 : 1;
          return aAcct - bAcct;
        });
    } catch (e) {
      logDiag("costcoConnector:queryTabs", e);
      return [];
    }
  }

  async _inspectCostcoCookies() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) {
      return { hasSessionCookie: false, hasAutoTabCandidateCookie: false, idToken: null, clientID: null };
    }

    let hasSessionCookie = false;
    let hasAutoTabCandidateCookie = false;
    let idToken = null;
    let clientID = null;

    for (const filter of [{ domain: "costco.com" }, { url: "https://www.costco.com/" }]) {
      try {
        const cookies = await browserAPI.cookies.getAll(filter);
        for (const c of cookies || []) {
          const name = String(c?.name || "").trim();
          const val = String(c?.value || "").trim();
          if (!name || !val) continue;

          const isAnonymousWcsCookie =
            /^WC_(?:AUTHENTICATION|USERACTIVITY)_-1002$/i.test(name) ||
            /^C_WCS_CLIENT_ID$/i.test(name);
          if (
            !isAnonymousWcsCookie &&
            val.length >= 6 &&
            val !== "GUEST" &&
            val !== "-1002"
          ) {
            if (COSTCO_AUTH_COOKIE_RE.test(name)) {
              hasSessionCookie = true;
              hasAutoTabCandidateCookie = true;
            } else if (/^WC_PERSISTENT$/i.test(name)) {
              hasAutoTabCandidateCookie = true;
            }
          }
          if (
            !idToken &&
            (name.includes("idToken") || name.includes("costcoAuth") || name.includes("userToken") || name === "jwt_token") &&
            val.length > 20
          ) {
            idToken = val;
          }
          if (!clientID && /C_WCS_CLIENT_ID|clientID|client_id/i.test(name) && val.length >= 8) {
            clientID = val;
          }
        }
        if (hasSessionCookie && clientID) break;
      } catch (e) {
        logDiag("costcoConnector:cookies", e);
      }
    }

    return { hasSessionCookie, hasAutoTabCandidateCookie, idToken, clientID };
  }

  async _ensureAutoProxyTab() {
    if (this._autoProxyTabPromise) return this._autoProxyTabPromise;
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.create) return null;

    const myGen = this._autoTabGen;
    this._autoProxyTabPromise = (async () => {
      const { hasSessionCookie, hasAutoTabCandidateCookie } = await this._inspectCostcoCookies();
      if ((!hasSessionCookie && !hasAutoTabCandidateCookie) || myGen !== this._autoTabGen) return null;
      try {
        const created = await browserAPI.tabs.create({
          url: this.ordersUrl,
          active: false,
        });
        if (!created?.id) return null;
        if (myGen !== this._autoTabGen) {
          await browserAPI.tabs.remove?.(created.id).catch(() => {});
          return null;
        }
        this._autoProxyTabId = created.id;

        if (browserAPI.tabs.get) {
          const deadline = Date.now() + 9500;
          while (Date.now() < deadline && myGen === this._autoTabGen) {
            const current = await browserAPI.tabs.get(created.id).catch((e) => {
              logDiag("costcoConnector:pollAutoTab", e);
              return null;
            });
            if (!current) break;
            const curUrl = String(current.url || "");
            const onSigninBounce = /signin\.costco\.com|signin-ui\.costco\.com|\/LogonForm/i.test(curUrl);
            if (!onSigninBounce && current.status === "complete") {
              if (myGen !== this._autoTabGen) {
                await browserAPI.tabs.remove?.(created.id).catch(() => {});
                return null;
              }
              return current;
            }
            await new Promise((r) => setTimeout(r, 200));
          }
          if (myGen !== this._autoTabGen) {
            await browserAPI.tabs.remove?.(created.id).catch(() => {});
            return null;
          }
          const finalTab = await browserAPI.tabs.get(created.id).catch(() => created);
          return finalTab || created;
        }
        return created;
      } catch (e) {
        logDiag("costcoConnector:createAutoTab", e);
        return null;
      }
    })();

    return this._autoProxyTabPromise;
  }

  async cleanupAutoProxyTab() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    this._autoTabGen += 1;
    const tabId = this._autoProxyTabId;
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
    if (tabId != null && browserAPI?.tabs?.remove) {
      try {
        await browserAPI.tabs.remove(tabId);
      } catch (e) {
        logDiag("costcoConnector:removeAutoTab", e);
      }
    }
  }

  /**
   * Retrieve Costco GraphQL session credentials (`idToken`, `clientID`, `warehouseNumber`)
   * from an open `costco.com` tab (or temporary background helper tab during scans),
   * with cookie fallback.
   */
  async _getSessionCredentials({ allowAutoTab = false } = {}) {
    let idToken = null;
    let clientID = null;
    let warehouseNumber = null;
    let accountEmail = null;
    this._lastAuthDiag = null;

    const syncFromTabs = async (tabs) => {
      for (const tab of tabs) {
        if (!tab?.id) continue;
        try {
          const res = await this._sendTabMessageWithEnsure(tab.id, { type: "COSTCO_SESSION_SYNC" });
          if (res?.ok) {
            if (!idToken && res.idToken) idToken = res.idToken;
            if (!clientID && res.clientID) clientID = res.clientID;
            if (!warehouseNumber && res.warehouseNumber) warehouseNumber = res.warehouseNumber;
            if (!accountEmail && res.accountEmail) accountEmail = normalizeAccountEmail(res.accountEmail);
            if (idToken) break;
          }
        } catch (e) {
          logDiag("costcoConnector:sessionSync", e);
        }
      }
    };

    const existingTabs = await this._queryCostcoTabs();
    await syncFromTabs(existingTabs);

    const cookieSnap = await this._inspectCostcoCookies();
    if (!idToken && cookieSnap.idToken) idToken = cookieSnap.idToken;
    if (!clientID && cookieSnap.clientID) clientID = cookieSnap.clientID;

    if (!idToken && allowAutoTab) {
      const browserAPI = globalThis.browser || globalThis.chrome;
      const autoTab = await this._ensureAutoProxyTab();
      if (autoTab?.id) {
        const pollDeadline = Date.now() + 6500;
        let sawSigninRedirect = false;
        while (!idToken && Date.now() < pollDeadline) {
          const liveTab = browserAPI?.tabs?.get
            ? await browserAPI.tabs.get(autoTab.id).catch(() => autoTab)
            : autoTab;
          const liveUrl = String(liveTab?.url || "");
          if (/signin\.costco\.com|signin-ui\.costco\.com|\/LogonForm/i.test(liveUrl)) {
            sawSigninRedirect = true;
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          sawSigninRedirect = false;
          await syncFromTabs([liveTab || autoTab]);
          if (idToken) break;
          await new Promise((r) => setTimeout(r, 300));
        }
        if (!idToken && sawSigninRedirect) {
          this._lastAuthDiag = "signin_redirect";
        }
      }
      if (!idToken) {
        this._lastAuthDiag = this._lastAuthDiag || "no_id_token";
      }
    }

    const resolvedEmail = accountEmail || extractEmailFromJwt(idToken) || null;
    if (resolvedEmail) {
      await cacheConnectorEmail(this.id, resolvedEmail);
    }

    return {
      idToken,
      clientID: clientID || COSTCO_DEFAULT_WCS_CLIENT_ID,
      warehouseNumber: warehouseNumber || COSTCO_DEFAULT_ECOM_WAREHOUSE,
      accountEmail: resolvedEmail,
    };
  }

  async _getIdToken() {
    const creds = await this._getSessionCredentials({ allowAutoTab: false });
    return creds.idToken;
  }

  _buildGraphqlHeaders({ idToken, clientID }) {
    return {
      Accept: "*/*",
      "Content-Type": "application/json-patch+json",
      "client-identifier": COSTCO_WEB_CLIENT_IDENTIFIER,
      "costco-x-authorization": `Bearer ${idToken}`,
      "costco-x-wcs-clientid": clientID || COSTCO_DEFAULT_WCS_CLIENT_ID,
      "costco.env": "ecom",
      "costco.service": "restOrders",
    };
  }

  async _tryTabGraphqlProxy(headers, bodyStr) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage) return null;
    const tabs = await this._queryCostcoTabs();
    if (this._autoProxyTabId != null && !tabs.some((t) => t.id === this._autoProxyTabId)) {
      tabs.push({ id: this._autoProxyTabId, url: this.ordersUrl });
    }
    for (const tab of tabs) {
      if (!tab?.id) continue;
      try {
        const proxyRes = await this._sendTabMessageWithEnsure(tab.id, {
          type: "RETAILER_FETCH_PROXY",
          url: COSTCO_GQL_URL,
          method: "POST",
          credentials: "omit",
          headers,
          body: bodyStr,
        });
        if (
          proxyRes?.ok &&
          !String(proxyRes.url || "").includes("/LogonForm") &&
          typeof proxyRes.text === "string"
        ) {
          const parsed = JSON.parse(proxyRes.text);
          if (parsed && typeof parsed === "object") {
            this.preferTabProxy = true;
            return parsed;
          }
        }
      } catch (e) {
        logDiag("costcoConnector:tabGqlProxy", e);
      }
    }
    return null;
  }

  async _postCostcoGraphql(headers, payload, signal = null) {
    throwIfAborted(signal);
    const normalizedPayload =
      payload && typeof payload.query === "string"
        ? { ...payload, query: payload.query.replace(/\s+/g, " ").trim() }
        : payload;
    const bodyStr = JSON.stringify(normalizedPayload);

    if (this.preferTabProxy) {
      const proxiedFirst = await this._tryTabGraphqlProxy(headers, bodyStr);
      if (proxiedFirst) return proxiedFirst;
    }

    try {
      const resp = await fetchWithTimeout(
        COSTCO_GQL_URL,
        {
          method: "POST",
          credentials: "omit",
          headers,
          body: bodyStr,
          ...(signal ? { signal } : {}),
        },
        20_000
      );
      if (resp?.ok && !String(resp.url || "").includes("/LogonForm")) {
        const directData = await resp.json();
        if (directData && typeof directData === "object") {
          return directData;
        }
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      logDiag("costcoConnector:directGql", e);
    }

    if (!this.preferTabProxy) {
      throwIfAborted(signal);
      const proxied = await this._tryTabGraphqlProxy(headers, bodyStr);
      if (proxied) return proxied;
    }

    return null;
  }

  async checkAuthStatus() {
    try {
      const creds = await this._getSessionCredentials({ allowAutoTab: false });
      const cachedEmail = creds.accountEmail || (await getCachedConnectorEmail(this.id));
      if (creds.idToken) {
        return {
          authenticated: true,
          email: cachedEmail || undefined,
          userIdentifier: cachedEmail || "Costco Member Session",
        };
      }

      const { hasSessionCookie } = await this._inspectCostcoCookies();
      if (hasSessionCookie) {
        return {
          authenticated: true,
          email: cachedEmail || undefined,
          userIdentifier: cachedEmail || "Costco Member Session",
        };
      }

      const tabs = await this._queryCostcoTabs();
      if (tabs.some((t) => /myaccount/i.test(String(t.url || "")))) {
        return {
          authenticated: true,
          email: cachedEmail || undefined,
          userIdentifier: cachedEmail || "Costco Account Tab Open",
        };
      }
      await cacheConnectorEmail(this.id, null);
      return { authenticated: false };
    } catch (e) {
      logDiag("costcoConnector:checkAuth", e);
      return { authenticated: false };
    }
  }

  /**
   * Parse Costco warehouse `itemArray` and online `orderLineItems`, folding
   * instant savings coupon lines (`/1863139` `5.00-`), linked bottle deposits (`EE/1863139`),
   * and cashier register voids (`unit: -1`) into clean product items.
   */
  _parseCostcoLineItems(rawItems = [], { isRefundReceipt = false, receiptTotal = 0 } = {}) {
    const entries = [];

    const findEntryBySku = (targetNormSku) => {
      if (!targetNormSku) return null;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].normSku === targetNormSku && entries[i].lineAmount > 0) {
          return entries[i];
        }
      }
      return null;
    };

    const findLastPositiveEntry = () => {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].lineAmount == null || entries[i].lineAmount > 0) {
          return entries[i];
        }
      }
      return null;
    };

    for (const it of rawItems) {
      if (!it || typeof it !== "object") continue;

      const rawSku = it.itemNumber != null ? String(it.itemNumber).trim() : null;
      const normSku = normalizeSku(rawSku);
      const desc1 = String(
        it.itemDescription || it.itemDescription01 || it.description || it.name || ""
      ).trim();
      const desc2 = String(it.itemDescription02 || "").trim();

      const refMatch1 = desc1.match(/^(?:EE)?\/\s*0*(\d{3,12})\b/i);
      const refMatch2 = desc2.match(/^(?:EE)?\/\s*0*(\d{3,12})\b/i);
      const referencedSku = normalizeSku(refMatch1?.[1] || refMatch2?.[1] || "");

      const rawUnit = Number(it.orderedTotalQuantity ?? it.unit ?? it.quantity ?? 1);
      const explicitLineAmt = parseCostcoMoney(it.amount ?? it.merchandiseTotalAmount, null);
      const explicitUnitPrice = parseCostcoMoney(it.unitPrice ?? it.itemUnitPriceAmount ?? it.price, null);

      const absUnit = Number.isFinite(rawUnit) && rawUnit !== 0 ? Math.abs(rawUnit) : 1;
      const isIntegerQty = Math.abs(absUnit - Math.round(absUnit)) < 1e-6;
      const qty = isIntegerQty ? Math.max(1, Math.round(absUnit)) : 1;

      const lineAmount =
        explicitLineAmt !== null
          ? explicitLineAmt
          : explicitUnitPrice !== null
            ? round2(explicitUnitPrice * qty * (rawUnit < 0 && explicitUnitPrice > 0 ? -1 : 1))
            : null;

      if (!isRefundReceipt && lineAmount !== null) {
        // 1. Instant savings / manufacturer coupon row (e.g. `364446  /1863139  5.00-` or `/ 57554  1.50-`)
        const isCouponOrDiscount =
          lineAmount < 0 &&
          (Boolean(referencedSku) ||
            Boolean(refMatch1) ||
            /^\/|\b(?:cpn|coupon|instant\s*sav|discount|rebate|promo)\b/i.test(desc1));
        if (isCouponOrDiscount) {
          const target = findEntryBySku(referencedSku) || findLastPositiveEntry();
          if (target && target.lineAmount != null) {
            target.lineAmount = round2(Math.max(0, target.lineAmount + lineAmount));
          }
          continue;
        }

        // 2. Cashier register void on a purchase receipt (`unit: -1, amount: -13.39` matching earlier scan)
        if (lineAmount < 0) {
          const voidTarget = findEntryBySku(normSku);
          if (voidTarget && voidTarget.lineAmount != null) {
            voidTarget.lineAmount = round2(voidTarget.lineAmount + lineAmount);
            voidTarget.qty = Math.max(1, voidTarget.qty - qty);
            if (voidTarget.lineAmount <= 0.004) {
              const idx = entries.indexOf(voidTarget);
              if (idx !== -1) entries.splice(idx, 1);
            }
          } else {
            const fallback = findLastPositiveEntry();
            if (fallback && fallback.lineAmount != null) {
              fallback.lineAmount = round2(Math.max(0, fallback.lineAmount + lineAmount));
            }
          }
          continue;
        }

        // 3. Linked bottle/CRV deposit (`MA BOTTLE DEPST` + `itemDescription02: "EE/1863139"`, `0.75`)
        if (lineAmount > 0 && referencedSku && !refMatch1) {
          const depositTarget = findEntryBySku(referencedSku);
          if (depositTarget && depositTarget.lineAmount != null) {
            depositTarget.lineAmount = round2(depositTarget.lineAmount + lineAmount);
            continue;
          }
        }
      }

      // Build clean combined product description (`itemDescription01` + `itemDescription02` if continuation)
      const cleanDesc1 = refMatch1 ? "" : desc1;
      const cleanDesc2 =
        desc2 && !refMatch2 && !cleanDesc1.toLowerCase().includes(desc2.toLowerCase()) ? desc2 : "";
      const fullName = [cleanDesc1, cleanDesc2].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      if (!fullName && (lineAmount === null || lineAmount <= 0)) continue;

      const normalizedLineAmt =
        lineAmount !== null ? (isRefundReceipt ? Math.abs(lineAmount) : lineAmount) : null;

      entries.push({
        name: fullName || "Costco Item",
        rawSku: rawSku || null,
        normSku,
        qty,
        lineAmount: normalizedLineAmt,
      });
    }

    const items = entries
      .filter((e) => e.lineAmount === null || e.lineAmount > 0.004)
      .map(
        (e) =>
          new NormalizedItem({
            name: e.name,
            quantity: e.qty,
            unitPrice: e.lineAmount !== null ? round2(e.lineAmount / e.qty) : null,
            sku: e.rawSku,
          })
      );

    if (items.length === 1 && items[0].unitPrice === null && receiptTotal > 0) {
      const singleQty = Math.max(1, items[0].quantity || 1);
      const computedUnit = round2(receiptTotal / singleQty);
      items[0].unitPrice = computedUnit;
      items[0].price = computedUnit;
    }

    return items;
  }

  _normalizeRawOrders(orders = []) {
    const out = [];
    for (const o of orders) {
      if (!o || typeof o !== "object") continue;
      const orderId = String(
        o.orderNumber || o.sourceOrderNumber || o.transactionBarcode || o.orderHeaderId || o.id || ""
      ).trim();
      if (!orderId) continue;

      const signedTotal = parseCostcoMoney(o.total ?? o.orderTotal, 0) || 0;
      const isRefundReceipt =
        signedTotal < 0 ||
        /refund|return/i.test(String(o.transactionType || o.receiptType || o.status || ""));
      const totalAmount = Math.abs(signedTotal);
      const refundAmount = isRefundReceipt && totalAmount > 0 ? totalAmount : null;

      const baseItems = Array.isArray(o.items || o.itemArray || o.orderLineItems)
        ? [...(o.items || o.itemArray || o.orderLineItems)]
        : [];
      const coupons = Array.isArray(o.couponArray) ? o.couponArray : [];
      if (!isRefundReceipt && coupons.length > 0) {
        // Check which SKUs already have an inline negative `/sku` discount row in `itemArray`
        const skusWithInlineCoupon = new Set();
        for (const it of baseItems) {
          const amt = parseCostcoMoney(it?.amount ?? it?.merchandiseTotalAmount, null);
          if (amt !== null && amt < 0) {
            const d1 = String(it?.itemDescription || it?.itemDescription01 || "").trim();
            const d2 = String(it?.itemDescription02 || "").trim();
            const m = d1.match(/^(?:EE)?\/\s*0*(\d{3,12})\b/i) || d2.match(/^(?:EE)?\/\s*0*(\d{3,12})\b/i);
            if (m?.[1]) skusWithInlineCoupon.add(normalizeSku(m[1]));
          }
        }
        for (const cpn of coupons) {
          if (!cpn || cpn.voidflagCoupon) continue;
          const cpnAmt = Math.abs(parseCostcoMoney(cpn.amountCoupon, 0) || 0);
          if (!(cpnAmt > 0)) continue;
          const assocSku = normalizeSku(cpn.associatedItemNumber);
          if (assocSku && skusWithInlineCoupon.has(assocSku)) continue;
          baseItems.push({
            itemNumber: cpn.couponNumber || "",
            itemDescription01: assocSku ? `/${assocSku}` : "INSTANT SAVINGS",
            unit: 0,
            amount: -cpnAmt,
          });
        }
      }
      const items = this._parseCostcoLineItems(baseItems, {
        isRefundReceipt,
        receiptTotal: totalAmount,
      });

      const tenders = Array.isArray(o.tenderArray) ? o.tenderArray : [];
      const tenderLabel = (t) =>
        String(t?.tenderDescription || t?.tenderTypeName || t?.tenderType || "").trim();
      const tenderAmt = (t) => Math.abs(parseCostcoMoney(t?.amountTender ?? t?.amount, 0) || 0);

      const cardTender = tenders.find((t) => !/cash|shop card|rebate|certificate/i.test(tenderLabel(t)));
      const shopCardSum = round2(
        tenders
          .filter((t) => /shop card|rebate|certificate/i.test(tenderLabel(t)))
          .reduce((acc, t) => acc + tenderAmt(t), 0)
      );

      const giftCardAmount = !isRefundReceipt && shopCardSum > 0 ? shopCardSum : null;
      const cardCharged = cardTender ? tenderAmt(cardTender) : null;
      const netChargedAmount =
        !isRefundReceipt && cardCharged != null && cardCharged > 0 && cardCharged < totalAmount - 0.01
          ? cardCharged
          : giftCardAmount && totalAmount > giftCardAmount
            ? round2(totalAmount - giftCardAmount)
            : null;

      const last4Match = String(cardTender?.displayAccountNumber || "").match(/(\d{4})$/);
      const rawDate =
        o.orderPlacedDate || o.orderedDate || o.transactionDateTime || o.transactionDate || null;
      const parsedDate = parseCostcoDate(rawDate, o.transactionBarcode);

      const rawSubtotal = parseCostcoMoney(o.subTotal, null);
      const rawTax = parseCostcoMoney(o.taxes, null);

      out.push(
        new NormalizedReceipt({
          sourcePlatform: "costco",
          merchantName:
            o.receiptType && /gas/i.test(String(o.receiptType)) ? "Costco Gas" : "Costco Wholesale",
          orderId,
          orderDate: parsedDate,
          totalAmount,
          subtotal: rawSubtotal != null ? Math.abs(rawSubtotal) : null,
          tax: rawTax != null ? Math.abs(rawTax) : null,
          giftCardAmount,
          netChargedAmount,
          refundAmount,
          paymentMethod: last4Match
            ? { cardBrand: tenderLabel(cardTender) || "Card", last4: last4Match[1] }
            : null,
          lineItems: items.length > 0 ? items : [new NormalizedItem({ name: "Costco Warehouse Purchase" })],
          rawRef: this.ordersUrl,
          status: isRefundReceipt ? "REFUND" : "COMPLETED",
        })
      );
    }
    return out;
  }

  async _scrapeOpenTabOrders(signal = null) {
    const tabs = await this._queryCostcoTabs();
    const collected = [];
    for (const tab of tabs) {
      throwIfAborted(signal);
      try {
        const res = await this._sendTabMessageWithEnsure(tab.id, { type: "COSTCO_DOM_SCRAPE" });
        if (res?.ok && Array.isArray(res.orders) && res.orders.length > 0) {
          collected.push(...this._normalizeRawOrders(res.orders));
        }
      } catch (e) {
        logDiag("costcoConnector:domScrape", e);
      }
    }
    return collected;
  }

  async _queryListReceiptsRange(headers, startDateObj, endDateObj, signal) {
    // Costco's `query receipts($startDate, $endDate)` serves up to ~3 years + 1 month in a single call.
    const candidates = [
      { startDate: fmtIsoDate(startDateObj), endDate: fmtIsoDate(endDateObj) },
    ];
    const maxFloor = new Date(endDateObj);
    maxFloor.setDate(1);
    maxFloor.setFullYear(endDateObj.getFullYear() - 3);
    maxFloor.setMonth(maxFloor.getMonth() - 1);
    if (startDateObj < maxFloor) {
      candidates.push({ startDate: fmtIsoDate(maxFloor), endDate: fmtIsoDate(endDateObj) });
    }

    for (const vars of candidates) {
      const json = await this._postCostcoGraphql(
        headers,
        { query: COSTCO_LIST_RECEIPTS_GQL, variables: vars },
        signal
      );
      if (Array.isArray(json?.data?.receipts)) {
        return json.data.receipts;
      }
    }
    return null;
  }

  async _queryWarehouseSummaryChunk(headers, startDateObj, endDateObj, signal) {
    const slashVars = {
      startDate: fmtSlashDate(startDateObj),
      endDate: fmtSlashDate(endDateObj),
      documentType: "all",
      documentSubType: "all",
    };

    let whJson = await this._postCostcoGraphql(
      headers,
      { query: COSTCO_RECEIPT_SUMMARY_GQL, variables: slashVars },
      signal
    );
    if (!whJson?.data?.receiptsWithCounts) {
      const isoVars = {
        ...slashVars,
        startDate: fmtIsoDate(startDateObj),
        endDate: fmtIsoDate(endDateObj),
      };
      whJson = await this._postCostcoGraphql(
        headers,
        { query: COSTCO_RECEIPT_SUMMARY_GQL, variables: isoVars },
        signal
      );
    }
    return whJson;
  }

  async _queryFuelReceiptDetail(headers, barcode, signal) {
    if (!barcode) return null;
    const detailJson = await this._postCostcoGraphql(
      headers,
      {
        query: COSTCO_RECEIPT_DETAIL_GQL,
        variables: { barcode: String(barcode), documentType: "fuel" },
      },
      signal
    );
    const list = detailJson?.data?.receiptsWithCounts?.receipts;
    return Array.isArray(list) && list.length > 0 ? list[0] : null;
  }

  async _queryOnlinePage(headers, startDateObj, endDateObj, pageNumber, pageSize, warehouseNumber, signal) {
    const vars = {
      startDate: fmtIsoDate(startDateObj),
      endDate: fmtIsoDate(endDateObj),
      pageNumber,
      pageSize,
      warehouseNumber,
    };

    return await this._postCostcoGraphql(
      headers,
      { query: COSTCO_ONLINE_ORDERS_WHITELISTED_GQL, variables: vars },
      signal
    );
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    const receiptsById = new Map();
    const addReceipts = (list) => {
      let added = 0;
      for (const r of list || []) {
        if (r?.orderId && !receiptsById.has(r.orderId)) {
          receiptsById.set(r.orderId, r);
          added += 1;
        }
      }
      return added;
    };

    const end = new Date();
    const start = new Date();
    // Include a 5-day buffer before lookbackDays so warehouse trips settling a few days later in Monarch match
    start.setDate(end.getDate() - (lookbackDays + 5));
    onProgress?.(`Costco: querying warehouse & online orders (${fmtSlashDate(start)} – ${fmtSlashDate(end)})...`);

    try {
      const creds = await this._getSessionCredentials({ allowAutoTab: true });
      if (creds.idToken) {
        const headers = this._buildGraphqlHeaders(creds);

        // 1. Warehouse + Gas Station receipts:
        //    a) `query receipts($startDate, $endDate)` returns all itemized in-warehouse merchandise receipts
        //    b) `query receiptsWithCounts(...)` discovers Gas Station barcodes (+ serves full rows on summary mocks)
        const fetchWarehouse = async () => {
          try {
            const directWhList = await this._queryListReceiptsRange(headers, start, end, signal);
            if (Array.isArray(directWhList) && directWhList.length > 0) {
              addReceipts(this._normalizeRawOrders(directWhList));
            }

            const seenFuelBarcodes = new Set();
            let windowEnd = new Date(end);
            let consecutiveErrors = 0;
            let chunkIndex = 0;
            while (windowEnd >= start) {
              throwIfAborted(signal);
              const windowStart = new Date(windowEnd);
              windowStart.setDate(windowStart.getDate() - 89);
              const effectiveStart = windowStart < start ? new Date(start) : windowStart;

              const whJson = await this._queryWarehouseSummaryChunk(headers, effectiveStart, windowEnd, signal);
              const rwc = whJson?.data?.receiptsWithCounts;
              if (rwc) {
                consecutiveErrors = 0;
                const summaryRows = Array.isArray(rwc.receipts)
                  ? rwc.receipts
                  : Array.isArray(rwc.inWarehouse?.receipts)
                    ? rwc.inWarehouse.receipts
                    : [];

                const fullRows = [];
                const fuelBarcodes = [];
                for (const row of summaryRows) {
                  if (!row || typeof row !== "object") continue;
                  const isFuel =
                    row.receiptType === "Gas Station" ||
                    row.documentType === "FuelReceipts" ||
                    /gas|fuel/i.test(String(row.receiptType || row.documentType || ""));
                  if (row.total != null) {
                    fullRows.push(row);
                  } else if (isFuel && row.transactionBarcode && !seenFuelBarcodes.has(row.transactionBarcode)) {
                    seenFuelBarcodes.add(row.transactionBarcode);
                    fuelBarcodes.push(row.transactionBarcode);
                  }
                }

                if (fullRows.length > 0) {
                  addReceipts(this._normalizeRawOrders(fullRows));
                }
                for (const barcode of fuelBarcodes) {
                  throwIfAborted(signal);
                  const fuelDetail = await this._queryFuelReceiptDetail(headers, barcode, signal);
                  if (fuelDetail) {
                    addReceipts(this._normalizeRawOrders([fuelDetail]));
                  }
                }
              } else {
                consecutiveErrors += 1;
                if (chunkIndex >= 4 && consecutiveErrors >= 4) break;
              }

              chunkIndex += 1;
              if (chunkIndex % 4 === 0 && receiptsById.size > 0) {
                onProgress?.(
                  `Costco: loaded ${receiptsById.size} receipt(s) back to ${fmtSlashDate(effectiveStart)}...`
                );
              }

              windowEnd = new Date(effectiveStart);
              windowEnd.setDate(windowEnd.getDate() - 1);
            }
          } catch (e) {
            if (signal?.aborted) throw e;
            logDiag("costcoConnector:warehouseGql", e);
          }
        };

        // 2. Online orders: walk backward across the entire lookback in 180-day windows with multi-page pagination
        const fetchOnline = async () => {
          try {
            let windowEnd = new Date(end);
            let consecutiveErrors = 0;
            let chunkIndex = 0;
            while (windowEnd >= start) {
              throwIfAborted(signal);
              const windowStart = new Date(windowEnd);
              windowStart.setDate(windowStart.getDate() - 179);
              const effectiveStart = windowStart < start ? new Date(start) : windowStart;

              const pageSize = 50;
              const maxPagesPerChunk = 30;
              let chunkHadData = false;

              for (let pageNumber = 1; pageNumber <= maxPagesPerChunk; pageNumber++) {
                throwIfAborted(signal);
                const onlineJson = await this._queryOnlinePage(
                  headers,
                  effectiveStart,
                  windowEnd,
                  pageNumber,
                  pageSize,
                  creds.warehouseNumber,
                  signal
                );
                const onlineBlock = onlineJson?.data?.getOnlineOrders;
                if (!onlineBlock) {
                  if (pageNumber === 1) consecutiveErrors += 1;
                  break;
                }
                chunkHadData = true;
                consecutiveErrors = 0;

                const bcOrders = Array.isArray(onlineBlock.bcOrders) ? onlineBlock.bcOrders : [];
                const added = addReceipts(this._normalizeRawOrders(bcOrders));

                const totalRecords = Number(onlineBlock.totalNumberOfRecords || 0);
                if (
                  bcOrders.length < pageSize ||
                  added === 0 ||
                  (totalRecords > 0 && pageNumber * pageSize >= totalRecords)
                ) {
                  break;
                }
              }

              chunkIndex += 1;
              if (!chunkHadData && chunkIndex >= 3 && consecutiveErrors >= 3) break;

              windowEnd = new Date(effectiveStart);
              windowEnd.setDate(windowEnd.getDate() - 1);
            }
          } catch (e) {
            if (signal?.aborted) throw e;
            logDiag("costcoConnector:onlineGql", e);
          }
        };

        await Promise.all([fetchWarehouse(), fetchOnline()]);
      } else {
        logDiag("costcoConnector:noIdToken", "No Costco idToken found in open costco.com tabs or cookies");
        if (this._lastAuthDiag === "signin_redirect") {
          onProgress?.("Costco: sign-in required (open costco.com Orders & Purchases and sign in).");
        } else {
          onProgress?.("Costco: active idToken not found (open costco.com Orders & Purchases in a tab and re-scan).");
        }
      }

      // 3. Zero-404 fallback: scrape visible orders from an already-open Costco Orders & Purchases tab
      if (receiptsById.size === 0) {
        const domReceipts = await this._scrapeOpenTabOrders(signal);
        addReceipts(domReceipts);
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      logDiag("costcoConnector:fetchRecent", e);
    } finally {
      await this.cleanupAutoProxyTab();
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (lookbackDays + 5));
    return Array.from(receiptsById.values()).filter((r) => r.orderDate && r.orderDate >= cutoff);
  }
}
