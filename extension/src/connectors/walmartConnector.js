/**
 * Walmart Connector.
 * Ingests Walmart.com online delivery, store pickup, driver tips, gift-card split
 * tenders, and in-store Walmart Pay purchases via Orchestra GraphQL & __NEXT_DATA__.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted, redactDiagMessage } from "../utils/diag.js";
import { retryWithBackoff, classifyHttpStatus } from "../utils/resilience.js";
import {
  normalizeAccountEmail,
  findEmailInText,
  extractEmailFromJwt,
  cacheConnectorEmail,
  getCachedConnectorEmail,
} from "../utils/accountEmail.js";

function isInternalRetailerEmail(email) {
  return /@(?:[\w.-]+\.)?(?:wal-?mart|walmart|costco|target|amazon|shopify|shop)\.(?:com|app|net|org)$/i.test(
    String(email || "").trim()
  );
}

function normalizeCustomerEmail(raw) {
  const clean = normalizeAccountEmail(raw);
  if (!clean || isInternalRetailerEmail(clean)) return null;
  return clean;
}

const WALMART_PURCHASE_HISTORY_V3_HASH =
  "375c87a7adcdf7b108f405505fcd714a11ca7357fee8b82190568c0bc7d2b527";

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

function parseWalmartOrderDate(rawValue) {
  if (rawValue == null) return null;
  if (rawValue instanceof Date) return isNaN(rawValue.getTime()) ? null : rawValue;
  const s = String(rawValue).trim();
  if (!s) return null;
  const now = new Date();
  if (/^today$/i.test(s)) return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  if (/^yesterday$/i.test(s)) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    d.setDate(d.getDate() - 1);
    return d;
  }
  if (!/\b\d{4}\b/.test(s)) {
    const slash = s.match(/^(\d{1,2})\/(\d{1,2})$/);
    const candidate = slash
      ? new Date(now.getFullYear(), Number(slash[1]) - 1, Number(slash[2]), 12)
      : new Date(`${s} ${now.getFullYear()}`);
    if (!isNaN(candidate.getTime())) {
      if (candidate.getTime() - now.getTime() > 3 * 86_400_000) {
        candidate.setFullYear(candidate.getFullYear() - 1);
      }
      return candidate;
    }
  }
  return parseValidDate(s) || s;
}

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

  _isLoginUrl(urlStr) {
    return /\/account\/login|\/account\/signin|\/signin\b|identity\.walmart\.com/i.test(
      String(urlStr || "")
    );
  }

  _isBlockedOrCaptchaUrl(urlStr) {
    return /\/blocked\b|\/captcha\b|\/verify\b/i.test(String(urlStr || ""));
  }

  _isLoginOrBlockedUrl(urlStr) {
    return this._isLoginUrl(urlStr) || this._isBlockedOrCaptchaUrl(urlStr);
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
          if (typeof c?.expirationDate === "number" && c.expirationDate * 1000 < Date.now() - 30_000) {
            continue;
          }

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

          if (!email) {
            email = extractEmailFromJwt(val) || findEmailInText(val);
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
    if (this._extractOrdersFromData(data).length > 0) return true;
    const roots = [
      data,
      data.data,
      data.pageProps?.phRedesignInitialData?.data,
      data.pageProps?.phRedesignInitialData,
      data.pageProps?.initialData?.data,
      data.pageProps?.initialData,
    ].filter((r) => r && typeof r === "object");
    return roots.some((r) =>
      Boolean(
        Array.isArray(r.orders) ||
          Array.isArray(r.orderList) ||
          Array.isArray(r.orderHistoryV2?.orders) ||
          Array.isArray(r.orderHistory?.orders) ||
          Array.isArray(r.purchaseHistoryV2?.orders) ||
          Array.isArray(r.purchaseHistory?.orders)
      )
    );
  }

  _hasAuthenticatedOrdersHtml(html) {
    const raw = String(html || "");
    if (!raw) return false;
    if (/Robot or human\?|px-captcha/i.test(raw)) {
      return false;
    }
    const doc = parseHtmlDocument(raw);
    const nextData = doc.querySelector("script#__NEXT_DATA__");
    if (!nextData) return false;
    try {
      const parsed = JSON.parse(nextData.textContent);
      if (this._extractOrdersFromData(parsed).length > 0) return true;
      const pageProps = parsed?.props?.pageProps;
      const initialData = pageProps?.phRedesignInitialData || pageProps?.initialData;
      const hasOrderArray =
        Array.isArray(initialData?.data?.orderHistoryV2?.orders) ||
        Array.isArray(initialData?.data?.purchaseHistory?.orders) ||
        Array.isArray(initialData?.orderHistory?.orders) ||
        Array.isArray(initialData?.data?.orderHistory?.orders) ||
        Array.isArray(initialData?.data?.purchaseHistory?.orderGroups) ||
        Array.isArray(pageProps?.orders);
      if (hasOrderArray) return true;

      if (/Sign in or create account|Sign in to your Walmart account/i.test(raw)) {
        return false;
      }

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
      const initialData = pageProps?.phRedesignInitialData || pageProps?.initialData;
      const candidates = [
        initialData?.data?.profile?.email,
        initialData?.data?.profile?.emailAddress,
        initialData?.data?.customer?.email,
        initialData?.data?.customer?.emailAddress,
        initialData?.data?.account?.email,
        initialData?.authFrame?.email,
        initialData?.authFrame?.user?.email,
        pageProps?.user?.email,
        pageProps?.user?.emailAddress,
        pageProps?.account?.email,
      ];
      for (const c of candidates) {
        const normalized = normalizeCustomerEmail(c);
        if (normalized) return normalized;
      }
      const fallback = normalizeCustomerEmail(findEmailInText(nextData.textContent || ""));
      if (fallback) return fallback;
    } catch (e) {
      logDiag("walmartConnector.extractEmail", e);
    }
    return null;
  }

  async checkAuthStatus({ allowEmailTabLookup = false } = {}) {
    try {
      const { hasRegisteredCookie, isExplicitLoggedOut, email: cookieEmail } =
        await this._inspectWalmartAuthCookies();
      if (isExplicitLoggedOut) {
        await cacheConnectorEmail(this.id, null);
        return { authenticated: false };
      }
      if (hasRegisteredCookie) {
        let email = cookieEmail || (await getCachedConnectorEmail(this.id));
        const openTabs = await this._queryWalmartTabs();
        let probeConfirmed = null;
        let probeIndeterminate = false;
        try {
          const resp = await this._fetchWithTabProxy(
            `${this.baseUrl}/orders`,
            { headers: { Accept: "text/html" } },
            { loginUrlSubstring: "/account/login", preferTabProxy: openTabs.length > 0 }
          );
          if (resp && this._isLoginUrl(resp.url)) {
            probeConfirmed = false;
          } else if (resp?.status === 401) {
            probeConfirmed = false;
          } else if ((resp && this._isBlockedOrCaptchaUrl(resp.url)) || resp?.status === 403) {
            probeIndeterminate = true;
          } else if (resp?.ok && typeof resp.text === "function") {
            const html = await resp.text();
            if (/px-captcha|Robot or human\?/i.test(html)) {
              probeIndeterminate = true;
            } else {
              const authedHtml = this._hasAuthenticatedOrdersHtml(html);
              if (authedHtml) probeConfirmed = true;
              email = this._extractEmailFromNextData(html) || email;
            }
          } else {
            probeIndeterminate = true;
          }
        } catch (e) {
          probeIndeterminate = true;
          logDiag("walmartConnector.fetchEmail", e);
        }
        if (probeConfirmed === false) {
          await cacheConnectorEmail(this.id, null);
          return { authenticated: false, authStrength: "verified", reason: "Session expired — sign in to Walmart" };
        }
        if (!email && allowEmailTabLookup) {
          const autoTab = await this._ensureAutoProxyTab();
          if (autoTab?.id) {
            try {
              const res = await this._sendTabMessageWithEnsure(autoTab.id, { type: "WALMART_DOM_SCRAPE" });
              email = normalizeAccountEmail(res?.accountEmail) || null;
              if (!email) {
                const tabResp = await this._fetchWithTabProxy(
                  `${this.baseUrl}/orders`,
                  { headers: { Accept: "text/html" } },
                  { loginUrlSubstring: "/account/login", preferTabProxy: true, preferredTabId: autoTab.id }
                );
                if (tabResp?.ok && typeof tabResp.text === "function") {
                  email = this._extractEmailFromNextData(await tabResp.text());
                }
              }
            } catch (e) {
              logDiag("walmartConnector.autoEmail", e);
            }
          }
        }
        if (email) await cacheConnectorEmail(this.id, email);
        return {
          authenticated: true,
          authStrength: probeConfirmed === true ? "verified" : "cookie",
          ...(probeIndeterminate && probeConfirmed !== true ? { warning: "Cookie present (live check blocked or offline)" } : {}),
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
    } finally {
      if (allowEmailTabLookup) {
        await this.cleanupAutoProxyTab();
      }
    }
  }

  _extractOrdersFromData(data) {
    if (!data || typeof data !== "object") return [];
    const roots = [
      data,
      data?.data,
      data?.props?.pageProps?.phRedesignInitialData,
      data?.props?.pageProps?.initialData,
      data?.props?.pageProps?.initialState,
      data?.props?.pageProps,
      data?.pageProps?.phRedesignInitialData,
      data?.pageProps?.initialData,
      data?.pageProps,
    ].filter((r) => r && typeof r === "object");

    for (const root of roots) {
      const containers = [
        root.orderHistoryV2,
        root.data?.orderHistoryV2,
        root.orderHistory,
        root.data?.orderHistory,
        root.purchaseHistoryV2,
        root.data?.purchaseHistoryV2,
        root.purchaseHistory,
        root.data?.purchaseHistory,
        root,
      ].filter((c) => c && typeof c === "object");

      for (const c of containers) {
        if (Array.isArray(c.orders) && c.orders.length > 0) return c.orders;
        if (Array.isArray(c.orderList) && c.orderList.length > 0) return c.orderList;
        const groups = c.orderGroups;
        if (Array.isArray(groups) && groups.length > 0) {
          const flattened = [];
          for (const g of groups) {
            if (Array.isArray(g?.orders)) flattened.push(...g.orders);
            else if (Array.isArray(g?.purchaseOrders)) flattened.push(...g.purchaseOrders);
            else if (g && typeof g === "object" && (g.orderId || g.displayId || g.purchaseOrderId || g.id)) {
              flattened.push(g);
            }
          }
          if (flattened.length > 0) return flattened;
        }
      }
    }
    return [];
  }

  _extractNextPageCursor(data) {
    if (!data || typeof data !== "object") return null;
    const roots = [
      data,
      data?.data,
      data?.props?.pageProps?.phRedesignInitialData?.data,
      data?.props?.pageProps?.phRedesignInitialData,
      data?.props?.pageProps?.initialData?.data,
      data?.props?.pageProps?.initialData,
    ].filter((r) => r && typeof r === "object");
    for (const r of roots) {
      for (const c of [r?.purchaseHistory, r?.orderHistoryV2, r?.orderHistory, r]) {
        const cur = c?.pageInfo?.nextPageCursor || c?.pagination?.nextPageCursor || null;
        if (typeof cur === "string" && cur.trim()) return cur.trim();
      }
    }
    return null;
  }

  _inspectOrdersHtml(html) {
    const raw = String(html || "");
    const rawBlockedReason = /Robot or human\?|px-captcha|verify you are human/i.test(raw)
      ? "px_captcha"
      : /Sign in or create account|Sign in to your Walmart account/i.test(raw)
        ? "signin_html"
        : null;
    const doc = parseHtmlDocument(raw);
    const nextData = doc.querySelector("script#__NEXT_DATA__");
    if (!nextData) {
      return { orders: [], nextCursor: null, hasNextData: false, buildId: null, nextDataKeys: [], blockedReason: rawBlockedReason };
    }
    try {
      const parsed = JSON.parse(nextData.textContent);
      const pp = parsed?.props?.pageProps;
      const idata = pp?.phRedesignInitialData || pp?.initialData;
      const nextDataKeys = Object.keys(idata?.data || idata || pp || {}).slice(0, 12);
      const orders = this._extractOrdersFromData(parsed);
      const nextCursor = this._extractNextPageCursor(parsed);
      const blockedReason = orders.length > 0 && rawBlockedReason === "signin_html" ? null : rawBlockedReason;
      return {
        orders,
        nextCursor,
        hasNextData: true,
        buildId: typeof parsed?.buildId === "string" ? parsed.buildId : null,
        nextDataKeys,
        blockedReason,
      };
    } catch (e) {
      logDiag("walmartConnector:115", e);
      return { orders: [], nextCursor: null, hasNextData: true, buildId: null, nextDataKeys: [], blockedReason: rawBlockedReason };
    }
  }

  _extractOrdersFromHtml(html) {
    return this._inspectOrdersHtml(html).orders;
  }

  async _queryWalmartTabs() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query) return [];
    try {
      const tabs = await browserAPI.tabs.query({ url: this.requiredOrigins });
      return (tabs || []).filter((t) => t?.id && !this._isLoginOrBlockedUrl(t.url));
    } catch (e) {
      logDiag("walmartConnector.queryTabs", e);
      return [];
    }
  }

  async _scrapeOpenWalmartTabs(signal, autoTab = null, onProgress = null) {
    const tabs = await this._queryWalmartTabs();
    if (autoTab?.id && !tabs.some((t) => t.id === autoTab.id)) {
      tabs.push(autoTab);
    }
    for (const tab of tabs) {
      throwIfAborted(signal);
      try {
        const res = await this._sendTabMessageWithEnsure(
          tab.id,
          { type: "WALMART_DOM_SCRAPE", waitForHydration: Boolean(autoTab && tab.id === autoTab.id) },
          "src/content/retailerProxy.js",
          { signal }
        );
        if (res?.accountEmail) {
          const em = normalizeAccountEmail(res.accountEmail);
          if (em) await cacheConnectorEmail(this.id, em);
        }
        if (res?.diag) {
          const d = res.diag;
          onProgress?.(
            `Walmart (DOM tab #${tab.id}): links=${d.candidateLinks ?? 0}, nextData=${Boolean(d.hasNextData)}${d.nextDataKeys?.length ? `[${d.nextDataKeys.join(",")}]` : ""}${d.blockedHint ? `, blocked=${d.blockedHint}` : ""}, extracted=${res.orders?.length || 0}.`
          );
        }
        if (res?.ok && Array.isArray(res.orders) && res.orders.length > 0) {
          return res.orders;
        }
      } catch (e) {
        if (e?.name === "AbortError") throw e;
        logDiag("walmartConnector.domScrape", e);
        onProgress?.(`Walmart (DOM tab #${tab.id}): error — ${redactDiagMessage(e?.message || e)}`);
      }
    }
    return [];
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    this.lastFetchWarnings = [];
    const receipts = [];
    const seenOrderIds = new Set();
    const rawOrders = [];
    const addRawOrders = (list) => {
      let added = 0;
      for (const o of list || []) {
        if (!o || typeof o !== "object") continue;
        const oid = String(o.orderId || o.displayId || o.purchaseOrderId || o.receiptId || o.id || "").trim();
        if (!oid || seenOrderIds.has(oid)) continue;
        seenOrderIds.add(oid);
        rawOrders.push(o);
        added += 1;
      }
      return added;
    };

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    const orderLimit =
      lookbackDays >= 3650 ? 3500 : lookbackDays >= 1825 ? 2000 : lookbackDays >= 1095 ? 1200 : lookbackDays >= 365 ? 600 : lookbackDays >= 90 ? 200 : 120;
    const maxPages = lookbackDays >= 3650 ? 100 : lookbackDays >= 1825 ? 60 : lookbackDays >= 365 ? 30 : 10;
    onProgress?.(`Walmart: querying purchase history (limit ${orderLimit})...`);

    try {
      throwIfAborted(signal);
      const hasPerm = await this.hasPermissions();
      const [cookieState, openTabs] = await Promise.all([
        this._inspectWalmartAuthCookies(),
        this._queryWalmartTabs(),
      ]);
      onProgress?.(
        `Walmart: auth check — permission=${hasPerm}, registeredCookie=${Boolean(cookieState.hasRegisteredCookie)}, loggedOutCookie=${Boolean(cookieState.isExplicitLoggedOut)}, openTabs=${openTabs.length}.`
      );
      if (!hasPerm) {
        const msg = "Walmart: browser access is not granted yet. Open Settings to allow access.";
        this.lastFetchWarnings.push(msg);
        onProgress?.(msg);
        return [];
      }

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

      let nextCursor = null;

      // 1. Try Walmart Orchestra PurchaseHistory GraphQL endpoint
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
          const data = await resp.json().catch(() => null);
          const added = data ? addRawOrders(this._extractOrdersFromData(data)) : 0;
          const gqlErr = Array.isArray(data?.errors) && data.errors[0]?.message ? ` (${redactDiagMessage(data.errors[0].message)})` : "";
          onProgress?.(
            `Walmart (PurchaseHistory GQL via ${resp.viaTabProxy ? "tab" : "direct"}): HTTP ${resp.status || 200}, orders=${added}${gqlErr}.`
          );
        } else {
          const htmlText = await resp.text();
          const insp = this._inspectOrdersHtml(htmlText);
          const added = addRawOrders(insp.orders);
          onProgress?.(
            `Walmart (PurchaseHistory HTML via ${resp.viaTabProxy ? "tab" : "direct"}): HTTP ${resp.status || 200}, orders=${added}${insp.blockedReason ? `, blocked=${insp.blockedReason}` : ""}.`
          );
        }
      } else {
        onProgress?.(
          `Walmart (PurchaseHistory GQL): HTTP ${resp?.status ?? 0}${isBlockedUrl(resp?.url) ? " (blocked/signin redirect)" : ""} — falling back to /orders SSR.`
        );
      }

      // 2. Fallback to paginated `/orders` SSR pages (`__NEXT_DATA__`) when GraphQL returns 0 orders
      if (rawOrders.length === 0) {
        let sawEmptySignedInShell = false;
        let sawBlockedOrSignin = false;
        let nextBuildId = null;
        for (let page = 1; page <= maxPages && rawOrders.length < orderLimit; page++) {
          throwIfAborted(signal);
          const pageUrl = page === 1 ? `${this.baseUrl}/orders` : `${this.baseUrl}/orders?page=${page}`;
          const fallbackResp = await this._fetchWithTabProxy(
            pageUrl,
            { headers: { "Accept": "application/json, text/html" } },
            { loginUrlSubstring: "/account/login", isBlockedUrl, validateResponse: validateOrdersResp, signal }
          );
          if (!fallbackResp?.ok || this._isLoginOrBlockedUrl(fallbackResp.url)) {
            if (this._isLoginOrBlockedUrl(fallbackResp?.url)) sawBlockedOrSignin = true;
            onProgress?.(
              `Walmart (/orders page ${page}): stopped at HTTP ${fallbackResp?.status ?? 0}${this._isLoginOrBlockedUrl(fallbackResp?.url) ? " (login/blocked redirect)" : ""}.`
            );
            break;
          }

          let pageOrders = [];
          const ct = fallbackResp.headers?.get?.("content-type") || "";
          if (ct.includes("application/json")) {
            const jdata = await fallbackResp.json().catch(() => null);
            pageOrders = jdata ? this._extractOrdersFromData(jdata) : [];
            nextCursor = (jdata && this._extractNextPageCursor(jdata)) || nextCursor;
            onProgress?.(`Walmart (/orders page ${page} JSON): extracted ${pageOrders.length} order(s).`);
          } else {
            const html = await fallbackResp.text();
            const foundEmail = this._extractEmailFromNextData(html);
            if (foundEmail) await cacheConnectorEmail(this.id, foundEmail);
            const insp = this._inspectOrdersHtml(html);
            pageOrders = insp.orders;
            if (insp.nextCursor) nextCursor = insp.nextCursor;
            if (!nextBuildId && insp.buildId) nextBuildId = insp.buildId;
            if (insp.blockedReason === "px_captcha" || insp.blockedReason === "signin_html") {
              sawBlockedOrSignin = true;
            }
            if (page === 1 && pageOrders.length === 0 && this._hasAuthenticatedOrdersHtml(html)) {
              sawEmptySignedInShell = true;
            }
            onProgress?.(
              `Walmart (/orders page ${page} SSR via ${fallbackResp.viaTabProxy ? "tab" : "direct"}): HTTP ${fallbackResp.status || 200}, nextData=${insp.hasNextData}${insp.nextDataKeys.length ? `[${insp.nextDataKeys.join(",")}]` : ""}${insp.blockedReason ? `, blocked=${insp.blockedReason}` : ""}, orders=${pageOrders.length}.`
            );
          }

          if (pageOrders.length === 0) break;
          const added = addRawOrders(pageOrders);
          if (added === 0) break;

          const dated = pageOrders
            .map((o) => parseWalmartOrderDate(o.orderDate || o.purchaseDate || o.orderedDate || o.createdDate))
            .filter((d) => d instanceof Date && !isNaN(d.getTime()));
          if (dated.length > 0 && dated.every((d) => d < cutoff)) break;
          if (nextCursor) break;
        }

        // 2b. Try Next.js JSON data endpoint if SSR HTML had a buildId but no embedded orders
        if (rawOrders.length === 0 && nextBuildId) {
          const nextDataResp = await this._fetchWithTabProxy(
            `${this.baseUrl}/_next/data/${encodeURIComponent(nextBuildId)}/orders.json`,
            { headers: { Accept: "application/json" } },
            { loginUrlSubstring: "/account/login", isBlockedUrl, validateResponse: validateOrdersResp, signal }
          );
          if (nextDataResp?.ok) {
            const ct2 = nextDataResp.headers?.get?.("content-type") || "";
            if (ct2.includes("application/json")) {
              const jsonData = await nextDataResp.json().catch(() => null);
              const added = jsonData ? addRawOrders(this._extractOrdersFromData(jsonData)) : 0;
              nextCursor = (jsonData && this._extractNextPageCursor(jsonData)) || nextCursor;
              onProgress?.(`Walmart (_next/data JSON): HTTP ${nextDataResp.status || 200}, orders=${added}.`);
            }
          } else {
            onProgress?.(`Walmart (_next/data JSON): HTTP ${nextDataResp?.status ?? 0}.`);
          }
        }

        if (rawOrders.length === 0 && sawBlockedOrSignin) {
          const blockMsg = "Walmart: sign-in or bot verification required (open walmart.com/orders in a tab and verify).";
          this.lastFetchWarnings.push(blockMsg);
          onProgress?.(blockMsg);
        } else if (rawOrders.length === 0 && sawEmptySignedInShell) {
          onProgress?.("Walmart: SSR /orders returned an empty shell; trying live tab DOM scrape...");
        }
      }

      // 3. Open/auto background tab DOM + `/orders` scrape + persisted PurchaseHistoryV3 cursor pagination
      let activeAutoTab = null;
      if (rawOrders.length === 0) {
        activeAutoTab = await this._ensureAutoProxyTab();
        if (!activeAutoTab) {
          onProgress?.(
            `Walmart (auto-tab): skipped (registeredCookie=${Boolean(cookieState.hasRegisteredCookie)}, loggedOut=${Boolean(cookieState.isExplicitLoggedOut)}).`
          );
        } else {
          onProgress?.(`Walmart (auto-tab): created tab #${activeAutoTab.id} (${activeAutoTab.status || "loading"}).`);
        }
        if (activeAutoTab?.id) {
          throwIfAborted(signal);
          const tabResp = await this._fetchWithTabProxy(
            `${this.baseUrl}/orders`,
            { headers: { "Accept": "application/json, text/html" } },
            {
              loginUrlSubstring: "/account/login",
              isBlockedUrl,
              validateResponse: validateOrdersResp,
              preferTabProxy: true,
              preferredTabId: activeAutoTab.id,
              signal,
            }
          );
          if (tabResp?.ok && !this._isLoginOrBlockedUrl(tabResp.url)) {
            const ct = tabResp.headers?.get?.("content-type") || "";
            if (ct.includes("application/json")) {
              const jdata = await tabResp.json().catch(() => null);
              const added = jdata ? addRawOrders(this._extractOrdersFromData(jdata)) : 0;
              nextCursor = (jdata && this._extractNextPageCursor(jdata)) || nextCursor;
              onProgress?.(`Walmart (auto-tab fetch JSON): HTTP ${tabResp.status || 200}, orders=${added}.`);
            } else {
              const html = await tabResp.text();
              const foundEmail = this._extractEmailFromNextData(html);
              if (foundEmail) await cacheConnectorEmail(this.id, foundEmail);
              const insp = this._inspectOrdersHtml(html);
              const added = addRawOrders(insp.orders);
              if (insp.nextCursor) nextCursor = insp.nextCursor;
              onProgress?.(
                `Walmart (auto-tab fetch HTML): HTTP ${tabResp.status || 200}, nextData=${insp.hasNextData}${insp.blockedReason ? `, blocked=${insp.blockedReason}` : ""}, orders=${added}.`
              );
            }
          } else {
            onProgress?.(`Walmart (auto-tab fetch): HTTP ${tabResp?.status ?? 0}${isBlockedUrl(tabResp?.url) ? " (blocked/login)" : ""}.`);
          }
        }
        if (rawOrders.length === 0) {
          addRawOrders(await this._scrapeOpenWalmartTabs(signal, activeAutoTab, onProgress));
        }
      }

      // 3b. Cursor paginate older Walmart orders using PurchaseHistoryV3 persisted GraphQL GET
      if (nextCursor && rawOrders.length < orderLimit) {
        if (!activeAutoTab && (await this._queryWalmartTabs()).length === 0) {
          activeAutoTab = await this._ensureAutoProxyTab();
        }
        const seenCursors = new Set();
        let v3Pages = 0;
        let v3Failed = false;
        const maxV3Pages = Math.max(maxPages, Math.ceil(orderLimit / 10));
        while (nextCursor && !seenCursors.has(nextCursor) && v3Pages < maxV3Pages && rawOrders.length < orderLimit) {
          throwIfAborted(signal);
          seenCursors.add(nextCursor);
          v3Pages += 1;
          const vars = {
            input: {
              cursor: nextCursor,
              search: "",
              filterIds: [],
              limit: 20,
              type: null,
              minTimestamp: null,
              maxTimestamp: null,
              filters: { minTimestamp: null, maxTimestamp: null, filterIds: [] },
              enabledFeatures: [],
              isStrictSearch: false,
              eligibleFeatures: {
                enablePhFiltersEnhancement: true,
                enable3pReshop: true,
              },
              searchItemIdentifierId: "",
            },
            platform: "WEB",
            enableIsWcpOrder: false,
            enableWcpPhaseOrder: false,
            enableReturnStatusTracker: false,
          };
          const v3Url = `${this.baseUrl}/orchestra/cph/graphql/PurchaseHistoryV3/${WALMART_PURCHASE_HISTORY_V3_HASH}?variables=${encodeURIComponent(JSON.stringify(vars))}`;
          const preferTab = Boolean(activeAutoTab?.id || (await this._queryWalmartTabs()).length > 0);
          const v3Resp = await retryWithBackoff(
            () =>
              this._fetchWithTabProxy(
                v3Url,
                {
                  headers: {
                    Accept: "application/json",
                    "content-type": "application/json",
                    "x-o-segment": "oaoh",
                    "x-o-platform": "rweb",
                    "x-o-bu": "WALMART-US",
                    "x-o-mart": "B2C",
                    "x-apollo-operation-name": "PurchaseHistoryV3",
                  },
                },
                {
                  loginUrlSubstring: "/account/login",
                  isBlockedUrl,
                  preferTabProxy: preferTab,
                  preferredTabId: activeAutoTab?.id ?? null,
                  signal,
                }
              ),
            { label: `Walmart (PurchaseHistoryV3 p${v3Pages})`, maxRetries: 2, baseDelayMs: 600, onProgress, signal }
          );
          if (!v3Resp?.ok || this._isLoginOrBlockedUrl(v3Resp.url)) {
            const cls = classifyHttpStatus(v3Resp?.status ?? 0);
            const warnMsg = `Walmart: stopped paginating at cursor page ${v3Pages} (HTTP ${v3Resp?.status ?? 0}, ${cls}); older orders may be missing.`;
            this.lastFetchWarnings.push(warnMsg);
            onProgress?.(warnMsg);
            v3Failed = true;
            break;
          }
          const v3Data = await v3Resp.json().catch(() => null);
          const v3Errors = Array.isArray(v3Data?.errors) ? v3Data.errors : [];
          const v3Orders = this._extractOrdersFromData(v3Data);
          if (v3Errors.length > 0 && v3Orders.length === 0) {
            const errMsg = redactDiagMessage(v3Errors[0]?.message || "GraphQL error");
            const warnMsg = `Walmart: PurchaseHistoryV3 GraphQL error on page ${v3Pages} (${errMsg}); falling back to /orders?page= pagination.`;
            this.lastFetchWarnings.push(warnMsg);
            onProgress?.(warnMsg);
            v3Failed = true;
            break;
          }
          if (v3Orders.length === 0) break;
          const added = addRawOrders(v3Orders);
          if (added === 0) break;
          nextCursor = this._extractNextPageCursor(v3Data);
          const dated = v3Orders
            .map((o) => parseWalmartOrderDate(o.orderDate || o.purchaseDate || o.orderedDate || o.createdDate))
            .filter((d) => d instanceof Date && !isNaN(d.getTime()));
          if (dated.length > 0 && dated.every((d) => d < cutoff)) break;
        }
        if (v3Failed && rawOrders.length < orderLimit) {
          const preferTab = Boolean(activeAutoTab?.id || (await this._queryWalmartTabs()).length > 0);
          let consecutiveEmptyOrDup = 0;
          for (let page = 2; page <= maxPages && rawOrders.length < orderLimit; page++) {
            throwIfAborted(signal);
            const pageResp = await this._fetchWithTabProxy(
              `${this.baseUrl}/orders?page=${page}`,
              { headers: { Accept: "application/json, text/html" } },
              {
                loginUrlSubstring: "/account/login",
                isBlockedUrl,
                validateResponse: validateOrdersResp,
                preferTabProxy: preferTab,
                preferredTabId: activeAutoTab?.id ?? null,
                signal,
              }
            );
            if (!pageResp?.ok || this._isLoginOrBlockedUrl(pageResp.url)) break;
            const ct = pageResp.headers?.get?.("content-type") || "";
            const pageOrders = ct.includes("application/json")
              ? this._extractOrdersFromData(await pageResp.json().catch(() => null))
              : this._inspectOrdersHtml(await pageResp.text()).orders;
            if (pageOrders.length === 0) break;
            const added = addRawOrders(pageOrders);
            if (added === 0) {
              consecutiveEmptyOrDup += 1;
              if (consecutiveEmptyOrDup >= 2) break;
            } else {
              consecutiveEmptyOrDup = 0;
            }
            const dated = pageOrders
              .map((o) => parseWalmartOrderDate(o.orderDate || o.purchaseDate || o.orderedDate || o.createdDate))
              .filter((d) => d instanceof Date && !isNaN(d.getTime()));
            if (dated.length > 0 && dated.every((d) => d < cutoff)) break;
          }
        }
        if (v3Pages >= maxV3Pages && nextCursor) {
          const capWarn = `Walmart: reached ${maxV3Pages}-page pagination cap (${rawOrders.length} orders loaded); older orders may exist.`;
          this.lastFetchWarnings.push(capWarn);
          onProgress?.(capWarn);
        } else if (v3Pages > 0) {
          onProgress?.(`Walmart (PurchaseHistoryV3): scanned ${v3Pages} cursor page(s), total=${rawOrders.length} order(s).`);
        }
      }

      if (rawOrders.length >= orderLimit) {
        const limitWarn = `Walmart: reached ${orderLimit}-order fetch cap; older orders may exist.`;
        this.lastFetchWarnings.push(limitWarn);
        onProgress?.(limitWarn);
      }

      for (const o of rawOrders) {
        const rawLines = o.items || o.orderLines || o.lineItems || o.orderItems || o.groups?.flatMap?.(g => g.items || []) || [];
        const items = rawLines.map(li => {
          const relUrl = li.productUrl || li.canonicalUrl || li.productInfo?.canonicalUrl;
          const qty = Math.max(1, Number(li.quantity ?? li.qty) || 1);
          const directUnit = parseMoney(li.unitPrice ?? li.price, null);
          const rawLineTotal = parseMoney(li.linePrice ?? li.priceInfo?.linePrice?.value ?? li.totalPrice, null);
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

        const signedTotal = parseMoney(
          o.totalAmount ??
            o.orderTotal ??
            o.grandTotal ??
            o.priceDetails?.grandTotal?.value ??
            o.priceDetails?.orderTotal?.value ??
            o.priceDetails?.total?.value ??
            o.totals?.grandTotal ??
            o.totals?.orderTotal ??
            o.summary?.grandTotal ??
            o.total,
          0
        );
        const totalAmount = Math.abs(signedTotal);
        const rawPayments = Array.isArray(o.paymentMethods)
          ? o.paymentMethods
          : Array.isArray(o.payments)
            ? o.payments
            : [];
        const isGiftPm = (pm) =>
          /gift|ebt|reward|wallet|cash/i.test(String(pm?.paymentType || pm?.cardType || pm?.type || ""));
        const cardPm = rawPayments.find((pm) => pm && !isGiftPm(pm)) || null;
        const pmLast4Raw = String(
          cardPm?.lastFour || cardPm?.last4 || cardPm?.accountNumber || cardPm?.maskedAccountNumber || ""
        ).replace(/\D/g, "");
        const paymentMethod =
          pmLast4Raw.length >= 4
            ? {
                cardBrand: String(cardPm?.cardType || cardPm?.brand || cardPm?.paymentType || "Card"),
                last4: pmLast4Raw.slice(-4),
              }
            : null;
        const giftCardPmSum = rawPayments
          .filter((pm) => pm && isGiftPm(pm))
          .reduce((acc, pm) => acc + Math.abs(parseMoney(pm?.amount ?? pm?.amountCharged, 0) || 0), 0);
        const giftCardAmount = parseMoney(
          o.giftCardAmount ??
            o.priceDetails?.giftCard?.value ??
            o.priceDetails?.giftCardTotal?.value ??
            (giftCardPmSum > 0 ? giftCardPmSum : null),
          null
        );
        const explicitCardAmt = parseMoney(o.creditCardAmount ?? o.netChargedAmount, null);
        const netChargedAmount =
          explicitCardAmt !== null && explicitCardAmt < totalAmount - 0.01
            ? explicitCardAmt
            : giftCardAmount && totalAmount > giftCardAmount
              ? Math.round((totalAmount - giftCardAmount) * 100) / 100
              : null;

        const explicitRefund = parseMoney(
          o.refundAmount ??
            o.priceDetails?.refundTotal?.value ??
            o.priceDetails?.refundedTotal?.value ??
            o.totals?.refundAmount,
          null
        );
        const isRefundStatus =
          signedTotal < 0 || /refund|return/i.test(String(o.orderStatus || o.status || ""));
        const refundAmount =
          signedTotal < 0
            ? Math.abs(signedTotal)
            : explicitRefund !== null && explicitRefund > 0
              ? explicitRefund
              : isRefundStatus && totalAmount > 0
                ? totalAmount
                : null;
        const isPureRefund = signedTotal < 0 || (isRefundStatus && !(signedTotal > 0));

        const orderDate = parseWalmartOrderDate(
          o.orderDate ||
            o.orderDateString ||
            o.orderedDate ||
            o.orderPlacedDate ||
            o.purchaseDate ||
            o.transactionDate ||
            o.createdDate ||
            o.displayDate ||
            null
        );
        const orderId = String(o.orderId || o.displayId || o.purchaseOrderId || o.receiptId || o.id || Date.now());

        receipts.push(new NormalizedReceipt({
          sourcePlatform: "walmart",
          merchantName: "Walmart",
          orderId,
          orderDate,
          totalAmount: signedTotal < 0 ? null : totalAmount,
          subtotal: parseMoney(
            o.subtotal ?? o.priceDetails?.subTotal?.value ?? o.totals?.subtotal ?? o.summary?.subtotal,
            null
          ),
          tax: parseMoney(
            o.taxAmount ?? o.priceDetails?.taxTotal?.value ?? o.totals?.tax ?? o.summary?.tax,
            undefined
          ),
          shipping: parseMoney(
            o.shippingAmount ??
              o.priceDetails?.shipping?.value ??
              o.priceDetails?.deliveryFee?.value ??
              o.totals?.shipping,
            undefined
          ),
          tip: parseMoney(o.tipAmount ?? o.driverTip ?? o.priceDetails?.driverTip?.value, null),
          giftCardAmount,
          netChargedAmount,
          refundAmount,
          paymentMethod,
          lineItems: items,
          status: isPureRefund ? "REFUND" : "COMPLETED",
          rawRef: `${this.baseUrl}/orders/${orderId}`,
        }));
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      logDiag("walmartConnector.fetchRecent", e);
      onProgress?.(`Walmart: non-fatal error — ${redactDiagMessage(e?.message || e)}`);
      console.warn("Walmart ingestion non-fatal error:", e);
    } finally {
      await this.cleanupAutoProxyTab();
    }

    const undated = receipts.filter(r => !r.orderDate).length;
    const inWindow = receipts.filter(r => r.orderDate && r.orderDate >= cutoff);
    if (undated > 0) {
      onProgress?.(`Walmart: skipped ${undated} order(s) without a readable date.`);
    }
    if (receipts.length > 0 && inWindow.length !== receipts.length) {
      onProgress?.(`Walmart: ${inWindow.length} of ${receipts.length} parsed order(s) fall within lookback.`);
    }
    return inWindow;
  }
}
