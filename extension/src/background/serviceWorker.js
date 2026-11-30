/**
 * Background Service Worker for Milkweed Extension.
 * Handles lifecycle events, periodic badge updates, popup-resilient background
 * receipt scans, and optional background Tier 1 auto-sync with Undo snapshots.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient } from "../clients/monarchClient.js";
import {
  matchDirect,
  matchSplitShipments,
  matchDeliveryTips,
  matchRefunds,
  buildSplitsForOrder,
} from "../engine/matcher.js";

const browserAPI = globalThis.browser || globalThis.chrome;

const GRAPHQL_URL = "https://api.monarch.com/graphql";
const MAX_BADGE_SCAN = 2000;
const AUTO_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12 hours

const UNTAGGED_COUNT_QUERY = `
  query GetUntaggedRetailCount($startDate: Date, $limit: Int, $offset: Int) {
    allTransactions(
      filters: {
        startDate: $startDate
      }
      limit: $limit
      offset: $offset
    ) {
      totalCount
      results {
        id
        pending
        plaidName
        merchant {
          name
        }
        tags {
          name
        }
      }
    }
  }
`;

const CONNECTOR_PATTERNS = {
  amazon: ["amazon", "amzn", "prime video", "kindle", "audible", "whole foods", "amazon fresh", "aws"],
  target: ["target", "target.com", "tgt", "target circle", "target store", "target t-", "shipt"],
  shop_app: [
    "shop pay", "shopify", "shop.app", "sp *", "sp ", "quince", "vuori", "allbirds", "brooklinen",
    "glossier", "oura", "cotopaxi", "ruggable", "rothys", "blueland", "gymshark",
    "bombas", "chubbies", "caraway", "our place"
  ],
  walmart: ["walmart", "wal-mart", "wm supercenter", "walmart.com", "walmart grocery"],
  costco: ["costco", "costco wholesale", "costco.com", "costco gas", "costco whse"],
};

let activeScanPromise = null;

browserAPI?.runtime?.onInstalled?.addListener(async (details) => {
  if (details.reason === "install") {
    await browserAPI.storage.local.set({
      lookback_days: 60,
      tolerance: 0.01,
      enabled_connectors: ["amazon"],
      auto_sync_tier1: false,
    });
  }
  if (browserAPI.alarms) {
    browserAPI.alarms.create("check_untagged_retail", { periodInMinutes: 60 });
  }
  updateBadgeAndMaybeAutoSync();
});

browserAPI?.runtime?.onStartup?.addListener(() => {
  updateBadgeAndMaybeAutoSync();
});

if (browserAPI?.alarms) {
  browserAPI.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "check_untagged_retail" || alarm.name === "check_untagged_amazon") {
      updateBadgeAndMaybeAutoSync();
    }
  });
}

browserAPI?.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
  if (message?.type === "UPDATE_BADGE") {
    if (typeof message.count === "number") {
      setBadge(message.count);
      sendResponse?.({ ok: true });
    } else {
      updateBadge().then(() => sendResponse?.({ ok: true }));
    }
    return true;
  }

  if (message?.type === "RUN_SCAN") {
    runBackgroundScan({
      lookbackDays: message.lookbackDays,
      tolerance: message.tolerance,
    })
      .then(state => sendResponse?.({ ok: true, state }))
      .catch(err => sendResponse?.({ ok: false, error: err?.message || "Scan failed" }));
    return true;
  }

  return false;
});

/**
 * Execute a full multi-retailer receipt scan in the background worker and persist
 * the results in storage.local so closing the popup mid-scan never loses progress.
 */
const MAX_SCAN_CACHE_CHARS = 1_500_000;

function stripBulkyFields(key, value) {
  if (key === "rawData" || key === "rawHtml" || key === "raw") return undefined;
  return value;
}

function serializeMatchesCompact(matches) {
  return JSON.parse(JSON.stringify(matches || [], stripBulkyFields));
}

async function saveScanStateSafely(state) {
  if (!browserAPI?.storage?.local?.set) return;
  try {
    let toStore = state;
    const serialized = JSON.stringify(state);
    if (serialized.length > MAX_SCAN_CACHE_CHARS) {
      toStore = { ...state, matches: [], cacheTruncated: true };
    }
    await browserAPI.storage.local.remove?.("last_scan_state").catch?.(() => {});
    await browserAPI.storage.local.set({ last_scan_state: toStore });
  } catch (cacheErr) {
    // Non-fatal: Safari enforces tighter storage.local quotas than Chrome/Firefox.
    // Clear stale cache and store a tiny summary so reconciliation still succeeds.
    try {
      await browserAPI.storage.local.remove?.("last_scan_state");
    } catch (_) {}
    console.warn("Milkweed: skipped persisting scan cache due to storage quota:", cacheErr?.message || cacheErr);
  }
}

export async function runBackgroundScan({ lookbackDays = 60, tolerance = 0.01 } = {}) {
  if (activeScanPromise) {
    return activeScanPromise;
  }

  activeScanPromise = (async () => {
    await saveScanStateSafely({
      inProgress: true,
      startedAt: Date.now(),
    });

    try {
      const stored = await browserAPI?.storage?.local?.get(["monarch_token", "learned_category_rules"]);
      const learnedRules = stored?.learned_category_rules || {};

      const registry = new ConnectorRegistry();
      const monarchClient = new MonarchClient(stored?.monarch_token || null);
      if (!monarchClient.token) {
        await monarchClient.autoDetectToken();
      }

      const receipts = await registry.fetchAllReceipts({ lookbackDays });
      const basePatterns = await registry.getActiveMerchantPatterns();
      const discoveredMerchants = receipts
        .map(r => (r.merchantName || "").toLowerCase().trim())
        .filter(Boolean);
      const patterns = Array.from(new Set([...basePatterns, ...discoveredMerchants]));

      const transactions = await monarchClient.fetchUntaggedRetailTransactions({
        daysBack: lookbackDays,
        merchantPatterns: patterns,
      });

      setBadge(transactions.length);

      const tier1 = matchDirect(receipts, transactions, tolerance, 14, learnedRules);
      const tier2 = matchSplitShipments(
        receipts,
        transactions,
        tier1.matchedOrderIds,
        tier1.matchedTxIds,
        tolerance,
        28,
        learnedRules
      );
      const tierTip = matchDeliveryTips(
        receipts,
        transactions,
        tier2.matchedOrderIds,
        tier2.matchedTxIds,
        tolerance,
        tier1.tipConsumedOrderIds,
        learnedRules
      );
      const tierRefund = matchRefunds(
        receipts,
        transactions,
        tierTip.matchedOrderIds,
        tierTip.matchedTxIds,
        tolerance,
        learnedRules
      );

      const allMatches = [
        ...tier1.matches,
        ...tier2.matches,
        ...tierTip.matches,
        ...tierRefund.matches,
      ];

      const state = {
        inProgress: false,
        timestamp: Date.now(),
        lookbackDays,
        tolerance,
        receiptCount: receipts.length,
        untaggedTxCount: transactions.length,
        counts: {
          direct: tier1.matches.length,
          split: tier2.matches.length,
          tip: tierTip.matches.length,
          refund: tierRefund.matches.length,
        },
        matches: serializeMatchesCompact(allMatches),
      };

      await saveScanStateSafely(state);
      return state;
    } catch (err) {
      const errorState = {
        inProgress: false,
        timestamp: Date.now(),
        error: err?.message || "Reconciliation scan failed",
        matches: [],
      };
      await saveScanStateSafely(errorState);
      throw err;
    } finally {
      activeScanPromise = null;
    }
  })();

  return activeScanPromise;
}

async function updateBadgeAndMaybeAutoSync() {
  await updateBadge();
  try {
    const data = await browserAPI?.storage?.local?.get([
      "auto_sync_tier1",
      "last_auto_sync_at",
      "lookback_days",
      "tolerance",
      "split_mode",
      "custom_tag",
      "learned_category_rules",
    ]);
    if (!data?.auto_sync_tier1) return;

    const lastRun = Number(data.last_auto_sync_at || 0);
    if (Date.now() - lastRun < AUTO_SYNC_INTERVAL_MS) return;

    const monarchClient = new MonarchClient();
    const token = await monarchClient.autoDetectToken();
    if (!token) return;

    const registry = new ConnectorRegistry();
    const lookback = Number(data.lookback_days || 60);
    const tolerance = Number(data.tolerance ?? 0.01);
    const learnedRules = data.learned_category_rules || {};

    const receipts = await registry.fetchAllReceipts({ lookbackDays: lookback });
    if (receipts.length === 0) {
      await browserAPI.storage.local.set({ last_auto_sync_at: Date.now() });
      return;
    }

    const patterns = await registry.getActiveMerchantPatterns();
    const transactions = await monarchClient.fetchUntaggedRetailTransactions({
      daysBack: lookback,
      merchantPatterns: patterns,
    });
    if (transactions.length === 0) {
      await browserAPI.storage.local.set({ last_auto_sync_at: Date.now() });
      return;
    }

    // Only auto-apply high-confidence exact (delta === 0) Tier 1 matches
    const tier1 = matchDirect(receipts, transactions, Math.min(tolerance, 0.01), 14, learnedRules);
    const highConfidence = tier1.matches.filter(m => m.delta <= 0.01);
    if (highConfidence.length === 0) {
      await browserAPI.storage.local.set({ last_auto_sync_at: Date.now() });
      return;
    }

    const categories = await monarchClient.loadCategoriesList();
    const shouldSplit = (data.split_mode || "split") === "split";
    const backupItems = [];

    for (const match of highConfidence) {
      const update = match.updates[0];
      const tx = match.transactions[0];
      if (!update || !tx) continue;

      try {
        let wasSplit = false;
        if (shouldSplit && match.order.items.length > 1 && !tx.hasSplitTransactions) {
          const fallbackCatId = await monarchClient.resolveCategoryId(update.categoryId);
          const splits = buildSplitsForOrder(match.order, tx, categories, fallbackCatId, learnedRules);
          if (splits.length > 1) {
            await monarchClient.splitTransaction({ transactionId: tx.id, splits });
            await monarchClient.updateTransaction({
              transactionId: tx.id,
              notes: update.notes,
              syncTag: match.tier,
              customTag: data.custom_tag || null,
              existingTags: tx.tags,
            });
            wasSplit = true;
          }
        }
        if (!wasSplit) {
          await monarchClient.updateTransaction({
            transactionId: tx.id,
            categoryId: update.categoryId,
            notes: update.notes,
            syncTag: match.tier,
            customTag: data.custom_tag || null,
            existingTags: tx.tags,
          });
        }
        backupItems.push({
          transactionId: tx.id,
          previousNotes: tx.notes || "",
          previousCategoryId: tx.categoryId || null,
          previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
          wasSplit,
        });
      } catch (_) {}
    }

    if (backupItems.length > 0) {
      await browserAPI.storage.local.set({
        last_sync_backup: {
          timestamp: Date.now(),
          items: backupItems,
        },
        last_auto_sync_at: Date.now(),
      });
      await updateBadge();
    } else {
      await browserAPI.storage.local.set({ last_auto_sync_at: Date.now() });
    }
  } catch (_) {}
}

async function resolveMonarchToken(storedToken) {
  if (storedToken) return storedToken;
  const client = new MonarchClient();
  return client.autoDetectToken();
}

async function updateBadge() {
  try {
    const data = await browserAPI?.storage?.local?.get(["monarch_token", "lookback_days", "enabled_connectors"]);
    const token = await resolveMonarchToken(data?.monarch_token);
    if (!token) {
      setBadge(0);
      return;
    }

    const enabledIds = Array.isArray(data?.enabled_connectors) && data.enabled_connectors.length > 0
      ? data.enabled_connectors
      : ["amazon"];
    const activePatterns = [];
    for (const id of enabledIds) {
      if (CONNECTOR_PATTERNS[id]) {
        activePatterns.push(...CONNECTOR_PATTERNS[id]);
      }
    }

    const daysBack = data?.lookback_days || 60;
    const start = new Date();
    start.setDate(start.getDate() - daysBack);
    const startDate = start.toISOString().split("T")[0];

    const allResults = [];
    let offset = 0;

    while (offset < MAX_BADGE_SCAN) {
      const resp = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Token ${token}`,
        },
        body: JSON.stringify({
          query: UNTAGGED_COUNT_QUERY,
          variables: { startDate, limit: 200, offset },
        }),
      });

      if (!resp.ok) return;
      const res = await resp.json();
      const block = res?.data?.allTransactions;
      const batch = block?.results || [];
      const totalCount = block?.totalCount ?? batch.length;

      allResults.push(...batch);
      offset += batch.length;

      if (batch.length === 0 || offset >= totalCount) {
        break;
      }
    }

    const untagged = allResults.filter(t => {
      if (t.pending) return false;
      const tagNames = (t.tags || []).map(tag => tag.name);
      if (tagNames.includes("Retail Sync")) return false;
      const combined = `${t.merchant?.name || ""} ${t.plaidName || ""}`.toLowerCase();
      return activePatterns.some(pat => combined.includes(pat));
    });

    setBadge(untagged.length);
  } catch (_) {
    // Fail silently in background
  }
}

function setBadge(count) {
  if (!browserAPI?.action) return;
  const text = count > 0 ? String(count) : "";
  browserAPI.action.setBadgeText({ text });
  browserAPI.action.setBadgeBackgroundColor({ color: "#e0533c" });
}
