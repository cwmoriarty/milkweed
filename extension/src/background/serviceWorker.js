/**
 * Background Service Worker for Milkweed Extension.
 * Handles lifecycle events, periodic badge updates, popup-resilient background
 * receipt scans, and optional background Tier 1 auto-sync with Undo snapshots.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient, bumpSharedMonarchMutationEpoch } from "../clients/monarchClient.js";
import { matchDirect, buildSplitsForOrder } from "../engine/matcher.js";
import { runReconciliationScan, getRecentAuthedPlatforms } from "../engine/scanPipeline.js";
import { isReceiptAlreadyReconciled, readReconciledOrdersLedger, recordReconciledMatches } from "../engine/officialRetailSync.js";
import {
  MONARCH_TX_CACHE_TTL_MS,
  AMAZON_INVOICE_TTL_MS,
  RETAIL_DELTA_MAX_AGE_MS,
  MAP_TILE_CACHE_TTL_MS,
  pruneExpiredScanCacheEntries,
  pruneExcessScanCacheEntries,
  deleteScanCacheByPrefix,
} from "../utils/scanCache.js";
import { upsertUndoBatchItem } from "../utils/undoStack.js";
import { withMonarchMutationLock, isMonarchMutationActive } from "../utils/mutationLock.js";
import { logDiag, isAbortError } from "../utils/diag.js";
import { handleMonarchRetailSyncMessage } from "./retailSyncBridge.js";
import { handleMonarchMapMessage } from "./transactionMapBridge.js";

const browserAPI = globalThis.browser || globalThis.chrome;

const AUTO_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12 hours
const SCAN_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MILKWEED_APP_PATH = "src/popup/popup.html";
const MONARCH_ORIGIN_PATTERNS = ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"];
const MONARCH_DEFAULT_ORIGIN = "https://app.monarch.com";
const DEFAULT_MONARCH_MILKWEED_ROUTE = "/transactions/retail-sync";
const ALLOWED_PERMISSION_GRANTS = new Set(["target", "shop_app", "walmart", "costco", "all", "maps"]);
const MONARCH_MAIN_SCRIPT_ID = "milkweed-monarch-main-hook";

let mainScriptRegPromise = null;
let cachedScanMonarchClient = null;
let activeScanSignature = null;

browserAPI?.storage?.onChanged?.addListener?.((changes, areaName) => {
  if (areaName !== "local" || !changes) return;
  if (changes.milkweed_reconciled_orders || changes.sync_backup_stack) {
    bumpSharedMonarchMutationEpoch();
    deleteScanCacheByPrefix("monarch:range:").catch(() => {});
  }
  if (changes.monarch_token) {
    cachedScanMonarchClient = null;
    const prevTok = changes.monarch_token.oldValue;
    const nextTok = changes.monarch_token.newValue;
    if (prevTok && prevTok !== nextTok) {
      bumpSharedMonarchMutationEpoch();
      deleteScanCacheByPrefix("monarch:").catch(() => {});
    }
  }
});

async function ensureMonarchMainWorldScript({ force = false } = {}) {
  const scripting = browserAPI?.scripting;
  if (!scripting?.registerContentScripts) return;
  const run = async () => {
    try {
      const existing = await scripting.getRegisteredContentScripts?.({ ids: [MONARCH_MAIN_SCRIPT_ID] });
      if (Array.isArray(existing) && existing.length > 0) {
        if (!force) return;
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
      if (!/Duplicate script ID/i.test(String(e?.message || e))) {
        // Browsers without MAIN-world scripting registration fall back to monarchInjector.js
        logDiag("serviceWorker.registerMainHook", e);
      }
    }
  };
  const next = (mainScriptRegPromise || Promise.resolve()).then(run, run);
  mainScriptRegPromise = next;
  return next;
}

ensureMonarchMainWorldScript({ force: false });

function normalizeMonarchRoute(route) {
  const raw = String(route || "").trim();
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\r\n]/.test(raw)) {
    return DEFAULT_MONARCH_MILKWEED_ROUTE;
  }
  return raw;
}

function getMonarchOriginFromUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (
      parsed.protocol === "https:" &&
      (parsed.hostname === "app.monarch.com" || parsed.hostname === "app.monarchmoney.com")
    ) {
      return parsed.origin;
    }
  } catch (e) {
    logDiag("serviceWorker.monarchOrigin", e);
  }
  return MONARCH_DEFAULT_ORIGIN;
}

function isMonarchMilkweedUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (
      parsed.protocol !== "https:" ||
      (parsed.hostname !== "app.monarch.com" && parsed.hostname !== "app.monarchmoney.com")
    ) {
      return false;
    }
    const p = parsed.pathname || "";
    const s = parsed.search || "";
    if (p === "/transactions/retail-sync" || p.startsWith("/transactions/retail-sync/")) return true;
    if (
      p === "/settings/referrals" ||
      p.startsWith("/settings/referrals/") ||
      p === "/referrals" ||
      p.startsWith("/referrals/")
    ) {
      return true;
    }
    if ((p === "/transactions" || p === "/transactions/") && /(?:^\?|&)view=milkweed(?:-map)?(?:&|$)/i.test(s)) {
      return true;
    }
    if (
      p === "/milkweed" ||
      p.startsWith("/milkweed/") ||
      p === "/transactions/map" ||
      p.startsWith("/transactions/map/")
    ) {
      return true;
    }
    return false;
  } catch (e) {
    logDiag("serviceWorker.isMonarchMilkweedUrl", e);
    return false;
  }
}

async function focusBrowserTab(api, tab) {
  if (!api?.tabs || tab?.id == null) return tab;
  await api.tabs.update(tab.id, { active: true });
  if (tab.windowId != null && api.windows?.update) {
    try {
      await api.windows.update(tab.windowId, { focused: true });
    } catch (e) {
      logDiag("serviceWorker.focusWindow", e);
    }
  }
  return tab;
}

async function navigateMonarchTabToRoute(api, tab, route) {
  const safeRoute = normalizeMonarchRoute(route);
  if (api?.tabs?.sendMessage && tab?.id != null) {
    try {
      const ack = await api.tabs.sendMessage(tab.id, {
        type: "MILKWEED_NAVIGATE",
        route: safeRoute,
      });
      if (ack?.ok) return tab;
    } catch (e) {
      logDiag("serviceWorker.spaNavigate", e);
    }
  }
  const targetUrl = `${getMonarchOriginFromUrl(tab?.url)}${safeRoute}`;
  await api.tabs.update(tab.id, { active: true, url: targetUrl });
  return tab;
}

export async function openOrFocusMilkweedTab({
  route = DEFAULT_MONARCH_MILKWEED_ROUTE,
  preserveMilkweedRoute = true,
} = {}) {
  const api = globalThis.browser || globalThis.chrome || browserAPI;
  if (!api?.tabs) return null;
  const safeRoute = normalizeMonarchRoute(route);

  const pickBestMonarchTab = (tabs) => {
    const valid = (Array.isArray(tabs) ? tabs : []).filter((t) => t?.id != null);
    if (valid.length === 0) return null;
    return (
      valid.find((t) => t.active && isMonarchMilkweedUrl(t.url)) ||
      valid.find((t) => isMonarchMilkweedUrl(t.url)) ||
      valid.find((t) => t.active) ||
      valid[0]
    );
  };

  // 1. Focus an already-open Monarch tab (and SPA-navigate into Milkweed if needed)
  try {
    const monarchTabs = await api.tabs.query({ url: MONARCH_ORIGIN_PATTERNS });
    const existing = pickBestMonarchTab(monarchTabs);
    if (existing?.id != null) {
      await focusBrowserTab(api, existing);
      if (!preserveMilkweedRoute || !isMonarchMilkweedUrl(existing.url)) {
        await navigateMonarchTabToRoute(api, existing, safeRoute);
      }
      return existing;
    }
  } catch (e) {
    logDiag("serviceWorker.openTabQuery", e);
  }

  // 2. Fallback for browsers where tabs.query({ url }) skips tabs without active focus
  try {
    const stored = await api.storage?.local?.get?.("milkweed_monarch_tab_id");
    const savedTabId = stored?.milkweed_monarch_tab_id;
    if (typeof savedTabId === "number" && api.tabs.get) {
      const savedTab = await api.tabs.get(savedTabId).catch((e) => {
        logDiag("serviceWorker.openTabGet", e);
        return null;
      });
      if (
        savedTab?.id != null &&
        typeof savedTab.url === "string" &&
        /^https:\/\/app\.monarch(?:money)?\.com(?:\/|$)/i.test(savedTab.url)
      ) {
        await focusBrowserTab(api, savedTab);
        if (!preserveMilkweedRoute || !isMonarchMilkweedUrl(savedTab.url)) {
          await navigateMonarchTabToRoute(api, savedTab, safeRoute);
        }
        return savedTab;
      }
    }
  } catch (e) {
    logDiag("serviceWorker.openTabFallback", e);
  }

  // 3. No Monarch tab open: open Monarch directly on Milkweed Retail Sync
  const created = await api.tabs.create({ url: `${MONARCH_DEFAULT_ORIGIN}${safeRoute}` });
  if (created?.id != null && api.storage?.local?.set) {
    try {
      await api.storage.local.set({ milkweed_monarch_tab_id: created.id });
    } catch (e) {
      logDiag("serviceWorker.saveTabId", e);
    }
  }
  return created;
}

export const openOrFocusMonarchTab = openOrFocusMilkweedTab;

export async function openPermissionsHelperTab({ grant = null, returnTabId = null } = {}) {
  const api = globalThis.browser || globalThis.chrome || browserAPI;
  const baseUrl = api?.runtime?.getURL?.(MILKWEED_APP_PATH);
  if (!baseUrl || !api?.tabs) return null;

  const params = [];
  const cleanGrant = typeof grant === "string" ? grant.trim().toLowerCase() : "";
  if (cleanGrant && ALLOWED_PERMISSION_GRANTS.has(cleanGrant)) {
    params.push(`grant=${encodeURIComponent(cleanGrant)}`);
  }
  if (typeof returnTabId === "number" && Number.isInteger(returnTabId) && returnTabId >= 0) {
    params.push(`returnTabId=${returnTabId}`);
  }
  const targetUrl = params.length > 0 ? `${baseUrl}?${params.join("&")}` : baseUrl;

  try {
    const existingTabs = await api.tabs.query({ url: `${baseUrl}*` });
    const existing = Array.isArray(existingTabs) ? existingTabs[0] : null;
    if (existing?.id != null) {
      await api.tabs.update(existing.id, { active: true, url: targetUrl });
      if (existing.windowId != null && api.windows?.update) {
        try {
          await api.windows.update(existing.windowId, { focused: true });
        } catch (e) {
          logDiag("serviceWorker.helperFocusWindow", e);
        }
      }
      return existing;
    }
  } catch (e) {
    logDiag("serviceWorker.helperTabQuery", e);
  }

  return await api.tabs.create({ url: targetUrl });
}

browserAPI?.action?.onClicked?.addListener(() => {
  openOrFocusMilkweedTab().catch(err => logDiag("serviceWorker.actionClick", err));
});


let activeScanPromise = null;
let activeScanAbort = null;
let activeScanGeneration = 0;
let activeScanStartedAt = null;
let activeScanLastProgressAt = null;
let activeScanLog = [];
let autoSyncInFlight = false;

browserAPI?.runtime?.onInstalled?.addListener(async (details) => {
  ensureMonarchMainWorldScript({ force: true });
  if (details.reason === "install") {
    const reg = new ConnectorRegistry();
    const initialConnectors = await reg.getEnabledConnectorIds().catch(() => ["amazon"]);
    await browserAPI.storage.local.set({
      lookback_days: 60,
      tolerance: 0.01,
      tolerance_days: 14,
      enabled_connectors: initialConnectors.length > 0 ? initialConnectors : ["amazon"],
      auto_sync_tier1: false,
    });
  }
  if (browserAPI.alarms) {
    const jitterMinutes = 1 + Math.floor(Math.random() * 55);
    browserAPI.alarms.create("check_untagged_retail", {
      delayInMinutes: jitterMinutes,
      periodInMinutes: 60,
    });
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

function isTrustedExtensionPageSender(sender) {
  if (!sender || typeof sender !== "object") return false;
  const runtimeId = browserAPI?.runtime?.id;
  if (runtimeId && sender.id && sender.id !== runtimeId) {
    return false;
  }
  const rawUrl = String(sender.url || sender.origin || sender.tab?.url || "");
  if (rawUrl) {
    if (/^(?:https?|file|about|data|blob|ftp):/i.test(rawUrl)) return false;
    const extPrefix = String(browserAPI?.runtime?.getURL?.("") || "");
    if (extPrefix && !rawUrl.toLowerCase().startsWith(extPrefix.toLowerCase())) {
      return false;
    }
    return true;
  }
  if (!runtimeId || sender.id !== runtimeId) return false;
  if (sender.tab) return false;
  return true;
}

function isTrustedMonarchContentSender(sender) {
  if (!sender || typeof sender !== "object") return false;
  const runtimeId = browserAPI?.runtime?.id;
  if (runtimeId && sender.id && sender.id !== runtimeId) {
    return false;
  }
  if (typeof sender.frameId === "number" && sender.frameId !== 0) {
    return false;
  }
  const rawUrl = String(sender.url || sender.tab?.url || "");
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === "app.monarch.com" || parsed.hostname === "app.monarchmoney.com")
    );
  } catch (e) {
    logDiag("serviceWorker.monarchSender", e);
    return false;
  }
}

async function cancelActiveBackgroundScan() {
  activeScanGeneration += 1;
  activeScanAbort?.abort();
  activeScanAbort = null;
  activeScanPromise = null;
  activeScanStartedAt = null;
  activeScanLastProgressAt = null;
  activeScanLog = [];
  try {
    await browserAPI?.storage?.local?.remove?.("last_scan_state");
  } catch (e) {
    logDiag("serviceWorker.cancelScan", e);
  }
  return { ok: true };
}

browserAPI?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (message?.type === "OPEN_PERMISSIONS_HELPER") {
    if (!isTrustedExtensionPageSender(sender) && !isTrustedMonarchContentSender(sender)) {
      return false;
    }
    const runHelper = async () => {
      await openPermissionsHelperTab({
        grant: message.grant || null,
        returnTabId: sender?.tab?.id ?? null,
      });
      return { ok: true };
    };
    if (typeof globalThis.browser !== "undefined") {
      return runHelper();
    }
    runHelper().then((res) => sendResponse?.(res));
    return true;
  }

  if (message?.type === "OPEN_MONARCH_MILKWEED") {
    if (!isTrustedExtensionPageSender(sender) && !isTrustedMonarchContentSender(sender)) {
      return false;
    }
    const runOpenMonarch = async () => {
      await openOrFocusMilkweedTab({
        route: message.route || DEFAULT_MONARCH_MILKWEED_ROUTE,
        preserveMilkweedRoute: Boolean(message.preserveMilkweedRoute),
      });
      return { ok: true };
    };
    if (typeof globalThis.browser !== "undefined") {
      return runOpenMonarch();
    }
    runOpenMonarch().then((res) => sendResponse?.(res));
    return true;
  }

  if (message?.type === "FOCUS_RETURN_TAB") {
    if (!isTrustedExtensionPageSender(sender)) {
      return false;
    }
    const runFocus = async () => {
      const targetTabId = Number(message.tabId);
      if (Number.isInteger(targetTabId) && targetTabId >= 0 && browserAPI?.tabs?.get) {
        try {
          const tab = await browserAPI.tabs.get(targetTabId);
          if (tab?.id != null) {
            await focusBrowserTab(browserAPI, tab);
            return { ok: true };
          }
        } catch (e) {
          logDiag("serviceWorker.focusReturnTab", e);
        }
      }
      await openOrFocusMilkweedTab({ preserveMilkweedRoute: true });
      return { ok: true };
    };
    if (typeof globalThis.browser !== "undefined") {
      return runFocus();
    }
    runFocus().then((res) => sendResponse?.(res));
    return true;
  }

  if (message?.type === "OPEN_MILKWEED_TAB") {
    if (!isTrustedExtensionPageSender(sender) && !isTrustedMonarchContentSender(sender)) {
      return false;
    }
    const runOpen = async () => {
      if (typeof message.grant === "string" && message.grant.trim()) {
        await openPermissionsHelperTab({
          grant: message.grant,
          returnTabId: sender?.tab?.id ?? null,
        });
        return { ok: true };
      }
      const routeByView = {
        maps: "/transactions?view=milkweed-map",
        analytics: "/transactions?view=milkweed",
        retailers: "/settings/referrals",
        settings: "/settings/referrals",
        monarch: "/settings/referrals",
        main: DEFAULT_MONARCH_MILKWEED_ROUTE,
      };
      const targetRoute = routeByView[String(message.initialView || "").toLowerCase()] || DEFAULT_MONARCH_MILKWEED_ROUTE;
      await openOrFocusMilkweedTab({
        route: targetRoute,
        preserveMilkweedRoute: !message.initialView,
      });
      return { ok: true };
    };
    if (typeof globalThis.browser !== "undefined") {
      return runOpen();
    }
    runOpen().then(res => sendResponse?.(res));
    return true;
  }

  if (typeof message?.type === "string" && message.type.startsWith("MONARCH_RS_")) {
    if (!isTrustedMonarchContentSender(sender) && !isTrustedExtensionPageSender(sender)) {
      return false;
    }
    const runBridge = () =>
      handleMonarchRetailSyncMessage(message, {
        browserAPI,
        senderTabId: sender?.tab?.id ?? null,
        runBackgroundScan,
        cancelBackgroundScan: cancelActiveBackgroundScan,
        getScanRuntimeStatus: () => ({
          inProgress: Boolean(activeScanPromise),
          startedAt: activeScanStartedAt,
          lastProgressAt: activeScanLastProgressAt,
          verboseLog: activeScanLog.slice(),
        }),
        refreshBadge: () => updateBadge(),
      }).catch((err) => {
        logDiag("serviceWorker.retailSyncBridge", err);
        return {
          ok: false,
          error: err?.message || "Retail Sync request failed",
          status: err?.status ?? null,
          code: err?.code ?? null,
          retryAfterSeconds: err?.retryAfterSeconds ?? null,
        };
      });
    if (typeof globalThis.browser !== "undefined") {
      return runBridge();
    }
    runBridge().then((res) => sendResponse?.(res));
    return true;
  }

  if (
    typeof message?.type === "string" &&
    (message.type.startsWith("MONARCH_MAP_") || message.type.startsWith("MONARCH_ANALYTICS_"))
  ) {
    if (!isTrustedMonarchContentSender(sender) && !isTrustedExtensionPageSender(sender)) {
      return false;
    }
    const runMapBridge = () =>
      handleMonarchMapMessage(message, {
        browserAPI,
        senderTabId: sender?.tab?.id ?? null,
      }).catch((err) => {
        logDiag("serviceWorker.transactionMapBridge", err);
        return {
          ok: false,
          error: err?.message || "Transaction map request failed",
          status: err?.status ?? null,
        };
      });
    if (typeof globalThis.browser !== "undefined") {
      return runMapBridge();
    }
    runMapBridge().then((res) => sendResponse?.(res));
    return true;
  }

  if (!isTrustedExtensionPageSender(sender)) {
    return false;
  }

  if (message?.type === "UPDATE_BADGE") {
    const run = async () => {
      if (typeof message.count === "number") {
        const clampedDays = message.lookbackDays != null
          ? Math.max(1, Math.min(3650, Math.round(Number(message.lookbackDays) || 60)))
          : null;
        setBadge(message.count, clampedDays);
        return { ok: true, count: message.count, lookbackDays: clampedDays };
      }
      const badgeResult = await updateBadge();
      return {
        ok: true,
        count: badgeResult?.count ?? null,
        lookbackDays: badgeResult?.lookbackDays ?? null,
      };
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
      lastProgressAt: activeScanLastProgressAt,
      verboseLog: activeScanLog.slice(),
    };
    if (typeof globalThis.browser !== "undefined") {
      return Promise.resolve(res);
    }
    sendResponse?.(res);
    return false;
  }

  if (message?.type === "CANCEL_SCAN") {
    if (typeof globalThis.browser !== "undefined") {
      return cancelActiveBackgroundScan();
    }
    cancelActiveBackgroundScan().then(res => sendResponse?.(res));
    return true;
  }

  if (message?.type === "RUN_SCAN") {
    const safeLookbackDays = Math.max(1, Math.min(3650, Math.round(Number(message.lookbackDays) || 60)));
    const rawTol = Number(message.tolerance);
    const safeTolerance = Number.isFinite(rawTol) ? Math.max(0, Math.min(10, rawTol)) : 0.01;
    const rawDays = Number(message.toleranceDays);
    const safeToleranceDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(60, Math.round(rawDays))) : 14;
    const run = () =>
      runBackgroundScan({
        lookbackDays: safeLookbackDays,
        tolerance: safeTolerance,
        toleranceDays: safeToleranceDays,
        forceRefresh: Boolean(message.forceRefresh),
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

async function saveScanStateSafely(state, expectedGen = null) {
  if (!browserAPI?.storage?.local?.set) return;
  if (expectedGen !== null && expectedGen !== activeScanGeneration) return;
  try {
    let toStore = state;
    const serialized = JSON.stringify(state);
    if (serialized.length > MAX_SCAN_CACHE_CHARS) {
      toStore = { ...state, matches: [], nearMatches: [], unmatchedReceipts: [], cacheTruncated: true };
      if (JSON.stringify(toStore).length > MAX_SCAN_CACHE_CHARS && Array.isArray(toStore.verboseLog)) {
        // Only trim oldest lines if log alone still exceeds storage ceiling
        toStore = { ...toStore, verboseLog: toStore.verboseLog.slice(-1500) };
      }
    }
    await browserAPI.storage.local.remove?.("last_scan_state")?.catch?.(e => logDiag("serviceWorker.clearScanState", e));
    if (expectedGen !== null && expectedGen !== activeScanGeneration) return;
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

export async function runBackgroundScan({ lookbackDays = 60, tolerance = 0.01, toleranceDays = 14, forceRefresh = false, preferredTabId = null } = {}) {
  const safeLookback = Math.max(1, Math.min(3650, Math.round(Number(lookbackDays) || 60)));
  const rawTol = Number(tolerance);
  const safeTolerance = Number.isFinite(rawTol) ? Math.max(0, Math.min(10, rawTol)) : 0.01;
  const rawDays = Number(toleranceDays);
  const safeToleranceDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(60, Math.round(rawDays))) : 14;
  const reqSig = `${safeLookback}:${safeTolerance}:${safeToleranceDays}:${Boolean(forceRefresh)}`;

  if (activeScanPromise) {
    if (!forceRefresh && activeScanSignature === reqSig) {
      return activeScanPromise;
    }
    try { activeScanAbort?.abort(); } catch (e) { logDiag("serviceWorker.abortPreviousScan", e); }
  }

  const myGen = ++activeScanGeneration;
  activeScanSignature = reqSig;
  const abortController = new AbortController();
  activeScanAbort = abortController;
  const startedAt = Date.now();
  activeScanStartedAt = startedAt;
  activeScanLastProgressAt = startedAt;
  activeScanLog = [];
  let monarchProgressTabIds = [];
  if (browserAPI?.tabs?.query && browserAPI?.tabs?.sendMessage) {
    Promise.resolve(
      browserAPI.tabs.query({
        url: ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"],
      })
    )
      .then((tabs) => {
        if (Array.isArray(tabs)) {
          monarchProgressTabIds = tabs.map((t) => t?.id).filter((id) => typeof id === "number");
        }
      })
      .catch(() => {});
  }

  const appendLog = (msg) => {
    if (myGen !== activeScanGeneration) return;
    activeScanLastProgressAt = Date.now();
    const elapsed = ((activeScanLastProgressAt - startedAt) / 1000).toFixed(1);
    const line = `[${elapsed}s] ${msg}`;
    activeScanLog.push(line);
    try {
      browserAPI?.runtime
        ?.sendMessage?.({ type: "SCAN_PROGRESS", message: msg, line })
        ?.catch?.(() => {}); // No popup open to receive progress: expected
    } catch (e) {
      logDiag("serviceWorker.progress", e);
    }
    if (monarchProgressTabIds.length > 0 && browserAPI?.tabs?.sendMessage) {
      for (const tabId of monarchProgressTabIds) {
        try {
          browserAPI.tabs
            .sendMessage(tabId, {
              type: "MILKWEED_RS_SCAN_PROGRESS",
              message: msg,
              line,
            })
            ?.catch?.(() => {});
        } catch (e) {
          logDiag("serviceWorker.progressTab", e);
        }
      }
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
    appendLog(`Background scan started (lookback: ${safeLookback}d, tolerance: ±$${safeTolerance.toFixed(2)}, days: ±${safeToleranceDays}d).`);
    await saveScanStateSafely(
      { inProgress: true, startedAt, lastProgressAt: activeScanLastProgressAt, verboseLog: activeScanLog.slice() },
      myGen
    );

    let monarchClient = null;
    try {
      const stored = await browserAPI?.storage?.local?.get(["monarch_token", "learned_category_rules"]);
      const storedToken = stored?.monarch_token || null;
      monarchClient = cachedScanMonarchClient;
      if (
        !monarchClient ||
        (storedToken ? monarchClient.token !== storedToken : (!monarchClient._tokenFromHttpOnlyCookie && monarchClient.token !== null))
      ) {
        monarchClient = new MonarchClient(storedToken, { preferredTabId });
      } else if (preferredTabId != null) {
        monarchClient.preferredTabId = preferredTabId;
      }
      if (!monarchClient.token) {
        await monarchClient.autoDetectToken();
      }
      cachedScanMonarchClient = monarchClient;

      const { state } = await runReconciliationScan({
        registry: new ConnectorRegistry(),
        monarchClient,
        lookbackDays: safeLookback,
        tolerance: safeTolerance,
        toleranceDays: safeToleranceDays,
        learnedRules: stored?.learned_category_rules || {},
        onProgress: appendLog,
        signal: abortController.signal,
        authedPlatforms: await getRecentAuthedPlatforms(),
        onUntaggedCount: count => setBadge(count, safeLookback),
        forceRefresh: Boolean(forceRefresh),
      });
      if (myGen !== activeScanGeneration) return { cancelled: true };

      const finalState = { ...state, verboseLog: activeScanLog.slice() };
      await saveScanStateSafely(finalState, myGen);
      pruneExpiredScanCacheEntries({ prefix: "monarch:", maxAgeMs: MONARCH_TX_CACHE_TTL_MS * 6 }).catch(() => {});
      pruneExpiredScanCacheEntries({ prefix: "receipts:", maxAgeMs: RETAIL_DELTA_MAX_AGE_MS }).catch(() => {});
      pruneExpiredScanCacheEntries({ prefix: "tile:", maxAgeMs: MAP_TILE_CACHE_TTL_MS }).catch(() => {});
      pruneExpiredScanCacheEntries({ prefix: "amz_inv_v3:", maxAgeMs: AMAZON_INVOICE_TTL_MS }).catch(() => {});
      pruneExcessScanCacheEntries({ prefix: "", maxEntries: 2500 }).catch(() => {});
      return finalState;
    } catch (err) {
      if (myGen !== activeScanGeneration || isAbortError(err)) return { cancelled: true };
      logDiag("serviceWorker.runBackgroundScan", err);
      await saveScanStateSafely(
        {
          inProgress: false,
          timestamp: Date.now(),
          error: err?.message || "Reconciliation scan failed",
          errorStatus: err?.status ?? null,
          errorCode: err?.code ?? null,
          retryAfterSeconds: err?.retryAfterSeconds ?? null,
          verboseLog: activeScanLog.slice(),
          matches: [],
        },
        myGen
      );
      throw err;
    } finally {
      clearInterval(keepaliveTimer);
      monarchClient?.cleanupAutoProxyTab?.().catch?.(() => {});
      if (myGen === activeScanGeneration) {
        activeScanPromise = null;
        activeScanSignature = null;
        activeScanAbort = null;
        activeScanStartedAt = null;
        activeScanLastProgressAt = null;
      }
    }
  })();

  return activeScanPromise;
}

async function restoreBadgeFromStorage() {
  try {
    const stored = await browserAPI?.storage?.local?.get?.(["last_badge_state", "last_scan_state"]);
    const last = stored?.last_badge_state;
    if (last && typeof last.count === "number") {
      setBadge(last.count, last.lookbackDays ?? null);
    }
    const scanCache = stored?.last_scan_state;
    if (
      scanCache &&
      !scanCache.inProgress &&
      scanCache.timestamp &&
      Date.now() - Number(scanCache.timestamp) > SCAN_CACHE_TTL_MS
    ) {
      await browserAPI.storage.local.remove?.("last_scan_state");
    }
  } catch (e) {
    logDiag("serviceWorker.restoreBadge", e);
  }
}

async function updateBadgeAndMaybeAutoSync() {
  await restoreBadgeFromStorage();
  if (autoSyncInFlight || activeScanPromise || isMonarchMutationActive()) return;
  autoSyncInFlight = true;
  try {
    const data = await browserAPI?.storage?.local?.get([
      "auto_sync_tier1",
      "last_auto_sync_at",
      "auto_sync_backoff_until",
      "auto_sync_failures",
      "lookback_days",
      "tolerance",
      "tolerance_days",
      "split_mode",
      "custom_tag",
      "learned_category_rules",
    ]);
    // Avoid unsolicited background GraphQL polling against api.monarch.com while the user
    // is browsing Monarch unless background Tier-1 Auto-Sync is explicitly enabled.
    if (!data?.auto_sync_tier1) return;

    const now = Date.now();
    const lastRun = Number(data.last_auto_sync_at || 0);
    const backoffUntil = Number(data.auto_sync_backoff_until || 0);
    if (now - lastRun < AUTO_SYNC_INTERVAL_MS || now < backoffUntil) return;

    await withMonarchMutationLock(async () => {
      if (activeScanPromise) return;
      const monarchClient = new MonarchClient();
      await monarchClient.autoDetectToken();

      try {
        const registry = new ConnectorRegistry();
        const lookback = Math.max(1, Math.min(3650, Number(data.lookback_days || 60)));
        const rawDays = Number(data.tolerance_days);
        const autoWindowDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(14, Math.round(rawDays))) : 14;
        const receiptLookback = Math.min(3680, lookback + Math.max(28, autoWindowDays + 14));
        const learnedRules = data.learned_category_rules || {};

        const allReceipts = await registry.fetchAllReceipts({ lookbackDays: receiptLookback });
        if (allReceipts.length === 0) {
          await browserAPI.storage.local.set({ last_auto_sync_at: Date.now(), auto_sync_failures: 0, auto_sync_backoff_until: 0 });
          return;
        }

        const basePatterns = await registry.getActiveMerchantPatterns();
        const discoveredMerchants = Array.from(
          new Set(
            allReceipts
              .map(r => (r?.merchantName || "").trim().toLowerCase())
              .filter(name => name.length >= 4 && !["retail", "shop pay", "shopify", "store", "online"].includes(name))
          )
        );
        const patterns = Array.from(new Set([...basePatterns, ...discoveredMerchants]));

        const transactions = await monarchClient.fetchUntaggedRetailTransactions({
          daysBack: lookback,
          merchantPatterns: patterns,
        });
        if (transactions.length === 0) {
          await browserAPI.storage.local.set({ last_auto_sync_at: Date.now(), auto_sync_failures: 0, auto_sync_backoff_until: 0 });
          return;
        }

        // Filter already-reconciled receipts so duplicate-amount orders never cross-apply
        const reconciledLedger = monarchClient.lastReconciledOrders || (await readReconciledOrdersLedger(browserAPI));
        const pendingReceipts = allReceipts.filter(r => !isReceiptAlreadyReconciled(r, reconciledLedger));

        // Only auto-apply exact penny (delta < 0.005) Tier 1 matches in unattended background sync
        const tier1 = matchDirect(pendingReceipts, transactions, 0.0, autoWindowDays, learnedRules);
        const highConfidence = tier1.matches.filter(m => m.delta < 0.005 && m.checked !== false);
        if (highConfidence.length === 0) {
          await browserAPI.storage.local.set({ last_auto_sync_at: Date.now(), auto_sync_failures: 0, auto_sync_backoff_until: 0 });
          return;
        }

        const categories = await monarchClient.loadCategoriesList();
        const shouldSplit = (data.split_mode || "split") === "split";
        const autoUndoEntryId = `auto-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        let mutatedCount = 0;
        let anyFatalError = false;
        let lastRetryAfterSec = 0;

        for (const match of highConfidence) {
          const update = match.updates[0];
          const tx = match.transactions[0];
          if (!update || !tx) continue;

          try {
            let wasSplit = false;
            const backupBase = {
              transactionId: tx.id,
              previousNotes: tx.notes || "",
              previousCategoryId: tx.categoryId || null,
              previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
              previousTagObjects: Array.isArray(tx.tagObjects) ? [...tx.tagObjects] : null,
            };
            if (shouldSplit && match.order.items.length > 1 && !tx.isCredit && !tx.hasSplitTransactions) {
              const fallbackCatId =
                (await monarchClient.resolveCategoryId(update.categoryId)) || tx.categoryId || null;
              const splits = buildSplitsForOrder(match.order, tx, categories, fallbackCatId, learnedRules);
              if (splits.length > 1) {
                await monarchClient.splitTransaction({ transactionId: tx.id, splits });
                tx.hasSplitTransactions = true;
                wasSplit = true;
                await upsertUndoBatchItem({ entryId: autoUndoEntryId, source: "auto", item: { ...backupBase, wasSplit: true } });
                mutatedCount += 1;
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
              try {
                await monarchClient.updateTransaction({
                  transactionId: tx.id,
                  categoryId: update.categoryId,
                  notes: update.notes,
                  existingNotes: tx.notes || "",
                  syncTag: match.tier,
                  customTag: data.custom_tag || null,
                  existingTags: tx.tags,
                });
                await upsertUndoBatchItem({ entryId: autoUndoEntryId, source: "auto", item: { ...backupBase, wasSplit: false } });
                mutatedCount += 1;
              } catch (updateErr) {
                if (updateErr?.partialMutation) {
                  await upsertUndoBatchItem({ entryId: autoUndoEntryId, source: "auto", item: { ...backupBase, wasSplit: false } });
                  mutatedCount += 1;
                }
                throw updateErr;
              }
            }
            const nextLedger = await recordReconciledMatches(browserAPI, [{
              order: match.order,
              transactions: match.transactions,
              tier: match.tier,
              syncState: wasSplit ? "split" : "synced",
            }]).catch(e => { logDiag("serviceWorker.autoSync.ledger", e); return null; });
            if (nextLedger && browserAPI?.tabs?.query && browserAPI?.tabs?.sendMessage) {
              const tabs = await browserAPI.tabs.query({ url: MONARCH_ORIGIN_PATTERNS }).catch(() => []);
              for (const tab of tabs || []) {
                if (tab?.id) browserAPI.tabs.sendMessage(tab.id, { type: "SYNC_RECONCILED_ORDERS", reconciledOrders: nextLedger }).catch(() => {});
              }
            }
          } catch (e) {
            logDiag("serviceWorker.autoSyncItem", e);
            if (e?.status === 401 || e?.status === 403 || e?.status === 429) {
              anyFatalError = true;
              lastRetryAfterSec = Number(e?.retryAfterSeconds || 0);
              break;
            }
          }
        }

        if (mutatedCount > 0) {
          await browserAPI.storage.local.remove?.("last_scan_state")?.catch?.(e => logDiag("serviceWorker.autoSync.clearState", e));
          await updateBadge();
        }
        if (!anyFatalError) {
          await browserAPI.storage.local.set({ last_auto_sync_at: Date.now(), auto_sync_failures: 0, auto_sync_backoff_until: 0 });
        } else {
          const prevFails = Number(data.auto_sync_failures || 0) + 1;
          const baseHours = Math.min(24, Math.pow(2, prevFails - 1));
          const jitterMs = Math.floor(Math.random() * 15 * 60 * 1000);
          const minRetryMs = lastRetryAfterSec > 0 ? lastRetryAfterSec * 1000 : 0;
          await browserAPI.storage.local.set({
            auto_sync_failures: prevFails,
            auto_sync_backoff_until: Date.now() + Math.max(minRetryMs, baseHours * 60 * 60 * 1000 + jitterMs),
          });
        }
      } finally {
        await monarchClient.cleanupAutoProxyTab?.();
      }
    });
  } catch (e) {
    logDiag("serviceWorker.autoSync", e);
  } finally {
    autoSyncInFlight = false;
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
    return { count: untagged.length, lookbackDays: daysBack };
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
