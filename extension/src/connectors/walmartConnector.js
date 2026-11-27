/**
 * Walmart Connector.
 * Ingests Walmart.com online delivery, store pickup, and in-store Walmart Pay purchases.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";

function parseMoney(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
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

      const resp = await fetch(`${this.baseUrl}/orders`, { credentials: "include" });
      const ok = resp.ok && !resp.url.includes("/account/login");
      return {
        authenticated: ok,
        userIdentifier: ok ? "Walmart Session Active" : undefined,
      };
    } catch (_) {
      return { authenticated: false };
    }
  }

  async fetchRecentReceipts({ lookbackDays = 60 }) {
    const receipts = [];
    try {
      const resp = await fetch(`${this.baseUrl}/orchestra/orders?limit=25`, {
        credentials: "include",
        headers: { "Accept": "application/json, text/html" }
      });
      if (!resp.ok || resp.url?.includes("/account/login")) return receipts;

      const contentType = resp.headers.get("content-type") || "";
      let orders = [];

      if (contentType.includes("application/json")) {
        const data = await resp.json();
        orders = data.orders || data.orderList || [];
      } else if (typeof DOMParser !== "undefined") {
        const html = await resp.text();
        const doc = new DOMParser().parseFromString(html, "text/html");
        const nextData = doc.querySelector("script#__NEXT_DATA__");
        if (nextData) {
          try {
            const parsed = JSON.parse(nextData.textContent);
            orders =
              parsed?.props?.pageProps?.initialData?.orderHistory?.orders ||
              parsed?.props?.pageProps?.orders ||
              [];
          } catch (_) {}
        }
      }

      for (const o of orders) {
        const items = (o.items || o.orderLines || []).map(li => {
          return new NormalizedItem({
            name: li.productName || li.name || "Walmart Item",
            quantity: li.quantity || 1,
            unitPrice: parseMoney(li.price ?? li.unitPrice, 0),
            itemUrl: li.productUrl ? `${this.baseUrl}${li.productUrl}` : undefined,
          });
        });

        const totalAmount = parseMoney(o.totalAmount ?? o.orderTotal, 0);
        const orderDate = o.orderDate || o.createdDate || new Date().toISOString();
        const orderId = String(o.orderId || o.id || Date.now());

        receipts.push(new NormalizedReceipt({
          sourcePlatform: "walmart",
          merchantName: "Walmart",
          orderId,
          orderDate,
          totalAmount,
          tax: parseMoney(o.taxAmount, undefined),
          shipping: parseMoney(o.shippingAmount, undefined),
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
