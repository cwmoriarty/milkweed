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

  function isHttpsPage() {
    const loc = globalThis.location;
    if (!loc) return false;
    if (loc.protocol) return loc.protocol === "https:";
    if (loc.href) return String(loc.href).startsWith("https://");
    return false;
  }

  function isAllowedShopPath(pathname) {
    const p = String(pathname || "");
    return (
      p.startsWith("/web/api/") ||
      p === "/pay/api/graphql" ||
      p.startsWith("/api/orders")
    );
  }

  if (!isHttpsPage() || !isAllowedShopHost(globalThis.location?.hostname)) return;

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
    if (message?.type !== "SHOP_APP_FETCH_PROXY") {
      return false;
    }

    const runFetch = async () => {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 20_000) : null;
      try {
        if (!isHttpsPage() || !isAllowedShopHost(globalThis.location?.hostname)) {
          return { ok: false, status: 400, error: "Not a Shop Pay host" };
        }

        // Resolve relative paths (like `/web/api/user` or `/web/api/orders`) against THIS tab's origin
        // (`https://shop.com` or `https://shop.app`) so cookies match the tab's exact domain!
        let parsedUrl;
        const rawTarget = String(message.path || message.url || "");
        const tabHost = String(globalThis.location?.hostname || "").toLowerCase();
        if (rawTarget.startsWith("/")) {
          if (tabHost === "pay.shop.app" && rawTarget.startsWith("/web/api/")) {
            return { ok: false, status: 400, error: "pay.shop.app does not host /web/api/*" };
          }
          parsedUrl = new URL(rawTarget, globalThis.location.origin);
        } else {
          parsedUrl = new URL(rawTarget);
          // If caller passed https://shop.app/... while tab is on https://shop.com (or vice versa),
          // rewrite to the open tab's origin (except pay.shop.app for /web/api/*) so same-origin session cookies are sent!
          if (
            isAllowedShopHost(parsedUrl.hostname) &&
            parsedUrl.origin !== globalThis.location.origin &&
            !(tabHost === "pay.shop.app" && parsedUrl.pathname.startsWith("/web/api/"))
          ) {
            parsedUrl = new URL(parsedUrl.pathname + parsedUrl.search, globalThis.location.origin);
          }
        }

        if (
          parsedUrl.protocol !== "https:" ||
          !isAllowedShopHost(parsedUrl.hostname) ||
          !isAllowedShopPath(parsedUrl.pathname)
        ) {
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
          ...(controller ? { signal: controller.signal } : {}),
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
          retryAfter: resp.headers?.get?.("retry-after") || null,
          text,
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          error: err?.message || String(err),
        };
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    };

    if (typeof globalThis.browser !== "undefined") {
      return runFetch();
    }
    runFetch().then(res => sendResponse?.(res));
    return true;
  });
})();
