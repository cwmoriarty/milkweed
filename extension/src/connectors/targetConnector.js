/**
 * Target Connector.
 * Ingests Target.com online orders, Drive Up pickups, and in-store Target Circle register transactions.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";

export class TargetConnector extends BaseConnector {
  constructor() {
    super({
      id: "target",
      displayName: "Target & Target Circle",
      supportedMerchants: [
        "target",
        "target.com",
        "tgt",
        "target circle",
        "target store",
        "target t-"
      ],
      requiredOrigins: [
        "*://*.target.com/*"
      ],
      supportsReverseLookup: true,
    });
    this.baseUrl = "https://www.target.com";
  }

  async checkAuthStatus() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      if (browserAPI?.cookies?.getAll) {
        const cookies = await browserAPI.cookies.getAll({ domain: "target.com" });
        const hasAuthCookie = cookies.some(c =>
          c.name.includes("oauth") || c.name === "id_token" || c.name === "refresh_token" || c.name.includes("auth_session")
        );
        if (hasAuthCookie) {
          return { authenticated: true, userIdentifier: "Target Circle Session" };
        }
      }

      // Fallback: Ping Target orders endpoint with credentials included
      const resp = await fetch(`${this.baseUrl}/orders`, { credentials: "include" });
      const ok = resp.ok && !resp.url.includes("/login");
      return {
        authenticated: ok,
        userIdentifier: ok ? "Target Session" : undefined,
      };
    } catch (_) {
      return { authenticated: false };
    }
  }

  async fetchRecentReceipts({ lookbackDays = 60 }) {
    const receipts = [];
    try {
      // Fetch Target Orders (API or server-rendered order history)
      const resp = await fetch(`${this.baseUrl}/orders?page=1&limit=25`, {
        credentials: "include",
        headers: { "Accept": "application/json, text/html" }
      });
      if (!resp.ok || resp.url?.includes("/login")) return receipts;

      const contentType = resp.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const data = await resp.json();
        const orders = data.orders || data.order_summaries || [];
        for (const o of orders) {
          receipts.push(this._parseJsonOrder(o));
        }
      } else {
        const html = await resp.text();
        receipts.push(...this._parseHtmlOrders(html));
      }
    } catch (e) {
      console.warn("Target orders ingestion non-fatal error:", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }

  _parseJsonOrder(o) {
    const items = (o.order_lines || o.lines || []).map(line => {
      const qty = line.quantity || 1;
      const unitPrice = line.unit_price ?? (line.price != null ? line.price / qty : 0);
      const productId = line.tcin || line.dpci;
      return new NormalizedItem({
        name: line.title || line.product_description || "Target Item",
        quantity: qty,
        unitPrice: unitPrice,
        itemUrl: productId ? `https://www.target.com/p/-/A-${productId}` : undefined,
        inferredCategory: line.department || undefined,
      });
    });

    const payment = o.payments?.[0];
    const cardLast4 = payment?.last4 || payment?.account_number?.slice(-4);
    const cardBrand = payment?.card_type;
    const orderId = o.order_number || o.id || String(Date.now());

    return new NormalizedReceipt({
      sourcePlatform: "target",
      merchantName: "Target",
      orderId,
      orderDate: o.placed_date || o.created_at || new Date().toISOString(),
      totalAmount: o.total_amount ?? o.order_total ?? 0,
      subtotal: o.subtotal,
      tax: o.tax_amount,
      shipping: o.shipping_amount,
      paymentMethod: cardLast4 ? { cardBrand, last4: cardLast4 } : null,
      lineItems: items,
      rawRef: `https://www.target.com/orders/${orderId}`,
    });
  }

  _parseHtmlOrders(html) {
    const receipts = [];
    if (typeof DOMParser === "undefined") return receipts;
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");

    // Look for embedded JSON state (__TGT_DATA__ or order cards)
    const script = doc.querySelector("script#__TGT_DATA__, script[data-component='order-history']");
    if (script) {
      try {
        const parsed = JSON.parse(script.textContent);
        const orders = parsed?.orders || parsed?.orderHistory?.orders || [];
        for (const o of orders) {
          receipts.push(this._parseJsonOrder(o));
        }
        if (receipts.length > 0) return receipts;
      } catch (_) {}
    }

    // HTML fallback parsing
    const cards = doc.querySelectorAll("[data-test='order-card'], .order-card");
    for (const card of cards) {
      const orderIdEl = card.querySelector("[data-test='order-number'], .order-number");
      const orderId = orderIdEl?.textContent.replace(/[^0-9A-Za-z-]/g, "") || String(Date.now());

      const dateEl = card.querySelector("[data-test='order-date'], .order-date, time");
      const parsedDate = parseValidDate(dateEl?.getAttribute?.("datetime") || dateEl?.textContent?.trim()) || new Date();

      const totalEl = card.querySelector("[data-test='order-total'], .order-total");
      const totalMatch = totalEl?.textContent.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?)/);
      const totalAmount = totalMatch ? parseFloat(totalMatch[1].replace(/,/g, "")) : 0;

      const items = [];
      const itemEls = card.querySelectorAll("[data-test='order-item'], .order-item");
      for (const el of itemEls) {
        const title = el.querySelector(".item-title, [data-test='item-title']")?.textContent.trim() || "Target Item";
        const priceText = el.querySelector(".item-price, [data-test='item-price']")?.textContent || "";
        const priceMatch = priceText.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?)/);
        const unitPrice = priceMatch ? parseFloat(priceMatch[1].replace(/,/g, "")) : null;
        items.push(new NormalizedItem({ name: title, unitPrice }));
      }

      if (items.length === 1 && items[0].unitPrice === null && totalAmount > 0) {
        items[0].unitPrice = totalAmount;
        items[0].price = totalAmount;
      }

      receipts.push(new NormalizedReceipt({
        sourcePlatform: "target",
        merchantName: "Target",
        orderId,
        orderDate: parsedDate,
        totalAmount,
        lineItems: items,
        rawRef: `https://www.target.com/orders/${orderId}`,
      }));
    }

    return receipts;
  }
}
