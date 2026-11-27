/**
 * Base Receipt Connector.
 * Standard interface for all retail platform connectors.
 */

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
    return new Promise(resolve => {
      browserAPI.permissions.contains({ origins: this.requiredOrigins }, result => {
        resolve(Boolean(result));
      });
    });
  }

  /**
   * Request host permissions for this connector interactively.
   * @returns {Promise<boolean>}
   */
  async requestPermissions() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.permissions?.request) return true;
    return new Promise(resolve => {
      browserAPI.permissions.request({ origins: this.requiredOrigins }, granted => {
        resolve(Boolean(granted));
      });
    });
  }
}
