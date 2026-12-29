/**
 * Pure helpers for MonarchClient (GraphQL error pinpointing, retry timing,
 * search-root computation, and receipt note merging).
 */

export function extractOperationName(query) {
  const m = String(query || "").match(/(?:query|mutation|subscription)\s+([A-Za-z0-9_]+)/);
  return m ? m[1] : null;
}

export function isMutationOperation(query) {
  const stripped = String(query || "")
    .replace(/#[^\n]*/g, "")
    .replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"/g, '""')
    .trim();
  if (!stripped) return false;
  return /^(?:mutation|subscription)\b/i.test(stripped) || /\b(?:mutation|subscription)\s+[A-Za-z0-9_]*\s*[({]/i.test(stripped);
}

export function formatLocalIsoDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseRetryAfterSeconds(retryAfterHeader, fallbackSec = 5, maxSec = 300) {
  if (retryAfterHeader != null && retryAfterHeader !== "") {
    const raw = String(retryAfterHeader).trim();
    const numeric = Number.parseFloat(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.min(maxSec, Math.max(1, Math.ceil(numeric)));
    }
    const parsedDate = Date.parse(raw);
    if (!Number.isNaN(parsedDate)) {
      const deltaSec = Math.ceil((parsedDate - Date.now()) / 1000);
      if (deltaSec > 0) return Math.min(maxSec, Math.max(1, deltaSec));
    }
  }
  return Math.min(maxSec, Math.max(1, Math.ceil(fallbackSec || 5)));
}

export function pinpointGraphQLErrors(query, responseText) {
  const lines = String(query || "").split("\n");
  const pinpointed = [];
  try {
    const parsed = JSON.parse(responseText || "{}");
    for (const err of parsed?.errors || []) {
      const msg = err?.message || "GraphQL error";
      const locs = Array.isArray(err?.locations) ? err.locations : [];
      if (locs.length === 0) {
        pinpointed.push(msg);
        continue;
      }
      for (const loc of locs) {
        const ln = Number(loc?.line || 0);
        const col = Number(loc?.column || 0);
        const srcLine = ln >= 1 && ln <= lines.length ? lines[ln - 1].trim() : "<out-of-range>";
        pinpointed.push(`L${ln}:${col} [${srcLine}] -> ${msg}`);
      }
    }
  } catch (_) {
    // Non-JSON error body: nothing to pinpoint
  }
  return pinpointed;
}

export function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function isTransientHttpStatus(status) {
  return status === 0 || status === 429 || status === 502 || status === 503 || status === 504;
}

export function formatCompactCount(n) {
  const num = Number(n) || 0;
  if (num >= 10000) return `~${Math.round(num / 1000)}k`;
  if (num >= 1000) return `~${(num / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(num);
}

/**
 * Resolve the Monarch transaction scan ceiling based on lookback window.
 * High-volume households (>50k transactions over 5 years) need larger caps
 * so older charges aren't silently dropped.
 */
export function resolveMonarchTransactionCap(daysBack, baseCap = 3000) {
  const d = Number(daysBack) || 60;
  if (d > 1825) return 75_000;
  if (d > 1095) return 50_000;
  if (d > 365) return 25_000;
  if (d > 90) return 10_000;
  return baseCap;
}

/**
 * Compute a minimal set of substring search roots from merchant patterns so multi-year
 * Monarch scans can filter server-side instead of paging through tens of thousands of rows.
 * Returns null if any active short prefix (like `"sp *"`) would be dropped and must be matched client-side.
 */
export function computeMinimalSearchRoots(patterns = []) {
  const cleaned = [];
  for (const raw of patterns || []) {
    const s = String(raw || "")
      .toLowerCase()
      .replace(/[*]/g, "")
      .trim();
    if (s.length < 3) continue;
    cleaned.push(s);
  }
  cleaned.sort((a, b) => a.length - b.length || a.localeCompare(b));

  const roots = [];
  for (const cand of cleaned) {
    if (roots.some(r => cand.includes(r))) continue;
    roots.push(cand);
  }
  return roots;
}

/**
 * Word-boundary safe merchant pattern matching for Monarch transactions.
 * Short patterns (<= 3 chars like "aws", "sp ", "on") require token boundaries so
 * "aws" never matches "Shaw's" and "sp " never matches "Crisp Salad".
 */
export function matchesRetailMerchantPattern(combinedLower, rawPattern) {
  const pat = String(rawPattern || "").toLowerCase();
  if (!pat) return false;
  if (pat === "sp *" || pat === "sp ") {
    return /(?:^|[\s\-_/])sp\s*(?:\*|\s)/.test(combinedLower);
  }
  const trimmed = pat.replace(/[*]/g, "").trim();
  if (!trimmed) return false;
  if (trimmed.length <= 3) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, "i").test(combinedLower);
  }
  return combinedLower.includes(trimmed);
}

export const CATEGORY_ALIAS_MAP = Object.freeze({
  "pet food & supplies": ["pets", "pet care", "pet supplies", "pet food"],
  "healthcare & medical": ["medical", "health", "healthcare", "pharmacy", "doctor"],
  "kids & baby": ["child care", "baby", "kids", "children", "family"],
  "auto maintenance": ["auto & transport", "auto", "car maintenance", "automotive"],
  "gas": ["gas & fuel", "gas", "fuel", "auto & transport"],
  "home supplies": ["home", "household", "home improvement", "shopping"],
  "personal care": ["personal", "beauty", "health & wellness", "toiletries"],
  "books": ["books & media", "education", "entertainment"],
  "subscriptions": ["streaming", "entertainment", "software"],
  "office supplies": ["office", "business", "electronics & software"],
  "electronics": ["electronics & software", "technology", "shopping"],
  "electronics & software": ["electronics", "technology", "software"],
  "clothing": ["clothing & accessories", "apparel", "shopping"],
  "dining & coffee": ["restaurants & bars", "coffee shops", "dining", "restaurants", "food & dining"],
});

export function resolveMonarchCategoryFromMap(categoryCache, categoryIdOrName) {
  if (!categoryIdOrName || !(categoryCache instanceof Map) || categoryCache.size === 0) return null;
  const raw = String(categoryIdOrName).trim();
  const lower = raw.toLowerCase();
  if (categoryCache.has(lower)) return categoryCache.get(lower);

  for (const id of categoryCache.values()) {
    if (id === raw) return id;
  }

  // Exact alias match first (e.g. "Pet Food & Supplies" -> "Pets", "Healthcare & Medical" -> "Medical")
  const aliases = CATEGORY_ALIAS_MAP[lower] || [];
  for (const alias of aliases) {
    if (categoryCache.has(alias)) return categoryCache.get(alias);
  }

  // Word-boundary prefix match (never let 1-3 char custom categories like "C" or "Sub" hijack unrelated categories)
  for (const [name, id] of categoryCache.entries()) {
    const minLen = Math.min(name.length, lower.length);
    if (minLen < 4) continue;
    if (
      (name.startsWith(lower) && (name.length === lower.length || /[\s&/-]/.test(name[lower.length]))) ||
      (lower.startsWith(name) && (lower.length === name.length || /[\s&/-]/.test(lower[name.length])))
    ) {
      return id;
    }
  }
  return null;
}

export function parseMonarchJsonText(text, operationName = "query") {
  const raw = String(text || "").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    const looksHtml = /^<!doctype|^<html|^<\?/i.test(raw);
    const err = new Error(
      looksHtml
        ? "Monarch returned an HTML page instead of GraphQL JSON (session expired or security check). Refresh Monarch and retry."
        : `Monarch returned invalid JSON for ${operationName || "query"}.`
    );
    err.status = looksHtml ? 401 : 502;
    err.code = looksHtml ? "MONARCH_AUTH_FAILED" : "MONARCH_BAD_RESPONSE";
    throw err;
  }
}

export async function detectMonarchSessionCookie(browserAPI) {
  if (!browserAPI?.cookies?.getAll) return false;
  const nowSec = Date.now() / 1000;
  for (const domain of ["monarch.com", "monarchmoney.com"]) {
    try {
      const cookies = await browserAPI.cookies.getAll({ domain });
      for (const c of cookies || []) {
        if (!c?.value || c.value.length < 16) continue;
        if (typeof c.expirationDate === "number" && c.expirationDate > 0 && c.expirationDate < nowSec) continue;
        const lower = String(c.name || "").toLowerCase();
        if (lower === "session_id" || lower === "sessionid" || lower.includes("auth") || lower.includes("token")) {
          if (lower.includes("csrf") || lower.includes("xsrf")) continue;
          return true;
        }
      }
    } catch (_) {
      // ignore cookie probe errors
    }
  }
  return false;
}

export async function openSilentMonarchProxyTab(browserAPI, signal = null) {
  if (!browserAPI?.tabs?.create) return null;
  if (signal?.aborted) return null;
  let tab = null;
  try {
    tab = await browserAPI.tabs.create({ url: "https://app.monarch.com/dashboard", active: false });
  } catch (_) {
    return null;
  }
  if (!tab?.id) return null;
  const tabId = tab.id;
  if (tab.status === "complete") return tabId;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poller);
      browserAPI.tabs?.onUpdated?.removeListener?.(onUpdated);
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info?.status === "complete") finish();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, 10_000);
    const poller = setInterval(async () => {
      try {
        const cur = await browserAPI.tabs?.get?.(tabId);
        if (!cur || cur.status === "complete") finish();
      } catch (_) {
        finish();
      }
    }, 250);
    browserAPI.tabs?.onUpdated?.addListener?.(onUpdated);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
  if (signal?.aborted) {
    try {
      await browserAPI.tabs?.remove?.(tabId);
    } catch (_) {
      // Best effort cleanup when aborted mid-load
    }
    return null;
  }
  return tabId;
}

export async function inspectMonarchCookiesForToken(browserAPI, diag) {
  if (!browserAPI?.cookies?.getAll) return null;
  const nowSec = Date.now() / 1000;
  for (const domain of ["monarch.com", "monarchmoney.com"]) {
    try {
      const cookies = await browserAPI.cookies.getAll({ domain });
      for (const c of cookies || []) {
        const lower = (c.name || "").toLowerCase();
        diag.cookiesSeen.push({
          domain: c.domain,
          name: c.name,
          httpOnly: Boolean(c.httpOnly),
          sameSite: c.sameSite || null,
          len: (c.value || "").length,
        });
        if (typeof c.expirationDate === "number" && c.expirationDate > 0 && c.expirationDate < nowSec) continue;
        if (lower.includes("csrf") || lower.includes("xsrf")) continue;
        if ((lower.includes("token") || lower.includes("auth")) && c.value && c.value.length > 20) {
          return { value: c.value, httpOnly: Boolean(c.httpOnly) };
        }
      }
    } catch (e) {
      diag.cookiesSeen.push({ domain, err: e?.message || String(e) });
    }
  }
  return null;
}

export async function fetchMonarchCsrfCookie(browserAPI, preferredDomain = "monarch.com", onErr = null) {
  if (!browserAPI?.cookies?.getAll) return null;
  const domains = preferredDomain === "monarchmoney.com"
    ? ["monarchmoney.com", "monarch.com"]
    : ["monarch.com", "monarchmoney.com"];
  for (const domain of domains) {
    try {
      const cookies = await browserAPI.cookies.getAll({ domain });
      const csrf = (cookies || []).find(c => c.name.toLowerCase() === "csrftoken" && c.value);
      if (csrf?.value) return csrf.value;
    } catch (e) { onErr?.(e); }
  }
  return null;
}

export function extractLiveSchemaSummary(data) {
  const allTxField = (data?.queryType?.fields || []).find(f => f.name === "allTransactions");
  const connFields =
    allTxField?.type?.fields ||
    allTxField?.type?.ofType?.fields ||
    data?.allTxConn?.fields ||
    [];
  const resultsField = connFields.find(f => f.name === "results");
  return { ok: true, allTransactionsArgs: (allTxField?.args || []).map(a => a.name), connFieldNames: connFields.map(f => f.name), resultsArgs: (resultsField?.args || []).map(a => a.name), txFieldNames: (data?.txType?.fields || []).map(f => f.name), filterInputNames: (data?.filterInput?.inputFields || []).map(f => f.name), updateInputNames: (data?.updateInput?.inputFields || []).map(f => f.name) };
}

export function findCoveringMonarchWindow(candidates, { startDate, endDate, searchRoots = [] }) {
  return (candidates || []).find(({ key: k, data: d }) => {
    if (k === "monarch:official_retail_orders" || k.startsWith("monarch:range:")) return false;
    if (!d || d.truncated || !Array.isArray(d.rows) || !d.startDate || !d.endDate) return false;
    if (d.startDate > startDate || d.endDate < endDate) return false;
    if (Array.isArray(d.filteredByRoots)) {
      const cov = new Set(d.filteredByRoots);
      return searchRoots.every(r => cov.has(r));
    }
    return true;
  }) || null;
}

/**
 * Preserve any handwritten user note in Monarch above a `---` divider when syncing a receipt note.
 * Only replaces an existing `---` suffix or leading block when it carries a Milkweed receipt signature,
 * so handwritten notes containing `---` or starting with `2 x ...` are never truncated or overwritten.
 */
function looksLikeMilkweedReceiptBlock(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (/https?:\/\/(?:www\.)?(?:amazon|target|walmart|costco|shop)\.(?:com|app)\//i.test(s)) return true;
  if (/\bOrder\s*#[A-Za-z0-9-]{4,}/i.test(s)) return true;
  if (/^(?:Shipment\s+\d+\s+of\s+\d+:|Refund\s*\/\s*Return:|Delivery\s+Tip:)/i.test(s) && /(?:\$\d|Order\s*#|https?:\/\/)/i.test(s)) {
    return true;
  }
  if (/^\d+\s*[x×]\s+.+(?:\(\$\d|\$\d+\.\d{2})/im.test(s)) return true;
  return false;
}

export function mergeReceiptNoteWithExisting(existingNotes = "", receiptNote = "") {
  const existing = String(existingNotes || "").trim();
  const incoming = String(receiptNote || "").trim();
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (existing.includes(incoming)) return existing;

  const dividerIdx = existing.lastIndexOf("\n---\n");
  if (dividerIdx !== -1) {
    const userPrefix = existing.slice(0, dividerIdx).trim();
    const suffix = existing.slice(dividerIdx + 5).trim();
    if (looksLikeMilkweedReceiptBlock(suffix)) {
      return userPrefix ? `${userPrefix}\n---\n${incoming}` : incoming;
    }
  }

  if (looksLikeMilkweedReceiptBlock(existing)) {
    return incoming;
  }
  return `${existing}\n---\n${incoming}`;
}

export function throwIfMutationErrors(payload, operationName) {
  const errs = payload?.errors;
  if (!errs) return;
  const items = Array.isArray(errs) ? errs : [errs];
  const parts = [];
  for (const err of items) {
    if (!err) continue;
    if (Array.isArray(err.fieldErrors)) {
      for (const fe of err.fieldErrors) {
        const msgs = Array.isArray(fe?.messages) ? fe.messages.join(", ") : "";
        if (fe?.field && msgs) parts.push(`${fe.field}: ${msgs}`);
        else if (msgs) parts.push(msgs);
      }
    }
    if (err.message) {
      parts.push(err.message);
    } else if (Array.isArray(err.messages) && err.messages.length > 0) {
      const msgs = err.messages.join(", ");
      parts.push(err.field ? `${err.field}: ${msgs}` : msgs);
    }
  }
  if (parts.length === 0) return;
  throw new Error(`${operationName} failed: ${parts.join("; ")}`);
}

export function buildDynamicTransactionsSpec(schema) {
  if (!schema?.ok) return null;
  const allTxArgs = new Set(schema.allTransactionsArgs || []);
  const resArgs = new Set(schema.resultsArgs || []);
  const txFields = new Set(schema.txFieldNames || []);
  const filterFields = new Set(schema.filterInputNames || []);
  const connFields = new Set(schema.connFieldNames || []);

  const varDefs = [];
  const allTxCallArgs = [];
  const resCallArgs = [];

  if (allTxArgs.has("filters")) {
    varDefs.push("$filters: TransactionFilterInput");
    allTxCallArgs.push("filters: $filters");
  } else {
    if (allTxArgs.has("startDate")) {
      varDefs.push("$startDate: Date");
      allTxCallArgs.push("startDate: $startDate");
    }
    if (allTxArgs.has("endDate")) {
      varDefs.push("$endDate: Date");
      allTxCallArgs.push("endDate: $endDate");
    }
  }

  if (resArgs.has("offset")) {
    varDefs.push("$offset: Int");
    resCallArgs.push("offset: $offset");
  } else if (allTxArgs.has("offset")) {
    varDefs.push("$offset: Int");
    allTxCallArgs.push("offset: $offset");
  }

  if (resArgs.has("limit")) {
    varDefs.push("$limit: Int");
    resCallArgs.push("limit: $limit");
  } else if (allTxArgs.has("limit")) {
    varDefs.push("$limit: Int");
    allTxCallArgs.push("limit: $limit");
  }

  const wantedScalars = ["id", "amount", "date", "pending", "isSplitTransaction", "hasSplitTransactions", "notes", "plaidName"];
  const selectedFields = wantedScalars.filter(f => txFields.size === 0 || txFields.has(f));
  if (txFields.size === 0 || txFields.has("merchant")) selectedFields.push("merchant { id name }");
  if (txFields.size === 0 || txFields.has("category")) selectedFields.push("category { id name }");
  if (txFields.size === 0 || txFields.has("account")) selectedFields.push("account { id displayName }");
  if (txFields.size === 0 || txFields.has("tags")) selectedFields.push("tags { id name }");

  const allTxArgStr = allTxCallArgs.length > 0 ? `(${allTxCallArgs.join(", ")})` : "";
  const resArgStr = resCallArgs.length > 0 ? `(${resCallArgs.join(", ")})` : "";
  const totalCountLine = connFields.size === 0 || connFields.has("totalCount") ? "totalCount" : "";

  const query = `
      query GetTransactionsDynamic(${varDefs.join(", ")}) {
        allTransactions${allTxArgStr} {
          ${totalCountLine}
          results${resArgStr} {
            ${selectedFields.join("\n            ")}
          }
        }
      }
    `;

  return {
    query,
    buildVariables: ({ startDate, endDate, limit, offset, search = "" }) => {
      const vars = { limit, offset };
      if (allTxArgs.has("filters")) {
        const filters = {};
        if (filterFields.size === 0 || filterFields.has("startDate")) filters.startDate = startDate;
        if (filterFields.size === 0 || filterFields.has("endDate")) filters.endDate = endDate;
        if (search && (filterFields.size === 0 || filterFields.has("search"))) filters.search = search;
        vars.filters = filters;
      } else {
        vars.startDate = startDate;
        vars.endDate = endDate;
      }
      return vars;
    },
  };
}
