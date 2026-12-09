/**
 * Content Script for Shop Pay / Shop App (`shop.com` and `shop.app`).
 * Proxies same-site `/web/api/user`, `/web/api/orders`, GraphQL, and REST calls inside an open
 * `shop.com` or `shop.app` tab so Safari attaches HttpOnly / SameSite=Lax session cookies.
 */

(function initShopPaySameSiteProxy() {
  if (globalThis.__milkweedShopPayProxyLoaded) return;
  globalThis.__milkweedShopPayProxyLoaded = true;

  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.runtime?.onMessage) return;

  function isAllowedShopHost(hostname) {
    const h = String(hostname || "").toLowerCase();
    return h === "shop.com" || h.endsWith(".shop.com") || h === "shop.app" || h.endsWith(".shop.app");
  }

  browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender?.id && browserAPI.runtime?.id && sender.id !== browserAPI.runtime.id) return false;
    if (sender?.tab) return false;
    if (message?.type !== "SHOP_APP_FETCH_PROXY") {
      return false;
    }

    const runFetch = async () => {
      try {
        if (!isAllowedShopHost(globalThis.location?.hostname)) {
          return { ok: false, status: 400, error: "Not a Shop Pay host" };
        }

        // Resolve relative paths (like `/web/api/user` or `/web/api/orders`) against THIS tab's origin
        // (`https://shop.com` or `https://shop.app`) so cookies match the tab's exact domain!
        let parsedUrl;
        const rawTarget = String(message.path || message.url || "");
        if (rawTarget.startsWith("/")) {
          parsedUrl = new URL(rawTarget, globalThis.location.origin);
        } else {
          parsedUrl = new URL(rawTarget);
          // If caller passed https://shop.app/... while tab is on https://shop.com (or vice versa),
          // rewrite to the open tab's origin so same-origin session cookies are sent!
          if (isAllowedShopHost(parsedUrl.hostname) && parsedUrl.origin !== globalThis.location.origin) {
            parsedUrl = new URL(parsedUrl.pathname + parsedUrl.search, globalThis.location.origin);
          }
        }

        if (parsedUrl.protocol !== "https:" || !isAllowedShopHost(parsedUrl.hostname)) {
          return { ok: false, status: 400, error: "Invalid Shop Pay URL" };
        }

        const method = String(message.method || "GET").toUpperCase();
        if (method !== "GET" && method !== "POST") {
          return { ok: false, status: 405, error: "Disallowed HTTP method in Shop Pay proxy" };
        }

        const opts = {
          method,
          credentials: "include",
          headers: message.headers || { Accept: "application/json" },
        };
        if (message.body) {
          opts.body = typeof message.body === "string" ? message.body : JSON.stringify(message.body);
        }

        const resp = await fetch(parsedUrl.href, opts);
        const text = await resp.text();
        return {
          ok: resp.ok,
          status: resp.status,
          origin: globalThis.location.origin,
          url: resp.url || parsedUrl.href,
          text,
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
