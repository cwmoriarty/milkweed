/**
 * Base Receipt Connector.
 * Standard interface for all retail platform connectors.
 */

import { logDiag, fetchWithTimeout } from "../utils/diag.js";

export class BaseConnector {
  /**
   * @param {Object} options
   * @param {string} options.id - Unique connector identifier (e.g., 'amazon', 'target')
   * @param {string} options.displayName - User-facing label (e.g., 'Amazon', 'Target Circle')
   * @param {string[]} options.supportedMerchants - Keyword patterns to match Monarch transactions
   * @param {string[]} options.requiredOrigins - Host permission patterns required for this connector
   * @param {boolean} [options.supportsReverseLookup=false] - Whether connector supports reverse lookups
   */
  constructor({ id, displayName, supportedMerchants = [], requiredOrigins = [], supportsReverseLookup = false }) {
    this.id = id;
    this.displayName = displayName;
    this.supportedMerchants = supportedMerchants;
    this.requiredOrigins = requiredOrigins;
    this.supportsReverseLookup = supportsReverseLookup;
  }

  /**
   * Check if user is currently authenticated with the retailer in the browser.
   * @returns {Promise<{authenticated: boolean, userIdentifier?: string, error?: string}>}
   */
  async checkAuthStatus() {
    throw new Error(`checkAuthStatus() must be implemented by ${this.constructor.name}`);
  }

  /**
   * Ingest recent orders/receipts across the lookback window.
   * @param {Object} options
   * @param {number} options.lookbackDays
   * @param {Array<import('../engine/models.js').Transaction>} [options.transactions]
   * @returns {Promise<Array<import('../engine/models.js').NormalizedReceipt>>}
   */
  async fetchRecentReceipts({ lookbackDays = 60, transactions = [] }) {
    throw new Error(`fetchRecentReceipts() must be implemented by ${this.constructor.name}`);
  }

  /**
   * Check if browser has granted the required host permissions for this connector.
   * @returns {Promise<boolean>}
   */
  async hasPermissions() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.permissions?.contains) return true;
    try {
      if (globalThis.browser?.permissions?.contains) {
        const result = await globalThis.browser.permissions.contains({ origins: this.requiredOrigins });
        return Boolean(result);
      }
      return await new Promise(resolve => {
        browserAPI.permissions.contains({ origins: this.requiredOrigins }, result => {
          resolve(Boolean(result));
        });
      });
    } catch (_) {
      return false;
    }
  }

  /**
   * Request host permissions for this connector interactively.
   * NOTE: Must be invoked synchronously inside a user-gesture event handler before any `await`
   * so Safari/Firefox preserve transient user activation!
   * @returns {Promise<boolean>}
   */
  requestPermissions() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.permissions?.request) return Promise.resolve(true);
    try {
      if (globalThis.browser?.permissions?.request) {
        return globalThis.browser.permissions
          .request({ origins: this.requiredOrigins })
          .then(Boolean)
          .catch(() => false);
      }
      return new Promise(resolve => {
        browserAPI.permissions.request({ origins: this.requiredOrigins }, granted => {
          if (browserAPI.runtime?.lastError) {
            resolve(false);
            return;
          }
          resolve(Boolean(granted));
        });
      });
    } catch (_) {
      return Promise.resolve(false);
    }
  }

  /**
   * Send a message to an open retailer tab with timeout and abort guards, dynamically injecting
   * `retailerProxy.js` via `scripting.executeScript` on Chrome/Firefox if not yet loaded.
   */
  async _sendTabMessageWithEnsure(
    tabId,
    message,
    scriptFile = "src/content/retailerProxy.js",
    { signal = null, timeoutMs = 25_000 } = {}
  ) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage || !tabId) return null;

    const sendTimed = () =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        let settled = false;
        const done = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener?.("abort", onAbort);
          fn(val);
        };
        const onAbort = () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          done(reject, err);
        };
        const timer = setTimeout(() => {
          const err = new Error("Retailer tab proxy timed out");
          err.name = "TimeoutError";
          done(reject, err);
        }, timeoutMs);
        if (signal) signal.addEventListener?.("abort", onAbort, { once: true });
        Promise.resolve(browserAPI.tabs.sendMessage(tabId, message)).then(
          res => done(resolve, res),
          err => done(reject, err)
        );
      });

    try {
      const res = await sendTimed();
      if (res !== undefined) return res;
    } catch (firstErr) {
      if (firstErr?.name === "AbortError") throw firstErr;
      if (firstErr?.name === "TimeoutError" || !browserAPI?.scripting?.executeScript) {
        logDiag("baseConnector:sendMessage", firstErr);
        return null;
      }
    }
    if (browserAPI?.scripting?.executeScript) {
      try {
        await browserAPI.scripting.executeScript({
          target: { tabId },
          files: [scriptFile],
        });
        return await sendTimed();
      } catch (injectErr) {
        if (injectErr?.name === "AbortError") throw injectErr;
        logDiag("baseConnector:injectProxy", injectErr);
      }
    }
    return null;
  }

  /**
   * Perform an authenticated retailer fetch with automatic fallback to an open retailer tab
   * via `RETAILER_FETCH_PROXY` when Safari strips `SameSite=Lax` cookies or returns guest/captcha HTML.
   */
  async _fetchWithTabProxy(
    url,
    options = {},
    {
      tabUrlPatterns = null,
      loginUrlSubstring = null,
      isBlockedUrl = null,
      validateResponse = null,
      preferTabProxy = false,
      preferredTabId = null,
      signal = null,
      timeoutMs = 20_000,
    } = {}
  ) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const isBlocked = (candidateUrl) => {
      if (typeof isBlockedUrl === "function" && isBlockedUrl(candidateUrl)) return true;
      return Boolean(loginUrlSubstring && String(candidateUrl || "").includes(loginUrlSubstring));
    };

    const tryTabProxy = async () => {
      if (!browserAPI?.tabs?.sendMessage) return null;
      const candidateTabs = [];
      if (preferredTabId != null) {
        candidateTabs.push({ id: preferredTabId });
      }
      const queryPatterns = tabUrlPatterns || this.requiredOrigins;
      if (browserAPI?.tabs?.query && Array.isArray(queryPatterns) && queryPatterns.length > 0) {
        try {
          const queried = await browserAPI.tabs.query({ url: queryPatterns });
          for (const t of queried || []) {
            if (t?.id && !candidateTabs.some(existing => existing.id === t.id)) {
              candidateTabs.push(t);
            }
          }
        } catch (e) { logDiag("baseConnector:141", e); }
      }

      let lastTransientProxyResp = null;
      for (const tab of candidateTabs) {
        if (!tab?.id || isBlocked(tab.url)) continue;
        try {
          const proxyRes = await this._sendTabMessageWithEnsure(
            tab.id,
            {
              type: "RETAILER_FETCH_PROXY",
              url,
              method: options.method || "GET",
              credentials: options.credentials || undefined,
              headers: options.headers || undefined,
              body: options.body || undefined,
            },
            "src/content/retailerProxy.js",
            { signal, timeoutMs: Math.max(timeoutMs, 25_000) }
          );
          if (proxyRes && (proxyRes.status === 429 || (proxyRes.status >= 500 && proxyRes.status < 600))) {
            lastTransientProxyResp = {
              ok: false,
              status: proxyRes.status,
              url: proxyRes.url || url,
              viaTabProxy: true,
              retryAfter: proxyRes.retryAfter || null,
              headers: {
                get: (h) => {
                  const low = String(h || "").toLowerCase();
                  if (low === "content-type") return proxyRes.contentType || "";
                  if (low === "retry-after") return proxyRes.retryAfter || null;
                  return null;
                },
              },
              text: async () => proxyRes.text || "",
              json: async () => JSON.parse(proxyRes.text || "{}"),
            };
            continue;
          }
          if (proxyRes?.ok && !isBlocked(proxyRes.url) && typeof proxyRes.text === "string") {
            const wrapped = {
              ok: true,
              status: proxyRes.status || 200,
              url: proxyRes.url || url,
              viaTabProxy: true,
              headers: {
                get: (h) => {
                  const low = String(h || "").toLowerCase();
                  if (low === "content-type") return proxyRes.contentType || "";
                  if (low === "retry-after") return proxyRes.retryAfter || null;
                  return null;
                },
              },
              text: async () => proxyRes.text,
              json: async () => JSON.parse(proxyRes.text),
            };
            if (typeof validateResponse !== "function" || (await validateResponse(wrapped, proxyRes.text))) {
              return wrapped;
            }
          }
        } catch (e) {
          if (e?.name === "AbortError") throw e;
          logDiag("baseConnector:139", e);
        }
      }
      return lastTransientProxyResp;
    };

    let lastTransientProxy = null;
    if (preferTabProxy) {
      const proxiedFirst = await tryTabProxy();
      if (proxiedFirst?.ok) return proxiedFirst;
      if (proxiedFirst) lastTransientProxy = proxiedFirst;
    }

    let lastDirectResp = null;
    try {
      const fetchOpts = { credentials: "include", ...options };
      if (signal && !fetchOpts.signal) fetchOpts.signal = signal;
      const resp = await fetchWithTimeout(url, fetchOpts, timeoutMs);
      lastDirectResp = resp;
      if (resp.ok && !isBlocked(resp.url)) {
        if (typeof validateResponse !== "function") {
          return resp;
        }
        let text = "";
        let parsedJson = null;
        if (typeof resp.text === "function") {
          text = await resp.text();
        } else if (typeof resp.json === "function") {
          parsedJson = await resp.json();
          text = JSON.stringify(parsedJson);
        }
        const wrappedDirect = {
          ok: true,
          status: resp.status,
          url: resp.url || url,
          viaTabProxy: false,
          headers: resp.headers,
          text: async () => text,
          json: async () => (parsedJson !== null ? parsedJson : JSON.parse(text)),
        };
        lastDirectResp = wrappedDirect;
        if (await validateResponse(wrappedDirect, text)) {
          return wrappedDirect;
        }
        // Payload validation failed (e.g. HTTP 200 PerimeterX/captcha/login shell or GraphQL errors):
        // mark response non-ok so callers and proxy fallback logic never treat it as valid orders.
        wrappedDirect.ok = false;
        wrappedDirect.validationFailed = true;
      }
    } catch (e) {
      if (e?.name === "AbortError" && signal?.aborted) throw e;
      logDiag("baseConnector:110", e);
    }

    if (!preferTabProxy) {
      const proxied = await tryTabProxy();
      if (proxied?.ok) return proxied;
      if (proxied) lastTransientProxy = proxied;
    }

    // Preserve retryable 429 / 5xx proxy responses instead of masking them behind a direct 401/0/validationFailed
    if (lastTransientProxy && (!lastDirectResp || lastDirectResp.validationFailed || lastDirectResp.status === 0 || lastDirectResp.status === 401 || lastDirectResp.status === 403)) {
      return lastTransientProxy;
    }

    return (
      lastDirectResp || {
        ok: false,
        status: 0,
        url,
        headers: { get: () => null },
        text: async () => "",
        json: async () => ({}),
      }
    );
  }
}
