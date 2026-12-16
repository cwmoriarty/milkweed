/**
 * Walmart Connector.
 * Ingests Walmart.com online delivery, store pickup, driver tips, gift-card split
 * tenders, and in-store Walmart Pay purchases via Orchestra GraphQL & __NEXT_DATA__.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted } from "../utils/diag.js";
import {
  normalizeAccountEmail,
  findEmailInText,
  extractEmailFromJwt,
  cacheConnectorEmail,
  getCachedConnectorEmail,
} from "../utils/accountEmail.js";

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
        "https://www.walmart.com/*"
      ],
      supportsReverseLookup: true,
    });
    this.baseUrl = "https://www.walmart.com";
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
    this._autoTabGen = 0;
  }

  async _ensureAutoProxyTab() {
    if (this._autoProxyTabPromise) return this._autoProxyTabPromise;
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.create) return null;

    const myGen = this._autoTabGen;
    this._autoProxyTabPromise = (async () => {
      const { hasRegisteredCookie } = await this._inspectWalmartAuthCookies();
      if (!hasRegisteredCookie || myGen !== this._autoTabGen) return null;
      try {
        const created = await browserAPI.tabs.create({
          url: `${this.baseUrl}/orders`,
          active: false,
        });
        if (!created?.id) return null;
        if (myGen !== this._autoTabGen) {
          await browserAPI.tabs.remove?.(created.id).catch(() => {});
          return null;
        }
        this._autoProxyTabId = created.id;

        if (browserAPI.tabs.get && created.status !== "complete") {
          const deadline = Date.now() + 6500;
          while (Date.now() < deadline && myGen === this._autoTabGen) {
            await new Promise((r) => setTimeout(r, 200));
            const current = await browserAPI.tabs.get(created.id).catch((e) => {
              logDiag("walmartConnector.pollAutoTab", e);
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
        logDiag("walmartConnector.createAutoTab", e);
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
        logDiag("walmartConnector.removeAutoTab", e);
      }
    }
  }

  _isLoginOrBlockedUrl(urlStr) {
    return /\/account\/login|\/account\/signin|\/signin\b|identity\.walmart\.com|\/blocked\b|\/captcha\b|\/verify\b/i.test(
      String(urlStr || "")
    );
  }

  async _inspectWalmartAuthCookies() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) {
      return { hasRegisteredCookie: false, isExplicitLoggedOut: false };
    }

    let isExplicitGuest = false;
    let explicitNoCid = false;
    let isExplicitRegisteredType = false;
    let hasPositiveHasCid = false;
    let hasExactCid = false;
    let hasAuthToken = false;
    let hasCustomerProfile = false;
    let email = null;

    for (const filter of [{ domain: "walmart.com" }, { url: "https://www.walmart.com/" }]) {
      try {
        const cookies = await browserAPI.cookies.getAll(filter);
        for (const c of cookies || []) {
          const name = String(c?.name || "").trim();
          const val = String(c?.value || "").trim();
          if (!name || !val) continue;

          // Ignore anonymous client ID cookies (`ACID`, `hasACID`) set for all unauthenticated visitors
          if (name === "ACID" || name === "hasACID") continue;

          if (name === "type") {
            const upper = val.toUpperCase();
            if (upper === "GUEST" || upper === "0" || upper === "ANONYMOUS") {
              isExplicitGuest = true;
            } else if (upper === "REGISTERED" || upper === "ENTERPRISE" || upper === "ASSOCIATE") {
              isExplicitRegisteredType = true;
            }
            continue;
          }

          if (name === "hasCID") {
            const lower = val.toLowerCase();
            if (lower === "false" || lower === "0") {
              explicitNoCid = true;
            } else if (lower === "true" || lower === "1") {
              hasPositiveHasCid = true;
            }
            continue;
          }

          if (name === "CID" && val.length >= 16 && val.toUpperCase() !== "GUEST") {
            hasExactCid = true;
            continue;
          }

          if ((name === "auth" || name === "WM_SEC.AUTH_TOKEN") && val.length >= 20) {
            hasAuthToken = true;
            if (name === "WM_SEC.AUTH_TOKEN") hasCustomerProfile = true;
            email = email || extractEmailFromJwt(val) || findEmailInText(val);
            continue;
          }

          if ((name === "customer" || name === "has_session") && val.length >= 2) {
            if (!/^(false|0|guest|null)$/i.test(val) && !/"type"\s*:\s*"GUEST"/i.test(val)) {
              hasCustomerProfile = true;
              email = email || findEmailInText(val);
            }
          }

          if (!email && /email|user|login|profile/i.test(name)) {
            email = findEmailInText(val);
          }
        }
      } catch (e) {
        logDiag("walmartConnector.inspectCookies", e);
      }
    }

    if (isExplicitGuest || explicitNoCid) {
      return { hasRegisteredCookie: false, isExplicitLoggedOut: true, email: null };
    }

    const hasRegisteredCookie =
      isExplicitRegisteredType ||
      hasCustomerProfile ||
      (hasExactCid && (hasPositiveHasCid || hasAuthToken));

    return { hasRegisteredCookie, isExplicitLoggedOut: false, email };
  }

  _hasAuthenticatedDataPayload(data) {
    if (!data || typeof data !== "object" || data.error || (Array.isArray(data.errors) && data.errors.length > 0)) {
      return false;
    }
    return Boolean(
      Array.isArray(data.orders) ||
        Array.isArray(data.orderList) ||
        Array.isArray(data.data?.orderHistoryV2?.orders) ||
        Array.isArray(data.data?.orderHistory?.orders) ||
        Array.isArray(data.data?.purchaseHistory?.orders)
    );
  }

  _hasAuthenticatedOrdersHtml(html) {
    const raw = String(html || "");
    if (!raw) return false;
    if (/Robot or human\?|px-captcha|Sign in or create account|Sign in to your Walmart account/i.test(raw)) {
      return false;
    }
    const doc = parseHtmlDocument(raw);
    const nextData = doc.querySelector("script#__NEXT_DATA__");
    if (!nextData) return false;
    try {
      const parsed = JSON.parse(nextData.textContent);
      const pageProps = parsed?.props?.pageProps;
      const initialData = pageProps?.initialData;
      const hasOrderArray =
        Array.isArray(initialData?.data?.orderHistoryV2?.orders) ||
        Array.isArray(initialData?.orderHistory?.orders) ||
        Array.isArray(initialData?.data?.orderHistory?.orders) ||
        Array.isArray(initialData?.data?.purchaseHistory?.orders) ||
        Array.isArray(pageProps?.orders);
      if (hasOrderArray) return true;

      const userType = String(
        initialData?.data?.profile?.userType ||
          initialData?.authFrame?.userType ||
          pageProps?.user?.type ||
          ""
      ).toUpperCase();
      if (userType === "GUEST") return false;
      if (userType === "REGISTERED" || initialData?.authFrame?.isLoggedIn === true) {
        return true;
      }
    } catch (e) {
      logDiag("walmartConnector.checkAuthHtml", e);
    }
    return false;
  }

  _extractEmailFromNextData(html) {
    const raw = String(html || "");
    if (!raw) return null;
    const doc = parseHtmlDocument(raw);
    const nextData = doc.querySelector("script#__NEXT_DATA__");
    if (!nextData) return null;
    try {
      const parsed = JSON.parse(nextData.textContent);
      const pageProps = parsed?.props?.pageProps;
      const initialData = pageProps?.initialData;
      const candidates = [
        initialData?.data?.profile?.email,
        initialData?.data?.profile?.emailAddress,
        initialData?.authFrame?.email,
        pageProps?.user?.email,
        pageProps?.user?.emailAddress,
        pageProps?.account?.email,
      ];
      for (const c of candidates) {
        const normalized = normalizeAccountEmail(c);
        if (normalized) return normalized;
      }
    } catch (e) {
      logDiag("walmartConnector.extractEmail", e);
    }
    return null;
  }

  async checkAuthStatus() {
    try {
      const { hasRegisteredCookie, isExplicitLoggedOut, email: cookieEmail } =
        await this._inspectWalmartAuthCookies();
      if (isExplicitLoggedOut) {
        await cacheConnectorEmail(this.id, null);
        return { authenticated: false };
      }
      if (hasRegisteredCookie) {
        let email = cookieEmail || (await getCachedConnectorEmail(this.id));
        if (!email) {
          try {
            const resp = await this._fetchWithTabProxy(
              `${this.baseUrl}/orders`,
              { headers: { Accept: "text/html" } },
              { loginUrlSubstring: "/account/login" }
            );
            if (resp?.ok && !this._isLoginOrBlockedUrl(resp.url) && typeof resp.text === "function") {
              email = this._extractEmailFromNextData(await resp.text());
            }
          } catch (e) {
            logDiag("walmartConnector.fetchEmail", e);
          }
        }
        if (email) await cacheConnectorEmail(this.id, email);
        return {
          authenticated: true,
          email: email || undefined,
          userIdentifier: email || "Walmart Session",
        };
      }

      const resp = await this._fetchWithTabProxy(
        `${this.baseUrl}/orders`,
        { headers: { Accept: "application/json, text/html" } },
        { loginUrlSubstring: "/account/login" }
      );
      if (!resp?.ok || this._isLoginOrBlockedUrl(resp.url)) {
        await cacheConnectorEmail(this.id, null);
        return { authenticated: false };
      }

      const ct = String(resp.headers?.get?.("content-type") || "").toLowerCase();
      let isAuthed = false;
      let pageEmail = null;
      if (ct.includes("application/json") && typeof resp.json === "function") {
        isAuthed = this._hasAuthenticatedDataPayload(await resp.json());
      } else if (typeof resp.text === "function") {
        const bodyText = await resp.text();
        if (bodyText.trim().startsWith("{")) {
          try {
            isAuthed = this._hasAuthenticatedDataPayload(JSON.parse(bodyText));
          } catch (e) {
            logDiag("walmartConnector.checkAuthJson", e);
          }
        } else {
          isAuthed = this._hasAuthenticatedOrdersHtml(bodyText);
          if (isAuthed) pageEmail = this._extractEmailFromNextData(bodyText);
        }
      }

      if (!isAuthed) {
        await cacheConnectorEmail(this.id, null);
        return { authenticated: false };
      }
      const email = pageEmail || (await getCachedConnectorEmail(this.id));
      if (pageEmail) await cacheConnectorEmail(this.id, pageEmail);
      return {
        authenticated: true,
        email: email || undefined,
        userIdentifier: email || "Walmart Session Active",
      };
    } catch (e) {
      logDiag("walmartConnector.checkAuthStatus", e);
      return { authenticated: false };
    }
  }

  _extractOrdersFromData(data) {
    if (!data || typeof data !== "object") return [];
    return (
      data.orders ||
      data.orderList ||
      data.data?.orderHistoryV2?.orders ||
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
          parsed?.props?.pageProps?.initialData?.data?.orderHistoryV2?.orders ||
          parsed?.props?.pageProps?.initialData?.orderHistory?.orders ||
          parsed?.props?.pageProps?.initialData?.data?.orderHistory?.orders ||
          parsed?.props?.pageProps?.initialData?.data?.purchaseHistory?.orders ||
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

    const orderLimit =
      lookbackDays >= 1825 ? 600 : lookbackDays >= 1095 ? 400 : lookbackDays >= 365 ? 200 : lookbackDays >= 90 ? 100 : 50;
    onProgress?.(`Walmart: querying purchase history (limit ${orderLimit})...`);

    try {
      throwIfAborted(signal);
      const isBlockedUrl = (u) => this._isLoginOrBlockedUrl(u);
      const validateOrdersResp = (wrapped, text) => {
        const ct = String(wrapped.headers?.get?.("content-type") || "").toLowerCase();
        const trimmed = String(text || "").trim();
        if (ct.includes("application/json") || trimmed.startsWith("{")) {
          try {
            return this._hasAuthenticatedDataPayload(JSON.parse(trimmed));
          } catch (_) {
            return false;
          }
        }
        return this._hasAuthenticatedOrdersHtml(text);
      };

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
        { loginUrlSubstring: "/account/login", isBlockedUrl, validateResponse: validateOrdersResp, signal }
      );

      if (resp.ok && !this._isLoginOrBlockedUrl(resp.url)) {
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
          { loginUrlSubstring: "/account/login", isBlockedUrl, validateResponse: validateOrdersResp, signal }
        );
        if (fallbackResp.ok && !this._isLoginOrBlockedUrl(fallbackResp.url)) {
          const ct = fallbackResp.headers?.get?.("content-type") || "";
          if (ct.includes("application/json")) {
            orders = this._extractOrdersFromData(await fallbackResp.json());
          } else {
            const html = await fallbackResp.text();
            const foundEmail = this._extractEmailFromNextData(html);
            if (foundEmail) await cacheConnectorEmail(this.id, foundEmail);
            orders = this._extractOrdersFromHtml(html);
          }
        }
      }

      // 3. Safari 0-tab fallback: open a temporary background /orders tab if registered cookies exist
      if (orders.length === 0) {
        const autoTab = await this._ensureAutoProxyTab();
        if (autoTab?.id) {
          throwIfAborted(signal);
          const tabResp = await this._fetchWithTabProxy(
            `${this.baseUrl}/orders`,
            { headers: { "Accept": "application/json, text/html" } },
            {
              loginUrlSubstring: "/account/login",
              isBlockedUrl,
              validateResponse: validateOrdersResp,
              preferTabProxy: true,
              preferredTabId: autoTab.id,
              signal,
            }
          );
          if (tabResp.ok && !this._isLoginOrBlockedUrl(tabResp.url)) {
            const ct = tabResp.headers?.get?.("content-type") || "";
            if (ct.includes("application/json")) {
              orders = this._extractOrdersFromData(await tabResp.json());
            } else {
              const html = await tabResp.text();
              const foundEmail = this._extractEmailFromNextData(html);
              if (foundEmail) await cacheConnectorEmail(this.id, foundEmail);
              orders = this._extractOrdersFromHtml(html);
            }
          }
        }
      }

      for (const o of orders) {
        const rawLines = o.items || o.orderLines || o.groups?.flatMap?.(g => g.items || []) || [];
        const items = rawLines.map(li => {
          const relUrl = li.productUrl || li.canonicalUrl || li.productInfo?.canonicalUrl;
          const qty = Math.max(1, Number(li.quantity) || 1);
          const directUnit = parseMoney(li.unitPrice ?? li.price, null);
          const rawLineTotal = parseMoney(li.linePrice ?? li.priceInfo?.linePrice?.value, null);
          const unitPrice =
            directUnit !== null
              ? directUnit
              : rawLineTotal !== null
                ? Math.round((rawLineTotal / qty) * 100) / 100
                : null;
          return new NormalizedItem({
            name: li.productName || li.productInfo?.name || li.name || li.description || "Walmart Item",
            quantity: qty,
            unitPrice,
            itemUrl: relUrl ? (relUrl.startsWith("http") ? relUrl : `${this.baseUrl}${relUrl}`) : undefined,
          });
        });

        const totalAmount = parseMoney(
          o.totalAmount ?? o.orderTotal ?? o.grandTotal ?? o.priceDetails?.grandTotal?.value,
          0
        );
        const giftCardAmount = parseMoney(o.giftCardAmount, null);
        const explicitCardAmt = parseMoney(o.creditCardAmount ?? o.netChargedAmount, null);
        const netChargedAmount =
          explicitCardAmt !== null && explicitCardAmt < totalAmount - 0.01
            ? explicitCardAmt
            : giftCardAmount && totalAmount > giftCardAmount
              ? Math.round((totalAmount - giftCardAmount) * 100) / 100
              : null;

        const orderDate = o.orderDate || o.createdDate || null;
        const orderId = String(o.orderId || o.displayId || o.receiptId || o.id || Date.now());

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
      if (signal?.aborted || e?.name === "AbortError") throw e;
      console.warn("Walmart ingestion non-fatal error:", e);
    } finally {
      await this.cleanupAutoProxyTab();
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    return receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
  }
}
