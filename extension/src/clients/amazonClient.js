/**
 * Amazon In-Browser Session Client.
 * Leverages active browser cookies to fetch physical/digital order history,
 * gift card deductions, and per-shipment payment settlements.
 */

import { AmazonOrder, AmazonItem } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";

function parseOrderDate(rawText) {
  if (!rawText) return null;
  const monthMatch = rawText.match(/([A-Za-z]+\s+\d{1,2},\s+\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4}|\d{4}-\d{2}-\d{2})/);
  const candidate = monthMatch ? monthMatch[1] : rawText.trim();
  const d = new Date(candidate);
  return isNaN(d.getTime()) ? null : d;
}

function parseOrderIdFromCard(card) {
  const link = card.querySelector('a[href*="orderID="]');
  const href = link?.getAttribute("href") || "";
  const hrefMatch = href.match(/orderID=([0-9]{3}-[0-9]{7}-[0-9]{7}|D0[0-9]-[0-9]{7}-[0-9]{7})/);
  if (hrefMatch) return hrefMatch[1];

  const orderIdEl = card.querySelector(".yohtmlc-order-id span:last-child, .order-info .value");
  const raw = orderIdEl ? orderIdEl.textContent : card.textContent || "";
  const idMatch = raw.match(/([0-9]{3}-[0-9]{7}-[0-9]{7}|D0[0-9]-[0-9]{7}-[0-9]{7})/);
  return idMatch ? idMatch[1] : null;
}

function parseMoney(rawText) {
  if (!rawText) return null;
  const match = String(rawText).match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/);
  return match ? parseFloat(match[1].replace(/,/g, "")) : null;
}

function parseLabeledAmount(rawText, labelPattern) {
  if (!rawText) return null;
  const re = new RegExp(`${labelPattern}[^$0-9]{0,25}-?\\$([0-9]{1,3}(?:,[0-9]{3})*(?:\\.[0-9]{2})?)`, "i");
  const m = String(rawText).match(re);
  return m ? parseFloat(m[1].replace(/,/g, "")) : null;
}

export class AmazonClient {
  constructor() {
    this.baseUrl = "https://www.amazon.com";
  }

  /**
   * Check if user is currently signed into Amazon.
   */
  async checkAuthStatus() {
    try {
      const resp = await fetch(`${this.baseUrl}/gp/your-account/order-history?opt=ab&digitalOrders=1`, {
        credentials: "include",
      });
      if (!resp.ok || resp.url?.includes("/ap/signin")) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fetch recent physical and digital Amazon orders across all calendar years in the lookback window.
   */
  async fetchRecentOrders({ lookbackDays = 60, includeDigital = true } = {}) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);

    const currentYear = new Date().getFullYear();
    const startYear = cutoff.getFullYear();
    const years = [];
    for (let y = currentYear; y >= startYear; y--) {
      years.push(y);
    }

    const ordersById = new Map();

    // 1. Fetch Physical Orders across relevant years with pagination
    for (const year of years) {
      for (let page = 0; page < 5; page++) {
        const startIndex = page * 10;
        const url = `${this.baseUrl}/your-orders/orders?timeFilter=year-${year}&startIndex=${startIndex}`;
        const pageOrders = await this._fetchOrdersPage(url);
        if (pageOrders.length === 0) break;

        let reachedCutoff = false;
        for (const order of pageOrders) {
          if (order.orderDate && order.orderDate < cutoff) {
            reachedCutoff = true;
            continue;
          }
          if (!ordersById.has(order.orderId)) {
            ordersById.set(order.orderId, order);
          }
        }
        if (reachedCutoff) break;
      }
    }

    // 2. Fetch Digital Orders (Prime Video, Kindle, Subscriptions)
    if (includeDigital) {
      const digitalUrl = `${this.baseUrl}/gp/your-account/order-history?opt=digital`;
      const digitalOrders = await this._fetchOrdersPage(digitalUrl);
      for (const order of digitalOrders) {
        if (order.orderDate && order.orderDate < cutoff) continue;
        if (!ordersById.has(order.orderId)) {
          ordersById.set(order.orderId, order);
        }
      }
    }

    return Array.from(ordersById.values());
  }

  async _fetchOrdersPage(url) {
    const orders = [];
    try {
      const resp = await fetch(url, { credentials: "include" });
      if (!resp.ok || resp.url?.includes("/ap/signin")) return orders;

      const html = await resp.text();
      return this._parseOrdersHtml(html);
    } catch (e) {
      console.error("Error fetching Amazon orders:", e);
      return orders;
    }
  }

  _parseOrdersHtml(html) {
    const orders = [];
    const doc = parseHtmlDocument(html);
    const orderCards = doc.querySelectorAll(".js-order-card, .order-card, .order");

    for (const card of orderCards) {
      const orderId = parseOrderIdFromCard(card);
      if (!orderId) continue;

      const cardText = card.textContent || "";
      const dateEl = card.querySelector(".order-date-invoice-item span:last-child, .order-info .order-date-invoice-item, .a-color-secondary");
      const orderDate = parseOrderDate(dateEl?.textContent || cardText) || new Date();

      const totalEl = card.querySelector(".yohtmlc-order-total span.value, .order-info .yohtmlc-order-total, .a-color-price");
      const totalAmount = parseMoney(totalEl?.textContent || cardText);

      const giftCardAmount = parseLabeledAmount(cardText, "(?:Gift Card|Gift Certificate|Rewards Points)");
      const tipAmount = parseLabeledAmount(cardText, "(?:Delivery Tip|Driver Tip|Tip)");

      const items = [];
      const itemRows = card.querySelectorAll(".yohtmlc-item, .shipment .a-fixed-left-grid");
      for (const row of itemRows) {
        const titleEl = row.querySelector("a.a-link-normal, .yohtmlc-product-title");
        const title = titleEl ? titleEl.textContent.trim() : "";
        if (!title) continue;

        const priceEl = row.querySelector(".a-color-price, .a-price .a-offscreen, .yohtmlc-item-price");
        const price = parseMoney(priceEl?.textContent);

        let quantity = 1;
        const qtyEl = row.querySelector(".item-view-qty, .product-image-qty");
        if (qtyEl) {
          const parsedQty = parseInt(qtyEl.textContent.trim(), 10);
          if (!isNaN(parsedQty) && parsedQty > 0) {
            quantity = parsedQty;
          }
        }

        items.push(new AmazonItem({ title, price, quantity }));
      }

      if (items.length === 1 && items[0].price === null && totalAmount !== null) {
        items[0].price = totalAmount;
        items[0].unitPrice = totalAmount / (items[0].quantity || 1);
      }

      const netChargedAmount =
        totalAmount !== null && giftCardAmount !== null && giftCardAmount > 0 && totalAmount > giftCardAmount
          ? Math.round((totalAmount - giftCardAmount) * 100) / 100
          : null;

      orders.push(
        new AmazonOrder({
          orderId,
          orderDate,
          totalAmount,
          giftCardAmount,
          netChargedAmount,
          tip: tipAmount,
          items,
        })
      );
    }
    return orders;
  }

  /**
   * Fetch Amazon payments transactions feed (/cpe/yourpayments/transactions)
   * to deterministically map per-shipment card charges and gift-card net charges to order IDs.
   * @returns {Promise<Array<{orderId: string, amount: number, isRefund: boolean, date: Date|null, last4: string|null, cardBrand: string|null}>>}
   */
  async fetchPaymentsFeed() {
    try {
      const resp = await fetch(`${this.baseUrl}/cpe/yourpayments/transactions`, {
        credentials: "include",
      });
      if (!resp.ok || resp.url?.includes("/ap/signin")) return [];

      const html = await resp.text();
      return this._parsePaymentsFeedHtml(html);
    } catch (e) {
      console.warn("Could not parse payments transactions feed:", e);
      return [];
    }
  }

  _parsePaymentsFeedHtml(html) {
    const entries = [];
    if (!html) return entries;

    // 1. Check embedded JSON state ("transactionList":[...])
    const jsonMatch = html.match(/"transactionList":(\[[\s\S]*?\]),"commonOrderDisplayStrings"/);
    if (jsonMatch) {
      try {
        const list = JSON.parse(jsonMatch[1]);
        for (const item of list) {
          const rawText = JSON.stringify(item);
          const idMatch = rawText.match(/([0-9]{3}-[0-9]{7}-[0-9]{7}|D0[0-9]-[0-9]{7}-[0-9]{7})/);
          const amtStr = item.amount || item.formattedAmount || rawText;
          const amount = parseMoney(amtStr);
          if (!idMatch || amount === null) continue;
          const isRefund = String(amtStr).includes("+") || Boolean(item.isRefund);
          const last4Match = String(item.paymentMethodName || item.instrumentSummary || "").match(/(\d{4})\b/);
          const date = parseOrderDate(item.transactionDate || item.formattedDate);
          entries.push({
            orderId: idMatch[1],
            amount,
            isRefund,
            date,
            last4: last4Match ? last4Match[1] : null,
            cardBrand: item.paymentMethodType || null,
          });
        }
        if (entries.length > 0) return entries;
      } catch (_) {}
    }

    // 2. Parse server-rendered payment portal rows
    const doc = parseHtmlDocument(html);
    const rows = doc.querySelectorAll(
      ".apx-transaction-line-item-container, [data-testid='transaction-row'], .pmts-portal-component"
    );
    for (const row of rows) {
      const text = row.textContent || "";
      const idMatch = text.match(/([0-9]{3}-[0-9]{7}-[0-9]{7}|D0[0-9]-[0-9]{7}-[0-9]{7})/);
      if (!idMatch) continue;
      const amtMatch = text.match(/([+-])\s*\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/) ||
        text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/);
      if (!amtMatch) continue;
      const isRefund = amtMatch[1] === "+" || /refund/i.test(text);
      const numStr = amtMatch[2] || amtMatch[1];
      const amount = parseFloat(numStr.replace(/,/g, ""));
      if (!Number.isFinite(amount)) continue;

      const cardMatch = text.match(/(Visa|Mastercard|Amex|American Express|Discover|Prime Store Card)[^\d]{0,16}(\d{4})\b/i) ||
        text.match(/\*{2,4}(\d{4})\b/);
      const date = parseOrderDate(text);

      entries.push({
        orderId: idMatch[1],
        amount,
        isRefund,
        date,
        last4: cardMatch ? cardMatch[cardMatch.length - 1] : null,
        cardBrand: cardMatch && cardMatch.length > 2 ? cardMatch[1] : null,
      });
    }

    return entries;
  }
}
