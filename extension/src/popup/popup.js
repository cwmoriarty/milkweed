/**
 * Popup Controller for Milkweed Extension.
 * Handles multi-retailer authentication, background-resilient order matching,
 * itemized splitting, learned category rules, search filtering, undo history, and audit export.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient } from "../clients/monarchClient.js";
import {
  classifyMonarchError,
  reconnectMonarchSession,
  createStatusBannerController,
} from "../utils/monarchRecovery.js";
import { MatchResult, NormalizedReceipt } from "../engine/models.js";
import { findMatchingCategory } from "../engine/matcher.js";
import { runReconciliationScan } from "../engine/scanPipeline.js";
import { computeQuickActionStores } from "../utils/quickActions.js";
import { peekUndoEntry } from "../utils/undoStack.js";
import { logDiag, isAbortError } from "../utils/diag.js";
import {
  safeHttpUrl,
  copyTextWithFeedback,
  getExtensionVersion,
  downloadMatchesCsv,
  printPopupReconciliationLedger,
  syncFilterEmptyRow,
  formatLookbackOptionLabel,
  formatScanSummaryMessage,
  setStatusPill,
  createExtLink,
  buildCategorySelect,
  buildRedactedDebugReports,
  hydrateRetailerChecksFromStorage,
  renderRetailerStatusRows,
  syncCheckAllToggleState,
  bindRetailerListControls,
  buildManualLinkedMatch,
  broadcastMonarchPrefMessage,
  installAutoScanTrigger,
  syncFormControlsFromStorageChanges,
  bindMapPermissionsToggle,
  RETAILER_SIGNIN_URLS,
  RETAILER_LOGOUT_URLS,
  renderDebugPanelsFromStorage,
} from "./helpers.js";
import { populateMatchDrawer, renderMatchesRows, getActiveReviewFilter, syncReviewFilterBar, bindTableHeaderSortControls } from "./tableRenderer.js";
import { createMapsView } from "./mapsView.js";
import { initReasonTooltipController, createReasonTooltipTrigger, hideReasonTooltip } from "./reasonTooltip.js";
import { executeApplyMatches, executeUndoLastSync } from "./syncActions.js";
import { createScanLogPanel } from "./scanLogPanel.js";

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
const forceScanBtn = document.getElementById("force-scan-btn");
const cancelScanBtn = document.getElementById("cancel-scan-btn");
const applyBtn = document.getElementById("apply-btn");
const exportCsvBtn = document.getElementById("export-csv-btn");
const printLedgerBtn = document.getElementById("print-ledger-btn");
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
const toleranceDaysSelect = document.getElementById("tolerance-days");
const customTagSelect = document.getElementById("custom-tag-select");
const splitModeSelect = document.getElementById("split-mode-select");
const autoSyncToggle = document.getElementById("auto-sync-toggle");
const debugModeToggle = document.getElementById("debug-mode-toggle");
const killGoldiToggle = document.getElementById("kill-goldi-toggle");
const evsChartToggle = document.getElementById("evs-chart-toggle");
const brandHomeBtn = document.getElementById("brand-home-btn");
const viewMainEl = document.getElementById("view-main");
const viewMonarchEl = document.getElementById("view-monarch");
const viewMapsEl = document.getElementById("view-maps");
const mapsTabBtn = document.getElementById("maps-tab-btn");
const mapsView = viewMapsEl ? createMapsView({ browserAPI, mountEl: document.getElementById("maps-mount") }) : null;
const viewRetailersEl = document.getElementById("view-retailers");
const viewSettingsEl = document.getElementById("view-settings");
const monarchAuthSummaryEl = document.getElementById("monarch-auth-summary");
const monarchTokenFeedbackEl = document.getElementById("monarch-token-feedback");
const monarchDebugPanel = document.getElementById("monarch-debug-panel");
const monarchDebugOutput = document.getElementById("monarch-debug-output");
const copyMonarchDebugBtn = document.getElementById("copy-monarch-debug-btn");
const retailerStatusListEl = document.getElementById("retailer-status-list");
const connectorsCheckAllEl = document.getElementById("connectors-check-all");
const retailersFeedbackEl = document.getElementById("retailers-feedback");
const recheckMonarchBtn = document.getElementById("recheck-monarch-btn");
const recheckRetailersBtn = document.getElementById("recheck-retailers-btn");
const retailerDebugPanel = document.getElementById("retailer-debug-panel");
const retailerDebugOutput = document.getElementById("retailer-debug-output");
const copyRetailerDebugBtn = document.getElementById("copy-retailer-debug-btn");
const debugPanel = document.getElementById("debug-panel");
const debugOutput = document.getElementById("debug-output");
const copyDebugBtn = document.getElementById("copy-debug-btn");
const quickActionBarEl = document.getElementById("quick-action-bar");
const ignoredChargesCardEl = document.getElementById("ignored-charges-card");
const ignoredChargesSummaryEl = document.getElementById("ignored-charges-summary");
const clearIgnoredBtn = document.getElementById("clear-ignored-btn");

let lastRetailerChecks = [];
let lastScanState = null;
let currentView = "main";
let lastFocusedBeforeSubpage = null;
let monarchSessionConnected = false;

const IS_SAFARI =
  typeof navigator !== "undefined" &&
  /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent || "");

async function refreshDebugPanel() {
  return renderDebugPanelsFromStorage({
    enabled: debugModeToggle ? debugModeToggle.checked : false,
    browserAPI,
    lastRetailerChecks,
    userAgent: navigator.userAgent,
    debugPanel,
    monarchDebugPanel,
    retailerDebugPanel,
    monarchDebugOutput,
    retailerDebugOutput,
    debugOutput,
  });
}
const undoBtn = document.getElementById("undo-btn");
const appFooterEl = document.getElementById("app-footer");
const settingsGearBtn = document.getElementById("settings-gear-btn");
const scanVerboseWrapEl = document.getElementById("scan-verbose-wrap");
const scanVerboseLogEl = document.getElementById("scan-verbose-log");
const copyScanLogBtn = document.getElementById("copy-scan-log-btn");
const scanLogPanel = createScanLogPanel({
  wrapEl: scanVerboseWrapEl,
  logEl: scanVerboseLogEl,
  toolbarEl: scanVerboseWrapEl?.querySelector?.(".scan-verbose-toolbar"),
  filterInputEl: document.getElementById("scan-log-filter-input"),
  filterGroupEl: document.getElementById("scan-log-filter-group"),
  countEl: document.getElementById("scan-log-count"),
  copyAllBtn: document.getElementById("copy-all-scan-log-btn"),
  statusEl: document.getElementById("scan-log-copy-status"),
  copyFn: copyTextWithFeedback,
  onLinesChange: () => markVerboseHistoryAvailable(),
});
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
  const hasLog = scanLogPanel.hasLines() || Boolean(scanVerboseLogEl?.textContent?.trim());
  const next = Boolean(open) && hasLog;
  scanVerboseWrapEl.hidden = !next;
  statusMessageBtn.setAttribute("aria-expanded", String(next));
  if (next && scanVerboseLogEl) {
    scanVerboseLogEl.scrollTop = scanVerboseLogEl.scrollHeight;
  }
}

function markVerboseHistoryAvailable() {
  const hasLog = scanLogPanel.hasLines() || Boolean(scanVerboseLogEl?.textContent?.trim());
  if (statusHistoryChevronEl) statusHistoryChevronEl.hidden = !hasLog;
  if (statusMessageBtn) statusMessageBtn.disabled = !hasLog;
}

function refreshIgnoredSummary() {
  if (ignoredChargesCardEl) ignoredChargesCardEl.hidden = ignoredTxIds.length === 0;
  if (ignoredChargesSummaryEl) ignoredChargesSummaryEl.textContent = `Ignored charges: ${ignoredTxIds.length}`;
  if (clearIgnoredBtn) clearIgnoredBtn.hidden = ignoredTxIds.length === 0;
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
  scanLogPanel.appendLine("[cancelled] Scan cancelled by user.");
  updateApplyButton();
}

function getSelectedLookbackLabel(daysOverride = null) {
  return formatLookbackOptionLabel(lookbackSelect, daysOverride);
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
  const badgeWindow = Math.min(lookback, 60);
  try {
    if (!force) {
      const cached = (await browserAPI.storage.local.get("last_badge_state"))?.last_badge_state;
      const cachedDays = Number(cached?.lookbackDays || 0);
      const fresh =
        cached &&
        typeof cached.count === "number" &&
        (cachedDays === lookback || cachedDays === badgeWindow) &&
        Date.now() - Number(cached.updatedAt || 0) < BADGE_CACHE_MAX_AGE_MS;
      if (fresh) {
        renderPinBadgeBar(cached.count, cachedDays || badgeWindow);
        return;
      }
    }
    const res = await browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE" });
    if (res && typeof res.count === "number") {
      renderPinBadgeBar(res.count, res.lookbackDays || badgeWindow);
    }
  } catch (e) {
    logDiag("popup.refreshPinBadgeCount", e);
  }
}

function showView(viewName = "main") {
  hideReasonTooltip();
  const valid = ["main", "monarch", "retailers", "settings", "maps"];
  const prevView = currentView;
  currentView = valid.includes(viewName) ? viewName : "main";

  if (prevView === "main" && currentView !== "main") {
    lastFocusedBeforeSubpage = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  if (viewMainEl) viewMainEl.hidden = currentView !== "main";
  if (viewMonarchEl) viewMonarchEl.hidden = currentView !== "monarch";
  if (viewRetailersEl) viewRetailersEl.hidden = currentView !== "retailers";
  if (viewSettingsEl) viewSettingsEl.hidden = currentView !== "settings";
  if (viewMapsEl) viewMapsEl.hidden = currentView !== "maps";
  mapsTabBtn?.setAttribute("aria-pressed", String(currentView === "maps"));
  document.getElementById("reconcile-tab-btn")?.setAttribute("aria-pressed", String(currentView === "main"));
  if (currentView === "maps") mapsView?.show();
  if (appFooterEl) {
    appFooterEl.hidden = currentView !== "main" || Boolean(undoBtn?.hidden);
  }

  monarchStatusEl?.setAttribute("aria-pressed", String(currentView === "monarch"));
  retailersStatusEl?.setAttribute("aria-pressed", String(currentView === "retailers"));
  settingsGearBtn?.setAttribute("aria-expanded", String(currentView === "settings"));

  if (currentView === "retailers") {
    hydrateRetailerChecksFromStorage(lastRetailerChecks, browserAPI)
      .then((hydrated) => {
        lastRetailerChecks = hydrated;
        renderRetailerStatusList(hydrated);
      })
      .catch((e) => logDiag("popup.hydrateRetailers", e));
  }

  if (currentView !== "main") {
    refreshDebugPanel();
    const activeSection =
      currentView === "monarch"
        ? viewMonarchEl
        : currentView === "retailers"
          ? viewRetailersEl
          : currentView === "maps"
            ? viewMapsEl
            : viewSettingsEl;
    activeSection?.querySelector("h2")?.focus?.();
  } else if (prevView !== "main" && lastFocusedBeforeSubpage?.isConnected) {
    lastFocusedBeforeSubpage.focus?.();
    lastFocusedBeforeSubpage = null;
  }
}

function syncCheckAllToggle(checks = lastRetailerChecks) {
  syncCheckAllToggleState(connectorsCheckAllEl, retailerStatusListEl, checks);
}

function renderRetailerStatusList(checks = []) {
  renderRetailerStatusRows(retailerStatusListEl, checks, RETAILER_SIGNIN_URLS, {
    logoutUrls: RETAILER_LOGOUT_URLS,
    includeToggle: true,
  });
  syncCheckAllToggle(checks);
}

document.addEventListener("DOMContentLoaded", async () => {
  // Attach event listeners synchronously FIRST so the very first click on Scan or Settings always fires!
  setupEventListeners();
  const versionEl = document.querySelector(".header-version");
  if (versionEl) versionEl.textContent = getExtensionVersion() ? `v${getExtensionVersion()}` : "";
  settingsInitPromise = initSettings();
  await settingsInitPromise;
  await Promise.all([checkUndoState(), restoreCachedScanIfFresh(), checkSessions()]);
  await installAutoScanTrigger({
    browserAPI,
    logDiag,
    onNavigateView: (v) => showView(v),
    onAutoScan: () => {
      showView("main");
      if (!scanBtn.disabled) handleScan();
    },
  });
});

async function initSettings() {
  const data = await browserAPI.storage.local.get([
    "monarch_token",
    "lookback_days",
    "tolerance",
    "tolerance_days",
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
  if (data.tolerance_days !== undefined && toleranceDaysSelect) toleranceDaysSelect.value = String(data.tolerance_days);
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

  // Initialize enabled connectors (all checked by default) and render unified vertical list
  const allConnectors = registry.getAll();
  const storedIds = Array.isArray(data.enabled_connectors)
    ? data.enabled_connectors
    : allConnectors.map((c) => c.id);
  if (!Array.isArray(data.enabled_connectors)) {
    await registry.setEnabledConnectorIds(storedIds);
  }
  const enabledSet = new Set(storedIds);
  const initialRows = await hydrateRetailerChecksFromStorage(
    allConnectors.map((c) => ({
      id: c.id,
      displayName: c.displayName,
      enabled: enabledSet.has(c.id),
      authenticated: false,
      email: null,
      lastScanCount: 0,
      reason: enabledSet.has(c.id) ? "Checking..." : "Disabled",
    })),
    browserAPI
  );
  lastRetailerChecks = initialRows;
  renderRetailerStatusList(initialRows);
}

async function checkSessions({ allowEmailTabLookup = false } = {}) {
  // 1. Monarch Session (verify token or Sign-in-with-Apple HttpOnly cookie session against live Monarch API)
  if (!monarchClient.token) {
    await monarchClient.autoDetectToken();
  }

  let monarchAuthed = false;
  let prefetchedCategories = null;
  let monarchRateLimited = false;
  try {
    const cats = await monarchClient.loadCategoriesList();
    if (Array.isArray(cats) && cats.length > 0) {
      monarchAuthed = true;
      prefetchedCategories = cats;
    }
  } catch (e) {
    logDiag("popup.checkSessions.monarch", e);
    const classified = classifyMonarchError(e);
    if (classified.kind === "rate_limit" && monarchClient.token) {
      monarchAuthed = true;
      monarchRateLimited = true;
    }
  }
  monarchSessionConnected = monarchAuthed;

  if (monarchAuthed) {
    setStatusPill(monarchStatusEl, "Monarch", "dot-ready");
    monarchStatusEl.title = monarchRateLimited
      ? "Monarch connected (temporarily rate-limited) — click for auth & debug"
      : "Monarch connected — click for auth & debug";
    if (recheckMonarchBtn) recheckMonarchBtn.textContent = "Recheck";
    if (monarchAuthSummaryEl) {
      monarchAuthSummaryEl.textContent = monarchRateLimited
        ? "Connected to Monarch (temporarily rate-limited)."
        : "Connected to Monarch.";
    }
    statusBanner.markMonarchAuthed();
    if (!monarchRateLimited) {
      await loadMetadata(prefetchedCategories);
      refreshPinBadgeCount();
    }
    monarchClient.cleanupAutoProxyTab?.();
  } else {
    monarchClient.cleanupAutoProxyTab?.();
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

  // 2. Retailer Sessions (check all registered connectors, querying auth status only for enabled ones)
  try {
    const enabledIds = new Set(await registry.getEnabledConnectorIds());
    const allConnectors = registry.getAll();
    const checks = await Promise.all(
      allConnectors.map(async (c) => {
        if (!enabledIds.has(c.id)) {
          return {
            id: c.id,
            displayName: c.displayName,
            enabled: false,
            authenticated: false,
            email: null,
            lastScanCount: null,
            reason: "Disabled",
          };
        }
        const res = await c.checkAuthStatus({ allowEmailTabLookup });
        return {
          id: c.id,
          displayName: c.displayName,
          enabled: true,
          authenticated: Boolean(res?.authenticated),
          email: res?.email || null,
          userIdentifier: res?.userIdentifier || null,
          lastScanCount: null,
          reason: res?.reason || null,
        };
      })
    );
    const hydratedChecks = await hydrateRetailerChecksFromStorage(checks, browserAPI);
    lastRetailerChecks = hydratedChecks;
    browserAPI.storage.local
      .set({ retailer_auth_state: { checkedAt: Date.now(), authed: hydratedChecks.filter(c => c.enabled && c.authenticated).map(c => c.id) } })
      ?.catch?.(e => logDiag("popup.saveAuthState", e));
    renderRetailerStatusList(hydratedChecks);
    renderQuickActionBar(lastScanState, currentOrphanCharges);
    if (currentOrphanCharges.length > 0) {
      renderOrphanCharges(currentOrphanCharges, Boolean(unmatchedDrawerEl?.open));
    }
    const enabledChecks = hydratedChecks.filter(c => c.enabled);
    const authedCount = enabledChecks.filter(c => c.authenticated).length;

    if (authedCount > 0) {
      setStatusPill(retailersStatusEl, `Retailers (${authedCount})`, "dot-ready");
      retailersStatusEl.title = `${authedCount} of ${enabledChecks.length} active retail sources authenticated — click to configure`;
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
    categorySelectTemplateRef.node = null;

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

    // If matches were already rendered before categories arrived (e.g., cached scan restore),
    // upgrade their category <select> controls in-place without losing checkboxes or sync state.
    if (availableCategories.length > 0 && currentMatches.length > 0 && matchesTbody) {
      matchesTbody.querySelectorAll("select.category-select").forEach((sel) => {
        const idx = parseInt(sel.dataset.matchIndex, 10);
        const match = currentMatches[idx];
        if (!match) return;
        const fallbackCatId = match.transactions[0]?.categoryId || null;
        const preferred = match.selectedCategoryId === "" ? null : match.selectedCategoryId || match.categoryId;
        const matchedCat = preferred === null ? null : findMatchingCategory(availableCategories, preferred, fallbackCatId);
        if (matchedCat) {
          match.selectedCategoryId = matchedCat.id;
          match.selectedCategoryName = matchedCat.name;
        }
        const replacement = buildCategorySelect(
          availableCategories,
          categorySelectTemplateRef,
          matchedCat?.id || null,
          match.categoryId || "Shopping",
          "category-select",
          `Category for order ${match.order.orderId}`
        );
        replacement.dataset.matchIndex = String(idx);
        sel.replaceWith(replacement);
      });
      matchesTbody.querySelectorAll("tr.drawer-row[hidden]").forEach((drawer) => {
        delete drawer.dataset.rendered;
      });
    }
  } catch (e) {
    logDiag("popup.loadMetadata", e);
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

      const lastBeat = Number(bgStatus?.lastProgressAt || state.lastProgressAt || bgStatus?.startedAt || state.startedAt || 0);
      const idleMs = lastBeat ? Date.now() - lastBeat : Infinity;
      const isActuallyRunning = Boolean(bgStatus?.inProgress) && idleMs < 90_000;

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
        scanLogPanel.setLines(list);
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
        } catch (pollErr) {
          logDiag("popup.bgPoll", pollErr);
          stopBgPoll();
          scanBtn.disabled = false;
          scanBtn.textContent = "Scan receipts";
          if (cancelScanBtn) cancelScanBtn.hidden = true;
        }
      }, 1000);
      return;
    }

    if (state.timestamp && Date.now() - state.timestamp < SCAN_CACHE_TTL_MS && state.error) {
      if (Array.isArray(state.verboseLog) && state.verboseLog.length > 0) {
        scanLogPanel.setLines(state.verboseLog, { autoScroll: false });
      }
      const errObj = new Error(state.error);
      if (typeof state.errorStatus === "number") errObj.status = state.errorStatus;
      if (typeof state.errorCode === "string") errObj.code = state.errorCode;
      if (state.retryAfterSeconds != null) errObj.retryAfterSeconds = state.retryAfterSeconds;
      const handled = showMonarchRecoveryBanner({
        err: errObj,
        context: "scan",
        retryFn: () => handleScan(),
      });
      if (!handled) {
        setStatusBanner(`Previous scan failed: ${state.error}`);
      }
      return;
    }

    if (
      state.timestamp &&
      Date.now() - state.timestamp < SCAN_CACHE_TTL_MS &&
      (Array.isArray(state.matches) || Array.isArray(state.nearMatches) || Array.isArray(state.orphanCharges))
    ) {
      const currentLookback = parseInt(lookbackSelect?.value || "60", 10);
      const currentTolerance = parseFloat(toleranceSelect?.value || "0.01");
      const currentDays = parseInt(toleranceDaysSelect?.value || "14", 10);
      if (state.cacheTruncated) {
        statusMessageEl.textContent = "Previous scan had too many results to cache. Click Scan receipts to refresh.";
        return;
      }
      if (
        (state.lookbackDays && Number(state.lookbackDays) !== currentLookback) ||
        (state.tolerance !== undefined && Math.abs(Number(state.tolerance) - currentTolerance) > 1e-6) ||
        (state.toleranceDays !== undefined && Number(state.toleranceDays) !== currentDays)
      ) {
        statusMessageEl.textContent = "Settings changed since last scan. Click Scan receipts to refresh.";
        return;
      }
      if (typeof state.untaggedTxCount === "number") {
        renderPinBadgeBar(state.untaggedTxCount, state.lookbackDays || currentLookback);
      }
      if (Array.isArray(state.verboseLog) && state.verboseLog.length > 0) {
        scanLogPanel.setLines(state.verboseLog, { autoScroll: false });
        setVerboseHistoryOpen(false);
      }
      if (state.untaggedTxCount === 0) {
        renderQuickActionBar(null, []);
        statusMessageEl.textContent = "All supported retail transactions in Monarch are tagged.";
        return;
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
  statusMessageEl.textContent = formatScanSummaryMessage(counts, total);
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

  mapsTabBtn?.addEventListener("click", () => {
    showView(currentView === "maps" ? "main" : "maps");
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
      await checkSessions({ allowEmailTabLookup: true });
    } finally {
      recheckRetailersBtn.disabled = false;
      recheckRetailersBtn.textContent = "Recheck";
    }
  });

  saveTokenBtn.addEventListener("click", async () => {
    const token = tokenInput.value.trim();
    saveTokenBtn.disabled = true;
    try {
      await browserAPI.storage.local.set({ monarch_token: token });
      await monarchClient.setToken(token);
      await checkSessions();
      if (monarchSessionConnected) {
        statusMessageEl.textContent = "Monarch token saved and verified.";
        if (monarchTokenFeedbackEl) {
          monarchTokenFeedbackEl.textContent = "Monarch token saved and verified.";
          monarchTokenFeedbackEl.hidden = false;
        }
      } else {
        statusMessageEl.textContent = "Monarch token could not be verified.";
        if (monarchTokenFeedbackEl) {
          monarchTokenFeedbackEl.textContent = "Token could not be verified. Check the token or sign in to Monarch.";
          monarchTokenFeedbackEl.hidden = false;
        }
      }
    } finally {
      saveTokenBtn.disabled = false;
    }
  });

  scanBtn.addEventListener("click", () => handleScan());
  forceScanBtn?.addEventListener("click", () => handleScan({ forceRefresh: true }));
  cancelScanBtn?.addEventListener("click", handleCancelScan);
  statusMessageBtn?.addEventListener("click", () => {
    const isCurrentlyOpen = scanVerboseWrapEl ? !scanVerboseWrapEl.hidden : false;
    setVerboseHistoryOpen(!isCurrentlyOpen);
  });
  markVerboseHistoryAvailable();
  applyBtn.addEventListener("click", () => handleApply());
  exportCsvBtn.addEventListener("click", () => downloadMatchesCsv(currentMatches, availableCategories));
  printLedgerBtn?.addEventListener("click", () => printPopupReconciliationLedger(currentMatches, { availableCategories, lookbackLabel: getSelectedLookbackLabel() }));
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
      const idx = parseInt(cb.dataset.index, 10);
      if (currentMatches[idx]) currentMatches[idx].checked = cb.checked;
    });
    updateApplyButton();
  });

  searchInput.addEventListener("input", handleFilter);
  const sortEl = document.getElementById("sort-matches");
  const resortMatches = () => { if (currentMatches.length > 0) { renderMatchesTable(currentMatches); handleFilter(); } };
  sortEl?.addEventListener("change", resortMatches);
  bindTableHeaderSortControls(document.getElementById("matches-table"), sortEl, resortMatches);

  lookbackSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ lookback_days: parseInt(e.target.value, 10) });
    await refreshPinBadgeCount();
  });

  toleranceSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ tolerance: parseFloat(e.target.value) });
  });
  toleranceDaysSelect?.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ tolerance_days: parseInt(e.target.value, 10) });
  });

  customTagSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ custom_tag: e.target.value });
  });

  splitModeSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ split_mode: e.target.value });
    if (currentMatches.length > 0) {
      renderMatchesTable(currentMatches);
      handleFilter();
    }
  });

  clearIgnoredBtn?.addEventListener("click", clearIgnoredCharges);
  bindMapPermissionsToggle({ checkboxEl: document.getElementById("map-external-toggle"), browserAPI, logDiag });
  browserAPI.runtime?.onMessage?.addListener?.((msg) => {
    if (msg?.type === "SCAN_PROGRESS" && (scanBtn?.disabled || bgPollTimer)) {
      if (msg.message) statusMessageEl.textContent = msg.message;
      if (Array.isArray(msg.verboseLog)) scanLogPanel.setLines(msg.verboseLog);
      else if (msg.line) scanLogPanel.appendLine(msg.line);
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
    if (changes.monarch_token !== undefined) {
      const nextTok = changes.monarch_token.newValue || null;
      if (nextTok !== monarchClient.token) {
        monarchClient.setToken(nextTok);
        if (tokenInput) tokenInput.value = nextTok || "";
        checkSessions().catch(e => logDiag("popup.storage.monarch", e));
      }
    }
    if (changes.retailer_account_emails || changes.retailer_last_scan_counts) {
      hydrateRetailerChecksFromStorage(lastRetailerChecks, browserAPI)
        .then((hydrated) => {
          lastRetailerChecks = hydrated;
          renderRetailerStatusList(hydrated);
        })
        .catch(e => logDiag("popup.storage.retailers", e));
    }
    if (changes.kill_goldi !== undefined && killGoldiToggle) {
      killGoldiToggle.checked = Boolean(changes.kill_goldi.newValue);
    }
    const syncResult = syncFormControlsFromStorageChanges(changes, {
      lookbackSelect,
      toleranceSelect,
      toleranceDaysSelect,
      splitModeSelect,
      autoSyncToggle,
      customTagSelect,
      connectorCheckboxes: document.querySelectorAll("#retailer-status-list .connector-toggle-input"),
    });
    syncCheckAllToggle();
    if (syncResult?.connectorsChanged) {
      checkSessions().catch(e => logDiag("popup.storage.connectors", e));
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
      const idx = parseInt(target.dataset.index, 10);
      if (currentMatches[idx]) currentMatches[idx].checked = target.checked;
      updateApplyButton();
      return;
    }
    if (target.matches("select.category-select")) {
      const idx = parseInt(target.dataset.matchIndex, 10);
      const match = currentMatches[idx];
      if (!match) return;
      match.selectedCategoryId = target.value;
      match.selectedCategoryName = target.value ? (target.options[target.selectedIndex]?.text || "") : "";
      if (match.selectedCategoryName) {
        persistLearnedCategoryOverride(match, match.selectedCategoryName);
      }
      return;
    }
    if (target.matches("select.item-category-select")) {
      const matchIdx = parseInt(target.dataset.matchIndex, 10);
      const iIdx = parseInt(target.dataset.itemIndex, 10);
      const match = currentMatches[matchIdx];
      if (!match) return;
      if (!Array.isArray(match.itemCategories)) match.itemCategories = [];
      match.itemCategories[iIdx] = target.value;
      const chosenName = target.value ? (target.options[target.selectedIndex]?.text || "") : "";
      if (chosenName) persistLearnedItemCategoryOverride(match.order.items[iIdx], chosenName);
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
    const killGoldi = Boolean(e.target.checked);
    await browserAPI.storage.local.set({ kill_goldi: killGoldi });
    await broadcastMonarchPrefMessage(browserAPI, {
      type: "MILKWEED_SET_KILL_GOLDI",
      killGoldi,
    }).catch((err) => logDiag("popup.killGoldi.broadcast", err));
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

  copyScanLogBtn?.addEventListener("click", async () => {
    const logText = scanLogPanel.getCopyText() || statusMessageEl?.textContent?.trim() || "";
    await copyTextWithFeedback(copyScanLogBtn, logText, "Copy text");
    scanLogPanel.announceCopy(Boolean(logText));
  });

  bindRetailerListControls({
    checkAllEl: connectorsCheckAllEl,
    listEl: retailerStatusListEl,
    feedbackEl: retailersFeedbackEl,
    statusEl: statusMessageEl,
    registry,
    browserAPI,
    isSafari: IS_SAFARI,
    getChecks: () => lastRetailerChecks,
    onUpdated: async () => {
      await checkSessions();
      await refreshPinBadgeCount({ force: true });
    },
  });
}

async function runVerbosePopupScan(lookback, tolerance, toleranceDays, onProgress, verboseLog = [], { forceRefresh = false } = {}) {
  popupScanAbort = new AbortController();
  const result = await runReconciliationScan({
    registry,
    monarchClient,
    lookbackDays: lookback,
    tolerance,
    toleranceDays,
    forceRefresh,
    learnedRules: learnedCategoryRules,
    onProgress,
    signal: popupScanAbort.signal,
    authedPlatforms: lastRetailerChecks.filter(c => c.authenticated).map(c => c.id),
    onUntaggedCount: count => {
      renderPinBadgeBar(count, lookback);
      browserAPI.runtime
        .sendMessage?.({ type: "UPDATE_BADGE", count, lookbackDays: lookback })
        ?.catch?.(e => logDiag("popup.scan.updateBadge", e));
    },
  });
  popupScanAbort = null;

  const state = { ...result.state, verboseLog: [...verboseLog] };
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
  manualMatch.checked = true;
  currentMatches = [manualMatch, ...currentMatches];
  currentOrphanCharges = currentOrphanCharges.filter(item => String(item.id) !== String(ch.id));
  currentUnmatchedReceipts = currentUnmatchedReceipts.filter(r => String(r.orderId) !== String(receipt.orderId));

  renderMatchesTable(currentMatches);
  handleFilter();
  tableContainerEl.hidden = false;
  filterBarEl.hidden = false;
  exportCsvBtn.hidden = false;
  if (printLedgerBtn) printLedgerBtn.hidden = false;
  renderOrphanCharges(currentOrphanCharges, Boolean(unmatchedDrawerEl?.open));
  updateApplyButton();
  setStatusBanner(`Linked #${receipt.orderId} to $${tx.absAmount.toFixed(2)} charge.`);

  // Persist manual link into cached scan state so reopening the popup retains it
  browserAPI.storage?.local
    ?.get?.("last_scan_state")
    ?.then?.((cached) => {
      if (!cached?.last_scan_state) return;
      const prev = cached.last_scan_state;
      return browserAPI.storage.local.set({
        last_scan_state: {
          ...prev,
          matches: [manualMatch, ...(prev.matches || [])],
          orphanCharges: currentOrphanCharges,
          unmatchedReceipts: currentUnmatchedReceipts,
        },
      });
    })
    ?.catch?.(e => logDiag("popup.manualLink.persist", e));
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
      matchBtn.setAttribute("aria-expanded", "false");
      matchBtn.setAttribute("aria-controls", `manual-picker-${idx}`);
      matchBtn.title = "Pair this charge with a loaded receipt";
      matchBtn.textContent = "Match…";
      matchBtn.addEventListener("click", () => {
        if (!pickerDiv.hidden) {
          pickerDiv.hidden = true;
          matchBtn.setAttribute("aria-expanded", "false");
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
        matchBtn.setAttribute("aria-expanded", "true");
        selectEl.focus?.();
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
    if (printLedgerBtn) printLedgerBtn.hidden = false;
  } else {
    tableContainerEl.hidden = true;
    filterBarEl.hidden = true;
    exportCsvBtn.hidden = true;
    if (printLedgerBtn) printLedgerBtn.hidden = true;
  }

  renderOrphanCharges(orphanCharges, exactMatches.length === 0 && nearMatches.length === 0);
  updateApplyButton();
}

async function handleScan({ forceRefresh = false } = {}) {
  if (scanBtn.disabled) return;
  // Ensure newly added shop.com origin permission can be granted synchronously on Scan click if needed
  const shopCheckbox = document.getElementById("connector-shop_app");
  const shopPermPromise = shopCheckbox?.checked ? registry.get("shop_app")?.requestPermissions?.() : null;
  stopBgPoll();
  const runId = ++activeScanRunId;
  scanBtn.disabled = true;
  if (forceScanBtn) forceScanBtn.disabled = true;
  scanBtn.textContent = "Scanning...";
  if (cancelScanBtn) cancelScanBtn.hidden = false;
  setStatusBanner(forceRefresh ? "Starting fresh scan (bypassing cache)..." : "Starting receipt scan...");
  setVerboseHistoryOpen(false);
  tableContainerEl.hidden = true;
  filterBarEl.hidden = true;
  exportCsvBtn.hidden = true;
  if (printLedgerBtn) printLedgerBtn.hidden = true;
  if (unmatchedDrawerEl) unmatchedDrawerEl.hidden = true;
  lastScanState = null;
  renderQuickActionBar(null, []);
  matchesTbody.replaceChildren();
  currentMatches = [];

  const verboseLog = [];
  scanLogPanel.clear();
  const t0 = performance.now();
  const appendLog = (msg) => {
    if (runId !== activeScanRunId) return;
    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    const line = `[${elapsed}s] ${msg}`;
    verboseLog.push(line);
    statusMessageEl.textContent = msg;
    scanLogPanel.setLines(verboseLog);
  };

  let handedOffToBgPoll = false;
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
    const toleranceDays = toleranceDaysSelect ? parseInt(toleranceDaysSelect.value, 10) : 14;
    const lookbackLabel = lookbackSelect.options[lookbackSelect.selectedIndex]?.text || `${lookback}d`;
    const tolLabel = toleranceSelect.options[toleranceSelect.selectedIndex]?.text || `±$${tolerance.toFixed(2)}`;
    appendLog(`Scan started (lookback: ${lookbackLabel}, tolerance: ${tolLabel}, days: ±${toleranceDays}d).`);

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
          scanLogPanel.setLines(poll.verboseLog);
        }
      } catch (e) { logDiag("popup:1191", e); }
    }, 1000);

    try {
      bgRes = await browserAPI.runtime.sendMessage?.({
        type: "RUN_SCAN",
        lookbackDays: lookback,
        tolerance,
        toleranceDays,
        forceRefresh,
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
      if (Array.isArray(state.verboseLog)) {
        scanLogPanel.setLines(state.verboseLog);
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
      // Before falling back to an in-popup scan, check whether the background worker already
      // started the scan (e.g. MV3 message channel closed on a long scan) to avoid double scans.
      let alreadyRunningInBg = false;
      try {
        const bgCheck = await browserAPI.runtime.sendMessage?.({ type: "GET_SCAN_STATUS" });
        if (bgCheck?.inProgress) {
          alreadyRunningInBg = true;
        }
      } catch (e) {
        logDiag("popup.scan.checkBgStatus", e);
      }
      if (alreadyRunningInBg) {
        handedOffToBgPoll = true;
        await restoreCachedScanIfFresh();
        return;
      }

      const fallbackResult = await runVerbosePopupScan(lookback, tolerance, toleranceDays, appendLog, verboseLog, { forceRefresh });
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
    if (runId === activeScanRunId && !handedOffToBgPoll) {
      scanBtn.disabled = false;
      if (forceScanBtn) forceScanBtn.disabled = false;
      scanBtn.textContent = "Scan receipts";
      if (cancelScanBtn) cancelScanBtn.hidden = true;
      updateApplyButton();
      const hydrated = await hydrateRetailerChecksFromStorage(lastRetailerChecks, browserAPI);
      lastRetailerChecks = hydrated;
      renderRetailerStatusList(hydrated);
      await refreshDebugPanel();
    }
  }
}

async function persistLearnedCategoryOverride(match, categoryName) {
  if (!categoryName || !match?.order) return;
  try {
    if (match.order.items.length === 1) {
      const titleKey = (match.order.items[0].name || match.order.items[0].title || "").trim().toLowerCase();
      if (titleKey.length >= 4) learnedCategoryRules[titleKey] = categoryName;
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
    sortBy: document.getElementById("sort-matches")?.value || "default",
  });
}

function handleFilter() {
  hideReasonTooltip();
  const query = searchInput.value.toLowerCase().trim();
  const rf = getActiveReviewFilter();
  let visibleCount = 0;
  matchesTbody.querySelectorAll("tr[data-search]").forEach(row => {
    const matches = (query === "" || (row.dataset.search || "").includes(query)) && (rf === "all" || row.dataset.reviewState === rf);
    row.hidden = !matches;
    if (matches) visibleCount += 1;
    const drawer = document.getElementById(`drawer-${row.dataset.index}`);
    if (drawer && !matches) {
      drawer.hidden = true;
      row.querySelectorAll(".row-expand-btn").forEach((btn) => {
        btn.setAttribute("aria-expanded", "false");
        btn.querySelector(".chevron-toggle")?.classList?.remove("expanded");
      });
    }
  });
  syncFilterEmptyRow(matchesTbody, visibleCount, currentMatches.length, () => {
    searchInput.value = "";
    document.querySelector('#review-bar [data-review-filter="all"]')?.click?.();
    handleFilter();
  });
  updateApplyButton();
}

function updateApplyButton() {
  if (tableContainerEl?.hidden) {
    applyBtn.textContent = "Apply matches (0)";
    applyBtn.disabled = true;
    return;
  }
  const selected = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:checked:not(:disabled)");
  applyBtn.textContent = `Apply matches (${selected.length})`;
  applyBtn.disabled = selected.length === 0;
  syncReviewFilterBar(matchesTbody);
}

function buildSyncActionContext() {
  return {
    browserAPI,
    monarchClient,
    getCurrentMatches: () => currentMatches,
    getAvailableCategories: () => availableCategories,
    getLearnedCategoryRules: () => learnedCategoryRules,
    elements: {
      tableContainerEl,
      filterBarEl,
      matchesTbody,
      applyBtn,
      scanBtn,
      exportCsvBtn,
      undoBtn,
      customTagSelect,
      splitModeSelect,
      statusMessageEl,
    },
    callbacks: {
      clearStatusAction,
      setStatusBanner,
      showMonarchRecoveryBanner,
      checkUndoState,
      refreshPinBadgeCount,
      updateApplyButton,
      clearCurrentMatches: () => {
        currentMatches = [];
      },
      retryApply: (opts) => handleApply(opts),
      retryUndo: (opts) => handleUndo(opts),
    },
  };
}

async function handleApply(opts = {}) {
  return executeApplyMatches(buildSyncActionContext(), opts);
}

async function handleUndo(opts = {}) {
  return executeUndoLastSync(buildSyncActionContext(), opts);
}
