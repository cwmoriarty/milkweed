/**
 * Shop App (Shop Pay / Shopify DTC) Connector.
 * Ingests purchase receipts across hundreds of Shopify DTC brands (Quince, Vuori, Allbirds, etc.)
 * via Shop web /web/api/orders (on shop.com and shop.app) with legacy GraphQL and REST fallbacks.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";
import { logDiag, throwIfAborted, fetchWithTimeout } from "../utils/diag.js";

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
  if (typeof value === "object") {
    if (value.amount !== undefined) return parseMoney(value.amount, fallback);
    if (value.value !== undefined) return parseMoney(value.value, fallback);
  }
  const num = parseFloat(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(num) ? num : fallback;
}

function safeOrigin(url, fallback = "https://shop.com") {
  try {
    return new URL(String(url || "")).origin;
  } catch (_) {
    return fallback;
  }
}

export class ShopAppConnector extends BaseConnector {
  constructor() {
    super({
      id: "shop_app",
      displayName: "Shop Pay (Shopify DTC)",
      supportedMerchants: [
        "shop pay",
        "shopify",
        "shop.com",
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
        "*://shop.com/*",
        "*://*.shop.com/*",
        "*://shop.app/*",
        "*://*.shop.app/*"
      ],
      supportsReverseLookup: false,
    });
    this.baseUrl = "https://shop.com";
    this.origins = ["https://shop.com", "https://shop.app"];
    this.tabQueryPatterns = [
      "*://shop.com/*",
      "*://*.shop.com/*",
      "*://shop.app/*",
      "*://*.shop.app/*",
    ];
    this.lastWorkingOrigin = null;
    this.preferTabProxy = false;
  }

  async hasPermissions() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.permissions?.contains) return true;
    try {
      const checkOrigins = async (origins) => {
        if (globalThis.browser?.permissions?.contains) {
          return Boolean(await globalThis.browser.permissions.contains({ origins }));
        }
        return await new Promise(resolve => {
          browserAPI.permissions.contains({ origins }, res => resolve(Boolean(res)));
        });
      };
      const [hasShopCom, hasShopApp] = await Promise.all([
        checkOrigins(["*://shop.com/*", "*://*.shop.com/*"]),
        checkOrigins(["*://shop.app/*", "*://*.shop.app/*"]),
      ]);
      return hasShopCom || hasShopApp;
    } catch (_) {
      return false;
    }
  }

  _isAuthenticatedPayload(path, parsed) {
    if (!parsed || typeof parsed !== "object") return false;
    if (parsed.error) return false;
    if (String(path || "").includes("/web/api/user")) {
      const u = parsed.currentUser || parsed.user || null;
      return Boolean(u?.id || u?.email || parsed.email);
    }
    return true;
  }

  async _queryShopTabs() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query) return [];
    try {
      const tabs = await browserAPI.tabs.query({ url: this.tabQueryPatterns });
      return (tabs || [])
        .filter(t => t?.id)
        .sort((a, b) => {
          const aOrders = String(a.url || "").includes("/orders") ? 0 : 1;
          const bOrders = String(b.url || "").includes("/orders") ? 0 : 1;
          return aOrders - bOrders;
        });
    } catch (_) {
      return [];
    }
  }

  async _parseResponseJson(resp) {
    try {
      if (typeof resp.json === "function") {
        return await resp.json();
      }
      if (typeof resp.text === "function") {
        const txt = await resp.text();
        return txt ? JSON.parse(txt) : null;
      }
    } catch (e) { logDiag("shopAppConnector:182", e); }
    return null;
  }

  async _tryTabProxy(path, options = {}, tabsOverride = null) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage) return null;
    const tabs = tabsOverride || (await this._queryShopTabs());
    for (const tab of tabs) {
      const tabOrigin = safeOrigin(tab.url, this.baseUrl);
      const targetUrl = new URL(path, tabOrigin).href;
      try {
        const proxyRes = await browserAPI.tabs.sendMessage(tab.id, {
          type: "SHOP_APP_FETCH_PROXY",
          path,
          url: targetUrl,
          method: options.method || "GET",
          headers: options.headers || { Accept: "application/json" },
          body: options.body || null,
        });
        if (proxyRes?.ok && proxyRes.text) {
          let parsed = null;
          try {
            parsed = JSON.parse(proxyRes.text);
          } catch (e) { logDiag("shopAppConnector:206", e); }
          if (this._isAuthenticatedPayload(path, parsed)) {
            const origin = proxyRes.origin || tabOrigin;
            this.lastWorkingOrigin = origin;
            this.preferTabProxy = true;
            return {
              ok: true,
              status: proxyRes.status || 200,
              origin,
              via: "tabProxy",
              data: parsed,
              json: async () => parsed,
            };
          }
        }
      } catch (e) { logDiag("shopAppConnector:221", e); }
    }
    return null;
  }

  async _fetchShopEndpoint(pathOrUrl, options = {}) {
    const isFullUrl = /^https?:\/\//i.test(String(pathOrUrl || ""));
    const path = isFullUrl
      ? `${new URL(pathOrUrl).pathname}${new URL(pathOrUrl).search}`
      : String(pathOrUrl || "/");

    const orderedOrigins = this.lastWorkingOrigin
      ? [this.lastWorkingOrigin, ...this.origins.filter(o => o !== this.lastWorkingOrigin)]
      : this.origins;
    const candidateUrls = isFullUrl ? [pathOrUrl] : orderedOrigins.map(o => `${o}${path}`);

    // If tab proxy already succeeded earlier in this session (e.g. Safari SameSite=Lax), try it first.
    if (this.preferTabProxy) {
      const proxied = await this._tryTabProxy(path, options);
      if (proxied?.ok) return proxied;
    }

    let lastStatus = 0;
    for (const url of candidateUrls) {
      try {
        const resp = await fetchWithTimeout(url, { credentials: "include", ...options }, 20_000);
        lastStatus = resp?.status || 0;
        if (resp?.ok) {
          const parsed = await this._parseResponseJson(resp);
          if (this._isAuthenticatedPayload(path, parsed)) {
            const origin = safeOrigin(resp.url || url, this.baseUrl);
            this.lastWorkingOrigin = origin;
            return {
              ok: true,
              status: resp.status || 200,
              origin,
              via: "direct",
              data: parsed,
              json: async () => parsed,
            };
          }
        }
      } catch (e) { logDiag("shopAppConnector:263", e); }
    }

    // Safari strips SameSite=Lax cookies on cross-origin POST/GET to shop.com / shop.app;
    // proxy same-origin through any open https://shop.com/* or https://shop.app/* tab.
    if (!this.preferTabProxy) {
      const proxied = await this._tryTabProxy(path, options);
      if (proxied?.ok) return proxied;
    }

    return { ok: false, status: lastStatus, origin: this.baseUrl, via: "none", data: null, json: async () => ({}) };
  }

  async _saveDiag(diag) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    try {
      await browserAPI?.storage?.local?.set?.({
        shop_app_diag: { ...diag, checkedAt: new Date().toISOString() },
      });
    } catch (e) { logDiag("shopAppConnector:282", e); }
  }

  async checkAuthStatus() {
    const tabs = await this._queryShopTabs();
    try {
      // 1. Authoritative Shop web orders endpoint (POST /web/api/orders on shop.com / shop.app)
      const ordersRes = await this._fetchShopEndpoint("/web/api/orders", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "all" }),
      });

      const ordersData = ordersRes.data;
      if (
        ordersRes.ok &&
        ordersData &&
        ordersData.error !== "UNAUTHORIZED" &&
        (ordersData.deliveriesOrdersList != null ||
          Array.isArray(ordersData.orders) ||
          Array.isArray(ordersData.results) ||
          ordersData.data != null)
      ) {
        await this._saveDiag({
          authenticated: true,
          probe: "/web/api/orders",
          via: ordersRes.via,
          origin: ordersRes.origin,
          status: ordersRes.status,
          tabsFound: tabs.length,
        });
        return { authenticated: true, userIdentifier: "Shop Pay Session" };
      }

      // 2. Secondary Shop web user profile endpoint (GET /web/api/user)
      const userRes = await this._fetchShopEndpoint("/web/api/user", {
        headers: { Accept: "application/json" },
      });
      const userData = userRes.data;
      const userObj = userData?.currentUser || userData?.user || null;
      if (userRes.ok && (userObj?.id || userObj?.email || userData?.email)) {
        await this._saveDiag({
          authenticated: true,
          probe: "/web/api/user",
          via: userRes.via,
          origin: userRes.origin,
          status: userRes.status,
          tabsFound: tabs.length,
        });
        return {
          authenticated: true,
          userIdentifier: userObj?.email || userData?.email || "Shop Pay Session",
        };
      }

      await this._saveDiag({
        authenticated: false,
        ordersProbeStatus: ordersRes.status,
        userProbeStatus: userRes.status,
        tabsFound: tabs.length,
        tabUrls: tabs.map(t => safeOrigin(t.url, "")),
      });
      return { authenticated: false };
    } catch (err) {
      await this._saveDiag({
        authenticated: false,
        error: err?.message || String(err),
        tabsFound: tabs.length,
      });
      return { authenticated: false };
    }
  }

  _extractOrdersFromPayload(data) {
    if (!data || typeof data !== "object") return [];

    // Live Shop web /web/api/orders payload: { deliveriesOrdersList: { nodes: [Order | Delivery], pageInfo } }
    const webNodes = data.deliveriesOrdersList?.nodes;
    if (Array.isArray(webNodes)) {
      const byOrderId = new Map();
      for (const node of webNodes) {
        if (!node || typeof node !== "object") continue;
        const isDelivery = node.__typename === "Delivery" && node.order;
        const baseOrder = isDelivery ? node.order : node;
        const orderKey = String(baseOrder.id || baseOrder.uuid || baseOrder.orderNumber || node.id || "");
        if (!orderKey) continue;

        const deliveryItems = Array.isArray(node.deliveryLineItems)
          ? node.deliveryLineItems.map(d => d?.lineItem || d).filter(Boolean)
          : [];
        const orderItems = Array.isArray(baseOrder.lineItems?.nodes)
          ? baseOrder.lineItems.nodes
          : Array.isArray(baseOrder.lineItems?.edges)
            ? baseOrder.lineItems.edges.map(e => e?.node).filter(Boolean)
            : Array.isArray(baseOrder.lineItems)
              ? baseOrder.lineItems
              : Array.isArray(baseOrder.line_items)
                ? baseOrder.line_items
                : [];
        const combinedItems = deliveryItems.length > 0 ? deliveryItems : orderItems;

        if (byOrderId.has(orderKey)) {
          const existing = byOrderId.get(orderKey);
          const existingList = existing._mergedItems || [];
          const seenItemIds = new Set(existingList.map(it => it?.id || it?.title || it?.name));
          for (const it of combinedItems) {
            const k = it?.id || it?.title || it?.name;
            if (!k || !seenItemIds.has(k)) {
              existingList.push(it);
              if (k) seenItemIds.add(k);
            }
          }
          existing._mergedItems = existingList;
        } else {
          byOrderId.set(orderKey, {
            ...baseOrder,
            shop: baseOrder.shop || node.shop || null,
            _mergedItems: [...combinedItems],
          });
        }
      }
      return Array.from(byOrderId.values());
    }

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

  _normalizeOrder(o, origin = this.baseUrl) {
    const merchantName = o.shop?.name || o.merchant_name || o.merchantName || "Shop Pay";
    const rawItems =
      (Array.isArray(o._mergedItems) && o._mergedItems.length > 0 ? o._mergedItems : null) ||
      o.line_items ||
      o.items ||
      (Array.isArray(o.lineItems?.nodes) ? o.lineItems.nodes : null) ||
      (Array.isArray(o.lineItems?.edges) ? o.lineItems.edges.map(e => e?.node).filter(Boolean) : null) ||
      (Array.isArray(o.lineItems) ? o.lineItems : null) ||
      [];

    const totalAmount = parseMoney(
      o.totalPriceAfterOfferApplied ??
        o.effectiveTotalPrice ??
        o.total_price ??
        o.totalPrice ??
        o.total_amount,
      0
    );

    const items = rawItems.map(li => {
      const unitPrice = parseMoney(
        li.price ?? li.unitPrice ?? li.discountedUnitPrice ?? li.originalUnitPrice ?? li.totalPrice,
        null
      );
      return new NormalizedItem({
        name: li.title || li.name || li.productTitle || "Item",
        quantity: li.quantity || 1,
        unitPrice,
        itemUrl: li.product_url || li.productUrl || undefined,
      });
    });

    if (items.length === 1 && items[0].unitPrice === null && totalAmount > 0) {
      items[0].unitPrice = totalAmount;
      items[0].price = totalAmount;
    }

    const giftCardAmount = parseMoney(o.gift_card_amount ?? o.giftCardAmount, null);
    const netChargedAmount =
      o.net_amount != null
        ? parseMoney(o.net_amount, null)
        : giftCardAmount && totalAmount > giftCardAmount
          ? Math.round((totalAmount - giftCardAmount) * 100) / 100
          : null;
    const orderDate = o.created_at || o.createdAt || o.order_date || null;
    const orderId = String(o.id || o.order_number || o.orderNumber || o.uuid || Date.now());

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
      rawRef: o.order_status_url || o.orderStatusUrl || `${origin}/orders/${orderId}`,
    });
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    const receipts = [];
    const seenIds = new Set();
    let rawOrders = [];
    let resolvedOrigin = this.baseUrl;
    const orderLimit = lookbackDays > 1095 ? 500 : lookbackDays > 365 ? 250 : lookbackDays > 90 ? 100 : 50;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);

    try {
      // 1. Primary live Shop web endpoint: POST /web/api/orders (with cursor pagination)
      onProgress?.(`Shop Pay: querying /web/api/orders feed (up to ${orderLimit} orders)...`);
      try {
        let cursor = null;
        const maxPages = 15;
        for (let page = 0; page < maxPages && rawOrders.length < orderLimit; page++) {
          throwIfAborted(signal);
          const payload = cursor ? { status: "all", after: cursor } : { status: "all" };
          const webResp = await this._fetchShopEndpoint("/web/api/orders", {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
          });
          if (!webResp.ok || !webResp.data) break;
          resolvedOrigin = webResp.origin || resolvedOrigin;

          const pageOrders = this._extractOrdersFromPayload(webResp.data);
          if (pageOrders.length === 0) break;
          rawOrders.push(...pageOrders);

          const pageInfo = webResp.data.deliveriesOrdersList?.pageInfo;
          const oldestInPage = pageOrders
            .map(o => new Date(o.created_at || o.createdAt || o.order_date || 0))
            .filter(d => !isNaN(d.getTime()))
            .sort((a, b) => a - b)[0];
          if (oldestInPage && oldestInPage < cutoff) break;
          if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) break;
          cursor = pageInfo.endCursor;
        }
        if (rawOrders.length > 0) {
          onProgress?.(`Shop Pay: /web/api/orders returned ${rawOrders.length} order(s).`);
        }
      } catch (e) { logDiag("shopAppConnector:530", e); }

      // 2. Fallback to legacy GraphQL endpoint
      if (rawOrders.length === 0) {
        onProgress?.(`Shop Pay: querying GraphQL order feed (up to ${Math.min(orderLimit, 250)} orders)...`);
        try {
          const gqlResp = await this._fetchShopEndpoint("/pay/api/graphql", {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              operationName: "ShopOrderHistory",
              query: SHOP_ORDERS_GQL,
              variables: { first: Math.min(orderLimit, 250) },
            }),
          });
          if (gqlResp.ok) {
            resolvedOrigin = gqlResp.origin || resolvedOrigin;
            const gqlData = await gqlResp.json();
            rawOrders = this._extractOrdersFromPayload(gqlData);
            onProgress?.(`Shop Pay: GraphQL returned ${rawOrders.length} raw order(s).`);
          }
        } catch (e) { logDiag("shopAppConnector:554", e); }
      }

      // 3. Fallback to legacy REST /api/orders endpoint
      if (rawOrders.length === 0) {
        onProgress?.(`Shop Pay: trying REST /api/orders fallback (limit ${orderLimit})...`);
        const resp = await this._fetchShopEndpoint(`/api/orders?limit=${orderLimit}`, {
          headers: { Accept: "application/json" }
        });
        if (resp.ok) {
          resolvedOrigin = resp.origin || resolvedOrigin;
          const data = await resp.json();
          rawOrders = this._extractOrdersFromPayload(data);
          onProgress?.(`Shop Pay: REST fallback returned ${rawOrders.length} raw order(s).`);
        } else {
          onProgress?.("Shop Pay: 0 orders returned (make sure https://shop.com/orders is signed in).");
        }
      }

      for (const o of rawOrders) {
        const normalized = this._normalizeOrder(o, resolvedOrigin);
        if (seenIds.has(normalized.orderId)) continue;
        seenIds.add(normalized.orderId);
        receipts.push(normalized);
      }
    } catch (e) {
      console.warn("Shop App ingestion non-fatal error:", e);
    }

    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
