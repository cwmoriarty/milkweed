/**
 * Target Connector.
 * Ingests Target.com online orders, Drive Up pickups, Shipt delivery tips,
 * gift card / Target Circle deductions, and in-store Target Circle register receipts.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted } from "../utils/diag.js";

const TARGET_API_BASE = "https://api.target.com";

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

  async _getAccessToken() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) return null;
    try {
      const cookies = await browserAPI.cookies.getAll({ domain: "target.com" });
      for (const c of cookies || []) {
        if (
          (c.name === "accessToken" ||
            c.name === "sapphire_access_token" ||
            c.name === "id_token" ||
            c.name.includes("auth_session")) &&
          c.value &&
          c.value.length > 15
        ) {
          return c.value;
        }
      }
    } catch (e) { logDiag("targetConnector:52", e); }
    return null;
  }

  async checkAuthStatus() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      if (browserAPI?.cookies?.getAll) {
        const cookies = await browserAPI.cookies.getAll({ domain: "target.com" });
        const hasAuthCookie = cookies.some(c =>
          c.name === "accessToken" ||
          c.name === "sapphire_access_token" ||
          c.name.includes("oauth") ||
          c.name === "id_token" ||
          c.name === "refresh_token" ||
          c.name.includes("auth_session")
        );
        if (hasAuthCookie) {
          return { authenticated: true, userIdentifier: "Target Circle Session" };
        }
      }

      // Fallback: Ping Target orders endpoint with credentials / Safari tab proxy
      const resp = await this._fetchWithTabProxy(
        `${this.baseUrl}/orders`,
        {},
        { loginUrlSubstring: "/login" }
      );
      const ok = Boolean(resp?.ok) && !resp.url?.includes("/login");
      return {
        authenticated: ok,
        userIdentifier: ok ? "Target Session" : undefined,
      };
    } catch (_) {
      return { authenticated: false };
    }
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    const receipts = [];
    const seenIds = new Set();

    const addReceipt = r => {
      if (!r || !r.orderId || seenIds.has(r.orderId)) return;
      seenIds.add(r.orderId);
      receipts.push(r);
    };

    try {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - lookbackDays);
      const maxPages = lookbackDays > 1095 ? 20 : lookbackDays > 365 ? 10 : lookbackDays > 90 ? 5 : 1;
      onProgress?.(`Target: checking online & Target Circle receipts (up to ${maxPages} page(s))...`);

      // 1. Live Target Order Aggregations API (online + Target Circle in-store receipts) when Bearer token is present
      const accessToken = await this._getAccessToken();
      if (accessToken) {
        try {
          for (let page = 0; page < maxPages; page++) {
            throwIfAborted(signal);
            const apiResp = await this._fetchWithTabProxy(
              `${TARGET_API_BASE}/guest_order_aggregations/v1?limit=25&page=${page}`,
              {
                headers: {
                  "Accept": "application/json",
                  "Authorization": `Bearer ${accessToken}`,
                },
              },
              { loginUrlSubstring: "/login" }
            );
            if (!apiResp.ok) break;
            const apiData = await apiResp.json();
            const aggOrders =
              apiData?.orders ||
              apiData?.order_summaries ||
              apiData?.data?.orders ||
              [];
            const storeOrders =
              apiData?.in_store_orders ||
              apiData?.store_orders ||
              apiData?.data?.in_store_orders ||
              [];
            const batch = [...aggOrders, ...storeOrders];
            if (batch.length === 0) break;
            let reachedCutoff = false;
            for (const o of batch) {
              const parsed = this._parseJsonOrder(o);
              if (parsed.orderDate && parsed.orderDate < cutoff) reachedCutoff = true;
              addReceipt(parsed);
            }
            if (reachedCutoff) break;
          }
        } catch (e) { logDiag("targetConnector:144", e); }
      }

      // 2. Web /orders endpoint (JSON API response, embedded __TGT_DATA__, or HTML cards)
      if (receipts.length === 0) {
        for (let page = 1; page <= maxPages; page++) {
          throwIfAborted(signal);
          const resp = await this._fetchWithTabProxy(
            `${this.baseUrl}/orders?page=${page}&limit=25`,
            { headers: { "Accept": "application/json, text/html" } },
            { loginUrlSubstring: "/login" }
          );
          if (!resp.ok || resp.url?.includes("/login")) break;
          const contentType = resp.headers?.get?.("content-type") || "";
          let batch = [];
          if (contentType.includes("application/json")) {
            const data = await resp.json();
            const orders = data.orders || data.order_summaries || data.in_store_orders || [];
            batch = orders.map(o => this._parseJsonOrder(o));
          } else {
            const html = await resp.text();
            batch = this._parseHtmlOrders(html);
          }
          if (batch.length === 0) break;
          let reachedCutoff = false;
          for (const r of batch) {
            if (r.orderDate && r.orderDate < cutoff) reachedCutoff = true;
            addReceipt(r);
          }
          if (reachedCutoff) break;
        }
      }
    } catch (e) {
      console.warn("Target orders ingestion non-fatal error:", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }

  _parseJsonOrder(o) {
    const rawLines = o.order_lines || o.lines || o.items || [];
    const items = rawLines.map(line => {
      const qty = line.quantity || 1;
      const unitPrice = line.unit_price ?? (line.price != null ? line.price / qty : 0);
      const productId = line.tcin || line.dpci;
      return new NormalizedItem({
        name: line.title || line.product_description || line.description || "Target Item",
        quantity: qty,
        unitPrice: unitPrice,
        itemUrl: productId ? `https://www.target.com/p/-/A-${productId}` : undefined,
        inferredCategory: line.department || line.merchandise_type || undefined,
      });
    });

    const payments = Array.isArray(o.payments) ? o.payments : [];
    const cardPayment =
      payments.find(p => p?.card_type && !/gift/i.test(p.card_type)) || payments[0];
    const giftCardPaymentSum = payments
      .filter(p => /gift|circle|reward/i.test(String(p?.card_type || p?.payment_type || "")))
      .reduce((acc, p) => acc + (Number(p?.amount) || 0), 0);

    const cardLast4 = cardPayment?.last4 || cardPayment?.account_number?.slice(-4);
    const cardBrand = cardPayment?.card_type;
    const orderId = String(o.order_number || o.receipt_id || o.id || Date.now());

    const totalAmount = Number(o.total_amount ?? o.order_total ?? o.grand_total ?? 0);
    const giftCardAmount =
      Number(o.gift_card_amount ?? o.circle_rewards_applied ?? giftCardPaymentSum) || null;
    const netChargedAmount =
      o.net_amount != null
        ? Number(o.net_amount)
        : cardPayment?.amount != null && Number(cardPayment.amount) < totalAmount - 0.01
          ? Number(cardPayment.amount)
          : giftCardAmount && totalAmount > giftCardAmount
            ? Math.round((totalAmount - giftCardAmount) * 100) / 100
            : null;
    const tip = o.tip_amount != null ? Number(o.tip_amount) : o.driver_tip != null ? Number(o.driver_tip) : null;

    return new NormalizedReceipt({
      sourcePlatform: "target",
      merchantName: "Target",
      orderId,
      orderDate: o.placed_date || o.transaction_date || o.created_at || null,
      totalAmount,
      subtotal: o.subtotal != null ? Number(o.subtotal) : null,
      tax: o.tax_amount != null ? Number(o.tax_amount) : null,
      shipping: o.shipping_amount != null ? Number(o.shipping_amount) : null,
      tip,
      giftCardAmount,
      netChargedAmount,
      paymentMethod: cardLast4 ? { cardBrand, last4: cardLast4 } : null,
      lineItems: items,
      rawRef: o.receipt_id
        ? `https://www.target.com/orders/stores/${orderId}`
        : `https://www.target.com/orders/${orderId}`,
    });
  }

  _parseHtmlOrders(html) {
    const receipts = [];
    const doc = parseHtmlDocument(html);

    // Look for embedded JSON state (__TGT_DATA__, __NEXT_DATA__, or order-history script)
    const script = doc.querySelector(
      "script#__TGT_DATA__, script#__NEXT_DATA__, script[data-component='order-history']"
    );
    if (script) {
      try {
        const parsed = JSON.parse(script.textContent);
        const orders =
          parsed?.orders ||
          parsed?.orderHistory?.orders ||
          parsed?.props?.pageProps?.orders ||
          [];
        for (const o of orders) {
          receipts.push(this._parseJsonOrder(o));
        }
        if (receipts.length > 0) return receipts;
      } catch (e) { logDiag("targetConnector:264", e); }
    }

    // HTML fallback parsing
    const cards = doc.querySelectorAll("[data-test='order-card'], .order-card");
    for (const card of cards) {
      const orderIdEl = card.querySelector("[data-test='order-number'], .order-number");
      const orderId = orderIdEl?.textContent.replace(/[^0-9A-Za-z-]/g, "") || String(Date.now());

      const dateEl = card.querySelector("[data-test='order-date'], .order-date, time");
      const parsedDate = parseValidDate(dateEl?.getAttribute?.("datetime") || dateEl?.textContent?.trim());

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
