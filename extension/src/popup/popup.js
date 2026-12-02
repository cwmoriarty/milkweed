/**
 * Popup Controller for Milkweed Extension.
 * Handles multi-retailer authentication, background-resilient order matching,
 * itemized splitting, learned category rules, search filtering, undo history, and audit export.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient, mergeReceiptNoteWithExisting } from "../clients/monarchClient.js";
import { MatchResult, NormalizedReceipt, Transaction, TransactionUpdate, MatchTier } from "../engine/models.js";
import {
  matchDirect,
  matchSplitShipments,
  matchDeliveryTips,
  matchRefunds,
  findClosestCandidates,
  findMatchingCategory,
  buildSplitsForOrder,
  formatReceiptNote,
  inferItemCategory,
} from "../engine/matcher.js";
import { computeQuickActionStores } from "../utils/quickActions.js";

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
const statusMessageBtn = document.getElementById("status-message");
const statusMessageEl = document.getElementById("status-message-text") || statusMessageBtn;
const statusHistoryChevronEl = document.getElementById("status-history-chevron");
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
  costco: "https://www.costco.com/OrderStatusCmd",
};

let lastRetailerChecks = [];
let lastScanState = null;
let currentView = "main";

async function copyTextWithFeedback(btn, text, defaultLabel) {
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(text || "");
    btn.textContent = "Copied!";
    setTimeout(() => { btn.textContent = defaultLabel; }, 1800);
  } catch (_) {
    btn.textContent = "Select & copy below";
  }
}

async function refreshDebugPanel() {
  const enabled = debugModeToggle ? debugModeToggle.checked : true;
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
    ]);
    const monarchReport = {
      version: "2.2.2",
      hasStoredToken: Boolean(data.monarch_token),
      storedTokenLen: data.monarch_token ? String(data.monarch_token).length : 0,
      contentScriptDiag: data.monarch_sync_diag || "NOT_INJECTED_YET",
      clientDetectDiag: data.monarch_client_diag || null,
      lastGqlErrorDiag: data.monarch_gql_diag || null,
    };
    const retailerReport = {
      version: "2.2.2",
      enabledConnectors: Array.isArray(data.enabled_connectors) ? data.enabled_connectors : ["amazon"],
      connectorChecks: lastRetailerChecks,
      amazonDiag: data.amazon_diag || null,
      shopAppDiag: data.shop_app_diag || null,
    };
    const fullReport = {
      version: "2.2.2",
      ua: navigator.userAgent,
      monarch: monarchReport,
      retailers: retailerReport,
    };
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
let bgPollTimer = null;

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
  } catch (_) {}

  refreshPinBadgeCount();
  statusMessageEl.textContent = summaryLabel
    ? `Ignored ${summaryLabel}. Restore anytime in Settings.`
    : "Charge ignored. Restore anytime in Settings.";
}

async function clearIgnoredCharges() {
  ignoredTxIds = [];
  await browserAPI.storage.local.set({ ignored_tx_ids: [] });
  refreshIgnoredSummary();
  await refreshPinBadgeCount();
  statusMessageEl.textContent = "Restored all ignored charges. Re-scan to include them.";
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
    quickActionBarEl.innerHTML = "";
    return;
  }

  const buttonsHtml = stores
    .map(s => {
      const safe = safeHttpUrl(s.url);
      if (!safe) return "";
      return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-xs">Open ${escapeHtml(s.label)} ↗</a>`;
    })
    .filter(Boolean)
    .join("");

  if (!buttonsHtml) {
    quickActionBarEl.hidden = true;
    quickActionBarEl.innerHTML = "";
    return;
  }

  quickActionBarEl.innerHTML = `<span>Sign in or open a tab so Safari can read receipts:</span> ${buttonsHtml}`;
  quickActionBarEl.hidden = false;
}

async function handleCancelScan() {
  activeScanRunId += 1;
  stopBgPoll();

  try {
    await browserAPI.runtime.sendMessage?.({ type: "CANCEL_SCAN" });
  } catch (_) {}
  try {
    await browserAPI.storage.local.remove?.("last_scan_state");
  } catch (_) {}

  scanBtn.disabled = false;
  scanBtn.textContent = "Scan receipts";
  if (cancelScanBtn) cancelScanBtn.hidden = true;
  statusMessageEl.textContent = "Scan cancelled. Click Scan receipts to start a new scan.";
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

async function refreshPinBadgeCount() {
  try {
    const res = await browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE" });
    if (res && typeof res.count === "number") {
      renderPinBadgeBar(res.count, parseInt(lookbackSelect.value, 10));
    }
  } catch (_) {}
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
  }
}

function renderRetailerStatusList(checks = []) {
  if (!retailerStatusListEl) return;
  if (!Array.isArray(checks) || checks.length === 0) {
    retailerStatusListEl.innerHTML = "";
    return;
  }
  retailerStatusListEl.innerHTML = checks
    .map(item => {
      const dotClass = item.authenticated ? "dot-ready" : "dot-warning";
      const statusText = item.authenticated ? "Connected" : (item.reason || "Sign in required");
      const openUrl = safeHttpUrl(RETAILER_SIGNIN_URLS[item.id]);
      const linkHtml = openUrl
        ? `<a href="${escapeHtml(openUrl)}" target="_blank" rel="noopener noreferrer" class="inline-ext-link">Open ↗</a>`
        : "";
      return `
        <div class="retailer-status-row">
          <span class="retailer-status-name">${escapeHtml(item.displayName)} <span class="status-dot ${dotClass}"></span></span>
          <span class="retailer-status-meta">${escapeHtml(statusText)} ${linkHtml}</span>
        </div>
      `;
    })
    .join("");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(url) {
  if (!url) return "";
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch (_) {
    return "";
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  // Attach event listeners synchronously FIRST so the very first click on Scan or Settings always fires!
  setupEventListeners();
  settingsInitPromise = initSettings();
  await settingsInitPromise;
  await checkUndoState();
  await restoreCachedScanIfFresh();
  await checkSessions();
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
    debugModeToggle.checked = data.debug_mode !== undefined ? Boolean(data.debug_mode) : true;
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

  const verifiedIds = [];
  for (const id of storedIds) {
    const connector = registry.get(id);
    if (!connector) continue;
    if (id === "amazon" || (await connector.hasPermissions())) {
      verifiedIds.push(id);
    }
  }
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
  if (!monarchAuthed) {
    try {
      const cats = await monarchClient.loadCategoriesList();
      if (Array.isArray(cats) && cats.length > 0) {
        monarchAuthed = true;
      }
    } catch (_) {}
  }

  if (monarchAuthed) {
    monarchStatusEl.innerHTML = `Monarch <span class="status-dot dot-ready"></span>`;
    monarchStatusEl.title = "Monarch connected — click for auth & debug";
    if (monarchAuthSummaryEl) {
      monarchAuthSummaryEl.textContent = monarchClient.token
        ? "Connected to Monarch Money via detected API token."
        : "Connected to Monarch Money via active browser session.";
    }
    await loadMetadata();
    refreshPinBadgeCount();
  } else {
    monarchStatusEl.innerHTML = `Monarch <span class="status-dot dot-alert"></span>`;
    monarchStatusEl.title = "Monarch not connected — click to configure auth or view debug";
    if (monarchAuthSummaryEl) {
      monarchAuthSummaryEl.textContent =
        "Not connected. Open or refresh app.monarch.com (in Safari, allow Milkweed on app.monarch.com under Safari → Settings → Extensions), or paste your token below.";
    }
  }

  // 2. Retailer Sessions
  try {
    const activeConnectors = await registry.getActiveConnectors();
    const checks = await Promise.all(
      activeConnectors.map(async (c) => {
        const res = await c.checkAuthStatus();
        return {
          id: c.id,
          displayName: c.displayName,
          authenticated: Boolean(res?.authenticated),
          reason: res?.reason || null,
        };
      })
    );
    lastRetailerChecks = checks;
    renderRetailerStatusList(checks);
    renderQuickActionBar(lastScanState, currentOrphanCharges);
    const authedCount = checks.filter(c => c.authenticated).length;

    if (authedCount > 0) {
      retailersStatusEl.innerHTML = `Retailers (${authedCount}) <span class="status-dot dot-ready"></span>`;
      retailersStatusEl.title = `${authedCount} of ${activeConnectors.length} active retail sources authenticated — click to configure`;
    } else {
      retailersStatusEl.innerHTML = `Retailers (0) <span class="status-dot dot-warning"></span>`;
      retailersStatusEl.title = "No retail sessions currently logged in — click to configure";
    }
  } catch (_) {
    retailersStatusEl.innerHTML = `Retailers (0) <span class="status-dot dot-neutral"></span>`;
  }

  await refreshDebugPanel();
}

async function loadMetadata() {
  try {
    availableCategories = await monarchClient.loadCategoriesList();
    availableTags = await monarchClient.loadHouseholdTags();

    const data = await browserAPI.storage.local.get("custom_tag");
    customTagSelect.innerHTML = '<option value="">None</option>';
    availableTags.forEach(tag => {
      const opt = document.createElement("option");
      opt.value = tag.name;
      opt.textContent = tag.name;
      if (data.custom_tag && data.custom_tag === tag.name) {
        opt.selected = true;
      }
      customTagSelect.appendChild(opt);
    });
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
      } catch (_) {}

      const ageMs = state.startedAt ? Date.now() - state.startedAt : Infinity;
      const isActuallyRunning = Boolean(bgStatus?.inProgress) && ageMs < 3 * 60 * 1000;

      if (!isActuallyRunning) {
        // Clear orphaned/stale inProgress state left behind by a suspended worker or reload
        try {
          await browserAPI.storage.local.remove?.("last_scan_state");
        } catch (_) {}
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
      if (typeof state.untaggedTxCount === "number") {
        renderPinBadgeBar(state.untaggedTxCount, state.lookbackDays || parseInt(lookbackSelect.value, 10));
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
      }
    }
  } catch (_) {}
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
  const data = await browserAPI.storage.local.get("last_sync_backup");
  if (data.last_sync_backup && data.last_sync_backup.items?.length > 0) {
    const ageHours = (Date.now() - data.last_sync_backup.timestamp) / (1000 * 60 * 60);
    if (ageHours < 24) {
      undoBtn.textContent = `Undo last sync (${data.last_sync_backup.items.length} items)`;
      undoBtn.hidden = false;
      if (appFooterEl) appFooterEl.hidden = false;
      return;
    }
  }
  undoBtn.hidden = true;
  if (appFooterEl) appFooterEl.hidden = true;
}

function setupEventListeners() {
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

  scanBtn.addEventListener("click", handleScan);
  cancelScanBtn?.addEventListener("click", handleCancelScan);
  statusMessageBtn?.addEventListener("click", () => {
    const isCurrentlyOpen = scanVerboseWrapEl ? !scanVerboseWrapEl.hidden : false;
    setVerboseHistoryOpen(!isCurrentlyOpen);
  });
  applyBtn.addEventListener("click", handleApply);
  exportCsvBtn.addEventListener("click", handleExportCsv);
  undoBtn.addEventListener("click", handleUndo);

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

  autoSyncToggle?.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ auto_sync_tier1: Boolean(e.target.checked) });
  });

  debugModeToggle?.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ debug_mode: Boolean(e.target.checked) });
    await refreshDebugPanel();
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
              statusMessageEl.textContent = `Host permission for ${connector.displayName} was declined (in Safari, check Safari → Settings → Websites → Extensions).`;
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
  const [receipts, basePatterns] = await Promise.all([
    registry.fetchAllReceipts({ lookbackDays: lookback, onProgress }),
    registry.getActiveMerchantPatterns(),
  ]);

  const discoveredMerchants = receipts
    .map(r => (r.merchantName || "").toLowerCase().trim())
    .filter(Boolean);
  const patterns = Array.from(new Set([...basePatterns, ...discoveredMerchants]));

  const transactions = await monarchClient.fetchUntaggedRetailTransactions({
    daysBack: lookback,
    merchantPatterns: patterns,
    onProgress,
  });
  onProgress?.(`Monarch: ${transactions.length} untagged retail charge(s) match active merchant patterns.`);

  renderPinBadgeBar(transactions.length, lookback);
  browserAPI.runtime.sendMessage?.({
    type: "UPDATE_BADGE",
    count: transactions.length,
    lookbackDays: lookback,
  });

  onProgress?.("Matcher: running Tier 1–4 reconciliation + closest near-match analysis...");
  const tier1 = matchDirect(receipts, transactions, tolerance, 14, learnedCategoryRules);
  const tier2 = matchSplitShipments(receipts, transactions, tier1.matchedOrderIds, tier1.matchedTxIds, tolerance, 28, learnedCategoryRules);
  const tierTip = matchDeliveryTips(receipts, transactions, tier2.matchedOrderIds, tier2.matchedTxIds, tolerance, tier1.tipConsumedOrderIds, learnedCategoryRules);
  const tierRefund = matchRefunds(receipts, transactions, tierTip.matchedOrderIds, tierTip.matchedTxIds, tolerance, learnedCategoryRules);

  const matches = [...tier1.matches, ...tier2.matches, ...tierTip.matches, ...tierRefund.matches];
  const closest = findClosestCandidates(
    receipts,
    transactions,
    tierRefund.matchedOrderIds,
    tierRefund.matchedTxIds,
    learnedCategoryRules,
    50
  );
  const unmatchedReceipts = receipts
    .filter(r => !tierRefund.matchedOrderIds.has(r.orderId))
    .slice(0, 150);
  onProgress?.(
    `Result: ${tier1.matches.length} direct, ${tier2.matches.length} split, ${tierTip.matches.length} tip, ${tierRefund.matches.length} refund, ${closest.nearMatches.length} near-match, ${closest.orphanCharges.length} unmatched.`
  );

  const stripRaw = (k, v) => (k === "rawData" || k === "rawHtml" || k === "raw" ? undefined : v);
  const state = {
    inProgress: false,
    timestamp: Date.now(),
    lookbackDays: lookback,
    receiptCount: receipts.length,
    untaggedTxCount: transactions.length,
    counts: {
      direct: tier1.matches.length,
      split: tier2.matches.length,
      tip: tierTip.matches.length,
      refund: tierRefund.matches.length,
      near: closest.nearMatches.length,
      orphan: closest.orphanCharges.length,
    },
    verboseLog: verboseLog.slice(-60),
    matches: JSON.parse(JSON.stringify(matches, stripRaw)),
    nearMatches: JSON.parse(JSON.stringify(closest.nearMatches, stripRaw)),
    orphanCharges: closest.orphanCharges,
    unmatchedReceipts: JSON.parse(JSON.stringify(unmatchedReceipts, stripRaw)),
  };
  try {
    const serialized = JSON.stringify(state);
    const toStore =
      serialized.length > 1_500_000
        ? { ...state, matches: [], nearMatches: [], unmatchedReceipts: [], cacheTruncated: true }
        : state;
    await browserAPI.storage.local.remove?.("last_scan_state").catch?.(() => {});
    await browserAPI.storage.local.set({ last_scan_state: toStore });
  } catch (cacheErr) {
    try {
      await browserAPI.storage.local.remove?.("last_scan_state");
    } catch (_) {}
    console.warn("Milkweed: skipped persisting scan cache due to storage quota:", cacheErr?.message || cacheErr);
  }
  return {
    state,
    matches,
    nearMatches: closest.nearMatches,
    orphanCharges: closest.orphanCharges,
    unmatchedReceipts,
  };
}

function linkOrphanChargeToReceipt(ch, receipt) {
  if (!ch || !receipt) return;
  const tx = new Transaction({
    id: ch.id,
    date: ch.date,
    amount: ch.amount,
    merchant: ch.merchant || "Retail",
    description: ch.description || "",
    accountName: ch.accountName || "",
    categoryId: ch.categoryId || "",
    notes: ch.notes || "",
    tags: Array.isArray(ch.tags) ? ch.tags : [],
    hasSplitTransactions: Boolean(ch.hasSplitTransactions),
  });

  const category =
    receipt.items?.length > 0
      ? inferItemCategory(receipt.items[0], learnedCategoryRules)
      : "Shopping";
  const note = tx.isCredit
    ? `Refund / Return: ${receipt.merchantName || "Retail"} Order #${receipt.orderId} - $${tx.absAmount.toFixed(2)}${receipt.orderUrl ? `\n\n${receipt.orderUrl}` : ""}`
    : formatReceiptNote(receipt);
  const absDelta = Math.abs(tx.absAmount - Number(receipt.netChargedAmount ?? receipt.totalAmount ?? tx.absAmount));

  const manualMatch = new MatchResult({
    order: receipt,
    transactions: [tx],
    tier: MatchTier.MANUAL_MATCH,
    delta: absDelta,
    notes: note,
    categoryId: category,
    reason: "Manually linked",
    updates: [
      new TransactionUpdate({
        transactionId: tx.id,
        categoryId: category,
        notes: note,
        tagIds: ["Retail Sync", "Manual Match"],
      }),
    ],
  });

  currentMatches = [manualMatch, ...currentMatches];
  currentOrphanCharges = currentOrphanCharges.filter(item => String(item.id) !== String(ch.id));
  currentUnmatchedReceipts = currentUnmatchedReceipts.filter(r => String(r.orderId) !== String(receipt.orderId));

  renderMatchesTable(currentMatches);
  tableContainerEl.hidden = false;
  filterBarEl.hidden = false;
  exportCsvBtn.hidden = false;
  renderOrphanCharges(currentOrphanCharges, Boolean(unmatchedDrawerEl?.open));
  updateApplyButton();
  statusMessageEl.textContent = `Linked #${receipt.orderId} to $${tx.absAmount.toFixed(2)} charge — click Apply matches to sync.`;
}

function renderOrphanCharges(orphanCharges = [], expandByDefault = false) {
  if (!unmatchedDrawerEl || !unmatchedSummaryEl || !unmatchedListEl) return;
  currentOrphanCharges = Array.isArray(orphanCharges) ? orphanCharges : [];
  if (currentOrphanCharges.length === 0) {
    unmatchedDrawerEl.hidden = true;
    unmatchedListEl.innerHTML = "";
    return;
  }

  const canManualMatch = currentUnmatchedReceipts.length > 0;
  const authedIds = new Set(lastRetailerChecks.filter(c => c.authenticated).map(c => c.id));
  unmatchedSummaryEl.textContent = `Unmatched bank charges to check (${currentOrphanCharges.length})`;
  unmatchedListEl.innerHTML = currentOrphanCharges
    .map((ch, idx) => {
      const sign = ch.isCredit ? "+" : "-";
      const amt = `${sign}$${Number(ch.absAmount || 0).toFixed(2)}`;
      const acctSuffix = ch.accountName ? ` · ${escapeHtml(ch.accountName)}` : "";
      const monarchHref = safeHttpUrl(ch.monarchUrl);
      const storeHref = safeHttpUrl(ch.storeUrl);
      const monarchLink = monarchHref
        ? `<a href="${escapeHtml(monarchHref)}" target="_blank" rel="noopener noreferrer" class="inline-ext-link">Monarch ↗</a>`
        : "";
      const storeLink = storeHref
        ? `<a href="${escapeHtml(storeHref)}" target="_blank" rel="noopener noreferrer" class="inline-ext-link">${escapeHtml(ch.storeLabel || "Store")} ↗</a>`
        : "";
      const matchBtnHtml = canManualMatch
        ? `<button type="button" class="btn-inline-action" data-toggle-manual="${idx}" title="Pair this charge with a loaded receipt">Match…</button>`
        : "";
      const ignoreBtnHtml = `<button type="button" class="btn-inline-action" data-ignore-idx="${idx}" title="Hide this charge from scans and toolbar badge">Ignore</button>`;

      let displayReason = ch.reason || "No receipt within tolerance";
      if (ch.platform && authedIds.has(ch.platform) && /sign in to/i.test(displayReason)) {
        displayReason = "No matching receipt found in lookback window";
      }

      return `
        <div class="unmatched-item" data-orphan-idx="${idx}">
          <div class="unmatched-item-top">
            <div class="unmatched-meta">
              <span class="unmatched-title">${escapeHtml(amt)} · ${escapeHtml(ch.date)} · ${escapeHtml(ch.merchant)}${acctSuffix}</span>
              <span class="unmatched-sub">${escapeHtml(displayReason)}</span>
            </div>
            <div class="unmatched-links">
              ${matchBtnHtml}
              ${ignoreBtnHtml}
              ${storeLink}
              ${monarchLink}
            </div>
          </div>
          <div id="manual-picker-${idx}" class="manual-match-box" hidden></div>
        </div>
      `;
    })
    .join("");

  unmatchedListEl.querySelectorAll("[data-ignore-idx]").forEach(btn => {
    btn.addEventListener("click", () => {
      const idx = parseInt(btn.dataset.ignoreIdx, 10);
      const ch = currentOrphanCharges[idx];
      if (!ch) return;
      ignoreOrphanCharge(ch.id, `$${Number(ch.absAmount || 0).toFixed(2)} · ${ch.merchant}`);
    });
  });

  unmatchedListEl.querySelectorAll("[data-toggle-manual]").forEach(btn => {
    btn.addEventListener("click", () => {
      const idx = parseInt(btn.dataset.toggleManual, 10);
      const ch = currentOrphanCharges[idx];
      const pickerEl = document.getElementById(`manual-picker-${idx}`);
      if (!ch || !pickerEl) return;

      if (!pickerEl.hidden) {
        pickerEl.hidden = true;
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

      const optionsHtml = sortedReceipts
        .map((r, rIdx) => {
          const rDate = r.orderDate ? r.orderDate.toISOString().split("T")[0] : "";
          const rAmt = Number(r.netChargedAmount ?? r.totalAmount ?? 0).toFixed(2);
          const firstItem = (r.items?.[0]?.name || r.items?.[0]?.title || "Order").slice(0, 32);
          return `<option value="${rIdx}">${escapeHtml(r.merchantName)} #${escapeHtml(r.orderId)} · ${escapeHtml(rDate)} · $${rAmt} (${escapeHtml(firstItem)})</option>`;
        })
        .join("");

      pickerEl.innerHTML = `
        <select class="manual-receipt-select" aria-label="Select receipt to link">${optionsHtml}</select>
        <button type="button" class="btn btn-accent btn-xs">Link</button>
      `;
      pickerEl.hidden = false;

      const selectEl = pickerEl.querySelector("select");
      const linkBtn = pickerEl.querySelector("button");
      linkBtn?.addEventListener("click", () => {
        const chosen = sortedReceipts[parseInt(selectEl.value, 10)];
        if (chosen) {
          linkOrphanChargeToReceipt(ch, chosen);
        }
      });
    });
  });

  unmatchedDrawerEl.hidden = false;
  unmatchedDrawerEl.open = Boolean(expandByDefault);
}

function presentScanOutcome(state, exactMatches = [], nearMatches = [], orphanCharges = [], unmatchedReceipts = null) {
  lastScanState = state || null;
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
  statusMessageEl.textContent = "Starting receipt scan...";
  setVerboseHistoryOpen(false);
  tableContainerEl.hidden = true;
  filterBarEl.hidden = true;
  exportCsvBtn.hidden = true;
  if (unmatchedDrawerEl) unmatchedDrawerEl.hidden = true;
  lastScanState = null;
  renderQuickActionBar(null, []);
  matchesTbody.innerHTML = "";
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
      } catch (_) {}
    }, 800);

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
      throw new Error(bgRes.error);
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
    if (runId !== activeScanRunId) return;
    appendLog(`ERROR: ${err?.message || String(err)}`);
    statusMessageEl.textContent = `Reconciliation error: ${err.message}`;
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
  } catch (_) {}
}

async function persistLearnedItemCategoryOverride(item, categoryName) {
  if (!categoryName || !item) return;
  try {
    const titleKey = (item.name || item.title || "").trim().toLowerCase();
    if (titleKey.length >= 4) {
      learnedCategoryRules[titleKey] = categoryName;
      await browserAPI.storage.local.set({ learned_category_rules: learnedCategoryRules });
    }
  } catch (_) {}
}

function renderMatchesTable(matches) {
  matchesTbody.innerHTML = "";
  const isSplitMode = splitModeSelect?.value === "split";

  matches.forEach((match, index) => {
    const isNear = match.tier === "Near Match";
    let tierTagClass = "type-tag";
    if (match.tier === "Split Shipment") tierTagClass = "type-tag split";
    else if (match.tier === "Refund Match" || match.tier === "Delivery Tip" || isNear) tierTagClass = "type-tag refund";
    else if (match.tier === "Manual Match") tierTagClass = "type-tag synced";

    const txDates = match.transactions
      .map(t => (t.date ? t.date.toISOString().split("T")[0] : ""))
      .filter(Boolean)
      .join("<br>");
    const txAmts = match.transactions.map(t => {
      const sign = t.isCredit ? "+" : "-";
      return `${sign}$${t.absAmount.toFixed(2)}`;
    }).join("<br>");
    const firstTxId = match.transactions[0]?.id;
    const monarchCheckLink = firstTxId
      ? `<a href="https://app.monarch.com/transactions?transactionId=${encodeURIComponent(firstTxId)}" target="_blank" rel="noopener noreferrer" class="inline-ext-link" title="Inspect charge in Monarch">Monarch ↗</a>`
      : "";

    // Resolve category selection consistently against loaded Monarch categories
    const fallbackCatId = match.transactions[0]?.categoryId || null;
    const matchedCat = findMatchingCategory(availableCategories, match.categoryId, fallbackCatId);
    if (matchedCat) {
      match.selectedCategoryId = matchedCat.id;
      match.selectedCategoryName = matchedCat.name;
    }

    let categorySelectHtml = `<select class="category-select" data-match-index="${index}" aria-label="Category for order ${escapeHtml(match.order.orderId)}">`;
    if (availableCategories.length > 0) {
      availableCategories.forEach(c => {
        const selected = matchedCat && c.id === matchedCat.id ? "selected" : "";
        categorySelectHtml += `<option value="${escapeHtml(c.id)}" ${selected}>${escapeHtml(c.name)}</option>`;
      });
    } else {
      const catLabel = escapeHtml(match.categoryId || "Shopping");
      categorySelectHtml += `<option value="${catLabel}" selected>${catLabel}</option>`;
    }
    categorySelectHtml += `</select>`;

    const merchantName = match.order.merchantName || "Retail";
    const safeUrl = safeHttpUrl(match.order.orderUrl);
    const orderIdText = `#${escapeHtml(match.order.orderId)}`;
    const orderLinkHtml = safeUrl
      ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="order-link">${orderIdText}</a>`
      : `<span class="order-link">${orderIdText}</span>`;

    // Main Row
    const tr = document.createElement("tr");
    tr.dataset.index = String(index);
    tr.dataset.search = `${merchantName} ${match.order.orderId} ${match.transactions.map(t => t.absAmount).join(" ")} ${match.order.items.map(i => i.name || i.title).join(" ")} ${matchedCat?.name || match.categoryId}`.toLowerCase();

    const checkedAttr = isNear ? "" : "checked";
    const nearDataAttr = isNear ? 'data-near="1"' : 'data-near="0"';
    const nearReasonHtml = isNear && match.reason
      ? `<span class="near-reason">${escapeHtml(match.reason)}</span>`
      : "";

    tr.innerHTML = `
      <td class="th-check">
        <input type="checkbox" class="match-checkbox" data-index="${index}" ${nearDataAttr} ${checkedAttr} aria-label="Select match for order ${escapeHtml(match.order.orderId)}">
      </td>
      <td class="tabular">
        <span class="charge-amount">${txAmts}</span><br>
        <span class="charge-date">${txDates}</span>
        ${monarchCheckLink ? `<br>${monarchCheckLink}` : ""}
      </td>
      <td>
        <span class="chevron-toggle" data-target="drawer-${index}" title="View items">›</span>
        <span class="merchant-badge">${escapeHtml(merchantName)}</span>
        ${orderLinkHtml}<br>
        <span class="items-count" data-target="drawer-${index}">${match.order.items.length} item(s)</span>
        ${nearReasonHtml}
      </td>
      <td id="status-cell-${index}"><span class="${tierTagClass}">${escapeHtml(match.tier)}</span></td>
      <td>${categorySelectHtml}</td>
    `;

    // Line Item Drawer Row (with per-item split preview, category picker, and editable Monarch note)
    const drawerTr = document.createElement("tr");
    drawerTr.id = `drawer-${index}`;
    drawerTr.className = "drawer-row";
    drawerTr.hidden = true;

    const primaryTx = match.transactions[0] || null;
    const canItemSplit =
      isSplitMode &&
      match.order.items.length > 1 &&
      match.transactions.length === 1 &&
      match.tier !== "Split Shipment" &&
      match.tier !== "Delivery Tip" &&
      primaryTx &&
      !primaryTx.hasSplitTransactions;

    if (canItemSplit && !Array.isArray(match.itemCategories)) {
      match.itemCategories = match.order.items.map(it => {
        const inferred = inferItemCategory(it, learnedCategoryRules);
        const found = findMatchingCategory(availableCategories, inferred, match.selectedCategoryId || fallbackCatId);
        return found ? found.id : inferred;
      });
    }

    const previewSplits = canItemSplit
      ? buildSplitsForOrder(
          match.order,
          primaryTx,
          availableCategories,
          match.selectedCategoryId || fallbackCatId,
          learnedCategoryRules,
          match.itemCategories
        )
      : [];

    let itemsHtml = `<div class="items-drawer">`;
    if (match.order.items.length > 0) {
      match.order.items.forEach((item, itemIdx) => {
        const priceVal = item.unitPrice !== null ? item.unitPrice : item.price;
        const priceStr = priceVal !== null ? `$${Number(priceVal).toFixed(2)}` : "";

        let splitRightExtras = "";
        if (canItemSplit) {
          const splitObj = previewSplits[itemIdx];
          const splitAmtStr = splitObj
            ? `${splitObj.amount >= 0 ? "+" : "-"}$${Math.abs(splitObj.amount).toFixed(2)}`
            : "";
          if (splitAmtStr) {
            splitRightExtras += `<span class="item-split-pill" title="Prorated split amount including tax/shipping">Split ${escapeHtml(splitAmtStr)}</span>`;
          }

          const currentItemCat = match.itemCategories?.[itemIdx] || inferItemCategory(item, learnedCategoryRules);
          const matchedItemCat = findMatchingCategory(
            availableCategories,
            currentItemCat,
            match.selectedCategoryId || fallbackCatId
          );
          let itemCatOpts = "";
          if (availableCategories.length > 0) {
            availableCategories.forEach(c => {
              const sel = matchedItemCat && c.id === matchedItemCat.id ? "selected" : "";
              itemCatOpts += `<option value="${escapeHtml(c.id)}" ${sel}>${escapeHtml(c.name)}</option>`;
            });
          } else {
            const lbl = escapeHtml(String(currentItemCat || "Shopping"));
            itemCatOpts = `<option value="${lbl}" selected>${lbl}</option>`;
          }
          splitRightExtras += `<select class="item-category-select" data-item-index="${itemIdx}" aria-label="Split category for ${escapeHtml(item.name || item.title)}">${itemCatOpts}</select>`;
        }

        itemsHtml += `
          <div class="item-line">
            <span class="item-line-title">${escapeHtml(item.quantity)}× ${escapeHtml(item.name || item.title)}</span>
            <span class="item-line-right">
              <span class="item-price">${escapeHtml(priceStr)}</span>
              ${splitRightExtras}
            </span>
          </div>`;
      });
      if (match.order.giftCardAmount) {
        itemsHtml += `
          <div class="item-line">
            <span class="item-line-title">Gift Card / Loyalty Deduction</span>
            <span class="item-price">-$${Number(match.order.giftCardAmount).toFixed(2)}</span>
          </div>`;
      }
    } else {
      const totalStr = match.order.totalAmount != null ? `$${match.order.totalAmount.toFixed(2)}` : "";
      itemsHtml += `<div class="item-line"><span class="item-line-title">${escapeHtml(merchantName)} item</span><span class="item-price">${escapeHtml(totalStr)}</span></div>`;
    }

    const baseReceiptNote = match.updates?.[0]?.notes || match.notes || "";
    const defaultMergedNote =
      match.transactions.length === 1 && primaryTx?.notes
        ? mergeReceiptNoteWithExisting(primaryTx.notes, baseReceiptNote)
        : baseReceiptNote;
    const notePreviewValue = match.customNotes !== null ? match.customNotes : defaultMergedNote;

    itemsHtml += `
      <div class="drawer-note-section">
        <label class="drawer-note-label" for="note-input-${index}">Monarch note (editable — preserves existing notes):</label>
        <textarea id="note-input-${index}" class="drawer-note-input" rows="3">${escapeHtml(notePreviewValue)}</textarea>
      </div>
    `;
    itemsHtml += `</div>`;
    drawerTr.innerHTML = `<td colspan="5" style="padding:0;">${itemsHtml}</td>`;

    // Event listeners
    tr.querySelector("input.match-checkbox").addEventListener("change", updateApplyButton);

    tr.querySelector("select.category-select").addEventListener("change", (e) => {
      match.selectedCategoryId = e.target.value;
      match.selectedCategoryName = e.target.options[e.target.selectedIndex].text;
      persistLearnedCategoryOverride(match, match.selectedCategoryName);
    });

    drawerTr.querySelectorAll("select.item-category-select").forEach(sel => {
      sel.addEventListener("change", (e) => {
        const iIdx = parseInt(sel.dataset.itemIndex, 10);
        if (!Array.isArray(match.itemCategories)) match.itemCategories = [];
        match.itemCategories[iIdx] = e.target.value;
        const chosenName = e.target.options[e.target.selectedIndex]?.text || "";
        persistLearnedItemCategoryOverride(match.order.items[iIdx], chosenName);
      });
    });

    const noteTextarea = drawerTr.querySelector("textarea.drawer-note-input");
    noteTextarea?.addEventListener("input", (e) => {
      match.customNotes = e.target.value;
    });

    const toggleAccordion = () => {
      const isHidden = drawerTr.hidden;
      drawerTr.hidden = !isHidden;
      const chevron = tr.querySelector(".chevron-toggle");
      if (chevron) chevron.classList.toggle("expanded", !drawerTr.hidden);
    };

    tr.querySelector(".chevron-toggle").addEventListener("click", toggleAccordion);
    tr.querySelector(".items-count").addEventListener("click", toggleAccordion);

    matchesTbody.appendChild(tr);
    matchesTbody.appendChild(drawerTr);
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

  const headers = ["Bank Date", "Bank Amount", "Merchant", "Order ID", "Tier", "Category", "Items", "Order URL"];
  const rows = [headers.join(",")];

  currentMatches.forEach(match => {
    const dateStr = match.transactions.map(t => (t.date ? t.date.toISOString().split("T")[0] : "")).join("; ");
    const amtStr = match.transactions.map(t => (t.isCredit ? "+" : "-") + t.absAmount.toFixed(2)).join("; ");
    const itemsStr = match.order.items
      .map(i => `${i.quantity}x ${(i.name || i.title || "").replace(/"/g, '""')} ($${i.unitPrice ?? i.price ?? 0})`)
      .join("; ");
    const cat = (match.selectedCategoryName || match.categoryId || "Shopping").replace(/"/g, '""');
    const merch = (match.order.merchantName || "Retail").replace(/"/g, '""');

    rows.push([
      `"${dateStr}"`,
      `"${amtStr}"`,
      `"${merch}"`,
      `"${String(match.order.orderId).replace(/"/g, '""')}"`,
      `"${match.tier}"`,
      `"${cat}"`,
      `"${itemsStr}"`,
      `"${safeHttpUrl(match.order.orderUrl)}"`
    ].join(","));
  });

  const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const dateStr = new Date().toISOString().split("T")[0];
  a.href = url;
  a.download = `milkweed-sync-${dateStr}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

async function handleApply() {
  const selectedCheckboxes = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:checked:not(:disabled)");
  if (selectedCheckboxes.length === 0) return;

  applyBtn.disabled = true;
  scanBtn.disabled = true;
  exportCsvBtn.disabled = true;

  const customTag = customTagSelect.value || null;
  const shouldSplit = splitModeSelect.value === "split";
  const backupItems = [];
  let appliedCount = 0;
  let failedCount = 0;
  let lastErrorMsg = "";

  for (const cb of selectedCheckboxes) {
    const idx = parseInt(cb.dataset.index, 10);
    const match = currentMatches[idx];

    statusMessageEl.textContent = `Applying updates for #${match.order.orderId} (${appliedCount + failedCount + 1}/${selectedCheckboxes.length})...`;

    try {
      let rowSplitApplied = false;
      const pendingBackups = [];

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
          await monarchClient.updateTransaction({
            transactionId: tx.id,
            notes: notesToSend,
            existingNotes: tx.notes || "",
            preserveExistingNotes: preserveExisting,
            syncTag: match.tier,
            customTag: customTag,
            existingTags: tx.tags,
          });
          rowSplitApplied = true;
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
        }

        if (tx) {
          pendingBackups.push({
            transactionId: tx.id,
            previousNotes: tx.notes || "",
            previousCategoryId: tx.categoryId || null,
            previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
            wasSplit: rowSplitApplied,
          });
        }
      }

      backupItems.push(...pendingBackups);
      appliedCount++;
      cb.checked = false;
      cb.disabled = true;

      const statusCell = document.getElementById(`status-cell-${idx}`);
      if (statusCell && match.transactions[0]) {
        const splitLabel = rowSplitApplied ? "Split" : "Synced";
        const txUrl = `https://app.monarch.com/transactions?transactionId=${encodeURIComponent(match.transactions[0].id)}`;
        statusCell.innerHTML = `
          <span class="type-tag synced">${splitLabel}</span>
          <a href="${txUrl}" target="_blank" rel="noopener noreferrer" class="view-link" title="Open in Monarch">View ↗</a>
        `;
      }
    } catch (e) {
      failedCount++;
      lastErrorMsg = e?.message || "Update error";
      console.error(`Failed to update Order #${match.order.orderId}:`, e);
      const statusCell = document.getElementById(`status-cell-${idx}`);
      if (statusCell) {
        statusCell.innerHTML = `<span class="type-tag refund" title="${escapeHtml(lastErrorMsg)}">Failed</span>`;
      }
    }
  }

  if (backupItems.length > 0) {
    try {
      await browserAPI.storage.local.remove("last_scan_state").catch?.(() => {});
      await browserAPI.storage.local.set({
        last_sync_backup: {
          timestamp: Date.now(),
          items: backupItems,
        },
      });
    } catch (backupErr) {
      console.warn("Milkweed: could not persist undo backup:", backupErr?.message || backupErr);
    }
    await checkUndoState();
  }

  refreshPinBadgeCount();

  if (failedCount > 0) {
    statusMessageEl.textContent = `Applied ${appliedCount} updates (${failedCount} failed: ${lastErrorMsg}).`;
  } else {
    statusMessageEl.textContent = `Applied ${appliedCount} updates to Monarch.`;
  }
  updateApplyButton();
  scanBtn.disabled = false;
  exportCsvBtn.disabled = false;
}

async function handleUndo() {
  const data = await browserAPI.storage.local.get("last_sync_backup");
  const backup = data.last_sync_backup;
  if (!backup || !backup.items || backup.items.length === 0) return;

  const confirmed = confirm(`Revert ${backup.items.length} transaction updates in Monarch Money back to their previous notes and categories?`);
  if (!confirmed) return;

  undoBtn.disabled = true;
  undoBtn.textContent = "Reverting...";
  statusMessageEl.textContent = "Reverting transactions in Monarch Money...";

  let reverted = 0;
  let failed = 0;
  for (const item of backup.items) {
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
      failed++;
      console.error("Failed to restore transaction:", item.transactionId, e);
    }
  }

  if (failed === 0) {
    await browserAPI.storage.local.remove("last_sync_backup");
  }
  await checkUndoState();
  undoBtn.disabled = false;

  refreshPinBadgeCount();

  statusMessageEl.textContent =
    failed > 0
      ? `Reverted ${reverted} transactions (${failed} failed).`
      : `Reverted ${reverted} transactions to previous state.`;
  tableContainerEl.hidden = true;
  filterBarEl.hidden = true;
  exportCsvBtn.hidden = true;
}
