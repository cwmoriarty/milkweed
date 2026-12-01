/**
 * Content Script for www.amazon.com.
 * Enables same-site HTML fetching for order history and payment transactions
 * in Safari (where cross-origin extension fetch() strips SameSite=Lax session cookies).
 */

(function initAmazonSameSiteProxy() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.runtime?.onMessage) return;

  function isSigninHtml(url, html) {
    if (String(url || "").includes("/ap/signin")) return true;
    const sample = String(html || "").slice(0, 8000);
    return sample.includes('name="signIn"') || sample.includes("ap_signin_form");
  }

  browserAPI.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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
        const html = await resp.text();
        const redirectedToSignin = isSigninHtml(resp.url, html);
        return {
          ok: resp.ok && !redirectedToSignin,
          status: resp.status,
          finalUrl: resp.url || targetUrl,
          redirectedToSignin,
          html: redirectedToSignin ? "" : html,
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
