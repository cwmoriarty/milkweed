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
