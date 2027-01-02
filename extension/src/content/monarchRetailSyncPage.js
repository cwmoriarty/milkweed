/**
 * Deep In-Page Integration for Monarch Retail Sync (`/transactions/retail-sync`)
 * and Transactions Sub-Navigation (`/transactions`).
 *
 * Capabilities:
 * 1. Ensures a `Retail Sync` navigation link to `/transactions/retail-sync` is available
 *    on `/transactions` in Safari, Firefox, and Chrome even without Monarch's Chrome extension.
 * 2. Mounts a full in-page Milkweed reconciliation workspace (`#milkweed-retail-sync-bar`)
 *    on `/transactions/retail-sync` with retailer connection pills, Lookback/Tolerance/Multi-item
 *    controls, live streaming scan logs (with Copy text), filterable responsive matches table
 *    with expandable itemized split + note editor, in-page Apply, Undo last sync, and
 *    unmatched bank charge manual linking.
 * 3. Enhances Monarch's native `[data-external-id="retail-transaction-list-item"]` rows with:
 *      - One-click `Apply split (-$XX.XX)` / `Apply match (-$XX.XX)` when matched in scan
 *      - `Milkweed · View charge ↗` SPA link when reconciled
 *      - `Scan to match` in-page scan trigger when unmatched
 * 4. Injects a live Milkweed Reconciliation card (`#milkweed-retail-drawer-card`) inside
 *    Monarch's right-hand order detail drawer (`retail-transaction-detail-drawer` /
 *    `receipt-detail-drawer`) for one-click drawer reconciliation.
 */

(function initMilkweedMonarchRetailSyncPage() {
  if (window.__milkweedRetailSyncPageInstalled) return;
  window.__milkweedRetailSyncPageInstalled = true;

  const browserAPI = globalThis.browser || globalThis.chrome;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const STYLE_ID = "milkweed-retail-sync-page-style";
  const STYLE_VERSION = "5";
  const RECONCILED_ORDERS_KEY = "milkweed_reconciled_orders";
  const RETAIL_SYNC_BAR_ID = "milkweed-retail-sync-bar";
  const RETAIL_SYNC_ROW_ATTR = "data-milkweed-retail-row";
  const RETAIL_SYNC_DRAWER_ID = "milkweed-retail-drawer-card";
  const RETAIL_SYNC_TAB_ATTR = "data-milkweed-retail-tab-link";

  const SHORT_STORE_NAMES = {
    amazon: "Amazon",
    target: "Target",
    shop_app: "Shop Pay",
    walmart: "Walmart",
    costco: "Costco",
  };

  function readInitialReconciledLedger() {
    try {
      const raw = window.localStorage?.getItem?.(RECONCILED_ORDERS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch (_) {}
    return {};
  }

  function readInitialObservedRetailOrders() {
    try {
      const attr = document.documentElement?.getAttribute?.("data-milkweed-retail-orders");
      if (attr) {
        const parsed = JSON.parse(attr);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (_) {}
    return [];
  }

  const state = {
    hydrated: false,
    hydrating: false,
    collapsed: false,
    scanning: false,
    scanGen: 0,
    applying: false,
    undoing: false,
    logOpen: false,
    logFilter: "all",
    logQuery: "",
    orphansOpen: false,
    filterQuery: "",
    reviewFilter: "all",
    sortBy: "default",
    statusText: "",
    statusIsAlert: false,
    recoveryAction: null, // { label, onClick }
    verboseLog: [],
    settings: {
      lookbackDays: 60,
      tolerance: 0.01,
      toleranceDays: 14,
      splitMode: "split",
      customTag: "",
    },
    retailers: [],
    categories: [],
    matches: [], // combined exact + near matches
    orphanCharges: [],
    unmatchedReceipts: [],
    scanCounts: null,
    untaggedTxCount: null,
    receiptCount: null,
    undoSummary: null,
    reconciledOrders: readInitialReconciledLedger(),
    observedRetailOrders: readInitialObservedRetailOrders(),
    expandedDrawers: new Set(),
    renderedLimit: 80,
  };

  const INITIAL_ROW_BATCH = 80;
  const ROW_BATCH_STEP = 80;
  const SORT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  let catSelectTemplate = null;
  let catSelectTemplateSig = "";
  let barRefs = null;
  let lastMountedThemeDark = null;

  // --- Utilities ---

  function createSvgEl(tag, attrs = {}) {
    const el =
      typeof document.createElementNS === "function"
        ? document.createElementNS(SVG_NS, tag)
        : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  function createBotanicalIcon(size = 17) {
    const svg = createSvgEl("svg", {
      width: String(size),
      height: String(size),
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.9",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    });
    svg.appendChild(createSvgEl("path", { d: "M12 21V7.5" }));
    svg.appendChild(createSvgEl("path", { d: "M12 17.5C8 17.5 5 14.8 4.5 11.2C8.1 11.2 11.1 13.8 12 17.5Z" }));
    svg.appendChild(createSvgEl("path", { d: "M12 15.5C16 15.5 19 12.8 19.5 9.2C15.9 9.2 12.9 11.8 12 15.5Z" }));
    svg.appendChild(createSvgEl("circle", { cx: "12", cy: "4.5", r: "1.35", fill: "currentColor", stroke: "none" }));
    svg.appendChild(createSvgEl("circle", { cx: "8.4", cy: "6.2", r: "1.2", fill: "currentColor", stroke: "none" }));
    svg.appendChild(createSvgEl("circle", { cx: "15.6", cy: "6.2", r: "1.2", fill: "currentColor", stroke: "none" }));
    return svg;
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

  function formatMoney(val) {
    return `$${Number(val || 0).toFixed(2)}`;
  }

  function parseUtcDayMs(dateOrIso) {
    if (!dateOrIso) return null;
    const iso =
      dateOrIso instanceof Date
        ? !isNaN(dateOrIso.getTime())
          ? dateOrIso.toISOString().split("T")[0]
          : ""
        : String(dateOrIso).split("T")[0];
    const m = /^(\d{4})-(\d{2}-\d{2})$/.exec(iso);
    if (!m) return null;
    const [mo, da] = m[2].split("-");
    return Date.UTC(Number(m[1]), Number(mo) - 1, Number(da));
  }

  function formatMonthDay(dateOrIso) {
    if (!dateOrIso) return "";
    const iso = String(dateOrIso).split("T")[0];
    const m = /^(\d{4})-(\d{2}-\d{2})$/.exec(iso);
    return m ? m[2] : iso;
  }

  function normalizeOrderId(id) {
    return String(id || "").trim().toLowerCase().replace(/^#/, "");
  }

  function resolveOrderGrandTotal(order) {
    if (!order) return null;
    if (order.totalAmount !== null && order.totalAmount !== undefined && Number.isFinite(Number(order.totalAmount))) {
      return Number(order.totalAmount);
    }
    if (
      order.netChargedAmount !== null &&
      order.netChargedAmount !== undefined &&
      order.giftCardAmount !== null &&
      order.giftCardAmount !== undefined
    ) {
      return Math.round((Number(order.netChargedAmount) + Number(order.giftCardAmount)) * 100) / 100;
    }
    if (order.netChargedAmount !== null && order.netChargedAmount !== undefined && Number.isFinite(Number(order.netChargedAmount))) {
      return Number(order.netChargedAmount);
    }
    const items = Array.isArray(order.items) ? order.items : Array.isArray(order.lineItems) ? order.lineItems : [];
    let sum = 0;
    let count = 0;
    for (const it of items) {
      const p = it?.unitPrice ?? it?.price;
      if (p !== null && p !== undefined && Number.isFinite(Number(p))) {
        sum += Number(p) * (Number(it?.quantity) || 1);
        count += 1;
      }
    }
    return count > 0 ? Math.round(sum * 100) / 100 : null;
  }

  function isSyntheticOrderStubItem(item, order) {
    const title = String(item?.name || item?.title || "").trim();
    if (!title) return true;
    if (!order?.orderId) return false;
    const escapedId = String(order.orderId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`order\\s*#?${escapedId}$`, "i").test(title);
  }

  function isOnRetailSyncRoute() {
    const path = String(window.location?.pathname || "");
    return path === "/transactions/retail-sync" || path.startsWith("/transactions/retail-sync/");
  }

  function isOnTransactionsSectionRoute() {
    const path = String(window.location?.pathname || "");
    const search = String(window.location?.search || "");
    if (path === "/transactions/map" || path.startsWith("/transactions/map/")) return false;
    if (
      (path === "/transactions" || path === "/transactions/") &&
      /(?:^\?|&)view=milkweed(?:-map)?(?:&|$)/i.test(search)
    ) {
      return false;
    }
    return path === "/transactions" || path.startsWith("/transactions/");
  }

  function navigateSpa(url) {
    if (!url) return;
    try {
      window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(new CustomEvent("milkweed:location-change"));
    } catch (_) {
      window.location.href = url;
    }
  }

  function isDarkTheme() {
    const rootAttr = String(document.documentElement?.getAttribute?.("data-theme") || "").toLowerCase();
    const rootClass = String(document.documentElement?.className || "").toLowerCase();
    if (rootAttr === "dark" || rootClass.includes("dark")) return true;
    if (rootAttr === "light" || rootClass.includes("light")) return false;
    try {
      const bg = String(window.getComputedStyle?.(document.body || document.documentElement)?.backgroundColor || "");
      const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(bg);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128;
      }
    } catch (_) {}
    return Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  }

  function applyThemeVars(el, dark = isDarkTheme()) {
    if (!el?.style?.setProperty) return;
    // Vintage archival ledger palette + milkweed.app green ecosystem accent (<RULE[user_global]>)
    el.style.setProperty("color-scheme", dark ? "dark" : "light");
    el.style.setProperty("--mw-rs-accent-bg", dark ? "#74c69d" : "#2d6a4f");
    el.style.setProperty("--mw-rs-accent-hover", dark ? "#8fd4b2" : "#23533d");
    el.style.setProperty("--mw-rs-accent-ink", dark ? "#0c1f17" : "#ffffff");
    el.style.setProperty("--mw-rs-accent-text", dark ? "#74c69d" : "#2d6a4f");
    el.style.setProperty("--mw-rs-brass", dark ? "#d4a259" : "#9c6b27");
    el.style.setProperty("--mw-rs-focus", dark ? "#74c69d" : "#2d6a4f");
    el.style.setProperty("--mw-rs-soft-bg", dark ? "rgba(116, 198, 157, 0.14)" : "rgba(45, 106, 79, 0.11)");
    el.style.setProperty("--mw-rs-soft-hover", dark ? "rgba(116, 198, 157, 0.22)" : "rgba(45, 106, 79, 0.18)");
    el.style.setProperty("--mw-rs-soft-border", dark ? "rgba(116, 198, 157, 0.34)" : "rgba(45, 106, 79, 0.28)");
    el.style.setProperty("--mw-rs-card-bg", dark ? "#1b1814" : "#fcf9f2");
    el.style.setProperty("--mw-rs-surface-2", dark ? "#15120f" : "#f6f0e4");
    el.style.setProperty("--mw-rs-header-bg", dark ? "#221e19" : "#efe8da");
    el.style.setProperty("--mw-rs-border", dark ? "rgba(242, 236, 224, 0.14)" : "rgba(31, 27, 22, 0.16)");
    el.style.setProperty("--mw-rs-btn-border", dark ? "rgba(242, 236, 224, 0.22)" : "rgba(31, 27, 22, 0.22)");
    el.style.setProperty("--mw-rs-text", dark ? "#f2ece0" : "#1f1b16");
    el.style.setProperty("--mw-rs-muted", dark ? "#a89f91" : "#5e554a");
    el.style.setProperty("--mw-rs-warn-bg", dark ? "rgba(212, 162, 89, 0.16)" : "rgba(133, 88, 23, 0.12)");
    el.style.setProperty("--mw-rs-warn-text", dark ? "#d4a259" : "#855817");
    el.style.setProperty("--mw-rs-err-bg", dark ? "rgba(239, 68, 68, 0.16)" : "rgba(185, 28, 28, 0.10)");
    el.style.setProperty("--mw-rs-err-text", dark ? "#fca5a5" : "#b91c1c");
  }

  function ensureStylesheet() {
    let style = document.getElementById(STYLE_ID);
    if (style && style.getAttribute("data-mw-style-ver") === STYLE_VERSION) return;
    const isNew = !style;
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
    }
    style.setAttribute("data-mw-style-ver", STYLE_VERSION);
    style.textContent = `
      html[data-milkweed-retail-sync-active="1"] [data-external-id="retail-sync-banner"] {
        display: none !important;
      }

      .mw-rs-subnav-wrap {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-inline-start: 12px;
        vertical-align: middle;
      }
      .mw-rs-subnav-link {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-block-size: 30px;
        padding: 4px 11px;
        border-radius: 999px;
        border: 1px solid var(--mw-rs-soft-border, rgba(45, 106, 79, 0.28));
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        color: var(--mw-rs-accent-text, #2d6a4f);
        font-size: 13px;
        font-weight: 600;
        line-height: 1.2;
        text-decoration: none;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 120ms ease, border-color 120ms ease;
      }
      .mw-rs-subnav-link:hover {
        background: var(--mw-rs-soft-hover, rgba(45, 106, 79, 0.18));
      }
      .mw-rs-subnav-link[aria-current="page"] {
        background: var(--mw-rs-accent-bg, #2d6a4f);
        color: var(--mw-rs-accent-ink, #ffffff);
        border-color: var(--mw-rs-accent-bg, #2d6a4f);
      }

      #${RETAIL_SYNC_BAR_ID} {
        display: flex;
        flex-direction: column;
        flex-shrink: 0;
        position: relative;
        z-index: 2;
        gap: 12px;
        padding: 15px 18px;
        margin-block-end: 14px;
        border-radius: 4px;
        background: var(--mw-rs-card-bg, #fcf9f2);
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        color: var(--mw-rs-text, #1f1b16);
        box-sizing: border-box;
        font-size: 13px;
        line-height: 1.4;
      }
      #${RETAIL_SYNC_BAR_ID} [hidden] {
        display: none !important;
      }
      #${RETAIL_SYNC_BAR_ID} .tabular {
        font-variant-numeric: tabular-nums;
      }

      .mw-rs-pagenav {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        flex-wrap: wrap;
        align-self: flex-start;
        padding: 0;
        border-radius: 0;
        border: 0;
        border-bottom: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: transparent;
      }
      .mw-rs-pagenav a {
        display: inline-flex;
        align-items: center;
        padding: 5px 12px 6px;
        border-radius: 2px 2px 0 0;
        border-bottom: 2px solid transparent;
        margin-bottom: -1px;
        font-family: Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, serif;
        font-size: 13px;
        font-weight: 500;
        letter-spacing: 0.01em;
        text-decoration: none;
        color: var(--mw-rs-muted, #5e554a);
        white-space: nowrap;
        transition: color 120ms ease, border-color 120ms ease, background-color 120ms ease;
      }
      .mw-rs-pagenav a:hover {
        color: var(--mw-rs-text, #1f1b16);
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
      }
      .mw-rs-pagenav a[aria-current="page"] {
        background: transparent;
        color: var(--mw-rs-accent-text, #2d6a4f);
        border-bottom-color: var(--mw-rs-accent-text, #2d6a4f);
        font-weight: 600;
      }
      .mw-rs-top-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
        padding-block-end: 10px;
        border-block-end: 3px double var(--mw-rs-border, rgba(31, 27, 22, 0.14));
      }
      .mw-rs-brand-group {
        display: flex;
        align-items: center;
        gap: 10px;
        min-inline-size: 0;
        flex: 1 1 240px;
      }
      .mw-rs-brand-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 30px;
        height: 30px;
        border-radius: 3px;
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        color: var(--mw-rs-accent-text, #2d6a4f);
        flex-shrink: 0;
      }
      .mw-rs-bar-copy {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-inline-size: 0;
      }
      .mw-rs-bar-title {
        font-family: Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, serif;
        font-size: 18px;
        font-weight: 500;
        letter-spacing: -0.015em;
        line-height: 1.22;
        color: var(--mw-rs-text, #1f1b16);
      }
      .mw-rs-bar-sub {
        font-size: 12.5px;
        line-height: 1.35;
        color: var(--mw-rs-muted, #62615d);
      }

      .mw-rs-retailers-strip {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .mw-rs-store-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-block-size: 24px;
        padding: 2px 5px;
        border-radius: 6px;
        border: 0;
        background: transparent;
        color: var(--mw-rs-text, #191918);
        font-size: 12px;
        font-weight: 500;
        text-decoration: none;
        white-space: nowrap;
      }
      a.mw-rs-store-pill:hover {
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
      }
      .mw-rs-dot {
        width: 7px;
        height: 7px;
        border-radius: 999px;
        flex-shrink: 0;
      }
      .mw-rs-dot.is-ok {
        background: #22c55e;
      }
      .mw-rs-dot.is-warn {
        background: #f59e0b;
      }
      .mw-rs-store-count {
        color: var(--mw-rs-muted, #62615d);
        font-size: 11.5px;
      }

      .mw-rs-controls-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        padding-block-start: 10px;
        border-block-start: 1px solid var(--mw-rs-border, rgba(25, 25, 24, 0.12));
      }
      .mw-rs-selects-group,
      .mw-rs-actions-group {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .mw-rs-field {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 12px;
        color: var(--mw-rs-muted, #62615d);
      }
      .mw-rs-select,
      .mw-rs-cat-select,
      .mw-rs-item-cat-select,
      .mw-rs-manual-select {
        min-block-size: 30px;
        padding: 4px 8px;
        border-radius: 3px;
        border: 1px solid var(--mw-rs-btn-border, rgba(31, 27, 22, 0.22));
        background: var(--mw-rs-surface-2, #f6f0e4);
        color: var(--mw-rs-text, #1f1b16);
        font-family: inherit;
        font-size: 12.5px;
        cursor: pointer;
      }
      .mw-rs-cat-select {
        max-inline-size: 185px;
        inline-size: 100%;
        border-color: transparent;
        background: transparent;
      }
      .mw-rs-cat-select:hover,
      .mw-rs-cat-select:focus {
        border-color: var(--mw-rs-btn-border, rgba(25, 25, 24, 0.18));
        background: var(--mw-rs-surface-2, #f7f7f5);
      }
      .mw-rs-item-cat-select {
        max-inline-size: 165px;
      }

      .mw-rs-btn,
      .mw-rs-scan-btn {
        min-block-size: 31px;
        min-inline-size: 28px;
        padding: 5px 11px;
        border-radius: 3px;
        border: 1px solid var(--mw-rs-btn-border, rgba(31, 27, 22, 0.22));
        background: transparent;
        color: var(--mw-rs-text, #1f1b16);
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1.2;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        white-space: nowrap;
        transition: background-color 120ms ease, opacity 120ms ease;
      }
      .mw-rs-btn:hover:not(:disabled) {
        background: var(--mw-rs-surface-2, #f7f7f5);
      }
      .mw-rs-btn:disabled,
      .mw-rs-scan-btn:disabled {
        opacity: 0.48;
        cursor: not-allowed;
      }
      .mw-rs-scan-btn,
      .mw-rs-btn-primary {
        border-color: transparent;
        background: var(--mw-rs-accent-bg, #2d6a4f);
        color: var(--mw-rs-accent-ink, #ffffff);
      }
      .mw-rs-scan-btn:hover:not(:disabled),
      .mw-rs-btn-primary:hover:not(:disabled) {
        background: var(--mw-rs-accent-hover, #23533d);
      }
      .mw-rs-btn-soft {
        border-color: var(--mw-rs-soft-border, rgba(45, 106, 79, 0.28));
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        color: var(--mw-rs-accent-text, #2d6a4f);
      }
      .mw-rs-btn-soft:hover:not(:disabled) {
        background: var(--mw-rs-soft-hover, rgba(45, 106, 79, 0.18));
      }
      .mw-rs-btn-xs {
        min-block-size: 26px;
        padding: 3px 9px;
        font-size: 12px;
      }

      .mw-rs-status-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        padding: 8px 11px;
        border-radius: 3px;
        background: var(--mw-rs-surface-2, #f6f0e4);
        font-size: 12.5px;
      }
      .mw-rs-status-bar.is-alert {
        background: var(--mw-rs-err-bg, rgba(220, 38, 38, 0.10));
        color: var(--mw-rs-err-text, #b91c1c);
      }
      .mw-rs-status-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }

      .mw-rs-log-wrap {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .mw-rs-log-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px;
      }
      .mw-rs-log-meta {
        display: inline-flex;
        align-items: center;
        gap: 8px;
      }
      .mw-rs-log-count {
        font-size: 11px;
        font-variant-numeric: tabular-nums;
        color: var(--mw-rs-muted, #62615d);
      }
      .mw-rs-log-controls {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        flex: 1 1 auto;
        justify-content: flex-end;
      }
      .mw-rs-log-filter-input {
        min-inline-size: 140px;
        max-inline-size: 220px;
        flex: 1 1 140px;
        min-block-size: 26px;
        padding: 3px 9px;
        border-radius: 3px;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: var(--mw-rs-surface-2, #f6f0e4);
        color: var(--mw-rs-text, #1f1b16);
        font-family: inherit;
        font-size: 12px;
        box-sizing: border-box;
      }
      .mw-rs-log-filter-input:focus-visible {
        outline: 2px solid var(--mw-rs-focus, #2d6a4f);
        outline-offset: 1px;
      }
      .mw-rs-log-chips {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-wrap: wrap;
      }
      .mw-rs-log-chip {
        min-block-size: 24px;
        min-inline-size: 24px;
        padding: 2px 8px;
        border-radius: 3px;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: var(--mw-rs-card-bg, #fcf9f2);
        color: var(--mw-rs-muted, #5e554a);
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
      }
      @media (hover: hover) {
        .mw-rs-log-chip:hover {
          color: var(--mw-rs-text, #191918);
          background: var(--mw-rs-surface-2, #f7f7f5);
        }
      }
      .mw-rs-log-chip[aria-pressed="true"] {
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        border-color: var(--mw-rs-accent-bg, #2d6a4f);
        color: var(--mw-rs-accent-text, #2d6a4f);
        font-weight: 600;
        box-shadow: inset 0 0 0 1px var(--mw-rs-accent-bg, #2d6a4f);
      }
      .mw-rs-log-chip:focus-visible {
        outline: 2px solid var(--mw-rs-focus, #2d6a4f);
        outline-offset: 2px;
      }
      .mw-rs-log-actions {
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      .mw-rs-log-status {
        font-size: 11px;
        color: var(--mw-rs-accent-text, #2d6a4f);
        opacity: 0;
      }
      .mw-rs-log-status:not(:empty) {
        opacity: 1;
      }
      .mw-rs-log-pre {
        margin: 0;
        padding: 9px 11px;
        border-radius: 3px;
        background: var(--mw-rs-surface-2, #f6f0e4);
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        color: var(--mw-rs-text, #1f1b16);
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11.5px;
        line-height: 1.48;
        max-block-size: 260px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
      @media (forced-colors: active) {
        .mw-rs-log-chip[aria-pressed="true"] {
          background-color: Highlight;
          color: HighlightText;
          border-color: ButtonText;
        }
      }

      .mw-rs-review-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .mw-rs-review-pills {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .mw-rs-review-pill {
        min-block-size: 26px;
        padding: 3px 10px;
        border-radius: 3px;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: var(--mw-rs-surface-2, #f6f0e4);
        color: var(--mw-rs-muted, #5e554a);
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      .mw-rs-review-pill[aria-pressed="true"] {
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        border-color: var(--mw-rs-soft-border, rgba(45, 106, 79, 0.35));
        color: var(--mw-rs-accent-text, #2d6a4f);
        font-weight: 600;
      }
      .mw-rs-review-summary {
        font-size: 12px;
        font-weight: 500;
        color: var(--mw-rs-muted, #62615d);
        font-variant-numeric: tabular-nums;
      }
      .mw-rs-filter-row {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .mw-rs-filter-input {
        flex: 1 1 220px;
        min-inline-size: 0;
        min-block-size: 33px;
        padding: 6px 11px;
        border-radius: 3px;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: var(--mw-rs-surface-2, #f6f0e4);
        color: var(--mw-rs-text, #1f1b16);
        font-family: inherit;
        font-size: 12.5px;
        box-sizing: border-box;
      }
      .mw-rs-th-sort-group {
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      .mw-rs-th-sort-btn {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        min-block-size: 24px;
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        cursor: pointer;
        white-space: nowrap;
      }
      .mw-rs-th-sort-btn:hover,
      .mw-rs-th-sort-btn:focus-visible {
        color: var(--mw-rs-text, #1f1b16);
      }
      .mw-rs-th-sort-btn:focus-visible {
        outline: 2px solid var(--mw-rs-focus, #2d6a4f);
        outline-offset: 2px;
      }
      .mw-rs-th-sort-sub {
        font-size: 10.5px;
        color: var(--mw-rs-muted, #5e554a);
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.18));
        border-radius: 2px;
        min-block-size: 20px;
        padding: 0 5px;
      }
      .mw-rs-th-sort-sub:hover {
        border-color: var(--mw-rs-accent-text, #2d6a4f);
        color: var(--mw-rs-text, #1f1b16);
      }
      .mw-rs-th-sort-btn[data-sort-dir] {
        color: var(--mw-rs-accent-text, #2d6a4f);
      }
      .mw-rs-th-sort-sub[data-sort-dir] {
        border-color: var(--mw-rs-accent-text, #2d6a4f);
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
      }
      .mw-rs-th-sort-btn[data-sort-dir="desc"]::after {
        content: "↓";
        font-size: 10.5px;
      }
      .mw-rs-th-sort-btn[data-sort-dir="asc"]::after {
        content: "↑";
        font-size: 10.5px;
      }
      .mw-rs-table tbody > tr.mw-rs-match-row:nth-child(n+25) {
        content-visibility: auto;
        contain-intrinsic-size: auto none auto 56px;
      }
      @media (forced-colors: active) {
        #${RETAIL_SYNC_BAR_ID} .mw-rs-btn,
        #${RETAIL_SYNC_BAR_ID} .mw-rs-review-pill,
        #${RETAIL_SYNC_BAR_ID} .mw-rs-select,
        #${RETAIL_SYNC_BAR_ID} .mw-rs-filter-input,
        #${RETAIL_SYNC_BAR_ID} .mw-rs-cat-select {
          border: 1px solid CanvasText;
        }
        #${RETAIL_SYNC_BAR_ID} .mw-rs-btn-primary,
        #${RETAIL_SYNC_BAR_ID} .mw-rs-review-pill[aria-pressed="true"] {
          forced-color-adjust: auto;
          background: Highlight;
          color: HighlightText;
        }
      }
      .mw-rs-load-more-row td {
        text-align: center;
        padding: 8px 10px;
      }

      /* Responsive data table — vintage archival ledger columns */
      .mw-rs-table-wrapper {
        overflow: auto;
        max-inline-size: 100%;
        max-block-size: min(500px, 74vh);
        container-type: inline-size;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        border-radius: 3px;
      }
      .mw-rs-table {
        inline-size: 100%;
        table-layout: fixed;
        border-collapse: separate;
        border-spacing: 0;
        font-size: 12.5px;
        --label-2: "Monarch Charge";
        --label-3: "Receipt / Order";
        --label-4: "Diff";
        --label-5: "Details";
        --label-6: "Match type";
        --label-7: "Category";
      }
      .mw-rs-table thead {
        position: sticky;
        inset-block-start: 0;
        z-index: 2;
        background: var(--mw-rs-header-bg, #efe8da);
      }
      .mw-rs-table th {
        text-align: left;
        padding: 8px 10px;
        font-size: 10.5px;
        font-weight: 650;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--mw-rs-muted, #5e554a);
        border-block-end: 2px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: var(--mw-rs-header-bg, #efe8da);
        white-space: nowrap;
      }
      .mw-rs-table td {
        padding: 10px;
        vertical-align: top;
        border-block-end: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.12));
      }
      .mw-rs-table tbody tr:last-child td {
        border-block-end: 0;
      }
      .mw-rs-col-check {
        inline-size: 36px;
        text-align: center;
      }
      .mw-rs-th-cmp {
        text-align: end !important;
        inline-size: 142px;
        border-inline-end: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.12));
      }
      .mw-rs-th-diff {
        text-align: end !important;
        inline-size: 86px;
      }
      .mw-rs-table th:nth-child(6) {
        inline-size: 122px;
      }
      .mw-rs-table th:nth-child(7) {
        inline-size: 176px;
      }
      .mw-rs-charge-cell,
      .mw-rs-order-cmp-cell {
        border-inline-end: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.12));
      }
      .mw-rs-th-cmp-end,
      .mw-rs-diff-cell {
        border-inline-end: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        padding-inline-end: 14px;
      }
      .mw-rs-diff-cell {
        text-align: end;
        white-space: nowrap;
      }
      .mw-rs-diff-amount {
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-weight: 600;
        line-height: 1.35;
      }
      .mw-rs-diff-days {
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-size: 11px;
        line-height: 1.35;
        color: var(--mw-rs-muted, #5e554a);
        margin-block-start: 2px;
      }
      .mw-rs-diff-amount.is-exact,
      .mw-rs-diff-days.is-exact {
        color: var(--mw-rs-accent-text, #2d6a4f);
      }
      .mw-rs-diff-amount.is-warn,
      .mw-rs-diff-days.is-warn {
        color: var(--mw-rs-warn-text, #9c6b27);
        font-weight: 650;
      }
      .mw-rs-charge-cell,
      .mw-rs-order-cmp-cell {
        white-space: nowrap;
        inline-size: 1%;
        min-inline-size: 102px;
        text-align: end;
      }
      .mw-rs-charge-link {
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        color: var(--mw-rs-accent-text, #2d6a4f);
        font-weight: 600;
        line-height: 1.35;
        text-decoration: none;
      }
      .mw-rs-charge-link:hover {
        text-decoration: underline;
      }
      .mw-rs-charge-meta,
      .mw-rs-order-cmp-date {
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-size: 11px;
        line-height: 1.35;
        color: var(--mw-rs-muted, #5e554a);
        margin-block-start: 2px;
      }
      .mw-rs-order-cmp-total {
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-weight: 600;
        line-height: 1.35;
      }
      .mw-rs-details-cell {
        min-inline-size: 0;
        overflow: hidden;
      }

      .mw-rs-order-head {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .mw-rs-order-total {
        font-weight: 600;
      }
      .mw-rs-order-chip {
        font-size: 11.5px;
        color: var(--mw-rs-muted, #62615d);
      }
      .mw-rs-merchant-link {
        display: inline-flex;
        align-items: center;
        padding: 0;
        border-radius: 0;
        background: transparent;
        color: var(--mw-rs-accent-text, #2d6a4f);
        font-size: 12px;
        font-weight: 600;
        text-decoration: none;
      }
      a.mw-rs-merchant-link:hover {
        text-decoration: underline;
      }
      .mw-rs-items-ol {
        margin: 5px 0 4px 0;
        padding: 0;
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .mw-rs-items-li {
        display: flex;
        align-items: baseline;
        gap: 6px;
        font-size: 12px;
      }
      .mw-rs-item-num {
        color: var(--mw-rs-muted, #62615d);
        flex-shrink: 0;
      }
      .mw-rs-item-name {
        flex: 1 1 auto;
        min-inline-size: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .mw-rs-item-price {
        color: var(--mw-rs-muted, #62615d);
        flex-shrink: 0;
      }
      .mw-rs-expand-btn {
        margin-block-start: 3px;
        padding: 2px 6px;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--mw-rs-muted, #62615d);
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }
      .mw-rs-expand-btn:hover {
        color: var(--mw-rs-text, #191918);
        background: var(--mw-rs-surface-2, #f7f7f5);
      }
      .mw-rs-near-reason {
        display: block;
        margin-block-start: 3px;
        font-size: 11.5px;
        color: var(--mw-rs-warn-text, #b45309);
      }

      .mw-rs-tier-tag {
        display: inline-flex;
        align-items: center;
        padding: 2px 6px;
        border-radius: 2px;
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-size: 10px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        white-space: nowrap;
        color: var(--mw-rs-muted, #5e554a);
        background: transparent;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
      }
      .mw-rs-tier-tag.is-synced {
        padding: 2px 6px;
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        border-color: var(--mw-rs-soft-border, rgba(45, 106, 79, 0.34));
        color: var(--mw-rs-accent-text, #2d6a4f);
        font-weight: 700;
      }
      .mw-rs-tier-tag.is-warn {
        padding: 2px 6px;
        background: var(--mw-rs-warn-bg, rgba(156, 107, 39, 0.12));
        border-color: var(--mw-rs-warn-text, #9c6b27);
        color: var(--mw-rs-warn-text, #9c6b27);
        font-weight: 700;
      }
      .mw-rs-tier-tag.is-failed {
        padding: 2px 6px;
        background: var(--mw-rs-err-bg, rgba(185, 28, 28, 0.10));
        border-color: var(--mw-rs-err-text, #b91c1c);
        color: var(--mw-rs-err-text, #b91c1c);
        font-weight: 700;
      }

      .mw-rs-inline-drawer {
        padding: 10px 14px;
        background: var(--mw-rs-surface-2, #f7f7f5);
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .mw-rs-split-line {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        font-size: 12px;
      }
      .mw-rs-split-right {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .mw-rs-split-pill {
        padding: 2px 7px;
        border-radius: 2px;
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        color: var(--mw-rs-accent-text, #2d6a4f);
        font-size: 11.5px;
        font-weight: 600;
      }
      .mw-rs-note-label {
        font-size: 11.5px;
        font-weight: 500;
        color: var(--mw-rs-muted, #5e554a);
      }
      .mw-rs-note-input {
        inline-size: 100%;
        padding: 7px 9px;
        border-radius: 3px;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: var(--mw-rs-card-bg, #fcf9f2);
        color: var(--mw-rs-text, #1f1b16);
        font-family: inherit;
        font-size: 12px;
        resize: vertical;
        box-sizing: border-box;
      }
      .mw-rs-card-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 5px;
        border-radius: 2px;
        border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        background: var(--mw-rs-surface-2, #f6f0e4);
        color: var(--mw-rs-muted, #5e554a);
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-size: 10.5px;
        white-space: nowrap;
      }
      .mw-rs-empty-row td {
        padding: 20px 14px;
        text-align: center;
        color: var(--mw-rs-muted, #5e554a);
      }
      .mw-rs-empty-wrap {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
        justify-content: center;
      }

      @container (width < 840px) {
        .mw-rs-table,
        .mw-rs-table tbody,
        .mw-rs-table tr,
        .mw-rs-table td {
          display: block;
        }
        .mw-rs-table thead {
          display: block;
          position: static;
          border-bottom: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
        }
        .mw-rs-table thead th:not(.mw-rs-col-check) {
          display: none;
        }
        .mw-rs-table thead th.mw-rs-col-check {
          display: flex;
          align-items: center;
          gap: 8px;
          inline-size: 100%;
          text-align: start;
          padding: 7px 10px;
          border-bottom: 0;
        }
        .mw-rs-table thead th.mw-rs-col-check::after {
          content: "Select all visible";
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.04em;
        }
        .mw-rs-table tbody tr.mw-rs-match-row {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 4px 12px;
          margin: 8px;
          padding: 8px 10px;
          border: 1px solid var(--mw-rs-border, rgba(31, 27, 22, 0.16));
          border-radius: 3px;
        }
        .mw-rs-table .mw-rs-col-check,
        .mw-rs-table .mw-rs-diff-cell,
        .mw-rs-table .mw-rs-details-cell,
        .mw-rs-table td:nth-child(5),
        .mw-rs-table td:nth-child(6),
        .mw-rs-table td:nth-child(7) {
          grid-column: 1 / -1;
          text-align: start;
          border-inline-end: none;
          padding-inline-end: 0;
        }
        .mw-rs-table .mw-rs-charge-cell,
        .mw-rs-table .mw-rs-order-cmp-cell {
          inline-size: auto;
          min-inline-size: 0;
          text-align: start;
          border-inline-end: none;
          padding-inline-end: 10px;
        }
        .mw-rs-table td:nth-child(2)::before {
          content: var(--label-2) ": ";
          display: block;
          font-weight: 600;
          color: var(--mw-rs-muted, #5e554a);
        }
        .mw-rs-table td:nth-child(3)::before {
          content: var(--label-3) ": ";
          display: block;
          font-weight: 600;
          color: var(--mw-rs-muted, #5e554a);
        }
        .mw-rs-table td:nth-child(4)::before {
          content: var(--label-4) ": ";
          display: block;
          font-weight: 600;
          color: var(--mw-rs-muted, #5e554a);
          margin-block-end: 2px;
        }
        .mw-rs-table td:nth-child(5)::before {
          content: var(--label-5) ": ";
          display: block;
          font-weight: 600;
          color: var(--mw-rs-muted, #5e554a);
          margin-block-end: 3px;
        }
        .mw-rs-table td:nth-child(6)::before {
          content: var(--label-6) ": ";
          font-weight: 600;
          color: var(--mw-rs-muted, #5e554a);
        }
        .mw-rs-table td:nth-child(7)::before {
          content: var(--label-7) ": ";
          display: block;
          font-weight: 600;
          color: var(--mw-rs-muted, #5e554a);
          margin-block-end: 2px;
        }
      }

      .mw-rs-orphans-box {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding-block-start: 6px;
        border-block-start: 1px solid var(--mw-rs-border, rgba(25, 25, 24, 0.12));
      }
      .mw-rs-orphans-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
        max-block-size: 220px;
        overflow: auto;
      }
      .mw-rs-orphan-row {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 8px 10px;
        border-radius: 3px;
        background: var(--mw-rs-surface-2, #f6f0e4);
        font-size: 12px;
      }
      .mw-rs-orphan-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .mw-rs-orphan-reason {
        color: var(--mw-rs-muted, #62615d);
        font-size: 11.5px;
      }

      /* Native row & drawer badges */
      .mw-rs-row-badge {
        min-block-size: 26px;
        min-inline-size: 24px;
        padding: 3px 10px;
        border-radius: 999px;
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.2;
        text-decoration: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        white-space: nowrap;
        flex-shrink: 0;
        margin-inline-start: auto;
        cursor: pointer;
        box-sizing: border-box;
      }
      .mw-rs-row-badge.mw-rs-row-synced {
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        border: 1px solid var(--mw-rs-soft-border, rgba(45, 106, 79, 0.28));
        color: var(--mw-rs-accent-text, #2d6a4f);
      }
      .mw-rs-row-badge.mw-rs-row-synced:hover {
        background: var(--mw-rs-soft-hover, rgba(45, 106, 79, 0.18));
      }
      .mw-rs-row-badge.mw-rs-row-ready {
        background: var(--mw-rs-accent-bg, #2d6a4f);
        border: 1px solid transparent;
        color: var(--mw-rs-accent-ink, #ffffff);
      }
      .mw-rs-row-badge.mw-rs-row-ready:hover:not(:disabled) {
        background: var(--mw-rs-accent-hover, #23533d);
      }
      .mw-rs-row-badge.mw-rs-row-unmatched {
        background: transparent;
        border: 1px solid var(--mw-rs-btn-border, rgba(25, 25, 24, 0.18));
        color: var(--mw-rs-accent-text, #2d6a4f);
      }
      .mw-rs-row-badge.mw-rs-row-unmatched:hover {
        background: var(--mw-rs-soft-bg, rgba(45, 106, 79, 0.11));
        border-color: var(--mw-rs-soft-border, rgba(45, 106, 79, 0.28));
      }

      #${RETAIL_SYNC_DRAWER_ID} {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 12px 14px;
        margin: 10px 0;
        border-radius: 4px;
        background: var(--mw-rs-surface-2, #f6f0e4);
        border: 1px solid var(--mw-rs-soft-border, rgba(45, 106, 79, 0.28));
        color: var(--mw-rs-text, #1f1b16);
        font-size: 12.5px;
        line-height: 1.4;
      }
      @media (prefers-reduced-motion: reduce) {
        #${RETAIL_SYNC_BAR_ID} *,
        #${RETAIL_SYNC_DRAWER_ID} *,
        .mw-rs-subnav-link,
        .mw-rs-row-badge {
          transition-duration: 0.01ms !important;
          animation-duration: 0.01ms !important;
        }
      }
      #${RETAIL_SYNC_DRAWER_ID} .mw-rs-drawer-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-weight: 600;
      }
      #${RETAIL_SYNC_DRAWER_ID} .mw-rs-drawer-splits {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }

      #${RETAIL_SYNC_BAR_ID} :focus-visible,
      .mw-rs-row-badge:focus-visible,
      .mw-rs-subnav-link:focus-visible,
      #${RETAIL_SYNC_DRAWER_ID} :focus-visible {
        outline: 2px solid var(--mw-rs-focus, #2d6a4f);
        outline-offset: 2px;
      }
    `;
    if (isNew) {
      (document.head || document.documentElement)?.appendChild?.(style);
    }
  }

  function csvSafeCell(val) {
    let s = String(val ?? "");
    const isPlainNumeric = /^[+-]?\d+(?:\.\d+)?$/.test(s.trim());
    if (!isPlainNumeric && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  }

  function formatPaymentMethodLabel(pm) {
    if (!pm) return "";
    if (typeof pm === "string") return pm.trim();
    if (typeof pm === "object") {
      const brand = String(pm.cardBrand || pm.brand || pm.type || "").trim();
      const last4 = String(pm.last4 || pm.digits || "").replace(/\D/g, "").slice(-4);
      if (brand && last4) return `${brand} ••${last4}`;
      if (last4) return `••${last4}`;
      return brand;
    }
    return "";
  }

  function resolveCategoryLabel(catIdOrName) {
    if (!catIdOrName) return "";
    const raw = String(catIdOrName).trim();
    const list = Array.isArray(state.categories) ? state.categories : [];
    const hit = list.find((c) => String(c?.id || "") === raw);
    return hit?.name || raw;
  }

  function formatLookbackLabel(days) {
    const d = Number(days) || 60;
    if (d === 365) return "1 year";
    if (d === 1095) return "3 years";
    if (d === 1825) return "5 years";
    if (d === 3650) return "10 years";
    return `${d} days`;
  }

  function computeSignedTxSum(txs) {
    return (txs || []).reduce((sum, t) => {
      const raw = Number(t?.amount);
      if (Number.isFinite(raw) && raw !== 0) return sum + raw;
      const abs = Math.abs(Number(t?.absAmount ?? 0) || 0);
      return sum + (t?.isCredit ? abs : -abs);
    }, 0);
  }

  function formatSignedMoney(val) {
    const n = Number(val) || 0;
    const sign = n > 0.004 ? "+" : n < -0.004 ? "-" : "";
    return `${sign}${formatMoney(Math.abs(n))}`;
  }

  function escapeHtmlText(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function triggerLedgerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function getFilteredMatchesForExport() {
    const q = state.filterQuery.trim().toLowerCase();
    return state.matches.filter((m) => {
      if (!m) return false;
      if (state.reviewFilter === "ready" && !isMatchReady(m)) return false;
      if (state.reviewFilter === "review" && !isMatchReview(m)) return false;
      if (state.reviewFilter === "synced" && !isMatchSynced(m)) return false;
      if (q && !getMatchSearchText(m).includes(q)) return false;
      return true;
    });
  }

  function exportCpaItemizedCsv(matchesList) {
    const list = Array.isArray(matchesList) && matchesList.length > 0 ? matchesList : state.matches;
    if (!list.length) return;
    const headers = [
      "Monarch Date",
      "Monarch Amount",
      "Receipt Date",
      "Receipt Total",
      "Price Diff",
      "Days Diff",
      "Store",
      "Order ID",
      "Item #",
      "Item Name",
      "Qty",
      "Unit Price",
      "Line Total",
      "Order Subtotal",
      "Tax",
      "Shipping",
      "Tip",
      "Gift Card Credit",
      "Card",
      "Category",
      "Match Type",
      "Status",
      "Order URL",
    ];
    const lines = [headers.map(csvSafeCell).join(",")];
    for (const m of list) {
      const o = m.order || {};
      const txs = Array.isArray(m.transactions) ? m.transactions : [];
      const txDate = txs[0]?.date ? String(txs[0].date).slice(0, 10) : "";
      const txAbsSum = txs.reduce((s, t) => s + Math.abs(Number(t?.amount ?? t?.absAmount ?? 0) || 0), 0);
      const txSignedSum = computeSignedTxSum(txs);
      const orderDate = o.orderDate ? String(o.orderDate).slice(0, 10) : "";
      const grand = resolveOrderGrandTotal(o);
      const refTotal =
        m.matchedAmount !== null && m.matchedAmount !== undefined && Number.isFinite(Number(m.matchedAmount))
          ? Number(m.matchedAmount)
          : grand;
      const priceDiff = refTotal !== null && txs.length > 0 ? (txAbsSum - refTotal).toFixed(2) : "";
      const oMs = parseUtcDayMs(orderDate);
      const tMs = parseUtcDayMs(txDate);
      const daysDiff = oMs !== null && tMs !== null ? String(Math.round((tMs - oMs) / 86_400_000)) : "";
      const status = isMatchSynced(m) ? (m.syncState === "split" ? "Split" : "Synced") : m.syncState === "failed" ? "Failed" : "Pending";
      const cardLabel = formatPaymentMethodLabel(o.paymentMethod) || txs[0]?.accountName || "";
      const realItems = (o.items || []).filter((it) => !isSyntheticOrderStubItem(it, o));
      const rowsToEmit = realItems.length > 0 ? realItems : [{ name: o.merchantName || "Order", quantity: 1, unitPrice: grand }];
      rowsToEmit.forEach((it, idx) => {
        const isFirst = idx === 0;
        const qty = Math.max(1, Number(it?.quantity) || 1);
        const uVal = it?.unitPrice ?? it?.price;
        const unitStr = uVal !== null && uVal !== undefined && Number.isFinite(Number(uVal)) ? Number(uVal).toFixed(2) : "";
        const lineStr = unitStr ? (Number(uVal) * qty).toFixed(2) : "";
        const rawCat =
          (Array.isArray(m.itemCategories) && m.itemCategories[idx]) ||
          m.selectedCategoryName ||
          m.selectedCategoryId ||
          m.categoryId ||
          "";
        const catName = resolveCategoryLabel(rawCat);
        lines.push(
          [
            txDate,
            isFirst && txs.length > 0 ? txSignedSum.toFixed(2) : "",
            orderDate,
            isFirst && grand !== null ? grand.toFixed(2) : "",
            isFirst ? priceDiff : "",
            isFirst ? daysDiff : "",
            o.merchantName || "",
            o.orderId || "",
            realItems.length > 0 ? idx + 1 : "",
            it?.name || it?.title || "",
            qty,
            unitStr,
            lineStr,
            isFirst && o.subtotal != null ? Number(o.subtotal).toFixed(2) : "",
            isFirst && o.tax != null ? Number(o.tax).toFixed(2) : "",
            isFirst && o.shipping != null ? Number(o.shipping).toFixed(2) : "",
            isFirst && o.tip != null ? Number(o.tip).toFixed(2) : "",
            isFirst && o.giftCardAmount != null ? Number(o.giftCardAmount).toFixed(2) : "",
            cardLabel,
            catName,
            m.tier || "Direct Match",
            status,
            safeHttpUrl(o.orderUrl),
          ]
            .map(csvSafeCell)
            .join(",")
        );
      });
    }
    const today = new Date().toISOString().slice(0, 10);
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    triggerLedgerDownload(blob, `milkweed-ledger-${today}.csv`);
  }

  function printReconciliationLedger(matchesList) {
    const list = Array.isArray(matchesList) && matchesList.length > 0 ? matchesList : state.matches;
    if (!list.length) return;
    const today = new Date().toISOString().slice(0, 10);
    let totalMonarchSigned = 0;
    let totalOrders = 0;
    let totalItems = 0;
    const rowHtml = list
      .map((m) => {
        const o = m.order || {};
        const txs = Array.isArray(m.transactions) ? m.transactions : [];
        const txDate = txs[0]?.date ? String(txs[0].date).slice(0, 10) : "—";
        const txAbsSum = txs.reduce((s, t) => s + Math.abs(Number(t?.amount ?? t?.absAmount ?? 0) || 0), 0);
        const txSigned = computeSignedTxSum(txs);
        const orderDate = o.orderDate ? String(o.orderDate).slice(0, 10) : "—";
        const grand = resolveOrderGrandTotal(o);
        const refTotal =
          m.matchedAmount !== null && m.matchedAmount !== undefined && Number.isFinite(Number(m.matchedAmount))
            ? Number(m.matchedAmount)
            : grand;
        const pDiff = refTotal !== null && txs.length > 0 ? Math.round((txAbsSum - refTotal) * 100) / 100 : null;
        totalMonarchSigned += txSigned;
        if (grand !== null) totalOrders += grand;
        const realItems = (o.items || []).filter((it) => !isSyntheticOrderStubItem(it, o));
        totalItems += Math.max(1, realItems.length);
        const itemsHtml =
          realItems.length > 0
            ? `<ol class="items">${realItems
                .map((it) => {
                  const qty = Number(it?.quantity || 1) > 1 ? `${it.quantity}× ` : "";
                  const uVal = it?.unitPrice ?? it?.price;
                  const pStr = uVal != null && Number.isFinite(Number(uVal)) ? ` <span>${formatMoney(Number(uVal) * (Number(it.quantity) || 1))}</span>` : "";
                  return `<li>${escapeHtmlText(`${qty}${it.name || it.title || "Item"}`)}${pStr}</li>`;
                })
                .join("")}</ol>`
            : `<span class="muted">Order #${escapeHtmlText(o.orderId || "—")}</span>`;
        const isFailed = m.syncState === "failed";
        const isSynced = isMatchSynced(m);
        const isReview = !isSynced && !isFailed && m.tier === "Near Match";
        const status = isSynced ? (m.syncState === "split" ? "SPLIT" : "SYNCED") : isFailed ? "FAILED" : isReview ? "REVIEW" : "READY";
        const stampCls = isFailed ? "stamp is-failed" : isReview ? "stamp is-warn" : "stamp";
        const diffStr = pDiff === null ? "—" : Math.abs(pDiff) < 0.005 ? "$0.00" : `${pDiff > 0 ? "+" : "-"}${formatMoney(Math.abs(pDiff))}`;
        const catLabel = resolveCategoryLabel(m.selectedCategoryName || m.selectedCategoryId || m.categoryId) || "—";
        const cardLabel = formatPaymentMethodLabel(o.paymentMethod);
        return `<tr>
          <td class="num"><strong>${txs.length > 0 ? escapeHtmlText(formatSignedMoney(txSigned)) : "—"}</strong><div class="sub">${escapeHtmlText(txDate)}</div></td>
          <td class="num"><strong>${grand !== null ? escapeHtmlText(formatMoney(grand)) : "—"}</strong><div class="sub">${escapeHtmlText(orderDate)}</div></td>
          <td class="num">${escapeHtmlText(diffStr)}</td>
          <td><strong>${escapeHtmlText(o.merchantName || "Retail")}</strong> <span class="muted">#${escapeHtmlText(o.orderId || "")}${cardLabel ? ` · ${escapeHtmlText(cardLabel)}` : ""}</span>${itemsHtml}</td>
          <td>${escapeHtmlText(catLabel)}</td>
          <td><span class="${stampCls}">${escapeHtmlText(status)}</span></td>
        </tr>`;
      })
      .join("\n");

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Milkweed Reconciliation Ledger — ${today}</title>
<style>
  @page { margin: 14mm; }
  body { margin: 0; padding: 28px 36px; background: #f6f0e4; color: #1f1b16; font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .sheet { max-width: 1020px; margin: 0 auto; background: #fcf9f2; border: 1px solid rgba(31,27,22,0.22); padding: 28px 32px; }
  header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 3px double rgba(31,27,22,0.3); padding-bottom: 12px; margin-bottom: 16px; }
  h1 { margin: 0; font: 500 26px/1.15 Georgia, "Iowan Old Style", serif; letter-spacing: -0.015em; }
  .colophon { font: 600 12px Georgia, serif; color: #2d6a4f; }
  .meta { display: flex; gap: 22px; flex-wrap: wrap; font: 500 11.5px ui-monospace, Menlo, monospace; color: #5e554a; margin-bottom: 16px; }
  .actions { margin-bottom: 14px; display: flex; gap: 8px; }
  .btn { padding: 6px 14px; border: 1px solid #2d6a4f; background: #2d6a4f; color: #fff; font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; border-radius: 3px; cursor: pointer; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  thead { display: table-header-group; }
  tfoot td { font-weight: 600; background: #efe8da; border-top: 2px solid rgba(31,27,22,0.25); }
  tr { break-inside: avoid; page-break-inside: avoid; }
  th { text-align: left; padding: 7px 8px; font: 600 10px ui-monospace, Menlo, monospace; text-transform: uppercase; letter-spacing: 0.06em; color: #5e554a; background: #efe8da; border-bottom: 2px solid rgba(31,27,22,0.25); }
  td { padding: 8px; vertical-align: top; border-bottom: 1px solid rgba(31,27,22,0.12); }
  .num { text-align: right; font-family: ui-monospace, Menlo, monospace; white-space: nowrap; }
  .sub { color: #5e554a; font-size: 11px; margin-top: 2px; }
  .muted { color: #5e554a; font-size: 11px; }
  .items { margin: 4px 0 0 16px; padding: 0; }
  .items li { margin: 1px 0; }
  .items span { font-family: ui-monospace, Menlo, monospace; color: #5e554a; }
  .stamp { display: inline-block; padding: 1px 6px; border: 1px solid #2d6a4f; color: #2d6a4f; font: 700 9.5px ui-monospace, Menlo, monospace; letter-spacing: 0.05em; }
  .stamp.is-warn { border-color: #855817; color: #855817; background: rgba(133,88,23,0.08); }
  .stamp.is-failed { border-color: #b91c1c; color: #b91c1c; background: rgba(185,28,28,0.08); }
  @media print { body { background: #fff; padding: 0; } .sheet { border: 0; padding: 0; } .actions { display: none; } }
</style>
</head>
<body>
  <div class="sheet">
    <div class="actions"><span class="muted">Press Cmd/Ctrl+P to print or save PDF</span></div>
    <header>
      <div><h1>Reconciliation Ledger</h1></div>
      <div class="colophon">Milkweed Ledger · milkweed.app</div>
    </header>
    <div class="meta">
      <span>Generated: ${today}</span>
      <span>Window: ${escapeHtmlText(formatLookbackLabel(state.settings.lookbackDays || 60))}</span>
      <span>Matched Orders: ${list.length}</span>
      <span>Line Items: ${totalItems}</span>
      <span>Monarch Net: ${escapeHtmlText(formatSignedMoney(totalMonarchSigned))}</span>
      <span>Receipt Total: ${escapeHtmlText(formatMoney(totalOrders))}</span>
    </div>
    <table>
      <thead>
        <tr>
          <th class="num">Monarch</th>
          <th class="num">Receipt</th>
          <th class="num">Diff</th>
          <th>Order &amp; Itemized Goods</th>
          <th>Category</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>${rowHtml}</tbody>
      <tfoot>
        <tr>
          <td class="num">${escapeHtmlText(formatSignedMoney(totalMonarchSigned))}</td>
          <td class="num">${escapeHtmlText(formatMoney(totalOrders))}</td>
          <td class="num"></td>
          <td colspan="3">Totals (${list.length} orders · ${totalItems} line items)</td>
        </tr>
      </tfoot>
    </table>
  </div>
</body>
</html>`;
    const blob = new Blob([html], { type: "text/html;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const win = window.open?.(url, "_blank", "noopener");
    if (!win) {
      triggerLedgerDownload(blob, `milkweed-ledger-${today}.html`);
    } else {
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  }

  function sendRuntimeMessage(payload) {
    try {
      const res = browserAPI?.runtime?.sendMessage?.(payload);
      if (res && typeof res.then === "function") {
        return res.catch(() => null);
      }
      return Promise.resolve(res || null);
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  // --- Correlation Helpers for Native Rows & Detail Drawer ---

  function inferPlatformFromText(lowerText) {
    if (/\b(?:amazon|amzn|whole foods)\b/.test(lowerText)) return "amazon";
    if (/\btarget\b/.test(lowerText)) return "target";
    if (/\b(?:walmart|wal-mart)\b/.test(lowerText)) return "walmart";
    if (/\bcostco\b/.test(lowerText)) return "costco";
    if (/\b(?:shop pay|shopify|shop\.app)\b/.test(lowerText)) return "shop_app";
    return "";
  }

  function extractCleanNodeText(rootEl) {
    if (!rootEl) return "";
    let text = String(rootEl.textContent || "");
    const ownBadge = rootEl.querySelector?.(`[${RETAIL_SYNC_ROW_ATTR}="1"]`);
    if (ownBadge?.textContent) {
      text = text.replace(ownBadge.textContent, " ");
    }
    const ownDrawer = rootEl.querySelector?.(`#${RETAIL_SYNC_DRAWER_ID}`);
    if (ownDrawer?.textContent) {
      text = text.replace(ownDrawer.textContent, " ");
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function parsePrimaryAmount(cleanText) {
    const m = cleanText.match(/\$\s*(\d[\d,]*\.\d{2})/);
    if (!m) return null;
    const val = Number.parseFloat(m[1].replace(/,/g, ""));
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  function findReconciledEntryForText(cleanText, usedKeys = new Set()) {
    const lower = cleanText.toLowerCase();
    const rowPlat = inferPlatformFromText(lower);
    const ledgerEntries = Object.entries(state.reconciledOrders || {}).filter(
      ([, v]) => v && typeof v === "object" && v.orderId
    );

    for (const [k, entry] of ledgerEntries) {
      const oid = normalizeOrderId(entry.orderId);
      if (oid.length >= 4 && lower.includes(oid)) {
        usedKeys.add(k);
        return entry;
      }
    }

    const rowAmt = parsePrimaryAmount(cleanText);
    if (!rowAmt) return null;

    for (const obs of state.observedRetailOrders || []) {
      if (!obs?.vendorOrderId) continue;
      if (rowPlat && obs.platform && obs.platform !== "retail" && obs.platform !== rowPlat) continue;
      if (Math.abs(Number(obs.grandTotal || 0) - rowAmt) > 0.02) continue;
      const oid = normalizeOrderId(obs.vendorOrderId);
      for (const [k, entry] of ledgerEntries) {
        if (usedKeys.has(k)) continue;
        if (normalizeOrderId(entry.orderId) === oid) {
          usedKeys.add(k);
          return entry;
        }
      }
    }

    for (const [k, entry] of ledgerEntries) {
      if (usedKeys.has(k)) continue;
      if (rowPlat && entry.sourcePlatform && entry.sourcePlatform !== "retail" && entry.sourcePlatform !== rowPlat) {
        continue;
      }
      if (Math.abs(Number(entry.amount || 0) - rowAmt) <= 0.02) {
        usedKeys.add(k);
        return entry;
      }
    }
    return null;
  }

  function findCandidateMatchForText(cleanText, usedMatchIndices = new Set()) {
    if (!Array.isArray(state.matches) || state.matches.length === 0) return null;
    const lower = cleanText.toLowerCase();
    const rowPlat = inferPlatformFromText(lower);
    const rowAmt = parsePrimaryAmount(cleanText);

    // 1. Direct order ID match
    for (let idx = 0; idx < state.matches.length; idx++) {
      if (usedMatchIndices.has(idx)) continue;
      const m = state.matches[idx];
      if (!m || m.syncState === "synced" || m.syncState === "split") continue;
      const oid = normalizeOrderId(m.order?.orderId);
      if (oid.length >= 4 && lower.includes(oid)) {
        usedMatchIndices.add(idx);
        return { match: m, index: idx };
      }
    }

    if (!rowAmt) return null;

    // 2. Observed retailOrdersConnection correlation by vendorOrderId
    for (const obs of state.observedRetailOrders || []) {
      if (!obs?.vendorOrderId) continue;
      if (rowPlat && obs.platform && obs.platform !== "retail" && obs.platform !== rowPlat) continue;
      if (Math.abs(Number(obs.grandTotal || 0) - rowAmt) > 0.02) continue;
      const oid = normalizeOrderId(obs.vendorOrderId);
      for (let idx = 0; idx < state.matches.length; idx++) {
        if (usedMatchIndices.has(idx)) continue;
        const m = state.matches[idx];
        if (!m || m.syncState === "synced" || m.syncState === "split") continue;
        if (normalizeOrderId(m.order?.orderId) === oid) {
          usedMatchIndices.add(idx);
          return { match: m, index: idx };
        }
      }
    }

    // 3. Platform + amount correlation against active exact matches
    for (let idx = 0; idx < state.matches.length; idx++) {
      if (usedMatchIndices.has(idx)) continue;
      const m = state.matches[idx];
      if (!m || m.syncState === "synced" || m.syncState === "split" || m.tier === "Near Match") continue;
      const plat = String(m.order?.sourcePlatform || "").toLowerCase();
      if (rowPlat && plat && plat !== "retail" && plat !== "monarch_retail_sync" && plat !== rowPlat) {
        continue;
      }
      const orderTotal = resolveOrderGrandTotal(m.order);
      const netAmt = Number(m.order?.netChargedAmount ?? orderTotal ?? 0);
      if (
        (orderTotal !== null && Math.abs(orderTotal - rowAmt) <= 0.02) ||
        (netAmt > 0 && Math.abs(netAmt - rowAmt) <= 0.02)
      ) {
        usedMatchIndices.add(idx);
        return { match: m, index: idx };
      }
    }
    return null;
  }

  // --- Background State & Action Handlers ---

  function ingestScanState(scanState) {
    if (!scanState || typeof scanState !== "object") return;
    state.scanCounts = scanState.counts || null;
    state.untaggedTxCount = typeof scanState.untaggedTxCount === "number" ? scanState.untaggedTxCount : null;
    state.receiptCount = typeof scanState.receiptCount === "number" ? scanState.receiptCount : null;
    if (Array.isArray(scanState.verboseLog) && scanState.verboseLog.length > 0) {
      state.verboseLog = scanState.verboseLog;
    }

    const hydrateMatch = (m, defaultChecked) => {
      const next = {
        ...m,
        checked: typeof m.checked === "boolean" ? m.checked : defaultChecked,
      };
      next._searchText = buildMatchSearchText(next);
      next._chargeTotal = (next.transactions || []).reduce(
        (s, t) => s + Math.abs(Number(t?.absAmount ?? t?.amount ?? 0) || 0),
        0
      );
      return next;
    };
    const exact = (scanState.matches || []).map((m) =>
      hydrateMatch(m, !(m.syncState === "synced" || m.syncState === "split"))
    );
    const near = (scanState.nearMatches || []).map((m) => hydrateMatch(m, false));

    state.matches = [...exact, ...near];
    state.orphanCharges = Array.isArray(scanState.orphanCharges) ? scanState.orphanCharges : [];
    state.unmatchedReceipts = Array.isArray(scanState.unmatchedReceipts) ? scanState.unmatchedReceipts : [];
    state.expandedDrawers.clear();
    state.renderedLimit = INITIAL_ROW_BATCH;

    const warningSuffix =
      Array.isArray(scanState.warnings) && scanState.warnings.length > 0
        ? ` Warning: ${scanState.warnings[0]}${scanState.warnings.length > 1 ? ` (+${scanState.warnings.length - 1} more)` : ""}`
        : "";
    if (exact.length > 0) {
      const c = scanState.counts || {};
      const parts = [];
      if (c.direct) parts.push(`${c.direct} direct`);
      if (c.split) parts.push(`${c.split} split`);
      if (c.tip) parts.push(`${c.tip} tip`);
      if (c.refund) parts.push(`${c.refund} refund`);
      state.statusText = `Matched ${exact.length} ${exact.length === 1 ? "order" : "orders"}${parts.length ? ` (${parts.join(", ")})` : ""}${near.length ? ` · ${near.length} near-match to review` : ""}.${warningSuffix}`;
      state.statusIsAlert = Boolean(warningSuffix);
    } else if (near.length > 0) {
      state.statusText = `0 exact matches within tolerance across ${scanState.receiptCount || 0} receipts — review ${near.length} near-match ${near.length === 1 ? "candidate" : "candidates"} below.${warningSuffix}`;
      state.statusIsAlert = Boolean(warningSuffix);
    } else if (typeof scanState.receiptCount === "number") {
      state.statusText = `Scanned ${scanState.receiptCount} receipts and ${scanState.untaggedTxCount || 0} untagged Monarch charges — 0 new matches.${warningSuffix}`;
      state.statusIsAlert = Boolean(warningSuffix);
    }
  }

  let hydrateInFlight = null;

  async function readStoredScanSettings() {
    try {
      const getter = browserAPI?.storage?.local?.get;
      if (typeof getter !== "function") return false;
      const stored = await getter.call(browserAPI.storage.local, [
        "lookback_days",
        "tolerance",
        "tolerance_days",
        "split_mode",
        "custom_tag",
      ]);
      if (!stored || typeof stored !== "object") return false;
      let applied = false;
      if (stored.lookback_days !== undefined) {
        state.settings.lookbackDays = Math.max(1, Math.min(3650, Number(stored.lookback_days) || 60));
        applied = true;
      }
      if (stored.tolerance !== undefined) {
        const t = Number(stored.tolerance);
        if (Number.isFinite(t)) {
          state.settings.tolerance = t;
          applied = true;
        }
      }
      if (stored.tolerance_days !== undefined) {
        const d = Math.round(Number(stored.tolerance_days));
        if (Number.isFinite(d)) {
          state.settings.toleranceDays = Math.max(0, Math.min(60, d));
          applied = true;
        }
      }
      if (stored.split_mode) {
        state.settings.splitMode = String(stored.split_mode) === "single" ? "single" : "split";
        applied = true;
      }
      if (stored.custom_tag !== undefined) {
        state.settings.customTag = stored.custom_tag ? String(stored.custom_tag) : "";
        applied = true;
      }
      return applied;
    } catch (_) {
      return false;
    }
  }

  async function hydrateFromBackground() {
    if (hydrateInFlight) return hydrateInFlight;
    state.hydrating = true;
    hydrateInFlight = (async () => {
      try {
        const res = await sendRuntimeMessage({ type: "MONARCH_RS_GET_STATE" });
        if (!res || !res.ok) {
          state.statusIsAlert = true;
          state.statusText = res?.error || "Could not reach Milkweed background worker. Reload the extension and try again.";
          renderAll();
          return;
        }
        state.hydrated = true;
        if (res.settings && !state.scanning) {
          state.settings = { ...state.settings, ...res.settings };
        }
        if (Array.isArray(res.retailers)) {
          state.retailers = res.retailers;
        }
        if (Array.isArray(res.categories) && res.categories.length > 0) {
          state.categories = res.categories;
        }
        if (res.reconciledOrders && typeof res.reconciledOrders === "object") {
          state.reconciledOrders = res.reconciledOrders;
        }
        state.undoSummary = res.undoSummary || null;
        if (res.inProgress) {
          state.scanning = true;
          state.verboseLog = Array.isArray(res.verboseLog) ? res.verboseLog : [];
          state.statusText = state.verboseLog[state.verboseLog.length - 1] || "Receipt scan in progress…";
        } else if (res.scanState && !state.scanning) {
          ingestScanState(res.scanState);
        }
        renderAll();
      } finally {
        state.hydrating = false;
        hydrateInFlight = null;
      }
    })();
    return hydrateInFlight;
  }

  async function runInPageScan({ forceRefresh = false } = {}) {
    if (state.scanning || state.applying) return;
    if (!state.hydrated) {
      const loadedFromStorage = await readStoredScanSettings();
      if (!loadedFromStorage) {
        await hydrateFromBackground();
        if (state.scanning || state.applying) return;
      }
    }
    state.collapsed = false;
    state.scanning = true;
    const myScanGen = (state.scanGen += 1);
    state.statusIsAlert = false;
    state.recoveryAction = null;
    state.statusText = "Starting receipt scan across connected retailers…";
    state.verboseLog = [];
    renderAll();

    const res = await sendRuntimeMessage({
      type: "MONARCH_RS_RUN_SCAN",
      lookbackDays: state.settings.lookbackDays,
      tolerance: state.settings.tolerance,
      toleranceDays: state.settings.toleranceDays,
      splitMode: state.settings.splitMode,
      customTag: state.settings.customTag,
      forceRefresh: Boolean(forceRefresh),
    });

    if (myScanGen !== state.scanGen) return;
    state.scanning = false;
    if (!res) {
      // Fallback if background bridge is unreachable
      state.statusIsAlert = true;
      state.statusText = "Could not reach Milkweed background worker. Reload the extension and try again.";
      renderAll();
      return;
    }
    if (res.cancelled) {
      state.statusText = "Scan cancelled.";
      renderAll();
      return;
    }
    if (!res.ok) {
      state.statusIsAlert = true;
      const waitHint = res.retryAfterSeconds ? ` Wait ~${Math.ceil(Number(res.retryAfterSeconds))}s and retry.` : "";
      state.statusText = `Scan failed: ${res.error || "Unknown error"}.${waitHint}`;
      state.recoveryAction = {
        label: "Retry scan",
        onClick: () => runInPageScan(),
      };
      renderAll();
      return;
    }

    if (Array.isArray(res.categories) && res.categories.length > 0) {
      state.categories = res.categories;
    }
    if (Array.isArray(res.retailers)) {
      state.retailers = res.retailers;
    }
    if (res.reconciledOrders && typeof res.reconciledOrders === "object") {
      state.reconciledOrders = res.reconciledOrders;
    }
    state.undoSummary = res.undoSummary || state.undoSummary;
    ingestScanState(res.state);
    renderAll();
  }

  async function cancelInPageScan() {
    state.scanGen += 1;
    await sendRuntimeMessage({ type: "MONARCH_RS_CANCEL_SCAN" });
    state.scanning = false;
    state.statusText = "Scan cancelled.";
    renderAll();
  }

  async function applyMatchesSubset(targetMatches, { paced = false } = {}) {
    if (state.applying || state.scanning || !Array.isArray(targetMatches) || targetMatches.length === 0) return;
    state.applying = true;
    state.statusIsAlert = false;
    state.recoveryAction = null;
    state.statusText = `Applying ${targetMatches.length} ${targetMatches.length === 1 ? "match" : "matches"} to Monarch…`;
    renderAll();

    const res = await sendRuntimeMessage({
      type: "MONARCH_RS_APPLY_MATCHES",
      matches: targetMatches,
      splitMode: state.settings.splitMode,
      customTag: state.settings.customTag,
      paced,
    });

    state.applying = false;
    if (!res || !res.ok) {
      state.statusIsAlert = true;
      state.statusText = `Apply failed: ${res?.error || "Could not reach Milkweed background worker."}`;
      renderAll();
      return;
    }

    if (res.reconciledOrders && typeof res.reconciledOrders === "object") {
      state.reconciledOrders = res.reconciledOrders;
      try {
        window.localStorage?.setItem?.(RECONCILED_ORDERS_KEY, JSON.stringify(res.reconciledOrders));
      } catch (_) {}
      window.dispatchEvent(
        new CustomEvent("milkweed:reconciled-orders-change", {
          detail: { reconciledOrders: res.reconciledOrders },
        })
      );
    }
    state.undoSummary = res.undoSummary || null;

    const resultByKey = new Map();
    for (const r of res.results || []) {
      if (r?.matchKey) resultByKey.set(r.matchKey, r);
    }

    for (const m of state.matches) {
      const outcome = resultByKey.get(m.matchKey);
      if (!outcome) continue;
      if (outcome.ok) {
        m.syncState = outcome.syncState || "synced";
        m.syncError = null;
        m.checked = false;
      } else {
        m.syncState = "failed";
        m.syncError = outcome.error || "Update failed";
        if (Array.isArray(outcome.splitAppliedTxIds)) {
          m.splitAppliedTxIds = Array.from(
            new Set([...(Array.isArray(m.splitAppliedTxIds) ? m.splitAppliedTxIds : []), ...outcome.splitAppliedTxIds])
          );
        }
        if (Array.isArray(outcome.completedTxIds)) {
          m.completedTxIds = Array.from(
            new Set([...(Array.isArray(m.completedTxIds) ? m.completedTxIds : []), ...outcome.completedTxIds])
          );
        }
      }
    }

    if (res.recoveryError) {
      state.statusIsAlert = true;
      const waitSec = res.recoveryError.retryAfterSeconds
        ? ` (retry in ~${Math.ceil(Number(res.recoveryError.retryAfterSeconds))}s)`
        : "";
      state.statusText = `Applied ${res.appliedCount}, paused on Monarch error: ${res.recoveryError.message}${waitSec}`;
      state.recoveryAction = {
        label: "Retry remaining",
        onClick: () => applySelectedMatches({ paced: true }),
      };
    } else if (res.failedCount > 0) {
      state.statusIsAlert = true;
      state.statusText =
        res.appliedCount > 0
          ? `Applied ${res.appliedCount}, ${res.failedCount} failed: ${res.lastErrorMsg}`
          : `Failed (${res.failedCount}): ${res.lastErrorMsg}`;
    } else {
      state.statusIsAlert = false;
      state.statusText = `Applied ${res.appliedCount} ${res.appliedCount === 1 ? "update" : "updates"} to Monarch.`;
    }

    renderAll();
  }

  function isMatchSynced(m) {
    return m?.syncState === "synced" || m?.syncState === "split";
  }

  function isMatchReview(m) {
    return (
      !isMatchSynced(m) &&
      (m?.tier === "Near Match" || (m?.tier === "Direct Match" && Number(m?.delta || 0) >= 0.005))
    );
  }

  function isMatchReady(m) {
    return !isMatchSynced(m) && !isMatchReview(m);
  }

  function getMatchSearchText(match) {
    if (match && typeof match._searchText === "string") return match._searchText;
    const text = buildMatchSearchText(match);
    if (match && typeof match === "object") match._searchText = text;
    return text;
  }

  function getVisibleSelectedMatches() {
    const q = state.filterQuery.trim().toLowerCase();
    return state.matches.filter((m) => {
      if (!m || !m.checked || isMatchSynced(m)) return false;
      if (state.reviewFilter === "ready" && !isMatchReady(m)) return false;
      if (state.reviewFilter === "review" && !isMatchReview(m)) return false;
      if (state.reviewFilter === "synced") return false;
      if (!q) return true;
      return getMatchSearchText(m).includes(q);
    });
  }

  function applySelectedMatches({ paced = false } = {}) {
    const selected = getVisibleSelectedMatches();
    if (selected.length === 0) return;
    return applyMatchesSubset(selected, { paced });
  }

  async function undoLastSync({ paced = false } = {}) {
    if (state.undoing || state.applying || !state.undoSummary) return;
    state.undoing = true;
    state.statusIsAlert = false;
    state.recoveryAction = null;
    state.statusText = `Reverting ${state.undoSummary.count} ${state.undoSummary.count === 1 ? "transaction" : "transactions"} in Monarch…`;
    renderAll();

    const res = await sendRuntimeMessage({
      type: "MONARCH_RS_UNDO_LAST",
      paced,
    });

    state.undoing = false;
    if (!res || !res.ok) {
      state.statusIsAlert = true;
      state.statusText = res?.error || "Undo failed.";
      renderAll();
      return;
    }

    if (res.reconciledOrders && typeof res.reconciledOrders === "object") {
      state.reconciledOrders = res.reconciledOrders;
      try {
        window.localStorage?.setItem?.(RECONCILED_ORDERS_KEY, JSON.stringify(res.reconciledOrders));
      } catch (_) {}
      window.dispatchEvent(
        new CustomEvent("milkweed:reconciled-orders-change", {
          detail: { reconciledOrders: res.reconciledOrders },
        })
      );
    }
    state.undoSummary = res.undoSummary || null;

    const revertedSet = new Set((res.revertedTxIds || []).map((id) => String(id)));
    for (const m of state.matches) {
      const hit = (m.transactions || []).some((t) => revertedSet.has(String(t?.id || "")));
      if (hit) {
        m.syncState = null;
        m.checked =
          m.tier !== "Near Match" &&
          !(m.tier === "Direct Match" && Number(m.delta || 0) >= 0.02);
      }
    }

    if (res.recoveryError) {
      state.statusIsAlert = true;
      state.statusText = `Reverted ${res.reverted}, paused on Monarch error: ${res.recoveryError.message}`;
      state.recoveryAction = {
        label: "Retry undo",
        onClick: () => undoLastSync({ paced: true }),
      };
    } else {
      state.statusIsAlert = res.failed > 0;
      state.statusText =
        res.failed > 0
          ? `Reverted ${res.reverted} (${res.failed} failed${res.error ? `: ${res.error}` : ""}).`
          : `Reverted ${res.reverted} ${res.reverted === 1 ? "transaction" : "transactions"}.`;
    }

    renderAll();
  }

  // --- DOM Builders ---

  function buildMatchSearchText(match) {
    const o = match?.order || {};
    const items = (o.items || []).map((i) => i?.name || i?.title || "").join(" ");
    const txMeta = (match?.transactions || [])
      .map((t) => `${Math.abs(Number(t?.amount || 0)).toFixed(2)} ${t?.accountName || ""}`)
      .join(" ");
    return `${o.merchantName || ""} ${o.orderId || ""} ${o.orderDate || ""} ${resolveOrderGrandTotal(o) ?? ""} ${txMeta} ${items} ${match?.selectedCategoryName || match?.categoryId || ""}`.toLowerCase();
  }

  function buildCategorySelectEl(selectedId, fallbackLabel, className, ariaLabel) {
    let sel;
    if (Array.isArray(state.categories) && state.categories.length > 0) {
      const sig = `${state.categories.length}:${state.categories[0]?.id || ""}:${state.categories[state.categories.length - 1]?.id || ""}`;
      if (!catSelectTemplate || catSelectTemplateSig !== sig) {
        const tpl = document.createElement("select");
        for (const c of state.categories) {
          const opt = document.createElement("option");
          opt.value = c.id;
          opt.textContent = c.name;
          tpl.appendChild(opt);
        }
        catSelectTemplate = tpl;
        catSelectTemplateSig = sig;
      }
      if (typeof catSelectTemplate.cloneNode === "function") {
        sel = catSelectTemplate.cloneNode(true);
      } else {
        sel = document.createElement("select");
        for (const c of state.categories) {
          const opt = document.createElement("option");
          opt.value = c.id;
          opt.textContent = c.name;
          if (selectedId && String(c.id) === String(selectedId)) opt.selected = true;
          sel.appendChild(opt);
        }
      }
      if (selectedId) {
        sel.value = String(selectedId);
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
      opt.value = fallbackLabel || "Shopping";
      opt.textContent = fallbackLabel || "Shopping";
      opt.selected = true;
      sel.appendChild(opt);
    }
    sel.className = className;
    sel.setAttribute("aria-label", ariaLabel);
    return sel;
  }

  function buildOrderTotalsInline(order, { includeGrandTotal = true } = {}) {
    const wrap = document.createElement("span");
    wrap.className = "mw-rs-order-totals tabular";
    let hasContent = false;
    const grand = resolveOrderGrandTotal(order);
    if (includeGrandTotal && grand !== null) {
      const gt = document.createElement("span");
      gt.className = "mw-rs-order-total";
      gt.textContent = formatMoney(grand);
      wrap.appendChild(gt);
      hasContent = true;
    }

    const parts = [];
    if (order?.tax && Number(order.tax) > 0) parts.push(`+${formatMoney(order.tax)} tax`);
    if (order?.shipping && Number(order.shipping) > 0) parts.push(`+${formatMoney(order.shipping)} ship`);
    if (order?.tip && Number(order.tip) > 0) parts.push(`+${formatMoney(order.tip)} tip`);
    if (parts.length > 0) {
      const chip = document.createElement("span");
      chip.className = "mw-rs-order-chip";
      chip.textContent = `(${parts.join(" ")})`;
      wrap.appendChild(chip);
      hasContent = true;
    }
    if (order?.giftCardAmount && Number(order.giftCardAmount) > 0) {
      const gc = document.createElement("span");
      gc.className = "mw-rs-order-chip";
      gc.textContent = `${parts.length > 0 ? " · " : ""}-${formatMoney(order.giftCardAmount)} gift card`;
      wrap.appendChild(gc);
      hasContent = true;
    }
    if (
      order?.netChargedAmount !== null &&
      order?.netChargedAmount !== undefined &&
      Number(order.netChargedAmount) > 0 &&
      grand !== null &&
      Math.abs(Number(order.netChargedAmount) - grand) >= 0.01
    ) {
      const net = document.createElement("span");
      net.className = "mw-rs-order-chip";
      net.textContent = ` → ${formatMoney(order.netChargedAmount)} net`;
      wrap.appendChild(net);
      hasContent = true;
    }
    return hasContent ? wrap : null;
  }

  function buildInlineSplitDrawerTd(match, index) {
    const td = document.createElement("td");
    td.colSpan = 7;
    td.style.padding = "0";

    const box = document.createElement("div");
    box.className = "mw-rs-inline-drawer";

    const items = Array.isArray(match.order?.items) ? match.order.items : [];
    const splits = Array.isArray(match.previewSplits) ? match.previewSplits : [];
    const showSplits = Boolean(match.canItemSplit && splits.length > 1 && state.settings.splitMode === "split");
    const splitByIdx = new Map();
    splits.forEach((sp, sIdx) => {
      const k = typeof sp?._itemIndex === "number" ? sp._itemIndex : sIdx;
      splitByIdx.set(k, sp);
    });

    items.forEach((it, itemIdx) => {
      const row = document.createElement("div");
      row.className = "mw-rs-split-line";

      const left = document.createElement("span");
      left.textContent = `${Number(it.quantity || 1)}× ${it.name || it.title || "Item"}`;

      const right = document.createElement("span");
      right.className = "mw-rs-split-right tabular";

      const unitP = it.unitPrice ?? it.price;
      if (unitP !== null && unitP !== undefined && Number.isFinite(Number(unitP))) {
        const pSpan = document.createElement("span");
        pSpan.textContent = formatMoney(Number(unitP));
        right.appendChild(pSpan);
      }

      if (showSplits) {
        const sp = splitByIdx.get(itemIdx);
        if (sp) {
          const pill = document.createElement("span");
          pill.className = "mw-rs-split-pill";
          pill.textContent = `Split ${Number(sp.amount) >= 0 ? "+" : "-"}${formatMoney(Math.abs(Number(sp.amount)))}`;
          right.appendChild(pill);
        }
        const selectedItemCat = Array.isArray(match.itemCategories) ? match.itemCategories[itemIdx] : null;
        const itemSel = buildCategorySelectEl(
          selectedItemCat,
          String(selectedItemCat || "Shopping"),
          "mw-rs-item-cat-select",
          `Split category for ${it.name || it.title || "item"}`
        );
        itemSel.addEventListener("change", async () => {
          if (!Array.isArray(match.itemCategories)) match.itemCategories = [];
          match.itemCategories[itemIdx] = itemSel.value;
          const chosenOpt = Array.from(itemSel.options || []).find((o) => o.value === itemSel.value);
          const updated = await sendRuntimeMessage({
            type: "MONARCH_RS_UPDATE_MATCH_PREFS",
            match,
            itemIndex: itemIdx,
            categoryName: chosenOpt?.textContent || "",
            categories: state.categories,
            splitMode: state.settings.splitMode,
          });
          if (updated?.ok && updated.match) {
            state.matches[index] = { ...updated.match, checked: match.checked };
            renderWorkspaceBar();
          }
        });
        right.appendChild(itemSel);
      }

      row.append(left, right);
      box.appendChild(row);
    });

    const isMultiTx = Array.isArray(match.updates) && match.updates.length > 1;
    const noteId = `mw-rs-note-${index}`;
    const noteLbl = document.createElement("label");
    noteLbl.className = "mw-rs-note-label";
    noteLbl.setAttribute("for", noteId);
    noteLbl.textContent = isMultiTx
      ? "Monarch note (read-only for multi-shipment matches):"
      : "Monarch note (editable — preserves existing notes):";

    const noteArea = document.createElement("textarea");
    noteArea.id = noteId;
    noteArea.className = "mw-rs-note-input";
    noteArea.rows = 3;
    noteArea.readOnly = isMultiTx;
    noteArea.value =
      match.customNotes !== null && match.customNotes !== undefined
        ? match.customNotes
        : match.defaultMergedNote || match.notes || "";
    noteArea.addEventListener("input", () => {
      match.customNotes = noteArea.value;
    });

    box.append(noteLbl, noteArea);
    td.appendChild(box);
    return td;
  }

  function computeSubtitle(domReconciledRows, domUnmatchedRows) {
    let milkweedMatchedOnPage = 0;
    let remainingUnmatchedOnPage = 0;
    if (Array.isArray(state.observedRetailOrders) && state.observedRetailOrders.length > 0) {
      for (const obs of state.observedRetailOrders) {
        const oid = normalizeOrderId(obs?.vendorOrderId);
        const inLedger =
          Boolean(obs?.milkweedReconciled) ||
          (oid &&
            Object.values(state.reconciledOrders || {}).some(
              (e) => normalizeOrderId(e?.orderId) === oid
            ));
        if (inLedger) milkweedMatchedOnPage += 1;
        else if (obs?.nativeUnmatched) remainingUnmatchedOnPage += 1;
      }
    }

    const syncedDisplayCount = Math.max(milkweedMatchedOnPage, domReconciledRows);
    const unmatchedDisplayCount =
      state.observedRetailOrders.length > 0 ? remainingUnmatchedOnPage : domUnmatchedRows;
    const ledgerCount = Object.keys(state.reconciledOrders || {}).length;

    if (syncedDisplayCount > 0 && unmatchedDisplayCount > 0) {
      return `${syncedDisplayCount} matched by Milkweed · ${unmatchedDisplayCount} unmatched ready to scan.`;
    }
    if (syncedDisplayCount > 0) {
      return `${syncedDisplayCount} ${syncedDisplayCount === 1 ? "order" : "orders"} matched by Milkweed.`;
    }
    if (unmatchedDisplayCount > 0) {
      return `${unmatchedDisplayCount} unmatched ${unmatchedDisplayCount === 1 ? "order" : "orders"} ready to scan in Milkweed.`;
    }
    if (ledgerCount > 0) {
      return `${ledgerCount} ${ledgerCount === 1 ? "order" : "orders"} reconciled in Milkweed across Amazon, Target, Walmart, Costco, and Shop Pay.`;
    }
    return "Reconcile Amazon, Target, Walmart, Costco, and Shop Pay orders directly on this page.";
  }

  function renderWorkspaceBar(domReconciledRows = 0, domUnmatchedRows = 0) {
    const hostContainer =
      document.querySelector('[data-external-id="retail-orders-content"]')?.parentElement ||
      document.querySelector('[data-external-id="retail-sync-banner"]')?.parentElement ||
      document.querySelector('[data-external-id="retail-sync-tab"]') ||
      document.querySelector("main") ||
      document.querySelector('[data-external-id="scroll"]') ||
      document.querySelector('[class*="Scroll__Root"]');
    if (!hostContainer) return;

    const dark = isDarkTheme();
    let bar = document.getElementById(RETAIL_SYNC_BAR_ID);
    const firstNonBarChild = Array.from(hostContainer.children || []).find((c) => c !== bar) || null;
    const anchorBefore =
      hostContainer.querySelector?.('[data-external-id="retail-orders-content"]') ||
      hostContainer.querySelector?.('[data-external-id="retail-sync-banner"]') ||
      firstNonBarChild;

    if (!bar) {
      bar = document.createElement("section");
      bar.id = RETAIL_SYNC_BAR_ID;
      bar.setAttribute("aria-label", "Milkweed Retail Sync workspace");
      if (anchorBefore && anchorBefore.parentElement === hostContainer) {
        hostContainer.insertBefore(bar, anchorBefore);
      } else {
        hostContainer.appendChild(bar);
      }
    } else if (bar.parentElement !== hostContainer) {
      if (anchorBefore && anchorBefore.parentElement === hostContainer) {
        hostContainer.insertBefore(bar, anchorBefore);
      } else {
        hostContainer.appendChild(bar);
      }
    }
    applyThemeVars(bar, dark);
    lastMountedThemeDark = dark;

    const prevTableScrollTop = bar.querySelector?.(".mw-rs-table-wrapper")?.scrollTop || 0;
    const activeEl = document.activeElement;
    const focusRestoreId = activeEl && bar.contains?.(activeEl) && activeEl.id ? activeEl.id : null;
    const focusRestoreKey =
      !focusRestoreId && activeEl && bar.contains?.(activeEl)
        ? activeEl.getAttribute?.("data-mw-focus-key") || null
        : null;

    const children = [];
    let liveMsgSpan = null;
    let liveUpdateLogView = null;

    // 0. Unified same-viewport Milkweed page navigation strip
    const pageNav = document.createElement("nav");
    pageNav.className = "mw-rs-pagenav";
    pageNav.setAttribute("aria-label", "Milkweed pages");
    for (const item of [
      { label: "Reconcile", href: "/transactions/retail-sync", active: true },
      { label: "Map", href: "/transactions?view=milkweed-map", active: false },
      { label: "Analytics", href: "/transactions?view=milkweed", active: false },
      { label: "Settings", href: "/settings/referrals", active: false },
    ]) {
      const a = document.createElement("a");
      a.setAttribute("href", item.href);
      a.textContent = item.label;
      if (item.active) a.setAttribute("aria-current", "page");
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        if (!item.active) navigateSpa(item.href);
      });
      pageNav.appendChild(a);
    }
    children.push(pageNav);

    // 1. Top Row: Brand + Subtitle + Retailer Connection Strip + Collapse Toggle
    const topRow = document.createElement("div");
    topRow.className = "mw-rs-top-row";

    const brandGroup = document.createElement("div");
    brandGroup.className = "mw-rs-brand-group";

    const iconBox = document.createElement("span");
    iconBox.className = "mw-rs-brand-icon";
    iconBox.appendChild(createBotanicalIcon(17));

    const copyWrap = document.createElement("div");
    copyWrap.className = "mw-rs-bar-copy";

    const titleSpan = document.createElement("span");
    titleSpan.className = "mw-rs-bar-title";
    titleSpan.textContent = "Milkweed Retail Sync";

    const subSpan = document.createElement("span");
    subSpan.className = "mw-rs-bar-sub";
    subSpan.textContent = computeSubtitle(domReconciledRows, domUnmatchedRows);

    copyWrap.append(titleSpan, subSpan);
    brandGroup.append(iconBox, copyWrap);

    const strip = document.createElement("div");
    strip.className = "mw-rs-retailers-strip";

    for (const r of state.retailers) {
      const shortLabel = SHORT_STORE_NAMES[r.id] || r.displayName || r.id;
      const needsPerm = Boolean(r.needsPermission);
      const openHref = !needsPerm && !r.authenticated ? safeHttpUrl(r.signinUrl) : "";
      const pill = document.createElement(needsPerm ? "button" : openHref ? "a" : "span");
      pill.className = "mw-rs-store-pill";
      if (needsPerm) {
        pill.type = "button";
        pill.title = `${shortLabel}: browser access needed — click to allow`;
        pill.addEventListener("click", () => {
          sendRuntimeMessage({ type: "OPEN_PERMISSIONS_HELPER", grant: r.id });
        });
      } else if (openHref) {
        pill.setAttribute("href", openHref);
        pill.setAttribute("target", "_blank");
        pill.setAttribute("rel", "noopener noreferrer");
        pill.title = `${shortLabel}: sign in required — click to open ${shortLabel}`;
      } else {
        pill.title = r.email || r.userIdentifier ? `${shortLabel}: ${r.email || r.userIdentifier}` : `${shortLabel}: connected`;
      }

      const dot = document.createElement("span");
      dot.className = `mw-rs-dot ${r.authenticated ? "is-ok" : "is-warn"}`;
      dot.setAttribute("aria-hidden", "true");

      const nameNode = document.createElement("span");
      nameNode.textContent = shortLabel;
      pill.append(dot, nameNode);

      if (needsPerm) {
        const permSpan = document.createElement("span");
        permSpan.className = "mw-rs-store-count";
        permSpan.textContent = "Allow access ↗";
        pill.appendChild(permSpan);
      } else if (!r.authenticated && openHref) {
        const sign = document.createElement("span");
        sign.className = "mw-rs-store-count";
        sign.textContent = "Sign in ↗";
        pill.appendChild(sign);
      } else if (typeof r.lastScanCount === "number") {
        const cnt = document.createElement("span");
        cnt.className = "mw-rs-store-count tabular";
        cnt.textContent = `(${r.lastScanCount})`;
        pill.appendChild(cnt);
      }
      strip.appendChild(pill);
    }

    const retailersBtn = document.createElement("button");
    retailersBtn.type = "button";
    retailersBtn.className = "mw-rs-btn mw-rs-btn-xs";
    retailersBtn.textContent = "Retailers";
    retailersBtn.setAttribute("aria-label", "Retailers settings in Milkweed");
    retailersBtn.addEventListener("click", () => {
      navigateSpa("/settings/referrals");
    });
    strip.appendChild(retailersBtn);

    const collapseBtn = document.createElement("button");
    collapseBtn.type = "button";
    collapseBtn.id = "mw-rs-collapse-btn";
    collapseBtn.className = "mw-rs-btn mw-rs-btn-xs";
    collapseBtn.textContent = state.collapsed ? "Expand ▾" : "Hide ▴";
    collapseBtn.setAttribute("aria-expanded", state.collapsed ? "false" : "true");
    collapseBtn.addEventListener("click", () => {
      state.collapsed = !state.collapsed;
      renderWorkspaceBar(domReconciledRows, domUnmatchedRows);
    });
    strip.appendChild(collapseBtn);

    topRow.append(brandGroup, strip);
    children.push(topRow);

    if (state.collapsed) {
      replaceChildrenCompat(bar, children);
      barRefs = { bar, subSpan, msgSpan: null, updateLogView: null };
      return;
    }

    // 2. Controls & Action Row
    const controlsRow = document.createElement("div");
    controlsRow.className = "mw-rs-controls-row";

    const selectsGroup = document.createElement("div");
    selectsGroup.className = "mw-rs-selects-group";

    const buildLabeledSelect = (id, labelText, options, currentVal, onChange) => {
      const wrap = document.createElement("label");
      wrap.className = "mw-rs-field";
      wrap.setAttribute("for", id);
      const span = document.createElement("span");
      span.textContent = labelText;
      const sel = document.createElement("select");
      sel.id = id;
      sel.className = "mw-rs-select";
      for (const optDef of options) {
        const opt = document.createElement("option");
        opt.value = optDef.value;
        opt.textContent = optDef.label;
        if (String(optDef.value) === String(currentVal)) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.value = String(currentVal);
      sel.addEventListener("change", () => onChange(sel.value));
      wrap.append(span, sel);
      return wrap;
    };

    selectsGroup.append(
      buildLabeledSelect(
        "mw-rs-lookback",
        "Lookback",
        [
          { value: "30", label: "30 days" },
          { value: "60", label: "60 days" },
          { value: "90", label: "90 days" },
          { value: "365", label: "1 year" },
          { value: "1095", label: "3 years" },
          { value: "1825", label: "5 years" },
          { value: "3650", label: "10 years" },
        ],
        String(state.settings.lookbackDays || 60),
        (val) => {
          state.settings.lookbackDays = Number.parseInt(val, 10) || 60;
          try {
            browserAPI?.storage?.local?.set?.({ lookback_days: state.settings.lookbackDays });
          } catch (_) {}
        }
      ),
      buildLabeledSelect(
        "mw-rs-tolerance",
        "Tolerance",
        [
          { value: "0.00", label: "Exact" },
          { value: "0.01", label: "±$0.01" },
          { value: "0.05", label: "±$0.05" },
          { value: "0.25", label: "±$0.25" },
        ],
        Number(state.settings.tolerance ?? 0.01).toFixed(2),
        (val) => {
          const num = Number.parseFloat(val);
          if (Number.isFinite(num)) {
            state.settings.tolerance = num;
            try {
              browserAPI?.storage?.local?.set?.({ tolerance: num });
            } catch (_) {}
          }
        }
      ),
      buildLabeledSelect(
        "mw-rs-tolerance-days",
        "Days",
        [
          { value: "0", label: "Same day" },
          { value: "3", label: "±3 days" },
          { value: "7", label: "±7 days" },
          { value: "14", label: "±14 days" },
          { value: "30", label: "±30 days" },
        ],
        String(state.settings.toleranceDays ?? 14),
        (val) => {
          const days = Number.parseInt(val, 10);
          if (Number.isFinite(days)) {
            state.settings.toleranceDays = days;
            try {
              browserAPI?.storage?.local?.set?.({ tolerance_days: days });
            } catch (_) {}
          }
        }
      ),
      buildLabeledSelect(
        "mw-rs-split-mode",
        "Multi-item",
        [
          { value: "split", label: "Itemized splits" },
          { value: "single", label: "Single category" },
        ],
        String(state.settings.splitMode || "split"),
        (val) => {
          state.settings.splitMode = val === "single" ? "single" : "split";
          try {
            browserAPI?.storage?.local?.set?.({ split_mode: state.settings.splitMode });
          } catch (_) {}
          renderAll();
        }
      )
    );

    const actionsGroup = document.createElement("div");
    actionsGroup.className = "mw-rs-actions-group";

    const scanBtn = document.createElement("button");
    scanBtn.type = "button";
    scanBtn.className = "mw-rs-scan-btn";
    scanBtn.disabled = state.scanning || state.applying;
    scanBtn.textContent = state.scanning ? "Scanning…" : "Scan receipts";
    scanBtn.title = "Uses cached retailer receipts and Monarch pages (click ↻ for live refresh).";
    scanBtn.addEventListener("click", (e) => runInPageScan({ forceRefresh: Boolean(e?.shiftKey) }));
    actionsGroup.appendChild(scanBtn);

    if (!state.scanning) {
      const freshBtn = document.createElement("button");
      freshBtn.type = "button";
      freshBtn.id = "mw-rs-refresh-btn";
      freshBtn.className = "mw-rs-btn mw-rs-btn-xs";
      freshBtn.disabled = state.applying;
      freshBtn.textContent = "↻";
      freshBtn.title = "Force live refresh (bypass local scan cache)";
      freshBtn.setAttribute("aria-label", "Force live refresh");
      freshBtn.addEventListener("click", () => runInPageScan({ forceRefresh: true }));
      actionsGroup.appendChild(freshBtn);
    }

    if (state.scanning) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "mw-rs-btn mw-rs-cancel-btn";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => cancelInPageScan());
      actionsGroup.appendChild(cancelBtn);
    }

    const selectedMatches = getVisibleSelectedMatches();
    const applyBtn = document.createElement("button");
    applyBtn.type = "button";
    applyBtn.className = "mw-rs-btn mw-rs-btn-soft mw-rs-apply-btn tabular";
    applyBtn.disabled = state.applying || state.scanning || selectedMatches.length === 0;
    applyBtn.textContent = state.applying
      ? "Applying…"
      : `Apply matches (${selectedMatches.length})`;
    applyBtn.addEventListener("click", () => applySelectedMatches());
    actionsGroup.appendChild(applyBtn);

    if (state.undoSummary && state.undoSummary.count > 0) {
      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "mw-rs-btn mw-rs-undo-btn tabular";
      undoBtn.disabled = state.undoing || state.applying;
      const prefix = state.undoSummary.source === "auto" ? "Undo auto-sync" : "Undo last sync";
      undoBtn.textContent = state.undoing ? "Reverting…" : `${prefix} (${state.undoSummary.count})`;
      undoBtn.addEventListener("click", () => undoLastSync());
      actionsGroup.appendChild(undoBtn);
    }

    if (state.matches.length > 0) {
      const csvBtn = document.createElement("button");
      csvBtn.type = "button";
      csvBtn.id = "mw-rs-export-csv";
      csvBtn.className = "mw-rs-btn mw-rs-btn-xs";
      csvBtn.textContent = "Export CSV";
      csvBtn.title = "Download itemized CPA-ready ledger CSV for visible matches";
      csvBtn.addEventListener("click", () => exportCpaItemizedCsv(getFilteredMatchesForExport()));
      actionsGroup.appendChild(csvBtn);

      const printBtn = document.createElement("button");
      printBtn.type = "button";
      printBtn.id = "mw-rs-print-ledger";
      printBtn.className = "mw-rs-btn mw-rs-btn-xs";
      printBtn.textContent = "Print Ledger";
      printBtn.title = "Open a printable / Save-as-PDF reconciliation statement";
      printBtn.addEventListener("click", () => printReconciliationLedger(getFilteredMatchesForExport()));
      actionsGroup.appendChild(printBtn);
    }

    if (state.verboseLog.length > 0) {
      const logBtn = document.createElement("button");
      logBtn.type = "button";
      logBtn.id = "mw-rs-log-toggle";
      logBtn.className = "mw-rs-btn mw-rs-btn-xs mw-rs-log-toggle";
      logBtn.textContent = state.logOpen ? "Log ▴" : "Log ▾";
      logBtn.setAttribute("aria-expanded", state.logOpen ? "true" : "false");
      logBtn.addEventListener("click", () => {
        state.logOpen = !state.logOpen;
        renderWorkspaceBar(domReconciledRows, domUnmatchedRows);
      });
      actionsGroup.appendChild(logBtn);
    }

    controlsRow.append(selectsGroup, actionsGroup);
    children.push(controlsRow);

    // 3. Status / Recovery Banner
    if (state.statusText) {
      const statusBar = document.createElement("div");
      statusBar.className = `mw-rs-status-bar${state.statusIsAlert ? " is-alert" : ""}`;
      statusBar.setAttribute("role", state.statusIsAlert ? "alert" : "status");
      statusBar.setAttribute("aria-live", state.statusIsAlert ? "assertive" : "polite");
      const msgSpan = document.createElement("span");
      msgSpan.className = "mw-rs-status-msg";
      msgSpan.textContent = state.statusText;
      liveMsgSpan = msgSpan;
      statusBar.appendChild(msgSpan);

      if (state.recoveryAction) {
        const actWrap = document.createElement("div");
        actWrap.className = "mw-rs-status-actions";
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "mw-rs-btn mw-rs-btn-primary mw-rs-btn-xs";
        retryBtn.textContent = state.recoveryAction.label;
        retryBtn.addEventListener("click", state.recoveryAction.onClick);
        actWrap.appendChild(retryBtn);
        statusBar.appendChild(actWrap);
      }
      children.push(statusBar);
    }

    // 4. Collapsible Live Progress Log + Filter & Copy toolbar
    if (state.logOpen && state.verboseLog.length > 0) {
      const RS_LOG_FILTERS = {
        retailers: /\b(?:amazon|target|shop pay|walmart|costco|retail connector|receipts?|order cards?|order-history|payment swipe)/i,
        monarch: /\b(?:monarch|fetched \d+|reconciler|matcher|result\b)/i,
        issues: /\b(?:error|warn(?:ing)?|fail(?:ed)?|timed out|skipped|truncated|unavailable|sign-in|sign in|0 receipt|0 order|429|retry|cancelled|blocked)/i,
      };
      const computeVisibleLog = () => {
        const catRe = RS_LOG_FILTERS[state.logFilter] || null;
        const tokens = String(state.logQuery || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
        return state.verboseLog.filter((raw) => {
          const line = String(raw || "");
          if (catRe && !catRe.test(line)) return false;
          if (tokens.length > 0) {
            const lower = line.toLowerCase();
            for (const tok of tokens) {
              if (!lower.includes(tok)) return false;
            }
          }
          return true;
        });
      };

      const logWrap = document.createElement("div");
      logWrap.className = "mw-rs-log-wrap";

      const logHead = document.createElement("div");
      logHead.className = "mw-rs-log-head";

      const meta = document.createElement("div");
      meta.className = "mw-rs-log-meta";
      const logTitle = document.createElement("span");
      logTitle.className = "mw-rs-note-label";
      logTitle.textContent = "Scan output";
      const countEl = document.createElement("span");
      countEl.className = "mw-rs-log-count";
      meta.append(logTitle, countEl);

      const controls = document.createElement("div");
      controls.className = "mw-rs-log-controls";

      const logSearch = document.createElement("input");
      logSearch.type = "search";
      logSearch.className = "mw-rs-log-filter-input";
      logSearch.placeholder = "Filter output";
      logSearch.setAttribute("aria-label", "Filter scan output");
      logSearch.value = state.logQuery;

      const chipGroup = document.createElement("div");
      chipGroup.className = "mw-rs-log-chips";
      chipGroup.setAttribute("role", "group");
      chipGroup.setAttribute("aria-label", "Filter category");
      const chipDefs = [
        ["all", "All"],
        ["retailers", "Retailers"],
        ["monarch", "Monarch"],
        ["issues", "Issues"],
      ];
      const chipBtns = chipDefs.map(([id, label]) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "mw-rs-log-chip";
        b.textContent = label;
        b.setAttribute("aria-pressed", String(state.logFilter === id));
        b.dataset.logFilter = id;
        chipGroup.appendChild(b);
        return b;
      });

      const actionsWrap = document.createElement("div");
      actionsWrap.className = "mw-rs-log-actions";
      actionsWrap.setAttribute("role", "group");
      actionsWrap.setAttribute("aria-label", "Copy controls");

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "mw-rs-btn mw-rs-btn-xs";
      copyBtn.textContent = "Copy text";

      const copyAllBtn = document.createElement("button");
      copyAllBtn.type = "button";
      copyAllBtn.className = "mw-rs-btn mw-rs-btn-xs";
      copyAllBtn.textContent = "Copy all";

      const statusSpan = document.createElement("span");
      statusSpan.className = "mw-rs-log-status";
      statusSpan.setAttribute("role", "status");

      actionsWrap.append(copyBtn, copyAllBtn, statusSpan);
      const logToolbar = document.createElement("div");
      logToolbar.setAttribute("role", "toolbar");
      logToolbar.setAttribute("focusgroup", "toolbar wrap");
      logToolbar.setAttribute("aria-label", "Scan output controls");
      logToolbar.style.cssText = "display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;";
      logToolbar.append(chipGroup, actionsWrap);
      controls.append(logSearch, logToolbar);
      logHead.append(meta, controls);

      const pre = document.createElement("pre");
      pre.className = "mw-rs-log-pre";
      pre.tabIndex = 0;

      const updateLogView = () => {
        const filtered = computeVisibleLog();
        const isFiltered = state.logFilter !== "all" || Boolean(state.logQuery.trim());
        pre.textContent = filtered.length > 0 ? filtered.join("\n") : "No matching lines.";
        countEl.textContent = isFiltered
          ? `${filtered.length} / ${state.verboseLog.length}`
          : `${state.verboseLog.length} line${state.verboseLog.length === 1 ? "" : "s"}`;
        copyAllBtn.hidden = !isFiltered;
      };
      updateLogView();
      liveUpdateLogView = updateLogView;

      let lastStatusMsg = "";
      let statusTimer = null;
      const writeClipboard = async (btn, text, idleLabel) => {
        if (!text) return;
        let ok = false;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            ok = true;
          }
        } catch (_) {}
        if (!ok && typeof document.execCommand === "function") {
          const prev = document.activeElement;
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.cssText = "position:fixed;inset-block-start:0;opacity:0;";
          document.body?.append(ta);
          ta.select?.();
          try { ok = Boolean(document.execCommand("copy")); } catch (_) { ok = false; }
          ta.remove?.();
          prev?.focus?.({ preventScroll: true });
        }
        clearTimeout(statusTimer);
        btn.textContent = ok ? "Copied" : "Copy failed";
        let announce = ok ? "Copied" : "Copy failed";
        if (announce === lastStatusMsg) announce += "\u00A0";
        lastStatusMsg = ok ? "Copied" : "Copy failed";
        statusSpan.textContent = "";
        requestAnimationFrame(() => { if (statusSpan.isConnected) statusSpan.textContent = announce; });
        statusTimer = setTimeout(() => {
          if (btn.isConnected) btn.textContent = idleLabel;
          if (statusSpan.isConnected) statusSpan.textContent = "";
        }, 1600);
      };

      for (const b of chipBtns) {
        b.addEventListener("click", () => {
          state.logFilter = b.dataset.logFilter || "all";
          for (const other of chipBtns) other.setAttribute("aria-pressed", String(other === b));
          updateLogView();
        });
      }
      logSearch.addEventListener("input", () => {
        state.logQuery = logSearch.value || "";
        updateLogView();
      });
      logSearch.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && logSearch.value) {
          e.preventDefault();
          logSearch.value = "";
          state.logQuery = "";
          updateLogView();
        }
      });
      copyBtn.addEventListener("click", () => writeClipboard(copyBtn, computeVisibleLog().join("\n"), "Copy text"));
      copyAllBtn.addEventListener("click", () => writeClipboard(copyAllBtn, state.verboseLog.join("\n"), "Copy all"));

      if (typeof HTMLElement === "undefined" || !("focusGroup" in HTMLElement.prototype)) {
        const navItems = () => [...chipBtns, copyBtn, ...(copyAllBtn.hidden ? [] : [copyAllBtn])];
        navItems().forEach((el, i) => { el.tabIndex = i === 0 ? 0 : -1; });
        logHead.addEventListener("focusin", ({ target }) => {
          const items = navItems();
          if (items.includes(target)) items.forEach((el) => { el.tabIndex = el === target ? 0 : -1; });
        });
        logHead.addEventListener("keydown", (e) => {
          const items = navItems();
          const idx = items.indexOf(e.target);
          if (idx === -1) return;
          let step = 0;
          if (e.key === "ArrowRight") step = 1;
          else if (e.key === "ArrowLeft") step = -1;
          else if (e.key === "Home") step = -idx;
          else if (e.key === "End") step = items.length - 1 - idx;
          else return;
          e.preventDefault();
          const next = items[(idx + step + items.length) % items.length];
          items.forEach((el) => { el.tabIndex = el === next ? 0 : -1; });
          next.focus();
        });
      }

      logWrap.append(logHead, pre);
      children.push(logWrap);
    }

    // 5. Filter + Responsive Matches Table (incremental updates, batched rows, header sort)
    if (state.matches.length > 0) {
      const filterRow = document.createElement("div");
      filterRow.className = "mw-rs-filter-row";

      const filterInput = document.createElement("input");
      filterInput.type = "search";
      filterInput.id = "mw-rs-filter-input";
      filterInput.className = "mw-rs-filter-input";
      filterInput.placeholder = "Filter matches by merchant, item, amount, or order #";
      filterInput.setAttribute("aria-label", "Filter receipt matches");
      filterInput.value = state.filterQuery;
      filterRow.appendChild(filterInput);
      children.push(filterRow);

      let countReady = 0;
      let countReview = 0;
      let countSynced = 0;
      for (const m of state.matches) {
        if (isMatchSynced(m)) countSynced += 1;
        else if (isMatchReview(m)) countReview += 1;
        else countReady += 1;
      }

      const reviewBar = document.createElement("div");
      reviewBar.className = "mw-rs-review-bar";
      const pillGroup = document.createElement("div");
      pillGroup.className = "mw-rs-review-pills";
      pillGroup.setAttribute("role", "group");
      pillGroup.setAttribute("aria-label", "Filter matches by review state");
      const reviewPillEls = [];
      for (const [k, label, cnt] of [
        ["all", "All", state.matches.length],
        ["ready", "Ready", countReady],
        ["review", "Needs review", countReview],
        ["synced", "Synced", countSynced],
      ]) {
        const pb = document.createElement("button");
        pb.type = "button";
        pb.className = "mw-rs-review-pill";
        pb.setAttribute("aria-pressed", state.reviewFilter === k ? "true" : "false");
        pb.textContent = `${label} (${cnt})`;
        pb.addEventListener("click", () => {
          state.reviewFilter = k;
          state.renderedLimit = INITIAL_ROW_BATCH;
          for (const other of reviewPillEls) other.setAttribute("aria-pressed", other === pb ? "true" : "false");
          renderMatchesTbody();
        });
        reviewPillEls.push(pb);
        pillGroup.appendChild(pb);
      }
      const reviewSummary = document.createElement("span");
      reviewSummary.className = "mw-rs-review-summary";
      reviewBar.append(pillGroup, reviewSummary);
      children.push(reviewBar);

      const parseTs = (d) => {
        if (!d) return null;
        const t = d instanceof Date ? d.getTime() : Date.parse(String(d));
        return Number.isFinite(t) ? t : null;
      };
      const getSortKey = (m, key) => {
        if (key === "monarch_date_desc" || key === "monarch_date_asc") {
          const times = (m.transactions || []).map((t) => parseTs(t?.date)).filter((v) => v !== null);
          return times.length ? (key.endsWith("_asc") ? Math.min(...times) : Math.max(...times)) : null;
        }
        if (key === "monarch_amount_desc" || key === "monarch_amount_asc") {
          const txs = m.transactions || [];
          return txs.length ? (typeof m._chargeTotal === "number" ? m._chargeTotal : txs.reduce((s, t) => s + Math.abs(Number(t?.absAmount ?? t?.amount ?? 0) || 0), 0)) : null;
        }
        if (key === "retailer_date_desc" || key === "retailer_date_asc") return parseTs(m.order?.orderDate);
        if (key === "retailer_amount_desc" || key === "retailer_amount_asc") {
          return resolveOrderGrandTotal(m.order || {});
        }
        if (key === "diff_amount_desc" || key === "diff_amount_asc") {
          const txs = m.transactions || [];
          const ref = m.matchedAmount != null && Number.isFinite(Number(m.matchedAmount)) ? Number(m.matchedAmount) : resolveOrderGrandTotal(m.order || {});
          if (ref === null || txs.length === 0) return null;
          const txSum = typeof m._chargeTotal === "number" ? m._chargeTotal : txs.reduce((s, t) => s + Math.abs(Number(t?.amount ?? t?.absAmount ?? 0) || 0), 0);
          return Math.abs(Math.round((txSum - ref) * 100) / 100);
        }
        if (key === "diff_days_desc" || key === "diff_days_asc") {
          const oMs = parseUtcDayMs(m.order?.orderDate);
          const txs = m.transactions || [];
          if (oMs === null || txs.length === 0) return null;
          let best = null;
          for (const t of txs) {
            const tMs = parseUtcDayMs(t?.date);
            if (tMs === null) continue;
            const d = Math.abs(Math.round((tMs - oMs) / 86_400_000));
            if (best === null || d < best) best = d;
          }
          return best;
        }
        if (key === "details_merchant_asc" || key === "details_merchant_desc") {
          return String(m.order?.merchantName || "").trim().toLowerCase() || null;
        }
        if (key === "retailer_qty_desc" || key === "retailer_qty_asc") {
          const items = Array.isArray(m.order?.items) ? m.order.items : [];
          return items.reduce((s, it) => s + Math.max(1, Number(it?.quantity) || 1), 0);
        }
        if (key === "match_type_asc" || key === "match_type_desc") {
          if (m.syncState === "failed") return 0;
          if (m.tier === "Near Match") return 1;
          if (m.tier === "Direct Match" && Number(m.delta || 0) >= 0.005) return 2;
          if (isMatchSynced(m)) return 5;
          return 3;
        }
        if (key === "category_asc" || key === "category_desc") {
          return String(m.selectedCategoryName || m.categoryId || "").trim().toLowerCase() || null;
        }
        return null;
      };

      let currentVisibleEntries = [];
      let currentSelectableVisible = [];

      const computeVisibleEntries = () => {
        const q = state.filterQuery.trim().toLowerCase();
        const out = [];
        for (let idx = 0; idx < state.matches.length; idx++) {
          const m = state.matches[idx];
          if (state.reviewFilter === "ready" && !isMatchReady(m)) continue;
          if (state.reviewFilter === "review" && !isMatchReview(m)) continue;
          if (state.reviewFilter === "synced" && !isMatchSynced(m)) continue;
          if (!q || getMatchSearchText(m).includes(q)) {
            out.push({ match: m, index: idx });
          }
        }
        if (state.sortBy && state.sortBy !== "default") {
          const asc = state.sortBy.endsWith("_asc");
          const decorated = out.map((entry) => ({ entry, val: getSortKey(entry.match, state.sortBy) }));
          decorated.sort((a, b) => {
            if (a.val === null && b.val === null) return a.entry.index - b.entry.index;
            if (a.val === null) return 1;
            if (b.val === null) return -1;
            if (typeof a.val === "string" || typeof b.val === "string") {
              const cmp = SORT_COLLATOR.compare(String(a.val), String(b.val));
              return cmp !== 0 ? (asc ? cmp : -cmp) : a.entry.index - b.entry.index;
            }
            return a.val !== b.val ? (asc ? a.val - b.val : b.val - a.val) : a.entry.index - b.entry.index;
          });
          return decorated.map((d) => d.entry);
        }
        return out;
      };

      const tableWrap = document.createElement("div");
      tableWrap.className = "mw-rs-table-wrapper";
      tableWrap.setAttribute("tabindex", "0");
      tableWrap.setAttribute("role", "region");
      tableWrap.setAttribute("aria-label", "Milkweed receipt matches");

      const table = document.createElement("table");
      table.className = "mw-rs-table";

      const thead = document.createElement("thead");
      const headTr = document.createElement("tr");

      const thCheck = document.createElement("th");
      thCheck.className = "mw-rs-col-check";
      thCheck.setAttribute("scope", "col");
      const selectAllCb = document.createElement("input");
      selectAllCb.type = "checkbox";
      selectAllCb.className = "mw-rs-select-all";
      selectAllCb.setAttribute("aria-label", "Select all visible matches");
      thCheck.appendChild(selectAllCb);
      headTr.appendChild(thCheck);

      const sortBtnMeta = [];
      const makeSortBtn = ({ label, desc, asc, first = "desc", sub = false, title = "", ariaLabel = "" }) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = sub ? "mw-rs-th-sort-btn mw-rs-th-sort-sub" : "mw-rs-th-sort-btn";
        b.setAttribute("aria-description", "Sortable");
        b.textContent = label;
        if (title) b.title = title;
        if (ariaLabel) b.setAttribute("aria-label", ariaLabel);
        b.addEventListener("click", () => {
          const primary = first === "asc" ? asc : desc;
          const secondary = primary === asc ? desc : asc;
          state.sortBy = state.sortBy === primary ? secondary : state.sortBy === secondary ? "default" : primary;
          state.renderedLimit = INITIAL_ROW_BATCH;
          syncSortHeaders();
          renderMatchesTbody();
        });
        sortBtnMeta.push({ btn: b, asc, desc, sub });
        return b;
      };

      const colSpecs = [
        { cls: "mw-rs-th-cmp", primary: { label: "Monarch Charge", desc: "monarch_date_desc", asc: "monarch_date_asc", title: "Sort by Monarch date" }, sub: { label: "$", desc: "monarch_amount_desc", asc: "monarch_amount_asc", sub: true, title: "Sort by Monarch amount", ariaLabel: "Sort by Monarch amount" } },
        { cls: "mw-rs-th-cmp", primary: { label: "Receipt / Order", desc: "retailer_date_desc", asc: "retailer_date_asc", title: "Sort by receipt date" }, sub: { label: "$", desc: "retailer_amount_desc", asc: "retailer_amount_asc", sub: true, title: "Sort by receipt total", ariaLabel: "Sort by receipt total" } },
        { cls: "mw-rs-th-diff mw-rs-th-cmp-end", primary: { label: "Diff", desc: "diff_amount_desc", asc: "diff_amount_asc", title: "Sort by cent difference" }, sub: { label: "d", desc: "diff_days_desc", asc: "diff_days_asc", sub: true, title: "Sort by days difference", ariaLabel: "Sort by days difference" } },
        { cls: "", primary: { label: "Details", asc: "details_merchant_asc", desc: "details_merchant_desc", first: "asc", title: "Sort by store name" }, sub: { label: "Qty", desc: "retailer_qty_desc", asc: "retailer_qty_asc", sub: true, title: "Sort by item quantity", ariaLabel: "Sort by item quantity" } },
        { cls: "", primary: { label: "Match type", asc: "match_type_asc", desc: "match_type_desc", first: "asc", title: "Sort by match type" } },
        { cls: "", primary: { label: "Category", asc: "category_asc", desc: "category_desc", first: "asc", title: "Sort by category" } },
      ];

      const colThEls = [];
      for (const spec of colSpecs) {
        const th = document.createElement("th");
        th.setAttribute("scope", "col");
        if (spec.cls) th.className = spec.cls;
        const primaryBtn = makeSortBtn(spec.primary);
        sortBtnMeta[sortBtnMeta.length - 1].th = th;
        if (spec.sub) {
          const grp = document.createElement("span");
          grp.className = "mw-rs-th-sort-group";
          const subBtn = makeSortBtn(spec.sub);
          sortBtnMeta[sortBtnMeta.length - 1].th = th;
          grp.append(primaryBtn, subBtn);
          th.appendChild(grp);
        } else {
          th.appendChild(primaryBtn);
        }
        colThEls.push(th);
        headTr.appendChild(th);
      }
      thead.appendChild(headTr);
      table.appendChild(thead);

      const syncSortHeaders = () => {
        for (const th of colThEls) th.removeAttribute("aria-sort");
        for (const meta of sortBtnMeta) {
          let dir = "";
          if (state.sortBy === meta.asc) dir = "asc";
          else if (state.sortBy === meta.desc) dir = "desc";
          if (dir) {
            meta.btn.setAttribute("data-sort-dir", dir);
            meta.btn.setAttribute("aria-pressed", "true");
            if (!meta.sub && meta.th) meta.th.setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
          } else {
            meta.btn.removeAttribute("data-sort-dir");
            meta.btn.setAttribute("aria-pressed", "false");
          }
        }
      };
      syncSortHeaders();

      const tbody = document.createElement("tbody");

      const syncSelectionCounters = () => {
        let selCount = 0;
        let selTotal = 0;
        for (const { match } of currentSelectableVisible) {
          if (match.checked) {
            selCount += 1;
            selTotal += typeof match._chargeTotal === "number"
              ? match._chargeTotal
              : (match.transactions || []).reduce((s, t) => s + Math.abs(Number(t?.absAmount ?? t?.amount ?? 0) || 0), 0);
          }
        }
        reviewSummary.textContent = `${selCount} selected · ${formatMoney(selTotal)}`;
        selectAllCb.checked = currentSelectableVisible.length > 0 && selCount === currentSelectableVisible.length;
        selectAllCb.disabled = currentSelectableVisible.length === 0;
        applyBtn.disabled = state.applying || state.scanning || selCount === 0;
        applyBtn.textContent = state.applying ? "Applying…" : `Apply matches (${selCount})`;
      };

      const buildMatchRowTr = ({ match, index }) => {
        const order = match.order || {};
        const merchantName = order.merchantName || "Retail";
        const isSynced = isMatchSynced(match);
        const isFailed = match.syncState === "failed";
        const isNear = match.tier === "Near Match";

        const tr = document.createElement("tr");
        tr.className = "mw-rs-match-row";
        tr.setAttribute("data-match-index", String(index));

        // Col 1: Checkbox
        const tdCheck = document.createElement("td");
        tdCheck.className = "mw-rs-col-check";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.className = "mw-rs-match-cb";
        cb.checked = isSynced ? false : Boolean(match.checked);
        cb.disabled = isSynced;
        cb.setAttribute("aria-label", `Select match for ${merchantName} order`);
        cb.addEventListener("change", () => {
          match.checked = cb.checked;
          syncSelectionCounters();
        });
        tdCheck.appendChild(cb);

        // Col 2: Monarch Charge (signed $ link to Monarch tx + MM-DD date)
        const tdCharge = document.createElement("td");
        tdCharge.className = "mw-rs-charge-cell tabular";
        (match.transactions || []).forEach((tx) => {
          const entry = document.createElement("div");
          const amt = Math.abs(Number(tx?.amount || 0));
          const isCredit = Boolean(tx?.isCredit || Number(tx?.amount) > 0);
          const signed = `${isCredit ? "+" : "-"}${formatMoney(amt)}`;
          if (tx?.id) {
            const txHref = `/transactions/${encodeURIComponent(tx.id)}`;
            const link = document.createElement("a");
            link.className = "mw-rs-charge-link";
            link.setAttribute("href", txHref);
            link.textContent = `${signed} ↗`;
            link.addEventListener("click", (e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              navigateSpa(txHref);
            });
            entry.appendChild(link);
          } else {
            const s = document.createElement("span");
            s.textContent = signed;
            entry.appendChild(s);
          }
          const mmDd = formatMonthDay(tx?.date);
          if (mmDd) {
            const d = document.createElement("div");
            d.className = "mw-rs-charge-meta";
            d.textContent = mmDd;
            entry.appendChild(d);
          }
          tdCharge.appendChild(entry);
        });

        // Col 3: Receipt / Order (grand total over MM-DD beside Monarch Charge)
        const tdOrder = document.createElement("td");
        tdOrder.className = "mw-rs-order-cmp-cell tabular";
        const grand = resolveOrderGrandTotal(order);
        const gtDiv = document.createElement("div");
        gtDiv.className = "mw-rs-order-cmp-total";
        gtDiv.textContent = grand !== null ? formatMoney(grand) : "—";
        tdOrder.appendChild(gtDiv);
        const orderMmDd = formatMonthDay(order.orderDate);
        if (orderMmDd) {
          const dDiv = document.createElement("div");
          dDiv.className = "mw-rs-order-cmp-date";
          dDiv.textContent = orderMmDd;
          tdOrder.appendChild(dDiv);
        }

        // Col 4: Diff (price delta over date delta)
        const tdDiff = document.createElement("td");
        tdDiff.className = "mw-rs-diff-cell tabular";
        const txList = Array.isArray(match.transactions) ? match.transactions : [];
        const txTotalSum = typeof match._chargeTotal === "number"
          ? match._chargeTotal
          : txList.reduce((s, t) => s + Math.abs(Number(t?.amount ?? t?.absAmount ?? 0) || 0), 0);
        const hasMatchedRef = match.matchedAmount !== null && match.matchedAmount !== undefined && Number.isFinite(Number(match.matchedAmount));
        const refTotal = hasMatchedRef ? Number(match.matchedAmount) : grand;
        const priceDiff = refTotal !== null && refTotal !== undefined && txList.length > 0
          ? Math.round((txTotalSum - Number(refTotal)) * 100) / 100
          : null;
        const orderDayMs = parseUtcDayMs(order.orderDate);
        let dateDiffDays = null;
        if (orderDayMs !== null && txList.length > 0) {
          let best = null;
          for (const t of txList) {
            const txMs = parseUtcDayMs(t?.date);
            if (txMs === null) continue;
            const d = Math.round((txMs - orderDayMs) / 86_400_000);
            if (best === null || Math.abs(d) < Math.abs(best)) best = d;
          }
          dateDiffDays = best;
        }
        const diffTips = [];
        const pDiffDiv = document.createElement("div");
        pDiffDiv.className = "mw-rs-diff-amount";
        if (priceDiff === null) {
          pDiffDiv.textContent = "—";
        } else if (Math.abs(priceDiff) < 0.005) {
          pDiffDiv.className = "mw-rs-diff-amount is-exact";
          pDiffDiv.textContent = "$0.00";
          diffTips.push(`Exact amount match (${formatMoney(txTotalSum)} vs ${formatMoney(refTotal)})`);
        } else {
          const sign = priceDiff > 0 ? "+" : "-";
          pDiffDiv.className = "mw-rs-diff-amount is-warn";
          pDiffDiv.textContent = `${sign}${formatMoney(Math.abs(priceDiff))}`;
          diffTips.push(`Monarch ${formatMoney(txTotalSum)} vs receipt ${formatMoney(refTotal)} (${sign}${formatMoney(Math.abs(priceDiff))})`);
        }
        tdDiff.appendChild(pDiffDiv);

        const dDiffDiv = document.createElement("div");
        dDiffDiv.className = "mw-rs-diff-days";
        if (dateDiffDays === null) {
          dDiffDiv.textContent = "—";
        } else if (dateDiffDays === 0) {
          dDiffDiv.className = "mw-rs-diff-days is-exact";
          dDiffDiv.textContent = "0d";
          diffTips.push("Same day");
        } else {
          const sign = dateDiffDays > 0 ? "+" : "";
          if (Math.abs(dateDiffDays) > 7) dDiffDiv.className = "mw-rs-diff-days is-warn";
          dDiffDiv.textContent = `${sign}${dateDiffDays}d`;
          diffTips.push(
            dateDiffDays > 0
              ? `Posted ${dateDiffDays} ${dateDiffDays === 1 ? "day" : "days"} after order`
              : `Posted ${Math.abs(dateDiffDays)} ${Math.abs(dateDiffDays) === 1 ? "day" : "days"} before order`
          );
        }
        tdDiff.appendChild(dDiffDiv);
        if (diffTips.length > 0) tdDiff.title = diffTips.join(" · ");

        // Col 5: Details (clean store link, tax/tip/gift breakdown, numbered items, Splits & note)
        const tdDetails = document.createElement("td");
        tdDetails.className = "mw-rs-details-cell";
        const headLine = document.createElement("div");
        headLine.className = "mw-rs-order-head";

        const safeOrderUrl = safeHttpUrl(order.orderUrl);
        if (safeOrderUrl) {
          const storeLink = document.createElement("a");
          storeLink.className = "mw-rs-merchant-link";
          storeLink.setAttribute("href", safeOrderUrl);
          storeLink.setAttribute("target", "_blank");
          storeLink.setAttribute("rel", "noopener noreferrer");
          storeLink.textContent = `${merchantName} ↗`;
          headLine.appendChild(storeLink);
        } else {
          const storeSpan = document.createElement("span");
          storeSpan.className = "mw-rs-merchant-link";
          storeSpan.textContent = merchantName;
          headLine.appendChild(storeSpan);
        }

        const totalsChip = buildOrderTotalsInline(order, { includeGrandTotal: false });
        if (totalsChip) headLine.appendChild(totalsChip);
        const cardTxt = formatPaymentMethodLabel(order.paymentMethod);
        if (cardTxt) {
          const cardBadge = document.createElement("span");
          cardBadge.className = "mw-rs-card-badge";
          cardBadge.textContent = cardTxt;
          headLine.appendChild(cardBadge);
        }
        tdDetails.appendChild(headLine);

        const realItems = (order.items || []).filter((it) => !isSyntheticOrderStubItem(it, order));
        if (realItems.length > 0) {
          const ol = document.createElement("ol");
          ol.className = "mw-rs-items-ol";
          realItems.forEach((it, itemIdx) => {
            const li = document.createElement("li");
            li.className = "mw-rs-items-li";
            const num = document.createElement("span");
            num.className = "mw-rs-item-num tabular";
            num.setAttribute("aria-hidden", "true");
            num.textContent = `${itemIdx + 1}.`;
            const nm = document.createElement("span");
            nm.className = "mw-rs-item-name";
            const qty = Number(it.quantity || 1) > 1 ? `${it.quantity}× ` : "";
            nm.textContent = `${qty}${it.name || it.title || "Item"}`;
            li.append(num, nm);

            const unitVal = it.unitPrice ?? it.price;
            if (unitVal !== null && unitVal !== undefined && Number.isFinite(Number(unitVal))) {
              const p = document.createElement("span");
              p.className = "mw-rs-item-price tabular";
              p.textContent = formatMoney(Number(unitVal) * Number(it.quantity || 1));
              li.appendChild(p);
            }
            ol.appendChild(li);
          });
          tdDetails.appendChild(ol);
        }

        const drawerOpen = state.expandedDrawers.has(index);
        const drawerId = `mw-rs-inline-drawer-${index}`;
        const expandBtn = document.createElement("button");
        expandBtn.type = "button";
        expandBtn.className = "mw-rs-expand-btn";
        expandBtn.setAttribute("aria-expanded", drawerOpen ? "true" : "false");
        expandBtn.setAttribute("aria-controls", drawerId);
        expandBtn.textContent = drawerOpen ? "▾ Splits & note" : "› Splits & note";
        expandBtn.addEventListener("click", () => {
          const existingDrawer = document.getElementById(drawerId);
          if (state.expandedDrawers.has(index)) {
            state.expandedDrawers.delete(index);
            existingDrawer?.remove?.();
            expandBtn.setAttribute("aria-expanded", "false");
            expandBtn.textContent = "› Splits & note";
          } else {
            state.expandedDrawers.add(index);
            if (!existingDrawer) {
              const drawerTr = document.createElement("tr");
              drawerTr.id = drawerId;
              drawerTr.appendChild(buildInlineSplitDrawerTd(match, index));
              if (typeof tbody.insertBefore === "function") {
                tbody.insertBefore(drawerTr, tr.nextSibling || null);
              } else {
                tbody.appendChild(drawerTr);
              }
            }
            expandBtn.setAttribute("aria-expanded", "true");
            expandBtn.textContent = "▾ Splits & note";
          }
        });
        tdDetails.appendChild(expandBtn);

        if (isNear && match.reason) {
          const nearReason = document.createElement("span");
          nearReason.className = "mw-rs-near-reason";
          nearReason.textContent = match.reason;
          tdDetails.appendChild(nearReason);
        }

        // Col 6: Match type / Sync state
        const tdStatus = document.createElement("td");
        if (isSynced && match.transactions?.[0]?.id) {
          const pill = document.createElement("span");
          pill.className = "mw-rs-tier-tag is-synced";
          pill.textContent = match.syncState === "split" ? "Split" : "Synced";
          const txHref = `/transactions/${encodeURIComponent(match.transactions[0].id)}`;
          const viewA = document.createElement("a");
          viewA.className = "mw-rs-charge-link";
          viewA.style.marginInlineStart = "6px";
          viewA.setAttribute("href", txHref);
          viewA.textContent = "View ↗";
          viewA.addEventListener("click", (e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            navigateSpa(txHref);
          });
          tdStatus.append(pill, viewA);
        } else if (isFailed) {
          const pill = document.createElement("span");
          pill.className = "mw-rs-tier-tag is-failed";
          pill.textContent = "Failed";
          pill.title = match.syncError || "Sync failed";
          tdStatus.appendChild(pill);
        } else {
          const isDirectVar = match.tier === "Direct Match" && Number(match.delta || 0) >= 0.005;
          const pill = document.createElement("span");
          pill.className = `mw-rs-tier-tag${isNear || isDirectVar ? " is-warn" : match.tier === "Manual Match" ? " is-synced" : ""}`;
          pill.textContent = isDirectVar
            ? `Variance (±$${Number(match.delta).toFixed(2)})`
            : (match.tier || "Direct Match");
          if (match.failureDetails || match.reason) {
            pill.title = match.failureDetails || match.reason;
          }
          tdStatus.appendChild(pill);
        }

        // Col 7: Category
        const tdCat = document.createElement("td");
        const catSel = buildCategorySelectEl(
          match.selectedCategoryId,
          match.selectedCategoryName || match.categoryId || "Shopping",
          "mw-rs-cat-select",
          `Category for ${merchantName} order ${order.orderId || ""}`
        );
        catSel.addEventListener("change", async () => {
          match.selectedCategoryId = catSel.value;
          const chosenOpt = Array.from(catSel.options || []).find((o) => o.value === catSel.value);
          match.selectedCategoryName = catSel.value ? chosenOpt?.textContent || "" : "";
          const updated = await sendRuntimeMessage({
            type: "MONARCH_RS_UPDATE_MATCH_PREFS",
            match,
            categoryName: match.selectedCategoryName,
            categories: state.categories,
            splitMode: state.settings.splitMode,
          });
          if (updated?.ok && updated.match) {
            const merged = { ...updated.match, checked: match.checked };
            merged._searchText = buildMatchSearchText(merged);
            merged._chargeTotal = match._chargeTotal;
            state.matches[index] = merged;
          }
        });
        tdCat.appendChild(catSel);

        tr.append(tdCheck, tdCharge, tdOrder, tdDiff, tdDetails, tdStatus, tdCat);
        return { tr, drawerOpen, drawerId };
      };

      let renderedCount = 0;
      let loadMoreTr = null;

      const appendNextRowBatch = (batchSize = ROW_BATCH_STEP) => {
        if (renderedCount >= currentVisibleEntries.length) return;
        loadMoreTr?.remove?.();
        loadMoreTr = null;
        const end = Math.min(currentVisibleEntries.length, renderedCount + batchSize);
        const frag = typeof document.createDocumentFragment === "function" ? document.createDocumentFragment() : null;
        const target = frag || tbody;
        for (let i = renderedCount; i < end; i++) {
          const entry = currentVisibleEntries[i];
          const { tr, drawerOpen, drawerId } = buildMatchRowTr(entry);
          target.appendChild(tr);
          if (drawerOpen) {
            const drawerTr = document.createElement("tr");
            drawerTr.id = drawerId;
            drawerTr.appendChild(buildInlineSplitDrawerTd(entry.match, entry.index));
            target.appendChild(drawerTr);
          }
        }
        renderedCount = end;
        if (renderedCount < currentVisibleEntries.length) {
          const remaining = currentVisibleEntries.length - renderedCount;
          loadMoreTr = document.createElement("tr");
          loadMoreTr.className = "mw-rs-load-more-row";
          const tdMore = document.createElement("td");
          tdMore.colSpan = 7;
          const moreBtn = document.createElement("button");
          moreBtn.type = "button";
          moreBtn.className = "mw-rs-btn mw-rs-btn-xs";
          moreBtn.textContent = `Show more (${remaining} remaining)`;
          moreBtn.addEventListener("click", () => {
            state.renderedLimit = renderedCount + ROW_BATCH_STEP;
            appendNextRowBatch(ROW_BATCH_STEP);
          });
          tdMore.appendChild(moreBtn);
          loadMoreTr.appendChild(tdMore);
          target.appendChild(loadMoreTr);
        }
        if (frag) tbody.appendChild(frag);
      };

      const renderMatchesTbody = () => {
        currentVisibleEntries = computeVisibleEntries();
        currentSelectableVisible = currentVisibleEntries.filter(({ match }) => !isMatchSynced(match));
        renderedCount = 0;
        loadMoreTr = null;
        replaceChildrenCompat(tbody, []);
        if (currentVisibleEntries.length === 0) {
          const emptyTr = document.createElement("tr");
          emptyTr.className = "mw-rs-empty-row";
          const emptyTd = document.createElement("td");
          emptyTd.colSpan = 7;
          const wrap = document.createElement("div");
          wrap.className = "mw-rs-empty-wrap";
          const msg = document.createElement("span");
          msg.textContent = "No matches match the current filter.";
          const clearBtn = document.createElement("button");
          clearBtn.type = "button";
          clearBtn.className = "mw-rs-btn mw-rs-btn-xs";
          clearBtn.textContent = "Clear filters";
          clearBtn.addEventListener("click", () => {
            state.filterQuery = "";
            state.reviewFilter = "all";
            state.renderedLimit = INITIAL_ROW_BATCH;
            filterInput.value = "";
            for (const other of reviewPillEls) {
              other.setAttribute("aria-pressed", other === reviewPillEls[0] ? "true" : "false");
            }
            renderMatchesTbody();
          });
          wrap.append(msg, clearBtn);
          emptyTd.appendChild(wrap);
          emptyTr.appendChild(emptyTd);
          tbody.appendChild(emptyTr);
        } else {
          appendNextRowBatch(Math.max(INITIAL_ROW_BATCH, state.renderedLimit));
        }
        syncSelectionCounters();
      };

      selectAllCb.addEventListener("change", () => {
        const want = Boolean(selectAllCb.checked);
        const exactSelectable = currentSelectableVisible.filter(({ match }) => match.tier !== "Near Match");
        const hasExact = exactSelectable.length > 0;
        const allExactChecked = hasExact && exactSelectable.every(({ match }) => Boolean(match.checked));
        for (const { match } of currentSelectableVisible) {
          if (!want) {
            match.checked = false;
          } else if (hasExact && !allExactChecked) {
            match.checked = match.tier !== "Near Match";
          } else {
            match.checked = true;
          }
        }
        for (const cb of tbody.querySelectorAll?.("input.mw-rs-match-cb:not(:disabled)") || []) {
          const tr = cb.closest?.("tr[data-match-index]");
          const mIdx = tr ? Number.parseInt(tr.getAttribute("data-match-index"), 10) : -1;
          if (mIdx >= 0 && state.matches[mIdx]) cb.checked = Boolean(state.matches[mIdx].checked);
        }
        syncSelectionCounters();
      });

      filterInput.addEventListener("input", () => {
        state.filterQuery = filterInput.value;
        state.renderedLimit = INITIAL_ROW_BATCH;
        renderMatchesTbody();
      });

      tableWrap.addEventListener("scroll", () => {
        if (renderedCount >= currentVisibleEntries.length) return;
        const nearBottom = tableWrap.scrollTop + tableWrap.clientHeight >= tableWrap.scrollHeight - 240;
        if (nearBottom) {
          state.renderedLimit = renderedCount + ROW_BATCH_STEP;
          appendNextRowBatch(ROW_BATCH_STEP);
        }
      });

      renderMatchesTbody();
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      children.push(tableWrap);
    }

    // 6. Unmatched Bank Charges (with Manual Link & Ignore)
    if (state.orphanCharges.length > 0) {
      const orphansBox = document.createElement("div");
      orphansBox.className = "mw-rs-orphans-box";

      const listId = "mw-rs-orphans-list";
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "mw-rs-expand-btn";
      toggleBtn.setAttribute("aria-expanded", state.orphansOpen ? "true" : "false");
      toggleBtn.setAttribute("aria-controls", listId);
      toggleBtn.textContent = `${state.orphansOpen ? "▾" : "›"} Unmatched Monarch retail charges (${state.orphanCharges.length})`;
      toggleBtn.addEventListener("click", () => {
        state.orphansOpen = !state.orphansOpen;
        renderWorkspaceBar(domReconciledRows, domUnmatchedRows);
      });
      orphansBox.appendChild(toggleBtn);

      if (state.orphansOpen) {
        const list = document.createElement("div");
        list.id = listId;
        list.className = "mw-rs-orphans-list";

        state.orphanCharges.forEach((ch) => {
          const row = document.createElement("div");
          row.className = "mw-rs-orphan-row";

          const top = document.createElement("div");
          top.className = "mw-rs-orphan-top";

          const amtVal = Math.abs(Number(ch.absAmount ?? ch.amount ?? 0));
          const label = document.createElement("span");
          label.className = "tabular";
          label.textContent = `${Number(ch.amount) > 0 ? "+" : "-"}${formatMoney(amtVal)} · ${ch.merchant || "Retail"} · ${formatMonthDay(ch.date)}`;

          const btns = document.createElement("div");
          btns.className = "mw-rs-status-actions";

          const pickerRow = document.createElement("div");
          pickerRow.className = "mw-rs-orphan-top";
          pickerRow.hidden = true;

          if (state.unmatchedReceipts.length > 0) {
            const linkToggle = document.createElement("button");
            linkToggle.type = "button";
            linkToggle.className = "mw-rs-btn mw-rs-btn-xs";
            linkToggle.textContent = "Match…";
            linkToggle.addEventListener("click", () => {
              pickerRow.hidden = !pickerRow.hidden;
              if (pickerRow.hidden || pickerRow.children.length > 0) return;

              const sel = document.createElement("select");
              sel.className = "mw-rs-manual-select";
              sel.setAttribute("aria-label", "Select receipt to link");
              const candidates = state.unmatchedReceipts.slice(0, 40);
              candidates.forEach((r, rIdx) => {
                const opt = document.createElement("option");
                opt.value = String(rIdx);
                const rAmt = Number(r.netChargedAmount ?? r.totalAmount ?? 0).toFixed(2);
                opt.textContent = `${r.merchantName || "Retail"} #${r.orderId} · ${formatMonthDay(r.orderDate)} · $${rAmt}`;
                sel.appendChild(opt);
              });

              const confirmBtn = document.createElement("button");
              confirmBtn.type = "button";
              confirmBtn.className = "mw-rs-btn mw-rs-btn-primary mw-rs-btn-xs";
              confirmBtn.textContent = "Link";
              confirmBtn.addEventListener("click", async () => {
                const chosen = candidates[Number.parseInt(sel.value, 10) || 0];
                if (!chosen) return;
                const linked = await sendRuntimeMessage({
                  type: "MONARCH_RS_LINK_MANUAL_MATCH",
                  charge: ch,
                  receipt: chosen,
                  categories: state.categories,
                  splitMode: state.settings.splitMode,
                });
                if (linked?.ok && linked.match) {
                  state.matches = [{ ...linked.match, checked: true }, ...state.matches];
                  state.orphanCharges = state.orphanCharges.filter((c) => String(c.id) !== String(ch.id));
                  state.unmatchedReceipts = state.unmatchedReceipts.filter(
                    (r) => normalizeOrderId(r.orderId) !== normalizeOrderId(chosen.orderId)
                  );
                  renderAll();
                }
              });

              pickerRow.append(sel, confirmBtn);
            });
            btns.appendChild(linkToggle);
          }

          const ignoreBtn = document.createElement("button");
          ignoreBtn.type = "button";
          ignoreBtn.className = "mw-rs-btn mw-rs-btn-xs";
          ignoreBtn.textContent = "Ignore";
          ignoreBtn.addEventListener("click", async () => {
            ignoreBtn.disabled = true;
            const res = await sendRuntimeMessage({
              type: "MONARCH_RS_IGNORE_CHARGE",
              transactionId: ch.id,
              label: `${formatMoney(amtVal)} · ${ch.merchant || "Retail"}`,
            });
            ignoreBtn.disabled = false;
            if (res && res.ok === false) {
              state.statusIsAlert = true;
              state.statusText = res.error || "Could not ignore charge.";
              renderAll();
              return;
            }
            state.orphanCharges = state.orphanCharges.filter((c) => String(c.id) !== String(ch.id));
            renderWorkspaceBar(domReconciledRows, domUnmatchedRows);
          });
          btns.appendChild(ignoreBtn);

          if (ch.id) {
            const txHref = `/transactions/${encodeURIComponent(ch.id)}`;
            const viewLink = document.createElement("a");
            viewLink.className = "mw-rs-charge-link";
            viewLink.setAttribute("href", txHref);
            viewLink.textContent = "Monarch ↗";
            viewLink.addEventListener("click", (e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              navigateSpa(txHref);
            });
            btns.appendChild(viewLink);
          }

          top.append(label, btns);
          row.appendChild(top);

          if (ch.reason || ch.failureDetails) {
            const why = document.createElement("div");
            why.className = "mw-rs-orphan-reason";
            why.textContent = ch.reason || ch.failureDetails;
            row.appendChild(why);
          }
          row.appendChild(pickerRow);
          list.appendChild(row);
        });

        orphansBox.appendChild(list);
      }

      children.push(orphansBox);
    }

    replaceChildrenCompat(bar, children);
    barRefs = { bar, subSpan, msgSpan: liveMsgSpan, updateLogView: liveUpdateLogView };
    if (prevTableScrollTop > 0) {
      const nextWrap = bar.querySelector?.(".mw-rs-table-wrapper");
      if (nextWrap) nextWrap.scrollTop = prevTableScrollTop;
    }
    if (focusRestoreId) {
      document.getElementById(focusRestoreId)?.focus?.({ preventScroll: true });
    } else if (focusRestoreKey) {
      bar.querySelector?.(`[data-mw-focus-key="${focusRestoreKey}"]`)?.focus?.({ preventScroll: true });
    }
  }

  function replaceChildrenCompat(parent, nextNodes) {
    if (typeof parent.replaceChildren === "function") {
      parent.replaceChildren(...nextNodes);
      return;
    }
    const existing = Array.isArray(parent.children) ? [...parent.children] : [];
    for (const c of existing) c.remove?.();
    for (const n of nextNodes) parent.appendChild(n);
  }

  // --- Native Rows & Right-Hand Detail Drawer ---

  function syncNativeRowsAndCount() {
    const dark = isDarkTheme();
    const rowEls = Array.from(
      document.querySelectorAll?.('[data-external-id="retail-transaction-list-item"]') || []
    );
    const activeBadges = new Set();
    const usedLedgerKeys = new Set();
    const usedMatchIndices = new Set();
    let domReconciledRows = 0;
    let domUnmatchedRows = 0;

    for (const rowEl of rowEls) {
      const cleanText = extractCleanNodeText(rowEl);
      if (!cleanText) continue;

      const reconciledEntry = findReconciledEntryForText(cleanText, usedLedgerKeys);
      const candidateHit = !reconciledEntry ? findCandidateMatchForText(cleanText, usedMatchIndices) : null;
      const isRowUnmatchedText = /\bunmatched\b/i.test(cleanText);

      if (reconciledEntry && reconciledEntry.primaryTransactionId) {
        domReconciledRows += 1;
        const txHref = `/transactions/${encodeURIComponent(reconciledEntry.primaryTransactionId)}`;
        const stateKey = `synced:${reconciledEntry.primaryTransactionId}`;
        let badge = rowEl.querySelector?.(`[${RETAIL_SYNC_ROW_ATTR}="1"]`) || null;
        if (!badge || badge.tagName !== "A") {
          if (badge) badge.remove?.();
          badge = document.createElement("a");
          badge.setAttribute(RETAIL_SYNC_ROW_ATTR, "1");
          rowEl.appendChild(badge);
        }
        applyThemeVars(badge, dark);
        if (badge.getAttribute("data-mw-state") !== stateKey) {
          badge.className = "mw-rs-row-badge mw-rs-row-synced";
          badge.setAttribute("href", txHref);
          badge.textContent = "Milkweed · View charge ↗";
          badge.title = "Reconciled by Milkweed — Monarch's built-in Retail Sync has not matched this order.";
          badge.setAttribute(
            "aria-label",
            `Milkweed · View charge ↗ for ${reconciledEntry.merchantName || "retail"} order ${reconciledEntry.orderId}`
          );
          badge.onclick = (e) => {
            e.stopPropagation();
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            navigateSpa(txHref);
          };
          badge.onkeydown = (e) => {
            if (e.key === "Enter" || e.key === " ") e.stopPropagation();
          };
          badge.setAttribute("data-mw-state", stateKey);
        }
        activeBadges.add(badge);
      } else if (candidateHit) {
        domUnmatchedRows += 1;
        const { match } = candidateHit;
        const primaryTx = match.transactions?.[0];
        const amtStr = primaryTx ? `${primaryTx.isCredit || Number(primaryTx.amount) > 0 ? "+" : "-"}${formatMoney(Math.abs(Number(primaryTx.amount || 0)))}` : "";
        const isSplitReady = Boolean(match.canItemSplit && state.settings.splitMode === "split");
        const btnLabel = state.applying
          ? "Applying…"
          : isSplitReady
            ? `Apply split (${amtStr})`
            : `Apply match (${amtStr})`;
        const stateKey = `ready:${match.matchKey}:${btnLabel}`;

        let badge = rowEl.querySelector?.(`[${RETAIL_SYNC_ROW_ATTR}="1"]`) || null;
        if (!badge || badge.tagName !== "BUTTON") {
          if (badge) badge.remove?.();
          badge = document.createElement("button");
          badge.type = "button";
          badge.setAttribute(RETAIL_SYNC_ROW_ATTR, "1");
          rowEl.appendChild(badge);
        }
        applyThemeVars(badge, dark);
        badge.disabled = state.applying || state.scanning;
        if (badge.getAttribute("data-mw-state") !== stateKey) {
          badge.className = "mw-rs-row-badge mw-rs-row-ready tabular";
          badge.textContent = btnLabel;
          badge.setAttribute("aria-label", `${btnLabel} for order ${match.order?.orderId || ""}`);
          badge.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            applyMatchesSubset([match]);
          };
          badge.onkeydown = (e) => {
            if (e.key === "Enter" || e.key === " ") e.stopPropagation();
          };
          badge.setAttribute("data-mw-state", stateKey);
        }
        activeBadges.add(badge);
      } else if (isRowUnmatchedText) {
        domUnmatchedRows += 1;
        const label = state.scanning ? "Scanning…" : "Scan to match";
        const stateKey = `unmatched:${label}`;
        let badge = rowEl.querySelector?.(`[${RETAIL_SYNC_ROW_ATTR}="1"]`) || null;
        if (!badge || badge.tagName !== "BUTTON") {
          if (badge) badge.remove?.();
          badge = document.createElement("button");
          badge.type = "button";
          badge.setAttribute(RETAIL_SYNC_ROW_ATTR, "1");
          rowEl.appendChild(badge);
        }
        applyThemeVars(badge, dark);
        badge.disabled = state.scanning;
        if (badge.getAttribute("data-mw-state") !== stateKey) {
          badge.className = "mw-rs-row-badge mw-rs-row-unmatched";
          badge.textContent = label;
          badge.setAttribute("aria-label", `${label} — ${cleanText.slice(0, 72)}`);
          badge.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            runInPageScan();
          };
          badge.onkeydown = (e) => {
            if (e.key === "Enter" || e.key === " ") e.stopPropagation();
          };
          badge.setAttribute("data-mw-state", stateKey);
        }
        activeBadges.add(badge);
      }
    }

    document.querySelectorAll?.(`[${RETAIL_SYNC_ROW_ATTR}="1"]`)?.forEach((el) => {
      if (!activeBadges.has(el)) el.remove?.();
    });

    return { domReconciledRows, domUnmatchedRows };
  }

  function syncNativeDetailDrawer() {
    const drawerEl =
      document.querySelector?.('[data-external-id="retail-transaction-detail-drawer"]') ||
      document.querySelector?.('[data-external-id="receipt-detail-drawer"]') ||
      null;

    const existingCard = document.getElementById(RETAIL_SYNC_DRAWER_ID);
    if (!drawerEl) {
      if (existingCard) existingCard.remove?.();
      return;
    }

    const cleanText = extractCleanNodeText(drawerEl);
    if (!cleanText) return;

    const reconciledEntry = findReconciledEntryForText(cleanText);
    const candidateHit = !reconciledEntry ? findCandidateMatchForText(cleanText) : null;

    let card = existingCard;
    const matchContainer = drawerEl.querySelector?.('[data-external-id="match-row-container"]');
    if (!card) {
      card = document.createElement("section");
      card.id = RETAIL_SYNC_DRAWER_ID;
      card.setAttribute("aria-label", "Milkweed order reconciliation");
      if (matchContainer && matchContainer.parentElement) {
        matchContainer.parentElement.insertBefore(card, matchContainer);
      } else if (drawerEl.firstElementChild) {
        drawerEl.insertBefore(card, drawerEl.firstElementChild.nextSibling || null);
      } else {
        drawerEl.appendChild(card);
      }
    } else if (!drawerEl.contains?.(card) && card.parentElement !== drawerEl) {
      drawerEl.appendChild(card);
    }

    applyThemeVars(card, isDarkTheme());
    const nodes = [];

    const head = document.createElement("div");
    head.className = "mw-rs-drawer-head";
    const headLeft = document.createElement("span");
    headLeft.style.display = "inline-flex";
    headLeft.style.alignItems = "center";
    headLeft.style.gap = "6px";
    const ic = document.createElement("span");
    ic.style.color = "var(--mw-rs-accent-text, #2d6a4f)";
    ic.style.display = "inline-flex";
    ic.appendChild(createBotanicalIcon(15));
    const headTitle = document.createElement("span");

    if (reconciledEntry && reconciledEntry.primaryTransactionId) {
      headTitle.textContent = "Reconciled by Milkweed";
      headLeft.append(ic, headTitle);

      const pill = document.createElement("span");
      pill.className = "mw-rs-tier-tag is-synced";
      pill.textContent = reconciledEntry.syncState === "split" ? "Itemized split" : reconciledEntry.tier || "Synced";
      head.append(headLeft, pill);
      nodes.push(head);

      const txHref = `/transactions/${encodeURIComponent(reconciledEntry.primaryTransactionId)}`;
      const link = document.createElement("a");
      link.className = "mw-rs-charge-link";
      link.setAttribute("href", txHref);
      link.textContent = "View transaction in Monarch ↗";
      link.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        navigateSpa(txHref);
      });
      nodes.push(link);
    } else if (candidateHit) {
      const { match, index } = candidateHit;
      const tx = match.transactions?.[0];
      const isSplitReady = Boolean(match.canItemSplit && state.settings.splitMode === "split");
      headTitle.textContent = "Milkweed Match Ready";
      headLeft.append(ic, headTitle);

      const tierPill = document.createElement("span");
      tierPill.className = "mw-rs-tier-tag is-synced";
      tierPill.textContent = match.tier || "Direct Match";
      head.append(headLeft, tierPill);
      nodes.push(head);

      if (tx) {
        const txLine = document.createElement("div");
        txLine.className = "tabular";
        const amtStr = `${tx.isCredit || Number(tx.amount) > 0 ? "+" : "-"}${formatMoney(Math.abs(Number(tx.amount || 0)))}`;
        txLine.textContent = `Monarch charge: ${amtStr} · ${formatMonthDay(tx.date)}${tx.accountName ? ` · ${tx.accountName}` : ""}`;
        nodes.push(txLine);
      }

      if (isSplitReady && Array.isArray(match.previewSplits) && match.previewSplits.length > 1) {
        const splitsWrap = document.createElement("div");
        splitsWrap.className = "mw-rs-drawer-splits tabular";
        for (const sp of match.previewSplits) {
          const spPill = document.createElement("span");
          spPill.className = "mw-rs-split-pill";
          spPill.textContent = `${formatMoney(Math.abs(Number(sp.amount || 0)))}`;
          splitsWrap.appendChild(spPill);
        }
        nodes.push(splitsWrap);
      }

      const controls = document.createElement("div");
      controls.className = "mw-rs-status-actions";
      controls.style.flexWrap = "wrap";

      const catSel = buildCategorySelectEl(
        match.selectedCategoryId,
        match.selectedCategoryName || match.categoryId || "Shopping",
        "mw-rs-cat-select",
        `Category for order ${match.order?.orderId || ""}`
      );
      catSel.addEventListener("change", async () => {
        match.selectedCategoryId = catSel.value;
        const chosenOpt = Array.from(catSel.options || []).find((o) => o.value === catSel.value);
        match.selectedCategoryName = catSel.value ? chosenOpt?.textContent || "" : "";
        const updated = await sendRuntimeMessage({
          type: "MONARCH_RS_UPDATE_MATCH_PREFS",
          match,
          categoryName: match.selectedCategoryName,
          categories: state.categories,
          splitMode: state.settings.splitMode,
        });
        if (updated?.ok && updated.match) {
          state.matches[index] = { ...updated.match, checked: match.checked };
          renderAll();
        }
      });

      const applyOneBtn = document.createElement("button");
      applyOneBtn.type = "button";
      applyOneBtn.className = "mw-rs-btn mw-rs-btn-primary mw-rs-btn-xs";
      applyOneBtn.disabled = state.applying || state.scanning;
      applyOneBtn.textContent = state.applying
        ? "Applying…"
        : isSplitReady
          ? "Apply itemized split"
          : "Apply match in Monarch";
      applyOneBtn.addEventListener("click", () => applyMatchesSubset([match]));

      controls.append(catSel, applyOneBtn);
      nodes.push(controls);
    } else {
      headTitle.textContent = "Milkweed Retail Sync";
      headLeft.append(ic, headTitle);
      head.appendChild(headLeft);
      nodes.push(head);

      const desc = document.createElement("div");
      desc.style.color = "var(--mw-rs-muted, #62615d)";
      desc.textContent = "Scan your connected retailers to match and split this order.";
      nodes.push(desc);

      const scanOneBtn = document.createElement("button");
      scanOneBtn.type = "button";
      scanOneBtn.className = "mw-rs-btn mw-rs-btn-primary mw-rs-btn-xs";
      scanOneBtn.style.alignSelf = "flex-start";
      scanOneBtn.disabled = state.scanning;
      scanOneBtn.textContent = state.scanning ? "Scanning…" : "Scan receipts";
      scanOneBtn.addEventListener("click", () => runInPageScan());
      nodes.push(scanOneBtn);
    }

    replaceChildrenCompat(card, nodes);
  }

  // --- `/transactions` Sub-Navigation Link ---

  function syncTransactionsSubnavLink() {
    if (!isOnTransactionsSectionRoute()) {
      document.querySelectorAll?.(`[${RETAIL_SYNC_TAB_ATTR}="1"]`)?.forEach((el) => el.remove?.());
      return;
    }

    ensureStylesheet();

    // Check if Monarch already renders a native link to /transactions/retail-sync inside main/header
    const allLinks = Array.from(document.querySelectorAll?.('a[href="/transactions/retail-sync"]') || []);
    const hasNativeRetailTab = allLinks.some(
      (a) =>
        a.getAttribute?.(RETAIL_SYNC_TAB_ATTR) !== "1" &&
        !a.closest?.(`[${RETAIL_SYNC_TAB_ATTR}="1"], nav, aside`)
    );
    if (hasNativeRetailTab) {
      document.querySelectorAll?.(`[${RETAIL_SYNC_TAB_ATTR}="1"]`)?.forEach((el) => el.remove?.());
      return;
    }

    const scope = document.querySelector?.("main") || document.body;
    if (!scope) return;

    // Anchor beside an existing in-page /transactions tab or page heading
    const headings = Array.from(scope.querySelectorAll?.("h1, h2") || []);
    const txHeading = headings.find((h) => /^(?:transactions|retail\s+sync)$/i.test(String(h.textContent || "").trim()));
    if (!txHeading) return;

    let wrap = document.querySelector?.(`[${RETAIL_SYNC_TAB_ATTR}="1"]`);
    if (!wrap) {
      wrap = document.createElement("span");
      wrap.className = "mw-rs-subnav-wrap";
      wrap.setAttribute(RETAIL_SYNC_TAB_ATTR, "1");
      if (typeof txHeading.insertAdjacentElement === "function") {
        txHeading.insertAdjacentElement("afterend", wrap);
      } else if (txHeading.parentElement) {
        txHeading.parentElement.appendChild(wrap);
      }
    }

    applyThemeVars(wrap, isDarkTheme());
    const onRetail = isOnRetailSyncRoute();
    const desiredState = onRetail ? "retail" : "tx";
    if (wrap.getAttribute("data-mw-route") === desiredState) return;
    wrap.setAttribute("data-mw-route", desiredState);

    const links = [];
    if (onRetail) {
      const backLink = document.createElement("a");
      backLink.className = "mw-rs-subnav-link";
      backLink.setAttribute("href", "/transactions");
      backLink.textContent = "← All Transactions";
      backLink.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        navigateSpa("/transactions");
      });
      links.push(backLink);
    }

    const rsLink = document.createElement("a");
    rsLink.className = "mw-rs-subnav-link";
    rsLink.setAttribute("href", "/transactions/retail-sync");
    rsLink.textContent = "Retail Sync";
    if (onRetail) {
      rsLink.setAttribute("aria-current", "page");
    }
    rsLink.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      if (!isOnRetailSyncRoute()) {
        navigateSpa("/transactions/retail-sync");
      }
    });
    links.push(rsLink);

    replaceChildrenCompat(wrap, links);
  }

  // --- Main Render Loop & Observers ---

  function teardownRetailSyncDom() {
    document.documentElement?.removeAttribute?.("data-milkweed-retail-sync-active");
    const bar = document.getElementById(RETAIL_SYNC_BAR_ID);
    if (bar) {
      bar.remove?.();
      state.hydrated = false;
    }
    barRefs = null;
    lastMountedThemeDark = null;
    document.getElementById(RETAIL_SYNC_DRAWER_ID)?.remove?.();
    document.querySelectorAll?.(`[${RETAIL_SYNC_ROW_ATTR}="1"]`)?.forEach((el) => el.remove?.());
  }

  function renderAll({ forceBar = true } = {}) {
    syncTransactionsSubnavLink();

    if (!isOnRetailSyncRoute()) {
      teardownRetailSyncDom();
      return;
    }

    ensureStylesheet();
    document.documentElement?.setAttribute?.("data-milkweed-retail-sync-active", "1");

    if (!state.hydrated && !state.hydrating) {
      hydrateFromBackground();
    }

    const { domReconciledRows, domUnmatchedRows } = syncNativeRowsAndCount();
    const dark = isDarkTheme();
    const existingBar = document.getElementById(RETAIL_SYNC_BAR_ID);
    if (!forceBar && existingBar && barRefs?.bar === existingBar && lastMountedThemeDark === dark) {
      if (barRefs.subSpan) {
        barRefs.subSpan.textContent = computeSubtitle(domReconciledRows, domUnmatchedRows);
      }
    } else {
      renderWorkspaceBar(domReconciledRows, domUnmatchedRows);
    }
    syncNativeDetailDrawer();
  }

  let syncPending = false;
  let syncNeedsFullBar = false;
  function scheduleRender(forceBar = true) {
    if (forceBar) syncNeedsFullBar = true;
    if (syncPending) return;
    syncPending = true;
    requestAnimationFrame(() => {
      const full = syncNeedsFullBar;
      syncPending = false;
      syncNeedsFullBar = false;
      renderAll({ forceBar: full });
    });
  }

  function isInsideOwnUi(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(
      el.closest(`#${RETAIL_SYNC_BAR_ID}`) ||
        el.closest(`#${RETAIL_SYNC_DRAWER_ID}`) ||
        el.closest(`[${RETAIL_SYNC_ROW_ATTR}="1"]`) ||
        el.closest(`[${RETAIL_SYNC_TAB_ATTR}="1"]`) ||
        el.closest("#milkweed-transaction-map-page") ||
        el.closest("#milkweed-sidebar-map-nav") ||
        el.closest('[data-milkweed-map-tab-link="1"]') ||
        el.closest("#milkweed-analytics-page") ||
        el.closest("#milkweed-sidebar-hub-nav")
    );
  }

  // Listeners for cross-world events, background progress, and SPA navigation
  window.addEventListener("milkweed:retail-orders", (e) => {
    if (Array.isArray(e?.detail)) {
      state.observedRetailOrders = e.detail;
      scheduleRender();
    }
  });

  window.addEventListener("milkweed:reconciled-orders-change", (e) => {
    const incoming = e?.detail?.reconciledOrders;
    if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
      state.reconciledOrders = incoming;
      scheduleRender();
    }
  });

  window.addEventListener("milkweed:trigger-retail-sync-scan", () => {
    if (isOnRetailSyncRoute()) {
      runInPageScan();
    }
  });

  window.addEventListener("milkweed:location-change", () => scheduleRender());
  window.addEventListener("popstate", () => scheduleRender());

  function isTrustedExtensionSender(sender) {
    if (!sender || typeof sender !== "object") return false;
    const myId = browserAPI?.runtime?.id;
    if (myId && sender.id && sender.id !== myId) return false;
    const rawUrl = String(sender.url || sender.origin || sender.tab?.url || "");
    if (rawUrl) {
      if (/^(?:https?|file|about|data|blob|ftp):/i.test(rawUrl)) return false;
      const extBase = String(browserAPI?.runtime?.getURL?.("") || "");
      if (extBase && !rawUrl.toLowerCase().startsWith(extBase.toLowerCase())) return false;
      return true;
    }
    if (sender.tab) return false;
    return true;
  }

  browserAPI?.runtime?.onMessage?.addListener?.((msg, sender) => {
    if (!isTrustedExtensionSender(sender)) {
      return false;
    }
    if (msg?.type === "MILKWEED_RS_SCAN_PROGRESS") {
      if (Array.isArray(msg.verboseLog)) {
        state.verboseLog = msg.verboseLog;
      } else if (msg.line) {
        state.verboseLog.push(msg.line);
      }
      if (msg.message) {
        state.statusText = msg.message;
      }
      if (isOnRetailSyncRoute()) {
        const existingBar = document.getElementById(RETAIL_SYNC_BAR_ID);
        if (existingBar && barRefs?.bar === existingBar && barRefs.msgSpan) {
          barRefs.msgSpan.textContent = state.statusText;
          barRefs.updateLogView?.();
        } else {
          scheduleRender(true);
        }
      }
    } else if (msg?.type === "SYNC_RECONCILED_ORDERS" && msg.reconciledOrders) {
      state.reconciledOrders = msg.reconciledOrders;
      if (isOnRetailSyncRoute()) {
        scheduleRender(true);
      }
    }
    return false;
  });

  browserAPI?.storage?.onChanged?.addListener?.((changes, area) => {
    if (area !== "local" || !changes) return;
    let touched = false;
    if (changes.lookback_days?.newValue !== undefined) {
      state.settings.lookbackDays = Number(changes.lookback_days.newValue) || 60;
      touched = true;
    }
    if (changes.tolerance?.newValue !== undefined) {
      const t = Number(changes.tolerance.newValue);
      if (Number.isFinite(t)) state.settings.tolerance = t;
      touched = true;
    }
    if (changes.tolerance_days?.newValue !== undefined) {
      const d = Math.round(Number(changes.tolerance_days.newValue));
      if (Number.isFinite(d)) state.settings.toleranceDays = d;
      touched = true;
    }
    if (changes.split_mode?.newValue) {
      state.settings.splitMode = String(changes.split_mode.newValue);
      touched = true;
    }
    if (changes.custom_tag !== undefined) {
      state.settings.customTag = changes.custom_tag.newValue ? String(changes.custom_tag.newValue) : "";
      touched = true;
    }
    if (changes.enabled_connectors !== undefined) {
      state.hydrated = false;
      if (isOnRetailSyncRoute()) {
        hydrateFromBackground();
      }
    }
    if (changes[RECONCILED_ORDERS_KEY]?.newValue && typeof changes[RECONCILED_ORDERS_KEY].newValue === "object") {
      state.reconciledOrders = changes[RECONCILED_ORDERS_KEY].newValue;
      touched = true;
    }
    if (touched && isOnRetailSyncRoute()) {
      scheduleRender();
    }
  });

  if (typeof MutationObserver === "function") {
    const isOwnOnlyMutation = (m) => {
      if (isInsideOwnUi(m.target)) return true;
      if (m.type === "childList") {
        const nodes = [...Array.from(m.addedNodes || []), ...Array.from(m.removedNodes || [])];
        if (nodes.length > 0 && nodes.every((n) => isInsideOwnUi(n))) {
          return true;
        }
      }
      return false;
    };

    const obs = new MutationObserver((mutations) => {
      if (!isOnTransactionsSectionRoute()) return;
      if (mutations.length > 0 && mutations.every(isOwnOnlyMutation)) return;
      scheduleRender(false);
    });

    if (document.body) {
      obs.observe(document.body, { childList: true, subtree: true });
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        if (document.body) {
          obs.observe(document.body, { childList: true, subtree: true });
        }
      });
    }

    if (document.documentElement) {
      const themeObs = new MutationObserver(() => {
        if (isOnTransactionsSectionRoute()) scheduleRender();
      });
      themeObs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "class"],
      });
    }
  }

  scheduleRender();
})();
