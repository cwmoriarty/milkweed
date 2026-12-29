/**
 * Shop App (Shop Pay / Shopify DTC) Connector.
 * Ingests purchase receipts across hundreds of Shopify DTC brands (Quince, Vuori, Allbirds, etc.)
 * via Shop web /web/api/orders (on shop.com and shop.app) with legacy GraphQL and REST fallbacks.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";
import { logDiag, throwIfAborted, fetchWithTimeout } from "../utils/diag.js";
import { retryWithBackoff } from "../utils/resilience.js";
import {
  normalizeAccountEmail,
  cacheConnectorEmail,
  getCachedConnectorEmail,
} from "../utils/accountEmail.js";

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
  } catch (e) {
    logDiag("shopAppConnector.safeOrigin", e);
    return fallback;
  }
}

function isAllowedShopHost(urlOrHost) {
  try {
    const raw = String(urlOrHost || "").trim();
    const host = (raw.includes("://") ? new URL(raw).hostname : raw).toLowerCase();
    return host === "shop.com" || host.endsWith(".shop.com") || host === "shop.app" || host.endsWith(".shop.app");
  } catch (e) {
    logDiag("shopAppConnector.isAllowedShopHost", e);
    return false;
  }
}

const GUEST_SHOP_COOKIE_RE =
  /^(_shop_app_(analytics|essential)|_shopify_(s|y|sa_t|sa_p|fs|tw|ev)|__cf_bm|_cfuvid|cf_clearance|_ga.*|_gid|_fbp|_gcl_.*|localization|cart.*|csrf_token|xsrf_token|device_token|visitor_session|guest_session|anon_.*)$/i;
const AUTH_SHOP_COOKIE_RE =
  /^(_shop_session|_shop_app_session|shop_session|_pay_session|shopify_pay_session|secure_customer_sig|logged_in|auth_token|id_token|access_token|identity_token|user_session|account_session|customer_session)$/i;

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
        "https://shop.com/*",
        "https://www.shop.com/*",
        "https://shop.app/*",
        "https://pay.shop.app/*",
      ],
      supportsReverseLookup: false,
    });
    this.baseUrl = "https://shop.com";
    this.origins = ["https://shop.com", "https://shop.app"];
    this.tabQueryPatterns = [
      "https://shop.com/*",
      "https://www.shop.com/*",
      "https://shop.app/*",
      "https://pay.shop.app/*",
    ];
    this.lastWorkingOrigin = null;
    this.preferTabProxy = false;
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
    this._autoTabGen = 0;
    this._lastTabProxyError = null;
  }

  async hasPermissions() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.permissions?.contains) return true;
    try {
      const origins = this.requiredOrigins;
      if (globalThis.browser?.permissions?.contains) {
        return Boolean(await globalThis.browser.permissions.contains({ origins }));
      }
      return await new Promise(resolve => {
        browserAPI.permissions.contains({ origins }, res => resolve(Boolean(res)));
      });
    } catch (e) {
      logDiag("shopAppConnector.hasPermissions", e);
      return false;
    }
  }

  _isAuthenticatedPayload(path, parsed) {
    if (!parsed || typeof parsed !== "object") return false;
    if (parsed.error || (Array.isArray(parsed.errors) && parsed.errors.length > 0)) return false;
    const p = String(path || "");
    if (p.includes("/web/api/user")) {
      const u = parsed.currentUser || parsed.user || null;
      return Boolean(u?.id || u?.email || parsed.email);
    }
    if (p.includes("/web/api/orders") || p.includes("/web/api/order-history") || p.includes("/api/orders")) {
      return Boolean(
        parsed.deliveriesOrdersList != null ||
          Array.isArray(parsed.orders) ||
          Array.isArray(parsed.results) ||
          parsed.data?.deliveriesOrdersList != null ||
          Array.isArray(parsed.data?.orders) ||
          parsed.data?.orderHistory != null
      );
    }
    return true;
  }

  async _detectCookieAuthOrigin() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) return null;

    const checks = [
      { origin: "https://shop.com", filter: { domain: "shop.com" } },
      { origin: "https://shop.com", filter: { url: "https://shop.com/" } },
      { origin: "https://shop.app", filter: { domain: "shop.app" } },
      { origin: "https://shop.app", filter: { url: "https://shop.app/" } },
    ];

    for (const { origin, filter } of checks) {
      try {
        const cookies = await browserAPI.cookies.getAll(filter);
        const hasSessionCookie = (cookies || []).some(c => {
          const name = String(c?.name || "").trim();
          const val = String(c?.value || "").trim();
          if (!name || val.length < 10) return false;
          if (typeof c?.expirationDate === "number" && c.expirationDate * 1000 < Date.now() - 30_000) {
            return false;
          }
          if (GUEST_SHOP_COOKIE_RE.test(name)) return false;
          return AUTH_SHOP_COOKIE_RE.test(name);
        });
        if (hasSessionCookie) return origin;
      } catch (e) {
        logDiag("shopAppConnector.detectCookieAuthOrigin", e);
      }
    }
    return null;
  }

  async _queryShopTabs() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query) return [];
    const byId = new Map();
    const addTabs = (list) => {
      for (const t of list || []) {
        if (t?.id && !byId.has(t.id)) {
          byId.set(t.id, t);
        }
      }
    };

    // Query shop.com and shop.app independently so an ungranted optional domain
    // in Safari Per-Site Extension Settings never blocks the granted domain.
    for (const patterns of [
      ["https://shop.com/*", "https://www.shop.com/*"],
      ["https://shop.app/*", "https://pay.shop.app/*"],
    ]) {
      try {
        addTabs(await browserAPI.tabs.query({ url: patterns }));
      } catch (e) {
        logDiag("shopAppConnector.queryTabsPattern", e);
      }
    }

    if (byId.size === 0) {
      try {
        const allTabs = await browserAPI.tabs.query({});
        addTabs((allTabs || []).filter(t => t?.url && isAllowedShopHost(t.url)));
      } catch (e) {
        logDiag("shopAppConnector.queryAllTabs", e);
      }
    }

    return Array.from(byId.values()).sort((a, b) => {
      const aOrders = String(a.url || "").includes("/orders") ? 0 : 1;
      const bOrders = String(b.url || "").includes("/orders") ? 0 : 1;
      return aOrders - bOrders;
    });
  }

  async _ensureAutoProxyTab(originHint = null) {
    if (this._autoProxyTabPromise) return this._autoProxyTabPromise;
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.create) return null;

    const myGen = this._autoTabGen;
    this._autoProxyTabPromise = (async () => {
      const cookieOrigin = originHint || (await this._detectCookieAuthOrigin());
      if (!cookieOrigin || myGen !== this._autoTabGen) return null;
      try {
        const created = await browserAPI.tabs.create({
          url: `${cookieOrigin}/orders`,
          active: false,
        });
        if (!created?.id) return null;
        if (myGen !== this._autoTabGen) {
          await browserAPI.tabs.remove?.(created.id).catch(() => {});
          return null;
        }
        this._autoProxyTabId = created.id;

        if (browserAPI.tabs.get && created.status !== "complete") {
          const deadline = Date.now() + 6000;
          while (Date.now() < deadline && myGen === this._autoTabGen) {
            await new Promise(r => setTimeout(r, 200));
            const current = await browserAPI.tabs.get(created.id).catch(e => {
              logDiag("shopAppConnector.pollAutoTab", e);
              return null;
            });
            if (!current || current.status === "complete") break;
          }
        }
        if (myGen !== this._autoTabGen) {
          await browserAPI.tabs.remove?.(created.id).catch(() => {});
          return null;
        }
        return created;
      } catch (e) {
        logDiag("shopAppConnector.createAutoTab", e);
        return null;
      }
    })();

    return this._autoProxyTabPromise;
  }

  async cleanupAutoProxyTab() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    this._autoTabGen += 1;
    const tabId = this._autoProxyTabId;
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
    if (tabId != null && browserAPI?.tabs?.remove) {
      try {
        await browserAPI.tabs.remove(tabId);
      } catch (e) {
        logDiag("shopAppConnector.removeAutoTab", e);
      }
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

  async _tryTabProxy(path, options = {}, { tabsOverride = null, allowAutoTab = false, signal = null } = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage) return null;

    const tryTabList = async (tabList) => {
      let retryableFail = null;
      for (const tab of tabList) {
        throwIfAborted(signal);
        const tabOrigin = tab.url ? safeOrigin(tab.url, this.baseUrl) : this.baseUrl;
        if (tabOrigin.includes("://pay.shop.app") && String(path || "").startsWith("/web/api/")) {
          continue;
        }
        const targetUrl = new URL(path, tabOrigin).href;
        try {
          const proxyRes = await this._sendTabMessageWithEnsure(
            tab.id,
            {
              type: "SHOP_APP_FETCH_PROXY",
              path,
              url: targetUrl,
              method: options.method || "GET",
              headers: options.headers || { Accept: "application/json" },
              body: options.body || null,
            },
            "src/content/shopPayProxy.js",
            { signal }
          );
          if (proxyRes?.ok && proxyRes.text) {
            let parsed = null;
            try {
              parsed = JSON.parse(proxyRes.text);
            } catch (e) { logDiag("shopAppConnector:206", e); }
            if (this._isAuthenticatedPayload(path, parsed)) {
              const origin = proxyRes.origin || tabOrigin;
              this.lastWorkingOrigin = origin;
              this.preferTabProxy = true;
              this._lastTabProxyError = null;
              return {
                ok: true,
                status: proxyRes.status || 200,
                origin,
                via: "tabProxy",
                data: parsed,
                json: async () => parsed,
              };
            }
          } else if (proxyRes && (proxyRes.status === 429 || (proxyRes.status >= 500 && proxyRes.status < 600))) {
            retryableFail = {
              ok: false,
              status: proxyRes.status,
              origin: proxyRes.origin || tabOrigin,
              via: "tabProxy",
              data: null,
              ...(proxyRes.retryAfter ? { retryAfter: proxyRes.retryAfter } : {}),
              json: async () => ({}),
            };
          } else if (proxyRes && proxyRes.error) {
            this._lastTabProxyError = String(proxyRes.error);
          }
        } catch (e) {
          if (e?.name === "AbortError") throw e;
          this._lastTabProxyError = e?.message || String(e);
          logDiag("shopAppConnector:221", e);
        }
      }
      return retryableFail;
    };

    const existingTabs = tabsOverride || (await this._queryShopTabs());
    const fromExisting = existingTabs.length > 0 ? await tryTabList(existingTabs) : null;
    if (fromExisting?.ok || (fromExisting && (fromExisting.status === 429 || fromExisting.status >= 500))) {
      return fromExisting;
    }

    if (allowAutoTab) {
      const autoTab = await this._ensureAutoProxyTab(this.lastWorkingOrigin);
      if (autoTab?.id && !existingTabs.some((t) => t.id === autoTab.id)) {
        const fromAuto = await tryTabList([autoTab]);
        if (fromAuto) return fromAuto;
      }
    }
    return fromExisting || null;
  }

  async _fetchShopEndpoint(pathOrUrl, options = {}, { allowAutoTab = false, signal = null } = {}) {
    throwIfAborted(signal);
    const isFullUrl = /^https?:\/\//i.test(String(pathOrUrl || ""));
    const path = isFullUrl
      ? `${new URL(pathOrUrl).pathname}${new URL(pathOrUrl).search}`
      : String(pathOrUrl || "/");

    const orderedOrigins = this.lastWorkingOrigin
      ? [this.lastWorkingOrigin, ...this.origins.filter(o => o !== this.lastWorkingOrigin)]
      : this.origins;
    const candidateUrls = isFullUrl ? [pathOrUrl] : orderedOrigins.map(o => `${o}${path}`);

    // If tab proxy already succeeded earlier in this session (e.g. Safari SameSite=Lax), try it first.
    let retryableProxyFail = null;
    if (this.preferTabProxy) {
      const proxied = await this._tryTabProxy(path, options, { allowAutoTab, signal });
      if (proxied?.ok) return proxied;
      if (proxied && (proxied.status === 429 || (proxied.status >= 500 && proxied.status < 600))) {
        return proxied;
      }
    }

    let lastStatus = 0;
    let lastRetryAfter = null;
    for (const url of candidateUrls) {
      try {
        const resp = await fetchWithTimeout(
          url,
          { credentials: "include", ...options, ...(signal ? { signal } : {}) },
          20_000
        );
        lastStatus = resp?.status || 0;
        if (lastStatus === 429 || (lastStatus >= 500 && lastStatus < 600)) {
          lastRetryAfter = resp?.headers?.get?.("retry-after") || lastRetryAfter;
        }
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
      } catch (e) {
        if (signal?.aborted || e?.name === "AbortError") throw e;
        logDiag("shopAppConnector:263", e);
      }
    }

    // Safari strips SameSite=Lax cookies on cross-origin POST/GET to shop.com / shop.app;
    // proxy same-origin through an open Shop tab (or temporary background helper tab during scans).
    if (!this.preferTabProxy) {
      const proxied = await this._tryTabProxy(path, options, { allowAutoTab, signal });
      if (proxied?.ok) return proxied;
      if (proxied && (proxied.status === 429 || (proxied.status >= 500 && proxied.status < 600))) {
        retryableProxyFail = proxied;
      }
    }

    if (retryableProxyFail) return retryableProxyFail;
    return {
      ok: false,
      status: lastStatus,
      origin: this.baseUrl,
      via: "none",
      data: null,
      ...(lastRetryAfter ? { retryAfter: lastRetryAfter } : {}),
      json: async () => ({}),
    };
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
        let email = await getCachedConnectorEmail(this.id);
        if (!email) {
          try {
            const userRes = await this._fetchShopEndpoint("/web/api/user", {
              headers: { Accept: "application/json" },
            });
            const u = userRes?.data?.currentUser || userRes?.data?.user || userRes?.data || null;
            email = normalizeAccountEmail(u?.email || null);
            if (email) await cacheConnectorEmail(this.id, email);
          } catch (e) {
            logDiag("shopAppConnector.fetchUserEmail", e);
          }
        }
        await this._saveDiag({
          authenticated: true,
          probe: "/web/api/orders",
          via: ordersRes.via,
          origin: ordersRes.origin,
          status: ordersRes.status,
          tabsFound: tabs.length,
        });
        return {
          authenticated: true,
          authStrength: "verified",
          email: email || undefined,
          userIdentifier: email || "Shop Pay Session",
        };
      }

      // 2. Secondary Shop web user profile endpoint (GET /web/api/user)
      const userRes = await this._fetchShopEndpoint("/web/api/user", {
        headers: { Accept: "application/json" },
      });
      const userData = userRes.data;
      const userObj = userData?.currentUser || userData?.user || null;
      if (userRes.ok && (userObj?.id || userObj?.email || userData?.email)) {
        const email = normalizeAccountEmail(userObj?.email || userData?.email) || (await getCachedConnectorEmail(this.id));
        if (email) await cacheConnectorEmail(this.id, email);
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
          authStrength: "verified",
          email: email || undefined,
          userIdentifier: email || "Shop Pay Session",
        };
      }

      // 3. Safari SameSite=Lax with 0 open Shop tabs: detect active session cookie without opening a tab
      if (tabs.length === 0) {
        const cookieOrigin = await this._detectCookieAuthOrigin();
        if (cookieOrigin) {
          this.lastWorkingOrigin = cookieOrigin;
          const cachedEmail = await getCachedConnectorEmail(this.id);
          await this._saveDiag({
            authenticated: true,
            probe: "cookies",
            via: "cookies",
            origin: cookieOrigin,
            tabsFound: 0,
          });
          return {
            authenticated: true,
            authStrength: "cookie",
            warning: "Cookie present (live check unavailable)",
            email: cachedEmail || undefined,
            userIdentifier: cachedEmail || "Shop Pay Session",
          };
        }
      }

      await cacheConnectorEmail(this.id, null);

      await this._saveDiag({
        authenticated: false,
        ordersProbeStatus: ordersRes.status,
        userProbeStatus: userRes.status,
        tabsFound: tabs.length,
        tabUrls: tabs.map(t => safeOrigin(t.url, "")),
      });
      return { authenticated: false };
    } catch (err) {
      logDiag("shopAppConnector.checkAuthStatus", err);
      await this._saveDiag({
        authenticated: false,
        error: err?.message || String(err),
        tabsFound: tabs.length,
      });
      return { authenticated: false };
    }
  }

  _getItemDedupeKey(it) {
    if (!it || typeof it !== "object") return null;
    if (it.id) return String(it.id);
    const title =
      it.title ||
      it.name ||
      it.productTitle ||
      it.productName ||
      it.displayName ||
      it.product?.title ||
      it.variant?.product?.title ||
      it.merchandise?.product?.title ||
      null;
    if (!title) return null;
    const variant = it.variantTitle || it.variant?.title || it.merchandise?.title || "";
    const price = parseMoney(
      it.unitPrice ?? it.discountedUnitPrice ?? it.originalUnitPrice ?? it.price ?? it.variant?.price,
      null
    );
    return `${String(title).trim().toLowerCase()}|${String(variant).trim().toLowerCase()}|${price ?? ""}`;
  }

  _buildOrderMapKey(order, fallbackShop = null) {
    const rawId = String(order?.id || order?.order_number || order?.orderNumber || order?.uuid || "").trim();
    if (!rawId) return "";
    const shopName = String(
      order?.shop?.name || fallbackShop?.name || order?.merchant_name || order?.merchantName || ""
    ).trim().toLowerCase();
    return shopName ? `${shopName}:${rawId}` : rawId;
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
        const orderKey = this._buildOrderMapKey(baseOrder, node.shop) || String(node.id || "");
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
        const combinedItems = [];
        const seenCombined = new Set();
        for (const it of [...deliveryItems, ...orderItems]) {
          const k = this._getItemDedupeKey(it);
          if (!k || !seenCombined.has(k)) {
            combinedItems.push(it);
            if (k) seenCombined.add(k);
          }
        }

        if (byOrderId.has(orderKey)) {
          const existing = byOrderId.get(orderKey);
          const existingList = existing._mergedItems || [];
          const seenItemIds = new Set(existingList.map(it => this._getItemDedupeKey(it)).filter(Boolean));
          for (const it of combinedItems) {
            const k = this._getItemDedupeKey(it);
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

    const preRefundTotal = parseMoney(o.totalPriceAfterOfferApplied, null);
    const effectiveTotal = parseMoney(o.effectiveTotalPrice, null);
    const totalAmount = parseMoney(
      preRefundTotal ??
        effectiveTotal ??
        o.total_price ??
        o.totalPrice ??
        o.total_amount,
      0
    );
    const statusStr = String(o.displayStatus || o.paymentStatus || o.status || "");
    const isCanceledStatus = /\bcancel/i.test(statusStr);
    const explicitRefund = parseMoney(o.refund_amount ?? o.refundAmount, null);
    const refundAmount =
      explicitRefund !== null
        ? explicitRefund
        : preRefundTotal !== null && effectiveTotal !== null && preRefundTotal > effectiveTotal + 0.01
          ? Math.round((preRefundTotal - effectiveTotal) * 100) / 100
          : null;
    if ((isCanceledStatus || totalAmount <= 0) && !(refundAmount > 0)) {
      return null;
    }

    const firstMoney = (candidates) => {
      for (const c of candidates) {
        const parsed = parseMoney(c, null);
        if (parsed !== null) return parsed;
      }
      return null;
    };

    const items = rawItems.map(li => {
      const qty = Math.max(1, Number(li.quantity) || 1);
      const directUnit = firstMoney([
        li.unitPrice,
        li.discountedUnitPrice,
        li.originalUnitPrice,
        li.price,
        li.variant?.price,
        li.product?.price,
        li.item?.price,
      ]);
      const lineTotal =
        directUnit === null
          ? firstMoney([li.discountedTotalPrice, li.totalPrice, li.originalTotalPrice])
          : null;
      const unitPrice =
        directUnit !== null
          ? directUnit
          : lineTotal !== null
            ? Math.round((lineTotal / qty) * 100) / 100
            : null;
      const itemName =
        li.title ||
        li.name ||
        li.productTitle ||
        li.productName ||
        li.displayName ||
        li.product?.title ||
        li.product?.name ||
        li.variant?.product?.title ||
        li.variant?.title ||
        li.merchandise?.product?.title ||
        li.merchandise?.title ||
        li.item?.title ||
        li.item?.name ||
        li.description ||
        li.image?.altText ||
        li.product?.featuredImage?.altText ||
        "Item";
      return new NormalizedItem({
        name: String(itemName).trim() || "Item",
        quantity: qty,
        unitPrice,
        itemUrl: li.product_url || li.productUrl || li.product?.url || undefined,
      });
    });

    if (items.length === 1 && items[0].unitPrice === null && totalAmount > 0) {
      const singleQty = Math.max(1, items[0].quantity || 1);
      const computedUnit = Math.round((totalAmount / singleQty) * 100) / 100;
      items[0].unitPrice = computedUnit;
      items[0].price = computedUnit;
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
      refundAmount,
      lineItems: items,
      rawRef: o.order_status_url || o.orderStatusUrl || `${origin}/orders/${orderId}`,
    });
  }

  _mergeOrdersIntoMap(ordersById, list) {
    let newlyAdded = 0;
    for (const o of list || []) {
      if (!o || typeof o !== "object") continue;
      const orderKey = this._buildOrderMapKey(o);
      if (!orderKey) continue;
      const incomingItems = Array.isArray(o._mergedItems) ? o._mergedItems : [];

      if (ordersById.has(orderKey)) {
        const existing = ordersById.get(orderKey);
        const existingList = Array.isArray(existing._mergedItems) ? existing._mergedItems : [];
        const seenItemKeys = new Set(existingList.map(it => this._getItemDedupeKey(it)).filter(Boolean));
        for (const it of incomingItems) {
          const k = this._getItemDedupeKey(it);
          if (!k || !seenItemKeys.has(k)) {
            existingList.push(it);
            if (k) seenItemKeys.add(k);
          }
        }
        existing._mergedItems = existingList;
        if (!existing.shop && o.shop) existing.shop = o.shop;
        if (!existing.createdAt && o.createdAt) existing.createdAt = o.createdAt;
        if (!existing.effectiveTotalPrice && o.effectiveTotalPrice) {
          existing.effectiveTotalPrice = o.effectiveTotalPrice;
        }
        if (!existing.totalPriceAfterOfferApplied && o.totalPriceAfterOfferApplied) {
          existing.totalPriceAfterOfferApplied = o.totalPriceAfterOfferApplied;
        }
      } else {
        ordersById.set(orderKey, {
          ...o,
          ...(incomingItems.length > 0 ? { _mergedItems: [...incomingItems] } : {}),
        });
        newlyAdded += 1;
      }
    }
    return newlyAdded;
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    this.lastFetchWarnings = [];
    const receipts = [];
    const seenIds = new Set();
    const ordersById = new Map();
    let rawOrders = [];
    let resolvedOrigin = this.baseUrl;
    const orderLimit =
      lookbackDays >= 3650
        ? 5000
        : lookbackDays >= 1825
          ? 3000
          : lookbackDays >= 1095
            ? 2000
            : lookbackDays >= 365
              ? 1200
              : lookbackDays >= 90
                ? 500
                : 250;
    const maxPagesPerStream = Math.max(40, Math.ceil(orderLimit / 4));
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    this._lastTabProxyError = null;

    const paginateShopStream = async (endpointPath, buildPayload, labelSuffix = "") => {
      let cursor = null;
      const seenCursors = new Set();
      const seenPageSigs = new Set();
      let streamSucceeded = false;
      let reachedCutoff = false;
      let rawNodeCount = 0;

      let lastStatus = null;
      let lastVia = null;

      for (let page = 0; page < maxPagesPerStream && ordersById.size < orderLimit; page++) {
        throwIfAborted(signal);
        const payload = buildPayload(cursor);
        const webResp = await retryWithBackoff(
          () =>
            this._fetchShopEndpoint(
              endpointPath,
              {
                method: "POST",
                headers: {
                  Accept: "application/json",
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(payload),
              },
              { allowAutoTab: true, signal }
            ),
          { label: `Shop Pay (${endpointPath}${labelSuffix} p${page + 1})`, maxRetries: 2, baseDelayMs: 500, onProgress, signal }
        );
        lastStatus = webResp?.status ?? 0;
        lastVia = webResp?.via || lastVia;
        if (!webResp.ok || !webResp.data) {
          if (page === 0) {
            onProgress?.(
              `Shop Pay (${endpointPath}${labelSuffix}): HTTP ${lastStatus}${webResp?.origin ? ` on ${webResp.origin}` : ""}${this._lastTabProxyError ? ` (${this._lastTabProxyError})` : ""}.`
            );
          } else {
            const pageWarn = `Shop Pay (${endpointPath}${labelSuffix}): stopped at page ${page + 1} (HTTP ${lastStatus}); older orders may be missing.`;
            this.lastFetchWarnings.push(pageWarn);
            onProgress?.(pageWarn);
          }
          break;
        }
        streamSucceeded = true;
        resolvedOrigin = webResp.origin || resolvedOrigin;

        const rawNodes = webResp.data.deliveriesOrdersList?.nodes;
        if (Array.isArray(rawNodes)) {
          rawNodeCount += rawNodes.length;
        }

        const pageOrders = this._extractOrdersFromPayload(webResp.data);
        if (pageOrders.length === 0) break;
        const pageSig = pageOrders
          .map((o) => String(o.id || o.order_id || o.orderId || o.name || ""))
          .filter(Boolean)
          .join("|");
        if (pageSig && seenPageSigs.has(pageSig)) break;
        if (pageSig) seenPageSigs.add(pageSig);
        this._mergeOrdersIntoMap(ordersById, pageOrders);

        if ((page + 1) % 5 === 0) {
          onProgress?.(
            `Shop Pay: loaded ${ordersById.size} order(s) (page ${page + 1}${labelSuffix})...`
          );
        }

        const datedInPage = pageOrders
          .map((o) => new Date(o.created_at || o.createdAt || o.order_date || NaN))
          .filter((d) => !isNaN(d.getTime()));
        // Only stop on date cutoff when EVERY dated order on the page is older than cutoff,
        // because Shop pins older unfulfilled/active deliveries at the top of page 1.
        if (datedInPage.length > 0 && datedInPage.every((d) => d < cutoff)) {
          reachedCutoff = true;
          break;
        }

        const pageInfo = webResp.data.deliveriesOrdersList?.pageInfo;
        const nextCursor = pageInfo?.endCursor;
        if (!pageInfo?.hasNextPage || !nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      return { succeeded: streamSucceeded, reachedCutoff, rawNodeCount, lastStatus, lastVia };
    };

    try {
      // 1. Primary live Shop web endpoints:
      //    - POST /web/api/orders (active + recent overview; server-capped at ~100 nodes / 99 orders)
      //    - POST /web/api/order-history (full Account Order History feed; paginates unbounded past 100 orders)
      const hasPerm = await this.hasPermissions();
      if (!hasPerm) {
        const msg = "Shop Pay: browser access is not granted yet. Open Settings to allow access.";
        this.lastFetchWarnings.push(msg);
        onProgress?.(msg);
        return [];
      }
      const shopTabs = await this._queryShopTabs();
      onProgress?.(
        `Shop Pay: querying /web/api/orders feed (up to ${orderLimit} orders, permission=${hasPerm}, openTabs=${shopTabs.length})...`
      );
      try {
        const allRes = await paginateShopStream(
          "/web/api/orders",
          (cursor) => (cursor ? { status: "all", after: cursor } : { status: "all" }),
          ""
        );
        let archivedRes = null;
        if (allRes.succeeded && ordersById.size < orderLimit) {
          archivedRes = await paginateShopStream(
            "/web/api/orders",
            (cursor) => (cursor ? { status: "archived", after: cursor } : { status: "archived" }),
            ", archived"
          );
        }

        // When /web/api/orders stops before reaching cutoff (whether at its ~99-order ceiling or earlier),
        // or if /web/api/orders was unavailable, continue across /web/api/order-history!
        const hitAllCeiling = allRes.succeeded && !allRes.reachedCutoff;
        const hitArchivedCeiling = Boolean(archivedRes?.succeeded) && !archivedRes.reachedCutoff;
        const hitOverviewCeiling = hitAllCeiling || hitArchivedCeiling;
        let histRes = null;
        if ((!allRes.succeeded || hitOverviewCeiling) && ordersById.size < orderLimit) {
          if (hitOverviewCeiling) {
            onProgress?.(
              `Shop Pay: continuing past ${ordersById.size} recent orders via /web/api/order-history...`
            );
          }
          let histPageSize = lookbackDays >= 365 ? "25" : "10";
          histRes = await paginateShopStream(
            "/web/api/order-history",
            (cursor) => ({
              pageSize: histPageSize,
              archived: "false",
              locale: "en",
              ...(cursor ? { after: cursor } : {}),
            }),
            ", history"
          );
          if (!histRes.succeeded && histPageSize !== "10") {
            histPageSize = "10";
            histRes = await paginateShopStream(
              "/web/api/order-history",
              (cursor) => ({
                pageSize: histPageSize,
                archived: "false",
                locale: "en",
                ...(cursor ? { after: cursor } : {}),
              }),
              ", history"
            );
          }
          if (histRes.succeeded && ordersById.size < orderLimit) {
            await paginateShopStream(
              "/web/api/order-history",
              (cursor) => ({
                pageSize: histPageSize,
                archived: "true",
                locale: "en",
                ...(cursor ? { after: cursor } : {}),
              }),
              ", archived history"
            );
          }
        }

        rawOrders = Array.from(ordersById.values());
        if (rawOrders.length > 0) {
          onProgress?.(`Shop Pay: loaded ${rawOrders.length} total order(s) via ${resolvedOrigin}${allRes?.lastVia ? ` (${allRes.lastVia})` : ""}.`);
          if (hitOverviewCeiling && allRes.rawNodeCount >= 95 && rawOrders.length <= 105 && !histRes?.reachedCutoff) {
            const oldestIso = rawOrders
              .map((o) => String(o.created_at || o.createdAt || o.order_date || "").slice(0, 10))
              .filter(Boolean)
              .sort()[0];
            const warnMsg = `Shop Pay: stopped at Shop's ~99-order web API ceiling${oldestIso ? ` (oldest loaded: ${oldestIso})` : ""}; older orders are not returned by shop.com/orders.`;
            this.lastFetchWarnings.push(warnMsg);
            onProgress?.(warnMsg);
          } else if (rawOrders.length >= orderLimit) {
            const capMsg = `Shop Pay: reached ${orderLimit}-order fetch cap.`;
            this.lastFetchWarnings.push(capMsg);
            onProgress?.(capMsg);
          }
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        logDiag("shopAppConnector:530", e);
      }

      // 2. Fallback to legacy GraphQL endpoint
      if (rawOrders.length === 0) {
        onProgress?.(`Shop Pay: querying GraphQL order feed (up to ${Math.min(orderLimit, 250)} orders)...`);
        try {
          const gqlResp = await this._fetchShopEndpoint(
            "/pay/api/graphql",
            {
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
            },
            { allowAutoTab: true, signal }
          );
          if (gqlResp.ok) {
            resolvedOrigin = gqlResp.origin || resolvedOrigin;
            const gqlData = await gqlResp.json();
            rawOrders = this._extractOrdersFromPayload(gqlData);
            onProgress?.(`Shop Pay: GraphQL returned ${rawOrders.length} raw order(s).`);
          }
        } catch (e) {
          if (signal?.aborted || e?.name === "AbortError") throw e;
          logDiag("shopAppConnector:554", e);
        }
      }

      // 3. Fallback to legacy REST /api/orders endpoint
      if (rawOrders.length === 0) {
        onProgress?.(`Shop Pay: trying REST /api/orders fallback (limit ${orderLimit})...`);
        const resp = await this._fetchShopEndpoint(
          `/api/orders?limit=${orderLimit}`,
          {
            headers: { Accept: "application/json" }
          },
          { allowAutoTab: true, signal }
        );
        if (resp.ok) {
          resolvedOrigin = resp.origin || resolvedOrigin;
          const data = await resp.json();
          rawOrders = this._extractOrdersFromPayload(data);
          onProgress?.(`Shop Pay: REST fallback returned ${rawOrders.length} raw order(s).`);
        } else if (/permission|not allowed|missing host/i.test(String(this._lastTabProxyError || ""))) {
          onProgress?.("Shop Pay: browser blocked access to shop.com — allow Milkweed on shop.com in extension website permissions and re-scan.");
        } else {
          onProgress?.("Shop Pay: 0 orders returned (make sure https://shop.com/orders is signed in).");
        }
      }

      if (rawOrders.length > 0 && !signal?.aborted) {
        const cachedEmail = await getCachedConnectorEmail(this.id);
        if (!cachedEmail) {
          try {
            const userRes = await this._fetchShopEndpoint(
              "/web/api/user",
              { headers: { Accept: "application/json" } },
              { allowAutoTab: false, signal }
            );
            const u = userRes?.data?.currentUser || userRes?.data?.user || userRes?.data || null;
            const foundEmail = normalizeAccountEmail(u?.email || null);
            if (foundEmail) await cacheConnectorEmail(this.id, foundEmail);
          } catch (e) {
            if (signal?.aborted || e?.name === "AbortError") throw e;
            logDiag("shopAppConnector.scanUserEmail", e);
          }
        }
      }

      for (const o of rawOrders) {
        const normalized = this._normalizeOrder(o, resolvedOrigin);
        if (!normalized) continue;
        const dedupeKey = `${String(normalized.merchantName || "").toLowerCase()}:${normalized.orderId}`;
        if (seenIds.has(dedupeKey)) continue;
        seenIds.add(dedupeKey);
        receipts.push(normalized);
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      logDiag("shopAppConnector.fetchRecentReceipts", e);
      console.warn("Shop App ingestion non-fatal error:", e);
    } finally {
      await this.cleanupAutoProxyTab();
    }

    const inWindow = receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
    const undated = receipts.filter(r => !r.orderDate).length;
    if (undated > 0) {
      onProgress?.(`Shop Pay: skipped ${undated} order(s) without a readable date.`);
    }
    if (receipts.length > 0) {
      onProgress?.(`Shop Pay: parsed=${receipts.length}, inWindow=${inWindow.length} (cutoff=${cutoff.toISOString().slice(0, 10)}).`);
    }
    return inWindow;
  }
}
