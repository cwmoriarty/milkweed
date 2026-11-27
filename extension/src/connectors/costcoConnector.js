/**
 * Costco Connector.
 * Ingests Costco Wholesale warehouse in-store register receipts and Costco.com delivery orders.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";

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

  async checkAuthStatus() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      if (browserAPI?.cookies?.getAll) {
        const cookies = await browserAPI.cookies.getAll({ domain: "costco.com" });
        const hasSession = cookies.some(c =>
          c.name.includes("Logon") || c.name.includes("costcoAuth") || c.name.includes("userToken")
        );
        if (hasSession) {
          return { authenticated: true, userIdentifier: "Costco Member Session" };
        }
      }

      const resp = await fetch(`${this.baseUrl}/OrderStatusView`, { credentials: "include" });
      const ok = resp.ok && !resp.url.includes("/LogonForm");
      return {
        authenticated: ok,
        userIdentifier: ok ? "Costco Session Active" : undefined,
      };
    } catch (_) {
      return { authenticated: false };
    }
  }

  async fetchRecentReceipts({ lookbackDays = 60 }) {
    const receipts = [];
    try {
      // Fetch both online and in-store warehouse receipts
      const resp = await fetch(`${this.baseUrl}/AjaxOrderHistoryLookupView`, {
        credentials: "include",
        headers: { "Accept": "application/json, text/html" }
      });
      if (!resp.ok || resp.url?.includes("/LogonForm")) return receipts;

      const contentType = resp.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const data = await resp.json();
        const orders = data.orders || data.receipts || [];
        for (const o of orders) {
          const orderId = String(o.orderNumber || o.transactionBarcode || o.id || Date.now());
          const items = (o.items || o.itemArray || []).map(it => new NormalizedItem({
            name: it.itemDescription || it.description || it.name || "Costco Item",
            quantity: it.unit || it.quantity || 1,
            unitPrice: it.amount != null ? parseFloat(it.amount) : null,
          }));
          receipts.push(new NormalizedReceipt({
            sourcePlatform: "costco",
            merchantName: "Costco Wholesale",
            orderId,
            orderDate: o.orderPlacedDate || o.transactionDate || new Date().toISOString(),
            totalAmount: o.total != null ? parseFloat(o.total) : 0,
            lineItems: items.length > 0 ? items : [new NormalizedItem({ name: "Costco Warehouse Purchase" })],
            rawRef: `${this.baseUrl}/OrderStatusView?orderNumber=${orderId}`,
          }));
        }
      } else if (typeof DOMParser !== "undefined") {
        const html = await resp.text();
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, "text/html");

        const rows = doc.querySelectorAll(".order-history-row, tr.myaccount-orders");
        for (const row of rows) {
          const orderId = row.querySelector(".order-number, td.order-num")?.textContent.trim() || String(Date.now());
          const totalText = row.querySelector(".order-total, td.order-total")?.textContent || "";
          const totalMatch = totalText.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?)/);
          const totalAmount = totalMatch ? parseFloat(totalMatch[1].replace(/,/g, "")) : 0;

          const dateText = row.querySelector(".order-date, td.order-date")?.textContent.trim() || "";
          const orderDate = parseValidDate(dateText) || new Date();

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
    } catch (e) {
      console.warn("Costco ingestion non-fatal error:", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
