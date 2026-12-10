/**
 * Amazon In-Browser Session Client.
 * Leverages active browser cookies to fetch physical/digital order history,
 * gift card deductions, and per-shipment payment settlements.
 */

import { AmazonOrder, AmazonItem } from "../engine/models.js";
import { parseHtmlDocument } from "../utils/htmlParser.js";
import { logDiag, throwIfAborted, fetchWithTimeout } from "../utils/diag.js";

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

export class AmazonClient {
  constructor() {
    this.baseUrl = "https://www.amazon.com";
    this._preferTabProxy = false;
    this._autoProxyTabId = null;
    this._autoProxyTabPromise = null;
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
      const tabs = await browserAPI.tabs.query({ url: ["*://www.amazon.com/*", "*://*.amazon.com/*"] });
      return (tabs || [])
        .filter((t) => t?.id)
        .sort((a, b) => {
          const aSignin = String(a.url || "").includes("/ap/signin") ? 1 : 0;
          const bSignin = String(b.url || "").includes("/ap/signin") ? 1 : 0;
          if (aSignin !== bSignin) return aSignin - bSignin;
          const aOrders = String(a.url || "").includes("/your-orders") ? 0 : 1;
          const bOrders = String(b.url || "").includes("/your-orders") ? 0 : 1;
          return aOrders - bOrders;
        });
    } catch (e) {
      logDiag("amazonClient.queryTabs", e);
      return [];
    }
  }

  async _sendProxyMessageWithInject(tabId, url) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage || !tabId) return null;
    const msg = { type: "AMAZON_FETCH_PROXY", url };
    try {
      const res = await browserAPI.tabs.sendMessage(tabId, msg);
      if (res !== undefined) return res;
    } catch (firstErr) {
      if (!browserAPI?.scripting?.executeScript) {
        logDiag("amazonClient.sendMessage", firstErr);
        return null;
      }
    }
    if (browserAPI?.scripting?.executeScript) {
      try {
        await browserAPI.scripting.executeScript({
          target: { tabId },
          files: ["src/content/amazonProxy.js"],
        });
        return await browserAPI.tabs.sendMessage(tabId, msg);
      } catch (injectErr) {
        logDiag("amazonClient.injectProxy", injectErr);
      }
    }
    return null;
  }

  async _ensureAutoProxyTab() {
    if (this._autoProxyTabPromise) return this._autoProxyTabPromise;
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.create) return null;

    this._autoProxyTabPromise = (async () => {
      if (!(await this._hasAuthenticatedCookies())) return null;
      try {
        const created = await browserAPI.tabs.create({
          url: `${this.baseUrl}/your-orders/orders`,
          active: false,
        });
        if (!created?.id) return null;
        this._autoProxyTabId = created.id;

        if (browserAPI.tabs.get && created.status !== "complete") {
          const deadline = Date.now() + 6000;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 200));
            const current = await browserAPI.tabs.get(created.id).catch((e) => {
              logDiag("amazonClient.pollAutoTab", e);
              return null;
            });
            if (!current || current.status === "complete") break;
          }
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

  async _tryTabProxyFetch(url, { allowAutoTab = true } = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) {
      return null;
    }
    let sortedTabs = await this._queryAmazonTabs();
    if (sortedTabs.length === 0 && allowAutoTab) {
      const autoTab = await this._ensureAutoProxyTab();
      if (autoTab?.id) {
        sortedTabs = [autoTab];
      }
    }

    for (const tab of sortedTabs) {
      if (String(tab.url || "").includes("/ap/signin")) {
        continue;
      }
      const res = await this._sendProxyMessageWithInject(tab.id, url);
      if (res?.ok && (res.html || (Array.isArray(res.parsedOrders) && res.parsedOrders.length > 0))) {
        this._preferTabProxy = true;
        return {
          ok: true,
          html: res.html || "",
          parsedOrders: Array.isArray(res.parsedOrders) ? res.parsedOrders : null,
          rawOrderIdHits: res.rawOrderIdHits ?? null,
          usedLiveDom: Boolean(res.usedLiveDom),
          via: "tabProxy",
          redirectedToSignin: false,
        };
      }
      if (res?.redirectedToSignin) {
        return { ok: false, html: "", parsedOrders: [], via: "tabProxy", redirectedToSignin: true };
      }
    }
    return null;
  }

  async _fetchHtmlWithTabFallback(url, { allowAutoTab = true } = {}) {
    let directRedirected = false;
    const isOrdersPage = url.includes("/your-orders/orders") || url.includes("/order-history");

    // Once Safari SameSite=Lax tab proxy has succeeded in this session, prefer it first to avoid wasted 65KB sign-in fetches
    if (this._preferTabProxy) {
      const proxiedFirst = await this._tryTabProxyFetch(url, { allowAutoTab });
      if (proxiedFirst?.ok) return proxiedFirst;
      if (proxiedFirst?.redirectedToSignin) directRedirected = true;
    }

    let directHtmlFallback = null;
    try {
      const resp = await fetchWithTimeout(url, { credentials: "include" }, 20_000);
      if (resp.ok && !this._isSigninUrl(resp.url)) {
        const html = await resp.text();
        if (!this._isSigninHtml(resp.url, html)) {
          // On order history pages, verify direct fetch actually contains order IDs before trusting it over tab proxy
          const hasOrderId = /\b(\d{3}-\d{7}-\d{7}|D\d{2}-\d{7}-\d{7})\b/.test(html);
          if (!isOrdersPage || hasOrderId) {
            return { ok: true, html, parsedOrders: null, via: "direct", redirectedToSignin: false };
          }
          // Only trust 0-order HTML when it actually has Amazon's signed-in order history container
          if (/your-orders|order-history|yohtmlc|timeFilter|a-box-group/i.test(html)) {
            directHtmlFallback = html;
          }
        } else {
          directRedirected = true;
        }
      } else if (this._isSigninUrl(resp.url)) {
        directRedirected = true;
      }
    } catch (e) { logDiag("amazonClient:134", e); }

    // Safari strips SameSite=Lax Amazon cookies on cross-origin extension fetch();
    // proxy through any open https://www.amazon.com/* tab (or temporary background tab during scans).
    const proxied = await this._tryTabProxyFetch(url, { allowAutoTab });
    if (proxied?.ok) return proxied;
    if (proxied?.redirectedToSignin) directRedirected = true;

    if (directHtmlFallback !== null) {
      return { ok: true, html: directHtmlFallback, parsedOrders: null, via: "direct", redirectedToSignin: false };
    }

    return { ok: false, html: "", parsedOrders: null, via: "none", redirectedToSignin: directRedirected };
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
        });
        if (proxied?.ok) return true;
        if (proxied?.redirectedToSignin) return false;
      }

      // 2. Check authenticated Amazon session cookies (at-main / sess-at-main) so Safari reports
      //    Connected accurately even when no amazon.com tab is currently open
      if (await this._hasAuthenticatedCookies()) {
        return true;
      }

      // 3. Fallback direct check when cookies API is unavailable
      const res = await this._fetchHtmlWithTabFallback(`${this.baseUrl}/your-orders/orders`, {
        allowAutoTab: false,
      });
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
    const digitalPromise = includeDigital
      ? this._fetchOrdersPage(`${this.baseUrl}/gp/your-account/order-history?opt=digital`, diag).catch(e => {
          logDiag("amazonClient.digitalOrders", e);
          return [];
        })
      : Promise.resolve([]);

    // 1. Fetch Physical Orders across relevant years with pagination
    const maxPagesPerYear = lookbackDays > 90 ? 30 : 6;
    for (const year of years) {
      let addedNewInYear = false;
      for (let page = 0; page < maxPagesPerYear; page++) {
        throwIfAborted(signal);
        const startIndex = page * 10;
        const url = `${this.baseUrl}/your-orders/orders?timeFilter=year-${year}&startIndex=${startIndex}`;
        let pageOrders = await this._fetchOrdersPage(url, diag);
        // Fallback on current-year page 0: try default `/your-orders/orders` without timeFilter if year filter returned 0
        if (pageOrders.length === 0 && page === 0 && year === currentYear && !diag.redirectedToSignin) {
          pageOrders = await this._fetchOrdersPage(`${this.baseUrl}/your-orders/orders`, diag);
        }
        if (pageOrders.length === 0) {
          if (page === 0) {
            onProgress?.(
              diag.redirectedToSignin
                ? `Amazon ${year}: redirected to sign-in (open amazon.com/your-orders in a tab & sign in).`
                : `Amazon ${year}: 0 order cards returned on page 1.`
            );
          }
          break;
        }
        onProgress?.(`Amazon ${year} page ${page + 1}: parsed ${pageOrders.length} order card(s)${diag.viaTabProxy ? " (via Safari tab proxy)" : ""}...`);

        let reachedCutoff = false;
        let newOnThisPage = 0;
        for (const order of pageOrders) {
          if (order.orderDate && order.orderDate < cutoff) {
            reachedCutoff = true;
            continue;
          }
          if (!ordersById.has(order.orderId)) {
            ordersById.set(order.orderId, order);
            newOnThisPage++;
            addedNewInYear = true;
          }
        }
        // Stop paging this year if we reached cutoff or Amazon looped back to duplicate cards
        if (reachedCutoff || (page > 0 && newOnThisPage === 0 && addedNewInYear)) break;
      }
    }

    // 2. Merge Digital Orders fetched in parallel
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

  async _fetchOrdersPage(url, diag = null) {
    const orders = [];
    try {
      if (diag) diag.pagesChecked++;
      const res = await this._fetchHtmlWithTabFallback(url);
      if (diag && res.via === "tabProxy") diag.viaTabProxy = true;
      if (diag && res.redirectedToSignin) diag.redirectedToSignin = true;
      if (diag && res.usedLiveDom) diag.usedLiveDom = true;
      if (diag && typeof res.rawOrderIdHits === "number") {
        diag.rawOrderIdHits = (diag.rawOrderIdHits || 0) + res.rawOrderIdHits;
      }
      if (!res.ok) return orders;

      // Prefer native C++ DOMParser extraction performed directly inside amazonProxy.js when available
      if (Array.isArray(res.parsedOrders) && res.parsedOrders.length > 0) {
        return res.parsedOrders.map(raw => {
          const items = (raw.items || []).map(
            it => new AmazonItem({ title: it.title, price: it.unitPrice ?? it.price, quantity: it.quantity || 1 })
          );
          if (items.length === 1 && items[0].price === null && raw.totalAmount !== null) {
            items[0].price = raw.totalAmount;
            items[0].unitPrice = raw.totalAmount / (items[0].quantity || 1);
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
      }

      if (!res.html) return orders;
      return this._parseOrdersHtml(res.html);
    } catch (e) {
      console.error("Error fetching Amazon orders:", e);
      return orders;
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
      const dateEl = card.querySelector(".order-date-invoice-item span:last-child, .order-info .order-date-invoice-item, .a-color-secondary");
      const orderDate = parseOrderDate(dateEl?.textContent || cardText);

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

  /**
   * Fetch Amazon payments transactions feed (/cpe/yourpayments/transactions)
   * to deterministically map per-shipment card charges and gift-card net charges to order IDs.
   * @returns {Promise<Array<{orderId: string, amount: number, isRefund: boolean, date: Date|null, last4: string|null, cardBrand: string|null}>>}
   */
  async fetchPaymentsFeed({ onProgress = null } = {}) {
    try {
      onProgress?.("Amazon: fetching payment transactions feed (/cpe/yourpayments/transactions)...");
      const res = await this._fetchHtmlWithTabFallback(`${this.baseUrl}/cpe/yourpayments/transactions`);
      if (!res.ok || !res.html) {
        onProgress?.("Amazon: payment transactions feed unavailable or signed out (continuing with order cards).");
        return [];
      }

      const parsed = this._parsePaymentsFeedHtml(res.html);
      onProgress?.(`Amazon: parsed ${parsed.length} payment swipe/refund entries.`);
      return parsed;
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
      } catch (e) { logDiag("amazonClient:412", e); }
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

  /**
   * Fetch and parse Amazon's printable order summary (`/gp/css/summary/print.html?orderID=...`)
   * to recover exact per-item unit prices, tax, shipping, gift card deductions, and per-shipment
   * credit card charges when summary cards omit item prices.
   */
  async fetchOrderInvoiceDetails(orderId) {
    if (!orderId) return null;
    const urls = [
      `${this.baseUrl}/gp/css/summary/print.html?orderID=${encodeURIComponent(orderId)}`,
      `${this.baseUrl}/gp/your-account/order-details?orderID=${encodeURIComponent(orderId)}`,
    ];
    for (const url of urls) {
      try {
        const res = await this._fetchHtmlWithTabFallback(url);
        if (!res.ok || !res.html) continue;
        const parsed = this._parseInvoiceHtml(res.html, orderId);
        if (parsed && (parsed.items.length > 0 || parsed.totalAmount !== null || parsed.swipes.length > 0)) {
          return parsed;
        }
      } catch (e) { logDiag("amazonClient:468", e); }
    }
    return null;
  }

  _parseInvoiceHtml(html, orderId = "") {
    if (!html) return null;
    const doc = parseHtmlDocument(html);
    const fullText = doc.textContent || html.replace(/<[^>]+>/g, " ");

    const subtotal = parseLabeledAmount(fullText, "(?:Item\\(s\\)\\s*Subtotal|Subtotal)");
    const shipping = parseLabeledAmount(fullText, "(?:Shipping\\s*&\\s*Handling|Shipping)");
    const tax = parseLabeledAmount(fullText, "(?:Estimated\\s+tax\\s+to\\s+be\\s+collected|Total\\s+Tax|Tax\\s+Collected)");
    const giftCardAmount = parseLabeledAmount(fullText, "(?:Gift\\s+Card\\s+Amount|Gift\\s+Card|Rewards\\s+Points)");
    const totalAmount = parseLabeledAmount(fullText, "(?:Grand\\s+Total|Order\\s+Total)");
    const tip = parseLabeledAmount(fullText, "(?:Delivery\\s+Tip|Driver\\s+Tip)");

    const items = [];
    // 1. Classic Amazon printable invoice rows ("1 of: Product Name" ... "$14.99")
    const trNodes = doc.querySelectorAll("tr");
    for (const tr of trNodes) {
      const rowText = (tr.textContent || "").replace(/\s+/g, " ").trim();
      const qtyTitleMatch = rowText.match(/\b(\d+)\s+of:\s+(.+?)(?:\s+Sold by:|\s+Supplied by:|\s+Condition:|\s+\$[0-9]|$)/i);
      if (!qtyTitleMatch) continue;
      const quantity = parseInt(qtyTitleMatch[1], 10) || 1;
      const title = qtyTitleMatch[2].trim();
      const priceMatches = rowText.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2}))/g);
      const unitPrice = priceMatches && priceMatches.length > 0
        ? parseFloat(priceMatches[priceMatches.length - 1].replace(/[$,]/g, ""))
        : null;
      if (title) {
        items.push(new AmazonItem({ title, unitPrice, price: unitPrice, quantity }));
      }
    }

    // 2. Modern CSA printable invoice item blocks ([data-component="purchasedItems"] / .a-fixed-left-grid)
    if (items.length === 0) {
      const itemBlocks = doc.querySelectorAll(
        "[data-component='purchasedItems'] .a-fixed-left-grid, .od-shipments .a-fixed-left-grid, .yohtmlc-item"
      );
      for (const block of itemBlocks) {
        const titleEl = block.querySelector("a.a-link-normal, .yohtmlc-product-title, [data-component='itemTitle']");
        const title = titleEl ? titleEl.textContent.replace(/\s+/g, " ").trim() : "";
        if (!title) continue;
        const priceEl = block.querySelector(".a-price .a-offscreen, .a-color-price, .yohtmlc-item-price, [data-component='unitPrice']");
        const unitPrice = parseMoney(priceEl?.textContent || block.textContent);
        const qtyEl = block.querySelector(".od-item-view-qty, .item-view-qty, .product-image-qty");
        const parsedQty = qtyEl ? parseInt(qtyEl.textContent.replace(/[^0-9]/g, ""), 10) : 1;
        const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;
        items.push(new AmazonItem({ title, unitPrice, price: unitPrice, quantity }));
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
      subtotal,
      shipping,
      tax,
      giftCardAmount,
      totalAmount,
      tip,
      items,
      swipes,
      paymentMethod,
    };
  }
}
