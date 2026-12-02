/**
 * Costco Connector.
 * Ingests Costco Wholesale warehouse in-store register receipts and Costco.com delivery orders
 * via Costco GraphQL (ecom-api.costco.com) with /AjaxOrderHistoryLookupView fallback.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted } from "../utils/diag.js";

const COSTCO_GQL_URL = "https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql";

const COSTCO_RECEIPTS_GQL = `
  query GetCostcoReceipts($startDate: String!, $endDate: String!) {
    receiptsWithCounts(startDate: $startDate, endDate: $endDate) {
      receipts {
        transactionBarcode
        transactionDateTime
        warehouseName
        total
        subTotal
        taxes
        itemArray {
          itemNumber
          itemDescription01
          unit
          amount
        }
        tenderArray {
          tenderTypeName
          amountTender
          displayAccountNumber
        }
      }
    }
    getOnlineOrders(startDate: $startDate, endDate: $endDate) {
      bcOrders {
        orderNumber
        orderPlacedDate
        orderTotal
        orderLineItems {
          itemDescription
          quantity
          unitPrice
        }
      }
    }
  }
`;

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
  }

  async _getIdToken() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) return null;
    try {
      const cookies = await browserAPI.cookies.getAll({ domain: "costco.com" });
      for (const c of cookies || []) {
        if (
          (c.name.includes("idToken") || c.name.includes("costcoAuth") || c.name.includes("userToken")) &&
          c.value &&
          c.value.length > 15
        ) {
          return c.value;
        }
      }
    } catch (e) { logDiag("costcoConnector:86", e); }
    return null;
  }

  async checkAuthStatus() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      if (browserAPI?.cookies?.getAll) {
        const cookies = await browserAPI.cookies.getAll({ domain: "costco.com" });
        const hasSession = cookies.some(c =>
          c.name.includes("Logon") ||
          c.name.includes("costcoAuth") ||
          c.name.includes("userToken") ||
          c.name.includes("idToken")
        );
        if (hasSession) {
          return { authenticated: true, userIdentifier: "Costco Member Session" };
        }
      }

      const resp = await this._fetchWithTabProxy(
        `${this.baseUrl}/OrderStatusView`,
        {},
        { loginUrlSubstring: "/LogonForm" }
      );
      const ok = Boolean(resp?.ok) && !resp.url?.includes("/LogonForm");
      return {
        authenticated: ok,
        userIdentifier: ok ? "Costco Session Active" : undefined,
      };
    } catch (_) {
      return { authenticated: false };
    }
  }

  _normalizeRawOrders(orders = []) {
    const out = [];
    for (const o of orders) {
      const orderId = String(o.orderNumber || o.transactionBarcode || o.id || Date.now());
      const rawItems = o.items || o.itemArray || o.orderLineItems || [];
      const items = rawItems.map(it => {
        const qty = Number(it.unit || it.quantity || 1) || 1;
        const rawAmt = it.unitPrice ?? (it.amount != null ? Number(it.amount) / qty : null);
        return new NormalizedItem({
          name: it.itemDescription || it.itemDescription01 || it.description || it.name || "Costco Item",
          quantity: qty,
          unitPrice: rawAmt != null && Number.isFinite(Number(rawAmt)) ? Number(rawAmt) : null,
          sku: it.itemNumber || null,
        });
      });

      const tenders = Array.isArray(o.tenderArray) ? o.tenderArray : [];
      const cardTender = tenders.find(t => !/cash|shop card|rebate|certificate/i.test(String(t?.tenderTypeName || "")));
      const shopCardSum = tenders
        .filter(t => /shop card|rebate|certificate/i.test(String(t?.tenderTypeName || "")))
        .reduce((acc, t) => acc + (Number(t?.amountTender) || 0), 0);

      const totalAmount = Number(o.total ?? o.orderTotal ?? 0);
      const giftCardAmount = shopCardSum > 0 ? shopCardSum : null;
      const netChargedAmount =
        cardTender?.amountTender != null && Number(cardTender.amountTender) < totalAmount - 0.01
          ? Number(cardTender.amountTender)
          : giftCardAmount && totalAmount > giftCardAmount
            ? Math.round((totalAmount - giftCardAmount) * 100) / 100
            : null;

      const last4Match = String(cardTender?.displayAccountNumber || "").match(/(\d{4})$/);

      out.push(new NormalizedReceipt({
        sourcePlatform: "costco",
        merchantName: "Costco Wholesale",
        orderId,
        orderDate: o.orderPlacedDate || o.transactionDateTime || o.transactionDate || null,
        totalAmount,
        subtotal: o.subTotal != null ? Number(o.subTotal) : null,
        tax: o.taxes != null ? Number(o.taxes) : null,
        giftCardAmount,
        netChargedAmount,
        paymentMethod: last4Match ? { cardBrand: cardTender?.tenderTypeName, last4: last4Match[1] } : null,
        lineItems: items.length > 0 ? items : [new NormalizedItem({ name: "Costco Warehouse Purchase" })],
        rawRef: `${this.baseUrl}/OrderStatusView?orderNumber=${orderId}`,
      }));
    }
    return out;
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    const receipts = [];
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - lookbackDays);
    const fmt = d => `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`;
    onProgress?.(`Costco: querying warehouse & online orders (${fmt(start)} – ${fmt(end)})...`);

    try {
      // 1. Try Costco GraphQL API (warehouse in-store receipts + online orders, chunked by 365d for 1-5yr lookbacks)
      const idToken = await this._getIdToken();
      if (idToken) {
        try {
          let windowEnd = new Date(end);
          while (windowEnd > start) {
            throwIfAborted(signal);
            const windowStart = new Date(windowEnd);
            windowStart.setDate(windowStart.getDate() - 365);
            const effectiveStart = windowStart < start ? start : windowStart;

            const gqlResp = await this._fetchWithTabProxy(
              COSTCO_GQL_URL,
              {
                method: "POST",
                headers: {
                  "Accept": "application/json",
                  "Content-Type": "application/json",
                  "costco-x-authorization": `Bearer ${idToken}`,
                },
                body: JSON.stringify({
                  query: COSTCO_RECEIPTS_GQL,
                  variables: { startDate: fmt(effectiveStart), endDate: fmt(windowEnd) },
                }),
              },
              { loginUrlSubstring: "/LogonForm" }
            );
            if (gqlResp.ok) {
              const gqlJson = await gqlResp.json();
              const whReceipts = gqlJson?.data?.receiptsWithCounts?.receipts || [];
              const onlineOrders = gqlJson?.data?.getOnlineOrders?.bcOrders || [];
              receipts.push(...this._normalizeRawOrders([...whReceipts, ...onlineOrders]));
            }
            windowEnd = new Date(effectiveStart);
            windowEnd.setDate(windowEnd.getDate() - 1);
          }
        } catch (e) { logDiag("costcoConnector:217", e); }
      }

      // 2. Fallback to /AjaxOrderHistoryLookupView (JSON or server-rendered HTML)
      if (receipts.length === 0) {
        const resp = await this._fetchWithTabProxy(
          `${this.baseUrl}/AjaxOrderHistoryLookupView`,
          { headers: { "Accept": "application/json, text/html" } },
          { loginUrlSubstring: "/LogonForm" }
        );
        if (resp.ok && !resp.url?.includes("/LogonForm")) {
          const contentType = resp.headers?.get?.("content-type") || "";
          if (contentType.includes("application/json")) {
            const data = await resp.json();
            const orders =
              data.orders ||
              data.receipts ||
              data.data?.receiptsWithCounts?.receipts ||
              [];
            receipts.push(...this._normalizeRawOrders(orders));
          } else {
            const html = await resp.text();
            const doc = parseHtmlDocument(html);
            const rows = doc.querySelectorAll(".order-history-row, tr.myaccount-orders");
            for (const row of rows) {
              const orderId = row.querySelector(".order-number, td.order-num")?.textContent.trim() || String(Date.now());
              const totalText = row.querySelector(".order-total, td.order-total")?.textContent || "";
              const totalMatch = totalText.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?)/);
              const totalAmount = totalMatch ? parseFloat(totalMatch[1].replace(/,/g, "")) : 0;

              const dateText = row.querySelector(".order-date, td.order-date")?.textContent.trim() || "";
              const orderDate = parseValidDate(dateText);

              const items = [];
              const itemEls = row.querySelectorAll(".item-description, td.order-items span");
              for (const itemEl of itemEls) {
                const title = itemEl.textContent.trim();
                if (title) items.push(new NormalizedItem({ name: title }));
              }

              if (items.length === 0) {
                items.push(new NormalizedItem({ name: "Costco Warehouse Purchase" }));
              }

              receipts.push(new NormalizedReceipt({
                sourcePlatform: "costco",
                merchantName: "Costco Wholesale",
                orderId,
                orderDate,
                totalAmount,
                lineItems: items,
                rawRef: `${this.baseUrl}/OrderStatusView?orderNumber=${orderId}`,
              }));
            }
          }
        }
      }
    } catch (e) {
      console.warn("Costco ingestion non-fatal error:", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
