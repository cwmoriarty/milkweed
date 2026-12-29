/**
 * Target & Target Circle Connector.
 * Ingests Target.com online orders, Drive Up / Order Pickup, Same-Day Shipt deliveries,
 * gift card / Target Circle reward split tenders, and in-store Target Circle register receipts
 * via Target's live `post_orders/v1` (and `post_orders_core/v1` / `guest_order_aggregations/v1`) APIs.
 */

import { BaseConnector } from "./baseConnector.js";
import { NormalizedReceipt, NormalizedItem, parseValidDate } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted, fetchWithTimeout } from "../utils/diag.js";
import { retryWithBackoff } from "../utils/resilience.js";
import {
  normalizeAccountEmail,
  findEmailInText,
  extractEmailFromJwt,
  cacheConnectorEmail,
  getCachedConnectorEmail,
  cacheConnectorLabel,
  getCachedConnectorLabel,
} from "../utils/accountEmail.js";

const TARGET_API_BASE = "https://api.target.com";
const DEFAULT_TARGET_API_KEY = "ff457966e64d5e877fdbad070f276d18ecec4a01";
const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const HTML_ENTITIES = {
  "&amp;": "&",
  "&#38;": "&",
  "&#x26;": "&",
  "&quot;": '"',
  "&#34;": '"',
  "&apos;": "'",
  "&#39;": "'",
  "&#x27;": "'",
  "&lt;": "<",
  "&gt;": ">",
  "&nbsp;": " ",
  "&#8482;": "™",
  "&trade;": "™",
  "&#174;": "®",
  "&reg;": "®",
};

function decodeHtmlEntities(str) {
  const raw = String(str || "").trim();
  if (!raw || !raw.includes("&")) return raw;
  return raw
    .replace(/&(?:#38|#x26|amp|#34|quot|#39|#x27|apos|lt|gt|nbsp|#8482|trade|#174|reg);/gi, (m) => {
      const lower = m.toLowerCase();
      return HTML_ENTITIES[lower] ?? m;
    })
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 32 && n <= 126 ? String.fromCharCode(n) : _;
    });
}

function parseMoney(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "object") {
    if (value.amount !== undefined) return parseMoney(value.amount, fallback);
    if (value.value !== undefined) return parseMoney(value.value, fallback);
  }
  const cleaned = String(value).replace(/[^0-9.-]/g, "");
  if (!cleaned) return fallback;
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : fallback;
}

function decodeJwtPayload(token) {
  const raw = String(token || "").trim();
  if (!JWT_RE.test(raw)) return null;
  try {
    const b64 = raw.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    if (typeof atob === "function") {
      return JSON.parse(atob(padded));
    }
    if (typeof Buffer !== "undefined") {
      return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    }
  } catch (e) {
    logDiag("targetConnector.decodeJwt", e);
  }
  return null;
}

function extractApiKeyFromHtml(html) {
  const txt = String(html || "");
  if (!txt) return null;
  const m =
    txt.match(/apiPlatform\\?":\{[\s\S]{0,6000}?\\?"apiKey\\?":\\?"([a-fA-F0-9]{32,64})\\?"/) ||
    txt.match(/\\?"apiKey\\?":\\?"([a-fA-F0-9]{32,64})\\?"/);
  return m && m[1] ? m[1] : null;
}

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
        "target t-",
        "shipt",
      ],
      requiredOrigins: [
        "https://www.target.com/*",
        "https://api.target.com/*",
        "https://gsp.target.com/*",
      ],
      supportsReverseLookup: true,
    });
    this.baseUrl = "https://www.target.com";
    this._cachedApiKey = null;
    this._refreshedApiKeyFromWeb = false;
    this._profileEndpointUnavailable = false;
    this.preferTabProxy = false;
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
    this._autoTabGen = 0;
  }

  /**
   * Inspect `.target.com` / `gsp.target.com` / `api.target.com` cookies, filtering out
   * anonymous guest JWTs (`sut === "G"` / `subjectType === "G"`) while recognizing both
   * active member JWTs (`sut === "P" | "R"`) and refreshable member sessions.
   */
  async _inspectTargetAuthCookies() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) {
      return { hasMemberCookie: false, hasRefreshableSession: false, accessToken: null };
    }

    const filters = [
      { domain: "target.com" },
      { url: "https://www.target.com/" },
      { url: "https://api.target.com/" },
      { url: "https://gsp.target.com/" },
    ];
    let accessToken = null;
    let hasMemberCookie = false;
    let hasRefreshableSession = false;
    let hasActiveGuestJwt = false;
    let email = null;

    for (const filter of filters) {
      try {
        const cookies = await browserAPI.cookies.getAll(filter);
        for (const c of cookies || []) {
          const name = String(c?.name || "").trim();
          const val = String(c?.value || "").trim();
          if (!name || val.length < 4) continue;
          if (typeof c?.expirationDate === "number" && c.expirationDate * 1000 < Date.now() - 30_000) {
            continue;
          }

          // Target member profile cookies (`SECTOK`, `guestLogonId`, `loyaltyid`) only exist for signed-in sessions
          const isMemberProfileCookie =
            (name === "SECTOK" && val.length >= 8) ||
            (name === "guestLogonId" && (val.includes("@") || val.includes("%40"))) ||
            (name === "loyaltyid" && val.length >= 6);
          if (isMemberProfileCookie) {
            hasRefreshableSession = true;
            if (name === "guestLogonId" && !email) {
              email = normalizeAccountEmail(val);
            }
            continue;
          }

          if (val.length < 12) continue;

          const isAuthCookieName =
            name === "idToken" ||
            name === "id_token" ||
            name === "accessToken" ||
            name === "sapphire_access_token" ||
            name === "refreshToken" ||
            name === "refresh_token" ||
            name.endsWith("-idToken") ||
            name.endsWith("-accessToken") ||
            name.endsWith("-refreshToken") ||
            name.includes("oauth") ||
            name.includes("auth_session");

          if (!isAuthCookieName) {
            if (!email) {
              email = extractEmailFromJwt(val) || findEmailInText(val);
            }
            continue;
          }

          const jwt = decodeJwtPayload(val);
          if (jwt) {
            const sut = String(jwt.sut ?? jwt.subjectType ?? "").toUpperCase();
            const isExpired =
              typeof jwt.exp === "number" && jwt.exp * 1000 < Date.now() - 30_000;
            if (sut === "G") {
              if (!isExpired) hasActiveGuestJwt = true;
              continue; // Anonymous Target Guest token (not signed in)
            }
            if (isExpired) {
              // Short-lived member idToken/accessToken expired; Target's /orders AUTH_INIT
              // refreshes it automatically via gsp.target.com refresh_token cookie.
              hasRefreshableSession = true;
              continue;
            }
            hasMemberCookie = true;
            if (!email) {
              email = extractEmailFromJwt(val);
            }
            if (!accessToken && (name.includes("accessToken") || name === "idToken" || name === "id_token")) {
              accessToken = val;
            }
          } else {
            hasMemberCookie = true;
            if (!accessToken && (name === "accessToken" || name === "sapphire_access_token")) {
              accessToken = val;
            }
          }
        }
        if (hasMemberCookie) break;
      } catch (e) {
        logDiag("targetConnector.inspectCookies", e);
      }
    }

    if (hasActiveGuestJwt && !hasMemberCookie) {
      hasRefreshableSession = false;
    }

    return { hasMemberCookie, hasRefreshableSession, accessToken, email };
  }

  async _queryTargetTabs() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query) return [];
    try {
      const tabs = await browserAPI.tabs.query({ url: this.requiredOrigins });
      return (tabs || [])
        .filter((t) => {
          if (!t?.id) return false;
          const u = String(t.url || "");
          if (/\/login\b|gsp\.target\.com/i.test(u)) return false;
          if (!u) return true;
          return /^https:\/\/www\.target\.com(?:\/|$)/i.test(u);
        })
        .sort((a, b) => {
          const aOrders = String(a.url || "").includes("/orders") ? 0 : 1;
          const bOrders = String(b.url || "").includes("/orders") ? 0 : 1;
          return aOrders - bOrders;
        });
    } catch (e) {
      logDiag("targetConnector.queryTabs", e);
      return [];
    }
  }

  async _ensureAutoProxyTab() {
    if (this._autoProxyTabPromise) return this._autoProxyTabPromise;
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.create) return null;

    const myGen = this._autoTabGen;
    this._autoProxyTabPromise = (async () => {
      const { hasMemberCookie, hasRefreshableSession } = await this._inspectTargetAuthCookies();
      if ((!hasMemberCookie && !hasRefreshableSession) || myGen !== this._autoTabGen) return null;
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
              logDiag("targetConnector.pollAutoTab", e);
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
        logDiag("targetConnector.createAutoTab", e);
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
        logDiag("targetConnector.removeAutoTab", e);
      }
    }
  }

  async _syncApiKeyFromTab(tabId) {
    if (!tabId) return null;
    try {
      const res = await this._sendTabMessageWithEnsure(
        tabId,
        { type: "TARGET_SESSION_SYNC" },
        "src/content/retailerProxy.js"
      );
      if (res?.ok && typeof res.apiKey === "string" && res.apiKey.length >= 24) {
        this._cachedApiKey = res.apiKey;
        return res.apiKey;
      }
    } catch (e) {
      logDiag("targetConnector.syncApiKeyFromTab", e);
    }
    return null;
  }

  async _resolveApiKey({ tabs = null, allowWebRefresh = false } = {}) {
    if (this._cachedApiKey && !allowWebRefresh) return this._cachedApiKey;

    const candidateTabs = tabs || (await this._queryTargetTabs());
    for (const tab of candidateTabs) {
      const tabKey = await this._syncApiKeyFromTab(tab.id);
      if (tabKey) return tabKey;
    }

    if (allowWebRefresh && !this._refreshedApiKeyFromWeb) {
      this._refreshedApiKeyFromWeb = true;
      try {
        const resp = await fetchWithTimeout(
          `${this.baseUrl}/orders`,
          { credentials: "include", headers: { Accept: "text/html" } },
          12_000
        );
        if (resp?.ok && typeof resp.text === "function") {
          const extracted = extractApiKeyFromHtml(await resp.text());
          if (extracted) {
            this._cachedApiKey = extracted;
            return extracted;
          }
        }
      } catch (e) {
        logDiag("targetConnector.refreshApiKeyHtml", e);
      }
    }

    return this._cachedApiKey || DEFAULT_TARGET_API_KEY;
  }

  _isLoginRedirect(urlStr) {
    return /\/login\b|gsp\.target\.com.*login/i.test(String(urlStr || ""));
  }

  async _tryTargetTabProxy(url, baseHeaders = {}, { allowAutoTab = false, signal = null } = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage) return null;

    const tryTabs = async (tabList) => {
      let lastFail = null;
      for (const tab of tabList) {
        throwIfAborted(signal);
        if (!tab?.id) continue;
        if (!this._cachedApiKey) {
          await this._syncApiKeyFromTab(tab.id);
        }
        const headers = {
          ...baseHeaders,
          "x-api-key": this._cachedApiKey || baseHeaders["x-api-key"] || DEFAULT_TARGET_API_KEY,
        };
        try {
          let proxyRes = await this._sendTabMessageWithEnsure(
            tab.id,
            {
              type: "RETAILER_FETCH_PROXY",
              url,
              method: "GET",
              credentials: "include",
              headers,
            },
            "src/content/retailerProxy.js",
            { signal }
          );
          // If Target's page AUTH_INIT (`gsp.target.com` refresh_token exchange) is still finishing
          // when the helper tab first completes load, wait briefly and retry once.
          if (
            proxyRes &&
            !proxyRes.ok &&
            (proxyRes.status === 401 || proxyRes.status === 403) &&
            !this._isLoginRedirect(proxyRes.url)
          ) {
            await new Promise((r) => setTimeout(r, 850));
            throwIfAborted(signal);
            await this._syncApiKeyFromTab(tab.id);
            headers["x-api-key"] = this._cachedApiKey || headers["x-api-key"] || DEFAULT_TARGET_API_KEY;
            proxyRes = await this._sendTabMessageWithEnsure(
              tab.id,
              {
                type: "RETAILER_FETCH_PROXY",
                url,
                method: "GET",
                credentials: "include",
                headers,
              },
              "src/content/retailerProxy.js",
              { signal }
            );
          }
          if (proxyRes?.ok && !this._isLoginRedirect(proxyRes.url) && typeof proxyRes.text === "string") {
            let parsed = null;
            try {
              parsed = JSON.parse(proxyRes.text);
            } catch (e) {
              logDiag("targetConnector.proxyJsonParse", e);
            }
            if (parsed && typeof parsed === "object") {
              this.preferTabProxy = true;
              return { ok: true, status: proxyRes.status || 200, url: proxyRes.url || url, data: parsed, via: "tabProxy" };
            }
          } else if (proxyRes && typeof proxyRes.status === "number") {
            const failObj = {
              ok: false,
              status: proxyRes.status,
              url: proxyRes.url || url,
              data: null,
              via: "tabProxy",
              ...(proxyRes.retryAfter ? { retryAfter: proxyRes.retryAfter } : {}),
            };
            if (proxyRes.status === 429 || (proxyRes.status >= 500 && proxyRes.status < 600)) {
              return failObj;
            }
            lastFail = failObj;
          }
        } catch (e) {
          if (e?.name === "AbortError") throw e;
          logDiag("targetConnector.tabProxy", e);
        }
      }
      return lastFail;
    };

    const existingTabs = await this._queryTargetTabs();
    const fromExisting = existingTabs.length > 0 ? await tryTabs(existingTabs) : null;
    if (fromExisting?.ok) return fromExisting;
    if (fromExisting && (fromExisting.status === 429 || (fromExisting.status >= 500 && fromExisting.status < 600))) {
      return fromExisting;
    }

    if (allowAutoTab) {
      const autoTab = await this._ensureAutoProxyTab();
      if (autoTab?.id && !existingTabs.some((t) => t.id === autoTab.id)) {
        const fromAuto = await tryTabs([autoTab]);
        if (fromAuto?.ok) return fromAuto;
        if (fromAuto) return fromAuto;
      }
    }
    return fromExisting || null;
  }

  async _fetchTargetApiJsonOnce(url, { allowAutoTab = false, signal = null } = {}) {
    throwIfAborted(signal);
    const apiKey = await this._resolveApiKey();
    const headers = {
      Accept: "application/json",
      "x-api-key": apiKey,
    };

    let proxiedFirst = null;
    if (this.preferTabProxy) {
      proxiedFirst = await this._tryTargetTabProxy(url, headers, { allowAutoTab, signal });
      if (proxiedFirst?.ok) return proxiedFirst;
      if (proxiedFirst && (proxiedFirst.status === 429 || (proxiedFirst.status >= 500 && proxiedFirst.status < 600))) {
        return proxiedFirst;
      }
    }

    let directStatus = 0;
    let directRetryAfter = null;
    try {
      const resp = await fetchWithTimeout(
        url,
        { credentials: "include", headers, ...(signal ? { signal } : {}) },
        20_000
      );
      directStatus = resp?.status || 0;
      directRetryAfter = resp?.headers?.get?.("retry-after") || null;
      if (resp?.ok && !this._isLoginRedirect(resp.url)) {
        let data = null;
        if (typeof resp.json === "function") {
          data = await resp.json().catch((e) => {
            logDiag("targetConnector.directJson", e);
            return null;
          });
        } else if (typeof resp.text === "function") {
          const txt = await resp.text();
          data = txt ? JSON.parse(txt) : null;
        }
        if (data && typeof data === "object") {
          return { ok: true, status: resp.status || 200, url: resp.url || url, data };
        }
      } else if (directStatus === 429 || (directStatus >= 500 && directStatus < 600)) {
        return {
          ok: false,
          status: directStatus,
          url: resp?.url || url,
          data: null,
          ...(directRetryAfter ? { retryAfter: directRetryAfter } : {}),
        };
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      logDiag("targetConnector.directFetch", e);
    }

    if ((directStatus === 401 || directStatus === 403) && !this._refreshedApiKeyFromWeb) {
      const refreshedKey = await this._resolveApiKey({ allowWebRefresh: true });
      if (refreshedKey && refreshedKey !== headers["x-api-key"]) {
        headers["x-api-key"] = refreshedKey;
        try {
          const retryResp = await fetchWithTimeout(
            url,
            { credentials: "include", headers, ...(signal ? { signal } : {}) },
            20_000
          );
          if (retryResp?.ok && !this._isLoginRedirect(retryResp.url) && typeof retryResp.json === "function") {
            const retryData = await retryResp.json().catch(() => null);
            if (retryData && typeof retryData === "object") {
              return { ok: true, status: retryResp.status || 200, url: retryResp.url || url, data: retryData };
            }
          }
        } catch (e) {
          if (signal?.aborted || e?.name === "AbortError") throw e;
          logDiag("targetConnector.retryDirectFetch", e);
        }
      }
    }

    if (!this.preferTabProxy) {
      const proxied = await this._tryTargetTabProxy(url, headers, { allowAutoTab, signal });
      if (proxied?.ok) return proxied;
      if (proxied?.via === "tabProxy") return proxied;
    }

    if (proxiedFirst?.via === "tabProxy") return proxiedFirst;
    return {
      ok: false,
      status: directStatus,
      url,
      data: null,
      ...(directRetryAfter ? { retryAfter: directRetryAfter } : {}),
    };
  }

  async _fetchTargetApiJson(url, { allowAutoTab = false, signal = null } = {}) {
    return retryWithBackoff(
      () => this._fetchTargetApiJsonOnce(url, { allowAutoTab, signal }),
      { label: "Target API", maxRetries: 2, baseDelayMs: 500, signal }
    );
  }

  async _fetchTargetProfileEmail({ allowAutoTab = false, signal = null } = {}) {
    if (this._profileEndpointUnavailable) return null;
    try {
      const apiKey = await this._resolveApiKey();
      const res = await this._fetchTargetApiJson(
        `${TARGET_API_BASE}/guest_profile/v1/profile?key=${encodeURIComponent(apiKey)}`,
        { allowAutoTab, signal }
      );
      if (res && Number(res.status) === 404) {
        this._profileEndpointUnavailable = true;
        return null;
      }
      const d = res?.data;
      const candidates = [
        d?.email,
        d?.email_address,
        d?.email_addresses?.[0]?.email_address,
        d?.email_addresses?.[0]?.email,
        d?.profile?.email,
        d?.profile?.email_address,
        d?.profile?.email_addresses?.[0]?.email_address,
        d?.guest_profile?.email,
        d?.guest_profile?.email_address,
        d?.account?.email,
        d?.contact?.email,
      ];
      for (const cand of candidates) {
        const norm = normalizeAccountEmail(cand);
        if (norm) return norm;
      }
      if (d && typeof d === "object") {
        const fallback = findEmailInText(JSON.stringify(d));
        if (fallback) return fallback;
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      logDiag("targetConnector.fetchProfileEmail", e);
    }
    return null;
  }

  _extractEmailFromOrderPayload(obj) {
    if (!obj || typeof obj !== "object") return null;
    const addrList = (Array.isArray(obj.addresses)
      ? obj.addresses
      : obj.addresses && typeof obj.addresses === "object"
        ? [obj.addresses]
        : []
    ).filter((a) => {
      if (!a || typeof a !== "object") return false;
      const types = Array.isArray(a.types) ? a.types : a.address_type ? [a.address_type] : a.type ? [a.type] : [];
      if (types.some((t) => /ship|recipient|delivery|store|pickup|warehouse|location/i.test(String(t || "")))) {
        return false;
      }
      return true;
    });
    const candidates = [
      obj.guest_email,
      obj.customer_email,
      obj.email,
      obj.email_address,
      obj.guest?.email,
      obj.guest?.email_address,
      obj.billing_address?.email,
      ...addrList.flatMap((a) => [a?.email, a?.email_address]),
      obj.payment_summary?.email,
      obj.order_information?.[0]?.guest_email,
    ];
    for (const c of candidates) {
      const norm = normalizeAccountEmail(c);
      if (norm) return norm;
    }
    return null;
  }

  _extractNameFromOrderPayload(obj) {
    if (!obj || typeof obj !== "object") return null;
    const addrList = (Array.isArray(obj.addresses)
      ? obj.addresses
      : obj.addresses && typeof obj.addresses === "object"
        ? [obj.addresses]
        : []
    ).filter((a) => {
      if (!a || typeof a !== "object") return false;
      const types = Array.isArray(a.types) ? a.types : a.address_type ? [a.address_type] : a.type ? [a.type] : [];
      if (types.some((t) => /ship|recipient|delivery|store|pickup|warehouse|location/i.test(String(t || "")))) {
        return false;
      }
      if (a.store_id || a.location_id) return false;
      const fn = String(a.first_name || a.firstName || "").trim();
      if (fn && a.city && fn.toLowerCase() === String(a.city).trim().toLowerCase()) return false;
      return true;
    });
    const addrFirst =
      addrList.map((a) => a?.first_name || a?.firstName || "").find((v) => String(v || "").trim().length >= 2) || "";
    const first =
      obj.guest?.first_name ||
      obj.guest?.firstName ||
      obj.billing_address?.first_name ||
      obj.billing_address?.firstName ||
      addrFirst ||
      obj.first_name ||
      obj.firstName ||
      "";
    const clean = String(first || "").replace(/\s+/g, " ").trim();
    return clean.length >= 2 && clean.length <= 32 ? clean : null;
  }

  async checkAuthStatus({ allowEmailTabLookup = false } = {}) {
    try {
      const { hasMemberCookie, hasRefreshableSession, email: cookieEmail } =
        await this._inspectTargetAuthCookies();
      if (hasMemberCookie || hasRefreshableSession) {
        let email = cookieEmail || (await getCachedConnectorEmail(this.id));
        const probeUrl = `${TARGET_API_BASE}/post_orders/v1/orders/history?page_number=1&page_size=1&order_purchase_type=ONLINE`;
        let probe = null;
        try {
          probe = await this._fetchTargetApiJson(probeUrl, { allowAutoTab: false });
        } catch (e) {
          logDiag("targetConnector.authProbe", e);
        }
        const probeStatus = Number(probe?.status || 0);
        const probeRevoked =
          !probe?.ok &&
          (probeStatus === 401 || probeStatus === 403 || this._isLoginRedirect(probe?.url)) &&
          (probe?.via === "tabProxy" || (!hasRefreshableSession && (await this._queryTargetTabs()).length > 0));
        if (probeRevoked) {
          await cacheConnectorEmail(this.id, null);
          await cacheConnectorLabel(this.id, null);
          return {
            authenticated: false,
            authStrength: "verified",
            reason: "Session expired — sign in to Target",
          };
        }
        if (!email) {
          email = await this._fetchTargetProfileEmail({ allowAutoTab: Boolean(allowEmailTabLookup) });
        }
        let accountLabel = email || (await getCachedConnectorLabel(this.id));
        if (!email && probe?.ok) {
          const firstOrder = (probe?.data?.orders || probe?.data?.order_summaries || [])[0];
          email =
            this._extractEmailFromOrderPayload(firstOrder) ||
            this._extractEmailFromOrderPayload(probe?.data);
          if (!email) {
            const firstName = this._extractNameFromOrderPayload(firstOrder);
            if (firstName) {
              accountLabel = firstName;
              await cacheConnectorLabel(this.id, firstName);
            }
          }
        }
        if (!email && allowEmailTabLookup && !probe?.ok) {
          const retryProbe = await this._fetchTargetApiJson(probeUrl, { allowAutoTab: true });
          const firstOrder = (retryProbe?.data?.orders || retryProbe?.data?.order_summaries || [])[0];
          email =
            this._extractEmailFromOrderPayload(firstOrder) ||
            this._extractEmailFromOrderPayload(retryProbe?.data);
          if (!email && !accountLabel) {
            const firstName = this._extractNameFromOrderPayload(firstOrder);
            if (firstName) {
              accountLabel = firstName;
              await cacheConnectorLabel(this.id, firstName);
            }
          }
        }
        if (email) {
          await cacheConnectorEmail(this.id, email);
          accountLabel = email;
        }
        const verified = Boolean(probe?.ok);
        return {
          authenticated: true,
          authStrength: verified ? "verified" : "cookie",
          ...(!verified ? { warning: "Cookie present (live check unavailable)" } : {}),
          email: email || undefined,
          userIdentifier: accountLabel || "Target Circle Session",
        };
      }

      const probeUrl = `${TARGET_API_BASE}/post_orders/v1/orders/history?page_number=1&page_size=1&order_purchase_type=ONLINE`;
      const probe = await this._fetchTargetApiJson(probeUrl, { allowAutoTab: false });
      const data = probe.data;
      const validOrdersPayload =
        probe.ok &&
        data &&
        !data.error &&
        (Array.isArray(data.orders) ||
          Array.isArray(data.order_summaries) ||
          typeof data.total_orders === "number");

      if (validOrdersPayload) {
        const firstOrder = (data.orders || data.order_summaries || [])[0];
        let apiEmail =
          this._extractEmailFromOrderPayload(firstOrder) || this._extractEmailFromOrderPayload(data);
        if (!apiEmail) {
          apiEmail = await this._fetchTargetProfileEmail({ allowAutoTab: Boolean(allowEmailTabLookup) });
        }
        const email = apiEmail || (await getCachedConnectorEmail(this.id));
        if (apiEmail) await cacheConnectorEmail(this.id, apiEmail);
        let accountLabel = email || (await getCachedConnectorLabel(this.id));
        if (!accountLabel) {
          const firstName = this._extractNameFromOrderPayload(firstOrder);
          if (firstName) {
            accountLabel = firstName;
            await cacheConnectorLabel(this.id, firstName);
          }
        }
        return {
          authenticated: true,
          email: email || undefined,
          userIdentifier: accountLabel || "Target Circle Session",
        };
      }
      await cacheConnectorEmail(this.id, null);
      await cacheConnectorLabel(this.id, null);
      return { authenticated: false };
    } catch (e) {
      logDiag("targetConnector.checkAuthStatus", e);
      return { authenticated: false };
    } finally {
      if (allowEmailTabLookup) {
        await this.cleanupAutoProxyTab();
      }
    }
  }

  _extractOrdersFromApiPayload(apiData) {
    if (!apiData || typeof apiData !== "object") return [];
    const list = [
      ...(Array.isArray(apiData.orders) ? apiData.orders : []),
      ...(Array.isArray(apiData.order_summaries) ? apiData.order_summaries : []),
      ...(Array.isArray(apiData.in_store_orders) ? apiData.in_store_orders : []),
      ...(Array.isArray(apiData.store_orders) ? apiData.store_orders : []),
      ...(Array.isArray(apiData.data?.orders) ? apiData.data.orders : []),
      ...(Array.isArray(apiData.data?.in_store_orders) ? apiData.data.in_store_orders : []),
    ];
    return list;
  }

  async _fetchPurchaseTypeStream({ purchaseType, maxPages, pageSize, cutoff, onProgress, signal, addReceipt }) {
    const endpointBases = [
      { path: "/post_orders/v1/orders/history", extraParams: "" },
      { path: "/post_orders_core/v1/orders/history", extraParams: "" },
      {
        path: "/guest_order_aggregations/v1/order_history",
        extraParams: "&pending_order=true&shipt_status=true",
      },
    ];
    const streamLabel = purchaseType === "STORE" ? "Target Circle in-store" : "online";
    const seenAcrossEndpoints = new Set();
    let anyCompletedCleanly = false;
    let lastStopReason = "";

    for (const endpoint of endpointBases) {
      let succeededOnEndpoint = false;
      let streamCompleted = false;
      let degradedMode = false;
      let stopReason = "max_pages";
      let pagesFetched = 0;
      let useAltPageParam = false;
      let cursor = null;
      const seenCursors = new Set();
      const seenInStream = new Set();

      for (let page = 1; page <= maxPages; page++) {
        throwIfAborted(signal);
        const pageParam = useAltPageParam ? `page=${page}` : `page_number=${page}`;
        const cursorParam = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
        const url =
          `${TARGET_API_BASE}${endpoint.path}?${pageParam}&page_size=${pageSize}` +
          `&order_purchase_type=${encodeURIComponent(purchaseType)}${cursorParam}${endpoint.extraParams}`;
        const res = await this._fetchTargetApiJson(url, { allowAutoTab: true, signal });
        if (!res.ok || !res.data) {
          stopReason = `HTTP ${res?.status ?? 0}`;
          if (succeededOnEndpoint && !streamCompleted) {
            // Endpoint failed before reaching cutoff; continue to fallback endpoints
            degradedMode = true;
          }
          break;
        }

        succeededOnEndpoint = true;
        pagesFetched = page;
        if (res.data?._degradedMode) degradedMode = true;
        const batch = this._extractOrdersFromApiPayload(res.data);
        if (batch.length === 0) {
          stopReason = "empty_page";
          streamCompleted = !degradedMode;
          break;
        }

        let datedOnPage = 0;
        let olderThanCutoffOnPage = 0;
        let newInStreamOnPage = 0;
        for (const rawOrder of batch) {
          const ordEmail = this._extractEmailFromOrderPayload(rawOrder);
          if (ordEmail) {
            cacheConnectorEmail(this.id, ordEmail).catch(() => {});
          } else if (purchaseType !== "STORE") {
            const ordName = this._extractNameFromOrderPayload(rawOrder);
            if (ordName) cacheConnectorLabel(this.id, ordName).catch(() => {});
          }
          const parsed = this._parseJsonOrder(rawOrder, purchaseType);
          if (!parsed) continue;
          if (!seenInStream.has(parsed.orderId)) {
            seenInStream.add(parsed.orderId);
            seenAcrossEndpoints.add(parsed.orderId);
            newInStreamOnPage += 1;
          }
          if (parsed.orderDate) {
            datedOnPage += 1;
            if (parsed.orderDate < cutoff) {
              olderThanCutoffOnPage += 1;
            }
          }
          addReceipt(parsed);
        }

        if (page % 5 === 0) {
          onProgress?.(`Target (${streamLabel}): loaded ${seenAcrossEndpoints.size} receipt(s) (page ${page})...`);
        }

        const reachedCutoff = datedOnPage > 0 && olderThanCutoffOnPage === datedOnPage;
        const totalPages = Number(
          res.data?.total_pages ?? res.data?.metadata?.total_pages ?? res.data?.pagination?.total_pages ?? 0
        );
        const nextCursor =
          res.data?.next_cursor ||
          res.data?.cursor ||
          res.data?.metadata?.next_cursor ||
          res.data?.pagination?.next_cursor ||
          res.data?.pagination?.cursor ||
          null;
        if (nextCursor && !seenCursors.has(String(nextCursor))) {
          seenCursors.add(String(nextCursor));
          cursor = String(nextCursor);
        } else {
          cursor = null;
        }

        if (reachedCutoff) {
          stopReason = "reached_cutoff";
          streamCompleted = true;
          break;
        }
        if (totalPages > 0 && page >= totalPages) {
          stopReason = `total_pages=${totalPages}`;
          streamCompleted = !degradedMode;
          break;
        }
        // Only break on duplicate-page loop when THIS stream repeated its own IDs.
        // Never break on `batch.length < pageSize`: Target's API caps/filters page batches
        // (e.g. returning 10 or 19 items when page_size=20) even when many more pages remain!
        if (page > 1 && newInStreamOnPage === 0) {
          // If page 2 repeated page 1 before reaching cutoff, probe `page=` once before giving up on this endpoint
          if (page === 2 && !useAltPageParam && !cursor) {
            useAltPageParam = true;
            const retryUrl =
              `${TARGET_API_BASE}${endpoint.path}?page=${page}&page_size=${pageSize}` +
              `&order_purchase_type=${encodeURIComponent(purchaseType)}${endpoint.extraParams}`;
            const altRes = await this._fetchTargetApiJson(retryUrl, { allowAutoTab: true, signal });
            const altBatch = altRes?.ok && altRes.data ? this._extractOrdersFromApiPayload(altRes.data) : [];
            let altNew = 0;
            for (const rawOrder of altBatch) {
              const parsed = this._parseJsonOrder(rawOrder, purchaseType);
              if (!parsed) continue;
              if (!seenInStream.has(parsed.orderId)) {
                seenInStream.add(parsed.orderId);
                seenAcrossEndpoints.add(parsed.orderId);
                altNew += 1;
              }
              addReceipt(parsed);
            }
            if (altNew > 0) continue;
          }
          stopReason = "repeated_page_ids";
          // Treat early duplicate-page repeat as degraded so fallback endpoints still run
          degradedMode = true;
          streamCompleted = false;
          break;
        }
      }

      lastStopReason = stopReason;
      if (succeededOnEndpoint) {
        onProgress?.(
          `Target (${streamLabel}): ${seenInStream.size} receipt(s) from ${endpoint.path} (${pagesFetched} page(s), ${stopReason}).`
        );
      } else {
        onProgress?.(
          `Target (${streamLabel}): ${endpoint.path} returned no orders (${stopReason}).`
        );
      }
      if (succeededOnEndpoint && streamCompleted && !degradedMode) {
        anyCompletedCleanly = true;
        break;
      }
    }

    if (!anyCompletedCleanly) {
      if (lastStopReason === "max_pages") {
        this.lastFetchWarnings.push(
          `Target (${streamLabel}): reached ${maxPages}-page cap (${seenAcrossEndpoints.size} receipt(s)); older receipts may be missing.`
        );
      } else if (
        seenAcrossEndpoints.size > 0 ||
        (lastStopReason && lastStopReason !== "empty_page" && !/^HTTP (0|401|403)$/.test(lastStopReason))
      ) {
        this.lastFetchWarnings.push(
          `Target (${streamLabel}): incomplete history (${lastStopReason || "degraded"}); some receipts may be missing.`
        );
      }
    }
  }

  async _enrichOrderDetailsIfNeeded(receipts, cutoff, signal) {
    const candidates = receipts.filter((r) => {
      if (!r || !r.orderId || (r.orderDate && r.orderDate < cutoff)) return false;
      const missingTotal = !(r.totalAmount > 0);
      const missingItems = r.lineItems.length === 0;
      const missingSplitPrices =
        r.lineItems.length > 1 && r.lineItems.some((it) => it.unitPrice === null);
      return missingTotal || missingItems || missingSplitPrices;
    });

    if (candidates.length === 0) return;

    // Prioritize orders missing totals or line items before orders that already have an invoice total
    candidates.sort((a, b) => {
      const aNoTot = !(a.totalAmount > 0) ? 0 : 1;
      const bNoTot = !(b.totalAmount > 0) ? 0 : 1;
      if (aNoTot !== bNoTot) return aNoTot - bNoTot;
      const aNoItems = a.lineItems.length === 0 ? 0 : 1;
      const bNoItems = b.lineItems.length === 0 ? 0 : 1;
      return aNoItems - bNoItems;
    });

    const enrichCap = candidates.length > 100 ? 250 : candidates.length > 40 ? 120 : 40;
    if (candidates.length > enrichCap) {
      this.lastFetchWarnings.push(
        `Target: detail enrichment capped at ${enrichCap} of ${candidates.length} order(s).`
      );
    }
    const toEnrich = candidates.slice(0, enrichCap);
    const concurrency = 5;
    for (let i = 0; i < toEnrich.length; i += concurrency) {
      throwIfAborted(signal);
      const slice = toEnrich.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (receipt) => {
          const isStore = String(receipt.rawRef || "").includes("/orders/stores/");
          const encodedId = encodeURIComponent(receipt.orderId);
          const detailUrls = isStore
            ? [`${TARGET_API_BASE}/post_orders/v1/orders/${encodedId}/store`]
            : [
                `${TARGET_API_BASE}/post_orders/v1/orders/${encodedId}`,
                `${TARGET_API_BASE}/guest_order_aggregations/v1/${encodedId}`,
              ];

          for (const url of detailUrls) {
            const res = await this._fetchTargetApiJson(url, { allowAutoTab: true, signal });
            if (!res.ok || !res.data) continue;
            const detailObj = res.data.order || res.data.data?.order || res.data;
            const detailId = String(
              detailObj?.order_number ||
                detailObj?.store_receipt_id ||
                detailObj?.receipt_id ||
                detailObj?.id ||
                ""
            ).trim();
            if (detailId && detailId !== receipt.orderId) continue;

            const enriched = this._parseJsonOrder(detailObj, isStore ? "STORE" : "ONLINE");
            if (!enriched) continue;

            if (enriched.totalAmount > 0) receipt.totalAmount = enriched.totalAmount;
            if (enriched.subtotal != null) receipt.subtotal = enriched.subtotal;
            if (enriched.tax != null) receipt.tax = enriched.tax;
            if (enriched.shipping != null) receipt.shipping = enriched.shipping;
            if (enriched.tip != null) receipt.tip = enriched.tip;
            if (enriched.giftCardAmount != null) receipt.giftCardAmount = enriched.giftCardAmount;
            if (enriched.netChargedAmount != null) receipt.netChargedAmount = enriched.netChargedAmount;
            if (enriched.paymentMethod) receipt.paymentMethod = enriched.paymentMethod;
            if (enriched.lineItems.length > 0) receipt.lineItems = enriched.lineItems;
            break;
          }
        })
      );
    }
  }

  async _scrapeOpenTargetTabs(signal) {
    const tabs = await this._queryTargetTabs();
    const out = [];
    for (const tab of tabs) {
      throwIfAborted(signal);
      try {
        const res = await this._sendTabMessageWithEnsure(
          tab.id,
          { type: "TARGET_DOM_SCRAPE" },
          "src/content/retailerProxy.js"
        );
        if (res?.ok && Array.isArray(res.orders)) {
          for (const raw of res.orders) {
            const parsed = this._parseJsonOrder(raw);
            if (parsed) out.push(parsed);
          }
        }
      } catch (e) {
        logDiag("targetConnector.domScrape", e);
      }
    }
    return out;
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    this.lastFetchWarnings = [];
    const receiptsById = new Map();
    const addReceipt = (r) => {
      if (!r || !r.orderId) return false;
      if (receiptsById.has(r.orderId)) return false;
      receiptsById.set(r.orderId, r);
      return true;
    };

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    const pageSize = 20;
    const maxPages =
      lookbackDays >= 3650 ? 250 : lookbackDays >= 1825 ? 150 : lookbackDays >= 1095 ? 100 : lookbackDays >= 365 ? 50 : lookbackDays >= 90 ? 15 : 12;

    try {
      const hasPerm = await this.hasPermissions();
      if (!hasPerm) {
        const msg = "Target: browser access is not granted yet. Open Settings to allow access.";
        this.lastFetchWarnings.push(msg);
        onProgress?.(msg);
        return [];
      }
      const [cookieAuth, openTabs] = await Promise.all([
        this._inspectTargetAuthCookies(),
        this._queryTargetTabs(),
      ]);
      onProgress?.(
        `Target: querying online & Target Circle in-store receipts (up to ${maxPages} page(s) each, permission=${hasPerm}, memberCookie=${Boolean(cookieAuth.hasMemberCookie)}, openTabs=${openTabs.length})...`
      );

      // 1. Online orders (`ONLINE`) + Target Circle in-store purchases (`STORE`)
      await this._fetchPurchaseTypeStream({
        purchaseType: "ONLINE",
        maxPages,
        pageSize,
        cutoff,
        onProgress,
        signal,
        addReceipt,
      });

      await this._fetchPurchaseTypeStream({
        purchaseType: "STORE",
        maxPages,
        pageSize,
        cutoff,
        onProgress,
        signal,
        addReceipt,
      });

      // 2. Active in-flight orders (`/post_orders/v1/orders/active`)
      throwIfAborted(signal);
      const activeRes = await this._fetchTargetApiJson(
        `${TARGET_API_BASE}/post_orders/v1/orders/active?page_number=1&page_size=10`,
        { allowAutoTab: receiptsById.size === 0, signal }
      );
      if (activeRes.ok && activeRes.data) {
        let activeAdded = 0;
        for (const rawActive of this._extractOrdersFromApiPayload(activeRes.data)) {
          const parsed = this._parseJsonOrder(rawActive, "ONLINE");
          if (parsed && addReceipt(parsed)) activeAdded += 1;
        }
        if (activeAdded > 0) {
          onProgress?.(`Target (active): added ${activeAdded} active order(s).`);
        }
      } else if (receiptsById.size === 0) {
        onProgress?.(`Target (active): HTTP ${activeRes?.status ?? 0}.`);
      }

      // 3. Enrich multi-item orders or missing totals from per-order detail endpoints
      if (receiptsById.size > 0) {
        await this._enrichOrderDetailsIfNeeded(
          Array.from(receiptsById.values()),
          cutoff,
          signal
        );
      }

      // 4. Fallback: scrape an open Target `/orders` tab or HTML payload if API streams returned 0
      if (receiptsById.size === 0) {
        const domOrders = await this._scrapeOpenTargetTabs(signal);
        for (const r of domOrders) addReceipt(r);
        onProgress?.(`Target (DOM fallback): extracted ${domOrders.length} order(s).`);
      }

      if (receiptsById.size === 0) {
        throwIfAborted(signal);
        const resp = await this._fetchWithTabProxy(
          `${this.baseUrl}/orders`,
          { headers: { Accept: "application/json, text/html" } },
          { loginUrlSubstring: "/login", signal }
        );
        if (resp?.ok && !this._isLoginRedirect(resp.url)) {
          const ct = resp.headers?.get?.("content-type") || "";
          if (ct.includes("application/json")) {
            const data = await resp.json();
            for (const o of this._extractOrdersFromApiPayload(data)) {
              const parsed = this._parseJsonOrder(o);
              if (parsed) addReceipt(parsed);
            }
          } else if (typeof resp.text === "function") {
            const htmlOrders = this._parseHtmlOrders(await resp.text());
            for (const r of htmlOrders) addReceipt(r);
          }
        }
      }

      if (receiptsById.size > 0 && !signal?.aborted) {
        const cachedEmail = await getCachedConnectorEmail(this.id);
        if (!cachedEmail) {
          const email = await this._fetchTargetProfileEmail({ allowAutoTab: false, signal });
          if (email) await cacheConnectorEmail(this.id, email);
        }
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      logDiag("targetConnector.fetchRecentReceipts", e);
      console.warn("Target orders ingestion non-fatal error:", e);
    } finally {
      await this.cleanupAutoProxyTab();
    }

    const all = Array.from(receiptsById.values());
    const undated = all.filter((r) => !r.orderDate).length;
    const inWindow = all.filter((r) => r.orderDate && r.orderDate >= cutoff);
    if (undated > 0) {
      onProgress?.(`Target: skipped ${undated} receipt(s) without a readable date.`);
    }
    if (all.length > 0) {
      onProgress?.(`Target: parsed=${all.length}, inWindow=${inWindow.length} (cutoff=${cutoff.toISOString().slice(0, 10)}).`);
    }
    return inWindow;
  }

  _collectOrderLines(o) {
    const collected = [];
    const seenLineIds = new Set();
    const pushLines = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const line of arr) {
        if (!line || typeof line !== "object") continue;
        const lineId = line.order_line_id || line.id || null;
        if (lineId && seenLineIds.has(lineId)) continue;
        if (lineId) seenLineIds.add(lineId);
        collected.push(line);
      }
    };

    pushLines(o.order_lines);
    if (Array.isArray(o.packages)) {
      for (const pkg of o.packages) {
        pushLines(pkg?.order_lines);
        pushLines(pkg?.items);
      }
    }
    pushLines(o.lines);
    pushLines(o.items);
    return collected;
  }

  _parseJsonOrder(o, defaultPurchaseType = "ONLINE") {
    if (!o || typeof o !== "object") return null;

    const isStore =
      Boolean(o.store_receipt_id || o.receipt_id) ||
      String(o.order_purchase_type || defaultPurchaseType || "").toUpperCase() === "STORE";

    const orderId = String(
      o.order_number ||
        o.store_receipt_id ||
        o.receipt_id ||
        o.order_information?.[0]?.order_number ||
        o.id ||
        ""
    ).trim();
    if (!orderId) return null;

    const rawLines = this._collectOrderLines(o);
    const activeLines = rawLines.filter((line) => {
      const statusKey = String(
        line.fulfillment_spec?.status?.key || line.status?.key || ""
      ).toUpperCase();
      return statusKey !== "STAT_CANCELED";
    });
    const linesToUse = activeLines.length > 0 ? activeLines : rawLines;

    const items = linesToUse.map((line) => {
      const itemObj = line.item && typeof line.item === "object" ? line.item : line;
      const qty =
        Number(
          line.fulfillment_spec?.status?.quantity ??
            line.quantity ??
            line.original_quantity ??
            1
        ) || 1;
      const rawLinePrice = parseMoney(line.price, null);
      const unitPrice = parseMoney(
        line.unit_price ??
          itemObj.unit_price ??
          itemObj.current_price ??
          (rawLinePrice != null ? Math.round((rawLinePrice / qty) * 100) / 100 : null) ??
          itemObj.list_price,
        null
      );
      const productId = itemObj.tcin || itemObj.dpci || line.tcin || line.dpci;
      const rawTitle =
        itemObj.description ||
        itemObj.product_description?.title ||
        (typeof itemObj.product_description === "string" ? itemObj.product_description : null) ||
        itemObj.title ||
        line.title ||
        line.product_description ||
        line.description ||
        "Target Item";
      const category =
        itemObj.merchandise_classification?.department_name ||
        itemObj.department ||
        line.department ||
        line.merchandise_type ||
        undefined;

      return new NormalizedItem({
        name: decodeHtmlEntities(rawTitle) || "Target Item",
        quantity: qty,
        unitPrice,
        itemUrl: productId ? `https://www.target.com/p/-/A-${productId}` : undefined,
        inferredCategory: category,
      });
    });

    const summary = o.summary || o.order_payment_snapshot || {};
    const signedTotal = parseMoney(
      summary.grand_total ?? o.total_amount ?? o.order_total ?? o.grand_total,
      0
    );
    const totalAmount = signedTotal < 0 ? Math.abs(signedTotal) : signedTotal;

    const rawPayments = Array.isArray(o.payment_transactions)
      ? o.payment_transactions
      : Array.isArray(o.payments)
      ? o.payments
      : Array.isArray(summary.payments)
      ? summary.payments
      : [];

    const isVoidOrPendingPayment = (p) => {
      const st = String(p?.status || p?.transaction_status || p?.payment_status || "").toUpperCase();
      return /VOID|CANCEL|DECLIN|FAIL|EXPIRED|REVERSAL|PENDING/i.test(st);
    };
    const isRefundPayment = (p) => {
      const txType = String(p?.transaction_type || p?.type || p?.payment_action || "").toUpperCase();
      const amt = parseMoney(p?.amount, null);
      return /REFUND|CREDIT_RETURN|RETURN/i.test(txType) || (amt !== null && amt < 0);
    };

    const settledPayments = rawPayments.filter((p) => p && !isVoidOrPendingPayment(p));
    const refundPayments = settledPayments.filter((p) => isRefundPayment(p));
    const payments = settledPayments.filter((p) => !isRefundPayment(p));

    const refundPaymentSum = Math.round(
      refundPayments.reduce((acc, p) => acc + Math.abs(parseMoney(p?.amount, 0) || 0), 0) * 100
    ) / 100;
    const explicitRefund = parseMoney(
      o.refund_amount ?? o.total_refund ?? summary.refund_amount ?? summary.total_refund,
      null
    );
    const returnedLinesSum = Math.round(
      rawLines
        .filter((line) => {
          const sk = String(line.fulfillment_spec?.status?.key || line.status?.key || "").toUpperCase();
          return /RETURN|REFUND/i.test(sk);
        })
        .reduce((acc, line) => {
          const lp = parseMoney(line.price ?? line.unit_price ?? line.item?.unit_price, 0) || 0;
          return acc + Math.abs(lp);
        }, 0) * 100
    ) / 100;
    const isRefundOrder =
      signedTotal < 0 || /RETURN|REFUND/i.test(String(o.order_status || o.status || ""));
    const refundAmount =
      signedTotal < 0
        ? Math.abs(signedTotal)
        : explicitRefund !== null && explicitRefund > 0
          ? explicitRefund
          : refundPaymentSum > 0
            ? refundPaymentSum
            : isRefundOrder && totalAmount > 0
              ? totalAmount
              : returnedLinesSum > 0
                ? returnedLinesSum
                : null;

    // Skip completely canceled $0 orders (unless it is a return/refund receipt)
    if (totalAmount <= 0 && !(refundAmount > 0) && activeLines.length === 0 && rawLines.length > 0) {
      return null;
    }

    if (items.length === 1 && items[0].unitPrice === null && totalAmount > 0) {
      const singleQty = Math.max(1, items[0].quantity || 1);
      const computedUnit = Math.round((totalAmount / singleQty) * 100) / 100;
      items[0].unitPrice = computedUnit;
      items[0].price = computedUnit;
    }

    const paymentLabel = (p) =>
      String(
        p?.guest_display_payment_type ||
          p?.card_type ||
          p?.payment_subtype ||
          p?.payment_sub_type ||
          p?.payment_type ||
          ""
      );

    const isGiftOrRewardTender = (p) =>
      /gift|circle\s*(?:reward|earning)|reward|merchandise\s*credit|store\s*credit|ebt/i.test(paymentLabel(p));
    const cardPayments = payments.filter((p) => p && !isGiftOrRewardTender(p));
    const cardPayment = cardPayments[0] || null;
    const giftCardPaymentSum = payments
      .filter((p) => p && isGiftOrRewardTender(p))
      .reduce((acc, p) => acc + (parseMoney(p?.amount, 0) || 0), 0);

    const rawCardNumber = String(
      cardPayment?.last4 || cardPayment?.card_number || cardPayment?.account_number || ""
    ).replace(/\D/g, "");
    const cardLast4 = rawCardNumber.length >= 4 ? rawCardNumber.slice(-4) : null;
    const cardBrand = cardPayment
      ? cardPayment.guest_display_payment_type || cardPayment.card_type || cardPayment.payment_subtype || "Card"
      : null;

    const giftCardAmount =
      parseMoney(
        o.gift_card_amount ??
          summary.gift_card_amount ??
          o.circle_rewards_applied ??
          (giftCardPaymentSum > 0 ? giftCardPaymentSum : null),
        null
      ) || null;

    const cardPaidAmounts = cardPayments
      .map((p) => parseMoney(p?.amount, null))
      .filter((a) => a !== null && a > 0);
    const cardPaidSum =
      cardPaidAmounts.length > 0
        ? Math.round(cardPaidAmounts.reduce((acc, a) => acc + a, 0) * 100) / 100
        : null;
    const shipments =
      cardPayments.length > 1
        ? cardPayments
            .map((p) => {
              const amt = parseMoney(p?.amount, null);
              if (!(amt > 0)) return null;
              const pNum = String(p?.last4 || p?.card_number || p?.account_number || "").replace(/\D/g, "");
              const pLast4 = pNum.length >= 4 ? pNum.slice(-4) : null;
              return {
                amount: amt,
                date: p?.transaction_date || p?.created_at || null,
                ...(pLast4 ? { last4: pLast4 } : {}),
              };
            })
            .filter(Boolean)
        : [];
    const netChargedAmount =
      o.net_amount != null
        ? parseMoney(o.net_amount, null)
        : cardPaidSum !== null && cardPaidSum > 0 && cardPaidSum < totalAmount - 0.01
        ? cardPaidSum
        : giftCardAmount && totalAmount > giftCardAmount
        ? Math.round((totalAmount - giftCardAmount) * 100) / 100
        : null;

    const tip = parseMoney(
      o.tip_amount ?? o.driver_tip ?? summary.tip_amount ?? summary.total_tip,
      null
    );

    const rawDate =
      o.placed_date ||
      o.order_date ||
      o.transaction_date ||
      o.invoice_date ||
      o.created_at ||
      null;

    const isPureRefund = signedTotal < 0 || (isRefundOrder && !(signedTotal > 0));
    return new NormalizedReceipt({
      sourcePlatform: "target",
      merchantName: "Target",
      orderId,
      orderDate: rawDate,
      totalAmount: signedTotal < 0 ? null : totalAmount,
      subtotal: parseMoney(summary.total_product_price ?? summary.subtotal ?? o.subtotal, null),
      tax: parseMoney(
        summary.total_tax ?? summary.total_taxes ?? summary.tax_amount ?? summary.taxes ?? o.tax_amount,
        null
      ),
      shipping: parseMoney(
        summary.total_shipping_charges ?? summary.shipping_amount ?? o.shipping_amount,
        null
      ),
      tip,
      giftCardAmount,
      netChargedAmount,
      refundAmount,
      paymentMethod: cardLast4 ? { cardBrand, last4: cardLast4 } : null,
      lineItems: items,
      shipments,
      status: isPureRefund ? "REFUND" : "COMPLETED",
      rawRef: isStore
        ? `https://www.target.com/orders/stores/${orderId}`
        : `https://www.target.com/orders/${orderId}`,
    });
  }

  _parseHtmlOrders(html) {
    const receipts = [];
    const doc = parseHtmlDocument(html);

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
          const r = this._parseJsonOrder(o);
          if (r) receipts.push(r);
        }
        if (receipts.length > 0) return receipts;
      } catch (e) {
        logDiag("targetConnector.parseHtmlJson", e);
      }
    }

    const cards = doc.querySelectorAll("[data-test='order-card'], .order-card");
    for (const card of cards) {
      const orderIdEl = card.querySelector("[data-test='order-number'], .order-number");
      const orderId = orderIdEl?.textContent.replace(/[^0-9A-Za-z-]/g, "") || "";
      if (!orderId) continue;

      const dateEl = card.querySelector("[data-test='order-date'], .order-date, time");
      const parsedDate = parseValidDate(
        dateEl?.getAttribute?.("datetime") || dateEl?.textContent?.trim()
      );

      const totalEl = card.querySelector("[data-test='order-total'], .order-total");
      const totalMatch = totalEl?.textContent.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?)/);
      const totalAmount = totalMatch ? parseFloat(totalMatch[1].replace(/,/g, "")) : 0;

      const items = [];
      const itemEls = card.querySelectorAll("[data-test='order-item'], .order-item");
      for (const el of itemEls) {
        const title =
          el.querySelector(".item-title, [data-test='item-title']")?.textContent.trim() ||
          "Target Item";
        const priceText =
          el.querySelector(".item-price, [data-test='item-price']")?.textContent || "";
        const priceMatch = priceText.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})?)/);
        const unitPrice = priceMatch ? parseFloat(priceMatch[1].replace(/,/g, "")) : null;
        items.push(new NormalizedItem({ name: title, unitPrice }));
      }

      if (items.length === 1 && items[0].unitPrice === null && totalAmount > 0) {
        items[0].unitPrice = totalAmount;
        items[0].price = totalAmount;
      }

      receipts.push(
        new NormalizedReceipt({
          sourcePlatform: "target",
          merchantName: "Target",
          orderId,
          orderDate: parsedDate,
          totalAmount,
          lineItems: items,
          rawRef: `https://www.target.com/orders/${orderId}`,
        })
      );
    }

    return receipts;
  }
}
