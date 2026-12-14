import { MatchResult, Transaction, TransactionUpdate, MatchTier } from "../engine/models.js";
import { formatReceiptNote, inferItemCategory } from "../engine/matcher.js";

/**
 * Shared, DOM-light helpers for the Milkweed popup.
 */

/**
 * Escape a value for safe insertion into HTML.
 */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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

function csvCell(value) {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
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
      csvCell(amtStr),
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

/**
 * Render a status pill with its status dot placed to the right of the label (no innerHTML).
 */
export function setStatusPill(el, label, dotClass) {
  if (!el) return;
  const dot = document.createElement("span");
  dot.className = `status-dot ${dotClass}`;
  el.replaceChildren(document.createTextNode(`${label} `), dot);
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
    if (selectedId) sel.value = selectedId;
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

/**
 * Build redacted Monarch, retailer, and combined debug diagnostic payloads.
 */
export function buildRedactedDebugReports(data = {}, lastRetailerChecks = [], userAgent = "") {
  const version = getExtensionVersion();
  const recentErrors = Array.isArray(data.error_log) ? data.error_log.slice(-25) : [];
  const errorsFor = (re) => recentErrors.filter(e => re.test(e.scope || ""));
  const monarchReport = {
    version,
    hasStoredToken: Boolean(data.monarch_token),
    storedTokenLen: data.monarch_token ? String(data.monarch_token).length : 0,
    contentScriptDiag: data.monarch_sync_diag || "NOT_INJECTED_YET",
    clientDetectDiag: data.monarch_client_diag || null,
    lastGqlErrorDiag: data.monarch_gql_diag || null,
    recentErrors: errorsFor(/monarch/i),
  };
  const redactedChecks = Array.isArray(lastRetailerChecks)
    ? lastRetailerChecks.map((c) => ({
        id: c.id,
        displayName: c.displayName,
        authenticated: Boolean(c.authenticated),
        hasEmail: Boolean(c.email),
        reason: c.reason || null,
      }))
    : [];
  const retailerReport = {
    version,
    enabledConnectors: Array.isArray(data.enabled_connectors) ? data.enabled_connectors : ["amazon"],
    connectorChecks: redactedChecks,
    amazonDiag: data.amazon_diag || null,
    shopAppDiag: data.shop_app_diag || null,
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
    const data = await api.storage.local.get(["retailer_account_emails", "retailer_last_scan_counts"]);
    const emails = data?.retailer_account_emails || {};
    const counts = data?.retailer_last_scan_counts || {};
    return checks.map((item) => ({
      ...item,
      email: item.authenticated ? (item.email || emails[item.id] || null) : null,
      lastScanCount: typeof counts[item.id]?.count === "number" ? counts[item.id].count : item.lastScanCount ?? null,
    }));
  } catch (_) {
    return checks;
  }
}

/**
 * Render per-retailer authentication status rows into containerEl.
 */
export function renderRetailerStatusRows(containerEl, checks = [], signinUrls = {}) {
  if (!containerEl) return;
  if (!Array.isArray(checks) || checks.length === 0) {
    containerEl.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of checks) {
    const dotClass = item.authenticated ? "dot-ready" : "dot-warning";
    const statusText = item.authenticated ? "Connected" : (item.reason || "Sign in required");
    const openUrl = safeHttpUrl(signinUrls[item.id]);

    const row = document.createElement("div");
    row.className = "retailer-status-row";

    const nameSpan = document.createElement("span");
    nameSpan.className = "retailer-status-name";
    setStatusPill(nameSpan, item.displayName, dotClass);

    const metaSpan = document.createElement("span");
    metaSpan.className = "retailer-status-meta";
    if (item.authenticated && item.email) {
      const emailSpan = document.createElement("span");
      emailSpan.className = "retailer-status-email";
      emailSpan.title = item.email;
      emailSpan.textContent = item.email;
      metaSpan.appendChild(emailSpan);
    } else {
      metaSpan.appendChild(document.createTextNode(statusText));
    }
    if (typeof item.lastScanCount === "number") {
      const countSpan = document.createElement("span");
      countSpan.className = "retailer-status-count tabular";
      countSpan.textContent = `${item.lastScanCount} loaded`;
      metaSpan.appendChild(countSpan);
    }
    if (openUrl) {
      metaSpan.appendChild(document.createTextNode(" "));
      const link = createExtLink(openUrl, "Open ↗", "inline-ext-link", `Open ${item.displayName}`);
      link.setAttribute("aria-label", `Open ${item.displayName}`);
      metaSpan.appendChild(link);
    }

    row.append(nameSpan, metaSpan);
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
