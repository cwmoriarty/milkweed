import { MatchResult, Transaction, TransactionUpdate, MatchTier } from "../engine/models.js";
import { formatReceiptNote, inferItemCategory } from "../engine/matcher.js";
import { redactDiagMessage } from "../utils/diag.js";

/**
 * Shared, DOM-light helpers for the Milkweed popup.
 */

/**
 * Return the URL only if it is http(s); otherwise an empty string.
 */
export function safeHttpUrl(url) {
  if (!url) return "";
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch (_) {
    return ""; // Not a valid URL: treated as unsafe
  }
}

/**
 * Copy text to the clipboard and briefly show "Copied!" on the button.
 */
export async function copyTextWithFeedback(btn, text, defaultLabel) {
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(text || "");
    btn.textContent = "Copied!";
    setTimeout(() => { btn.textContent = defaultLabel; }, 1800);
  } catch (_) {
    btn.textContent = "Select & copy below"; // Clipboard permission denied: user can copy manually
  }
}

/**
 * Extension version from the manifest (single source of truth).
 */
export function getExtensionVersion() {
  const api = globalThis.browser || globalThis.chrome;
  try {
    return api?.runtime?.getManifest?.()?.version || "";
  } catch (_) {
    return ""; // runtime unavailable (e.g. tests)
  }
}

function csvCell(value, { allowSignedNumber = false } = {}) {
  let str = String(value ?? "");
  const isSafeNumber = allowSignedNumber && /^[+-]?\d+(?:\.\d+)?$/.test(str.trim());
  if (!isSafeNumber && /^[\t\r]|^\s*[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Build the audit CSV for a list of MatchResult objects.
 */
export function buildMatchesCsv(matches = []) {
  const headers = ["Bank Date", "Bank Amount", "Merchant", "Order ID", "Tier", "Category", "Items", "Order URL"];
  const rows = [headers.join(",")];
  for (const match of matches) {
    const dateStr = match.transactions.map(t => (t.date ? t.date.toISOString().split("T")[0] : "")).join("; ");
    const amtStr = match.transactions.map(t => (t.isCredit ? "+" : "-") + t.absAmount.toFixed(2)).join("; ");
    const itemsStr = match.order.items
      .map(i => `${i.quantity}x ${i.name || i.title || ""} ($${i.unitPrice ?? i.price ?? 0})`)
      .join("; ");
    rows.push([
      csvCell(dateStr),
      csvCell(amtStr, { allowSignedNumber: true }),
      csvCell(match.order.merchantName || "Retail"),
      csvCell(match.order.orderId),
      csvCell(match.tier),
      csvCell(match.selectedCategoryName || match.categoryId || "Shopping"),
      csvCell(itemsStr),
      csvCell(safeHttpUrl(match.order.orderUrl)),
    ].join(","));
  }
  return rows.join("\n");
}

const DOT_STATUS_LABELS = {
  "dot-ready": "connected",
  "dot-alert": "disconnected",
  "dot-warning": "sign-in required",
  "dot-neutral": "checking",
};

/**
 * Render a status pill with its status dot placed to the right of the label (no innerHTML).
 */
export function setStatusPill(el, label, dotClass) {
  if (!el) return;
  const dot = document.createElement("span");
  dot.className = `status-dot ${dotClass}`;
  dot.setAttribute("aria-hidden", "true");
  const srStatus = DOT_STATUS_LABELS[dotClass];
  if (srStatus) {
    const sr = document.createElement("span");
    sr.className = "sr-only";
    sr.textContent = ` (${srStatus})`;
    el.replaceChildren(document.createTextNode(`${label} `), dot, sr);
  } else {
    el.replaceChildren(document.createTextNode(`${label} `), dot);
  }
}

/**
 * Create a safe external link opening in a new tab with noopener/noreferrer.
 */
export function createExtLink(href, label, className = "inline-ext-link", title = "") {
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.className = className;
  if (title) a.title = title;
  a.textContent = label;
  return a;
}

/**
 * Build a category <select> using a cached template node for fast cloning across rows.
 */
export function buildCategorySelect(availableCategories, templateRef, selectedId, fallbackLabel, className, ariaLabel) {
  let sel;
  if (availableCategories.length > 0) {
    if (!templateRef.node || templateRef.node.options.length !== availableCategories.length) {
      const tpl = document.createElement("select");
      for (const c of availableCategories) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = c.name;
        tpl.appendChild(opt);
      }
      templateRef.node = tpl;
    }
    sel = templateRef.node.cloneNode(true);
    if (selectedId) {
      sel.value = selectedId;
    } else {
      const keepOpt = document.createElement("option");
      keepOpt.value = "";
      keepOpt.textContent = "— Keep current —";
      keepOpt.selected = true;
      if (typeof sel.insertBefore === "function" && sel.firstChild) {
        sel.insertBefore(keepOpt, sel.firstChild);
      } else {
        sel.appendChild(keepOpt);
      }
      sel.value = "";
    }
  } else {
    sel = document.createElement("select");
    const opt = document.createElement("option");
    opt.value = fallbackLabel;
    opt.textContent = fallbackLabel;
    opt.selected = true;
    sel.appendChild(opt);
  }
  sel.className = className;
  sel.setAttribute("aria-label", ariaLabel);
  return sel;
}

function redactDiagValue(val, depth = 0) {
  if (depth > 6 || val === null || val === undefined) return val;
  if (typeof val === "string") return redactDiagMessage(val);
  if (Array.isArray(val)) return val.map((item) => redactDiagValue(item, depth + 1));
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/(?:token|secret|password|cookie|authorization)/i.test(k) && typeof v === "string") {
        out[k] = "[redacted]";
      } else {
        out[k] = redactDiagValue(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

/**
 * Build redacted Monarch, retailer, and combined debug diagnostic payloads.
 */
export function buildRedactedDebugReports(data = {}, lastRetailerChecks = [], userAgent = "") {
  const version = getExtensionVersion();
  const recentErrors = Array.isArray(data.error_log)
    ? data.error_log.slice(-25).map((e) => redactDiagValue(e))
    : [];
  const errorsFor = (re) => recentErrors.filter(e => re.test(e.scope || ""));
  const monarchReport = {
    version,
    hasStoredToken: Boolean(data.monarch_token),
    storedTokenLen: data.monarch_token ? String(data.monarch_token).length : 0,
    contentScriptDiag: redactDiagValue(data.monarch_sync_diag || "NOT_INJECTED_YET"),
    clientDetectDiag: redactDiagValue(data.monarch_client_diag || null),
    lastGqlErrorDiag: redactDiagValue(data.monarch_gql_diag || null),
    recentErrors: errorsFor(/monarch/i),
  };
  const redactedChecks = Array.isArray(lastRetailerChecks)
    ? lastRetailerChecks.map((c) => ({
        id: c.id,
        displayName: c.displayName,
        authenticated: Boolean(c.authenticated),
        hasEmail: Boolean(c.email),
        reason: c.reason ? redactDiagMessage(c.reason) : null,
      }))
    : [];
  const retailerReport = {
    version,
    enabledConnectors: Array.isArray(data.enabled_connectors)
      ? data.enabled_connectors
      : ["amazon", "target", "shop_app", "walmart", "costco"],
    connectorChecks: redactedChecks,
    amazonDiag: redactDiagValue(data.amazon_diag || null),
    shopAppDiag: redactDiagValue(data.shop_app_diag || null),
    recentErrors: errorsFor(/registry|amazon|target|shop|walmart|costco|connector/i),
  };
  const fullReport = {
    version,
    ua: userAgent,
    monarch: monarchReport,
    retailers: retailerReport,
    recentErrors,
  };
  return { monarchReport, retailerReport, fullReport };
}

/**
 * Overlay cached per-retailer emails and last-scan counts from storage onto check rows.
 */
export async function hydrateRetailerChecksFromStorage(checks = [], browserAPI = null) {
  const api = browserAPI || globalThis.browser || globalThis.chrome;
  if (!Array.isArray(checks) || checks.length === 0 || !api?.storage?.local?.get) {
    return checks;
  }
  try {
    const data = await api.storage.local.get([
      "retailer_account_emails",
      "retailer_account_labels",
      "retailer_last_scan_counts",
    ]);
    const emails = data?.retailer_account_emails || {};
    const labels = data?.retailer_account_labels || {};
    const counts = data?.retailer_last_scan_counts || {};
    return checks.map((item) => {
      const enabled = item.enabled !== false;
      const email = enabled && item.authenticated ? (item.email || emails[item.id] || null) : null;
      const fallbackLabel = enabled && item.authenticated ? (labels[item.id] || null) : null;
      const rawIdent = item.userIdentifier && !/\bsession\b/i.test(String(item.userIdentifier)) ? item.userIdentifier : null;
      return {
        ...item,
        enabled,
        email,
        userIdentifier: enabled && item.authenticated ? (email || rawIdent || fallbackLabel || item.userIdentifier || null) : null,
        lastScanCount: typeof counts[item.id]?.count === "number" ? counts[item.id].count : item.lastScanCount ?? 0,
      };
    });
  } catch (_) {
    return checks;
  }
}

/**
 * Render per-retailer toggle + authentication status + account logout link + transaction count rows.
 */
export function renderRetailerStatusRows(
  containerEl,
  checks = [],
  signinUrls = {},
  { logoutUrls = RETAILER_LOGOUT_URLS, includeToggle = true } = {}
) {
  if (!containerEl) return;
  if (!Array.isArray(checks) || checks.length === 0) {
    containerEl.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of checks) {
    const enabled = item.enabled !== false;
    const dotClass = !enabled ? "dot-neutral" : item.authenticated ? "dot-ready" : "dot-warning";
    const statusText = !enabled ? "Disabled" : item.authenticated ? (item.userIdentifier || "Connected") : (item.reason || "Sign in required");
    const openUrl = safeHttpUrl(signinUrls[item.id] || RETAILER_SIGNIN_URLS[item.id]);
    const logoutUrl = safeHttpUrl(logoutUrls[item.id]);

    const row = document.createElement("div");
    row.className = "retailer-status-row";

    const leftSpan = document.createElement("span");
    leftSpan.className = "retailer-status-left";

    if (includeToggle) {
      const toggleLabel = document.createElement("label");
      toggleLabel.className = "retailer-row-toggle";
      toggleLabel.setAttribute("title", `Enable or disable ${item.displayName}`);

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.id = `connector-${item.id}`;
      checkbox.className = "connector-toggle-input";
      checkbox.value = item.id;
      checkbox.checked = enabled;
      checkbox.setAttribute("aria-label", `Enable ${item.displayName}`);
      toggleLabel.appendChild(checkbox);
      leftSpan.appendChild(toggleLabel);
    }

    const dot = document.createElement("span");
    dot.className = `status-dot ${dotClass}`;
    dot.setAttribute("aria-hidden", "true");
    leftSpan.appendChild(dot);

    if (openUrl) {
      const nameLink = createExtLink(openUrl, item.displayName, "retailer-name-link", `Open ${item.displayName}`);
      nameLink.setAttribute("aria-label", `Open ${item.displayName}`);
      leftSpan.appendChild(nameLink);
    } else {
      const nameText = document.createElement("span");
      nameText.className = "retailer-status-name";
      nameText.textContent = item.displayName;
      leftSpan.appendChild(nameText);
    }

    const metaSpan = document.createElement("span");
    metaSpan.className = "retailer-status-meta";
    if (enabled && item.authenticated) {
      const accountLabel = item.email || item.userIdentifier || "Connected";
      if (logoutUrl) {
        const logoutLink = createExtLink(
          logoutUrl,
          accountLabel,
          item.email ? "retailer-logout-link retailer-status-email" : "retailer-logout-link",
          `Sign out of ${item.displayName}`
        );
        logoutLink.setAttribute("aria-label", `Sign out of ${item.displayName} (${accountLabel})`);
        metaSpan.appendChild(logoutLink);
      } else {
        const emailSpan = document.createElement("span");
        emailSpan.className = item.email ? "retailer-status-email" : "retailer-status-note";
        emailSpan.title = accountLabel;
        emailSpan.textContent = accountLabel;
        metaSpan.appendChild(emailSpan);
      }
    } else {
      const noteSpan = document.createElement("span");
      noteSpan.className = "retailer-status-note";
      noteSpan.textContent = statusText;
      metaSpan.appendChild(noteSpan);
    }

    const txCount = typeof item.lastScanCount === "number" ? item.lastScanCount : 0;
    const countSpan = document.createElement("span");
    countSpan.className = "retailer-status-count tabular";
    countSpan.textContent = `${txCount} ${txCount === 1 ? "transaction" : "transactions"}`;
    metaSpan.appendChild(countSpan);

    row.append(leftSpan, metaSpan);
    frag.appendChild(row);
  }
  containerEl.replaceChildren(frag);
}

/**
 * Construct a manual MatchResult pairing an unmatched charge with a loaded receipt.
 */
export function buildManualLinkedMatch(ch, receipt, learnedCategoryRules = {}) {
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
  const match = new MatchResult({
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
  return { tx, match };
}

/**
 * Broadcast a Milkweed preference message directly to all open Monarch tabs
 * so background Safari/Firefox/Chrome tabs update immediately even if storage.onChanged lags.
 */
export async function broadcastMonarchPrefMessage(browserAPI, payload) {
  if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) return;
  const tabs = await browserAPI.tabs.query({
    url: ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"],
  });
  for (const tab of tabs || []) {
    if (!tab?.id) continue;
    try {
      await browserAPI.tabs.sendMessage(tab.id, payload);
    } catch (_) {
      // Tab may still be loading content scripts; storage.local + focus sync covers it
    }
  }
}

export function syncFormControlsFromStorageChanges(changes, controls = {}) {
  let connectorsChanged = false;
  if (!changes || typeof changes !== "object") return { connectorsChanged };
  if (changes.lookback_days?.newValue !== undefined && controls.lookbackSelect) {
    controls.lookbackSelect.value = String(changes.lookback_days.newValue);
  }
  if (changes.tolerance?.newValue !== undefined && controls.toleranceSelect) {
    const num = Number(changes.tolerance.newValue);
    if (Number.isFinite(num)) controls.toleranceSelect.value = num.toFixed(2);
  }
  if (changes.tolerance_days?.newValue !== undefined && controls.toleranceDaysSelect) {
    const days = Math.round(Number(changes.tolerance_days.newValue));
    if (Number.isFinite(days)) controls.toleranceDaysSelect.value = String(days);
  }
  if (changes.split_mode?.newValue && controls.splitModeSelect) {
    controls.splitModeSelect.value = String(changes.split_mode.newValue);
  }
  if (changes.auto_sync_tier1 !== undefined && controls.autoSyncToggle) {
    controls.autoSyncToggle.checked = Boolean(changes.auto_sync_tier1.newValue);
  }
  if (changes.custom_tag !== undefined && controls.customTagSelect) {
    const nextTag = changes.custom_tag.newValue ? String(changes.custom_tag.newValue) : "";
    const sel = controls.customTagSelect;
    if (nextTag && typeof sel.ownerDocument?.createElement === "function") {
      const hasOpt = Array.from(sel.options || sel.children || []).some((opt) => String(opt.value) === nextTag);
      if (!hasOpt) {
        const opt = sel.ownerDocument.createElement("option");
        opt.value = nextTag;
        opt.textContent = nextTag;
        sel.appendChild(opt);
      }
    }
    sel.value = nextTag;
  }
  if (Array.isArray(changes.enabled_connectors?.newValue) && controls.connectorCheckboxes) {
    const enabledSet = new Set(changes.enabled_connectors.newValue.map(String));
    for (const cb of controls.connectorCheckboxes) {
      const want = enabledSet.has(String(cb.value));
      if (Boolean(cb.checked) !== want) {
        cb.checked = want;
        connectorsChanged = true;
      }
    }
  }
  return { connectorsChanged };
}

export async function installAutoScanTrigger({ browserAPI, onAutoScan, onNavigateView, logDiag }) {
  const consumeIfFresh = async () => {
    try {
      const stored = await browserAPI?.storage?.local?.get?.([
        "milkweed_pending_autoscan",
        "milkweed_pending_view",
      ]);
      const pendingView = stored?.milkweed_pending_view;
      if (pendingView && typeof pendingView === "object") {
        await browserAPI?.storage?.local?.remove?.("milkweed_pending_view");
        if (pendingView.view && Date.now() - Number(pendingView.ts || 0) < 45_000) {
          onNavigateView?.(String(pendingView.view));
        }
      }
      const ts = Number(stored?.milkweed_pending_autoscan || 0);
      if (!ts) return false;
      await browserAPI?.storage?.local?.remove?.("milkweed_pending_autoscan");
      if (Date.now() - ts < 45_000) {
        onAutoScan?.();
        return true;
      }
    } catch (e) {
      logDiag?.("popup.autoScanTrigger", e);
    }
    return false;
  };

  browserAPI?.runtime?.onMessage?.addListener?.((msg, sender) => {
    if (msg?.type !== "MILKWEED_TRIGGER_AUTOSCAN") return false;
    if (sender?.id && browserAPI?.runtime?.id && sender.id !== browserAPI.runtime.id) return false;
    if (sender?.tab) return false;
    consumeIfFresh();
    return false;
  });

  await consumeIfFresh();
}

export const RETAILER_SIGNIN_URLS = Object.freeze({
  amazon: "https://www.amazon.com/your-orders/orders",
  target: "https://www.target.com/orders",
  shop_app: "https://shop.com/orders",
  walmart: "https://www.walmart.com/orders",
  costco: "https://www.costco.com/myaccount/#/app/4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf/ordersandpurchases",
});

export const RETAILER_LOGOUT_URLS = Object.freeze({
  amazon: "https://www.amazon.com/gp/flex/sign-out.html?path=%2Fgp%2Fyourstore%2Fhome&signIn=1&useRedirectOnSuccess=1&action=sign-out",
  target: "https://www.target.com/account",
  shop_app: "https://shop.com/account",
  walmart: "https://www.walmart.com/account",
  costco: "https://www.costco.com/Logoff",
});

export async function renderDebugPanelsFromStorage({
  enabled,
  browserAPI,
  lastRetailerChecks,
  userAgent,
  debugPanel,
  monarchDebugPanel,
  retailerDebugPanel,
  monarchDebugOutput,
  retailerDebugOutput,
  debugOutput,
}) {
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
      userAgent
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

export const MAP_EXTERNAL_ORIGINS = [
  "https://nominatim.openstreetmap.org/*",
  "https://tile.openstreetmap.org/*",
  "https://server.arcgisonline.com/*",
];

export function syncCheckAllToggleState(checkAllEl, listEl, checks = []) {
  if (!checkAllEl) return;
  const inputs = listEl?.querySelectorAll
    ? Array.from(listEl.querySelectorAll(".connector-toggle-input"))
    : [];
  const enabledCount = inputs.length > 0
    ? inputs.filter((cb) => cb.checked).length
    : checks.filter((c) => c.enabled !== false).length;
  const totalCount = inputs.length > 0 ? inputs.length : checks.length;
  checkAllEl.checked = totalCount > 0 && enabledCount === totalCount;
  checkAllEl.indeterminate = enabledCount > 0 && enabledCount < totalCount;
}

export function bindRetailerListControls({
  checkAllEl,
  listEl,
  feedbackEl,
  statusEl,
  registry,
  browserAPI,
  isSafari = false,
  getChecks = () => [],
  onUpdated,
} = {}) {
  if (checkAllEl) {
    checkAllEl.addEventListener("change", async () => {
      const wantAll = Boolean(checkAllEl.checked);
      const allConnectors = registry.getAll();
      if (wantAll) {
        const allOrigins = allConnectors.flatMap((c) => c.requiredOrigins || []);
        // Invoke permissions.request() synchronously before any await for Safari/Firefox user activation.
        if (allOrigins.length > 0 && browserAPI?.permissions?.request) {
          await Promise.resolve(
            globalThis.browser?.permissions?.request
              ? globalThis.browser.permissions.request({ origins: allOrigins }).catch(() => false)
              : new Promise((res) => browserAPI.permissions.request({ origins: allOrigins }, (g) => res(Boolean(g))))
          );
        }
        const nextIds = [];
        for (const c of allConnectors) {
          if (c.id === "amazon" || (await c.hasPermissions())) nextIds.push(c.id);
        }
        if (feedbackEl) {
          const missing = allConnectors.filter((c) => !nextIds.includes(c.id));
          feedbackEl.textContent = missing.length > 0
            ? `Host permission declined for ${missing.map((c) => c.displayName).join(", ")}.`
            : "";
          feedbackEl.hidden = missing.length === 0;
        }
        await registry.setEnabledConnectorIds(nextIds);
      } else {
        if (feedbackEl) {
          feedbackEl.textContent = "";
          feedbackEl.hidden = true;
        }
        await registry.setEnabledConnectorIds([]);
      }
      await onUpdated?.();
    });
  }

  if (listEl) {
    listEl.addEventListener("change", async (e) => {
      const cb = e.target?.closest?.("input.connector-toggle-input");
      if (!cb) return;
      if (cb.checked) {
        const connector = registry.get(cb.value);
        if (connector) {
          // Invoke requestPermissions() synchronously before await to keep browser user gesture.
          const granted = await connector.requestPermissions();
          if (!granted && !(await connector.hasPermissions())) {
            cb.checked = false;
            syncCheckAllToggleState(checkAllEl, listEl, getChecks());
            const declinedMsg = isSafari
              ? `Host permission for ${connector.displayName} was declined (in Safari, check Safari → Settings → Websites → Extensions).`
              : `Host permission for ${connector.displayName} was declined.`;
            if (statusEl) statusEl.textContent = declinedMsg;
            if (feedbackEl) {
              feedbackEl.textContent = declinedMsg;
              feedbackEl.hidden = false;
            }
            return;
          }
        }
      }
      if (feedbackEl) {
        feedbackEl.textContent = "";
        feedbackEl.hidden = true;
      }
      const checkedIds = Array.from(listEl.querySelectorAll("input.connector-toggle-input"))
        .filter((c) => c.checked)
        .map((c) => c.value);
      syncCheckAllToggleState(checkAllEl, listEl, getChecks());
      await registry.setEnabledConnectorIds(checkedIds);
      await onUpdated?.();
    });
  }
}

export function bindMapPermissionsToggle({ checkboxEl, browserAPI, logDiag }) {
  if (!checkboxEl || !browserAPI?.permissions) return;
  browserAPI.permissions
    .contains?.({ origins: MAP_EXTERNAL_ORIGINS })
    ?.then?.((granted) => {
      checkboxEl.checked = Boolean(granted);
    })
    ?.catch?.((e) => logDiag?.("popup.mapPerm.init", e));

  checkboxEl.addEventListener("change", () => {
    if (checkboxEl.checked) {
      // Invoke request() synchronously before any await so browser user activation is preserved
      Promise.resolve(browserAPI.permissions.request?.({ origins: MAP_EXTERNAL_ORIGINS }))
        .then((granted) => {
          checkboxEl.checked = Boolean(granted);
        })
        .catch((e) => {
          checkboxEl.checked = false;
          logDiag?.("popup.mapPerm.request", e);
        });
    } else {
      Promise.resolve(browserAPI.permissions.remove?.({ origins: MAP_EXTERNAL_ORIGINS }))
        .catch((e) => logDiag?.("popup.mapPerm.remove", e));
    }
  });
}
