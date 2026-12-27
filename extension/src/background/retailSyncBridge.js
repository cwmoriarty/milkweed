/**
 * Background message bridge powering the full in-page Milkweed reconciliation
 * workspace, native row actions, and detail drawer on `/transactions/retail-sync`.
 *
 * Reuses MonarchClient, ConnectorRegistry, matcher, undoStack, and officialRetailSync
 * so in-page reconciliation and the full Milkweed tab share a single source of truth.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient, bumpSharedMonarchMutationEpoch } from "../clients/monarchClient.js";
import { MatchResult, NormalizedReceipt, Transaction, TransactionUpdate, MatchTier } from "../engine/models.js";
import { buildSplitsForOrder, findMatchingCategory, formatReceiptNote, inferItemCategory } from "../engine/matcher.js";
import { mergeReceiptNoteWithExisting, sleepMs } from "../clients/monarchUtils.js";
import { classifyMonarchError } from "../utils/monarchRecovery.js";
import { peekUndoEntry, popUndoEntry, pushUndoEntry, replaceTopUndoEntry } from "../utils/undoStack.js";
import { lookupReconciledOrder, readReconciledOrdersLedger, recordReconciledMatches, removeReconciledTransactions } from "../engine/officialRetailSync.js";
import { logDiag, redactDiagMessage } from "../utils/diag.js";
import { ALL_MAP_ORIGINS } from "./transactionMapBridge.js";

const SCAN_CACHE_TTL_MS = 30 * 60 * 1000;
const RETAILER_CHECK_TIMEOUT_MS = 4500;

const RETAILER_SIGNIN_URLS = Object.freeze({
  amazon: "https://www.amazon.com/your-orders/orders",
  target: "https://www.target.com/orders",
  shop_app: "https://shop.com/orders",
  walmart: "https://www.walmart.com/orders",
  costco: "https://www.costco.com/myaccount/#/app/4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf/ordersandpurchases",
});

const RETAILER_LOGOUT_URLS = Object.freeze({
  amazon: "https://www.amazon.com/gp/flex/sign-out.html?path=%2Fgp%2Fyourstore%2Fhome&signIn=1&useRedirectOnSuccess=1&action=sign-out",
  target: "https://www.target.com/account",
  shop_app: "https://shop.com/account",
  walmart: "https://www.walmart.com/account",
  costco: "https://www.costco.com/Logoff",
});

function formatSyncFailureReason(err, orderId = "") {
  const raw = String(err?.message || err || "Unknown update error").trim();
  const prefix = orderId ? `Order #${orderId}: ` : "";
  if (/\b429\b|rate.?limit|too many requests|monarch busy/i.test(raw)) {
    return `${prefix}Monarch rate-limited requests (429). Wait briefly and click Retry.`;
  }
  if (/\b(401|403)\b|unauthorized|forbidden|csrf|token|auth|sign-in/i.test(raw)) {
    return `${prefix}Monarch rejected authentication. Refresh this page and retry.`;
  }
  if (/timeout|network|failed to fetch|load failed/i.test(raw)) {
    return `${prefix}Network error reaching Monarch. Click Apply matches to retry.`;
  }
  if (/split/i.test(raw)) {
    return `${prefix}Monarch rejected the itemized split. Switch Multi-item to Single category and retry.`;
  }
  return `${prefix}${raw}`;
}

function summarizeUndoEntry(top) {
  if (!top || !Array.isArray(top.items) || top.items.length === 0) return null;
  return {
    id: top.id || null,
    count: top.items.length,
    source: top.source || "manual",
    timestamp: Number(top.timestamp || Date.now()),
  };
}

function makeMatchKey(matchLike) {
  const order = matchLike?.order || {};
  const plat = String(order.sourcePlatform || "retail").trim().toLowerCase();
  const oid = String(order.orderId || "").trim().toLowerCase().replace(/^#/, "");
  const txIds = Array.isArray(matchLike?.transactions)
    ? matchLike.transactions.map((t) => String(t?.id || "")).filter(Boolean).join("+")
    : "";
  return `${plat}::${oid}::${txIds}`;
}

async function broadcastToMonarchTabs(browserAPI, payload) {
  if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) return;
  try {
    const tabs = await browserAPI.tabs.query({
      url: ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"],
    });
    for (const tab of tabs || []) {
      if (!tab?.id) continue;
      try {
        await browserAPI.tabs.sendMessage(tab.id, payload);
      } catch (e) {
        logDiag("retailSyncBridge.broadcastTab", e);
      }
    }
  } catch (e) {
    logDiag("retailSyncBridge.broadcastQuery", e);
  }
}

const monarchClientPool = new Map();

async function getAuthenticatedMonarchClient(browserAPI, storedToken = null, preferredTabId = null) {
  const token =
    storedToken ||
    (await browserAPI?.storage?.local?.get?.("monarch_token").then((d) => d?.monarch_token || null).catch((e) => {
      logDiag("retailSyncBridge.readToken", e);
      return null;
    }));
  const poolKey = `${token || "cookie"}::${preferredTabId ?? ""}`;
  let client = monarchClientPool.get(poolKey);
  if (!client) {
    if (monarchClientPool.size >= 6) monarchClientPool.clear();
    client = new MonarchClient(token || null, { preferredTabId });
    monarchClientPool.set(poolKey, client);
  }
  if (!client.token && (!client._authProbedAt || Date.now() - client._authProbedAt > 30_000)) {
    await client.autoDetectToken();
    client._authProbedAt = Date.now();
  }
  return client;
}

async function checkRetailersSnapshot(browserAPI, { runLiveAuthCheck = true } = {}) {
  const registry = new ConnectorRegistry();
  const active = await registry.getActiveConnectors();
  let stored = {};
  try {
    stored =
      (await browserAPI?.storage?.local?.get?.([
        "retailer_account_emails",
        "retailer_account_labels",
        "retailer_last_scan_counts",
        "retailer_auth_state",
      ])) || {};
  } catch (e) {
    logDiag("retailSyncBridge.retailerStorage", e);
  }
  const emails = stored?.retailer_account_emails || {};
  const labels = stored?.retailer_account_labels || {};
  const counts = stored?.retailer_last_scan_counts || {};
  const cachedAuthed = new Set(Array.isArray(stored?.retailer_auth_state?.authed) ? stored.retailer_auth_state.authed : []);

  const checks = await Promise.all(
    active.map(async (connector) => {
      let authRes = null;
      if (runLiveAuthCheck) {
        let timer = null;
        try {
          authRes = await Promise.race([
            connector.checkAuthStatus(),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve({ authenticated: cachedAuthed.has(connector.id), reason: "Timed out" }), RETAILER_CHECK_TIMEOUT_MS);
              timer?.unref?.();
            }),
          ]);
        } catch (e) {
          logDiag(`retailSyncBridge.auth.${connector.id}`, e);
          authRes = { authenticated: false, reason: e?.message || "Check failed" };
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        authRes = { authenticated: cachedAuthed.has(connector.id) };
      }

      const authenticated = Boolean(authRes?.authenticated);
      return {
        id: connector.id,
        displayName: connector.displayName,
        authenticated,
        email: authenticated ? authRes?.email || emails[connector.id] || null : null,
        userIdentifier: authenticated ? authRes?.userIdentifier || emails[connector.id] || labels[connector.id] || null : null,
        lastScanCount: typeof counts[connector.id]?.count === "number" ? counts[connector.id].count : 0,
        reason: authRes?.reason || null,
        signinUrl: RETAILER_SIGNIN_URLS[connector.id] || "",
        logoutUrl: RETAILER_LOGOUT_URLS[connector.id] || "",
      };
    })
  );

  if (runLiveAuthCheck && browserAPI?.storage?.local?.set) {
    try {
      await browserAPI.storage.local.set({
        retailer_auth_state: {
          checkedAt: Date.now(),
          authed: checks.filter((c) => c.authenticated).map((c) => c.id),
        },
      });
    } catch (e) {
      logDiag("retailSyncBridge.saveRetailerAuth", e);
    }
  }

  return checks;
}

async function listAllConnectorsSnapshot(browserAPI = globalThis.browser || globalThis.chrome) {
  const registry = new ConnectorRegistry();
  const enabledIds = await registry.getEnabledConnectorIds();
  const enabledSet = new Set(enabledIds);
  let counts = {};
  let emails = {};
  let labels = {};
  try {
    const stored = await browserAPI?.storage?.local?.get?.([
      "retailer_account_emails",
      "retailer_account_labels",
      "retailer_last_scan_counts",
    ]);
    counts = stored?.retailer_last_scan_counts || {};
    emails = stored?.retailer_account_emails || {};
    labels = stored?.retailer_account_labels || {};
  } catch (e) {
    logDiag("retailSyncBridge.listAllConnectors", e);
  }
  return registry.getAll().map((c) => ({
    id: c.id,
    displayName: c.displayName,
    enabled: enabledSet.has(c.id),
    email: emails[c.id] || null,
    userIdentifier: emails[c.id] || labels[c.id] || null,
    lastScanCount: typeof counts[c.id]?.count === "number" ? counts[c.id].count : 0,
    signinUrl: RETAILER_SIGNIN_URLS[c.id] || "",
    logoutUrl: RETAILER_LOGOUT_URLS[c.id] || "",
  }));
}

function redactDiagObject(val, depth = 0) {
  if (depth > 6 || val === null || val === undefined) return val;
  if (typeof val === "string") return redactDiagMessage(val);
  if (Array.isArray(val)) return val.map((item) => redactDiagObject(item, depth + 1));
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/(?:token|secret|password|cookie|authorization)/i.test(k) && typeof v === "string") {
        out[k] = "[redacted]";
      } else {
        out[k] = redactDiagObject(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

export function enrichMatchForRetailSyncPage(
  rawMatch,
  { categories = [], learnedRules = {}, splitMode = "split", reconciledOrders = {} } = {}
) {
  const match = MatchResult.fromJSON(rawMatch);
  const primaryTx = match.transactions[0] || null;
  const fallbackCatId = primaryTx?.categoryId || null;

  const preferredTarget =
    match.selectedCategoryId === ""
      ? null
      : match.selectedCategoryId || match.categoryId;
  const matchedCat =
    preferredTarget === null
      ? null
      : findMatchingCategory(categories, preferredTarget, fallbackCatId);

  if (matchedCat) {
    match.selectedCategoryId = matchedCat.id;
    match.selectedCategoryName = matchedCat.name;
  } else if (match.selectedCategoryId === "") {
    match.selectedCategoryName = "";
  } else if (categories.length > 0 && match.selectedCategoryId === null) {
    match.selectedCategoryId = null;
    match.selectedCategoryName = "";
  }

  const isSplitMode = String(splitMode || "split") === "split";
  const canItemSplit =
    isSplitMode &&
    match.order.items.length > 1 &&
    match.transactions.length === 1 &&
    match.tier !== MatchTier.SPLIT_SHIPMENT &&
    match.tier !== MatchTier.DELIVERY_TIP &&
    match.tier !== MatchTier.REFUND_MATCH &&
    Boolean(primaryTx) &&
    !primaryTx.isCredit &&
    !primaryTx.hasSplitTransactions;

  if (canItemSplit && !Array.isArray(match.itemCategories)) {
    match.itemCategories = match.order.items.map((it) => {
      const inferred = inferItemCategory(it, learnedRules);
      const found = findMatchingCategory(categories, inferred, match.selectedCategoryId || fallbackCatId);
      return found ? found.id : inferred;
    });
  }

  const previewSplits = canItemSplit
    ? buildSplitsForOrder(
        match.order,
        primaryTx,
        categories,
        match.selectedCategoryId || fallbackCatId,
        learnedRules,
        match.itemCategories
      )
    : [];

  const baseReceiptNote = match.updates?.[0]?.notes || match.notes || "";
  const defaultMergedNote =
    match.transactions.length === 1 && primaryTx?.notes
      ? mergeReceiptNoteWithExisting(primaryTx.notes, baseReceiptNote)
      : baseReceiptNote;

  const ledgerHit = lookupReconciledOrder(reconciledOrders, {
    sourcePlatform: match.order.sourcePlatform,
    orderId: match.order.orderId,
  });
  let syncState = match.syncState || null;
  if (!syncState && ledgerHit && !match.order.isRefundOnly && match.tier !== MatchTier.REFUND_MATCH) {
    syncState = ledgerHit.syncState || "synced";
  }

  const plain = JSON.parse(JSON.stringify(match));
  plain.matchKey = makeMatchKey(match);
  plain.syncState = syncState;
  plain.canItemSplit = Boolean(canItemSplit && previewSplits.length > 1);
  plain.previewSplits = previewSplits;
  plain.defaultMergedNote = defaultMergedNote;
  return plain;
}

export function enrichScanStateForRetailSyncPage(
  rawState,
  { categories = [], learnedRules = {}, splitMode = "split", reconciledOrders = {}, ignoredTxIds = [] } = {}
) {
  if (!rawState || typeof rawState !== "object") return null;
  const ignoredSet = new Set((ignoredTxIds || []).map((id) => String(id)));
  const opts = { categories, learnedRules, splitMode, reconciledOrders };

  const matches = Array.isArray(rawState.matches)
    ? rawState.matches.map((m) => enrichMatchForRetailSyncPage(m, opts))
    : [];
  const nearMatches = Array.isArray(rawState.nearMatches)
    ? rawState.nearMatches.map((m) => enrichMatchForRetailSyncPage(m, opts))
    : [];
  const orphanCharges = Array.isArray(rawState.orphanCharges)
    ? rawState.orphanCharges.filter((c) => !ignoredSet.has(String(c?.id || "")))
    : [];

  return {
    ...rawState,
    matches,
    nearMatches,
    orphanCharges,
  };
}

async function persistLearnedOverride(browserAPI, { match, categoryName = "", itemIndex = null } = {}) {
  const cleanCat = String(categoryName || "").trim();
  if (!cleanCat || !browserAPI?.storage?.local?.get || !browserAPI?.storage?.local?.set) return {};
  try {
    const data = await browserAPI.storage.local.get("learned_category_rules");
    const rules = { ...(data?.learned_category_rules || {}) };
    const items = Array.isArray(match?.order?.items) ? match.order.items : [];

    if (typeof itemIndex === "number" && items[itemIndex]) {
      const titleKey = String(items[itemIndex].name || items[itemIndex].title || "").trim().toLowerCase();
      if (titleKey.length >= 4) {
        rules[titleKey] = cleanCat;
      }
    } else if (items.length === 1) {
      const titleKey = String(items[0].name || items[0].title || "").trim().toLowerCase();
      if (titleKey.length >= 4) {
        rules[titleKey] = cleanCat;
      }
    } else if (match?.order?.sourcePlatform === "shop_app" && match?.order?.merchantName) {
      rules[`merchant:${String(match.order.merchantName).toLowerCase()}`] = cleanCat;
    }

    await browserAPI.storage.local.set({ learned_category_rules: rules });
    return rules;
  } catch (e) {
    logDiag("retailSyncBridge.persistLearnedOverride", e);
    return {};
  }
}

export async function handleMonarchRetailSyncMessage(message, deps = {}) {
  const {
    browserAPI = globalThis.browser || globalThis.chrome,
    senderTabId = null,
    runBackgroundScan,
    cancelBackgroundScan,
    getScanRuntimeStatus,
    refreshBadge,
  } = deps;

  const type = String(message?.type || "");

  if (type === "MONARCH_RS_GET_STATE") {
    const stored =
      (await browserAPI?.storage?.local?.get?.([
        "monarch_token",
        "lookback_days",
        "tolerance",
        "tolerance_days",
        "split_mode",
        "custom_tag",
        "auto_sync_tier1",
        "kill_goldi",
        "enable_evs_chart",
        "debug_mode",
        "learned_category_rules",
        "ignored_tx_ids",
        "last_scan_state",
      ])) || {};

    const settings = {
      lookbackDays: Math.max(1, Math.min(3650, Number(stored.lookback_days || 60))),
      tolerance: Number.isFinite(Number(stored.tolerance)) ? Number(stored.tolerance) : 0.01,
      toleranceDays: Number.isFinite(Number(stored.tolerance_days))
        ? Math.max(0, Math.min(60, Math.round(Number(stored.tolerance_days))))
        : 14,
      splitMode: String(stored.split_mode || "split"),
      customTag: stored.custom_tag ? String(stored.custom_tag) : "",
      autoSyncTier1: Boolean(stored.auto_sync_tier1),
      killGoldi: Boolean(stored.kill_goldi),
      enableEvsChart: stored.enable_evs_chart !== false,
      debugMode: Boolean(stored.debug_mode),
    };
    const ignoredCount = Array.isArray(stored.ignored_tx_ids) ? stored.ignored_tx_ids.length : 0;

    const runtimeStatus = typeof getScanRuntimeStatus === "function" ? getScanRuntimeStatus() : { inProgress: false, verboseLog: [] };
    const [reconciledOrders, topUndo, retailers, allConnectors, hasMapPermissions] = await Promise.all([
      readReconciledOrdersLedger(browserAPI),
      peekUndoEntry(),
      checkRetailersSnapshot(browserAPI, { runLiveAuthCheck: message?.checkRetailers !== false }),
      listAllConnectorsSnapshot(browserAPI),
      (async () => {
        try {
          if (typeof browserAPI?.permissions?.contains !== "function") return true;
          return Boolean(await browserAPI.permissions.contains({ origins: [...ALL_MAP_ORIGINS] }));
        } catch (e) {
          logDiag("retailSyncBridge.mapPermCheck", e);
          return false;
        }
      })(),
    ]);

    let categories = [];
    let tags = [];
    let monarchConnected = false;
    let monarchRateLimited = false;
    try {
      const monarchClient = await getAuthenticatedMonarchClient(browserAPI, stored.monarch_token || null, senderTabId);
      categories = (await monarchClient.loadCategoriesList()) || [];
      if (categories.length > 0) {
        monarchConnected = true;
      }
      if (message?.includeTags) {
        tags = (await monarchClient.loadHouseholdTags()) || [];
      }
    } catch (e) {
      logDiag("retailSyncBridge.getState.monarch", e);
      const classified = classifyMonarchError(e);
      if (classified.kind === "rate_limit") {
        monarchConnected = true;
        monarchRateLimited = true;
      }
    }

    let scanState = null;
    const rawCache = stored.last_scan_state;
    const cacheParamsMatch =
      rawCache &&
      (rawCache.lookbackDays == null || Number(rawCache.lookbackDays) === Number(settings.lookbackDays)) &&
      (rawCache.tolerance == null || Math.abs(Number(rawCache.tolerance) - Number(settings.tolerance)) < 0.001) &&
      (rawCache.toleranceDays == null || Number(rawCache.toleranceDays) === Number(settings.toleranceDays));
    if (
      rawCache &&
      cacheParamsMatch &&
      !rawCache.inProgress &&
      !rawCache.cacheTruncated &&
      rawCache.timestamp &&
      Date.now() - Number(rawCache.timestamp) < SCAN_CACHE_TTL_MS
    ) {
      scanState = enrichScanStateForRetailSyncPage(rawCache, {
        categories,
        learnedRules: stored.learned_category_rules || {},
        splitMode: settings.splitMode,
        reconciledOrders,
        ignoredTxIds: stored.ignored_tx_ids || [],
      });
    }

    return {
      ok: true,
      inProgress: Boolean(runtimeStatus?.inProgress),
      startedAt: runtimeStatus?.startedAt || null,
      verboseLog: Array.isArray(runtimeStatus?.verboseLog) ? runtimeStatus.verboseLog : [],
      monarchConnected,
      monarchRateLimited,
      hasMapPermissions: Boolean(hasMapPermissions),
      hasStoredMonarchToken: Boolean(stored.monarch_token),
      settings,
      ignoredCount,
      allConnectors,
      retailers,
      categories,
      tags,
      scanState,
      reconciledOrders,
      undoSummary: summarizeUndoEntry(topUndo),
    };
  }

  if (type === "MONARCH_RS_SET_MANUAL_TOKEN") {
    const rawToken = typeof message?.token === "string" ? message.token.trim() : "";
    try {
      if (rawToken) {
        await browserAPI?.storage?.local?.set?.({ monarch_token: rawToken });
      } else {
        await browserAPI?.storage?.local?.remove?.("monarch_token");
      }
      monarchClientPool.clear();
      bumpSharedMonarchMutationEpoch();
    } catch (e) {
      logDiag("retailSyncBridge.setManualToken.store", e);
      return { ok: false, error: e?.message || "Could not save Monarch token." };
    }

    try {
      const monarchClient = await getAuthenticatedMonarchClient(browserAPI, rawToken || null, senderTabId);
      const cats = (await monarchClient.loadCategoriesList()) || [];
      return {
        ok: true,
        monarchConnected: cats.length > 0,
        hasStoredMonarchToken: Boolean(rawToken),
        cleared: !rawToken,
      };
    } catch (e) {
      logDiag("retailSyncBridge.setManualToken.verify", e);
      return {
        ok: true,
        monarchConnected: false,
        hasStoredMonarchToken: Boolean(rawToken),
        cleared: !rawToken,
        error: e?.message || "Token saved, but Monarch rejected authentication.",
      };
    }
  }

  if (type === "MONARCH_RS_SET_CONNECTOR_ENABLED") {
    const connectorId = String(message?.connectorId || "").trim();
    const enabled = Boolean(message?.enabled);
    const registry = new ConnectorRegistry();
    if (connectorId === "all") {
      const all = registry.getAll();
      if (enabled) {
        for (const c of all) {
          try {
            if (!(await c.hasPermissions())) {
              await c.requestPermissions();
            }
          } catch (e) {
            logDiag("retailSyncBridge.allPerm", e);
          }
        }
        const permitted = [];
        const missing = [];
        for (const c of all) {
          if (c.id === "amazon" || (await c.hasPermissions().catch(() => false))) {
            permitted.push(c.id);
          } else {
            missing.push({ id: c.id, displayName: c.displayName });
          }
        }
        await registry.setEnabledConnectorIds(permitted);
        await browserAPI?.storage?.local?.remove?.("last_scan_state")?.catch?.(() => {});
        if (typeof refreshBadge === "function") {
          refreshBadge().catch((e) => logDiag("retailSyncBridge.toggleAll.badge", e));
        }
        const [allConnectors, retailers] = await Promise.all([
          listAllConnectorsSnapshot(browserAPI),
          checkRetailersSnapshot(browserAPI, { runLiveAuthCheck: true }),
        ]);
        if (missing.length > 0) {
          return {
            ok: false,
            needsPermissionGrant: true,
            connectorId: missing[0].id,
            displayName: missing.map((m) => m.displayName).join(", "),
            missingConnectors: missing,
            allConnectors,
            retailers,
            error: `Browser permission is required for ${missing.map((m) => m.displayName).join(", ")}.`,
          };
        }
        return { ok: true, allConnectors, retailers };
      } else {
        await registry.setEnabledConnectorIds([]);
        await browserAPI?.storage?.local?.remove?.("last_scan_state")?.catch?.(() => {});
      }
      if (typeof refreshBadge === "function") {
        refreshBadge().catch((e) => logDiag("retailSyncBridge.toggleAll.badge", e));
      }
      const [allConnectors, retailers] = await Promise.all([
        listAllConnectorsSnapshot(browserAPI),
        checkRetailersSnapshot(browserAPI, { runLiveAuthCheck: true }),
      ]);
      return { ok: true, allConnectors, retailers };
    }

    const connector = registry.get(connectorId);
    if (!connector) {
      return { ok: false, error: `Unknown connector: ${connectorId}` };
    }

    if (enabled) {
      let hasPerm = false;
      try {
        hasPerm = await connector.hasPermissions();
      } catch (e) {
        logDiag("retailSyncBridge.connectorPermCheck", e);
      }
      if (!hasPerm) {
        let granted = false;
        try {
          granted = await connector.requestPermissions();
        } catch (e) {
          logDiag("retailSyncBridge.connectorPermReq", e);
        }
        if (!granted) {
          const rechecked = await connector.hasPermissions().catch(() => false);
          if (!rechecked) {
            return {
              ok: false,
              needsPermissionGrant: true,
              connectorId,
              displayName: connector.displayName,
              error: `Browser permission is required for ${connector.displayName}.`,
            };
          }
        }
      }
    }

    const currentIds = await registry.getEnabledConnectorIds();
    const nextSet = new Set(currentIds);
    if (enabled) nextSet.add(connectorId);
    else nextSet.delete(connectorId);
    const nextIds = Array.from(nextSet);
    await registry.setEnabledConnectorIds(nextIds);
    await browserAPI?.storage?.local?.remove?.("last_scan_state")?.catch?.(() => {});

    if (typeof refreshBadge === "function") {
      refreshBadge().catch((e) => logDiag("retailSyncBridge.toggleConnector.badge", e));
    }

    const [allConnectors, retailers] = await Promise.all([
      listAllConnectorsSnapshot(browserAPI),
      checkRetailersSnapshot(browserAPI, { runLiveAuthCheck: true }),
    ]);
    return { ok: true, allConnectors, retailers };
  }

  if (type === "MONARCH_RS_CLEAR_IGNORED_CHARGES") {
    try {
      await browserAPI?.storage?.local?.remove?.(["ignored_tx_ids", "ignored_tx_meta"]);
      if (typeof refreshBadge === "function") {
        refreshBadge().catch((e) => logDiag("retailSyncBridge.clearIgnored.badge", e));
      }
      return { ok: true, ignoredCount: 0 };
    } catch (e) {
      logDiag("retailSyncBridge.clearIgnored", e);
      return { ok: false, error: e?.message || "Could not clear ignored charges" };
    }
  }

  if (type === "MONARCH_RS_GET_DIAGNOSTICS") {
    const data =
      (await browserAPI?.storage?.local?.get?.([
        "monarch_token",
        "monarch_sync_diag",
        "monarch_client_diag",
        "monarch_gql_diag",
        "enabled_connectors",
        "amazon_diag",
        "shop_app_diag",
        "error_log",
      ])) || {};
    const version = browserAPI?.runtime?.getManifest?.()?.version || "";
    const recentErrors = Array.isArray(data.error_log)
      ? data.error_log.slice(-25).map((e) => redactDiagObject(e))
      : [];
    const report = {
      version,
      hasStoredMonarchToken: Boolean(data.monarch_token),
      enabledConnectors: Array.isArray(data.enabled_connectors)
        ? data.enabled_connectors
        : ["amazon", "target", "shop_app", "walmart", "costco"],
      monarchSyncDiag: redactDiagObject(data.monarch_sync_diag || null),
      monarchClientDiag: redactDiagObject(data.monarch_client_diag || null),
      lastGqlErrorDiag: redactDiagObject(data.monarch_gql_diag || null),
      amazonDiag: redactDiagObject(data.amazon_diag || null),
      shopAppDiag: redactDiagObject(data.shop_app_diag || null),
      recentErrors,
    };
    return { ok: true, report };
  }

  if (type === "MONARCH_RS_RUN_SCAN") {
    const lookbackDays = Math.max(1, Math.min(3650, Math.round(Number(message.lookbackDays) || 60)));
    const rawTol = Number(message.tolerance);
    const tolerance = Number.isFinite(rawTol) ? Math.max(0, Math.min(10, rawTol)) : 0.01;
    const rawDays = Number(message.toleranceDays);
    const toleranceDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(60, Math.round(rawDays))) : 14;
    const splitMode = message.splitMode === "single" ? "single" : "split";

    const patch = {
      lookback_days: lookbackDays,
      tolerance,
      tolerance_days: toleranceDays,
      split_mode: splitMode,
    };
    if (typeof message.customTag === "string") {
      patch.custom_tag = message.customTag;
    }
    try {
      await browserAPI?.storage?.local?.set?.(patch);
    } catch (e) {
      logDiag("retailSyncBridge.runScan.saveSettings", e);
    }

    try {
      const rawState = await runBackgroundScan({
        lookbackDays,
        tolerance,
        toleranceDays,
        forceRefresh: Boolean(message.forceRefresh),
        preferredTabId: senderTabId,
      });
      if (rawState?.cancelled) {
        return { ok: true, cancelled: true };
      }

      const stored =
        (await browserAPI?.storage?.local?.get?.([
          "monarch_token",
          "learned_category_rules",
          "ignored_tx_ids",
        ])) || {};

      let categories = [];
      try {
        const monarchClient = await getAuthenticatedMonarchClient(browserAPI, stored.monarch_token || null, senderTabId);
        categories = (await monarchClient.loadCategoriesList()) || [];
      } catch (e) {
        logDiag("retailSyncBridge.runScan.categories", e);
      }

      const [reconciledOrders, topUndo, retailers] = await Promise.all([
        readReconciledOrdersLedger(browserAPI),
        peekUndoEntry(),
        checkRetailersSnapshot(browserAPI, { runLiveAuthCheck: false }),
      ]);

      const state = enrichScanStateForRetailSyncPage(rawState, {
        categories,
        learnedRules: stored.learned_category_rules || {},
        splitMode,
        reconciledOrders,
        ignoredTxIds: stored.ignored_tx_ids || [],
      });

      return {
        ok: true,
        state,
        categories,
        retailers,
        reconciledOrders,
        undoSummary: summarizeUndoEntry(topUndo),
      };
    } catch (err) {
      logDiag("retailSyncBridge.runScan", err);
      return {
        ok: false,
        error: err?.message || "Scan failed",
        status: err?.status ?? null,
        code: err?.code ?? null,
        retryAfterSeconds: err?.retryAfterSeconds ?? null,
      };
    }
  }

  if (type === "MONARCH_RS_CANCEL_SCAN") {
    if (typeof cancelBackgroundScan === "function") {
      await cancelBackgroundScan();
    }
    return { ok: true };
  }

  if (type === "MONARCH_RS_UPDATE_MATCH_PREFS") {
    const stored =
      (await browserAPI?.storage?.local?.get?.([
        "monarch_token",
        "learned_category_rules",
        "split_mode",
      ])) || {};
    let rules = stored.learned_category_rules || {};
    if (message.categoryName) {
      rules = await persistLearnedOverride(browserAPI, {
        match: message.match,
        categoryName: message.categoryName,
        itemIndex: typeof message.itemIndex === "number" ? message.itemIndex : null,
      });
    }
    let categories = Array.isArray(message.categories) ? message.categories : [];
    if (categories.length === 0) {
      try {
        const monarchClient = await getAuthenticatedMonarchClient(browserAPI, stored.monarch_token || null, senderTabId);
        categories = (await monarchClient.loadCategoriesList()) || [];
      } catch (e) {
        logDiag("retailSyncBridge.updateMatchPrefs.categories", e);
      }
    }
    const splitMode = message.splitMode || stored.split_mode || "split";
    const reconciledOrders = await readReconciledOrdersLedger(browserAPI);
    const enriched = enrichMatchForRetailSyncPage(message.match, {
      categories,
      learnedRules: rules,
      splitMode,
      reconciledOrders,
    });
    return { ok: true, match: enriched };
  }

  if (type === "MONARCH_RS_LINK_MANUAL_MATCH") {
    const ch = message?.charge;
    const rawReceipt = message?.receipt;
    if (!ch || !rawReceipt) {
      return { ok: false, error: "Missing charge or receipt to link." };
    }
    const stored =
      (await browserAPI?.storage?.local?.get?.([
        "monarch_token",
        "learned_category_rules",
        "split_mode",
      ])) || {};
    const learnedRules = stored.learned_category_rules || {};
    const receipt = NormalizedReceipt.fromJSON(rawReceipt);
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
      receipt.items?.length > 0 ? inferItemCategory(receipt.items[0], learnedRules) : "Shopping";
    const note = tx.isCredit
      ? `Refund / Return: ${receipt.merchantName || "Retail"} Order #${receipt.orderId} - $${tx.absAmount.toFixed(2)}${receipt.orderUrl ? `\n\n${receipt.orderUrl}` : ""}`
      : formatReceiptNote(receipt);
    const absDelta = Math.abs(
      tx.absAmount - Number(receipt.netChargedAmount ?? receipt.totalAmount ?? tx.absAmount)
    );
    const manualMatch = new MatchResult({
      order: receipt,
      transactions: [tx],
      tier: MatchTier.MANUAL_MATCH,
      delta: absDelta,
      notes: note,
      categoryId: category,
      reason: "Manually linked",
      checked: true,
      updates: [
        new TransactionUpdate({
          transactionId: tx.id,
          categoryId: category,
          notes: note,
          tagIds: ["Retail Sync", "Manual Match"],
        }),
      ],
    });

    let categories = Array.isArray(message.categories) ? message.categories : [];
    if (categories.length === 0) {
      try {
        const monarchClient = await getAuthenticatedMonarchClient(browserAPI, stored.monarch_token || null, senderTabId);
        categories = (await monarchClient.loadCategoriesList()) || [];
      } catch (e) {
        logDiag("retailSyncBridge.linkManual.categories", e);
      }
    }
    const reconciledOrders = await readReconciledOrdersLedger(browserAPI);
    const enriched = enrichMatchForRetailSyncPage(manualMatch, {
      categories,
      learnedRules,
      splitMode: message.splitMode || stored.split_mode || "split",
      reconciledOrders,
    });
    return { ok: true, match: enriched };
  }

  if (type === "MONARCH_RS_IGNORE_CHARGE") {
    const txId = String(message?.transactionId || "").trim();
    if (!txId) return { ok: false, error: "Missing transactionId" };
    try {
      const stored = (await browserAPI?.storage?.local?.get?.(["ignored_tx_ids", "ignored_tx_meta"])) || {};
      const ids = Array.isArray(stored.ignored_tx_ids) ? [...stored.ignored_tx_ids] : [];
      const meta = { ...(stored.ignored_tx_meta || {}) };
      if (!ids.includes(txId)) ids.push(txId);
      if (message?.label) meta[txId] = String(message.label);
      await browserAPI?.storage?.local?.set?.({
        ignored_tx_ids: ids,
        ignored_tx_meta: meta,
      });
      if (typeof refreshBadge === "function") {
        refreshBadge().catch((e) => logDiag("retailSyncBridge.ignore.badge", e));
      }
      return { ok: true, ignoredCount: ids.length };
    } catch (e) {
      logDiag("retailSyncBridge.ignoreCharge", e);
      return { ok: false, error: e?.message || "Could not ignore charge" };
    }
  }

  if (type === "MONARCH_RS_APPLY_MATCHES") {
    const submitted = Array.isArray(message?.matches) ? message.matches : [];
    if (submitted.length === 0) {
      return { ok: false, error: "No matches selected to apply." };
    }

    const stored =
      (await browserAPI?.storage?.local?.get?.([
        "monarch_token",
        "learned_category_rules",
        "split_mode",
        "custom_tag",
      ])) || {};

    const monarchClient = await getAuthenticatedMonarchClient(browserAPI, stored.monarch_token || null, senderTabId);
    const availableCategories = (await monarchClient.loadCategoriesList()) || [];
    const learnedCategoryRules = stored.learned_category_rules || {};
    const shouldSplit = String(message.splitMode || stored.split_mode || "split") === "split";
    const customTag =
      typeof message.customTag === "string"
        ? message.customTag || null
        : stored.custom_tag || null;
    const paced = Boolean(message.paced);
    const interRowDelayMs = paced ? 450 : 0;

    const backupItems = [];
    const recordedBackupTxIds = new Set();
    const recordBackupOnce = (tx, wasSplit) => {
      if (!tx || recordedBackupTxIds.has(tx.id)) return;
      recordedBackupTxIds.add(tx.id);
      backupItems.push({
        transactionId: tx.id,
        previousNotes: tx.notes || "",
        previousCategoryId: tx.categoryId || null,
        previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
        wasSplit: Boolean(wasSplit),
      });
    };

    let appliedCount = 0;
    let failedCount = 0;
    let lastErrorMsg = "";
    let monarchRecoveryError = null;
    const reconciledRecords = [];
    const results = [];

    for (let i = 0; i < submitted.length; i++) {
      if (i > 0 && interRowDelayMs > 0) {
        await sleepMs(interRowDelayMs);
      }
      const rawEntry = submitted[i];
      const match = MatchResult.fromJSON(rawEntry);
      const matchKey = rawEntry?.matchKey || makeMatchKey(match);

      const splitAppliedTxIds = [];
      const completedTxIds = [];
      const priorCompleted = new Set(Array.isArray(rawEntry?.completedTxIds) ? rawEntry.completedTxIds.map(String) : []);
      const priorSplit = new Set(Array.isArray(rawEntry?.splitAppliedTxIds) ? rawEntry.splitAppliedTxIds.map(String) : []);
      const userExplicitCategoryOverride =
        match.updates.length === 1 ||
        match.selectedCategoryId === "" ||
        (Boolean(match.selectedCategoryName) &&
          String(match.selectedCategoryName).toLowerCase() !== String(match.categoryId || "").toLowerCase());

      try {
        let rowSplitApplied = false;

        for (const update of match.updates) {
          if (priorCompleted.has(String(update.transactionId))) continue;
          const tx = match.transactions.find((t) => t.id === update.transactionId);
          if (tx && priorSplit.has(String(tx.id))) tx.hasSplitTransactions = true;
          const categoryIdToApply =
            match.selectedCategoryId === ""
              ? null
              : userExplicitCategoryOverride
                ? (match.selectedCategoryId || update.categoryId)
                : update.categoryId;

          const canSplit =
            shouldSplit &&
            match.order.items.length > 1 &&
            match.transactions.length === 1 &&
            match.tier !== MatchTier.SPLIT_SHIPMENT &&
            match.tier !== MatchTier.DELIVERY_TIP &&
            match.tier !== MatchTier.REFUND_MATCH &&
            Boolean(tx) &&
            !tx.isCredit &&
            !tx.hasSplitTransactions;

          let splits = [];
          if (canSplit) {
            const fallbackCatId =
              (categoryIdToApply ? await monarchClient.resolveCategoryId(categoryIdToApply) : null) ||
              tx.categoryId ||
              null;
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
            tx.hasSplitTransactions = true;
            rowSplitApplied = true;
            splitAppliedTxIds.push(String(tx.id));
            recordBackupOnce(tx, true);
            await monarchClient.updateTransaction({
              transactionId: tx.id,
              notes: notesToSend,
              existingNotes: tx.notes || "",
              preserveExistingNotes: preserveExisting,
              syncTag: match.tier,
              customTag,
              existingTags: tx.tags,
            });
            completedTxIds.push(String(tx.id));
          } else {
            try {
              await monarchClient.updateTransaction({
                transactionId: update.transactionId,
                categoryId: categoryIdToApply,
                categoryName:
                  match.selectedCategoryId === ""
                    ? null
                    : userExplicitCategoryOverride
                      ? (match.selectedCategoryName || update.categoryId)
                      : update.categoryId,
                notes: notesToSend,
                existingNotes: tx ? tx.notes || "" : "",
                preserveExistingNotes: preserveExisting,
                syncTag: match.tier,
                customTag,
                existingTags: tx ? tx.tags : [],
              });
              recordBackupOnce(tx, false);
              completedTxIds.push(String(update.transactionId));
            } catch (updateErr) {
              if (updateErr?.partialMutation) {
                recordBackupOnce(tx, false);
              }
              throw updateErr;
            }
          }
        }

        appliedCount += 1;
        const syncState = rowSplitApplied ? "split" : "synced";
        reconciledRecords.push({
          order: match.order,
          transactions: match.transactions,
          tier: match.tier,
          syncState,
        });
        results.push({
          matchKey,
          orderId: match.order.orderId,
          ok: true,
          syncState,
          primaryTransactionId: match.transactions[0]?.id || null,
        });
      } catch (e) {
        logDiag("retailSyncBridge.applyItem", e);
        failedCount += 1;
        lastErrorMsg = e?.message || "Update error";
        const detailedReason = formatSyncFailureReason(e, match.order.orderId);
        results.push({
          matchKey,
          orderId: match.order.orderId,
          ok: false,
          error: detailedReason,
          splitAppliedTxIds,
          completedTxIds,
        });
        if (classifyMonarchError(e).kind) {
          monarchRecoveryError = e;
          break;
        }
      }
    }

    let nextLedger = await readReconciledOrdersLedger(browserAPI);
    if (reconciledRecords.length > 0) {
      try {
        nextLedger = await recordReconciledMatches(browserAPI, reconciledRecords);
        await broadcastToMonarchTabs(browserAPI, {
          type: "SYNC_RECONCILED_ORDERS",
          reconciledOrders: nextLedger,
        });
      } catch (e) {
        logDiag("retailSyncBridge.apply.ledger", e);
      }
    }

    if (backupItems.length > 0) {
      try {
        await browserAPI?.storage?.local?.remove?.("last_scan_state");
      } catch (e) {
        logDiag("retailSyncBridge.apply.clearScanState", e);
      }
      try {
        await pushUndoEntry({ source: "manual", items: backupItems });
      } catch (e) {
        logDiag("retailSyncBridge.apply.pushUndo", e);
      }
    }

    if (typeof refreshBadge === "function") {
      refreshBadge().catch((e) => logDiag("retailSyncBridge.apply.badge", e));
    }

    const topUndo = await peekUndoEntry();
    const classifiedRecovery = monarchRecoveryError ? classifyMonarchError(monarchRecoveryError) : null;

    return {
      ok: true,
      appliedCount,
      failedCount,
      lastErrorMsg,
      recoveryError: monarchRecoveryError
        ? {
            kind: classifiedRecovery?.kind || null,
            message: monarchRecoveryError?.message || lastErrorMsg,
            status: monarchRecoveryError?.status ?? null,
            code: monarchRecoveryError?.code ?? null,
            retryAfterSeconds: monarchRecoveryError?.retryAfterSeconds ?? null,
          }
        : null,
      results,
      reconciledOrders: nextLedger,
      undoSummary: summarizeUndoEntry(topUndo),
    };
  }

  if (type === "MONARCH_RS_UNDO_LAST") {
    const backup = await peekUndoEntry();
    if (!backup || !Array.isArray(backup.items) || backup.items.length === 0) {
      return { ok: false, error: "No recent Milkweed sync batch to undo." };
    }

    const stored = (await browserAPI?.storage?.local?.get?.(["monarch_token"])) || {};
    const monarchClient = await getAuthenticatedMonarchClient(browserAPI, stored.monarch_token || null, senderTabId);
    const paced = Boolean(message.paced);
    const interRowDelayMs = paced ? 650 : backup.items.length > 3 ? 300 : 0;

    let reverted = 0;
    let firstUndoError = "";
    let monarchRecoveryError = null;
    const failedItems = [];
    const revertedTxIds = [];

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
        reverted += 1;
        if (item.transactionId) revertedTxIds.push(String(item.transactionId));
      } catch (e) {
        logDiag("retailSyncBridge.undoItem", e);
        if (!firstUndoError) firstUndoError = e?.message || String(e);
        const retryItem = e?.unsplitCompleted ? { ...item, wasSplit: false } : item;
        if (classifyMonarchError(e).kind) {
          monarchRecoveryError = e;
          failedItems.push(retryItem, ...backup.items.slice(i + 1));
          break;
        }
        failedItems.push(retryItem);
      }
    }

    const failed = failedItems.length;
    if (failed === 0) {
      await popUndoEntry(backup.id);
    } else if (reverted > 0) {
      await replaceTopUndoEntry(failedItems, backup.id);
    }

    let nextLedger = await readReconciledOrdersLedger(browserAPI);
    if (revertedTxIds.length > 0) {
      try {
        nextLedger = await removeReconciledTransactions(browserAPI, revertedTxIds);
        await broadcastToMonarchTabs(browserAPI, {
          type: "SYNC_RECONCILED_ORDERS",
          reconciledOrders: nextLedger,
        });
      } catch (e) {
        logDiag("retailSyncBridge.undo.ledger", e);
      }
      try {
        await browserAPI?.storage?.local?.remove?.("last_scan_state");
      } catch (e) {
        logDiag("retailSyncBridge.undo.clearScanState", e);
      }
    }

    if (typeof refreshBadge === "function") {
      refreshBadge().catch((e) => logDiag("retailSyncBridge.undo.badge", e));
    }

    const topUndo = await peekUndoEntry();
    const classifiedRecovery = monarchRecoveryError ? classifyMonarchError(monarchRecoveryError) : null;

    return {
      ok: true,
      reverted,
      failed,
      error: firstUndoError || null,
      revertedTxIds,
      recoveryError: monarchRecoveryError
        ? {
            kind: classifiedRecovery?.kind || null,
            message: monarchRecoveryError?.message || firstUndoError,
            status: monarchRecoveryError?.status ?? null,
            code: monarchRecoveryError?.code ?? null,
            retryAfterSeconds: monarchRecoveryError?.retryAfterSeconds ?? null,
          }
        : null,
      reconciledOrders: nextLedger,
      undoSummary: summarizeUndoEntry(topUndo),
    };
  }

  return null;
}
