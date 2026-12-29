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
import { NormalizedReceipt } from "../engine/models.js";
import {
  RETAIL_FRESH_TTL_MS,
  RETAIL_PARTIAL_FRESH_TTL_MS,
  RETAIL_DELTA_MAX_AGE_MS,
  RETAIL_DELTA_LOOKBACK_DAYS,
  getScanCacheEntry,
  setScanCacheEntry,
  formatCacheAge,
} from "../utils/scanCache.js";

function serializeReceiptsForCache(list) {
  return (list || []).map((r) => ({
    sourcePlatform: r.sourcePlatform,
    merchantName: r.merchantName,
    orderId: r.orderId,
    orderDate: r.orderDate instanceof Date && !isNaN(r.orderDate.getTime()) ? r.orderDate.toISOString() : r.orderDate || null,
    totalAmount: r.totalAmount,
    subtotal: r.subtotal,
    tax: r.tax,
    shipping: r.shipping,
    tip: r.tip,
    tipIncludedInTotal: Boolean(r.tipIncludedInTotal),
    giftCardAmount: r.giftCardAmount,
    netChargedAmount: r.netChargedAmount,
    refundAmount: r.refundAmount,
    refunds: Array.isArray(r.refunds)
      ? r.refunds.map((rf) =>
          rf && typeof rf === "object"
            ? { ...rf, date: rf.date instanceof Date && !isNaN(rf.date.getTime()) ? rf.date.toISOString() : rf.date || null }
            : rf
        )
      : [],
    paymentMethod: r.paymentMethod || null,
    shipments: Array.isArray(r.shipments)
      ? r.shipments.map((s) =>
          s && typeof s === "object"
            ? { ...s, date: s.date instanceof Date && !isNaN(s.date.getTime()) ? s.date.toISOString() : s.date || null }
            : s
        )
      : [],
    status: r.status,
    orderUrl: r.orderUrl,
    rawRef: r.rawRef,
    items: Array.isArray(r.items) ? r.items : Array.isArray(r.lineItems) ? r.lineItems : [],
  }));
}

function hydrateCachedReceipts(list) {
  return (list || []).map((r) => (r instanceof NormalizedReceipt ? r : new NormalizedReceipt(r)));
}

function receiptDedupeKey(r) {
  const plat = String(r?.sourcePlatform || "").toLowerCase();
  const oid = String(r?.orderId || "").trim().toLowerCase().replace(/^#/, "");
  if (!oid) return "";
  if (plat === "shop_app") {
    const merch = String(r?.merchantName || "").trim().toLowerCase();
    return `${plat}:${merch}:${oid}`;
  }
  return `${plat}:${oid}`;
}

function mergeReceiptsByKey(olderList, newerList) {
  const map = new Map();
  for (const r of olderList || []) {
    const key = receiptDedupeKey(r);
    if (key) map.set(key, r);
  }
  for (const r of newerList || []) {
    const key = receiptDedupeKey(r);
    if (!key) continue;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, r);
      continue;
    }
    // Never let a refund-only delta stub overwrite a cached full purchase receipt
    if (r.isRefundOnly && !prev.isRefundOnly) {
      if (r.refundAmount && r.refundAmount > 0) {
        prev.refundAmount = Math.max(Number(prev.refundAmount || 0), Number(r.refundAmount));
      }
      if (Array.isArray(r.refunds) && r.refunds.length > 0) {
        prev.refunds = [...(prev.refunds || []), ...r.refunds];
      }
      continue;
    }
    // Preserve richer cached items/prices when the newer scan returned un-itemized data
    const prevItems = Array.isArray(prev.items) ? prev.items : [];
    const newItems = Array.isArray(r.items) ? r.items : [];
    if (prevItems.length > 0 && (newItems.length === 0 || (prevItems.some((i) => i?.unitPrice != null) && !newItems.some((i) => i?.unitPrice != null)))) {
      r.lineItems = prevItems;
      r.items = prevItems;
    }
    if ((r.refundAmount === null || r.refundAmount <= 0) && prev.refundAmount > 0) {
      r.refundAmount = prev.refundAmount;
    }
    map.set(key, r);
  }
  return Array.from(map.values());
}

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
   * Default: connectors whose host permissions are already granted (Amazon on fresh
   * Chrome/Firefox installs; all granted stores on Safari).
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
    const all = this.getAll();
    const permitted = [];
    for (const c of all) {
      if (c.id === "amazon") {
        permitted.push(c.id);
        continue;
      }
      try {
        if (typeof c.hasPermissions !== "function" || (await c.hasPermissions())) {
          permitted.push(c.id);
        }
      } catch (e) {
        logDiag("registry.defaultPermCheck", e);
      }
    }
    return permitted.length > 0 ? permitted : ["amazon"];
  }

  /**
   * Set enabled connector IDs.
   */
  async setEnabledConnectorIds(ids) {
    const api = getBrowserAPI();
    await api?.storage?.local?.set({ enabled_connectors: ids });
    await api?.storage?.local?.remove?.("last_scan_state")?.catch?.(() => {});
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
  async fetchAllReceipts({ lookbackDays = 60, onProgress = null, signal = null, forceRefresh = false, cache = null }) {
    const active = await this.getActiveConnectors();
    onProgress?.(`Active retail connectors (${active.length}): ${active.map(c => c.displayName).join(", ") || "none"}`);
    const timeoutMs =
      typeof this.connectorTimeoutMs === "number" && this.connectorTimeoutMs > 0
        ? this.connectorTimeoutMs
        : lookbackDays > 365
          ? 180_000
          : 90_000;
    const cutoff = new Date();
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - lookbackDays);

    const results = await Promise.allSettled(
      active.map(async c => {
        const startedAt = Date.now();
        const hasPerm = typeof c.hasPermissions === "function" ? await c.hasPermissions() : true;
        if (!hasPerm) {
          const warnMsg = `${c.displayName}: browser access is not granted yet. Open Settings to allow access.`;
          c.lastFetchWarnings = [warnMsg];
          onProgress?.(warnMsg);
          return [];
        }
        const cacheKey = `receipts:${c.id}`;
        const cached = !forceRefresh
          ? await getScanCacheEntry(cacheKey, { maxAgeMs: RETAIL_DELTA_MAX_AGE_MS, cache })
          : null;
        const cachedCoversWindow =
          cached?.data &&
          Array.isArray(cached.data.receipts) &&
          Number(cached.data.lookbackDays || 0) >= lookbackDays;

        // Tier 1: Fresh cache hit -> 0 network requests (restore persisted warnings on partial caches!)
        const freshTtlMs = cached?.data?.partial ? RETAIL_PARTIAL_FRESH_TTL_MS : RETAIL_FRESH_TTL_MS;
        if (cachedCoversWindow && cached.ageMs < freshTtlMs) {
          const allHydrated = hydrateCachedReceipts(cached.data.receipts);
          const inWindow = allHydrated.filter((r) => !r.orderDate || r.orderDate >= cutoff);
          const partialNote = cached.data.partial ? " (partial cache)" : "";
          onProgress?.(
            `${c.displayName}: cached ${inWindow.length} receipt(s)${partialNote} (${formatCacheAge(cached.ageMs)}, 0 network calls).`
          );
          c.lastFetchWarnings = Array.isArray(cached.data.warnings) ? [...cached.data.warnings] : [];
          return inWindow;
        }

        // Only run 45d delta sync over COMPLETE cached scans — never trap partial scans in delta mode
        const useDelta =
          cachedCoversWindow &&
          !cached.data.partial &&
          lookbackDays > 90 &&
          cached.data.receipts.length > 0 &&
          lookbackDays > RETAIL_DELTA_LOOKBACK_DAYS;
        const effectiveLookback = useDelta ? RETAIL_DELTA_LOOKBACK_DAYS : lookbackDays;

        onProgress?.(
          useDelta
            ? `${c.displayName}: delta sync (${effectiveLookback}d over ${cached.data.receipts.length} cached receipt(s) from ${formatCacheAge(cached.ageMs)})...`
            : `${c.displayName}: starting receipt fetch (${effectiveLookback}d lookback, hostPermission=${hasPerm})...`
        );
        throwIfAborted(signal);
        const childAbort = new AbortController();
        const onParentAbort = () => childAbort.abort();
        signal?.addEventListener?.("abort", onParentAbort, { once: true });
        let timer = null;
        try {
          const fetchPromise = c.fetchRecentReceipts({
            lookbackDays: effectiveLookback,
            onProgress,
            signal: childAbort.signal,
            forceRefresh,
            cache,
          });
          // Prevent unhandled rejection if timeoutPromise wins the race and fetchPromise later aborts
          fetchPromise.catch(() => {});
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
              childAbort.abort();
              const err = new Error(`timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`);
              err.name = "ConnectorTimeoutError";
              reject(err);
            }, timeoutMs);
          });
          const freshList = await Promise.race([fetchPromise, timeoutPromise]);
          const warningsList = Array.isArray(c.lastFetchWarnings) ? [...c.lastFetchWarnings] : [];
          const hasWarnings = warningsList.length > 0;
          const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);

          if (useDelta) {
            const olderHydrated = hydrateCachedReceipts(cached.data.receipts);
            const mergedAll = mergeReceiptsByKey(olderHydrated, freshList);
            if (Array.isArray(freshList) && freshList.length > 0 && !signal?.aborted) {
              await setScanCacheEntry(
                cacheKey,
                {
                  lookbackDays: Math.max(Number(cached.data.lookbackDays || 0), lookbackDays),
                  partial: Boolean(hasWarnings || cached.data.partial),
                  warnings: warningsList,
                  receipts: serializeReceiptsForCache(mergedAll),
                },
                { cache }
              );
            }
            const inWindow = mergedAll.filter((r) => !r.orderDate || r.orderDate >= cutoff);
            onProgress?.(
              `${c.displayName}: finished delta (${freshList.length} fresh, ${inWindow.length} total in window, ${elapsedSec}s).`
            );
            return inWindow;
          }

          const count = Array.isArray(freshList) ? freshList.length : 0;
          if (count > 0 && !signal?.aborted) {
            const existingEntry =
              cached ||
              (await getScanCacheEntry(cacheKey, { maxAgeMs: RETAIL_DELTA_MAX_AGE_MS, cache }));
            const prevReceipts = Array.isArray(existingEntry?.data?.receipts) ? existingEntry.data.receipts : [];
            const prevLookback = Number(existingEntry?.data?.lookbackDays || 0);
            const prevPartial = Boolean(existingEntry?.data?.partial);
            const prevComplete = prevReceipts.length > 0 && !prevPartial;
            const isNarrowerThanPrev = prevLookback > lookbackDays && prevReceipts.length > 0;
            const isDegradedOverPrevComplete = hasWarnings && prevComplete && prevReceipts.length >= count;
            if (isNarrowerThanPrev || isDegradedOverPrevComplete) {
              const merged = mergeReceiptsByKey(hydrateCachedReceipts(prevReceipts), freshList);
              const mergedPartial = isNarrowerThanPrev
                ? Boolean(hasWarnings || prevPartial)
                : false;
              const mergedWarnings = mergedPartial
                ? Array.from(new Set([...(existingEntry?.data?.warnings || []), ...warningsList]))
                : [];
              await setScanCacheEntry(
                cacheKey,
                {
                  lookbackDays: Math.max(prevLookback, lookbackDays),
                  partial: mergedPartial,
                  warnings: mergedWarnings,
                  receipts: serializeReceiptsForCache(merged),
                },
                { cache }
              );
            } else {
              await setScanCacheEntry(
                cacheKey,
                {
                  lookbackDays,
                  partial: hasWarnings,
                  warnings: warningsList,
                  receipts: serializeReceiptsForCache(freshList),
                },
                { cache }
              );
            }
          }
          onProgress?.(`${c.displayName}: finished (${count} receipt(s) in window, ${elapsedSec}s).`);
          return freshList;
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
        if (!signal?.aborted) {
          scanCounts[connector.id] = {
            count: 0,
            error: String(res.reason?.message || res.reason || "Failed").slice(0, 160),
            scannedAt: Date.now(),
          };
        }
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
        const activeIds = new Set(active.map((c) => c.id));
        const nextCounts = {};
        for (const [k, v] of Object.entries(existing?.retailer_last_scan_counts || {})) {
          if (activeIds.has(k)) nextCounts[k] = v;
        }
        Object.assign(nextCounts, scanCounts);
        await api.storage.local.set({ retailer_last_scan_counts: nextCounts });
      }
    } catch (e) {
      logDiag("registry.saveScanCounts", e);
    }

    return allReceipts;
  }
}
