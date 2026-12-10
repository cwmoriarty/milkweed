/**
 * Popup Controller for Milkweed Extension.
 * Handles multi-retailer authentication, background-resilient order matching,
 * itemized splitting, learned category rules, search filtering, undo history, and audit export.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient } from "../clients/monarchClient.js";
import { sleepMs } from "../clients/monarchUtils.js";
import {
  classifyMonarchError,
  reconnectMonarchSession,
  createStatusBannerController,
} from "../utils/monarchRecovery.js";
import { MatchResult, NormalizedReceipt } from "../engine/models.js";
import { buildSplitsForOrder } from "../engine/matcher.js";
import { runReconciliationScan } from "../engine/scanPipeline.js";
import { computeQuickActionStores } from "../utils/quickActions.js";
import { pushUndoEntry, peekUndoEntry, popUndoEntry, replaceTopUndoEntry } from "../utils/undoStack.js";
import { logDiag, isAbortError } from "../utils/diag.js";
import {
  safeHttpUrl,
  copyTextWithFeedback,
  getExtensionVersion,
  buildMatchesCsv,
  setStatusPill,
  createExtLink,
  buildRedactedDebugReports,
  renderRetailerStatusRows,
  buildManualLinkedMatch,
} from "./helpers.js";
import { populateMatchDrawer, renderMatchesRows } from "./tableRenderer.js";
import { initReasonTooltipController, createReasonTooltipTrigger, explainSyncFailureReason } from "./reasonTooltip.js";

const browserAPI = globalThis.browser || globalThis.chrome;
const SCAN_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

const registry = new ConnectorRegistry();
const monarchClient = new MonarchClient();

let currentMatches = [];
let currentOrphanCharges = [];
let currentUnmatchedReceipts = [];
let ignoredTxIds = [];
let availableCategories = [];
let availableTags = [];
let learnedCategoryRules = {};

// DOM Elements
const monarchStatusEl = document.getElementById("monarch-status");
const retailersStatusEl = document.getElementById("retailers-status");
const scanBtn = document.getElementById("scan-btn");
const cancelScanBtn = document.getElementById("cancel-scan-btn");
const applyBtn = document.getElementById("apply-btn");
const exportCsvBtn = document.getElementById("export-csv-btn");
const statusRowEl = document.getElementById("status-row");
const statusMessageBtn = document.getElementById("status-message");
const statusMessageEl = document.getElementById("status-message-text") || statusMessageBtn;
const statusHistoryChevronEl = document.getElementById("status-history-chevron");
const statusActionBtn = document.getElementById("status-action-btn");
const filterBarEl = document.getElementById("filter-bar");
const searchInput = document.getElementById("search-input");
const tableContainerEl = document.getElementById("table-container");
const matchesTbody = document.getElementById("matches-tbody");
const selectAllCheckbox = document.getElementById("select-all");
const unmatchedDrawerEl = document.getElementById("unmatched-drawer");
const unmatchedSummaryEl = document.getElementById("unmatched-summary");
const unmatchedListEl = document.getElementById("unmatched-list");
const tokenInput = document.getElementById("monarch-token-input");
const saveTokenBtn = document.getElementById("save-token-btn");
const lookbackSelect = document.getElementById("lookback-days");
const toleranceSelect = document.getElementById("tolerance-cents");
const customTagSelect = document.getElementById("custom-tag-select");
const splitModeSelect = document.getElementById("split-mode-select");
const autoSyncToggle = document.getElementById("auto-sync-toggle");
const debugModeToggle = document.getElementById("debug-mode-toggle");
const killGoldiToggle = document.getElementById("kill-goldi-toggle");
const evsChartToggle = document.getElementById("evs-chart-toggle");
const brandHomeBtn = document.getElementById("brand-home-btn");
const viewMainEl = document.getElementById("view-main");
const viewMonarchEl = document.getElementById("view-monarch");
const viewRetailersEl = document.getElementById("view-retailers");
const viewSettingsEl = document.getElementById("view-settings");
const monarchAuthSummaryEl = document.getElementById("monarch-auth-summary");
const monarchTokenFeedbackEl = document.getElementById("monarch-token-feedback");
const monarchDebugPanel = document.getElementById("monarch-debug-panel");
const monarchDebugOutput = document.getElementById("monarch-debug-output");
const copyMonarchDebugBtn = document.getElementById("copy-monarch-debug-btn");
const retailerStatusListEl = document.getElementById("retailer-status-list");
const recheckMonarchBtn = document.getElementById("recheck-monarch-btn");
const recheckRetailersBtn = document.getElementById("recheck-retailers-btn");
const retailerDebugPanel = document.getElementById("retailer-debug-panel");
const retailerDebugOutput = document.getElementById("retailer-debug-output");
const copyRetailerDebugBtn = document.getElementById("copy-retailer-debug-btn");
const debugPanel = document.getElementById("debug-panel");
const debugOutput = document.getElementById("debug-output");
const copyDebugBtn = document.getElementById("copy-debug-btn");
const quickActionBarEl = document.getElementById("quick-action-bar");
const ignoredChargesSummaryEl = document.getElementById("ignored-charges-summary");
const clearIgnoredBtn = document.getElementById("clear-ignored-btn");

const RETAILER_SIGNIN_URLS = {
  amazon: "https://www.amazon.com/your-orders/orders",
  target: "https://www.target.com/orders",
  shop_app: "https://shop.com/orders",
  walmart: "https://www.walmart.com/orders",
  costco: "https://www.costco.com/myaccount/#/app/uga/ordersandpurchases",
};

let lastRetailerChecks = [];
let lastScanState = null;
let currentView = "main";

const IS_SAFARI =
  typeof navigator !== "undefined" &&
  /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent || "");

async function refreshDebugPanel() {
  const enabled = debugModeToggle ? debugModeToggle.checked : false;
  if (debugPanel) debugPanel.hidden = !enabled;
  if (monarchDebugPanel) monarchDebugPanel.hidden = !enabled;
  if (retailerDebugPanel) retailerDebugPanel.hidden = !enabled;
  if (!enabled) return;
  try {
    const data = await browserAPI.storage.local.get([
      "monarch_sync_diag",
      "monarch_client_diag",
      "monarch_gql_diag",
      "amazon_diag",
      "shop_app_diag",
      "monarch_token",
      "enabled_connectors",
      "error_log",
    ]);
    const { monarchReport, retailerReport, fullReport } = buildRedactedDebugReports(
      data,
      lastRetailerChecks,
      navigator.userAgent
    );
    if (monarchDebugOutput) monarchDebugOutput.textContent = JSON.stringify(monarchReport, null, 2);
    if (retailerDebugOutput) retailerDebugOutput.textContent = JSON.stringify(retailerReport, null, 2);
    if (debugOutput) debugOutput.textContent = JSON.stringify(fullReport, null, 2);
  } catch (e) {
    const errText = `Debug read error: ${e?.message || e}`;
    if (monarchDebugOutput) monarchDebugOutput.textContent = errText;
    if (retailerDebugOutput) retailerDebugOutput.textContent = errText;
    if (debugOutput) debugOutput.textContent = errText;
  }
}
const undoBtn = document.getElementById("undo-btn");
const appFooterEl = document.getElementById("app-footer");
const settingsGearBtn = document.getElementById("settings-gear-btn");
const scanVerboseWrapEl = document.getElementById("scan-verbose-wrap");
const scanVerboseLogEl = document.getElementById("scan-verbose-log");
const pinBadgeBarEl = document.getElementById("pin-badge-bar");
const pinBadgePillEl = document.getElementById("pin-badge-pill");
const pinBadgeTextEl = document.getElementById("pin-badge-text");

let settingsInitPromise = null;
let activeScanRunId = 0;
let popupScanAbort = null;
let currentOrphanTruncated = 0;
const BADGE_CACHE_MAX_AGE_MS = 10 * 60 * 1000;
let bgPollTimer = null;

const statusBanner = createStatusBannerController({
  browserAPI,
  monarchClient,
  statusRowEl,
  statusMessageEl,
  statusActionBtn,
  monarchStatusEl,
  setStatusPill,
  onEnsureMetadata: async () => {
    if (availableCategories.length === 0) await loadMetadata();
  },
  onRecheckSessions: () => checkSessions(),
});
const clearStatusAction = statusBanner.clearAction;
const setStatusBanner = statusBanner.setBanner;
const showMonarchRecoveryBanner = statusBanner.showRecovery;

function stopBgPoll() {
  if (bgPollTimer) {
    clearInterval(bgPollTimer);
    bgPollTimer = null;
  }
}

function setVerboseHistoryOpen(open) {
  if (!scanVerboseWrapEl || !statusMessageBtn) return;
  const hasLog = Boolean(scanVerboseLogEl?.textContent?.trim());
  const next = Boolean(open) && hasLog;
  scanVerboseWrapEl.hidden = !next;
  statusMessageBtn.setAttribute("aria-expanded", String(next));
  if (next && scanVerboseLogEl) {
    scanVerboseLogEl.scrollTop = scanVerboseLogEl.scrollHeight;
  }
}

function markVerboseHistoryAvailable() {
  if (statusHistoryChevronEl) {
    statusHistoryChevronEl.hidden = !Boolean(scanVerboseLogEl?.textContent?.trim());
  }
}

function refreshIgnoredSummary() {
  if (ignoredChargesSummaryEl) {
    ignoredChargesSummaryEl.textContent = `Ignored charges: ${ignoredTxIds.length}`;
  }
  if (clearIgnoredBtn) {
    clearIgnoredBtn.hidden = ignoredTxIds.length === 0;
  }
}

async function ignoreOrphanCharge(txId, summaryLabel = "") {
  if (!txId) return;
  const idStr = String(txId);
  if (!ignoredTxIds.includes(idStr)) {
    ignoredTxIds.push(idStr);
    await browserAPI.storage.local.set({ ignored_tx_ids: ignoredTxIds });
  }
  refreshIgnoredSummary();

  currentOrphanCharges = currentOrphanCharges.filter(c => String(c.id) !== idStr);
  renderOrphanCharges(currentOrphanCharges, Boolean(unmatchedDrawerEl?.open));

  try {
    const cached = await browserAPI.storage.local.get("last_scan_state");
    if (cached?.last_scan_state) {
      const nextState = {
        ...cached.last_scan_state,
        orphanCharges: currentOrphanCharges,
        untaggedTxCount: Math.max(0, Number(cached.last_scan_state.untaggedTxCount || 1) - 1),
      };
      await browserAPI.storage.local.set({ last_scan_state: nextState });
      renderPinBadgeBar(nextState.untaggedTxCount, nextState.lookbackDays || parseInt(lookbackSelect.value, 10));
    }
  } catch (e) { logDiag("popup:218", e); }

  refreshPinBadgeCount({ force: true });
  setStatusBanner(
    summaryLabel
      ? `Ignored ${summaryLabel}. Restore anytime in Settings.`
      : "Charge ignored. Restore anytime in Settings."
  );
}

async function clearIgnoredCharges() {
  ignoredTxIds = [];
  await browserAPI.storage.local.set({ ignored_tx_ids: [] });
  refreshIgnoredSummary();
  await refreshPinBadgeCount({ force: true });
  setStatusBanner("Restored all ignored charges. Re-scan to include them.");
}

function renderQuickActionBar(state, orphanCharges = []) {
  if (!quickActionBarEl) return;
  const stores = computeQuickActionStores({
    state,
    orphanCharges,
    retailerChecks: lastRetailerChecks,
    signinUrls: RETAILER_SIGNIN_URLS,
  });

  if (stores.length === 0) {
    quickActionBarEl.hidden = true;
    quickActionBarEl.replaceChildren();
    return;
  }

  const links = [];
  for (const s of stores) {
    const safe = safeHttpUrl(s.url);
    if (!safe) continue;
    links.push(createExtLink(safe, `Open ${s.label} ↗`, "btn btn-secondary btn-xs"));
  }

  if (links.length === 0) {
    quickActionBarEl.hidden = true;
    quickActionBarEl.replaceChildren();
    return;
  }

  const promptSpan = document.createElement("span");
  promptSpan.textContent = IS_SAFARI
    ? "Sign in or open a tab so Safari can read receipts:"
    : "Sign in to your store to read receipts:";
  quickActionBarEl.replaceChildren(promptSpan, ...links);
  quickActionBarEl.hidden = false;
}

async function handleCancelScan() {
  activeScanRunId += 1;
  stopBgPoll();
  popupScanAbort?.abort();
  popupScanAbort = null;

  try {
    await browserAPI.runtime.sendMessage?.({ type: "CANCEL_SCAN" });
  } catch (e) {
    logDiag("popup.cancelScan", e);
  }
  try {
    await browserAPI.storage.local.remove?.("last_scan_state");
  } catch (e) {
    logDiag("popup.cancelScan.clearState", e);
  }

  scanBtn.disabled = false;
  scanBtn.textContent = "Scan receipts";
  if (cancelScanBtn) cancelScanBtn.hidden = true;
  setStatusBanner("Scan cancelled.");
  if (scanVerboseLogEl) {
    const prev = scanVerboseLogEl.textContent ? `${scanVerboseLogEl.textContent}\n` : "";
    scanVerboseLogEl.textContent = `${prev}[cancelled] Scan cancelled by user.`;
    markVerboseHistoryAvailable();
    if (scanVerboseWrapEl && !scanVerboseWrapEl.hidden) {
      scanVerboseLogEl.scrollTop = scanVerboseLogEl.scrollHeight;
    }
  }
  updateApplyButton();
}

function getSelectedLookbackLabel(daysOverride = null) {
  if (daysOverride !== null && daysOverride !== undefined && lookbackSelect) {
    const matchOpt = Array.from(lookbackSelect.options || []).find(
      o => Number(o.value) === Number(daysOverride)
    );
    if (matchOpt) return matchOpt.text;
    return `${daysOverride} days`;
  }
  return lookbackSelect?.options?.[lookbackSelect.selectedIndex]?.text || `${lookbackSelect?.value || 60} days`;
}

function renderPinBadgeBar(count, lookbackDays = null) {
  if (!pinBadgeBarEl || !pinBadgePillEl || !pinBadgeTextEl) return;
  if (count === null || count === undefined || Number.isNaN(Number(count))) return;
  const n = Math.max(0, Number(count));
  const windowLabel = getSelectedLookbackLabel(lookbackDays);
  pinBadgePillEl.textContent = String(n);
  pinBadgePillEl.classList.toggle("is-zero", n === 0);
  pinBadgeTextEl.textContent =
    n === 0
      ? `all retail charges tagged in Monarch (${windowLabel})`
      : `untagged retail ${n === 1 ? "charge" : "charges"} in Monarch (${windowLabel})`;
  pinBadgeBarEl.hidden = false;
}

async function refreshPinBadgeCount({ force = false } = {}) {
  const lookback = parseInt(lookbackSelect.value, 10);
  try {
    if (!force) {
      const cached = (await browserAPI.storage.local.get("last_badge_state"))?.last_badge_state;
      const fresh =
        cached &&
        typeof cached.count === "number" &&
        Number(cached.lookbackDays) === lookback &&
        Date.now() - Number(cached.updatedAt || 0) < BADGE_CACHE_MAX_AGE_MS;
      if (fresh) {
        renderPinBadgeBar(cached.count, lookback);
        return;
      }
    }
    const res = await browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE" });
    if (res && typeof res.count === "number") {
      renderPinBadgeBar(res.count, lookback);
    }
  } catch (e) {
    logDiag("popup.refreshPinBadgeCount", e);
  }
}

function showView(viewName = "main") {
  const valid = ["main", "monarch", "retailers", "settings"];
  currentView = valid.includes(viewName) ? viewName : "main";

  if (viewMainEl) viewMainEl.hidden = currentView !== "main";
  if (viewMonarchEl) viewMonarchEl.hidden = currentView !== "monarch";
  if (viewRetailersEl) viewRetailersEl.hidden = currentView !== "retailers";
  if (viewSettingsEl) viewSettingsEl.hidden = currentView !== "settings";
  if (appFooterEl) {
    appFooterEl.hidden = currentView !== "main" || Boolean(undoBtn?.hidden);
  }

  monarchStatusEl?.setAttribute("aria-pressed", String(currentView === "monarch"));
  retailersStatusEl?.setAttribute("aria-pressed", String(currentView === "retailers"));
  settingsGearBtn?.setAttribute("aria-expanded", String(currentView === "settings"));

  if (currentView !== "main") {
    refreshDebugPanel();
    const activeSection =
      currentView === "monarch"
        ? viewMonarchEl
        : currentView === "retailers"
          ? viewRetailersEl
          : viewSettingsEl;
    activeSection?.querySelector("h2")?.focus?.();
  }
}

function renderRetailerStatusList(checks = []) {
  renderRetailerStatusRows(retailerStatusListEl, checks, RETAILER_SIGNIN_URLS);
}

document.addEventListener("DOMContentLoaded", async () => {
  // Attach event listeners synchronously FIRST so the very first click on Scan or Settings always fires!
  setupEventListeners();
  const versionEl = document.querySelector(".header-version");
  if (versionEl) versionEl.textContent = getExtensionVersion() ? `v${getExtensionVersion()}` : "";
  settingsInitPromise = initSettings();
  await settingsInitPromise;
  await Promise.all([checkUndoState(), restoreCachedScanIfFresh(), checkSessions()]);
});

async function initSettings() {
  const data = await browserAPI.storage.local.get([
    "monarch_token",
    "lookback_days",
    "tolerance",
    "split_mode",
    "custom_tag",
    "enabled_connectors",
    "auto_sync_tier1",
    "learned_category_rules",
    "debug_mode",
    "kill_goldi",
    "enable_evs_chart",
    "last_badge_state",
    "ignored_tx_ids",
  ]);
  if (Array.isArray(data.ignored_tx_ids)) {
    ignoredTxIds = data.ignored_tx_ids.map(String);
  }
  refreshIgnoredSummary();
  if (data.monarch_token) {
    tokenInput.value = data.monarch_token;
    await monarchClient.setToken(data.monarch_token);
  } else {
    const autoToken = await monarchClient.autoDetectToken();
    if (autoToken) {
      tokenInput.value = autoToken;
    }
  }

  if (data.lookback_days !== undefined) lookbackSelect.value = String(data.lookback_days);
  if (data.tolerance !== undefined) toleranceSelect.value = Number(data.tolerance).toFixed(2);
  if (data.split_mode) splitModeSelect.value = data.split_mode;
  if (autoSyncToggle) autoSyncToggle.checked = Boolean(data.auto_sync_tier1);
  if (debugModeToggle) {
    debugModeToggle.checked = data.debug_mode !== undefined ? Boolean(data.debug_mode) : false;
  }
  if (killGoldiToggle) {
    killGoldiToggle.checked = Boolean(data.kill_goldi);
  }
  if (evsChartToggle) {
    evsChartToggle.checked =
      data.enable_evs_chart !== undefined ? Boolean(data.enable_evs_chart) : true;
  }
  if (data.last_badge_state && typeof data.last_badge_state.count === "number") {
    renderPinBadgeBar(
      data.last_badge_state.count,
      data.last_badge_state.lookbackDays || parseInt(lookbackSelect.value, 10)
    );
  }
  await refreshDebugPanel();
  if (data.learned_category_rules && typeof data.learned_category_rules === "object") {
    learnedCategoryRules = data.learned_category_rules;
  }

  // Initialize connector checkboxes and verify granted host permissions
  const storedIds = Array.isArray(data.enabled_connectors)
    ? data.enabled_connectors
    : ["amazon"];

  const permChecks = await Promise.all(
    storedIds.map(async (id) => {
      const connector = registry.get(id);
      if (!connector) return null;
      if (id === "amazon" || (await connector.hasPermissions())) return id;
      return null;
    })
  );
  const verifiedIds = permChecks.filter(Boolean);
  if (verifiedIds.length === 0) {
    verifiedIds.push("amazon");
  }
  await registry.setEnabledConnectorIds(verifiedIds);

  const checkboxes = document.querySelectorAll("#retailer-toggles .retailer-checkbox input");
  checkboxes.forEach(cb => {
    cb.checked = verifiedIds.includes(cb.value);
  });
}

async function checkSessions() {
  // 1. Monarch Session (supports both token auth and Sign-in-with-Apple HttpOnly cookie sessions)
  if (!monarchClient.token) {
    await monarchClient.autoDetectToken();
  }

  let monarchAuthed = Boolean(monarchClient.token);
  let prefetchedCategories = null;
  if (!monarchAuthed) {
    try {
      const cats = await monarchClient.loadCategoriesList();
      if (Array.isArray(cats) && cats.length > 0) {
        monarchAuthed = true;
        prefetchedCategories = cats;
      }
    } catch (e) { logDiag("popup:489", e); }
  }

  if (monarchAuthed) {
    setStatusPill(monarchStatusEl, "Monarch", "dot-ready");
    monarchStatusEl.title = "Monarch connected — click for auth & debug";
    if (recheckMonarchBtn) recheckMonarchBtn.textContent = "Recheck";
    if (monarchAuthSummaryEl) {
      monarchAuthSummaryEl.textContent = "Connected to Monarch.";
    }
    statusBanner.markMonarchAuthed();
    await loadMetadata(prefetchedCategories);
    refreshPinBadgeCount();
  } else {
    setStatusPill(monarchStatusEl, "Monarch", "dot-alert");
    monarchStatusEl.title = "Monarch sign-in needed — click for auth & debug";
    if (recheckMonarchBtn) recheckMonarchBtn.textContent = "Connect Monarch";
    if (monarchAuthSummaryEl) {
      monarchAuthSummaryEl.textContent = "Not connected. Click Connect Monarch above or paste a token below.";
    }
    if (!scanBtn?.disabled && currentMatches.length === 0 && !statusRowEl?.classList.contains("has-alert")) {
      showMonarchRecoveryBanner({
        kind: "auth",
        context: "idle",
      });
    }
  }

  // 2. Retailer Sessions
  try {
    const activeConnectors = await registry.getActiveConnectors();
    const scanCountsMap = (await browserAPI.storage.local.get("retailer_last_scan_counts"))?.retailer_last_scan_counts || {};
    const checks = await Promise.all(
      activeConnectors.map(async (c) => {
        const res = await c.checkAuthStatus();
        return {
          id: c.id,
          displayName: c.displayName,
          authenticated: Boolean(res?.authenticated),
          email: res?.email || null,
          lastScanCount: typeof scanCountsMap[c.id]?.count === "number" ? scanCountsMap[c.id].count : null,
          reason: res?.reason || null,
        };
      })
    );
    lastRetailerChecks = checks;
    browserAPI.storage.local
      .set({ retailer_auth_state: { checkedAt: Date.now(), authed: checks.filter(c => c.authenticated).map(c => c.id) } })
      ?.catch?.(e => logDiag("popup.saveAuthState", e));
    renderRetailerStatusList(checks);
    renderQuickActionBar(lastScanState, currentOrphanCharges);
    const authedCount = checks.filter(c => c.authenticated).length;

    if (authedCount > 0) {
      setStatusPill(retailersStatusEl, `Retailers (${authedCount})`, "dot-ready");
      retailersStatusEl.title = `${authedCount} of ${activeConnectors.length} active retail sources authenticated — click to configure`;
    } else {
      setStatusPill(retailersStatusEl, "Retailers (0)", "dot-warning");
      retailersStatusEl.title = "No retail sessions currently logged in — click to configure";
    }
  } catch (e) {
    logDiag("popup.checkSessions.retailers", e);
    setStatusPill(retailersStatusEl, "Retailers (0)", "dot-neutral");
  }

  await refreshDebugPanel();
}

async function loadMetadata(prefetchedCategories = null) {
  try {
    const [cats, tags, data] = await Promise.all([
      Array.isArray(prefetchedCategories) ? Promise.resolve(prefetchedCategories) : monarchClient.loadCategoriesList(),
      monarchClient.loadHouseholdTags(),
      browserAPI.storage.local.get("custom_tag"),
    ]);
    availableCategories = cats;
    availableTags = tags;

    const noneOpt = document.createElement("option");
    noneOpt.value = "";
    noneOpt.textContent = "None";
    const frag = document.createDocumentFragment();
    frag.appendChild(noneOpt);
    availableTags.forEach(tag => {
      const opt = document.createElement("option");
      opt.value = tag.name;
      opt.textContent = tag.name;
      if (data.custom_tag && data.custom_tag === tag.name) {
        opt.selected = true;
      }
      frag.appendChild(opt);
    });
    customTagSelect.replaceChildren(frag);
  } catch (_) {
    // Non-fatal if metadata query fails
  }
}

async function restoreCachedScanIfFresh() {
  try {
    const data = await browserAPI.storage.local.get("last_scan_state");
    const state = data?.last_scan_state;
    if (!state) return;

    if (state.inProgress) {
      let bgStatus = null;
      try {
        bgStatus = await browserAPI.runtime.sendMessage?.({ type: "GET_SCAN_STATUS" });
      } catch (e) { logDiag("popup:579", e); }

      const ageMs = state.startedAt ? Date.now() - state.startedAt : Infinity;
      const isActuallyRunning = Boolean(bgStatus?.inProgress) && ageMs < 3 * 60 * 1000;

      if (!isActuallyRunning) {
        // Clear orphaned/stale inProgress state left behind by a suspended worker or reload
        try {
          await browserAPI.storage.local.remove?.("last_scan_state");
        } catch (e) { logDiag("popup:588", e); }
        scanBtn.disabled = false;
        scanBtn.textContent = "Scan receipts";
        if (cancelScanBtn) cancelScanBtn.hidden = true;
        statusMessageEl.textContent =
          "Previous background scan did not finish (extension reloaded or timed out). Click Scan receipts to start a new scan.";
        return;
      }

      scanBtn.disabled = true;
      scanBtn.textContent = "Scanning...";
      if (cancelScanBtn) cancelScanBtn.hidden = false;
      statusMessageEl.textContent = "Background scan in progress...";

      const renderBgLog = (lines) => {
        const list = Array.isArray(lines) && lines.length > 0 ? lines : ["[0.0s] Background scan running..."];
        const latest = list[list.length - 1].replace(/^\[[^\]]+\]\s*/, "");
        if (latest) {
          statusMessageEl.textContent = latest;
        }
        if (scanVerboseLogEl) {
          scanVerboseLogEl.textContent = list.join("\n");
          markVerboseHistoryAvailable();
          if (scanVerboseWrapEl && !scanVerboseWrapEl.hidden) {
            scanVerboseLogEl.scrollTop = scanVerboseLogEl.scrollHeight;
          }
        }
      };
      renderBgLog(bgStatus?.verboseLog || state.verboseLog);

      stopBgPoll();
      bgPollTimer = setInterval(async () => {
        try {
          const poll = await browserAPI.runtime.sendMessage?.({ type: "GET_SCAN_STATUS" });
          if (poll?.inProgress) {
            renderBgLog(poll.verboseLog);
            return;
          }
          stopBgPoll();
          scanBtn.disabled = false;
          scanBtn.textContent = "Scan receipts";
          if (cancelScanBtn) cancelScanBtn.hidden = true;
          await restoreCachedScanIfFresh();
        } catch (_) {
          stopBgPoll();
        }
      }, 1000);
      return;
    }

    if (
      state.timestamp &&
      Date.now() - state.timestamp < SCAN_CACHE_TTL_MS &&
      (Array.isArray(state.matches) || Array.isArray(state.nearMatches) || Array.isArray(state.orphanCharges))
    ) {
      const currentLookback = parseInt(lookbackSelect?.value || "60", 10);
      const currentTolerance = parseFloat(toleranceSelect?.value || "0.01");
      if (state.cacheTruncated) {
        statusMessageEl.textContent = "Previous scan had too many results to cache. Click Scan receipts to refresh.";
        return;
      }
      if (
        (state.lookbackDays && Number(state.lookbackDays) !== currentLookback) ||
        (state.tolerance !== undefined && Math.abs(Number(state.tolerance) - currentTolerance) > 1e-6)
      ) {
        statusMessageEl.textContent = "Settings changed since last scan. Click Scan receipts to refresh.";
        return;
      }
      if (typeof state.untaggedTxCount === "number") {
        renderPinBadgeBar(state.untaggedTxCount, state.lookbackDays || currentLookback);
      }
      if (Array.isArray(state.verboseLog) && state.verboseLog.length > 0 && scanVerboseLogEl) {
        scanVerboseLogEl.textContent = state.verboseLog.join("\n");
        markVerboseHistoryAvailable();
        setVerboseHistoryOpen(false);
      }
      const exact = (state.matches || []).map(m => MatchResult.fromJSON(m));
      const near = (state.nearMatches || []).map(m => MatchResult.fromJSON(m));
      const orphans = Array.isArray(state.orphanCharges)
        ? state.orphanCharges.filter(c => !ignoredTxIds.includes(String(c.id)))
        : [];
      const unmatchedRecs = Array.isArray(state.unmatchedReceipts)
        ? state.unmatchedReceipts.map(r => NormalizedReceipt.fromJSON(r))
        : [];
      if (exact.length > 0 || near.length > 0 || orphans.length > 0) {
        presentScanOutcome(state, exact, near, orphans, unmatchedRecs);
        const minsAgo = Math.max(1, Math.round((Date.now() - state.timestamp) / 60000));
        statusMessageEl.textContent += ` (cached ${minsAgo} min ago)`;
      }
    }
  } catch (e) { logDiag("popup:663", e); }
}

function displayScanSummary(counts, total) {
  if (!counts) {
    statusMessageEl.textContent = `Matched ${total} orders.`;
    return;
  }
  const parts = [`${counts.direct || 0} direct`, `${counts.split || 0} split`];
  if (counts.tip) parts.push(`${counts.tip} tip`);
  parts.push(`${counts.refund || 0} refund`);
  statusMessageEl.textContent = `Matched ${total} orders (${parts.join(", ")}).`;
}

async function checkUndoState() {
  const top = await peekUndoEntry();
  if (top) {
    const label = top.source === "auto" ? "Undo auto-sync" : "Undo last sync";
    undoBtn.textContent = `${label} (${top.items.length} items)`;
    undoBtn.hidden = false;
    if (appFooterEl) appFooterEl.hidden = currentView !== "main";
    return;
  }
  undoBtn.hidden = true;
  if (appFooterEl) appFooterEl.hidden = true;
}

function setupEventListeners() {
  initReasonTooltipController();
  brandHomeBtn?.addEventListener("click", () => {
    showView("main");
  });

  monarchStatusEl?.addEventListener("click", () => {
    showView(currentView === "monarch" ? "main" : "monarch");
  });

  retailersStatusEl?.addEventListener("click", () => {
    showView(currentView === "retailers" ? "main" : "retailers");
  });

  settingsGearBtn?.addEventListener("click", () => {
    showView(currentView === "settings" ? "main" : "settings");
  });

  document.querySelectorAll("[data-go-main]").forEach(btn => {
    btn.addEventListener("click", () => showView("main"));
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && currentView !== "main") {
      showView("main");
    }
  });

  // Open external http(s) links via browserAPI.tabs.create on primary click so links work
  // reliably across Safari (extension tabs & popovers), Chrome, and Firefox while keeping
  // native Cmd/Ctrl+click, middle-click, and right-click Copy Link intact.
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    const anchor = e.target?.closest?.('a[href^="https://"], a[href^="http://"]');
    if (!anchor || !anchor.href) return;
    if (browserAPI?.tabs?.create) {
      e.preventDefault();
      Promise.resolve(browserAPI.tabs.create({ url: anchor.href })).catch((err) => {
        logDiag("popup.openExternalLink", err);
        globalThis.open?.(anchor.href, "_blank", "noopener,noreferrer");
      });
    }
  });

  recheckMonarchBtn?.addEventListener("click", async () => {
    const wasDisconnected = recheckMonarchBtn.textContent === "Connect Monarch";
    recheckMonarchBtn.disabled = true;
    recheckMonarchBtn.textContent = wasDisconnected ? "Connecting…" : "Checking…";
    let tempTabId = null;
    try {
      if (wasDisconnected) {
        const res = await reconnectMonarchSession({ browserAPI, monarchClient });
        tempTabId = res.tempTabId;
      }
      await checkSessions();
    } finally {
      if (tempTabId != null) {
        browserAPI?.tabs?.remove?.(tempTabId)?.catch?.(e => logDiag("popup.recheckMonarch.rmTab", e));
      }
      recheckMonarchBtn.disabled = false;
    }
  });

  recheckRetailersBtn?.addEventListener("click", async () => {
    // Request any newly added origins (e.g. shop.com) synchronously inside user click gesture
    const shopCheckbox = document.getElementById("connector-shop_app");
    const shopPermPromise = shopCheckbox?.checked ? registry.get("shop_app")?.requestPermissions?.() : null;
    recheckRetailersBtn.disabled = true;
    recheckRetailersBtn.textContent = "Checking...";
    try {
      if (shopPermPromise) await shopPermPromise.catch(() => {});
      await checkSessions();
    } finally {
      recheckRetailersBtn.disabled = false;
      recheckRetailersBtn.textContent = "Recheck";
    }
  });

  saveTokenBtn.addEventListener("click", async () => {
    const token = tokenInput.value.trim();
    await browserAPI.storage.local.set({ monarch_token: token });
    await monarchClient.setToken(token);
    await checkSessions();
    statusMessageEl.textContent = "Monarch token saved.";
    if (monarchTokenFeedbackEl) {
      monarchTokenFeedbackEl.textContent = "Monarch token saved and verified.";
      monarchTokenFeedbackEl.hidden = false;
    }
  });

  scanBtn.addEventListener("click", () => handleScan());
  cancelScanBtn?.addEventListener("click", handleCancelScan);
  statusMessageBtn?.addEventListener("click", () => {
    const isCurrentlyOpen = scanVerboseWrapEl ? !scanVerboseWrapEl.hidden : false;
    setVerboseHistoryOpen(!isCurrentlyOpen);
  });
  applyBtn.addEventListener("click", () => handleApply());
  exportCsvBtn.addEventListener("click", handleExportCsv);
  undoBtn.addEventListener("click", () => handleUndo());

  selectAllCheckbox.addEventListener("change", (e) => {
    const checkboxes = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:not(:disabled)");
    const hasExactRows = Array.from(checkboxes).some(cb => cb.dataset.near !== "1");
    checkboxes.forEach(cb => {
      if (!e.target.checked) {
        cb.checked = false;
      } else if (hasExactRows) {
        cb.checked = cb.dataset.near !== "1";
      } else {
        cb.checked = true;
      }
    });
    updateApplyButton();
  });

  searchInput.addEventListener("input", handleFilter);

  lookbackSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ lookback_days: parseInt(e.target.value, 10) });
    await refreshPinBadgeCount();
  });

  toleranceSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ tolerance: parseFloat(e.target.value) });
  });

  customTagSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ custom_tag: e.target.value });
  });

  splitModeSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ split_mode: e.target.value });
    if (currentMatches.length > 0) {
      renderMatchesTable(currentMatches);
    }
  });

  clearIgnoredBtn?.addEventListener("click", clearIgnoredCharges);

  browserAPI.runtime?.onMessage?.addListener?.((msg) => {
    if (msg?.type === "SCAN_PROGRESS") {
      if (msg.message) {
        statusMessageEl.textContent = msg.message;
      }
      if (Array.isArray(msg.verboseLog) && scanVerboseLogEl) {
        scanVerboseLogEl.textContent = msg.verboseLog.join("\n");
        markVerboseHistoryAvailable();
        if (scanVerboseWrapEl && !scanVerboseWrapEl.hidden) {
          scanVerboseLogEl.scrollTop = scanVerboseLogEl.scrollHeight;
        }
      }
    }
  });

  browserAPI.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.sync_backup_stack) {
      checkUndoState().catch(e => logDiag("popup.storage.undo", e));
    }
    if (changes.last_badge_state?.newValue && typeof changes.last_badge_state.newValue.count === "number") {
      const st = changes.last_badge_state.newValue;
      renderPinBadgeBar(st.count, st.lookbackDays || parseInt(lookbackSelect?.value || "60", 10));
    }
    if (changes.monarch_token?.newValue && !monarchClient.token) {
      monarchClient.setToken(changes.monarch_token.newValue);
      checkSessions().catch(e => logDiag("popup.storage.monarch", e));
    }
    if (changes.kill_goldi !== undefined && killGoldiToggle) {
      killGoldiToggle.checked = Boolean(changes.kill_goldi.newValue);
    }
    if (changes.enable_evs_chart !== undefined && evsChartToggle) {
      evsChartToggle.checked =
        changes.enable_evs_chart.newValue !== undefined
          ? Boolean(changes.enable_evs_chart.newValue)
          : true;
    }
  });

  // Delegated listeners for matches table (avoids attaching hundreds of per-row/per-item listeners)
  matchesTbody?.addEventListener("click", (e) => {
    const expandBtn = e.target?.closest?.(".row-expand-btn");
    if (!expandBtn) return;
    const idx = parseInt(expandBtn.dataset.index, 10);
    const drawerTr = document.getElementById(`drawer-${idx}`);
    const match = currentMatches[idx];
    if (!drawerTr || !match) return;
    const willOpen = drawerTr.hidden;
    if (willOpen && !drawerTr.dataset.rendered) {
      populateMatchDrawer(drawerTr, match, idx, {
        isSplitMode: splitModeSelect?.value === "split",
        availableCategories,
        learnedCategoryRules,
        categorySelectTemplateRef,
      });
    }
    drawerTr.hidden = !willOpen;
    const rowTr = expandBtn.closest("tr");
    (rowTr ? rowTr.querySelectorAll(".row-expand-btn") : [expandBtn]).forEach(btn => {
      btn.setAttribute("aria-expanded", String(willOpen));
      const ch = btn.querySelector(".chevron-toggle");
      if (ch) ch.classList.toggle("expanded", willOpen);
    });
  });

  matchesTbody?.addEventListener("change", (e) => {
    const target = e.target;
    if (!target) return;
    if (target.matches("input.match-checkbox")) {
      updateApplyButton();
      return;
    }
    if (target.matches("select.category-select")) {
      const idx = parseInt(target.dataset.matchIndex, 10);
      const match = currentMatches[idx];
      if (!match) return;
      match.selectedCategoryId = target.value;
      match.selectedCategoryName = target.options[target.selectedIndex]?.text || "";
      persistLearnedCategoryOverride(match, match.selectedCategoryName);
      return;
    }
    if (target.matches("select.item-category-select")) {
      const matchIdx = parseInt(target.dataset.matchIndex, 10);
      const iIdx = parseInt(target.dataset.itemIndex, 10);
      const match = currentMatches[matchIdx];
      if (!match) return;
      if (!Array.isArray(match.itemCategories)) match.itemCategories = [];
      match.itemCategories[iIdx] = target.value;
      const chosenName = target.options[target.selectedIndex]?.text || "";
      persistLearnedItemCategoryOverride(match.order.items[iIdx], chosenName);
    }
  });

  matchesTbody?.addEventListener("input", (e) => {
    const target = e.target;
    if (!target?.matches?.("textarea.drawer-note-input")) return;
    const matchIdx = parseInt(target.dataset.matchIndex, 10);
    const match = currentMatches[matchIdx];
    if (match) {
      match.customNotes = target.value;
    }
  });

  autoSyncToggle?.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ auto_sync_tier1: Boolean(e.target.checked) });
  });

  debugModeToggle?.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ debug_mode: Boolean(e.target.checked) });
    await refreshDebugPanel();
  });

  killGoldiToggle?.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ kill_goldi: Boolean(e.target.checked) });
  });

  evsChartToggle?.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ enable_evs_chart: Boolean(e.target.checked) });
  });

  copyDebugBtn?.addEventListener("click", async () => {
    await refreshDebugPanel();
    await copyTextWithFeedback(copyDebugBtn, debugOutput?.textContent || "", "Copy debug info");
  });

  copyMonarchDebugBtn?.addEventListener("click", async () => {
    await refreshDebugPanel();
    await copyTextWithFeedback(copyMonarchDebugBtn, monarchDebugOutput?.textContent || "", "Copy debug");
  });

  copyRetailerDebugBtn?.addEventListener("click", async () => {
    await refreshDebugPanel();
    await copyTextWithFeedback(copyRetailerDebugBtn, retailerDebugOutput?.textContent || "", "Copy debug");
  });

  // Connector Checkbox Listeners
  // IMPORTANT: Invoke connector.requestPermissions() SYNCHRONOUSLY before any `await`
  // so Safari/WebKit and Firefox preserve transient user activation!
  const connectorCheckboxes = document.querySelectorAll("#retailer-toggles .retailer-checkbox input");
  connectorCheckboxes.forEach(cb => {
    cb.addEventListener("change", async () => {
      if (cb.checked) {
        const connector = registry.get(cb.value);
        if (connector) {
          const permPromise = connector.requestPermissions();
          const granted = await permPromise;
          if (!granted) {
            const alreadyHas = await connector.hasPermissions();
            if (!alreadyHas) {
              cb.checked = false;
              statusMessageEl.textContent = IS_SAFARI
                ? `Host permission for ${connector.displayName} was declined (in Safari, check Safari → Settings → Websites → Extensions).`
                : `Host permission for ${connector.displayName} was declined.`;
              return;
            }
          }
        }
      }

      const checkedBoxes = Array.from(connectorCheckboxes).filter(c => c.checked).map(c => c.value);
      await registry.setEnabledConnectorIds(checkedBoxes);
      await checkSessions();
      await refreshPinBadgeCount();
    });
  });
}

async function runVerbosePopupScan(lookback, tolerance, onProgress, verboseLog = []) {
  popupScanAbort = new AbortController();
  const result = await runReconciliationScan({
    registry,
    monarchClient,
    lookbackDays: lookback,
    tolerance,
    learnedRules: learnedCategoryRules,
    onProgress,
    signal: popupScanAbort.signal,
    authedPlatforms: lastRetailerChecks.filter(c => c.authenticated).map(c => c.id),
    onUntaggedCount: count => {
      renderPinBadgeBar(count, lookback);
      browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE", count, lookbackDays: lookback });
    },
  });
  popupScanAbort = null;

  const state = { ...result.state, verboseLog: verboseLog.slice(-60) };
  try {
    const toStore =
      JSON.stringify(state).length > 1_500_000
        ? { ...state, matches: [], nearMatches: [], unmatchedReceipts: [], cacheTruncated: true }
        : state;
    await browserAPI.storage.local.remove?.("last_scan_state")?.catch?.(e => logDiag("popup.scan.clearState", e));
    await browserAPI.storage.local.set({ last_scan_state: toStore });
  } catch (cacheErr) {
    logDiag("popup.scan.cacheState", cacheErr);
    try {
      await browserAPI.storage.local.remove?.("last_scan_state");
    } catch (e) {
      logDiag("popup.scan.clearState", e);
    }
  }
  return { ...result, state };
}

function linkOrphanChargeToReceipt(ch, receipt) {
  if (!ch || !receipt) return;
  const { tx, match: manualMatch } = buildManualLinkedMatch(ch, receipt, learnedCategoryRules);
  currentMatches = [manualMatch, ...currentMatches];
  currentOrphanCharges = currentOrphanCharges.filter(item => String(item.id) !== String(ch.id));
  currentUnmatchedReceipts = currentUnmatchedReceipts.filter(r => String(r.orderId) !== String(receipt.orderId));

  renderMatchesTable(currentMatches);
  tableContainerEl.hidden = false;
  filterBarEl.hidden = false;
  exportCsvBtn.hidden = false;
  renderOrphanCharges(currentOrphanCharges, Boolean(unmatchedDrawerEl?.open));
  updateApplyButton();
  setStatusBanner(`Linked #${receipt.orderId} to $${tx.absAmount.toFixed(2)} charge.`);
}

function renderOrphanCharges(orphanCharges = [], expandByDefault = false) {
  if (!unmatchedDrawerEl || !unmatchedSummaryEl || !unmatchedListEl) return;
  currentOrphanCharges = Array.isArray(orphanCharges) ? orphanCharges : [];
  if (currentOrphanCharges.length === 0) {
    unmatchedDrawerEl.hidden = true;
    unmatchedListEl.replaceChildren();
    return;
  }

  const canManualMatch = currentUnmatchedReceipts.length > 0;
  const authedIds = new Set(lastRetailerChecks.filter(c => c.authenticated).map(c => c.id));
  unmatchedSummaryEl.textContent =
    currentOrphanTruncated > 0
      ? `Unmatched bank charges to check (${currentOrphanCharges.length} of ${currentOrphanCharges.length + currentOrphanTruncated} shown)`
      : `Unmatched bank charges to check (${currentOrphanCharges.length})`;

  const frag = document.createDocumentFragment();
  currentOrphanCharges.forEach((ch, idx) => {
    const sign = ch.isCredit ? "+" : "-";
    const amt = `${sign}$${Number(ch.absAmount || 0).toFixed(2)}`;
    const acctSuffix = ch.accountName ? ` · ${ch.accountName}` : "";
    const monarchHref = safeHttpUrl(ch.monarchUrl);
    const storeHref = safeHttpUrl(ch.storeUrl);

    let displayReason = ch.reason || "No receipt within tolerance";
    let displayDetails = ch.failureDetails || displayReason;
    if (ch.platform && authedIds.has(ch.platform) && /sign in to/i.test(displayReason)) {
      displayReason = "No matching receipt found in lookback window";
      displayDetails = `Connected to ${ch.storeLabel || ch.platform}, but no receipt in your selected lookback window matched ${amt} on ${ch.date}. The order may be on another household account, older than your lookback window, or billed separately.`;
    }

    const itemDiv = document.createElement("div");
    itemDiv.className = "unmatched-item";
    itemDiv.dataset.orphanIdx = String(idx);

    const topDiv = document.createElement("div");
    topDiv.className = "unmatched-item-top";

    const metaDiv = document.createElement("div");
    metaDiv.className = "unmatched-meta";
    const titleSpan = document.createElement("span");
    titleSpan.className = "unmatched-title";
    titleSpan.textContent = `${amt} · ${ch.date} · ${ch.merchant}${acctSuffix}`;
    const subSpan = document.createElement("span");
    subSpan.className = "unmatched-sub";
    subSpan.textContent = displayReason;
    metaDiv.append(titleSpan, subSpan);

    const linksDiv = document.createElement("div");
    linksDiv.className = "unmatched-links";

    const whyBtn = createReasonTooltipTrigger({
      label: "Why",
      className: "btn-inline-action why-pill",
      tooltipTitle: "Why this charge did not match",
      tooltipBody: displayDetails,
      ariaLabel: `Why ${amt} ${ch.merchant} on ${ch.date} did not match`,
    });
    linksDiv.appendChild(whyBtn);

    const pickerDiv = document.createElement("div");
    pickerDiv.id = `manual-picker-${idx}`;
    pickerDiv.className = "manual-match-box";
    pickerDiv.hidden = true;

    if (canManualMatch) {
      const matchBtn = document.createElement("button");
      matchBtn.type = "button";
      matchBtn.className = "btn-inline-action";
      matchBtn.dataset.toggleManual = String(idx);
      matchBtn.title = "Pair this charge with a loaded receipt";
      matchBtn.textContent = "Match…";
      matchBtn.addEventListener("click", () => {
        if (!pickerDiv.hidden) {
          pickerDiv.hidden = true;
          return;
        }
        const txTime = ch.date ? new Date(ch.date).getTime() : 0;
        const sortedReceipts = currentUnmatchedReceipts
          .slice()
          .sort((a, b) => {
            const amtA = Number(a.netChargedAmount ?? a.totalAmount ?? 0);
            const amtB = Number(b.netChargedAmount ?? b.totalAmount ?? 0);
            const dA = Math.abs(ch.absAmount - amtA) + (txTime && a.orderDate ? Math.abs(txTime - a.orderDate.getTime()) / (86400000 * 10) : 0);
            const dB = Math.abs(ch.absAmount - amtB) + (txTime && b.orderDate ? Math.abs(txTime - b.orderDate.getTime()) / (86400000 * 10) : 0);
            return dA - dB;
          })
          .slice(0, 40);

        const selectEl = document.createElement("select");
        selectEl.className = "manual-receipt-select";
        selectEl.setAttribute("aria-label", "Select receipt to link");
        sortedReceipts.forEach((r, rIdx) => {
          const rDate = r.orderDate ? r.orderDate.toISOString().split("T")[0] : "";
          const rAmt = Number(r.netChargedAmount ?? r.totalAmount ?? 0).toFixed(2);
          const firstItem = (r.items?.[0]?.name || r.items?.[0]?.title || "Order").slice(0, 32);
          const opt = document.createElement("option");
          opt.value = String(rIdx);
          opt.textContent = `${r.merchantName} #${r.orderId} · ${rDate} · $${rAmt} (${firstItem})`;
          selectEl.appendChild(opt);
        });

        const linkBtn = document.createElement("button");
        linkBtn.type = "button";
        linkBtn.className = "btn btn-accent btn-xs";
        linkBtn.textContent = "Link";
        linkBtn.addEventListener("click", () => {
          const chosen = sortedReceipts[parseInt(selectEl.value, 10)];
          if (chosen) {
            linkOrphanChargeToReceipt(ch, chosen);
          }
        });

        pickerDiv.replaceChildren(selectEl, linkBtn);
        pickerDiv.hidden = false;
      });
      linksDiv.appendChild(matchBtn);
    }

    const ignoreBtn = document.createElement("button");
    ignoreBtn.type = "button";
    ignoreBtn.className = "btn-inline-action";
    ignoreBtn.dataset.ignoreIdx = String(idx);
    ignoreBtn.title = "Hide this charge from scans and toolbar badge";
    ignoreBtn.textContent = "Ignore";
    ignoreBtn.addEventListener("click", () => {
      ignoreOrphanCharge(ch.id, `$${Number(ch.absAmount || 0).toFixed(2)} · ${ch.merchant}`);
    });
    linksDiv.appendChild(ignoreBtn);

    if (storeHref) linksDiv.appendChild(createExtLink(storeHref, `${ch.storeLabel || "Store"} ↗`));
    if (monarchHref) linksDiv.appendChild(createExtLink(monarchHref, "Monarch ↗"));

    topDiv.append(metaDiv, linksDiv);
    itemDiv.append(topDiv, pickerDiv);
    frag.appendChild(itemDiv);
  });

  unmatchedListEl.replaceChildren(frag);
  unmatchedDrawerEl.hidden = false;
  unmatchedDrawerEl.open = Boolean(expandByDefault);
}

function presentScanOutcome(state, exactMatches = [], nearMatches = [], orphanCharges = [], unmatchedReceipts = null) {
  clearStatusAction();
  lastScanState = state || null;
  currentOrphanTruncated = Number(state?.orphanTruncatedCount || 0);
  currentMatches = [...exactMatches, ...nearMatches];
  if (Array.isArray(unmatchedReceipts)) {
    currentUnmatchedReceipts = unmatchedReceipts;
  } else if (Array.isArray(state?.unmatchedReceipts)) {
    currentUnmatchedReceipts = state.unmatchedReceipts.map(r => NormalizedReceipt.fromJSON(r));
  }
  renderQuickActionBar(state, orphanCharges);

  if (exactMatches.length === 0) {
    if (nearMatches.length > 0) {
      statusMessageEl.textContent = `0 exact matches within tolerance across ${state.receiptCount} receipts — showing ${nearMatches.length} closest candidate(s) below (check any to apply).`;
    } else if (state.receiptCount === 0) {
      const allSignedIn = lastRetailerChecks.length > 0 && lastRetailerChecks.every(c => c.authenticated);
      statusMessageEl.textContent = allSignedIn
        ? `Found ${state.untaggedTxCount} untagged Monarch charges across 0 receipts in the selected lookback window.`
        : `Found ${state.untaggedTxCount} untagged Monarch charges across 0 loaded receipts. Sign in to your open store tab and re-scan, or inspect the charges below.`;
    } else {
      statusMessageEl.textContent = `Found ${state.untaggedTxCount} untagged charges across ${state.receiptCount} receipts, but none matched within tolerance. Inspect unmatched charges below.`;
    }
  } else {
    displayScanSummary(state.counts, exactMatches.length);
    if (nearMatches.length > 0) {
      statusMessageEl.textContent += ` Plus ${nearMatches.length} unchecked near-match candidate(s).`;
    }
  }

  if (currentMatches.length > 0) {
    renderMatchesTable(currentMatches);
    selectAllCheckbox.checked = exactMatches.length > 0;
    tableContainerEl.hidden = false;
    filterBarEl.hidden = false;
    exportCsvBtn.hidden = false;
  } else {
    tableContainerEl.hidden = true;
    filterBarEl.hidden = true;
    exportCsvBtn.hidden = true;
  }

  renderOrphanCharges(orphanCharges, exactMatches.length === 0 && nearMatches.length === 0);
  updateApplyButton();
}

async function handleScan() {
  if (scanBtn.disabled) return;
  // Ensure newly added shop.com origin permission can be granted synchronously on Scan click if needed
  const shopCheckbox = document.getElementById("connector-shop_app");
  const shopPermPromise = shopCheckbox?.checked ? registry.get("shop_app")?.requestPermissions?.() : null;
  stopBgPoll();
  const runId = ++activeScanRunId;
  scanBtn.disabled = true;
  scanBtn.textContent = "Scanning...";
  if (cancelScanBtn) cancelScanBtn.hidden = false;
  setStatusBanner("Starting receipt scan...");
  setVerboseHistoryOpen(false);
  tableContainerEl.hidden = true;
  filterBarEl.hidden = true;
  exportCsvBtn.hidden = true;
  if (unmatchedDrawerEl) unmatchedDrawerEl.hidden = true;
  lastScanState = null;
  renderQuickActionBar(null, []);
  matchesTbody.replaceChildren();
  currentMatches = [];

  const verboseLog = [];
  const t0 = performance.now();
  const appendLog = (msg) => {
    if (runId !== activeScanRunId) return;
    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    const line = `[${elapsed}s] ${msg}`;
    verboseLog.push(line);
    statusMessageEl.textContent = msg;
    if (scanVerboseLogEl) {
      scanVerboseLogEl.textContent = verboseLog.join("\n");
      markVerboseHistoryAvailable();
      if (scanVerboseWrapEl && !scanVerboseWrapEl.hidden) {
        scanVerboseLogEl.scrollTop = scanVerboseLogEl.scrollHeight;
      }
    }
  };

  try {
    if (shopPermPromise) {
      await shopPermPromise.catch(() => {});
    }
    if (settingsInitPromise) {
      appendLog("Loading saved settings...");
      await settingsInitPromise;
      if (runId !== activeScanRunId) return;
    }
    const lookback = parseInt(lookbackSelect.value, 10);
    const tolerance = parseFloat(toleranceSelect.value);
    const lookbackLabel = lookbackSelect.options[lookbackSelect.selectedIndex]?.text || `${lookback}d`;
    const tolLabel = toleranceSelect.options[toleranceSelect.selectedIndex]?.text || `±$${tolerance.toFixed(2)}`;
    appendLog(`Scan started (lookback: ${lookbackLabel}, tolerance: ${tolLabel}).`);

    if (availableCategories.length === 0) {
      appendLog("Monarch: loading household categories & tags...");
      await loadMetadata();
      if (runId !== activeScanRunId) return;
    }

    // Run scan inside background service worker so closing the popup mid-scan never loses progress
    let bgRes = null;
    stopBgPoll();
    bgPollTimer = setInterval(async () => {
      if (runId !== activeScanRunId) {
        stopBgPoll();
        return;
      }
      try {
        const poll = await browserAPI.runtime.sendMessage?.({ type: "GET_SCAN_STATUS" });
        if (poll?.inProgress && Array.isArray(poll.verboseLog) && poll.verboseLog.length > 0) {
          const latest = poll.verboseLog[poll.verboseLog.length - 1].replace(/^\[[^\]]+\]\s*/, "");
          if (latest) statusMessageEl.textContent = latest;
          if (scanVerboseLogEl) {
            scanVerboseLogEl.textContent = poll.verboseLog.join("\n");
            markVerboseHistoryAvailable();
          }
        }
      } catch (e) { logDiag("popup:1191", e); }
    }, 3000);

    try {
      bgRes = await browserAPI.runtime.sendMessage?.({
        type: "RUN_SCAN",
        lookbackDays: lookback,
        tolerance,
      });
    } catch (_) {
      bgRes = null;
    } finally {
      stopBgPoll();
    }
    if (runId !== activeScanRunId) return;

    let state;
    let exactMatches;
    let nearMatches;
    let orphanCharges;
    let unmatchedReceipts;

    if (bgRes?.ok && bgRes.state) {
      if (bgRes.state.cancelled) return;
      state = bgRes.state;
      if (Array.isArray(state.verboseLog) && scanVerboseLogEl) {
        scanVerboseLogEl.textContent = state.verboseLog.join("\n");
        markVerboseHistoryAvailable();
      }
      renderPinBadgeBar(state.untaggedTxCount, lookback);
      exactMatches = (state.matches || []).map(m => MatchResult.fromJSON(m));
      nearMatches = (state.nearMatches || []).map(m => MatchResult.fromJSON(m));
      orphanCharges = Array.isArray(state.orphanCharges)
        ? state.orphanCharges.filter(c => !ignoredTxIds.includes(String(c.id)))
        : [];
      unmatchedReceipts = Array.isArray(state.unmatchedReceipts)
        ? state.unmatchedReceipts.map(r => NormalizedReceipt.fromJSON(r))
        : [];
    } else if (bgRes && bgRes.ok === false && bgRes.error) {
      const scanErr = new Error(bgRes.error);
      if (typeof bgRes.status === "number") scanErr.status = bgRes.status;
      if (typeof bgRes.code === "string") scanErr.code = bgRes.code;
      if (bgRes.retryAfterSeconds != null) scanErr.retryAfterSeconds = bgRes.retryAfterSeconds;
      throw scanErr;
    } else {
      const fallbackResult = await runVerbosePopupScan(lookback, tolerance, appendLog, verboseLog);
      if (runId !== activeScanRunId) return;
      state = fallbackResult.state;
      exactMatches = fallbackResult.matches;
      nearMatches = fallbackResult.nearMatches || [];
      orphanCharges = fallbackResult.orphanCharges || [];
      unmatchedReceipts = fallbackResult.unmatchedReceipts || [];
    }

    if (state.untaggedTxCount === 0) {
      renderQuickActionBar(null, []);
      statusMessageEl.textContent = "All supported retail transactions in Monarch are tagged.";
      return;
    }

    presentScanOutcome(state, exactMatches, nearMatches, orphanCharges, unmatchedReceipts);
  } catch (err) {
    if (runId !== activeScanRunId || isAbortError(err)) return;
    logDiag("popup.handleScan", err);
    appendLog(`ERROR: ${err?.message || String(err)}`);
    const handled = showMonarchRecoveryBanner({
      err,
      context: "scan",
      retryFn: () => handleScan(),
    });
    if (!handled) {
      setStatusBanner(`Scan failed: ${err.message}`);
    }
  } finally {
    if (runId === activeScanRunId) {
      scanBtn.disabled = false;
      scanBtn.textContent = "Scan receipts";
      if (cancelScanBtn) cancelScanBtn.hidden = true;
      updateApplyButton();
      await refreshDebugPanel();
    }
  }
}

async function persistLearnedCategoryOverride(match, categoryName) {
  if (!categoryName || !match?.order) return;
  try {
    if (match.order.items.length === 1) {
      const titleKey = (match.order.items[0].name || match.order.items[0].title || "").trim().toLowerCase();
      if (titleKey.length >= 4) {
        learnedCategoryRules[titleKey] = categoryName;
      }
    } else if (match.order.sourcePlatform === "shop_app" && match.order.merchantName) {
      learnedCategoryRules[`merchant:${match.order.merchantName.toLowerCase()}`] = categoryName;
    }
    await browserAPI.storage.local.set({ learned_category_rules: learnedCategoryRules });
  } catch (e) { logDiag("popup:1276", e); }
}

async function persistLearnedItemCategoryOverride(item, categoryName) {
  if (!categoryName || !item) return;
  try {
    const titleKey = (item.name || item.title || "").trim().toLowerCase();
    if (titleKey.length >= 4) {
      learnedCategoryRules[titleKey] = categoryName;
      await browserAPI.storage.local.set({ learned_category_rules: learnedCategoryRules });
    }
  } catch (e) { logDiag("popup:1287", e); }
}

const categorySelectTemplateRef = { node: null };

function renderMatchesTable(matches) {
  renderMatchesRows(matchesTbody, matches, {
    availableCategories,
    categorySelectTemplateRef,
  });
}

function handleFilter() {
  const query = searchInput.value.toLowerCase().trim();
  const rows = matchesTbody.querySelectorAll("tr[data-search]");

  rows.forEach(row => {
    const text = row.dataset.search || "";
    const matches = query === "" || text.includes(query);
    row.hidden = !matches;
    const drawer = document.getElementById(`drawer-${row.dataset.index}`);
    if (drawer && !matches) drawer.hidden = true;
  });

  updateApplyButton();
}

function updateApplyButton() {
  const selected = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:checked:not(:disabled)");
  applyBtn.textContent = `Apply matches (${selected.length})`;
  applyBtn.disabled = selected.length === 0;
}

function handleExportCsv() {
  if (currentMatches.length === 0) return;
  const blob = new Blob([buildMatchesCsv(currentMatches)], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `milkweed-sync-${new Date().toISOString().split("T")[0]}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

async function handleApply({ paced = false, skipConfirm = false } = {}) {
  const selectedCheckboxes = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:checked:not(:disabled)");
  if (selectedCheckboxes.length === 0) return;

  if (!skipConfirm && selectedCheckboxes.length > 5 && typeof confirm === "function") {
    const ok = confirm(
      `Apply updates to ${selectedCheckboxes.length} transactions in Monarch? You can revert them with Undo last sync.`
    );
    if (!ok) return;
  }

  clearStatusAction();
  applyBtn.disabled = true;
  scanBtn.disabled = true;
  exportCsvBtn.disabled = true;

  const customTag = customTagSelect.value || null;
  const shouldSplit = splitModeSelect.value === "split";
  const interRowDelayMs = paced ? 650 : selectedCheckboxes.length > 3 ? 300 : 0;
  const backupItems = [];
  let appliedCount = 0;
  let failedCount = 0;
  let lastErrorMsg = "";
  let monarchRecoveryError = null;

  for (let rowOffset = 0; rowOffset < selectedCheckboxes.length; rowOffset++) {
    const cb = selectedCheckboxes[rowOffset];
    if (rowOffset > 0 && interRowDelayMs > 0) {
      await sleepMs(interRowDelayMs);
    }
    const idx = parseInt(cb.dataset.index, 10);
    const match = currentMatches[idx];

    statusMessageEl.textContent = `Applying ${rowOffset + 1} of ${selectedCheckboxes.length}…`;

    try {
      let rowSplitApplied = false;

      for (const update of match.updates) {
        const tx = match.transactions.find(t => t.id === update.transactionId);
        const categoryIdToApply = match.selectedCategoryId || update.categoryId;

        const canSplit =
          shouldSplit &&
          match.order.items.length > 1 &&
          match.transactions.length === 1 &&
          match.tier !== "Split Shipment" &&
          match.tier !== "Delivery Tip" &&
          tx &&
          !tx.hasSplitTransactions;

        let splits = [];
        if (canSplit) {
          const fallbackCatId = await monarchClient.resolveCategoryId(categoryIdToApply);
          splits = buildSplitsForOrder(
            match.order,
            tx,
            availableCategories,
            fallbackCatId,
            learnedCategoryRules,
            match.itemCategories
          );
        }

        const hasCustomNote = match.customNotes !== null && match.customNotes !== undefined;
        const notesToSend =
          hasCustomNote && match.updates.length === 1 ? match.customNotes : update.notes;
        const preserveExisting = !(hasCustomNote && match.updates.length === 1);

        if (canSplit && splits.length > 1) {
          await monarchClient.splitTransaction({
            transactionId: tx.id,
            splits,
          });
          rowSplitApplied = true;
          // Record undo backup immediately after split succeeds so a later failure still allows reverting the split
          backupItems.push({
            transactionId: tx.id,
            previousNotes: tx.notes || "",
            previousCategoryId: tx.categoryId || null,
            previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
            wasSplit: true,
          });
          await monarchClient.updateTransaction({
            transactionId: tx.id,
            notes: notesToSend,
            existingNotes: tx.notes || "",
            preserveExistingNotes: preserveExisting,
            syncTag: match.tier,
            customTag: customTag,
            existingTags: tx.tags,
          });
        } else {
          await monarchClient.updateTransaction({
            transactionId: update.transactionId,
            categoryId: categoryIdToApply,
            categoryName: match.selectedCategoryName || update.categoryId,
            notes: notesToSend,
            existingNotes: tx ? tx.notes || "" : "",
            preserveExistingNotes: preserveExisting,
            syncTag: match.tier,
            customTag: customTag,
            existingTags: tx ? tx.tags : [],
          });
          if (tx) {
            backupItems.push({
              transactionId: tx.id,
              previousNotes: tx.notes || "",
              previousCategoryId: tx.categoryId || null,
              previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
              wasSplit: false,
            });
          }
        }
      }

      appliedCount++;
      cb.checked = false;
      cb.disabled = true;

      const statusCell = document.getElementById(`status-cell-${idx}`);
      if (statusCell && match.transactions[0]) {
        const splitLabel = rowSplitApplied ? "Split" : "Synced";
        const txUrl = `https://app.monarch.com/transactions?transactionId=${encodeURIComponent(match.transactions[0].id)}`;
        const badgeSpan = document.createElement("span");
        badgeSpan.className = "type-tag synced";
        badgeSpan.textContent = splitLabel;
        const viewLink = createExtLink(txUrl, "View ↗", "view-link", "Open in Monarch");
        statusCell.replaceChildren(badgeSpan, document.createTextNode(" "), viewLink);
      }
    } catch (e) {
      failedCount++;
      lastErrorMsg = e?.message || "Update error";
      console.error(`Failed to update Order #${match.order.orderId}:`, e);
      const statusCell = document.getElementById(`status-cell-${idx}`);
      if (statusCell) {
        const detailedReason = explainSyncFailureReason(e, match.order.orderId);
        const failBtn = createReasonTooltipTrigger({
          label: "Failed",
          className: "type-tag failed",
          tooltipTitle: "Why sync to Monarch failed",
          tooltipBody: detailedReason,
          ariaLabel: `Failed — why sync failed for order ${match.order.orderId}`,
        });
        statusCell.replaceChildren(failBtn);
      }
      // Stop immediately on Monarch auth failure or 429 rate limit so remaining checked rows
      // are not hammered and can all be applied in one click via the recovery button.
      if (classifyMonarchError(e).kind) {
        monarchRecoveryError = e;
        break;
      }
    }
  }

  if (backupItems.length > 0) {
    try {
      await browserAPI.storage.local.remove("last_scan_state")?.catch?.(e => logDiag("popup.apply.clearState", e));
      await pushUndoEntry({ source: "manual", items: backupItems });
    } catch (backupErr) {
      logDiag("popup.apply.undoBackup", backupErr);
      console.warn("Milkweed: could not persist undo backup:", backupErr?.message || backupErr);
    }
    await checkUndoState();
  }

  refreshPinBadgeCount({ force: true });

  if (monarchRecoveryError) {
    showMonarchRecoveryBanner({
      err: monarchRecoveryError,
      context: "apply",
      completedCount: appliedCount,
      retryFn: (opts = {}) => handleApply({ ...opts, skipConfirm: true }),
    });
  } else if (failedCount > 0) {
    setStatusBanner(
      appliedCount > 0
        ? `Applied ${appliedCount}, ${failedCount} failed: ${lastErrorMsg}`
        : `Failed (${failedCount}): ${lastErrorMsg}`
    );
  } else {
    setStatusBanner(`Applied ${appliedCount} ${appliedCount === 1 ? "update" : "updates"} to Monarch.`);
  }
  updateApplyButton();
  scanBtn.disabled = false;
  exportCsvBtn.disabled = false;
}

async function handleUndo({ paced = false, skipConfirm = false } = {}) {
  const backup = await peekUndoEntry();
  if (!backup) return;

  if (!skipConfirm && typeof confirm === "function") {
    const confirmed = confirm(
      `Revert ${backup.items.length} transaction updates in Monarch back to their previous notes and categories?`
    );
    if (!confirmed) return;
  }

  clearStatusAction();
  undoBtn.disabled = true;
  undoBtn.textContent = "Reverting...";
  statusMessageEl.textContent = "Reverting updates in Monarch…";

  const interRowDelayMs = paced ? 650 : backup.items.length > 3 ? 300 : 0;
  let reverted = 0;
  let firstUndoError = "";
  let monarchRecoveryError = null;
  const failedItems = [];
  for (let i = 0; i < backup.items.length; i++) {
    const item = backup.items[i];
    if (i > 0 && interRowDelayMs > 0) {
      await sleepMs(interRowDelayMs);
    }
    try {
      await monarchClient.restoreTransaction({
        transactionId: item.transactionId,
        categoryId: item.previousCategoryId,
        notes: item.previousNotes,
        previousTags: item.previousTags,
        wasSplit: Boolean(item.wasSplit),
      });
      reverted++;
    } catch (e) {
      if (!firstUndoError) firstUndoError = e?.message || String(e);
      logDiag("popup.handleUndo", e);
      console.error("Failed to restore transaction:", item.transactionId, e);
      if (classifyMonarchError(e).kind) {
        monarchRecoveryError = e;
        failedItems.push(...backup.items.slice(i));
        break;
      }
      failedItems.push(item);
    }
  }

  const failed = failedItems.length;
  if (failed === 0) {
    await popUndoEntry();
  } else if (reverted > 0) {
    await replaceTopUndoEntry(failedItems);
  }
  await checkUndoState();
  undoBtn.disabled = false;

  refreshPinBadgeCount({ force: true });

  if (monarchRecoveryError) {
    showMonarchRecoveryBanner({
      err: monarchRecoveryError,
      context: "undo",
      completedCount: reverted,
      retryFn: (opts = {}) => handleUndo({ ...opts, skipConfirm: true }),
    });
    return;
  }

  setStatusBanner(
    failed > 0
      ? `Reverted ${reverted} (${failed} failed${firstUndoError ? `: ${firstUndoError}` : ""}).`
      : `Reverted ${reverted} ${reverted === 1 ? "transaction" : "transactions"}.`
  );
  tableContainerEl.hidden = true;
  filterBarEl.hidden = true;
  exportCsvBtn.hidden = true;
}
