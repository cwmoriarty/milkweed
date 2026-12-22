/**
 * Connector Registry & Dispatcher.
 * Manages active retail receipt connectors, permissions, and parallel ingestion.
 */

import { AmazonConnector } from "./amazonConnector.js";
import { TargetConnector } from "./targetConnector.js";
import { ShopAppConnector } from "./shopAppConnector.js";
import { WalmartConnector } from "./walmartConnector.js";
import { CostcoConnector } from "./costcoConnector.js";
import { logDiag, throwIfAborted, isAbortError } from "../utils/diag.js";

function getBrowserAPI() {
  return globalThis.browser || globalThis.chrome;
}

export class ConnectorRegistry {
  constructor() {
    this.connectors = new Map();
    this.connectorTimeoutMs = null;

    // Register 90% coverage heavy-hitting retail platforms
    this.register(new AmazonConnector());
    this.register(new TargetConnector());
    this.register(new ShopAppConnector());
    this.register(new WalmartConnector());
    this.register(new CostcoConnector());
  }

  register(connector) {
    this.connectors.set(connector.id, connector);
  }

  get(id) {
    return this.connectors.get(id);
  }

  getAll() {
    return Array.from(this.connectors.values());
  }

  /**
   * Find connector capable of handling a Monarch transaction merchant name.
   */
  findConnectorForMerchant(merchantName) {
    if (!merchantName) return undefined;
    const clean = merchantName.toLowerCase();
    for (const connector of this.connectors.values()) {
      if (connector.supportedMerchants.some(pattern => clean.includes(pattern.toLowerCase()))) {
        return connector;
      }
    }
    return undefined;
  }

  /**
   * Get list of enabled connector IDs from browser storage.
   * Default: all registered retail connectors enabled.
   */
  async getEnabledConnectorIds() {
    try {
      const api = getBrowserAPI();
      const data = await api?.storage?.local?.get("enabled_connectors");
      if (Array.isArray(data?.enabled_connectors)) {
        return data.enabled_connectors;
      }
    } catch (e) {
      logDiag("registry.getEnabledConnectorIds", e);
    }
    return this.getAll().map(c => c.id);
  }

  /**
   * Set enabled connector IDs.
   */
  async setEnabledConnectorIds(ids) {
    const api = getBrowserAPI();
    await api?.storage?.local?.set({ enabled_connectors: ids });
  }

  /**
   * Return all active, enabled connectors.
   */
  async getActiveConnectors() {
    const enabledIds = await this.getEnabledConnectorIds();
    return this.getAll().filter(c => enabledIds.includes(c.id));
  }

  /**
   * Collect all merchant search patterns supported by currently active connectors.
   */
  async getActiveMerchantPatterns() {
    const active = await this.getActiveConnectors();
    const patterns = new Set();
    for (const c of active) {
      for (const m of c.supportedMerchants) {
        patterns.add(m.toLowerCase());
      }
    }
    return Array.from(patterns);
  }

  /**
   * Ingest recent receipts across all active connectors in parallel.
   */
  async fetchAllReceipts({ lookbackDays = 60, onProgress = null, signal = null }) {
    const active = await this.getActiveConnectors();
    onProgress?.(`Active retail connectors (${active.length}): ${active.map(c => c.displayName).join(", ") || "none"}`);
    const timeoutMs =
      typeof this.connectorTimeoutMs === "number" && this.connectorTimeoutMs > 0
        ? this.connectorTimeoutMs
        : lookbackDays > 365
          ? 180_000
          : 90_000;

    const results = await Promise.allSettled(
      active.map(async c => {
        const startedAt = Date.now();
        const hasPerm = typeof c.hasPermissions === "function" ? await c.hasPermissions() : true;
        onProgress?.(
          `${c.displayName}: starting receipt fetch (${lookbackDays}d lookback, hostPermission=${hasPerm})...`
        );
        throwIfAborted(signal);
        const childAbort = new AbortController();
        const onParentAbort = () => childAbort.abort();
        signal?.addEventListener?.("abort", onParentAbort, { once: true });
        let timer = null;
        try {
          const fetchPromise = c.fetchRecentReceipts({
            lookbackDays,
            onProgress,
            signal: signal || childAbort.signal,
          });
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
              childAbort.abort();
              const err = new Error(`timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`);
              err.name = "ConnectorTimeoutError";
              reject(err);
            }, timeoutMs);
            timer?.unref?.();
          });
          const list = await Promise.race([fetchPromise, timeoutPromise]);
          const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
          const count = Array.isArray(list) ? list.length : 0;
          onProgress?.(`${c.displayName}: finished (${count} receipt(s) in window, ${elapsedSec}s).`);
          return list;
        } finally {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener?.("abort", onParentAbort);
        }
      })
    );

    const allReceipts = [];
    const scanCounts = {};
    const warnings = [];
    results.forEach((res, index) => {
      const connector = active[index];
      if (res.status === "fulfilled" && Array.isArray(res.value)) {
        allReceipts.push(...res.value);
        if (!signal?.aborted) {
          scanCounts[connector.id] = { count: res.value.length, scannedAt: Date.now() };
        }
        if (Array.isArray(connector.lastFetchWarnings) && connector.lastFetchWarnings.length > 0) {
          warnings.push(...connector.lastFetchWarnings);
        }
      } else if (!isAbortError(res.reason)) {
        const msg = `${connector.displayName}: error — ${res.reason?.message || res.reason}`;
        warnings.push(msg);
        onProgress?.(msg);
        logDiag(`registry.${connector.id}`, res.reason);
        console.warn(`Connector ${connector.id} failed:`, res.reason);
      }
    });
    this.lastFetchWarnings = warnings;

    throwIfAborted(signal);

    try {
      const api = getBrowserAPI();
      if (api?.storage?.local?.get && api?.storage?.local?.set && Object.keys(scanCounts).length > 0) {
        const existing = await api.storage.local.get("retailer_last_scan_counts");
        await api.storage.local.set({
          retailer_last_scan_counts: { ...(existing?.retailer_last_scan_counts || {}), ...scanCounts },
        });
      }
    } catch (e) {
      logDiag("registry.saveScanCounts", e);
    }

    return allReceipts;
  }
}
