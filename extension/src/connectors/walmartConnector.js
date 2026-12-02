/**
 * Walmart Connector.
 * Ingests Walmart.com online delivery, store pickup, driver tips, gift-card split
 * tenders, and in-store Walmart Pay purchases via Orchestra GraphQL & __NEXT_DATA__.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted } from "../utils/diag.js";

const WALMART_PURCHASE_HISTORY_GQL = `
  query PurchaseHistory($limit: Int!) {
    orderHistory(limit: $limit) {
      orders {
        orderId
        orderDate
        totalAmount
        taxAmount
        shippingAmount
        tipAmount
        giftCardAmount
        creditCardAmount
        items {
          productName
          quantity
          unitPrice
          productUrl
        }
      }
    }
  }
`;

function parseMoney(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "object" && value.value !== undefined) {
    return parseMoney(value.value, fallback);
  }
  const num = parseFloat(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(num) ? num : fallback;
}

export class WalmartConnector extends BaseConnector {
  constructor() {
    super({
      id: "walmart",
      displayName: "Walmart",
      supportedMerchants: [
        "walmart",
        "wal-mart",
        "wm supercenter",
        "walmart.com",
        "walmart grocery"
      ],
      requiredOrigins: [
        "*://*.walmart.com/*"
      ],
      supportsReverseLookup: true,
    });
    this.baseUrl = "https://www.walmart.com";
  }

  async checkAuthStatus() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      if (browserAPI?.cookies?.getAll) {
        const cookies = await browserAPI.cookies.getAll({ domain: "walmart.com" });
        const hasSession = cookies.some(c =>
          c.name.includes("auth") || c.name.includes("CID") || c.name === "customer" || c.name === "has_session"
        );
        if (hasSession) {
          return { authenticated: true, userIdentifier: "Walmart Session" };
        }
      }

      const resp = await this._fetchWithTabProxy(
        `${this.baseUrl}/orders`,
        {},
        { loginUrlSubstring: "/account/login" }
      );
      const ok = Boolean(resp?.ok) && !resp.url?.includes("/account/login");
      return {
        authenticated: ok,
        userIdentifier: ok ? "Walmart Session Active" : undefined,
      };
    } catch (_) {
      return { authenticated: false };
    }
  }

  _extractOrdersFromData(data) {
    if (!data || typeof data !== "object") return [];
    return (
      data.orders ||
      data.orderList ||
      data.data?.orderHistory?.orders ||
      data.data?.purchaseHistory?.orders ||
      []
    );
  }

  _extractOrdersFromHtml(html) {
    const doc = parseHtmlDocument(html);
    const nextData = doc.querySelector("script#__NEXT_DATA__");
    if (nextData) {
      try {
        const parsed = JSON.parse(nextData.textContent);
        return (
          parsed?.props?.pageProps?.initialData?.orderHistory?.orders ||
          parsed?.props?.pageProps?.initialData?.data?.orderHistory?.orders ||
          parsed?.props?.pageProps?.orders ||
          []
        );
      } catch (e) { logDiag("walmartConnector:115", e); }
    }
    return [];
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    const receipts = [];
    let orders = [];

    const orderLimit = lookbackDays > 1095 ? 250 : lookbackDays > 365 ? 120 : lookbackDays > 90 ? 60 : 25;
    onProgress?.(`Walmart: querying purchase history (limit ${orderLimit})...`);

    try {
      throwIfAborted(signal);
      // 1. Try Walmart Orchestra PurchaseHistory GraphQL / REST endpoint
      const resp = await this._fetchWithTabProxy(
        `${this.baseUrl}/orchestra/cph/graphql/PurchaseHistory`,
        {
          method: "POST",
          headers: {
            "Accept": "application/json, text/html",
            "Content-Type": "application/json",
            "x-o-segment": "oaoh",
            "x-o-platform": "rweb",
          },
          body: JSON.stringify({
            operationName: "PurchaseHistory",
            query: WALMART_PURCHASE_HISTORY_GQL,
            variables: { limit: orderLimit },
          }),
        },
        { loginUrlSubstring: "/account/login" }
      );

      if (resp.ok && !resp.url?.includes("/account/login")) {
        const contentType = resp.headers?.get?.("content-type") || "";
        if (contentType.includes("application/json")) {
          const data = await resp.json();
          orders = this._extractOrdersFromData(data);
        } else {
          orders = this._extractOrdersFromHtml(await resp.text());
        }
      }

      // 2. Fallback to /orders SSR page (__NEXT_DATA__) or /orchestra/orders JSON
      if (orders.length === 0) {
        throwIfAborted(signal);
        const fallbackResp = await this._fetchWithTabProxy(
          `${this.baseUrl}/orders`,
          { headers: { "Accept": "application/json, text/html" } },
          { loginUrlSubstring: "/account/login" }
        );
        if (fallbackResp.ok && !fallbackResp.url?.includes("/account/login")) {
          const ct = fallbackResp.headers?.get?.("content-type") || "";
          if (ct.includes("application/json")) {
            orders = this._extractOrdersFromData(await fallbackResp.json());
          } else {
            orders = this._extractOrdersFromHtml(await fallbackResp.text());
          }
        }
      }

      for (const o of orders) {
        const rawLines = o.items || o.orderLines || o.groups?.flatMap?.(g => g.items || []) || [];
        const items = rawLines.map(li => {
          const relUrl = li.productUrl || li.canonicalUrl;
          return new NormalizedItem({
            name: li.productName || li.name || li.description || "Walmart Item",
            quantity: li.quantity || 1,
            unitPrice: parseMoney(li.price ?? li.unitPrice ?? li.linePrice, 0),
            itemUrl: relUrl ? (relUrl.startsWith("http") ? relUrl : `${this.baseUrl}${relUrl}`) : undefined,
          });
        });

        const totalAmount = parseMoney(o.totalAmount ?? o.orderTotal ?? o.grandTotal, 0);
        const giftCardAmount = parseMoney(o.giftCardAmount, null);
        const explicitCardAmt = parseMoney(o.creditCardAmount ?? o.netChargedAmount, null);
        const netChargedAmount =
          explicitCardAmt !== null && explicitCardAmt < totalAmount - 0.01
            ? explicitCardAmt
            : giftCardAmount && totalAmount > giftCardAmount
              ? Math.round((totalAmount - giftCardAmount) * 100) / 100
              : null;

        const orderDate = o.orderDate || o.createdDate || null;
        const orderId = String(o.orderId || o.receiptId || o.id || Date.now());

        receipts.push(new NormalizedReceipt({
          sourcePlatform: "walmart",
          merchantName: "Walmart",
          orderId,
          orderDate,
          totalAmount,
          tax: parseMoney(o.taxAmount, undefined),
          shipping: parseMoney(o.shippingAmount, undefined),
          tip: parseMoney(o.tipAmount ?? o.driverTip, null),
          giftCardAmount,
          netChargedAmount,
          lineItems: items,
          rawRef: `${this.baseUrl}/orders/${orderId}`,
        }));
      }
    } catch (e) {
      console.warn("Walmart ingestion non-fatal error:", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
