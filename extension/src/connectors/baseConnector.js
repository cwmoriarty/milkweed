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
   * Send a message to an open retailer tab, dynamically injecting `retailerProxy.js`
   * via `scripting.executeScript` on Chrome/Firefox if the content script is not yet loaded.
   */
  async _sendTabMessageWithEnsure(tabId, message, scriptFile = "src/content/retailerProxy.js") {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.tabs?.sendMessage || !tabId) return null;
    try {
      const res = await browserAPI.tabs.sendMessage(tabId, message);
      if (res !== undefined) return res;
    } catch (firstErr) {
      if (!browserAPI?.scripting?.executeScript) {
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
        return await browserAPI.tabs.sendMessage(tabId, message);
      } catch (injectErr) {
        logDiag("baseConnector:injectProxy", injectErr);
      }
    }
    return null;
  }

  /**
   * Perform an authenticated retailer fetch with automatic fallback to an open retailer tab
   * via `RETAILER_FETCH_PROXY` when Safari strips `SameSite=Lax` cookies on extension `fetch()`.
   */
  async _fetchWithTabProxy(url, options = {}, { tabUrlPatterns = null, loginUrlSubstring = null } = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const isLoginRedirect = (candidateUrl) =>
      Boolean(loginUrlSubstring && String(candidateUrl || "").includes(loginUrlSubstring));

    let lastDirectResp = null;
    try {
      const resp = await fetchWithTimeout(url, { credentials: "include", ...options }, 20_000);
      lastDirectResp = resp;
      if (resp.ok && !isLoginRedirect(resp.url)) {
        return resp;
      }
    } catch (e) { logDiag("baseConnector:110", e); }

    const queryPatterns = tabUrlPatterns || this.requiredOrigins;
    if (browserAPI?.tabs?.query && browserAPI?.tabs?.sendMessage && Array.isArray(queryPatterns) && queryPatterns.length > 0) {
      try {
        const tabs = await browserAPI.tabs.query({ url: queryPatterns });
        for (const tab of tabs || []) {
          if (!tab?.id) continue;
          try {
            const proxyRes = await this._sendTabMessageWithEnsure(tab.id, {
              type: "RETAILER_FETCH_PROXY",
              url,
              method: options.method || "GET",
              credentials: options.credentials || undefined,
              headers: options.headers || undefined,
              body: options.body || undefined,
            });
            if (proxyRes?.ok && !isLoginRedirect(proxyRes.url) && typeof proxyRes.text === "string") {
              return {
                ok: true,
                status: proxyRes.status || 200,
                url: proxyRes.url || url,
                viaTabProxy: true,
                headers: {
                  get: (h) => (String(h || "").toLowerCase() === "content-type" ? (proxyRes.contentType || "") : null),
                },
                text: async () => proxyRes.text,
                json: async () => JSON.parse(proxyRes.text),
              };
            }
          } catch (e) { logDiag("baseConnector:139", e); }
        }
      } catch (e) { logDiag("baseConnector:141", e); }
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
