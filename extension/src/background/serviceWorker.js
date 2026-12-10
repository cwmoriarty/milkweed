/**
 * Background Service Worker for Milkweed Extension.
 * Handles lifecycle events, periodic badge updates, popup-resilient background
 * receipt scans, and optional background Tier 1 auto-sync with Undo snapshots.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient } from "../clients/monarchClient.js";
import { matchDirect, buildSplitsForOrder } from "../engine/matcher.js";
import { runReconciliationScan, getRecentAuthedPlatforms } from "../engine/scanPipeline.js";
import { pushUndoEntry } from "../utils/undoStack.js";
import { logDiag, isAbortError } from "../utils/diag.js";

const browserAPI = globalThis.browser || globalThis.chrome;

const AUTO_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MILKWEED_APP_PATH = "src/popup/popup.html";
const MONARCH_MAIN_SCRIPT_ID = "milkweed-monarch-main-hook";

async function ensureMonarchMainWorldScript() {
  const scripting = browserAPI?.scripting;
  if (!scripting?.registerContentScripts) return;
  try {
    const existing = await scripting.getRegisteredContentScripts?.({ ids: [MONARCH_MAIN_SCRIPT_ID] });
    if (Array.isArray(existing) && existing.length > 0) {
      await scripting.unregisterContentScripts({ ids: [MONARCH_MAIN_SCRIPT_ID] });
    }
    await scripting.registerContentScripts([
      {
        id: MONARCH_MAIN_SCRIPT_ID,
        matches: ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"],
        js: ["src/content/monarchMainHook.js"],
        runAt: "document_start",
        world: "MAIN",
      },
    ]);
  } catch (e) {
    // Browsers without MAIN-world scripting registration fall back to monarchInjector.js
    logDiag("serviceWorker.registerMainHook", e);
  }
}

ensureMonarchMainWorldScript();

export async function openOrFocusMilkweedTab() {
  const api = globalThis.browser || globalThis.chrome || browserAPI;
  const appUrl = api?.runtime?.getURL?.(MILKWEED_APP_PATH);
  if (!appUrl || !api?.tabs) return null;

  const focusTab = async (tab) => {
    await api.tabs.update(tab.id, { active: true });
    if (tab.windowId != null && api.windows?.update) {
      try {
        await api.windows.update(tab.windowId, { focused: true });
      } catch (e) {
        logDiag("serviceWorker.focusWindow", e);
      }
    }
    return tab;
  };

  // 1. Reuse an already-open Milkweed tab when found
  try {
    const existingTabs = await api.tabs.query({ url: `${appUrl}*` });
    const existing = Array.isArray(existingTabs) ? existingTabs[0] : null;
    if (existing?.id != null) {
      return await focusTab(existing);
    }
  } catch (e) {
    logDiag("serviceWorker.openTabQuery", e);
  }

  // 2. Fallback for Safari/browsers where tabs.query({ url }) skips extension URLs
  try {
    const stored = await api.storage?.local?.get?.("milkweed_tab_id");
    const savedTabId = stored?.milkweed_tab_id;
    if (typeof savedTabId === "number" && api.tabs.get) {
      const savedTab = await api.tabs.get(savedTabId).catch(() => null);
      if (savedTab?.id != null && typeof savedTab.url === "string" && savedTab.url.startsWith(appUrl)) {
        return await focusTab(savedTab);
      }
    }
  } catch (e) {
    logDiag("serviceWorker.openTabFallback", e);
  }

  // 3. Open a fresh full browser tab and save its ID for reuse
  const created = await api.tabs.create({ url: appUrl });
  if (created?.id != null && api.storage?.local?.set) {
    try {
      await api.storage.local.set({ milkweed_tab_id: created.id });
    } catch (e) {
      logDiag("serviceWorker.saveTabId", e);
    }
  }
  return created;
}

browserAPI?.action?.onClicked?.addListener(() => {
  openOrFocusMilkweedTab().catch(err => logDiag("serviceWorker.actionClick", err));
});


let activeScanPromise = null;
let activeScanAbort = null;
let activeScanGeneration = 0;
let activeScanStartedAt = null;
let activeScanLog = [];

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
    const run = async () => {
      let count = null;
      if (typeof message.count === "number") {
        count = message.count;
        setBadge(count, message.lookbackDays ?? null);
      } else {
        count = await updateBadge();
      }
      return { ok: true, count };
    };
    if (typeof globalThis.browser !== "undefined") {
      return run();
    }
    run().then(res => sendResponse?.(res));
    return true;
  }

  if (message?.type === "GET_SCAN_STATUS") {
    const res = {
      ok: true,
      inProgress: Boolean(activeScanPromise),
      startedAt: activeScanStartedAt,
      verboseLog: activeScanLog.slice(-60),
    };
    if (typeof globalThis.browser !== "undefined") {
      return Promise.resolve(res);
    }
    sendResponse?.(res);
    return false;
  }

  if (message?.type === "CANCEL_SCAN") {
    const run = async () => {
      activeScanGeneration += 1;
      activeScanAbort?.abort();
      activeScanAbort = null;
      activeScanPromise = null;
      activeScanStartedAt = null;
      activeScanLog = [];
      try {
        await browserAPI?.storage?.local?.remove?.("last_scan_state");
      } catch (e) {
        logDiag("serviceWorker.cancelScan", e);
      }
      return { ok: true };
    };
    if (typeof globalThis.browser !== "undefined") {
      return run();
    }
    run().then(res => sendResponse?.(res));
    return true;
  }

  if (message?.type === "RUN_SCAN") {
    const run = () =>
      runBackgroundScan({
        lookbackDays: message.lookbackDays,
        tolerance: message.tolerance,
      })
        .then(state => ({ ok: true, state }))
        .catch(err => ({
          ok: false,
          error: err?.message || "Scan failed",
          status: err?.status ?? null,
          code: err?.code ?? null,
          retryAfterSeconds: err?.retryAfterSeconds ?? null,
        }));
    if (typeof globalThis.browser !== "undefined") {
      return run();
    }
    run().then(res => sendResponse?.(res));
    return true;
  }

  return false;
});

/**
 * Execute a full multi-retailer receipt scan in the background worker and persist
 * the results in storage.local so closing the popup mid-scan never loses progress.
 */
const MAX_SCAN_CACHE_CHARS = 1_500_000;

async function saveScanStateSafely(state) {
  if (!browserAPI?.storage?.local?.set) return;
  try {
    let toStore = state;
    const serialized = JSON.stringify(state);
    if (serialized.length > MAX_SCAN_CACHE_CHARS) {
      toStore = { ...state, matches: [], nearMatches: [], unmatchedReceipts: [], cacheTruncated: true };
    }
    await browserAPI.storage.local.remove?.("last_scan_state")?.catch?.(e => logDiag("serviceWorker.clearScanState", e));
    await browserAPI.storage.local.set({ last_scan_state: toStore });
  } catch (cacheErr) {
    // Non-fatal: Safari enforces tighter storage.local quotas than Chrome/Firefox.
    // Clear stale cache and store a tiny summary so reconciliation still succeeds.
    try {
      await browserAPI.storage.local.remove?.("last_scan_state");
    } catch (e) {
      logDiag("serviceWorker.clearScanState", e);
    }
    console.warn("Milkweed: skipped persisting scan cache due to storage quota:", cacheErr?.message || cacheErr);
  }
}

export async function runBackgroundScan({ lookbackDays = 60, tolerance = 0.01 } = {}) {
  if (activeScanPromise) {
    return activeScanPromise;
  }

  const myGen = ++activeScanGeneration;
  const abortController = new AbortController();
  activeScanAbort = abortController;
  const startedAt = Date.now();
  activeScanStartedAt = startedAt;
  activeScanLog = [];
  const appendLog = (msg) => {
    if (myGen !== activeScanGeneration) return;
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    const line = `[${elapsed}s] ${msg}`;
    activeScanLog.push(line);
    if (activeScanLog.length > 60) activeScanLog = activeScanLog.slice(-60);
    try {
      browserAPI?.runtime
        ?.sendMessage?.({ type: "SCAN_PROGRESS", message: msg, line, verboseLog: activeScanLog.slice(-60) })
        ?.catch?.(() => {}); // No popup open to receive progress: expected
    } catch (e) {
      logDiag("serviceWorker.progress", e);
    }
  };

  // Keep Chrome MV3 service worker awake during long multi-year scans
  const keepaliveTimer = setInterval(() => {
    try {
      browserAPI?.runtime?.getPlatformInfo?.(() => {});
    } catch (e) {
      logDiag("serviceWorker.keepalive", e);
    }
  }, 20_000);
  keepaliveTimer?.unref?.();

  activeScanPromise = (async () => {
    appendLog(`Background scan started (lookback: ${lookbackDays}d, tolerance: ±$${Number(tolerance).toFixed(2)}).`);
    await saveScanStateSafely({ inProgress: true, startedAt, verboseLog: activeScanLog.slice(-60) });

    try {
      const stored = await browserAPI?.storage?.local?.get(["monarch_token", "learned_category_rules"]);
      const monarchClient = new MonarchClient(stored?.monarch_token || null);
      if (!monarchClient.token) {
        await monarchClient.autoDetectToken();
      }

      const { state } = await runReconciliationScan({
        registry: new ConnectorRegistry(),
        monarchClient,
        lookbackDays,
        tolerance,
        learnedRules: stored?.learned_category_rules || {},
        onProgress: appendLog,
        signal: abortController.signal,
        authedPlatforms: await getRecentAuthedPlatforms(),
        onUntaggedCount: count => setBadge(count, lookbackDays),
      });
      if (myGen !== activeScanGeneration) return { cancelled: true };

      const finalState = { ...state, verboseLog: activeScanLog.slice(-60) };
      await saveScanStateSafely(finalState);
      return finalState;
    } catch (err) {
      if (myGen !== activeScanGeneration || isAbortError(err)) return { cancelled: true };
      logDiag("serviceWorker.runBackgroundScan", err);
      await saveScanStateSafely({
        inProgress: false,
        timestamp: Date.now(),
        error: err?.message || "Reconciliation scan failed",
        verboseLog: activeScanLog.slice(-60),
        matches: [],
      });
      throw err;
    } finally {
      clearInterval(keepaliveTimer);
      if (myGen === activeScanGeneration) {
        activeScanPromise = null;
        activeScanAbort = null;
        activeScanStartedAt = null;
      }
    }
  })();

  return activeScanPromise;
}

async function restoreBadgeFromStorage() {
  try {
    const stored = await browserAPI?.storage?.local?.get?.("last_badge_state");
    const last = stored?.last_badge_state;
    if (last && typeof last.count === "number") {
      setBadge(last.count, last.lookbackDays ?? null);
    }
  } catch (e) {
    logDiag("serviceWorker.restoreBadge", e);
  }
}

async function updateBadgeAndMaybeAutoSync() {
  await restoreBadgeFromStorage();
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
    // Avoid unsolicited background GraphQL polling against api.monarch.com while the user
    // is browsing Monarch unless background Tier-1 Auto-Sync is explicitly enabled.
    if (!data?.auto_sync_tier1) return;

    const lastRun = Number(data.last_auto_sync_at || 0);
    if (Date.now() - lastRun < AUTO_SYNC_INTERVAL_MS) return;

    const monarchClient = new MonarchClient();
    await monarchClient.autoDetectToken();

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
            wasSplit = true;
            backupItems.push({
              transactionId: tx.id,
              previousNotes: tx.notes || "",
              previousCategoryId: tx.categoryId || null,
              previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
              wasSplit: true,
            });
            await monarchClient.updateTransaction({
              transactionId: tx.id,
              notes: update.notes,
              existingNotes: tx.notes || "",
              syncTag: match.tier,
              customTag: data.custom_tag || null,
              existingTags: tx.tags,
            });
          }
        }
        if (!wasSplit) {
          await monarchClient.updateTransaction({
            transactionId: tx.id,
            categoryId: update.categoryId,
            notes: update.notes,
            existingNotes: tx.notes || "",
            syncTag: match.tier,
            customTag: data.custom_tag || null,
            existingTags: tx.tags,
          });
          backupItems.push({
            transactionId: tx.id,
            previousNotes: tx.notes || "",
            previousCategoryId: tx.categoryId || null,
            previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
            wasSplit: false,
          });
        }
      } catch (e) {
        logDiag("serviceWorker.autoSyncItem", e);
      }
    }

    if (backupItems.length > 0) {
      await pushUndoEntry({ source: "auto", items: backupItems });
      await browserAPI.storage.local.set({ last_auto_sync_at: Date.now() });
      await updateBadge();
    } else {
      await browserAPI.storage.local.set({ last_auto_sync_at: Date.now() });
    }
  } catch (e) {
    logDiag("serviceWorker.autoSync", e);
  }
}

async function updateBadge() {
  try {
    const data = await browserAPI?.storage?.local?.get(["monarch_token", "lookback_days"]);
    const activePatterns = await new ConnectorRegistry().getActiveMerchantPatterns();

    const configuredDays = Number(data?.lookback_days || 60);
    // Cap background hourly badge scans to 60 days so multi-year lookbacks don't pull 25k rows every hour
    const daysBack = Math.min(configuredDays, 60);
    const client = new MonarchClient(data?.monarch_token || null);
    const untagged = await client.fetchUntaggedRetailTransactions({
      daysBack,
      merchantPatterns: activePatterns,
    });

    setBadge(untagged.length, daysBack);
    return untagged.length;
  } catch (e) {
    logDiag("serviceWorker.updateBadge", e);
    return null;
  }
}

function setBadge(count, lookbackDays = null) {
  const safeCount = Math.max(0, Number(count) || 0);
  if (browserAPI?.action) {
    const text = safeCount > 0 ? String(safeCount) : "";
    browserAPI.action.setBadgeText({ text });
    browserAPI.action.setBadgeBackgroundColor({ color: "#2d6a4f" });
    const title =
      safeCount > 0
        ? `Milkweed — ${safeCount} untagged retail ${safeCount === 1 ? "charge" : "charges"} in Monarch`
        : "Milkweed — All retail charges tagged in Monarch";
    browserAPI.action.setTitle?.({ title });
  }
  browserAPI?.storage?.local
    ?.set?.({
      last_badge_state: {
        count: safeCount,
        lookbackDays: lookbackDays ? Number(lookbackDays) : null,
        updatedAt: Date.now(),
      },
    })
    ?.catch?.(e => logDiag("serviceWorker.setBadge", e));
}
