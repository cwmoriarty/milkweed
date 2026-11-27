/**
 * Shop App (Shop Pay / Shopify DTC) Connector.
 * Ingests purchase receipts across hundreds of Shopify DTC brands (Quince, Vuori, Allbirds, etc.)
 * via active browser session on shop.app.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";

function parseMoney(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "object" && value.amount !== undefined) {
    return parseMoney(value.amount, fallback);
  }
  const num = parseFloat(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(num) ? num : fallback;
}

export class ShopAppConnector extends BaseConnector {
  constructor() {
    super({
      id: "shop_app",
      displayName: "Shop Pay (Shopify DTC)",
      supportedMerchants: [
        "shop pay",
        "shopify",
        "shop.app",
        "sp *",
        "sp ",
        "quince",
        "vuori",
        "allbirds",
        "brooklinen",
        "glossier",
        "oura",
        "cotopaxi",
        "ruggable",
        "rothys",
        "blueland",
        "gymshark",
        "bombas",
        "chubbies",
        "caraway",
        "our place"
      ],
      requiredOrigins: [
        "*://*.shop.app/*"
      ],
      supportsReverseLookup: false,
    });
    this.baseUrl = "https://shop.app";
  }

  async checkAuthStatus() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      if (browserAPI?.cookies?.getAll) {
        const cookies = await browserAPI.cookies.getAll({ domain: "shop.app" });
        const hasSession = cookies.some(c =>
          c.name.includes("session") || c.name.includes("user") || c.name.includes("auth") || c.name === "_shop_essential"
        );
        if (hasSession) {
          return { authenticated: true, userIdentifier: "Shop Pay Session" };
        }
      }

      const resp = await fetch(`${this.baseUrl}/api/user`, { credentials: "include" });
      const ok = resp.ok;
      return {
        authenticated: ok,
        userIdentifier: ok ? "Shop App Active" : undefined,
      };
    } catch (_) {
      return { authenticated: false };
    }
  }

  async fetchRecentReceipts({ lookbackDays = 60 }) {
    const receipts = [];
    try {
      const resp = await fetch(`${this.baseUrl}/api/orders?limit=50`, {
        credentials: "include",
        headers: { "Accept": "application/json" }
      });
      if (!resp.ok) return receipts;

      const data = await resp.json();
      const orders = data.orders || data.results || [];

      for (const o of orders) {
        const merchantName = o.shop?.name || o.merchant_name || "Shop Pay";
        const items = (o.line_items || o.items || []).map(li => {
          return new NormalizedItem({
            name: li.title || li.name || "Item",
            quantity: li.quantity || 1,
            unitPrice: parseMoney(li.price, 0),
            itemUrl: li.product_url || undefined,
          });
        });

        const totalAmount = parseMoney(o.total_price ?? o.total_amount, 0);
        const orderDate = o.created_at || o.order_date || new Date().toISOString();

        receipts.push(new NormalizedReceipt({
          sourcePlatform: "shop_app",
          merchantName: merchantName,
          orderId: String(o.id || o.order_number || Date.now()),
          orderDate: orderDate,
          totalAmount: totalAmount,
          subtotal: parseMoney(o.subtotal_price, undefined),
          tax: parseMoney(o.total_tax, undefined),
          shipping: parseMoney(o.total_shipping, undefined),
          lineItems: items,
          rawRef: o.order_status_url || `${this.baseUrl}/orders/${o.id}`,
        }));
      }
    } catch (e) {
      console.warn("Shop App ingestion non-fatal error:", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
