/**
 * Amazon In-Browser Session Client.
 * Leverages active browser cookies to fetch physical/digital order history,
 * gift card deductions, and per-shipment payment settlements.
 */

import { AmazonOrder, AmazonItem } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted, fetchWithTimeout } from "../utils/diag.js";
import { normalizeAccountEmail, findEmailInText } from "../utils/accountEmail.js";

const DATE_PATTERN_SRC =
  "(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?\\s+\\d{1,2},\\s+\\d{4}|\\d{1,2}\\s+[A-Za-z]+\\.?\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2}";
const DATE_RE = new RegExp(`(${DATE_PATTERN_SRC})`, "i");
const LABELED_ORDER_DATE_RE = new RegExp(
  `(?:Order\\s+placed|Subscription\\s+charged\\s+on|Ordered(?:\\s+on)?)\\s*:?\\s*(${DATE_PATTERN_SRC})`,
  "i"
);

function parseOrderDate(rawText) {
  if (!rawText) return null;
  const labeledMatch = String(rawText).match(LABELED_ORDER_DATE_RE);
  const monthMatch = labeledMatch || String(rawText).match(DATE_RE);
  const candidate = monthMatch ? monthMatch[1] : String(rawText).trim();
  const d = new Date(candidate);
  return isNaN(d.getTime()) ? null : d;
}

function parseOrderIdFromCard(card) {
  const link = card.querySelector('a[href*="orderID="], a[href*="orderId="], a[href*="orderNumber"]');
  const rawHref = link?.getAttribute("href") || "";
  let href = rawHref;
  try {
    href = decodeURIComponent(rawHref);
  } catch (e) {
    logDiag("amazonClient.decodeOrderHref", e);
  }
  const hrefMatch = href.match(/(?:orderID=|orderId=|orderNumber=)([0-9]{3}-[0-9]{7}-[0-9]{7}|D\d{2}-[0-9]{7}-[0-9]{7})/i);
  if (hrefMatch) return hrefMatch[1];

  const orderIdEl = card.querySelector(
    ".yohtmlc-order-id span[dir='ltr'], .yohtmlc-order-id span:last-child, .order-info .value"
  );
  const raw = orderIdEl ? orderIdEl.textContent : card.textContent || "";
  const idMatch = raw.match(/([0-9]{3}-[0-9]{7}-[0-9]{7}|D\d{2}-[0-9]{7}-[0-9]{7})/);
  return idMatch ? idMatch[1] : null;
}

function parseOrderUrlFromCard(card, baseUrl = "https://www.amazon.com") {
  const anchors = card.querySelectorAll(
    'a[href*="order-details"], a[href*="order-summary"], a[href*="orderID="], a[href*="orderId="]'
  );
  for (const a of anchors || []) {
    const href = a?.getAttribute?.("href") || "";
    if (!href || href.includes("print.html") || href.includes("/dp/") || href.includes("/gp/product/")) {
      continue;
    }
    try {
      return new URL(href, baseUrl).href;
    } catch (e) {
      logDiag("amazonClient.parseOrderUrl", e);
    }
  }
  return "";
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

function parseDeductionAmount(rawText, labelPattern) {
  if (!rawText) return null;
  // Require payment-summary deduction format ("Gift Card Amount: -$50.00", "Gift Card: -$10.00",
  // "Rewards Points: -$5.00", "Promotional Credit: -$10.00") so product titles like
  // "Apple Gift Card - $50.00" are never treated as gift-card payment deductions.
  const re = new RegExp(
    `\\b(?:${labelPattern})(?:\\s+(?:Amount|Applied|Balance|Credit))?\\s*(?::\\s*-?|-)\\$([0-9]{1,3}(?:,[0-9]{3})*(?:\\.[0-9]{2})?)`,
    "i"
  );
  const m = String(rawText).match(re);
  return m ? parseFloat(m[1].replace(/,/g, "")) : null;
}

export class AmazonClient {
  constructor() {
    this.baseUrl = "https://www.amazon.com";
    this._preferTabProxy = false;
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
    this._autoTabGen = 0;
    this.proxyMessageTimeoutMs = 22_000;
  }

  _isSigninUrl(url) {
    const raw = String(url || "");
    return (
      raw.includes("/ap/signin") ||
      /ap%2Fsignin/i.test(raw) ||
      raw.includes("/ax/claim") ||
      /ax%2Fclaim/i.test(raw) ||
      raw.includes("/nojavascript")
    );
  }

  _isSigninHtml(url, html) {
    if (this._isSigninUrl(url)) return true;
    const text = String(html || "");
    // Check full HTML (Amazon's <head> assets often exceed 60KB before <body>/<form name="signIn"> appears)
    return (
      text.includes('name="signIn"') ||
      text.includes("name='signIn'") ||
      text.includes("ap_signin_form") ||
      text.includes('id="ap_email"') ||
      text.includes('id="ap_email_login"') ||
      text.includes('id="ap_password"') ||
      /<title>[^<]*Amazon\s+Sign-In[^<]*<\/title>/i.test(text)
    );
  }

  _isCaptchaHtml(url, html) {
    const rawUrl = String(url || "").toLowerCase();
    if (rawUrl.includes("/errors/validatecaptcha")) return true;
    const text = String(html || "");
    return (
      text.includes("captchacharacters") ||
      /Enter the characters you see below/i.test(text) ||
      /Robot Check/i.test(text)
    );
  }

  async _hasAuthenticatedCookies() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) return false;
    const nowMs = Date.now();
    const isValidAuthCookie = (c) => {
      if (!c || (c.name !== "at-main" && c.name !== "sess-at-main")) return false;
      if (c.expirationDate && c.expirationDate * 1000 <= nowMs) return false;
      const val = String(c.value || "").replace(/^"|"$/g, "").trim();
      return val.length > 15 && val !== "null" && val !== "deleted";
    };
    for (const filter of [{ domain: "amazon.com" }, { url: "https://www.amazon.com/" }]) {
      try {
        const cookies = await browserAPI.cookies.getAll(filter);
        if ((cookies || []).some(isValidAuthCookie)) return true;
      } catch (e) {
        logDiag("amazonClient.cookies", e);
      }
    }
    return false;
  }

  async _queryAmazonTabs() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query) return [];
    try {
      const tabs = await browserAPI.tabs.query({ url: ["https://www.amazon.com/*"] });
      return (tabs || [])
        .filter((t) => {
          if (!t?.id) return false;
          const u = String(t.url || "");
          if (u && !u.startsWith("https://www.amazon.com/")) return false;
          if (this._isSigninUrl(u)) return false;
          return true;
        })
        .sort((a, b) => {
          const rankUrl = (u) => {
            const s = String(u || "");
            if (s.includes("/your-orders/orders") || s.includes("/gp/your-account/order-history")) return 0;
            if (s.includes("/your-orders")) return 1;
            return 2;
          };
          return rankUrl(a.url) - rankUrl(b.url);
        });
    } catch (e) {
      logDiag("amazonClient.queryTabs", e);
      return [];
    }
  }

  async _sendTabMessageTimed(tabId, msg, { timeoutMs = null, signal = null } = {}) {
    throwIfAborted(signal);
    const browserAPI = globalThis.browser || globalThis.chrome;
    const waitMs = Math.max(20, Number(timeoutMs || this.proxyMessageTimeoutMs) || 22_000);
    return await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new Error("Amazon tab proxy timed out");
        err.name = "TimeoutError";
        reject(err);
      }, waitMs);
      timer?.unref?.();
      signal?.addEventListener?.("abort", onAbort, { once: true });
      Promise.resolve(browserAPI.tabs.sendMessage(tabId, msg)).then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  async _sendProxyMessageWithInject(tabId, urlOrMsg, { timeoutMs = null, signal = null } = {}) {
    throwIfAborted(signal);
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage || !tabId) return null;
    const msg =
      typeof urlOrMsg === "string"
        ? { type: "AMAZON_FETCH_PROXY", url: urlOrMsg }
        : urlOrMsg;
    let firstTimedOut = false;
    try {
      const res = await this._sendTabMessageTimed(tabId, msg, { timeoutMs, signal });
      if (res !== undefined) return res;
    } catch (firstErr) {
      if (firstErr?.name === "AbortError" || signal?.aborted) throw firstErr;
      if (firstErr?.name === "TimeoutError") firstTimedOut = true;
      if (firstTimedOut || !browserAPI?.scripting?.executeScript) {
        logDiag("amazonClient.sendMessage", firstErr);
        return null;
      }
    }
    if (!firstTimedOut && browserAPI?.scripting?.executeScript) {
      try {
        await browserAPI.scripting.executeScript({
          target: { tabId },
          files: ["src/content/amazonProxy.js"],
        });
        const retryRes = await this._sendTabMessageTimed(tabId, msg, { timeoutMs, signal });
        return retryRes !== undefined ? retryRes : null;
      } catch (injectErr) {
        if (injectErr?.name === "AbortError" || signal?.aborted) throw injectErr;
        logDiag("amazonClient.injectProxy", injectErr);
      }
    }
    return null;
  }

  async _ensureAutoProxyTab() {
    if (this._autoProxyTabPromise) return this._autoProxyTabPromise;
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.create) return null;

    const myGen = ++this._autoTabGen;
    this._autoProxyTabPromise = (async () => {
      if (!(await this._hasAuthenticatedCookies())) return null;
      if (myGen !== this._autoTabGen) return null;
      try {
        const created = await browserAPI.tabs.create({
          url: `${this.baseUrl}/your-orders/orders`,
          active: false,
        });
        if (!created?.id) return null;
        if (myGen !== this._autoTabGen) {
          browserAPI.tabs.remove?.(created.id)?.catch?.(() => {});
          return null;
        }
        this._autoProxyTabId = created.id;

        if (browserAPI.tabs.get && created.status !== "complete") {
          const deadline = Date.now() + 6000;
          while (Date.now() < deadline && myGen === this._autoTabGen) {
            await new Promise((r) => setTimeout(r, 200));
            const current = await browserAPI.tabs.get(created.id).catch((e) => {
              logDiag("amazonClient.pollAutoTab", e);
              return null;
            });
            if (!current || current.status === "complete") break;
          }
        }
        if (myGen !== this._autoTabGen) {
          browserAPI.tabs.remove?.(created.id)?.catch?.(() => {});
          return null;
        }
        return created;
      } catch (e) {
        logDiag("amazonClient.createAutoTab", e);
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
        logDiag("amazonClient.removeAutoTab", e);
      }
    }
  }

  async _tryTabProxyFetch(
    url,
    { allowAutoTab = true, allowIframeHydration = true, method = "GET", headers = null, body = null, signal = null } = {}
  ) {
    throwIfAborted(signal);
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) {
      return null;
    }
    const proxyMsg =
      method === "GET" && !headers && body === null && allowIframeHydration
        ? url
        : {
            type: "AMAZON_FETCH_PROXY",
            url,
            ...(method !== "GET" ? { method } : {}),
            ...(headers ? { headers } : {}),
            ...(body !== null ? { body } : {}),
            ...(allowIframeHydration === false ? { allowIframeHydration: false } : {}),
          };

    const tryTabs = async (tabsList) => {
      for (const tab of tabsList) {
        throwIfAborted(signal);
        if (this._isSigninUrl(tab.url)) continue;
        const res = await this._sendProxyMessageWithInject(tab.id, proxyMsg, { signal });
        if (
          res?.ok &&
          (res.html ||
            res.explicitZeroOrders ||
            (Array.isArray(res.parsedOrders) && res.parsedOrders.length > 0))
        ) {
          this._preferTabProxy = true;
          return {
            ok: true,
            html: res.html || "",
            parsedOrders: Array.isArray(res.parsedOrders) ? res.parsedOrders : null,
            rawOrderIdHits: res.rawOrderIdHits ?? null,
            usedLiveDom: Boolean(res.usedLiveDom),
            hydratedViaIframe: Boolean(res.hydratedViaIframe),
            explicitZeroOrders: Boolean(res.explicitZeroOrders),
            accountEmail: normalizeAccountEmail(res.accountEmail) || null,
            via: "tabProxy",
            redirectedToSignin: false,
          };
        }
        if (res?.redirectedToSignin) {
          return { ok: false, html: "", parsedOrders: [], via: "tabProxy", redirectedToSignin: true };
        }
      }
      return null;
    };

    const openTabs = await this._queryAmazonTabs();
    const openResult = await tryTabs(openTabs);
    if (openResult) return openResult;

    if (allowAutoTab) {
      const autoTab = await this._ensureAutoProxyTab();
      if (autoTab?.id && !openTabs.some((t) => t.id === autoTab.id)) {
        return await tryTabs([autoTab]);
      }
    }
    return null;
  }

  async _fetchHtmlWithTabFallback(
    url,
    { allowAutoTab = true, allowIframeHydration = true, method = "GET", headers = null, body = null, signal = null } = {}
  ) {
    throwIfAborted(signal);
    let directRedirected = false;
    const isOrdersPage =
      method === "GET" && (url.includes("/your-orders/orders") || url.includes("/order-history"));

    // Once Safari SameSite=Lax tab proxy has succeeded in this session, prefer it first to avoid wasted 65KB sign-in fetches
    let triedTabProxy = false;
    if (this._preferTabProxy) {
      triedTabProxy = true;
      const proxiedFirst = await this._tryTabProxyFetch(url, {
        allowAutoTab,
        allowIframeHydration,
        method,
        headers,
        body,
        signal,
      });
      if (proxiedFirst?.ok) return proxiedFirst;
      if (proxiedFirst?.redirectedToSignin) directRedirected = true;
    }

    let directHtmlFallback = null;
    try {
      const fetchOpts = { method, credentials: "include" };
      if (headers) fetchOpts.headers = headers;
      if (method === "POST" && body !== null) fetchOpts.body = body;
      if (signal) fetchOpts.signal = signal;
      const resp = await fetchWithTimeout(url, fetchOpts, 20_000);
      if (resp.ok && !this._isSigninUrl(resp.url)) {
        const html = await resp.text();
        if (!this._isSigninHtml(resp.url, html)) {
          // On order history pages, verify direct fetch actually contains order IDs before trusting it over tab proxy
          const hasOrderId = /\b(\d{3}-\d{7}-\d{7}|D\d{2}-\d{7}-\d{7})\b/.test(html);
          if (!isOrdersPage || hasOrderId) {
            return { ok: true, html, parsedOrders: null, via: "direct", redirectedToSignin: false };
          }
          // Only save 0-order direct HTML as a fallback after tab proxy (which can hydrate CSA/React pages) runs
          if (/your-orders|order-history|yohtmlc|timeFilter|a-box-group/i.test(html)) {
            directHtmlFallback = html;
          }
        } else {
          directRedirected = true;
        }
      } else if (this._isSigninUrl(resp.url)) {
        directRedirected = true;
      }
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      logDiag("amazonClient:134", e);
    }

    throwIfAborted(signal);
    // Safari strips SameSite=Lax Amazon cookies on cross-origin extension fetch();
    // proxy through any open https://www.amazon.com/* tab (avoiding double proxy calls if already tried).
    if (!triedTabProxy) {
      const proxied = await this._tryTabProxyFetch(url, {
        allowAutoTab,
        allowIframeHydration,
        method,
        headers,
        body,
        signal,
      });
      if (proxied?.ok) return proxied;
      if (proxied?.redirectedToSignin) directRedirected = true;
    }

    if (directHtmlFallback !== null) {
      return { ok: true, html: directHtmlFallback, parsedOrders: null, via: "direct", redirectedToSignin: false };
    }

    return { ok: false, html: "", parsedOrders: null, via: "none", redirectedToSignin: directRedirected };
  }

  /**
   * Direct-only fetch of `/gp/cpc/homepage` (no tab-proxy sendMessage) for lightweight
   * email discovery during `checkAuthStatus()`.
   */
  async fetchAccountEmailDirect() {
    try {
      const resp = await fetchWithTimeout(`${this.baseUrl}/gp/cpc/homepage`, { credentials: "include" }, 8000);
      if (resp?.ok && !this._isSigninUrl(resp.url)) {
        const html = await resp.text();
        if (!this._isSigninHtml(resp.url, html)) {
          const doc = parseHtmlDocument(html);
          const inputEmails = [];
          for (const inp of doc?.querySelectorAll?.("input[value]") || []) {
            const v = String(inp?.getAttribute?.("value") || "");
            if (v.includes("@")) inputEmails.push(v);
          }
          const visibleText = [
            ...inputEmails,
            doc?.body?.textContent || doc?.textContent || "",
          ].join(" ");
          const found = findEmailInText(visibleText);
          if (found) return found;
        }
      }
    } catch (e) {
      logDiag("amazonClient.fetchAccountEmailDirect", e);
    }
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (browserAPI?.cookies?.getAll) {
      for (const filter of [{ domain: "amazon.com" }, { url: "https://www.amazon.com/" }]) {
        try {
          const cookies = await browserAPI.cookies.getAll(filter);
          for (const c of cookies || []) {
            const found = findEmailInText(String(c?.value || ""));
            if (found) return found;
          }
        } catch (e) {
          logDiag("amazonClient.emailCookies", e);
        }
      }
    }
    return null;
  }

  /**
   * Direct-only fetch of `/gp/css/homepage.html` to extract the signed-in account greeting
   * (`Hello, <Name>`) when Amazon hides raw email behind passkey re-auth.
   */
  async fetchAccountGreetingDirect() {
    try {
      const resp = await fetchWithTimeout(`${this.baseUrl}/gp/css/homepage.html`, { credentials: "include" }, 8000);
      if (!resp?.ok || this._isSigninUrl(resp.url)) return null;
      const html = await resp.text();
      if (this._isSigninHtml(resp.url, html)) return null;
      const doc = parseHtmlDocument(html);
      const navText = (doc?.querySelector?.("#nav-link-accountList-nav-line-1")?.textContent || "").trim();
      const m = navText.match(/^hello[,\s]+(.+)$/i);
      if (m && m[1]) {
        const candidate = m[1].replace(/\s+/g, " ").trim();
        if (candidate.length >= 2 && candidate.length <= 40 && !/sign\s*in/i.test(candidate)) {
          return candidate;
        }
      }
    } catch (e) {
      logDiag("amazonClient.fetchAccountGreetingDirect", e);
    }
    return null;
  }

  /**
   * Fetch the signed-in Amazon account's email address from Amazon's read-only
   * Communication Preferences Center (`/gp/cpc/homepage`), without triggering re-auth.
   */
  async fetchAccountEmail({ allowAutoTab = false } = {}) {
    try {
      const res = await this._fetchHtmlWithTabFallback(`${this.baseUrl}/gp/cpc/homepage`, {
        allowAutoTab,
        allowIframeHydration: false,
      });
      if (!res?.ok) return null;
      if (res.accountEmail) return normalizeAccountEmail(res.accountEmail);
      const doc = parseHtmlDocument(res.html || "");
      const inputEmails = [];
      for (const inp of doc?.querySelectorAll?.("input[value]") || []) {
        const v = String(inp?.getAttribute?.("value") || "");
        if (v.includes("@")) inputEmails.push(v);
      }
      return findEmailInText([...inputEmails, doc?.body?.textContent || doc?.textContent || ""].join(" "));
    } catch (e) {
      logDiag("amazonClient.fetchAccountEmail", e);
      return null;
    }
  }

  /**
   * Check if user is currently signed into Amazon.
   */
  async checkAuthStatus() {
    try {
      // 1. If an open Amazon tab exists, verify directly via tab proxy (auto-injecting amazonProxy.js if needed)
      const openTabs = await this._queryAmazonTabs();
      const nonSigninTabs = openTabs.filter((t) => !String(t.url || "").includes("/ap/signin"));
      if (nonSigninTabs.length > 0) {
        const proxied = await this._tryTabProxyFetch(`${this.baseUrl}/your-orders/orders`, {
          allowAutoTab: false,
          allowIframeHydration: false,
        });
        if (proxied?.ok) {
          this.lastAuthStrength = "verified";
          this.lastAccountEmail = proxied.accountEmail || this.lastAccountEmail || null;
          return true;
        }
        if (proxied?.redirectedToSignin) {
          this.lastAuthStrength = "verified";
          return false;
        }
      }

      // 2. Check authenticated Amazon session cookies (at-main / sess-at-main) so Safari reports
      //    Connected accurately even when no amazon.com tab is currently open
      if (await this._hasAuthenticatedCookies()) {
        this.lastAuthStrength = "cookie";
        return true;
      }

      // 3. Fallback direct check when cookies API is unavailable
      const res = await this._fetchHtmlWithTabFallback(`${this.baseUrl}/your-orders/orders`, {
        allowAutoTab: false,
        allowIframeHydration: false,
      });
      this.lastAuthStrength = "verified";
      return Boolean(res.ok);
    } catch (e) {
      logDiag("amazonClient.checkAuthStatus", e);
      return false;
    }
  }

  /**
   * Fetch recent physical and digital Amazon orders across all calendar years in the lookback window.
   */
  async fetchRecentOrders({ lookbackDays = 60, includeDigital = true, onProgress = null, signal = null } = {}) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);

    const currentYear = new Date().getFullYear();
    const startYear = cutoff.getFullYear();
    const years = [];
    for (let y = currentYear; y >= startYear; y--) {
      years.push(y);
    }
    onProgress?.(`Amazon: scanning order years [${years.join(", ")}] since ${cutoff.toISOString().split("T")[0]}...`);

    const ordersById = new Map();

    const browserAPI = globalThis.browser || globalThis.chrome;
    const diag = {
      checkedAt: new Date().toISOString(),
      pagesChecked: 0,
      viaTabProxy: false,
      redirectedToSignin: false,
      ordersParsed: 0,
    };

    // Kick off Digital Orders (Prime Video, Kindle, Subscriptions) in parallel with physical orders
    this.lastFetchWarnings = [];
    const digitalPromise = includeDigital
      ? (async () => {
          const allDigital = [];
          const maxDigitalPages = lookbackDays >= 1095 ? 40 : lookbackDays > 90 ? 20 : 8;
          let dPage = 0;
          for (; dPage < maxDigitalPages; dPage++) {
            if (signal?.aborted) break;
            const dUrl =
              dPage === 0
                ? `${this.baseUrl}/gp/your-account/order-history?opt=digital`
                : `${this.baseUrl}/gp/your-account/order-history?opt=digital&startIndex=${dPage * 10}`;
            const batch = await this._fetchOrdersPage(dUrl, diag, { signal }).catch((e) => {
              if (signal?.aborted || e?.name === "AbortError") return [];
              logDiag("amazonClient.digitalOrders", e);
              return [];
            });
            if (signal?.aborted || batch.length === 0) break;
            allDigital.push(...batch);
            const dated = batch.filter((o) => o.orderDate);
            if (dated.length > 0 && dated.every((o) => o.orderDate < cutoff)) {
              break;
            }
          }
          if (dPage >= maxDigitalPages) {
            const dWarn = `Amazon Digital: reached ${maxDigitalPages}-page cap; older digital orders may be missing.`;
            this.lastFetchWarnings.push(dWarn);
          }
          return allDigital;
        })()
      : Promise.resolve([]);

    const ingestPageOrders = (pageOrders, pageNum, year, state) => {
      onProgress?.(
        `Amazon ${year} page ${pageNum + 1}: parsed ${pageOrders.length} order card(s)${diag.viaTabProxy ? " (via Safari tab proxy)" : ""}...`
      );
      let datedOnPage = 0;
      let olderThanCutoffOnPage = 0;
      let newOnThisPage = 0;
      for (const order of pageOrders) {
        if (order.orderDate) {
          datedOnPage += 1;
          if (order.orderDate < cutoff) {
            olderThanCutoffOnPage += 1;
            continue;
          }
        }
        if (!ordersById.has(order.orderId)) {
          ordersById.set(order.orderId, order);
          newOnThisPage += 1;
          state.addedNewInYear = true;
        }
      }
      // Only stop on date cutoff when ALL dated cards on the page are older than cutoff
      const reachedCutoff = datedOnPage > 0 && olderThanCutoffOnPage === datedOnPage;
      const loopedDuplicates = pageNum > 0 && newOnThisPage === 0 && state.addedNewInYear;
      return { reachedCutoff, loopedDuplicates };
    };

    // 1. Fetch Physical Orders across relevant years with parallel batch pagination
    const maxPagesPerYear = lookbackDays >= 365 ? 100 : lookbackDays >= 90 ? 40 : 30;
    try {
      for (const year of years) {
        throwIfAborted(signal);
        const yearState = { addedNewInYear: false };
        const url0 = `${this.baseUrl}/your-orders/orders?timeFilter=year-${year}&startIndex=0&language=en_US`;
        let firstPage = await this._fetchOrdersPageWithMeta(url0, diag, { signal });

        // Fallback on current-year page 0: try default `/your-orders/orders` without timeFilter if year filter returned 0
        if (
          firstPage.orders.length === 0 &&
          year === currentYear &&
          !diag.redirectedToSignin &&
          !firstPage.explicitZeroOrders
        ) {
          firstPage = await this._fetchOrdersPageWithMeta(`${this.baseUrl}/your-orders/orders`, diag, { signal });
        }

        if (firstPage.orders.length === 0) {
          if (diag.redirectedToSignin) {
            const signWarn = `Amazon ${year}: redirected to sign-in (open amazon.com/your-orders in a tab & sign in).`;
            this.lastFetchWarnings.push(signWarn);
            onProgress?.(signWarn);
            break;
          }
          onProgress?.(`Amazon ${year}: 0 order cards returned on page 1.`);
          continue;
        }

        const firstStatus = ingestPageOrders(firstPage.orders, 0, year, yearState);
        if (firstStatus.reachedCutoff) continue;

        const batchSize = firstPage.orders.length >= 8 ? 3 : 1;
        let nextPage = 1;
        let hitYearCap = false;
        while (nextPage < maxPagesPerYear) {
          throwIfAborted(signal);
          const pageNums = [];
          for (let b = 0; b < batchSize && nextPage < maxPagesPerYear; b++, nextPage++) {
            pageNums.push(nextPage);
          }
          const batchResults = await Promise.all(
            pageNums.map(async (p) => {
              const pUrl = `${this.baseUrl}/your-orders/orders?timeFilter=year-${year}&startIndex=${p * 10}&language=en_US`;
              // Allow iframe hydration on retry if page 2+ returns an unhydrated CSA shell even when page 0 SSR-rendered
              let pageRes = await this._fetchOrdersPageWithMeta(pUrl, diag, {
                allowIframeHydration: Boolean(diag.hydratedViaIframe),
                signal,
              });
              if (
                pageRes.orders.length === 0 &&
                !pageRes.explicitZeroOrders &&
                !diag.redirectedToSignin &&
                !signal?.aborted
              ) {
                pageRes = await this._fetchOrdersPageWithMeta(pUrl, diag, {
                  allowIframeHydration: true,
                  signal,
                });
              }
              return pageRes;
            })
          );

          let lastNonEmptyIdx = -1;
          for (let i = 0; i < batchResults.length; i++) {
            if (batchResults[i].orders.length > 0) lastNonEmptyIdx = i;
          }
          if (lastNonEmptyIdx === -1) break;

          let stopYear = false;
          for (let i = 0; i <= lastNonEmptyIdx; i++) {
            const pOrders = batchResults[i].orders;
            if (pOrders.length === 0) {
              const missMsg = `Amazon ${year}: page ${pageNums[i] + 1} returned empty unexpectedly; retrying next scan.`;
              this.lastFetchWarnings.push(missMsg);
              onProgress?.(missMsg);
              continue;
            }
            const status = ingestPageOrders(pOrders, pageNums[i], year, yearState);
            if (status.reachedCutoff || status.loopedDuplicates) {
              stopYear = true;
              break;
            }
          }
          if (stopYear || lastNonEmptyIdx < batchResults.length - 1) break;
          if (nextPage >= maxPagesPerYear) hitYearCap = true;
        }
        if (hitYearCap) {
          const warnMsg = `Amazon ${year}: reached ${maxPagesPerYear}-page cap (${maxPagesPerYear * 10} order cards); older ${year} orders may be missing.`;
          this.lastFetchWarnings.push(warnMsg);
          onProgress?.(warnMsg);
        }
      }
    } finally {
      // Ensure parallel digitalPromise settles before returning/cleaning up helper tab
      await digitalPromise.catch(() => []);
    }

    // 2. Merge Digital Orders fetched in parallel
    throwIfAborted(signal);
    const digitalOrders = await digitalPromise;
    for (const order of digitalOrders) {
      if (order.orderDate && order.orderDate < cutoff) continue;
      if (!ordersById.has(order.orderId)) {
        ordersById.set(order.orderId, order);
      }
    }

    diag.ordersParsed = ordersById.size;
    await browserAPI?.storage?.local?.set?.({ amazon_diag: diag })?.catch?.(() => {});
    return Array.from(ordersById.values());
  }

  async _fetchOrdersPage(url, diag = null, opts = {}) {
    const res = await this._fetchOrdersPageWithMeta(url, diag, opts);
    return res.orders;
  }

  async _fetchOrdersPageWithMeta(url, diag = null, { allowIframeHydration = true, signal = null } = {}) {
    const empty = { orders: [], explicitZeroOrders: false };
    try {
      if (diag) diag.pagesChecked++;
      const res = await this._fetchHtmlWithTabFallback(url, { allowIframeHydration, signal });
      if (diag && res.via === "tabProxy") diag.viaTabProxy = true;
      if (diag && res.redirectedToSignin) diag.redirectedToSignin = true;
      if (diag && res.usedLiveDom) diag.usedLiveDom = true;
      if (diag && res.hydratedViaIframe) diag.hydratedViaIframe = true;
      if (diag && typeof res.rawOrderIdHits === "number") {
        diag.rawOrderIdHits = (diag.rawOrderIdHits || 0) + res.rawOrderIdHits;
      }
      if (!res.ok) return empty;

      // Prefer native C++ DOMParser extraction performed directly inside amazonProxy.js when available
      if (Array.isArray(res.parsedOrders) && res.parsedOrders.length > 0) {
        const orders = res.parsedOrders.map((raw) => {
          const items = (raw.items || []).map(
            (it) => new AmazonItem({ title: it.title, price: it.unitPrice ?? it.price, quantity: it.quantity || 1 })
          );
          if (items.length === 1 && items[0].price === null && raw.totalAmount !== null) {
            const unit = Math.round((raw.totalAmount / (items[0].quantity || 1)) * 100) / 100;
            items[0].price = unit;
            items[0].unitPrice = unit;
          }
          return new AmazonOrder({
            orderId: raw.orderId,
            orderUrl: raw.orderUrl || "",
            orderDate: parseOrderDate(raw.orderDateStr),
            totalAmount: raw.totalAmount,
            giftCardAmount: raw.giftCardAmount,
            tip: raw.tip,
            items,
          });
        });
        return { orders, explicitZeroOrders: false };
      }

      if (!res.html) {
        return { orders: [], explicitZeroOrders: Boolean(res.explicitZeroOrders) };
      }
      const parsed = this._parseOrdersHtml(res.html);
      const explicitZero =
        Boolean(res.explicitZeroOrders) ||
        (parsed.length === 0 && /\b0\s+orders\s+placed\s+in\b|have\s+not\s+placed\s+any\s+orders/i.test(res.html));
      return { orders: parsed, explicitZeroOrders: explicitZero };
    } catch (e) {
      console.error("Error fetching Amazon orders:", e);
      return empty;
    }
  }

  _parseOrdersHtml(html) {
    const orders = [];
    const doc = parseHtmlDocument(html);
    let orderCards = doc.querySelectorAll(".js-order-card, .order-card, .order, [data-component='orderCard']");
    if (!orderCards || orderCards.length === 0) {
      // Fallback for newer Amazon React/CSA order-card wrappers containing orderID= links
      orderCards = doc.querySelectorAll(".a-box-group");
    }

    for (const card of orderCards) {
      const orderId = parseOrderIdFromCard(card);
      if (!orderId) continue;

      const cardText = card.textContent || "";
      const headerEls = card.querySelectorAll(
        ".order-header, .order-info, li.order-header__header-list-item, .order-date-invoice-item, [data-component='orderDate']"
      );
      const headerText =
        headerEls && headerEls.length > 0
          ? Array.from(headerEls)
              .map((n) => n.textContent || "")
              .join(" | ")
          : "";
      const dateEl = card.querySelector(
        ".order-date-invoice-item span:last-child, .order-info .order-date-invoice-item, [data-component='orderDate']"
      );
      let strippedCardText = cardText;
      for (const itemLink of card.querySelectorAll(".yohtmlc-product-title, a[href*='/dp/'], a[href*='/gp/product/']") || []) {
        const t = (itemLink.textContent || "").trim();
        if (t.length > 3) strippedCardText = strippedCardText.split(t).join(" ");
      }
      const orderDate =
        parseOrderDate(headerText) ||
        parseOrderDate(dateEl?.textContent) ||
        parseOrderDate(strippedCardText);

      const totalEl = card.querySelector(
        ".yohtmlc-order-total span.value, .order-info .yohtmlc-order-total, [data-component='totalPrice']"
      );
      const totalAmount =
        parseLabeledAmount(headerText || cardText, "\\b(?:Grand\\s+Total|Order\\s+Total|Total(?!\\s+before\\s+tax))\\b") ??
        parseMoney(totalEl?.textContent || headerText || cardText);

      const giftCardAmount = parseDeductionAmount(cardText, "Gift Card|Gift Certificate|Reward(?:s)? Points|Promotional Credit|Courtesy Credit");
      const tipAmount = parseLabeledAmount(cardText, "\\b(?:Delivery\\s+Tip|Driver\\s+Tip)\\b");

      const items = [];
      const itemRows = card.querySelectorAll(".yohtmlc-item, .shipment .a-fixed-left-grid");
      for (const row of itemRows) {
        let title =
          row.querySelector(".yohtmlc-product-title, [data-component='itemTitle']")?.textContent?.trim() || "";
        if (!title) {
          for (const a of row.querySelectorAll("a.a-link-normal, a[href*='/dp/'], a[href*='/gp/product/']") || []) {
            const cand = (a.textContent || "").trim();
            if (cand.length > 1) {
              title = cand;
              break;
            }
          }
        }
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
        const unit = Math.round((totalAmount / (items[0].quantity || 1)) * 100) / 100;
        items[0].price = unit;
        items[0].unitPrice = unit;
      }

      const netChargedAmount =
        totalAmount !== null && giftCardAmount !== null && giftCardAmount > 0 && totalAmount > giftCardAmount
          ? Math.round((totalAmount - giftCardAmount) * 100) / 100
          : null;

      orders.push(
        new AmazonOrder({
          orderId,
          orderUrl: parseOrderUrlFromCard(card, this.baseUrl),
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

  _extractPaymentsNextForm(html) {
    if (!html) return null;
    const doc = parseHtmlDocument(html);
    const forms = doc.querySelectorAll("form");
    for (const form of forms || []) {
      const stateInput = form.querySelector("input[name='ppw-widgetState']");
      const nextSubmit =
        form.querySelector("input[name*='DefaultNextPageNavigationEvent'], button[name*='DefaultNextPageNavigationEvent']") ||
        form.querySelector("input[name*='NextPage'], button[name*='NextPage']");
      if (!stateInput || !nextSubmit) continue;

      const params = new URLSearchParams();
      for (const inp of form.querySelectorAll("input") || []) {
        const type = String(inp.getAttribute("type") || "").toLowerCase();
        const name = inp.getAttribute("name");
        if (!name) continue;
        if (type === "hidden") {
          params.set(name, inp.getAttribute("value") || "");
        }
      }
      const submitName = nextSubmit.getAttribute("name");
      if (submitName) {
        params.set(submitName, nextSubmit.getAttribute("value") || "Next Page");
      }
      const rawAction = form.getAttribute("action") || "/cpe/yourpayments/transactions";
      let actionUrl = `${this.baseUrl}/cpe/yourpayments/transactions`;
      try {
        actionUrl = new URL(rawAction, this.baseUrl).href;
      } catch (e) {
        logDiag("amazonClient.paymentsFormAction", e);
      }
      if (!actionUrl.startsWith("https://www.amazon.com/")) {
        actionUrl = `${this.baseUrl}/cpe/yourpayments/transactions`;
      }
      return { actionUrl, body: params.toString(), stateToken: stateInput.getAttribute("value") || "" };
    }
    return null;
  }

  /**
   * Fetch Amazon payments transactions feed (/cpe/yourpayments/transactions)
   * across multiple pages to map per-shipment card charges and gift-card net charges to order IDs.
   * @returns {Promise<Array<{orderId: string, amount: number, isRefund: boolean, date: Date|null, last4: string|null, cardBrand: string|null}>>}
   */
  async fetchPaymentsFeed({ lookbackDays = 60, onProgress = null, signal = null } = {}) {
    try {
      onProgress?.("Amazon: fetching payment transactions feed (/cpe/yourpayments/transactions)...");
      const paymentsUrl = `${this.baseUrl}/cpe/yourpayments/transactions`;
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - (lookbackDays + 14));
      const maxPages = lookbackDays >= 1095 ? 50 : lookbackDays >= 365 ? 25 : lookbackDays > 90 ? 15 : 8;

      const collected = new Map();
      const mergeEntries = (list) => {
        let added = 0;
        let datedCount = 0;
        let olderCount = 0;
        const pageOcc = new Map();
        for (const entry of list || []) {
          const dateKey =
            entry.date instanceof Date && !isNaN(entry.date.getTime())
              ? entry.date.toISOString().slice(0, 10)
              : "";
          if (entry.date instanceof Date && !isNaN(entry.date.getTime())) {
            datedCount += 1;
            if (entry.date < cutoff) olderCount += 1;
          }
          // Preserve multiplicity of identical same-day split-shipment swipes on the same page
          const baseKey = `${entry.orderId}|${entry.amount}|${entry.isRefund}|${dateKey}|${entry.last4 || ""}`;
          const occ = entry._occ || (pageOcc.get(baseKey) || 0) + 1;
          pageOcc.set(baseKey, occ);
          const key = `${baseKey}|#${occ}`;
          if (!collected.has(key)) {
            collected.set(key, entry);
            added += 1;
          }
        }
        return { added, reachedCutoff: datedCount > 0 && olderCount === datedCount };
      };

      let res = await this._fetchHtmlWithTabFallback(paymentsUrl, { allowIframeHydration: false, signal });
      if (!res.ok || !res.html) {
        onProgress?.("Amazon: payment transactions feed unavailable or signed out (continuing with order cards).");
        return [];
      }

      const seenStates = new Set();
      let hadNextForm = false;
      for (let page = 0; page < maxPages; page++) {
        throwIfAborted(signal);
        const pageEntries = this._parsePaymentsFeedHtml(res.html);
        if (pageEntries.length === 0) break;
        const { added, reachedCutoff } = mergeEntries(pageEntries);
        if ((page > 0 && added === 0) || reachedCutoff) break;

        const nextForm = this._extractPaymentsNextForm(res.html);
        if (!nextForm || (nextForm.stateToken && seenStates.has(nextForm.stateToken))) {
          break;
        }
        hadNextForm = true;
        if (nextForm.stateToken) seenStates.add(nextForm.stateToken);

        res = await this._fetchHtmlWithTabFallback(nextForm.actionUrl, {
          allowIframeHydration: false,
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: nextForm.body,
          signal,
        });
        if (!res.ok || !res.html) break;
      }

      // If modern React payments portal returned a page with no SSR Next-Page form
      // and hasn't reached cutoff yet, paginate via same-origin iframe with a generous timeout.
      const currentList = Array.from(collected.values());
      const anyNewerThanCutoff = currentList.some((e) => !e.date || e.date >= cutoff);
      const allNewerThanCutoff =
        currentList.length >= 10 && currentList.every((e) => !e.date || e.date >= cutoff);
      if (!hadNextForm && lookbackDays > 30 && allNewerThanCutoff && anyNewerThanCutoff) {
        let tabs = await this._queryAmazonTabs();
        if (tabs.length === 0) {
          const autoTab = await this._ensureAutoProxyTab();
          if (autoTab?.id) tabs = [autoTab];
        }
        const hydrateTimeoutMs = Math.min(120_000, Math.max(30_000, maxPages * 4500));
        for (const tab of tabs) {
          throwIfAborted(signal);
          if (String(tab.url || "").includes("/ap/signin")) continue;
          const hydrated = await this._sendProxyMessageWithInject(
            tab.id,
            {
              type: "AMAZON_PAYMENTS_HYDRATE",
              maxPages,
              cutoffMs: cutoff.getTime(),
            },
            { timeoutMs: hydrateTimeoutMs, signal }
          );
          if (hydrated?.ok && Array.isArray(hydrated.entries) && hydrated.entries.length > 0) {
            const normalized = hydrated.entries.map((e) => ({
              orderId: e.orderId,
              amount: e.amount,
              isRefund: Boolean(e.isRefund),
              date: parseOrderDate(e.dateStr),
              last4: e.last4 || null,
              cardBrand: e.cardBrand || null,
              _occ: e._occ || 1,
            }));
            mergeEntries(normalized);
            break;
          }
        }
      }

      const finalEntries = Array.from(collected.values());
      onProgress?.(`Amazon: parsed ${finalEntries.length} payment swipe/refund entries.`);
      return finalEntries;
    } catch (e) {
      if (signal?.aborted) throw e;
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
          const idMatch = rawText.match(/([0-9]{3}-[0-9]{7}-[0-9]{7}|D\d{2}-[0-9]{7}-[0-9]{7})/);
          const amtRaw = item.amount ?? item.formattedAmount ?? rawText;
          const amount =
            typeof item.amount === "number" && Number.isFinite(item.amount)
              ? Math.abs(item.amount)
              : parseMoney(amtRaw);
          if (!idMatch || amount === null) continue;
          const isRefund =
            (typeof item.amount === "number" && item.amount > 0 && /refund|credit/i.test(String(item.transactionType || rawText))) ||
            String(amtRaw).includes("+") ||
            Boolean(item.isRefund);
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
      } catch (e) { logDiag("amazonClient:412", e); }
    }

    // 2. Parse server-rendered payment portal rows (never match page-level .pmts-portal-component wrapper)
    const doc = parseHtmlDocument(html);
    const rows = doc.querySelectorAll(
      ".apx-transaction-line-item-container, [data-testid='transaction-row'], .transactions-line-item"
    );
    for (const row of rows) {
      const text = row.textContent || "";
      const allIds = text.match(/([0-9]{3}-[0-9]{7}-[0-9]{7}|D\d{2}-[0-9]{7}-[0-9]{7})/g) || [];
      const uniqueIds = new Set(allIds);
      if (uniqueIds.size !== 1) continue;
      const idMatch = [allIds[0], allIds[0]];
      const amtMatch = text.match(/([+-])\s*\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/) ||
        text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/);
      if (!amtMatch) continue;
      const isRefund = amtMatch[1] === "+" || (amtMatch[1] !== "-" && /refund/i.test(text));
      const numStr = amtMatch[2] || amtMatch[1];
      const amount = parseFloat(numStr.replace(/,/g, ""));
      if (!Number.isFinite(amount)) continue;

      const cardMatch = text.match(/(Visa|Mastercard|Amex|American Express|Discover|Prime Store Card)[^\d]{0,16}(\d{4})\b/i) ||
        text.match(/\*{2,4}(\d{4})\b/);
      let date = parseOrderDate(text);
      if (!date) {
        let container = row.parentElement || row.parent;
        while (container && container !== doc.body) {
          const prev = container.previousElementSibling;
          const prevDate = prev ? parseOrderDate(prev.textContent || "") : null;
          if (prevDate) {
            date = prevDate;
            break;
          }
          container = container.parentElement || container.parent;
        }
      }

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

  /**
   * Fetch and parse Amazon's printable order summary (`/gp/css/summary/print.html?orderID=...`)
   * or Whole Foods / Amazon Fresh FOPO order details (`/fopo/order-details?orderID=...`)
   * to recover exact per-item unit prices, tax, shipping, gift card deductions, and per-shipment
   * credit card charges when summary cards omit item prices.
   */
  async fetchOrderInvoiceDetails(orderId, { orderUrl = "", signal = null } = {}) {
    if (!orderId) return null;
    throwIfAborted(signal);
    const cleanOrderUrl =
      typeof orderUrl === "string" && /^https:\/\/www\.amazon\.com\//i.test(orderUrl.trim())
        ? orderUrl.trim()
        : "";
    const isFopoOrder = /\/fopo\/|\/uff\/|wholefoods|wfm/i.test(cleanOrderUrl);
    const defaultUrls = [
      `${this.baseUrl}/gp/css/summary/print.html?orderID=${encodeURIComponent(orderId)}`,
      `${this.baseUrl}/gp/your-account/order-details?orderID=${encodeURIComponent(orderId)}`,
    ];
    const urls = [];
    if (cleanOrderUrl && isFopoOrder) {
      urls.push(cleanOrderUrl);
    }
    for (const u of defaultUrls) {
      if (!urls.includes(u)) urls.push(u);
    }
    if (cleanOrderUrl && !urls.includes(cleanOrderUrl)) {
      urls.push(cleanOrderUrl);
    }
    for (const url of urls) {
      throwIfAborted(signal);
      try {
        const res = await this._fetchHtmlWithTabFallback(url, { allowIframeHydration: false, signal });
        if (!res.ok || !res.html) continue;
        const parsed = this._parseInvoiceHtml(res.html, orderId, { sourceUrl: url });
        if (parsed && (parsed.items.length > 0 || parsed.totalAmount !== null || parsed.swipes.length > 0)) {
          return parsed;
        }
      } catch (e) {
        if (signal?.aborted || e?.name === "AbortError") throw e;
        logDiag("amazonClient:468", e);
      }
    }
    return null;
  }

  _parseInvoiceHtml(html, orderId = "", { sourceUrl = "" } = {}) {
    if (!html) return null;
    const doc = parseHtmlDocument(html);
    const fullText = doc?.body?.textContent || doc?.textContent || html.replace(/<[^>]+>/g, " ");
    // Only detect Whole Foods from order URL or dedicated WFM/UFF DOM elements (never Amazon's global footer links)
    const hasWfmDomMarker = Boolean(
      doc.querySelector?.(
        "#wfm-grand-total-amount, #wfm-subtotal-amount, img.ufpo-brand-logo, img.ufpo-itemListWidget-image, span[id$='-item-total-price']"
      )
    );
    const brandLogoAlt = String(doc.querySelector?.("img.ufpo-brand-logo")?.getAttribute?.("alt") || "");
    const isAmazonFresh =
      /\bamazon\s+fresh\b/i.test(brandLogoAlt) ||
      (/\/fopo\/|\/uff\//i.test(String(sourceUrl || "")) && /\bamazon\s+fresh\b/i.test(fullText) && !/\bwhole\s+foods\b/i.test(brandLogoAlt));
    const isWholeFoods =
      !isAmazonFresh &&
      (/\/fopo\/|\/uff\/|wfm_ATVPDKIKX0DER|wwgs_yo_odp/i.test(String(sourceUrl || "")) || hasWfmDomMarker);

    const wfmSubtotal = parseMoney(doc.querySelector?.("#wfm-subtotal-amount")?.textContent);
    const wfmGrandTotal = parseMoney(doc.querySelector?.("#wfm-grand-total-amount")?.textContent);
    const wfmSavings = parseMoney(doc.querySelector?.("#wfm-total-savings-amount")?.textContent);
    const wfmTax = parseMoney(doc.querySelector?.("#wfm-tax-amount")?.textContent);
    const wfmTip = parseMoney(doc.querySelector?.("#wfm-tip-amount")?.textContent);

    const subtotal = wfmSubtotal ?? parseLabeledAmount(fullText, "(?:Item\\(s\\)\\s*Subtotal|Subtotal)");
    const shipping = parseLabeledAmount(fullText, "(?:Shipping\\s*&\\s*Handling|Delivery\\s*Fee|Shipping\\s*:)");
    const tax = wfmTax ?? parseLabeledAmount(fullText, "(?:Estimated\\s+tax\\s+to\\s+be\\s+collected|Total\\s+Tax|Tax\\s+Collected)");
    const giftCardAmount = parseDeductionAmount(
      fullText,
      "Gift\\s+Card|Gift\\s+Certificate|Reward(?:s)?\\s+Points|Promotional\\s+Credit|Courtesy\\s+Credit|Promo\\s+Applied"
    );
    const totalAmount = wfmGrandTotal ?? parseLabeledAmount(fullText, "(?:Grand\\s+Total|Order\\s+Total)");
    const tip = wfmTip ?? parseLabeledAmount(fullText, "(?:\\bDelivery\\s+Tip\\b|\\bDriver\\s+Tip\\b|(?:^|\\n)\\s*Tip\\s*:)");

    const items = [];
    const seenItems = new Set();
    // 1. Classic Amazon printable invoice rows ("1 of: Product Name" ... "$14.99")
    // Skip outer layout <tr> wrappers containing nested <tr> elements so items aren't duplicated at Grand Total
    const trNodes = doc.querySelectorAll("tr");
    for (const tr of trNodes) {
      if (tr.querySelector?.("tr")) continue;
      const rowText = (tr.textContent || "").replace(/\s+/g, " ").trim();
      const qtyTitleMatch = rowText.match(/\b(\d+)\s+of:\s+(.+?)(?:\s+Sold by:|\s+Supplied by:|\s+Condition:|\s*\$[0-9]|$)/i);
      if (!qtyTitleMatch) continue;
      const quantity = parseInt(qtyTitleMatch[1], 10) || 1;
      const title = qtyTitleMatch[2].trim();
      const priceMatches = rowText.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2}))/g);
      const unitPrice = priceMatches && priceMatches.length > 0
        ? parseFloat(priceMatches[priceMatches.length - 1].replace(/[$,]/g, ""))
        : null;
      const key = `${title.toLowerCase()}|${quantity}|${unitPrice ?? ""}`;
      if (title && !seenItems.has(key)) {
        seenItems.add(key);
        items.push(new AmazonItem({ title, unitPrice, price: unitPrice, quantity }));
      }
    }

    // 2. Modern CSA printable invoice item blocks ([data-component="purchasedItems"] / .a-fixed-left-grid)
    if (items.length === 0) {
      const itemBlocks = doc.querySelectorAll(
        "[data-component='purchasedItems'] .a-fixed-left-grid, .od-shipments .a-fixed-left-grid, .yohtmlc-item"
      );
      for (const block of itemBlocks) {
        let title =
          block.querySelector(".yohtmlc-product-title, [data-component='itemTitle']")?.textContent?.replace(/\s+/g, " ").trim() || "";
        if (!title) {
          for (const a of block.querySelectorAll("a.a-link-normal") || []) {
            const cand = (a.textContent || "").replace(/\s+/g, " ").trim();
            if (cand.length > 1) {
              title = cand;
              break;
            }
          }
        }
        if (!title) continue;
        const priceEl = block.querySelector(".a-price .a-offscreen, .a-color-price, .yohtmlc-item-price, [data-component='unitPrice']");
        const unitPrice = parseMoney(priceEl?.textContent || block.textContent);
        const qtyEl = block.querySelector(".od-item-view-qty, .item-view-qty, .product-image-qty");
        const parsedQty = qtyEl ? parseInt(qtyEl.textContent.replace(/[^0-9]/g, ""), 10) : 1;
        const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;
        const key = `${title.toLowerCase()}|${quantity}|${unitPrice ?? ""}`;
        if (!seenItems.has(key)) {
          seenItems.add(key);
          items.push(new AmazonItem({ title, unitPrice, price: unitPrice, quantity }));
        }
      }
    }

    // 2b. Whole Foods Market / Amazon Fresh FOPO receipts (`/fopo/order-details`)
    if (items.length === 0) {
      const seenBlocks = new Set();
      const fopoImages = doc.querySelectorAll("img.ufpo-itemListWidget-image, img[class*='ufpo-itemListWidget']");
      for (const img of fopoImages) {
        let block = img.parentElement || img.parent;
        for (let depth = 0; depth < 6 && block; depth++) {
          const cls = String(block.getAttribute?.("class") || "");
          const hasPrice = /\$[0-9]/.test(block.textContent || "");
          const hasTitleCandidate =
            Boolean(block.querySelector?.("a[href*='/dp/'], a[href*='/gp/product/'], a.a-link-normal")) ||
            String(img.getAttribute?.("alt") || "").trim().length > 1;
          if (hasPrice && hasTitleCandidate && (/\ba-row\b/.test(cls) || /\ba-spacing-base\b/.test(cls) || /\ba-fixed-left-grid\b/.test(cls))) {
            break;
          }
          block = block.parentElement || block.parent;
        }
        if (!block || seenBlocks.has(block)) continue;
        seenBlocks.add(block);

        let title = "";
        for (const a of block.querySelectorAll("a[href*='/dp/'], a[href*='/gp/product/'], a.a-link-normal") || []) {
          const cand = (a.textContent || "").replace(/\s+/g, " ").trim();
          if (
            cand.length > 1 &&
            !/^(buy it again|write a product review|return|view|help|get help|order details|\$)/i.test(cand)
          ) {
            title = cand;
            break;
          }
        }
        if (!title) {
          const alt = String(img.getAttribute?.("alt") || "").replace(/\s+/g, " ").trim();
          if (alt.length > 1 && !/^product\s+image$/i.test(alt)) title = alt;
        }
        if (!title) continue;

        const blockText = (block.textContent || "").replace(/\s+/g, " ").trim();
        // Reject decimal weights like "Qty: 2.5 lb" so produce weight is never treated as integer item qty
        const qtyMatch = blockText.match(/\bQty:\s*(\d+)(?!\.\d)(?!\s*(?:lb|lbs|oz|kg|g)\b)/i);
        const parsedQty = qtyMatch ? parseInt(qtyMatch[1], 10) : 1;
        const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;

        let unitPrice = null;
        const eachMatch = blockText.match(/@\s*\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})\s*(?:each|ea)\b/i);
        if (eachMatch) {
          unitPrice = parseFloat(eachMatch[1].replace(/,/g, ""));
        } else {
          // Prefer final charged price (skip strikethrough regular/list prices on Prime-discounted WFM items)
          const priceSpans = block.querySelectorAll("span.a-size-small, .a-price .a-offscreen, .a-color-price");
          let lineTotal = null;
          for (const sp of priceSpans) {
            const cls = String(sp.getAttribute?.("class") || "");
            if (/strike|text-strike/i.test(cls)) continue;
            const txt = (sp.textContent || "").trim();
            if (/^\$[0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2}$/.test(txt)) {
              lineTotal = parseFloat(txt.slice(1).replace(/,/g, ""));
            }
          }
          if (lineTotal === null) {
            lineTotal = parseMoney(blockText);
          }
          if (lineTotal !== null) {
            unitPrice = quantity > 1 ? Math.round((lineTotal / quantity) * 100) / 100 : lineTotal;
          }
        }

        items.push(new AmazonItem({ title, unitPrice, price: unitPrice, quantity }));
      }
    }

    // 2c. Whole Foods Market / Amazon Fresh UFF delivery receipts (`/uff/your-account/order-details`)
    if (items.length === 0) {
      const priceSpans = doc.querySelectorAll("span[id$='-item-total-price']");
      for (const sp of priceSpans) {
        const spanId = String(sp.getAttribute?.("id") || "");
        const asin = spanId.replace(/-item-total-price$/, "").trim();
        if (!asin) continue;
        const lineTotal = parseMoney(sp.textContent);

        let title = "";
        const prodLink =
          doc.querySelector?.(`a[href*="/gp/product/${asin}"]`) ||
          doc.querySelector?.(`a[href*="/dp/${asin}"]`);
        if (prodLink) {
          title = (prodLink.textContent || "").replace(/\s+/g, " ").trim();
        }
        if (!title) {
          let row = sp.parentElement || sp.parent;
          for (let d = 0; d < 5 && row; d++) {
            const a = row.querySelector?.("a[href*='/gp/product/'], a[href*='/dp/'], a.a-link-normal");
            const cand = (a?.textContent || "").replace(/\s+/g, " ").trim();
            if (cand.length > 1) {
              title = cand;
              break;
            }
            row = row.parentElement || row.parent;
          }
        }
        if (!title) continue;

        let quantity = 1;
        const safeAsinAttr = asin.replace(/["\\]/g, "\\$&");
        const qtySpan = doc.querySelector?.(`[id="${safeAsinAttr}-item-priced-by-quantity"]`);
        const qtyText = (qtySpan?.textContent || "").replace(/\s+/g, " ").trim();
        // Reject prices ("$4.99 each") and decimal weights ("2.5 lb") when reading quantity
        if (qtyText && !qtyText.includes("$") && !/\b(?:lb|lbs|oz|kg|g)\b/i.test(qtyText)) {
          const mQty = qtyText.match(/\b(\d+)(?!\.\d)\b/);
          if (mQty) {
            const n = parseInt(mQty[1], 10);
            if (Number.isFinite(n) && n > 0 && n <= 99) quantity = n;
          }
        }
        const unitPrice =
          lineTotal !== null && quantity > 1
            ? Math.round((lineTotal / quantity) * 100) / 100
            : lineTotal;
        const key = `${title.toLowerCase()}|${quantity}|${unitPrice ?? ""}`;
        if (!seenItems.has(key)) {
          seenItems.add(key);
          items.push(new AmazonItem({ title, unitPrice, price: unitPrice, quantity }));
        }
      }
    }

    // 3. Parse per-shipment credit card charges ("Visa ending in 4242: November 28, 2026: $24.18")
    const swipes = [];
    const swipeRegex = /(Visa|Mastercard|Amex|American Express|Discover|Prime Store Card|Card)[^\n$:]{0,40}?(?:ending in|digits:?)\s*(\d{4})\s*:\s*([A-Za-z]+\s+\d{1,2},\s+\d{4})\s*:\s*\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})/gi;
    let m;
    while ((m = swipeRegex.exec(fullText)) !== null) {
      const amt = parseFloat(m[4].replace(/,/g, ""));
      if (Number.isFinite(amt) && amt > 0) {
        swipes.push({
          orderId,
          cardBrand: m[1],
          last4: m[2],
          date: parseOrderDate(m[3]),
          amount: amt,
        });
      }
    }

    let paymentMethod = null;
    if (swipes.length > 0) {
      paymentMethod = { cardBrand: swipes[0].cardBrand, last4: swipes[0].last4 };
    } else {
      const pmMatch = fullText.match(/(Visa|Mastercard|Amex|American Express|Discover|Prime Store Card)[^\n\d]{0,30}(?:ending in|Last digits:?)\s*(\d{4})\b/i);
      if (pmMatch) {
        paymentMethod = { cardBrand: pmMatch[1], last4: pmMatch[2] };
      }
    }

    return {
      orderId,
      merchantName: isAmazonFresh ? "Amazon Fresh" : isWholeFoods ? "Whole Foods Market" : null,
      subtotal,
      shipping,
      tax,
      savings: wfmSavings,
      giftCardAmount,
      totalAmount,
      tip,
      items,
      swipes,
      paymentMethod,
    };
  }
}
