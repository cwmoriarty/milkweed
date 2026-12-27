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

function formatPaymentMethodLabel(pm) {
  if (!pm) return "";
  if (typeof pm === "string") return pm;
  if (typeof pm === "object") {
    const brand = String(pm.cardBrand || pm.brand || pm.type || "").trim();
    const last4 = String(pm.last4 || "").trim();
    if (brand && last4) return `${brand} ••••${last4}`;
    if (last4) return `••••${last4}`;
    return brand;
  }
  return String(pm);
}

function resolveCategoryDisplay(val, availableCategories = []) {
  if (!val) return "";
  const str = String(val);
  const found = (availableCategories || []).find((c) => String(c?.id) === str);
  return found?.name || str;
}

function formatDateIso(d) {
  if (!d) return "";
  if (d instanceof Date) return !isNaN(d.getTime()) ? d.toISOString().split("T")[0] : "";
  return String(d).split("T")[0];
}

/**
 * Build the CPA-grade itemized audit CSV for a list of MatchResult objects.
 */
export function buildMatchesCsv(matches = [], availableCategories = []) {
  const headers = [
    "Monarch Date",
    "Monarch Amount",
    "Receipt Date",
    "Merchant",
    "Order ID",
    "Payment Method",
    "Item",
    "Qty",
    "Unit Price",
    "Subtotal",
    "Tax",
    "Shipping",
    "Tip",
    "Gift Card",
    "Receipt Total",
    "Tier",
    "Category",
    "Status",
    "Order URL",
  ];
  const rows = [headers.join(",")];
  for (const match of matches) {
    const order = match.order || {};
    const txs = Array.isArray(match.transactions) ? match.transactions : [];
    const dateStr = txs.map((t) => formatDateIso(t.date)).filter(Boolean).join("; ");
    const amtStr =
      txs.length === 1
        ? (txs[0].isCredit ? "" : "-") + Number(txs[0].absAmount || 0).toFixed(2)
        : txs.map((t) => (t.isCredit ? "+" : "-") + Number(t.absAmount || 0).toFixed(2)).join("; ");
    const orderDateStr = formatDateIso(order.orderDate);
    const pmStr = formatPaymentMethodLabel(order.paymentMethod);
    const fallbackCat =
      match.selectedCategoryName ||
      resolveCategoryDisplay(match.selectedCategoryId || match.categoryId, availableCategories) ||
      "Shopping";
    const statusLabel =
      match.syncState === "synced" || match.syncState === "split"
        ? "Synced"
        : match.syncState === "failed"
          ? "Failed"
          : match.tier === "Near Match"
            ? "Needs Review"
            : "Ready";
    const items = Array.isArray(order.items) && order.items.length > 0 ? order.items : [{ name: order.merchantName || "Order", quantity: 1, unitPrice: order.totalAmount }];
    items.forEach((item, idx) => {
      const unitPrice = item.unitPrice ?? item.price;
      const itemCat =
        (Array.isArray(match.itemCategories) && match.itemCategories[idx]
          ? resolveCategoryDisplay(match.itemCategories[idx], availableCategories)
          : null) || fallbackCat;
      const isFirst = idx === 0;
      rows.push(
        [
          csvCell(dateStr),
          csvCell(isFirst ? amtStr : "", { allowSignedNumber: true }),
          csvCell(orderDateStr),
          csvCell(order.merchantName || "Retail"),
          csvCell(order.orderId || ""),
          csvCell(pmStr),
          csvCell(item.name || item.title || ""),
          csvCell(String(item.quantity || 1), { allowSignedNumber: true }),
          csvCell(unitPrice != null && Number.isFinite(Number(unitPrice)) ? Number(unitPrice).toFixed(2) : "", { allowSignedNumber: true }),
          csvCell(isFirst && order.subtotal != null ? Number(order.subtotal).toFixed(2) : "", { allowSignedNumber: true }),
          csvCell(isFirst && order.tax != null ? Number(order.tax).toFixed(2) : "", { allowSignedNumber: true }),
          csvCell(isFirst && order.shipping != null ? Number(order.shipping).toFixed(2) : "", { allowSignedNumber: true }),
          csvCell(isFirst && order.tip != null ? Number(order.tip).toFixed(2) : "", { allowSignedNumber: true }),
          csvCell(isFirst && order.giftCardAmount != null ? Number(order.giftCardAmount).toFixed(2) : "", { allowSignedNumber: true }),
          csvCell(isFirst && order.totalAmount != null ? Number(order.totalAmount).toFixed(2) : "", { allowSignedNumber: true }),
          csvCell(match.tier || ""),
          csvCell(itemCat),
          csvCell(statusLabel),
          csvCell(safeHttpUrl(order.orderUrl)),
        ].join(",")
      );
    });
  }
  return rows.join("\n");
}

export function downloadMatchesCsv(matches = [], availableCategories = []) {
  if (!Array.isArray(matches) || matches.length === 0) return;
  const blob = new Blob([buildMatchesCsv(matches, availableCategories)], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `milkweed-cpa-ledger-${new Date().toISOString().split("T")[0]}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function printPopupReconciliationLedger(matches = [], { availableCategories = [], lookbackLabel = "60 days" } = {}) {
  if (!Array.isArray(matches) || matches.length === 0) return;
  const w = window.open("", "_blank", "width=960,height=740");
  if (!w || !w.document) return;
  const doc = w.document;
  doc.open();
  doc.close();
  doc.title = "Milkweed Reconciliation Ledger";
  const style = doc.createElement("style");
  style.textContent = `
    @page { margin: 14mm; }
    * { box-sizing: border-box; }
    body { font-family: Georgia, "Iowan Old Style", serif; color: #1f1b16; background: #fcf9f2; margin: 0; padding: 24px 28px; }
    .head { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px double #855817; padding-bottom: 10px; margin-bottom: 14px; gap: 12px; }
    .head h1 { margin: 0; font-size: 24px; font-weight: 500; }
    .meta { font: 500 11.5px ui-monospace, Menlo, monospace; color: #5e554a; }
    .actions { display: flex; gap: 8px; margin-bottom: 14px; }
    .btn { font: 600 12.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 6px 12px; border-radius: 3px; border: 1px solid #d7cebe; background: #2d6a4f; color: #fff; cursor: pointer; }
    .btn-sec { background: #f6f0e4; color: #1f1b16; }
    table { width: 100%; border-collapse: collapse; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 12px; }
    th, td { padding: 7px 8px; border-bottom: 1px solid #e6dfd0; text-align: left; vertical-align: top; }
    th { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; color: #5e554a; border-bottom: 1.5px solid #c9c0b0; }
    .num { text-align: right; font-family: ui-monospace, Menlo, monospace; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .sub { display: block; font-size: 10.5px; color: #5e554a; margin-top: 2px; }
    tr { break-inside: avoid; }
    .stamp { display: inline-block; padding: 1px 5px; border-radius: 2px; font-size: 10px; font-weight: 700; letter-spacing: 0.04em; border: 1px solid; }
    .stamp-ok { color: #23533d; border-color: #2d6a4f; background: rgba(45,106,79,0.09); }
    .stamp-warn { color: #855817; border-color: #855817; background: rgba(133,88,23,0.09); }
    .stamp-err { color: #b91c1c; border-color: #b91c1c; background: rgba(185,28,28,0.09); }
    tfoot td { font-weight: 700; border-top: 2px solid #855817; background: #f6f0e4; }
    @media print { .actions { display: none !important; } body { background: #fff; padding: 0; } }
  `;
  doc.head.appendChild(style);

  const actions = doc.createElement("div");
  actions.className = "actions";
  const printBtn = doc.createElement("button");
  printBtn.type = "button";
  printBtn.className = "btn";
  printBtn.textContent = "Print / Save PDF";
  printBtn.addEventListener("click", () => w.print());
  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn btn-sec";
  closeBtn.textContent = "Close";
  closeBtn.addEventListener("click", () => w.close());
  actions.append(printBtn, closeBtn);
  doc.body.appendChild(actions);

  const head = doc.createElement("header");
  head.className = "head";
  const h1 = doc.createElement("h1");
  h1.textContent = "Milkweed Reconciliation Ledger";
  const meta = doc.createElement("span");
  meta.className = "meta";
  meta.textContent = `${new Date().toISOString().slice(0, 10)} · Window: ${lookbackLabel} · ${matches.length} records`;
  head.append(h1, meta);
  doc.body.appendChild(head);

  const table = doc.createElement("table");
  const thead = doc.createElement("thead");
  const htr = doc.createElement("tr");
  for (const [label, cls] of [["Monarch Charge", "num"], ["Receipt", "num"], ["Store & Items", ""], ["Category", ""], ["Status", ""]]) {
    const th = doc.createElement("th");
    if (cls) th.className = cls;
    th.textContent = label;
    htr.appendChild(th);
  }
  thead.appendChild(htr);
  table.appendChild(thead);

  const tbody = doc.createElement("tbody");
  let sumMonarch = 0;
  let sumReceipt = 0;
  for (const m of matches) {
    const tr = doc.createElement("tr");
    const txs = Array.isArray(m.transactions) ? m.transactions : [];
    const signedTxSum = txs.reduce((s, t) => s + (t.isCredit ? Math.abs(t.absAmount || 0) : -Math.abs(t.absAmount || 0)), 0);
    sumMonarch += signedTxSum;
    const recAmt = Number(m.order?.netChargedAmount ?? m.order?.totalAmount ?? 0);
    sumReceipt += recAmt;

    const tdM = doc.createElement("td");
    tdM.className = "num";
    tdM.textContent = `${signedTxSum >= 0 ? "+" : "-"}$${Math.abs(signedTxSum).toFixed(2)}`;
    const mDate = doc.createElement("span");
    mDate.className = "sub";
    mDate.textContent = txs.map((t) => formatDateIso(t.date)).filter(Boolean).join(", ");
    tdM.appendChild(mDate);

    const tdR = doc.createElement("td");
    tdR.className = "num";
    tdR.textContent = `$${recAmt.toFixed(2)}`;
    const rDate = doc.createElement("span");
    rDate.className = "sub";
    rDate.textContent = formatDateIso(m.order?.orderDate);
    tdR.appendChild(rDate);

    const tdD = doc.createElement("td");
    const storeStrong = doc.createElement("strong");
    storeStrong.textContent = `${m.order?.merchantName || "Retail"} #${m.order?.orderId || ""}`;
    tdD.appendChild(storeStrong);
    const itemsText = (m.order?.items || []).map((i) => `${i.quantity || 1}× ${i.name || i.title || ""}`).join(" · ");
    if (itemsText) {
      const subItems = doc.createElement("span");
      subItems.className = "sub";
      subItems.textContent = itemsText;
      tdD.appendChild(subItems);
    }

    const tdC = doc.createElement("td");
    tdC.textContent =
      m.selectedCategoryName ||
      resolveCategoryDisplay(m.selectedCategoryId || m.categoryId, availableCategories) ||
      "Shopping";

    const tdS = doc.createElement("td");
    const stamp = doc.createElement("span");
    if (m.syncState === "failed") {
      stamp.className = "stamp stamp-err";
      stamp.textContent = "FAILED";
    } else if (m.tier === "Near Match") {
      stamp.className = "stamp stamp-warn";
      stamp.textContent = "REVIEW";
    } else if (m.syncState === "synced" || m.syncState === "split") {
      stamp.className = "stamp stamp-ok";
      stamp.textContent = "SYNCED";
    } else {
      stamp.className = "stamp stamp-ok";
      stamp.textContent = "READY";
    }
    tdS.appendChild(stamp);

    tr.append(tdM, tdR, tdD, tdC, tdS);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  const tfoot = doc.createElement("tfoot");
  const ftr = doc.createElement("tr");
  const f1 = doc.createElement("td");
  f1.className = "num";
  f1.textContent = `${sumMonarch >= 0 ? "+" : "-"}$${Math.abs(sumMonarch).toFixed(2)}`;
  const f2 = doc.createElement("td");
  f2.className = "num";
  f2.textContent = `$${sumReceipt.toFixed(2)}`;
  const f3 = doc.createElement("td");
  f3.colSpan = 3;
  f3.textContent = `Total (${matches.length} matched records)`;
  ftr.append(f1, f2, f3);
  tfoot.appendChild(ftr);
  table.appendChild(tfoot);
  doc.body.appendChild(table);
}

export function syncFilterEmptyRow(matchesTbody, visibleCount, totalCount, onClearFilters) {
  if (!matchesTbody) return;
  const existing = matchesTbody.querySelector?.("tr.filter-empty-row");
  if (visibleCount > 0 || totalCount === 0) {
    existing?.remove?.();
    return;
  }
  if (existing) return;
  const tr = document.createElement("tr");
  tr.className = "filter-empty-row";
  const td = document.createElement("td");
  td.colSpan = 7;
  td.className = "filter-empty-cell";
  const msg = document.createElement("span");
  msg.textContent = "No matches fit the current filter.";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-secondary btn-xs";
  btn.textContent = "Clear filters";
  btn.addEventListener("click", () => onClearFilters?.());
  td.append(msg, btn);
  tr.appendChild(td);
  matchesTbody.appendChild(tr);
}

export function formatLookbackOptionLabel(lookbackSelect, daysOverride = null) {
  if (daysOverride !== null && daysOverride !== undefined && lookbackSelect) {
    const matchOpt = Array.from(lookbackSelect.options || []).find((o) => Number(o.value) === Number(daysOverride));
    return matchOpt ? matchOpt.text : `${daysOverride} days`;
  }
  return lookbackSelect?.options?.[lookbackSelect.selectedIndex]?.text || `${lookbackSelect?.value || 60} days`;
}

export function formatScanSummaryMessage(counts, total) {
  if (!counts) return `Matched ${total} orders.`;
  const parts = [`${counts.direct || 0} direct`, `${counts.split || 0} split`];
  if (counts.tip) parts.push(`${counts.tip} tip`);
  parts.push(`${counts.refund || 0} refund`);
  return `Matched ${total} orders (${parts.join(", ")}).`;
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
