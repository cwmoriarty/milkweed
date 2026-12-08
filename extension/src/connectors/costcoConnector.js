/**
 * Costco Connector.
 * Ingests Costco Wholesale warehouse in-store register receipts and Costco.com delivery orders
 * via Costco's Order & Receipt GraphQL API (ecom-api.costco.com/ebusiness/order/v1/orders/graphql),
 * reading active member session tokens from open costco.com tabs (localStorage/sessionStorage)
 * with live Orders & Purchases DOM fallback.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";
import { logDiag, throwIfAborted } from "../utils/diag.js";

const COSTCO_GQL_URL = "https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql";
const COSTCO_WEB_CLIENT_IDENTIFIER = "481b1aec-aa3b-454b-b81b-48187e28f205";
const COSTCO_ORDERS_PAGE_URL = "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases";
const COSTCO_DEFAULT_ECOM_WAREHOUSE = "847";

const COSTCO_WAREHOUSE_RECEIPTS_GQL = `
  query receiptsWithCounts($startDate: String!, $endDate: String!, $documentType: String!, $documentSubType: String!) {
    receiptsWithCounts(startDate: $startDate, endDate: $endDate, documentType: $documentType, documentSubType: $documentSubType) {
      inWarehouse
      gasStation
      receipts {
        warehouseName
        receiptType
        documentType
        transactionBarcode
        transactionDateTime
        transactionDate
        total
        subTotal
        taxes
        itemArray {
          itemNumber
          itemDescription01
          itemDescription02
          unit
          amount
        }
        tenderArray {
          tenderTypeCode
          tenderDescription
          amountTender
          displayAccountNumber
        }
      }
    }
  }
`;

const COSTCO_ONLINE_ORDERS_GQL = `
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

function fmtSlashDate(d) {
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`;
}

function fmtIsoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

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
        "costco whse"
      ],
      requiredOrigins: [
        "*://*.costco.com/*"
      ],
      supportsReverseLookup: false,
    });
    this.baseUrl = "https://www.costco.com";
    this.ordersUrl = COSTCO_ORDERS_PAGE_URL;
  }

  async _queryCostcoTabs() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query) return [];
    try {
      const tabs = await browserAPI.tabs.query({ url: this.requiredOrigins });
      return (tabs || [])
        .filter(t => t?.id && !/signin-ui\.costco\.com|\/LogonForm/i.test(String(t.url || "")))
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

  /**
   * Retrieve Costco GraphQL session credentials (`idToken`, `clientID`, `warehouseNumber`)
   * primarily from `localStorage` / `sessionStorage` on an open `costco.com` tab,
   * with cookie fallback if present.
   */
  async _getSessionCredentials() {
    let idToken = null;
    let clientID = null;
    let warehouseNumber = null;

    const tabs = await this._queryCostcoTabs();
    for (const tab of tabs) {
      try {
        const res = await this._sendTabMessageWithEnsure(tab.id, { type: "COSTCO_SESSION_SYNC" });
        if (res?.ok) {
          if (!idToken && res.idToken) idToken = res.idToken;
          if (!clientID && res.clientID) clientID = res.clientID;
          if (!warehouseNumber && res.warehouseNumber) warehouseNumber = res.warehouseNumber;
          if (idToken) break;
        }
      } catch (e) {
        logDiag("costcoConnector:sessionSync", e);
      }
    }

    const browserAPI = globalThis.browser || globalThis.chrome;
    if (browserAPI?.cookies?.getAll && (!idToken || !clientID)) {
      try {
        const cookies = await browserAPI.cookies.getAll({ domain: "costco.com" });
        for (const c of cookies || []) {
          const name = String(c?.name || "");
          const val = String(c?.value || "");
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
      } catch (e) {
        logDiag("costcoConnector:cookies", e);
      }
    }

    return {
      idToken,
      clientID,
      warehouseNumber: warehouseNumber || COSTCO_DEFAULT_ECOM_WAREHOUSE,
    };
  }

  async _getIdToken() {
    const creds = await this._getSessionCredentials();
    return creds.idToken;
  }

  _buildGraphqlHeaders({ idToken, clientID }) {
    const headers = {
      "Accept": "*/*",
      "Content-Type": "application/json-patch+json",
      "client-identifier": COSTCO_WEB_CLIENT_IDENTIFIER,
      "costco-x-authorization": `Bearer ${idToken}`,
      "costco.env": "ecom",
      "costco.service": "restOrders",
    };
    if (clientID) {
      headers["costco-x-wcs-clientid"] = clientID;
    }
    return headers;
  }

  async _postCostcoGraphql(headers, payload, signal = null) {
    throwIfAborted(signal);
    const resp = await this._fetchWithTabProxy(
      COSTCO_GQL_URL,
      {
        method: "POST",
        credentials: "omit",
        headers,
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      },
      { loginUrlSubstring: "/LogonForm" }
    );
    if (!resp?.ok) return null;
    try {
      return await resp.json();
    } catch (e) {
      logDiag("costcoConnector:gqlJson", e);
      return null;
    }
  }

  async checkAuthStatus() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      const creds = await this._getSessionCredentials();
      if (creds.idToken) {
        return { authenticated: true, userIdentifier: "Costco Member Session" };
      }

      if (browserAPI?.cookies?.getAll) {
        const cookies = await browserAPI.cookies.getAll({ domain: "costco.com" });
        const hasSession = (cookies || []).some(c =>
          c.name.includes("Logon") ||
          c.name.includes("costcoAuth") ||
          c.name.includes("userToken") ||
          c.name.includes("idToken")
        );
        if (hasSession) {
          return { authenticated: true, userIdentifier: "Costco Member Session" };
        }
      }

      const tabs = await this._queryCostcoTabs();
      if (tabs.some(t => /myaccount/i.test(String(t.url || "")))) {
        return { authenticated: true, userIdentifier: "Costco Account Tab Open" };
      }
      return { authenticated: false };
    } catch (e) {
      logDiag("costcoConnector:checkAuth", e);
      return { authenticated: false };
    }
  }

  _normalizeRawOrders(orders = []) {
    const out = [];
    for (const o of orders) {
      if (!o || typeof o !== "object") continue;
      const orderId = String(
        o.orderNumber || o.sourceOrderNumber || o.transactionBarcode || o.orderHeaderId || o.id || ""
      ).trim();
      if (!orderId) continue;

      const rawItems = o.items || o.itemArray || o.orderLineItems || [];
      const items = rawItems.map(it => {
        const qty = Number(it.unit || it.quantity || 1) || 1;
        const rawAmt = it.unitPrice ?? (it.amount != null ? Number(it.amount) / qty : null);
        const descParts = [it.itemDescription, it.itemDescription01, it.itemDescription02, it.description, it.name]
          .map(s => String(s || "").trim())
          .filter(Boolean);
        const name = descParts[0] || "Costco Item";
        return new NormalizedItem({
          name,
          quantity: qty,
          unitPrice: rawAmt != null && Number.isFinite(Number(rawAmt)) ? Number(rawAmt) : null,
          sku: it.itemNumber || null,
        });
      });

      const tenders = Array.isArray(o.tenderArray) ? o.tenderArray : [];
      const tenderLabel = (t) => String(t?.tenderDescription || t?.tenderTypeName || t?.tenderType || "");
      const tenderAmt = (t) => Number(t?.amountTender ?? t?.amount ?? 0);

      const cardTender = tenders.find(t => !/cash|shop card|rebate|certificate/i.test(tenderLabel(t)));
      const shopCardSum = tenders
        .filter(t => /shop card|rebate|certificate/i.test(tenderLabel(t)))
        .reduce((acc, t) => acc + (tenderAmt(t) || 0), 0);

      const totalAmount = Number(o.total ?? o.orderTotal ?? 0);
      const giftCardAmount = shopCardSum > 0 ? shopCardSum : null;
      const cardCharged = cardTender ? tenderAmt(cardTender) : null;
      const netChargedAmount =
        cardCharged != null && cardCharged > 0 && cardCharged < totalAmount - 0.01
          ? cardCharged
          : giftCardAmount && totalAmount > giftCardAmount
            ? Math.round((totalAmount - giftCardAmount) * 100) / 100
            : null;

      const last4Match = String(cardTender?.displayAccountNumber || "").match(/(\d{4})$/);
      const rawDate = o.orderPlacedDate || o.orderedDate || o.transactionDateTime || o.transactionDate || null;
      const parsedDate = parseValidDate(rawDate);

      out.push(new NormalizedReceipt({
        sourcePlatform: "costco",
        merchantName: o.receiptType && /gas/i.test(String(o.receiptType)) ? "Costco Gas" : "Costco Wholesale",
        orderId,
        orderDate: parsedDate,
        totalAmount,
        subtotal: o.subTotal != null ? Number(o.subTotal) : null,
        tax: o.taxes != null ? Number(o.taxes) : null,
        giftCardAmount,
        netChargedAmount,
        paymentMethod: last4Match
          ? { cardBrand: tenderLabel(cardTender) || "Card", last4: last4Match[1] }
          : null,
        lineItems: items.length > 0 ? items : [new NormalizedItem({ name: "Costco Warehouse Purchase" })],
        rawRef: this.ordersUrl,
      }));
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

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    const receiptsById = new Map();
    const addReceipts = (list) => {
      for (const r of list || []) {
        if (r?.orderId && !receiptsById.has(r.orderId)) {
          receiptsById.set(r.orderId, r);
        }
      }
    };

    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - lookbackDays);
    onProgress?.(`Costco: querying warehouse & online orders (${fmtSlashDate(start)} – ${fmtSlashDate(end)})...`);

    try {
      const creds = await this._getSessionCredentials();
      if (creds.idToken) {
        const headers = this._buildGraphqlHeaders(creds);

        // Fetch Warehouse (90-day chunks) and Online (180-day chunks) in parallel
        const fetchWarehouse = async () => {
          try {
            let windowEnd = new Date(end);
            while (windowEnd >= start) {
              throwIfAborted(signal);
              const windowStart = new Date(windowEnd);
              windowStart.setDate(windowStart.getDate() - 89);
              const effectiveStart = windowStart < start ? start : windowStart;

              const whJson = await this._postCostcoGraphql(
                headers,
                {
                  query: COSTCO_WAREHOUSE_RECEIPTS_GQL,
                  variables: {
                    startDate: fmtSlashDate(effectiveStart),
                    endDate: fmtSlashDate(windowEnd),
                    documentType: "all",
                    documentSubType: "all",
                  },
                },
                signal
              );
              const rwc = whJson?.data?.receiptsWithCounts;
              const whReceipts = Array.isArray(rwc?.receipts)
                ? rwc.receipts
                : Array.isArray(rwc?.inWarehouse?.receipts)
                  ? rwc.inWarehouse.receipts
                  : [];
              addReceipts(this._normalizeRawOrders(whReceipts));

              windowEnd = new Date(effectiveStart);
              windowEnd.setDate(windowEnd.getDate() - 1);
            }
          } catch (e) {
            if (signal?.aborted) throw e;
            logDiag("costcoConnector:warehouseGql", e);
          }
        };

        const fetchOnline = async () => {
          try {
            let windowEnd = new Date(end);
            while (windowEnd >= start) {
              throwIfAborted(signal);
              const windowStart = new Date(windowEnd);
              windowStart.setDate(windowStart.getDate() - 179);
              const effectiveStart = windowStart < start ? start : windowStart;

              const pageSize = 50;
              for (let pageNumber = 1; pageNumber <= 10; pageNumber++) {
                throwIfAborted(signal);
                const onlineJson = await this._postCostcoGraphql(
                  headers,
                  {
                    query: COSTCO_ONLINE_ORDERS_GQL,
                    variables: {
                      startDate: fmtIsoDate(effectiveStart),
                      endDate: fmtIsoDate(windowEnd),
                      pageNumber,
                      pageSize,
                      warehouseNumber: creds.warehouseNumber,
                    },
                  },
                  signal
                );
                const onlineBlock = onlineJson?.data?.getOnlineOrders;
                const bcOrders = Array.isArray(onlineBlock?.bcOrders) ? onlineBlock.bcOrders : [];
                addReceipts(this._normalizeRawOrders(bcOrders));

                const totalRecords = Number(onlineBlock?.totalNumberOfRecords || 0);
                if (bcOrders.length < pageSize || (totalRecords > 0 && pageNumber * pageSize >= totalRecords)) {
                  break;
                }
              }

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
      }

      // 3. Zero-404 fallback: scrape visible orders from an already-open Costco Orders & Purchases tab
      if (receiptsById.size === 0) {
        const domReceipts = await this._scrapeOpenTabOrders(signal);
        addReceipts(domReceipts);
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      logDiag("costcoConnector:fetchRecent", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return Array.from(receiptsById.values()).filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
