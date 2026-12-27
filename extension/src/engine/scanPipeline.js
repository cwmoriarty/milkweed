/**
 * Shared reconciliation scan pipeline.
 * Used by the background service worker (normal path) and the popup (fallback when the
 * service worker is unavailable) so both produce identical results.
 *
 * Steps: fetch receipts -> fetch untagged Monarch charges -> Tier 1–4 matching ->
 * closest near-match / unmatched analysis -> compact, storage-safe scan state.
 */

import {
  matchDirect,
  matchSplitShipments,
  matchDeliveryTips,
  matchRefunds,
  findClosestCandidates,
  isOrderMatched,
} from "./matcher.js";
import { throwIfAborted, logDiag } from "../utils/diag.js";
import { NormalizedReceipt } from "./models.js";
import {
  isReceiptAlreadyReconciled,
  lookupReconciledOrder,
  mergeAndDeduplicateReceipts,
  readReconciledOrdersLedger,
} from "./officialRetailSync.js";
import {
  MONARCH_TX_CACHE_TTL_MS,
  getScanCacheEntry,
  setScanCacheEntry,
  formatCacheAge,
} from "../utils/scanCache.js";

const AUTH_STATE_MAX_AGE_MS = 30 * 60 * 1000;

function stripBulkyFields(key, value) {
  if (key === "rawData" || key === "rawHtml" || key === "raw") return undefined;
  return value;
}

/**
 * Deep-copy a value for storage, dropping bulky raw payload fields.
 */
export function serializeCompact(value) {
  return JSON.parse(JSON.stringify(value ?? [], stripBulkyFields));
}

/**
 * Read retailer platforms that the popup recently confirmed as signed in
 * (stored by popup `checkSessions()` as `retailer_auth_state`).
 */
export async function getRecentAuthedPlatforms(maxAgeMs = AUTH_STATE_MAX_AGE_MS) {
  const api = globalThis.browser || globalThis.chrome;
  try {
    const data = await api?.storage?.local?.get?.("retailer_auth_state");
    const st = data?.retailer_auth_state;
    if (st && Array.isArray(st.authed) && Date.now() - Number(st.checkedAt || 0) < maxAgeMs) {
      return new Set(st.authed);
    }
  } catch (e) {
    logDiag("scanPipeline.authState", e);
  }
  return new Set();
}

/**
 * Run a full reconciliation scan.
 * @param {Object} opts
 * @param {import('../connectors/registry.js').ConnectorRegistry} opts.registry
 * @param {import('../clients/monarchClient.js').MonarchClient} opts.monarchClient
 * @param {number} opts.lookbackDays
 * @param {number} opts.tolerance
 * @param {Object} [opts.learnedRules]
 * @param {(msg: string) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {Set<string>|string[]} [opts.authedPlatforms] - Platforms known to be signed in
 * @param {(count: number) => void} [opts.onUntaggedCount] - Called once untagged charges are known
 * @returns {Promise<{state: Object, matches: Array, nearMatches: Array, orphanCharges: Array, unmatchedReceipts: Array}>}
 */
export async function runReconciliationScan({
  registry,
  monarchClient,
  lookbackDays = 60,
  tolerance = 0.01,
  toleranceDays = 14,
  learnedRules = {},
  onProgress = null,
  signal = null,
  authedPlatforms = null,
  onUntaggedCount = null,
  forceRefresh = false,
} = {}) {
  throwIfAborted(signal);
  const safeWindowDays = Math.max(0, Math.min(60, Number.isFinite(Number(toleranceDays)) ? Math.round(Number(toleranceDays)) : 14));
  // Fetch receipts with a +28d settlement buffer (or +safeWindowDays+14d) so orders placed just before the lookback window
  // whose charges settled inside the window can still match cleanly.
  const receiptLookbackDays = Math.min(3680, lookbackDays + Math.max(28, safeWindowDays + 14));
  onProgress?.(
    `Pipeline: config — monarchWindow=${lookbackDays}d, receiptWindow=${receiptLookbackDays}d, tolerance=±$${Number(tolerance).toFixed(2)}, days=±${safeWindowDays}d.`
  );
  const api = globalThis.browser || globalThis.chrome;
  const [directReceipts, officialReceipts, importedReceipts, basePatterns] = await Promise.all([
    registry.fetchAllReceipts({ lookbackDays: receiptLookbackDays, onProgress, signal, forceRefresh }),
    typeof monarchClient?.fetchUnmatchedOfficialRetailOrders === "function"
      ? (async () => {
          const officialCacheKey = "monarch:official_retail_orders";
          if (!forceRefresh) {
            const cachedOff = await getScanCacheEntry(officialCacheKey, { maxAgeMs: MONARCH_TX_CACHE_TTL_MS });
            if (cachedOff?.data && Array.isArray(cachedOff.data.receipts) && Number(cachedOff.data.daysBack || 0) >= receiptLookbackDays) {
              const cutoff = new Date();
              cutoff.setDate(cutoff.getDate() - receiptLookbackDays);
              const hydrated = cachedOff.data.receipts
                .map((r) => (r instanceof NormalizedReceipt ? r : new NormalizedReceipt(r)))
                .filter((r) => !r.orderDate || r.orderDate >= cutoff);
              onProgress?.(
                `Monarch Retail Sync: cached ${hydrated.length} unmatched official order(s) (${formatCacheAge(cachedOff.ageMs)}, 0 GraphQL calls).`
              );
              return hydrated;
            }
          }
          const freshOff = await monarchClient
            .fetchUnmatchedOfficialRetailOrders({ daysBack: receiptLookbackDays, onProgress, signal })
            .catch((e) => {
              if (e?.name === "AbortError") throw e;
              logDiag("scanPipeline.officialRetailOrders", e);
              return null;
            });
          if (Array.isArray(freshOff) && !signal?.aborted) {
            await setScanCacheEntry(officialCacheKey, {
              daysBack: receiptLookbackDays,
              receipts: serializeCompact(freshOff),
            });
            return freshOff;
          }
          return [];
        })()
      : Promise.resolve([]),
    (async () => {
      try {
        const saved = await api?.storage?.local?.get?.("imported_official_receipts");
        if (Array.isArray(saved?.imported_official_receipts) && saved.imported_official_receipts.length > 0) {
          return saved.imported_official_receipts
            .map((r) => (r instanceof NormalizedReceipt ? r : new NormalizedReceipt(r)))
            .filter(Boolean);
        }
      } catch (e) {
        logDiag("scanPipeline.importedReceipts", e);
      }
      return [];
    })(),
    typeof registry?.getActiveMerchantPatterns === "function" ? registry.getActiveMerchantPatterns() : Promise.resolve([]),
  ]);
  throwIfAborted(signal);

  const GENERIC_DISCOVERED_MERCHANTS = new Set(["retail", "shop", "shop pay", "shopify", "store", "online", "order"]);
  const receipts = mergeAndDeduplicateReceipts(directReceipts, [...officialReceipts, ...importedReceipts]);
  const discoveredMerchants = receipts
    .map(r => (r.merchantName || "").toLowerCase().trim())
    .filter(name => name.length >= 4 && !GENERIC_DISCOVERED_MERCHANTS.has(name));
  const patterns = Array.from(new Set([...basePatterns, ...discoveredMerchants]));
  onProgress?.(
    `Pipeline: merged receipts=${receipts.length} (direct=${directReceipts.length}, official=${officialReceipts.length}, imported=${importedReceipts.length}), merchantPatterns=${patterns.length}.`
  );

  const transactions = await monarchClient.fetchUntaggedRetailTransactions({
    daysBack: lookbackDays,
    merchantPatterns: patterns,
    onProgress,
    signal,
    forceRefresh,
  });
  throwIfAborted(signal);

  onUntaggedCount?.(transactions.length);
  onProgress?.(`Monarch: ${transactions.length} untagged retail charge(s) match active merchant patterns.`);

  const reconciledLedger =
    monarchClient?.lastReconciledOrders || (await readReconciledOrdersLedger(globalThis.browser || globalThis.chrome));
  const activeReceipts = [];
  let alreadySyncedReceipts = 0;
  for (const r of receipts) {
    if (isReceiptAlreadyReconciled(r, reconciledLedger)) {
      alreadySyncedReceipts += 1;
      continue;
    }
    const prevEntry = lookupReconciledOrder(reconciledLedger, {
      sourcePlatform: r?.sourcePlatform,
      orderId: r?.orderId,
    });
    if (prevEntry && r?.isRefund && !r?.isRefundOnly && !prevEntry.hasRefund) {
      r.status = "REFUND";
    }
    activeReceipts.push(r);
  }
  onProgress?.(
    `Reconciler: ${activeReceipts.length} pending receipt(s)${alreadySyncedReceipts > 0 ? ` (${alreadySyncedReceipts} already synced)` : ""}.`
  );

  onProgress?.("Matcher: running Tier 1–4 reconciliation + closest near-match analysis...");
  const matchT0 = Date.now();

  const tier1 = matchDirect(activeReceipts, transactions, tolerance, safeWindowDays, learnedRules);
  const tier2 = matchSplitShipments(activeReceipts, transactions, tier1.matchedOrderIds, tier1.matchedTxIds, tolerance, Math.max(safeWindowDays, 14), learnedRules);
  const tierTip = matchDeliveryTips(activeReceipts, transactions, tier2.matchedOrderIds, tier2.matchedTxIds, tolerance, tier1.tipConsumedOrderIds, learnedRules);
  const tierRefund = matchRefunds(receipts, transactions, tierTip.matchedOrderIds, tierTip.matchedTxIds, tolerance, learnedRules);
  const matches = [...tier1.matches, ...tier2.matches, ...tierTip.matches, ...tierRefund.matches];
  onProgress?.(
    `Matcher: tiers complete in ${Date.now() - matchT0}ms — direct=${tier1.matches.length}, split=${tier2.matches.length}, tip=${tierTip.matches.length}, refund=${tierRefund.matches.length}.`
  );

  // A platform counts as signed in if the popup confirmed it recently or it returned any receipts.
  const authed = new Set(authedPlatforms || []);
  for (const r of receipts) {
    if (r?.sourcePlatform) authed.add(r.sourcePlatform);
  }

  let enabledPlatforms = null;
  if (typeof registry?.getEnabledConnectorIds === "function") {
    try {
      enabledPlatforms = await registry.getEnabledConnectorIds();
    } catch (e) {
      logDiag("scanPipeline.enabledConnectors", e);
    }
  }

  const closest = findClosestCandidates(
    activeReceipts,
    transactions,
    tierRefund.matchedOrderIds,
    tierRefund.matchedTxIds,
    learnedRules,
    50,
    authed,
    { tolerance, windowDays: safeWindowDays, enabledPlatforms }
  );
  const unmatchedReceipts = activeReceipts.filter(r => !isOrderMatched(tierRefund.matchedOrderIds, r)).slice(0, 150);

  onProgress?.(
    `Result: ${tier1.matches.length} direct, ${tier2.matches.length} split, ${tierTip.matches.length} tip, ${tierRefund.matches.length} refund, ${closest.nearMatches.length} near-match, ${closest.orphanCharges.length} unmatched${closest.truncatedCount > 0 ? ` (+${closest.truncatedCount} not listed)` : ""}.`
  );

  const warnings = [];
  if (Array.isArray(registry?.lastFetchWarnings)) {
    warnings.push(...registry.lastFetchWarnings);
  }
  if (monarchClient.lastFetchTruncated) {
    const cap = monarchClient.lastFetchMeta?.cap;
    warnings.push(
      cap
        ? `Monarch stopped at ${cap.toLocaleString()} transactions; narrow lookback to inspect older charges.`
        : "Monarch transaction fetch was truncated; narrow lookback to inspect older charges."
    );
  }
  if (warnings.length > 0) {
    onProgress?.(`Warnings (${warnings.length}): ${warnings.join(" | ")}`);
  }

  const state = {
    inProgress: false,
    timestamp: Date.now(),
    lookbackDays,
    tolerance,
    toleranceDays: safeWindowDays,
    receiptCount: receipts.length,
    untaggedTxCount: transactions.length,
    transactionsTruncated: Boolean(monarchClient.lastFetchTruncated),
    warnings,
    counts: {
      direct: tier1.matches.length,
      split: tier2.matches.length,
      tip: tierTip.matches.length,
      refund: tierRefund.matches.length,
      near: closest.nearMatches.length,
      orphan: closest.orphanCharges.length,
    },
    orphanTruncatedCount: closest.truncatedCount,
    matches: serializeCompact(matches),
    nearMatches: serializeCompact(closest.nearMatches),
    orphanCharges: closest.orphanCharges,
    unmatchedReceipts: serializeCompact(unmatchedReceipts),
  };

  return {
    state,
    matches,
    nearMatches: closest.nearMatches,
    orphanCharges: closest.orphanCharges,
    unmatchedReceipts,
  };
}
