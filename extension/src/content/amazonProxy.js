/**
 * Content Script for www.amazon.com.
 * Uses Safari's native C++ DOMParser inside the authenticated www.amazon.com tab to:
 *   1. Attach SameSite=Lax / HttpOnly Amazon session cookies on order & invoice fetches,
 *   2. Extract order cards across both classic and modern CSA/React Amazon layouts,
 *   3. Fall back to the live hydrated tab DOM if an SSR fetch returns an unhydrated shell,
 *   4. Strip bulky <script>/<style>/<svg> tags so Safari IPC payloads stay small and fast.
 */

(function initAmazonSameSiteProxy() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.runtime?.onMessage) return;

  const ORDER_ID_RE = /\b(\d{3}-\d{7}-\d{7}|D\d{2}-\d{7}-\d{7})\b/;
  const ORDER_ID_GLOBAL_RE = /\b(\d{3}-\d{7}-\d{7}|D\d{2}-\d{7}-\d{7})\b/g;
  const MONEY_RE = /\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})/;
  const DATE_RE = /\b((?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},\s+\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4}|\d{4}-\d{2}-\d{2})\b/i;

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
    if (doc) {
      if (doc.querySelector("form[name='signIn'], #ap_signin_form, input#ap_email, input#ap_email_login, input#ap_password")) {
        return true;
      }
      return false;
    }
    const sample = String(rawHtml || "").slice(0, 12000);
    return sample.includes('name="signIn"') || sample.includes("ap_signin_form") || sample.includes('id="ap_email_login"');
  }

  function parseLabeledMoney(text, labelPattern) {
    if (!text) return null;
    const re = new RegExp(`${labelPattern}[^$0-9]{0,30}-?\\$([0-9]{1,3}(?:,[0-9]{3})*\\.[0-9]{2})`, "i");
    const m = String(text).match(re);
    return m ? parseFloat(m[1].replace(/,/g, "")) : null;
  }

  function extractOrdersFromDom(doc) {
    if (!doc) return [];
    const resultsById = new Map();

    // 1. Collect candidate card elements from known selectors + universal Order-ID ancestor climbing
    const candidateCards = [];
    const seenEls = new Set();

    const knownCards = doc.querySelectorAll(
      ".order-card, .js-order-card, [data-component='orderCard'], .order, .a-box-group"
    );
    for (const el of knownCards) {
      if (ORDER_ID_RE.test(el.textContent || "")) {
        seenEls.add(el);
        candidateCards.push(el);
      }
    }

    // Universal fallback for newer CSA/React layouts without .order-card / .a-box-group
    if (candidateCards.length === 0) {
      const anchors = doc.querySelectorAll(
        "a[href*='orderID='], a[href*='orderId='], a[href*='order-details'], bdi, .yohtmlc-order-id"
      );
      for (const node of anchors) {
        const idMatch = (node.getAttribute?.("href") || node.textContent || "").match(ORDER_ID_RE);
        if (!idMatch) continue;
        const oid = idMatch[1];
        let curr = node.parentElement;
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
          curr = curr.parentElement;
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
          "a[href*='order-details'], a[href*='order-summary'], a[href*='orderID='], a[href*='orderId=']"
        )
      );
      const bestAnchor =
        detailAnchors.find(a => {
          const h = a.getAttribute("href") || "";
          return h && !h.includes("print.html") && !h.includes("/dp/") && !h.includes("/gp/product/");
        }) || detailAnchors[0];
      const linkHref = bestAnchor?.getAttribute("href") || "";
      const idMatch = linkHref.match(ORDER_ID_RE) || cardText.match(ORDER_ID_RE);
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

      const dateEl = card.querySelector(
        ".order-date-invoice-item, [data-component='orderDate'], .order-header .a-color-secondary"
      );
      const dateMatch = (dateEl?.textContent || "").match(DATE_RE) || cardText.match(DATE_RE);
      const orderDateStr = dateMatch ? dateMatch[1] : null;

      const totalEl = card.querySelector(
        ".yohtmlc-order-total, [data-component='totalPrice'], .order-header .a-color-price"
      );
      const totalAmount =
        parseLabeledMoney(cardText, "(?:Total|Order Total|Grand Total)") ??
        (totalEl?.textContent?.match(MONEY_RE)
          ? parseFloat(totalEl.textContent.match(MONEY_RE)[1].replace(/,/g, ""))
          : null);

      const giftCardAmount = parseLabeledMoney(cardText, "(?:Gift Card|Gift Certificate|Rewards Points)");
      const tipAmount = parseLabeledMoney(cardText, "(?:Delivery Tip|Driver Tip)");

      const items = [];
      const seenTitles = new Set();
      const itemLinks = card.querySelectorAll(
        ".yohtmlc-product-title, [data-component='itemTitle'] a, [data-component='purchasedItems'] a[href*='/dp/'], [data-component='purchasedItems'] a[href*='/gp/product/'], a[href*='/dp/'], a[href*='/gp/product/']"
      );
      for (const link of itemLinks) {
        const title = (link.textContent || "").replace(/\s+/g, " ").trim();
        if (!title || title.length < 2) continue;
        if (/^(?:buy it again|view your item|write a product review|archive order|order details|invoice)$/i.test(title)) {
          continue;
        }
        const key = title.toLowerCase();
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);

        const itemContainer =
          link.closest(".yohtmlc-item, .a-fixed-left-grid, [data-component='purchasedItems']") ||
          link.parentElement?.parentElement ||
          link.parentElement;
        const containerText = (itemContainer?.textContent || "").replace(/\s+/g, " ");
        const priceEl = itemContainer?.querySelector(
          ".a-price .a-offscreen, .yohtmlc-item-price, .a-color-price, [data-component='unitPrice']"
        );
        const priceMatch = (priceEl?.textContent || "").match(MONEY_RE);
        const unitPrice = priceMatch ? parseFloat(priceMatch[1].replace(/,/g, "")) : null;

        const qtyEl = itemContainer?.querySelector(".item-view-qty, .product-image-qty, .od-item-view-qty");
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

  function compactCleanHtml(doc) {
    if (!doc?.body) return "";
    const clone = doc.body.cloneNode(true);
    for (const junk of clone.querySelectorAll("script, style, svg, noscript, iframe, header, nav, footer")) {
      junk.remove();
    }
    return clone.innerHTML;
  }

  browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender?.id && browserAPI.runtime?.id && sender.id !== browserAPI.runtime.id) return false;
    if (sender?.tab) return false;
    if (message?.type !== "AMAZON_FETCH_PROXY") {
      return false;
    }

    const runFetch = async () => {
      try {
        const targetUrl = String(message.url || "");
        if (!targetUrl.startsWith("https://www.amazon.com/")) {
          return { ok: false, status: 400, error: "Invalid Amazon URL" };
        }

        const resp = await fetch(targetUrl, {
          method: "GET",
          credentials: "include",
        });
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
        const isOrdersListTarget =
          targetUrl.includes("/your-orders/orders") || targetUrl.includes("/order-history");

        if (isOrdersListTarget) {
          parsedOrders = extractOrdersFromDom(doc);
          // If SSR returned a client-rendered shell with 0 cards and this tab is already on Your Orders,
          // also extract from the live hydrated tab DOM when requesting page 0!
          const isFirstPage = !targetUrl.includes("startIndex=") || targetUrl.includes("startIndex=0");
          const onOrdersTab =
            globalThis.location?.pathname?.includes("/your-orders") ||
            globalThis.location?.pathname?.includes("/order-history");
          // Only reuse the live tab DOM when it shows the same year that was requested
          const yearOf = (u) => {
            const m = String(u || "").match(/timeFilter=year-(\d{4})/);
            return m ? Number(m[1]) : null;
          };
          const requestedYear = yearOf(targetUrl);
          const liveYear = yearOf(globalThis.location?.search);
          const currentYear = new Date().getFullYear();
          const sameYear =
            requestedYear === liveYear ||
            (requestedYear === null && liveYear === null) ||
            (liveYear === null && requestedYear === currentYear);
          if (parsedOrders.length === 0 && isFirstPage && onOrdersTab && sameYear) {
            const liveOrders = extractOrdersFromDom(globalThis.document);
            if (liveOrders.length > 0) {
              parsedOrders = liveOrders;
              usedLiveDom = true;
            }
          }
        }

        // Preserve embedded JSON transactionList on /cpe/yourpayments/transactions before stripping scripts
        let paymentsJsonSnippet = "";
        if (targetUrl.includes("/cpe/yourpayments/transactions")) {
          const jm = rawHtml.match(/"transactionList":\[[\s\S]*?\],"commonOrderDisplayStrings"/);
          if (jm) paymentsJsonSnippet = `<script type="application/json">${jm[0]}</script>`;
        }

        const cleanHtml = paymentsJsonSnippet + compactCleanHtml(doc);
        const rawOrderIdHits = (rawHtml.match(ORDER_ID_GLOBAL_RE) || []).length;

        return {
          ok: resp.ok,
          status: resp.status,
          finalUrl: resp.url || targetUrl,
          redirectedToSignin: false,
          usedLiveDom,
          rawOrderIdHits,
          parsedOrders,
          html: cleanHtml,
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          error: err?.message || String(err),
        };
      }
    };

    if (typeof globalThis.browser !== "undefined") {
      return runFetch();
    }
    runFetch().then(res => sendResponse?.(res));
    return true;
  });
})();
