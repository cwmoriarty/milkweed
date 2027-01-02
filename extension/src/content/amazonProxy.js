/**
 * Content Script for www.amazon.com.
 * Uses Safari's native C++ DOMParser and same-origin hidden iframes inside the
 * authenticated www.amazon.com tab to:
 *   1. Attach SameSite=Lax / HttpOnly Amazon session cookies on order & invoice fetches,
 *   2. Extract order cards across classic, 2025 CSA/React, and 2026 `.order-header__header-list-item` layouts,
 *   3. Hydrate client-rendered `/your-orders/orders?timeFilter=year-YYYY&startIndex=N` pages via
 *      same-origin hidden iframes (`X-Frame-Options: SAMEORIGIN`) when raw SSR fetch returns an empty shell,
 *   4. Paginate `/cpe/yourpayments/transactions` across older payment swipe pages,
 *   5. Strip bulky <script>/<style>/<svg> tags so Safari IPC payloads stay small and fast.
 */

(function initAmazonSameSiteProxy() {
  if (globalThis.__milkweedAmazonProxyLoaded) return;
  globalThis.__milkweedAmazonProxyLoaded = true;
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.runtime?.onMessage) return;
  if (globalThis.location?.origin && globalThis.location.origin !== "https://www.amazon.com") return;

  const ORDER_ID_RE = /\b(\d{3}-\d{7}-\d{7}|D\d{2}-\d{7}-\d{7})\b/;
  const ORDER_ID_GLOBAL_RE = /\b(\d{3}-\d{7}-\d{7}|D\d{2}-\d{7}-\d{7})\b/g;
  const MONEY_RE = /\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})/;
  const DATE_PATTERN_SRC =
    "(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?\\s+\\d{1,2},\\s+\\d{4}|\\d{1,2}\\s+[A-Za-z]+\\.?\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2}";
  const DATE_RE = new RegExp(`\\b(${DATE_PATTERN_SRC})\\b`, "i");
  const LABELED_ORDER_DATE_RE = new RegExp(
    `(?:Order\\s+placed|Subscription\\s+charged\\s+on|Ordered(?:\\s+on)?)\\s*:?\\s*(${DATE_PATTERN_SRC})\\b`,
    "i"
  );
  const EXPLICIT_ZERO_ORDERS_RE =
    /\b0\s+orders\s+placed\s+in\b|you\s+have\s+not\s+placed\s+any\s+orders|haven['’]t\s+placed\s+any\s+orders|no\s+orders\s+placed\s+in|all\s+of\s+your\s+orders\s+have\s+been\s+displayed/i;
  const HYDRATION_BOX_ID = "milkweed-amz-hydration-box";

  function isSigninUrl(url) {
    const raw = String(url || "");
    return (
      raw.includes("/ap/signin") ||
      /ap%2Fsignin/i.test(raw) ||
      raw.includes("/ax/claim") ||
      /ax%2Fclaim/i.test(raw) ||
      raw.includes("/nojavascript")
    );
  }

  function isSigninDoc(url, doc, rawHtml) {
    if (isSigninUrl(url)) return true;
    if (doc && typeof doc.querySelector === "function") {
      if (
        doc.querySelector(
          "form[name='signIn'], #ap_signin_form, input#ap_email, input#ap_email_login, input#ap_password"
        )
      ) {
        return true;
      }
      return false;
    }
    const sample = String(rawHtml || "").slice(0, 16000);
    return (
      sample.includes('name="signIn"') ||
      sample.includes("ap_signin_form") ||
      sample.includes('id="ap_email_login"')
    );
  }

  function hasExplicitZeroOrders(doc) {
    if (!doc) return false;
    const text = String(doc.body?.textContent || doc.textContent || "");
    return EXPLICIT_ZERO_ORDERS_RE.test(text);
  }

  function parseLabeledMoney(text, labelPattern) {
    if (!text) return null;
    const re = new RegExp(`\\b${labelPattern}[^$0-9]{0,25}:?\\s*-?\\$([0-9]{1,3}(?:,[0-9]{3})*\\.[0-9]{2})`, "i");
    const m = String(text).match(re);
    return m ? parseFloat(m[1].replace(/,/g, "")) : null;
  }

  function parseDeductionMoney(text, labelPattern) {
    if (!text) return null;
    // Match explicit payment-summary deduction lines ("Gift Card Amount: -$50.00", "Gift Card: -$20.00",
    // "Rewards Points -$5.00", "Promotional Credit: -$10.00") — never product titles like "Apple Gift Card - $50.00".
    const re = new RegExp(
      `\\b(?:${labelPattern})(?:\\s+(?:Amount|Applied|Balance|Credit))?\\s*(?::\\s*-?|-)\\$([0-9]{1,3}(?:,[0-9]{3})*\\.[0-9]{2})`,
      "i"
    );
    const m = String(text).match(re);
    return m ? parseFloat(m[1].replace(/,/g, "")) : null;
  }

  function extractHeaderText(card) {
    const headerNodes = card.querySelectorAll(
      ".order-header, .order-info, [data-component='orderHeader'], ul.order-header__header-list, li.order-header__header-list-item, .order-date-invoice-item, [data-component='orderDate'], .yohtmlc-order-total, [data-component='totalPrice']"
    );
    if (!headerNodes || headerNodes.length === 0) return "";
    return Array.from(headerNodes)
      .map((n) => (n.textContent || "").replace(/\s+/g, " ").trim())
      .join(" | ");
  }

  function extractOrderDateStrFromCard(card, cardText) {
    // 1. Labeled "Order placed" / "Subscription charged on" inside order header elements
    const headerText = extractHeaderText(card);
    if (headerText) {
      const labeledHeaderMatch = headerText.match(LABELED_ORDER_DATE_RE);
      if (labeledHeaderMatch) return labeledHeaderMatch[1];
    }

    // 2. Specific date cells (including Amazon's 2026 `li.order-header__header-list-item`)
    const specificDateNodes = card.querySelectorAll(
      ".order-date-invoice-item, [data-component='orderDate'], li.order-header__header-list-item, .order-header .a-color-secondary"
    );
    for (const el of specificDateNodes || []) {
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      const labeled = txt.match(LABELED_ORDER_DATE_RE);
      if (labeled) return labeled[1];
    }
    for (const el of specificDateNodes || []) {
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (/ship\s+to|total|order\s*#/i.test(txt) && !/order\s+placed|ordered|charged/i.test(txt)) {
        continue;
      }
      const dm = txt.match(DATE_RE);
      if (dm) return dm[1];
    }

    // 3. Labeled order date anywhere in card text
    const labeledCardMatch = cardText.match(LABELED_ORDER_DATE_RE);
    if (labeledCardMatch) return labeledCardMatch[1];

    // 4. Header-only unlabeled date fallback (never match inside product titles like "Published May 12, 2015")
    if (headerText) {
      const headerDateMatch = headerText.match(DATE_RE);
      if (headerDateMatch) return headerDateMatch[1];
    }

    // 5. Last resort: strip product item titles from card text before matching DATE_RE
    let strippedText = cardText;
    const itemLinks = card.querySelectorAll(
      ".yohtmlc-product-title, [data-component='itemTitle'], a[href*='/dp/'], a[href*='/gp/product/']"
    );
    for (const link of itemLinks || []) {
      const t = (link.textContent || "").replace(/\s+/g, " ").trim();
      if (t.length > 3) {
        strippedText = strippedText.split(t).join(" ");
      }
    }
    const fallbackMatch = strippedText.match(DATE_RE);
    return fallbackMatch ? fallbackMatch[1] : null;
  }

  function extractOrderTotalFromCard(card, cardText) {
    const TOTAL_LABEL_RE = "\\b(?:Grand\\s+Total|Order\\s+Total|Total(?!\\s+before\\s+tax))\\b";
    const headerText = extractHeaderText(card);
    if (headerText) {
      const headerLabeled = parseLabeledMoney(headerText, TOTAL_LABEL_RE);
      if (headerLabeled !== null) return headerLabeled;
    }

    const totalNodes = card.querySelectorAll(
      ".yohtmlc-order-total, [data-component='totalPrice'], li.order-header__header-list-item, .order-header .a-color-price"
    );
    for (const el of totalNodes || []) {
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      const labeled = parseLabeledMoney(txt, TOTAL_LABEL_RE);
      if (labeled !== null) return labeled;
    }

    const explicitTotalEl = card.querySelector(
      ".yohtmlc-order-total, [data-component='totalPrice'], .order-header .a-color-price"
    );
    if (explicitTotalEl?.textContent) {
      const m = explicitTotalEl.textContent.match(MONEY_RE);
      if (m) return parseFloat(m[1].replace(/,/g, ""));
    }

    return parseLabeledMoney(cardText, TOTAL_LABEL_RE);
  }

  function extractOrdersFromDom(doc) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const resultsById = new Map();

    // 1. Collect candidate card elements from known selectors + universal Order-ID ancestor climbing
    const candidateCards = [];
    const seenEls = new Set();

    const knownCards = doc.querySelectorAll(
      ".order-card, .js-order-card, [data-component='orderCard'], #orderCard, .order, .a-box-group"
    );
    for (const el of knownCards) {
      const txt = el.textContent || "";
      const allIds = txt.match(ORDER_ID_GLOBAL_RE) || [];
      const uniqueIds = new Set(allIds);
      if (uniqueIds.size === 1) {
        seenEls.add(el);
        candidateCards.push(el);
      }
    }

    // Universal fallback for newer CSA/React layouts without .order-card / .a-box-group
    if (candidateCards.length === 0) {
      const anchors = doc.querySelectorAll(
        "a[href*='orderID='], a[href*='orderId='], a[href*='orderNumber'], a[href*='order-details'], bdi, .yohtmlc-order-id"
      );
      for (const node of anchors) {
        const idMatch = (node.getAttribute?.("href") || node.textContent || "").match(ORDER_ID_RE);
        if (!idMatch) continue;
        let curr = node.parentElement || node.parent;
        let bestCard = null;
        while (curr && curr !== doc.body && curr !== doc.documentElement) {
          const txt = curr.textContent || "";
          const allIds = txt.match(ORDER_ID_GLOBAL_RE) || [];
          const uniqueIds = new Set(allIds);
          if (uniqueIds.size > 1) {
            break; // Climbed too high (into list container holding multiple orders)
          }
          if (MONEY_RE.test(txt) || DATE_RE.test(txt)) {
            bestCard = curr;
          }
          curr = curr.parentElement || curr.parent;
        }
        if (bestCard && !seenEls.has(bestCard)) {
          seenEls.add(bestCard);
          candidateCards.push(bestCard);
        }
      }
    }

    for (const card of candidateCards) {
      const cardText = (card.textContent || "").replace(/\s+/g, " ").trim();
      const detailAnchors = Array.from(
        card.querySelectorAll(
          "a[href*='order-details'], a[href*='order-summary'], a[href*='orderID='], a[href*='orderId='], a[href*='orderNumber']"
        )
      );
      const bestAnchor =
        detailAnchors.find((a) => {
          const h = a.getAttribute("href") || "";
          return h && !h.includes("print.html") && !h.includes("/dp/") && !h.includes("/gp/product/");
        }) || detailAnchors[0];
      const linkHref = bestAnchor?.getAttribute("href") || "";
      const decodedHref = (() => {
        try {
          return decodeURIComponent(linkHref);
        } catch (_) {
          return linkHref;
        }
      })();
      const dirSpan = card.querySelector(".yohtmlc-order-id span[dir='ltr'], .yohtmlc-order-id span:last-child");
      const idMatch =
        decodedHref.match(ORDER_ID_RE) ||
        (dirSpan?.textContent || "").match(ORDER_ID_RE) ||
        cardText.match(ORDER_ID_RE);
      if (!idMatch) continue;
      const orderId = idMatch[1];
      if (resultsById.has(orderId)) continue;

      let orderUrl = "";
      if (linkHref) {
        try {
          orderUrl = new URL(linkHref, "https://www.amazon.com").href;
        } catch (_) {
          orderUrl = "";
        }
      }
      if (!orderUrl) {
        orderUrl = `https://www.amazon.com/your-orders/order-details?orderID=${encodeURIComponent(orderId)}`;
      }

      const orderDateStr = extractOrderDateStrFromCard(card, cardText);
      const totalAmount = extractOrderTotalFromCard(card, cardText);
      const giftCardAmount = parseDeductionMoney(cardText, "Gift Card|Gift Certificate|Reward(?:s)? Points|Promotional Credit|Courtesy Credit");
      const tipAmount = parseLabeledMoney(cardText, "(?:Delivery\\s+Tip|Driver\\s+Tip)");

      const items = [];
      const seenTitles = new Set();
      const itemLinks = card.querySelectorAll(
        ".yohtmlc-product-title, [data-component='itemTitle'] a, [data-component='itemTitle'], [data-component='purchasedItems'] a[href*='/dp/'], [data-component='purchasedItems'] a[href*='/gp/product/'], a[href*='/dp/'], a[href*='/gp/product/']"
      );
      for (const link of itemLinks) {
        const title = (link.textContent || "").replace(/\s+/g, " ").trim();
        if (!title || title.length < 2) continue;
        if (
          /^(?:buy it again|view your item|write a product review|archive order|order details|view order details|invoice)$/i.test(
            title
          )
        ) {
          continue;
        }
        const key = title.toLowerCase();
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);

        const parentEl = link.parentElement || link.parent;
        const itemContainer =
          (typeof link.closest === "function"
            ? link.closest(".yohtmlc-item, .a-fixed-left-grid")
            : null) ||
          parentEl?.parentElement ||
          parentEl?.parent ||
          parentEl;
        const priceEl = itemContainer?.querySelector?.(
          ".a-price .a-offscreen, .yohtmlc-item-price, .a-color-price, [data-component='unitPrice']"
        );
        const priceMatch = (priceEl?.textContent || "").match(MONEY_RE);
        const unitPrice = priceMatch ? parseFloat(priceMatch[1].replace(/,/g, "")) : null;

        const qtyEl = itemContainer?.querySelector?.(".item-view-qty, .product-image-qty, .od-item-view-qty");
        const parsedQty = qtyEl ? parseInt(qtyEl.textContent.replace(/[^0-9]/g, ""), 10) : 1;
        const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;

        items.push({ title, price: unitPrice, unitPrice, quantity });
      }

      resultsById.set(orderId, {
        orderId,
        orderUrl,
        orderDateStr,
        totalAmount,
        giftCardAmount,
        tip: tipAmount,
        items,
      });
    }

    return Array.from(resultsById.values());
  }

  function getOrCreateHydrationBox() {
    const hostDoc = globalThis.document;
    if (!hostDoc?.body || typeof hostDoc.createElement !== "function") return null;
    let box = typeof hostDoc.getElementById === "function" ? hostDoc.getElementById(HYDRATION_BOX_ID) : null;
    if (!box) {
      box = hostDoc.createElement("div");
      box.setAttribute?.("id", HYDRATION_BOX_ID);
      if (box.style) {
        box.style.cssText =
          "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:-9999px;overflow:hidden;";
      }
      hostDoc.body.appendChild(box);
    }
    return box;
  }

  function cleanupHydrationBoxIfEmpty() {
    const hostDoc = globalThis.document;
    const box = typeof hostDoc?.getElementById === "function" ? hostDoc.getElementById(HYDRATION_BOX_ID) : null;
    if (box && (!box.children || box.children.length === 0)) {
      box.remove?.();
    }
  }

  /**
   * Load an Amazon order-history URL inside a hidden same-origin iframe (`X-Frame-Options: SAMEORIGIN`)
   * so Amazon's client-side CSA/React bundle hydrates the order cards into `iframe.contentDocument`.
   */
  async function hydrateOrderPageViaIframe(targetUrl, timeoutMs = 9500) {
    const box = getOrCreateHydrationBox();
    if (!box) {
      return { redirectedToSignin: false, orders: [], explicitZeroOrders: false, hydratedViaIframe: false };
    }

    const iframe = globalThis.document.createElement("iframe");
    iframe.setAttribute?.("aria-hidden", "true");
    if (iframe.style) {
      iframe.style.cssText = "width:1024px;height:800px;border:0;visibility:hidden;";
    }
    box.appendChild(iframe);
    iframe.src = targetUrl;

    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    try {
      while (Date.now() < deadline) {
        const elapsed = Date.now() - startedAt;
        const stepMs = elapsed < 450 ? 45 : 220;
        await new Promise((r) => setTimeout(r, stepMs));

        let iframeDoc = null;
        let iframeUrl = "";
        try {
          iframeDoc = iframe.contentDocument;
          iframeUrl = String(iframe.contentWindow?.location?.href || iframeDoc?.URL || "");
        } catch (_) {
          // Transient cross-redirect security state
          continue;
        }
        if (!iframeDoc || iframeUrl === "about:blank") continue;

        if (isSigninDoc(iframeUrl, iframeDoc, "")) {
          return { redirectedToSignin: true, orders: [], explicitZeroOrders: false, hydratedViaIframe: true };
        }

        const orders = extractOrdersFromDom(iframeDoc);
        if (orders.length > 0) {
          // Brief settle tick in case sibling cards in the same React commit are still mounting
          await new Promise((r) => setTimeout(r, 80));
          let settledOrders = orders;
          try {
            const retry = extractOrdersFromDom(iframe.contentDocument);
            if (retry.length >= orders.length) settledOrders = retry;
          } catch (_) {}
          return {
            redirectedToSignin: false,
            orders: settledOrders,
            explicitZeroOrders: false,
            hydratedViaIframe: true,
          };
        }

        if (iframeDoc.readyState === "complete" && hasExplicitZeroOrders(iframeDoc)) {
          return { redirectedToSignin: false, orders: [], explicitZeroOrders: true, hydratedViaIframe: true };
        }
      }
    } finally {
      try {
        iframe.remove?.();
      } catch (_) {}
      cleanupHydrationBoxIfEmpty();
    }

    return { redirectedToSignin: false, orders: [], explicitZeroOrders: false, hydratedViaIframe: false };
  }

  function extractPaymentsFromDom(doc) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const entries = [];
    const seen = new Set();

    // Strategy 1: classic & modern transaction rows (never match page-level .pmts-portal-component wrapper)
    const rows = doc.querySelectorAll(
      ".apx-transaction-line-item-container, [data-testid='transaction-row'], .transactions-line-item"
    );
    for (const row of rows) {
      const text = (row.textContent || "").replace(/\s+/g, " ").trim();
      const allIds = text.match(ORDER_ID_GLOBAL_RE) || [];
      const uniqueIds = new Set(allIds);
      if (uniqueIds.size !== 1) continue;
      const idMatch = [allIds[0], allIds[0]];
      const amtMatch =
        text.match(/([+-])\s*\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})/) ||
        text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})/);
      if (!amtMatch) continue;
      const isRefund = amtMatch[1] === "+" || (amtMatch[1] !== "-" && /refund/i.test(text));
      const numStr = amtMatch[2] || amtMatch[1];
      const amount = parseFloat(numStr.replace(/,/g, ""));
      if (!Number.isFinite(amount)) continue;

      let dateStr = (text.match(DATE_RE) || [])[1] || null;
      if (!dateStr) {
        // Check preceding `.transaction-date-container` sibling
        let container = row.parentElement;
        while (container && container !== doc.body) {
          const prev = container.previousElementSibling;
          const prevMatch = (prev?.textContent || "").match(DATE_RE);
          if (prevMatch) {
            dateStr = prevMatch[1];
            break;
          }
          container = container.parentElement;
        }
      }

      const cardMatch =
        text.match(/(Visa|Mastercard|Amex|American Express|Discover|Prime Store Card)[^\d]{0,16}(\d{4})\b/i) ||
        text.match(/\*{2,4}(\d{4})\b/);
      const last4 = cardMatch ? cardMatch[cardMatch.length - 1] : null;
      const cardBrand = cardMatch && cardMatch.length > 2 ? cardMatch[1] : null;

      // Preserve per-page multiplicity for identical same-day split-shipment swipes
      const baseKey = `${idMatch[1]}|${amount}|${isRefund}|${dateStr || ""}|${last4 || ""}`;
      const occ = (seen.get?.(baseKey) || 0) + 1;
      if (typeof seen.set === "function") seen.set(baseKey, occ);
      entries.push({ orderId: idMatch[1], amount, isRefund, dateStr, last4, cardBrand, _occ: occ });
    }
    return entries;
  }

  async function hydratePaymentsViaIframe({ maxPages = 12, cutoffMs = 0 } = {}) {
    const box = getOrCreateHydrationBox();
    if (!box) return { ok: false, entries: [] };

    const iframe = globalThis.document.createElement("iframe");
    iframe.setAttribute?.("aria-hidden", "true");
    if (iframe.style) {
      iframe.style.cssText = "width:1024px;height:900px;border:0;visibility:hidden;";
    }
    box.appendChild(iframe);
    iframe.src = "https://www.amazon.com/cpe/yourpayments/transactions";

    const collected = new Map();
    const mergePage = (list) => {
      let added = 0;
      let newestMs = -Infinity;
      for (const item of list) {
        const key = `${item.orderId}|${item.amount}|${item.isRefund}|${item.dateStr || ""}|${item.last4 || ""}|#${item._occ || 1}`;
        if (!collected.has(key)) {
          collected.set(key, item);
          added += 1;
        }
        if (item.dateStr) {
          const ms = Date.parse(item.dateStr);
          if (!isNaN(ms) && ms > newestMs) newestMs = ms;
        }
      }
      return { added, newestMs };
    };

    try {
      for (let page = 0; page < maxPages; page++) {
        // Wait for transactions to hydrate on this page; on page > 0 wait for at least one NEW key
        let pageEntries = [];
        const pollDeadline = Date.now() + 5500;
        while (Date.now() < pollDeadline) {
          await new Promise((r) => setTimeout(r, 250));
          let iframeDoc = null;
          let iframeHref = "";
          try {
            iframeDoc = iframe.contentDocument;
            iframeHref = String(iframe.contentWindow?.location?.href || "");
          } catch (_) {
            continue;
          }
          if (!iframeDoc) continue;
          if (isSigninDoc(iframeHref, iframeDoc, "")) {
            return { ok: false, redirectedToSignin: true, entries: [] };
          }
          const currentEntries = extractPaymentsFromDom(iframeDoc);
          const hasFresh =
            page === 0
              ? currentEntries.length > 0
              : currentEntries.some(
                  (item) =>
                    !collected.has(
                      `${item.orderId}|${item.amount}|${item.isRefund}|${item.dateStr || ""}|${item.last4 || ""}|#${item._occ || 1}`
                    )
                );
          if (hasFresh) {
            await new Promise((r) => setTimeout(r, 150));
            try {
              pageEntries = extractPaymentsFromDom(iframe.contentDocument) || currentEntries;
            } catch (_) {
              pageEntries = currentEntries;
            }
            break;
          }
        }
        if (pageEntries.length === 0) break;
        const { added, newestMs } = mergePage(pageEntries);
        if (page > 0 && added === 0) break;
        if (cutoffMs > 0 && newestMs > -Infinity && newestMs < cutoffMs) break;

        // Advance via Next button or infinite-scroll trigger
        let iframeDoc = null;
        try {
          iframeDoc = iframe.contentDocument;
        } catch (_) {
          break;
        }
        if (!iframeDoc) break;
        const nextBtn =
          iframeDoc.querySelector(
            "input[name*='DefaultNextPageNavigationEvent'], [data-testid='next-page'], button[aria-label*='Next' i]"
          ) ||
          Array.from(iframeDoc.querySelectorAll("button, a, input[type='submit']")).find((el) => {
            const label = (el.value || el.textContent || "").replace(/\s+/g, " ").trim();
            return /^next(?:\s+page)?$/i.test(label) && !el.disabled && el.getAttribute("aria-disabled") !== "true";
          });

        if (nextBtn && typeof nextBtn.click === "function") {
          nextBtn.click();
          await new Promise((r) => setTimeout(r, 550));
        } else {
          const txLinks = iframeDoc.querySelectorAll("a[data-testid='transaction-link'], .apx-transaction-line-item-container");
          const lastLink = txLinks && txLinks.length > 0 ? txLinks[txLinks.length - 1] : null;
          if (lastLink && typeof lastLink.scrollIntoView === "function") {
            lastLink.scrollIntoView();
            await new Promise((r) => setTimeout(r, 650));
          } else {
            break;
          }
        }
      }
      return { ok: true, entries: Array.from(collected.values()) };
    } finally {
      try {
        iframe.remove?.();
      } catch (_) {}
      cleanupHydrationBoxIfEmpty();
    }
  }

  function compactCleanHtml(doc) {
    if (!doc?.body) return "";
    if (typeof doc.body.cloneNode !== "function") {
      return String(doc.body.textContent || "");
    }
    const clone = doc.body.cloneNode(true);
    for (const junk of clone.querySelectorAll("script, style, svg, noscript, iframe, header, nav, footer")) {
      junk.remove?.();
    }
    return clone.innerHTML || "";
  }

  const ALLOWED_AMAZON_PATH_PREFIXES = [
    "/your-orders/",
    "/gp/your-account/order-history",
    "/gp/your-account/order-details",
    "/gp/css/summary/print.html",
    "/gp/css/order-details",
    "/gp/legacy/order-details",
    "/gp/digital/",
    "/cpe/yourpayments/",
    "/gp/cpc/homepage",
    "/fopo/",
    "/uff/",
    "/wholefoods/",
  ];

  function parseAllowedAmazonTargetUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== "https:" || u.hostname !== "www.amazon.com") return null;
      return ALLOWED_AMAZON_PATH_PREFIXES.some((prefix) => u.pathname.startsWith(prefix)) ? u : null;
    } catch (_) {
      return null;
    }
  }

  function extractSafeAmazonEmail(doc) {
    let visibleText = "";
    const attrParts = [];
    try {
      if (doc?.body) {
        if (typeof doc.body.cloneNode === "function") {
          const clone = doc.body.cloneNode(true);
          for (const junk of clone.querySelectorAll?.("script, style, svg, noscript, template, iframe") || []) {
            junk.remove?.();
          }
          visibleText = String(clone.textContent || "");
        } else {
          visibleText = String(doc.body.textContent || "");
        }
      }
      for (const inp of doc?.querySelectorAll?.("input[value]") || []) {
        const v = String(inp?.getAttribute?.("value") || "");
        if (v.includes("@")) attrParts.push(v);
      }
    } catch (_) {}
    const combinedText = [...attrParts, visibleText].join(" ");
    const matches = combinedText.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi) || [];
    for (const addr of matches) {
      const lower = addr.toLowerCase();
      const domain = lower.split("@")[1] || "";
      if (/^\d+x\./i.test(domain)) continue;
      const tld = domain.split(".").pop() || "";
      if (/^(?:png|jpg|jpeg|gif|webp|svg|ico|avif|css|js|mjs|json|woff2?|ttf|eot|map|mp4|pdf)$/i.test(tld)) continue;
      if (/@(?:[\w.-]+\.)?(?:amazon\.com|amazonsupport\.com|media-amazon\.com|ssl-images-amazon\.com|kindle\.com|example\.com|w3\.org|schema\.org)$/i.test(lower)) continue;
      if (/^(?:noreply|no-reply|donotreply)@/.test(lower)) continue;
      return lower;
    }
    return null;
  }

  function isTrustedExtensionSender(sender) {
    if (!sender || typeof sender !== "object") return false;
    const runtimeId = browserAPI.runtime?.id;
    if (runtimeId && sender.id && sender.id !== runtimeId) return false;
    const rawUrl = String(sender.url || sender.origin || sender.tab?.url || "");
    if (rawUrl) {
      if (/^(?:https?|file|about|data|blob|ftp):/i.test(rawUrl)) return false;
      const extBase = String(browserAPI.runtime?.getURL?.("") || "").replace(/\/+$/, "");
      if (extBase) {
        const lowerRaw = rawUrl.toLowerCase();
        const lowerBase = extBase.toLowerCase();
        if (lowerRaw !== lowerBase && !lowerRaw.startsWith(`${lowerBase}/`)) return false;
      }
      return true;
    }
    if (!runtimeId || sender.id !== runtimeId) return false;
    if (sender.tab) return false;
    return true;
  }

  browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isTrustedExtensionSender(sender)) return false;

    if (message?.type === "AMAZON_PAYMENTS_HYDRATE") {
      const p = hydratePaymentsViaIframe({
        maxPages: Number(message.maxPages) || 12,
        cutoffMs: Number(message.cutoffMs) || 0,
      }).catch((err) => ({ ok: false, entries: [], error: err?.message || String(err) }));
      if (typeof globalThis.browser !== "undefined") return p;
      p.then((res) => sendResponse?.(res));
      return true;
    }

    if (message?.type !== "AMAZON_FETCH_PROXY") {
      return false;
    }

    const runFetch = async () => {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 20_000) : null;
      try {
        const targetUrl = String(message.url || "");
        const parsedTargetUrl = parseAllowedAmazonTargetUrl(targetUrl);
        if (!parsedTargetUrl) {
          return { ok: false, status: 400, error: "Invalid Amazon URL" };
        }
        const targetPath = parsedTargetUrl.pathname;

        const method = String(message.method || "GET").toUpperCase();
        if (method !== "GET" && method !== "POST") {
          return { ok: false, status: 405, error: "Invalid method" };
        }
        if (method === "POST" && !targetPath.startsWith("/cpe/yourpayments/")) {
          return { ok: false, status: 405, error: "POST only allowed on payments feed" };
        }

        const fetchOpts = {
          method,
          credentials: "include",
          signal: controller?.signal,
        };
        if (message.headers && typeof message.headers === "object") {
          fetchOpts.headers = message.headers;
        }
        if (method === "POST" && message.body != null) {
          fetchOpts.body = String(message.body);
        }

        const resp = await fetch(targetUrl, fetchOpts);
        if (resp.url && !resp.url.startsWith("https://www.amazon.com/")) {
          return { ok: false, status: resp.status, finalUrl: resp.url, redirectedToSignin: isSigninUrl(resp.url), html: "", parsedOrders: [] };
        }
        const rawHtml = await resp.text();
        const doc = new DOMParser().parseFromString(rawHtml, "text/html");
        const redirectedToSignin = isSigninDoc(resp.url, doc, rawHtml);
        if (redirectedToSignin) {
          return {
            ok: false,
            status: resp.status,
            finalUrl: resp.url || targetUrl,
            redirectedToSignin: true,
            html: "",
            parsedOrders: [],
          };
        }

        let parsedOrders = [];
        let usedLiveDom = false;
        let hydratedViaIframe = false;
        let explicitZeroOrders = false;
        const isOrdersListTarget =
          method === "GET" &&
          (targetPath.startsWith("/your-orders/orders") ||
            targetPath.startsWith("/gp/your-account/order-history"));

        if (isOrdersListTarget) {
          parsedOrders = extractOrdersFromDom(doc);
          explicitZeroOrders = parsedOrders.length === 0 && hasExplicitZeroOrders(doc);

          const isFirstPage = !targetUrl.includes("startIndex=") || targetUrl.includes("startIndex=0");
          const livePath = String(globalThis.location?.pathname || "");
          const liveSearch = String(globalThis.location?.search || "");
          const isUnfilteredLiveOrdersList =
            (livePath === "/your-orders/orders" || livePath === "/gp/your-account/order-history") &&
            !/[?&](?:search|orderID|orderId|archived|opt=digital|orderFilter=digital|digitalOrders=1)=?/i.test(liveSearch) &&
            (!liveSearch.includes("startIndex=") || /[?&]startIndex=0(?:&|$)/.test(liveSearch));
          const onOrdersTab = isUnfilteredLiveOrdersList;
          const yearOf = (u) => {
            const m = String(u || "").match(/(?:timeFilter|orderFilter)=year-(\d{4})/);
            return m ? Number(m[1]) : null;
          };
          const requestedYear = yearOf(targetUrl);
          const liveYear = yearOf(liveSearch);
          const isDigitalOnly =
            targetUrl.includes("orderFilter=digital") ||
            targetUrl.includes("opt=digital") ||
            targetUrl.includes("digitalOrders=1");
          const hasOtherLiveTimeFilter =
            liveYear === null && /[?&](?:timeFilter|orderFilter)=(?!year-)/i.test(liveSearch);
          const sameYear =
            !isDigitalOnly &&
            !hasOtherLiveTimeFilter &&
            (requestedYear === liveYear || (requestedYear === null && liveYear === null));

          if (parsedOrders.length === 0 && !explicitZeroOrders && isFirstPage && onOrdersTab && sameYear) {
            const liveOrders = extractOrdersFromDom(globalThis.document);
            if (liveOrders.length > 0) {
              parsedOrders = liveOrders;
              usedLiveDom = true;
            }
          }

          // When raw SSR fetch returned an unhydrated CSA/React shell (e.g. Page 2+ of current year
          // or ANY page of 2025, 2024, 2023, 2022, 2021), hydrate via a hidden same-origin iframe!
          if (parsedOrders.length === 0 && !explicitZeroOrders && message.allowIframeHydration !== false) {
            const iframeRes = await hydrateOrderPageViaIframe(targetUrl);
            if (iframeRes.redirectedToSignin) {
              return {
                ok: false,
                status: resp.status,
                finalUrl: targetUrl,
                redirectedToSignin: true,
                html: "",
                parsedOrders: [],
              };
            }
            if (iframeRes.orders.length > 0) {
              parsedOrders = iframeRes.orders;
              hydratedViaIframe = true;
            } else if (iframeRes.explicitZeroOrders) {
              explicitZeroOrders = true;
              hydratedViaIframe = true;
            }
          }
        }

        // Preserve embedded JSON transactionList on /cpe/yourpayments/transactions before stripping scripts
        let paymentsJsonSnippet = "";
        if (targetPath.startsWith("/cpe/yourpayments/transactions")) {
          const jm = rawHtml.match(/"transactionList":\[[\s\S]*?\],"commonOrderDisplayStrings"/);
          if (jm) paymentsJsonSnippet = `<script type="application/json">${jm[0]}</script>`;
        }

        const cleanHtml = paymentsJsonSnippet + compactCleanHtml(doc);
        const rawOrderIdHits = (rawHtml.match(ORDER_ID_GLOBAL_RE) || []).length;
        // Only extract account email from Communication Preferences (`/gp/cpc/homepage`),
        // never from order-history pages where scripts/widgets/vendors can contain unrelated addresses.
        const accountEmail = targetPath.startsWith("/gp/cpc/homepage")
          ? extractSafeAmazonEmail(doc)
          : null;

        return {
          ok: resp.ok,
          status: resp.status,
          finalUrl: resp.url || targetUrl,
          redirectedToSignin: false,
          usedLiveDom,
          hydratedViaIframe,
          explicitZeroOrders,
          rawOrderIdHits,
          accountEmail,
          parsedOrders,
          html: cleanHtml,
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          error: err?.name === "AbortError" ? "Amazon proxy fetch timed out" : (err?.message || String(err)),
        };
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    };

    if (typeof globalThis.browser !== "undefined") {
      return runFetch();
    }
    runFetch().then((res) => sendResponse?.(res));
    return true;
  });
})();
