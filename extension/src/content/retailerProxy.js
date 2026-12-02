/**
 * Same-Site Fetch Proxy Content Script for Target, Walmart, and Costco.
 * Allows Safari Web Extensions to include SameSite=Lax / HttpOnly session cookies
 * when fetching order history from an already-open retailer tab.
 */

(function initRetailerSameSiteProxy() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.runtime?.onMessage) return;

  const ALLOWED_ROOTS = ["target.com", "walmart.com", "costco.com"];

  function getMatchedRoot(hostname) {
    const host = String(hostname || "").toLowerCase();
    return ALLOWED_ROOTS.find(root => host === root || host.endsWith(`.${root}`)) || null;
  }

  browserAPI.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "RETAILER_FETCH_PROXY") {
      return false;
    }

    const runFetch = async () => {
      try {
        const pageRoot = getMatchedRoot(globalThis.location?.hostname);
        const parsed = new URL(String(message.url || ""));
        const targetRoot = getMatchedRoot(parsed.hostname);
        if (!pageRoot || parsed.protocol !== "https:" || targetRoot !== pageRoot) {
          return { ok: false, status: 400, error: "Disallowed cross-domain retailer proxy target" };
        }

        const opts = {
          method: message.method || "GET",
          credentials: "include",
          headers: message.headers || { Accept: "application/json, text/html" },
        };
        if (message.body) {
          opts.body = typeof message.body === "string" ? message.body : JSON.stringify(message.body);
        }

        const resp = await fetch(parsed.href, opts);
        const text = await resp.text();
        return {
          ok: resp.ok,
          status: resp.status,
          url: resp.url || parsed.href,
          contentType: resp.headers?.get?.("content-type") || "",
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
