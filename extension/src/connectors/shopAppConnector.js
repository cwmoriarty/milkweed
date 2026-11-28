/**
 * Shop App (Shop Pay / Shopify DTC) Connector.
 * Ingests purchase receipts across hundreds of Shopify DTC brands (Quince, Vuori, Allbirds, etc.)
 * via Shop App GraphQL (shop.app/pay/api/graphql) with REST /api/orders fallback.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";

const SHOP_ORDERS_GQL = `
  query ShopOrderHistory($first: Int!) {
    viewer {
      orders(first: $first) {
        edges {
          node {
            id
            orderNumber
            createdAt
            orderStatusUrl
            shop {
              name
            }
            totalPrice {
              amount
            }
            subtotalPrice {
              amount
            }
            totalTax {
              amount
            }
            totalShippingPrice {
              amount
            }
            totalTipReceived {
              amount
            }
            lineItems(first: 50) {
              edges {
                node {
                  title
                  quantity
                  unitPrice {
                    amount
                  }
                  productUrl
                }
              }
            }
          }
        }
      }
    }
  }
`;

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

  _extractOrdersFromPayload(data) {
    if (!data || typeof data !== "object") return [];
    if (Array.isArray(data.orders)) return data.orders;
    if (Array.isArray(data.results)) return data.results;
    const gqlEdges = data.data?.viewer?.orders?.edges || data.data?.orders?.edges;
    if (Array.isArray(gqlEdges)) {
      return gqlEdges.map(e => e?.node).filter(Boolean);
    }
    const gqlNodes = data.data?.viewer?.orders?.nodes || data.data?.orders?.nodes;
    if (Array.isArray(gqlNodes)) return gqlNodes;
    return [];
  }

  _normalizeOrder(o) {
    const merchantName = o.shop?.name || o.merchant_name || "Shop Pay";
    const rawItems =
      o.line_items ||
      o.items ||
      (Array.isArray(o.lineItems?.edges) ? o.lineItems.edges.map(e => e?.node).filter(Boolean) : o.lineItems) ||
      [];

    const items = rawItems.map(li => {
      return new NormalizedItem({
        name: li.title || li.name || "Item",
        quantity: li.quantity || 1,
        unitPrice: parseMoney(li.price ?? li.unitPrice, 0),
        itemUrl: li.product_url || li.productUrl || undefined,
      });
    });

    const totalAmount = parseMoney(o.total_price ?? o.totalPrice ?? o.total_amount, 0);
    const giftCardAmount = parseMoney(o.gift_card_amount ?? o.giftCardAmount, null);
    const netChargedAmount =
      o.net_amount != null
        ? parseMoney(o.net_amount, null)
        : giftCardAmount && totalAmount > giftCardAmount
          ? Math.round((totalAmount - giftCardAmount) * 100) / 100
          : null;
    const orderDate = o.created_at || o.createdAt || o.order_date || new Date().toISOString();
    const orderId = String(o.id || o.order_number || o.orderNumber || Date.now());

    return new NormalizedReceipt({
      sourcePlatform: "shop_app",
      merchantName,
      orderId,
      orderDate,
      totalAmount,
      subtotal: parseMoney(o.subtotal_price ?? o.subtotalPrice, undefined),
      tax: parseMoney(o.total_tax ?? o.totalTax, undefined),
      shipping: parseMoney(o.total_shipping ?? o.totalShippingPrice, undefined),
      tip: parseMoney(o.total_tip_received ?? o.totalTipReceived ?? o.tip_amount, null),
      giftCardAmount,
      netChargedAmount,
      lineItems: items,
      rawRef: o.order_status_url || o.orderStatusUrl || `${this.baseUrl}/orders/${orderId}`,
    });
  }

  async fetchRecentReceipts({ lookbackDays = 60 }) {
    const receipts = [];
    let rawOrders = [];

    try {
      // 1. Try Shop App GraphQL endpoint (production shop.app order feed)
      try {
        const gqlResp = await fetch(`${this.baseUrl}/pay/api/graphql`, {
          method: "POST",
          credentials: "include",
          headers: {
            "Accept": "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operationName: "ShopOrderHistory",
            query: SHOP_ORDERS_GQL,
            variables: { first: 50 },
          }),
        });
        if (gqlResp.ok) {
          const gqlData = await gqlResp.json();
          rawOrders = this._extractOrdersFromPayload(gqlData);
        }
      } catch (_) {}

      // 2. Fallback to REST /api/orders endpoint
      if (rawOrders.length === 0) {
        const resp = await fetch(`${this.baseUrl}/api/orders?limit=50`, {
          credentials: "include",
          headers: { "Accept": "application/json" }
        });
        if (resp.ok) {
          const data = await resp.json();
          rawOrders = this._extractOrdersFromPayload(data);
        }
      }

      for (const o of rawOrders) {
        receipts.push(this._normalizeOrder(o));
      }
    } catch (e) {
      console.warn("Shop App ingestion non-fatal error:", e);
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
