/**
 * Content Script for Monarch Money (`app.monarch.com` / `app.monarchmoney.com`):
 * Adds a "Milkweed" page in Monarch's left sidebar (`/transactions?view=milkweed`)
 * featuring two analytics modes:
 *   1. Vendors Over Time — X-axis time, Y-axis # of transactions across top vendors,
 *      with hover crosshair tooltip, per-period vs cumulative switch, and vendor legend toggles.
 *   2. Animated Merchant Leaderboard — Playable bar-chart race that animates smoothly
 *      through the date range, swapping merchant rows in descending order of $ spend
 *      or # of transactions (toggleable at the bottom).
 */

(function initMilkweedAnalyticsPage() {
  if (window.__milkweedAnalyticsPageInstalled) return;
  window.__milkweedAnalyticsPageInstalled = true;

  const browserAPI = globalThis.browser || globalThis.chrome;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const STYLE_ID = "milkweed-analytics-page-style";
  const STYLE_VERSION = "1";
  const SIDEBAR_HUB_NAV_ID = "milkweed-sidebar-hub-nav";
  const PAGE_ID = "milkweed-analytics-page";
  const HIDDEN_NATIVE_ATTR = "data-milkweed-hidden-hub-native";
  const HUB_ROUTE_URL = "/transactions?view=milkweed";

  const VENDOR_PALETTE_DARK = [
    "#74c69d", "#ff692d", "#38bdf8", "#f59e0b", "#a78bfa", "#fb7185",
    "#2dd4bf", "#a3e635", "#818cf8", "#f472b6", "#22d3ee", "#eab308",
  ];
  const VENDOR_PALETTE_LIGHT = [
    "#2d6a4f", "#e8591c", "#0284c7", "#d97706", "#7c3aed", "#e11d48",
    "#0d9488", "#65a30d", "#4f46e5", "#db2777", "#0891b2", "#ca8a04",
  ];
  const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const ROW_HEIGHT_PX = 42;
  const ROW_GAP_PX = 6;
  const ROW_STEP_PX = ROW_HEIGHT_PX + ROW_GAP_PX;

  const state = {
    loading: false,
    loaded: false,
    error: "",
    daysBack: 365,
    startDate: "",
    endDate: "",
    truncated: false,
    transactions: [],
    activeTab: "vendors", // "vendors" | "leaderboard"
    categoryFilter: "",
    // Vendors Over Time options
    topN: 8,
    bucketMode: "auto", // "auto" | "day" | "week" | "month"
    cumulativeVendors: false,
    hiddenVendorKeys: new Set(),
    hoveredBucketIdx: -1,
    // Leaderboard Race options & animation state
    lbMetric: "spend", // "spend" | "count"
    lbWindowMode: "cumulative", // "cumulative" | "rolling"
    lbTopN: 10,
    lbSpeed: 1,
    lbPlaying: false,
    lbFloatIndex: 0,
    lbData: null,
    // Smooth compositor rank positions per merchant key
    lbVisualRank: new Map(),
    lbVisualValue: new Map(),
    lbRowNodes: new Map(),
    dark: true,
    savedDocTitle: "",
  };

  let lbRafId = null;
  let lbSettleRafId = null;
  let lbLastTs = 0;
  let chartResizeObserver = null;
  let lastChartWidth = 860;
  const sampledNavStyleByTheme = { dark: null, light: null };

  // --- Utilities ---

  function createSvgEl(tag, attrs = {}) {
    const el =
      typeof document.createElementNS === "function"
        ? document.createElementNS(SVG_NS, tag)
        : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  }

  function createMilkweedNavIconSvg(size = 18) {
    const svg = createSvgEl("svg", {
      width: String(size),
      height: String(size),
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.85",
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

  function replaceChildrenSafe(parent, nodes) {
    if (!parent) return;
    if (typeof parent.replaceChildren === "function") {
      parent.replaceChildren(...nodes);
      return;
    }
    const existing = Array.isArray(parent.children) ? [...parent.children] : [];
    for (const c of existing) c.remove?.();
    for (const n of nodes) parent.appendChild(n);
  }

  function formatMoney(amount) {
    const abs = Math.abs(Number(amount || 0));
    const str = abs.toLocaleString("en-US", {
      minimumFractionDigits: abs >= 100 ? 0 : 2,
      maximumFractionDigits: abs >= 100 ? 0 : 2,
    });
    return `$${str}`;
  }

  function formatCount(n) {
    const rounded = Math.round(Number(n || 0));
    return `${rounded.toLocaleString("en-US")} ${rounded === 1 ? "txn" : "txns"}`;
  }

  function prefersReducedMotion() {
    try {
      return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    } catch (_) {
      return false;
    }
  }

  function detectDarkTheme() {
    const rootTheme = String(document.documentElement?.getAttribute?.("data-theme") || "").toLowerCase();
    if (rootTheme.includes("dark")) return true;
    if (rootTheme.includes("light")) return false;
    try {
      const bg = window.getComputedStyle?.(document.body)?.backgroundColor || "";
      const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(bg);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128;
      }
    } catch (_) {}
    return Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  }

  function isOnMilkweedHubRoute() {
    const path = String(window.location?.pathname || "");
    const search = String(window.location?.search || "");
    if (path === "/milkweed" || path.startsWith("/milkweed/")) return true;
    if (path === "/transactions" || path === "/transactions/") {
      return /(?:^\?|&)view=milkweed(?:&|$)/i.test(search);
    }
    return false;
  }

  function navigateSpa(url) {
    if (!url) return;
    try {
      window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(new CustomEvent("milkweed:location-change"));
    } catch (_) {
      window.location.assign(url);
    }
  }

  function sendAnalyticsMessage(payload) {
    try {
      const res = browserAPI?.runtime?.sendMessage?.(payload);
      if (res && typeof res.then === "function") return res.catch(() => null);
      return Promise.resolve(res || null);
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  // --- Pure Bucketing & Leaderboard Frame Computation ---

  function parseIsoUtc(iso) {
    const [y, m, d] = String(iso || "").split("-").map((n) => Number.parseInt(n, 10));
    if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
    return new Date(Date.UTC(y, m - 1, d));
  }

  function formatUtcIso(d) {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }

  function formatBucketLabel(iso, granularity, multiYear) {
    const d = parseIsoUtc(iso);
    if (!d) return iso;
    const mon = SHORT_MONTHS[d.getUTCMonth()];
    const yr = String(d.getUTCFullYear()).slice(-2);
    if (granularity === "month") return multiYear ? `${mon} '${yr}` : mon;
    return multiYear ? `${mon} ${d.getUTCDate()} '${yr}` : `${mon} ${d.getUTCDate()}`;
  }

  function bucketStartForDate(iso, granularity) {
    const d = parseIsoUtc(iso);
    if (!d) return iso;
    if (granularity === "month") {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
    }
    if (granularity === "week") {
      const day = d.getUTCDay();
      d.setUTCDate(d.getUTCDate() + (day === 0 ? -6 : 1 - day));
      return formatUtcIso(d);
    }
    return formatUtcIso(d);
  }

  function generateBuckets(startDate, endDate, granularity) {
    const s = parseIsoUtc(bucketStartForDate(startDate, granularity));
    const e = parseIsoUtc(endDate);
    if (!s || !e || s > e) return [];
    const multiYear = s.getUTCFullYear() !== e.getUTCFullYear();
    const out = [];
    const cur = new Date(s.getTime());
    let guard = 0;
    while (cur <= e && guard < 2000) {
      guard += 1;
      const key = formatUtcIso(cur);
      out.push({ key, label: formatBucketLabel(key, granularity, multiYear), totalCount: 0, totalSpend: 0 });
      if (granularity === "month") cur.setUTCMonth(cur.getUTCMonth() + 1, 1);
      else if (granularity === "week") cur.setUTCDate(cur.getUTCDate() + 7);
      else cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return out;
  }

  function getFilteredSpendingRows() {
    return state.transactions.filter((t) => {
      if (!t || !t.date || t.isTransfer || t.amount >= 0) return false;
      if (state.categoryFilter && t.category !== state.categoryFilter) return false;
      return true;
    });
  }

  function computeVendorTimeline() {
    const rows = getFilteredSpendingRows();
    const minDate = state.startDate || rows[0]?.date || formatUtcIso(new Date());
    const maxDate = state.endDate || rows[rows.length - 1]?.date || formatUtcIso(new Date());
    const sDt = parseIsoUtc(minDate);
    const eDt = parseIsoUtc(maxDate);
    const spanDays = sDt && eDt ? Math.max(1, Math.round((eDt - sDt) / 86_400_000)) : 90;

    let granularity = state.bucketMode;
    if (!["day", "week", "month"].includes(granularity)) {
      granularity = spanDays <= 45 ? "day" : spanDays <= 210 ? "week" : "month";
    }

    const buckets = generateBuckets(minDate, maxDate, granularity);
    const idxMap = new Map(buckets.map((b, i) => [b.key, i]));
    const agg = new Map();

    for (const t of rows) {
      const bi = idxMap.get(bucketStartForDate(t.date, granularity));
      if (bi === undefined) continue;
      const key = t.merchantKey || String(t.merchant || "unknown").toLowerCase();
      let rec = agg.get(key);
      if (!rec) {
        rec = {
          key,
          name: t.merchant,
          totalCount: 0,
          totalSpend: 0,
          counts: new Array(buckets.length).fill(0),
          spends: new Array(buckets.length).fill(0),
        };
        agg.set(key, rec);
      }
      rec.totalCount += 1;
      rec.totalSpend += t.spend;
      rec.counts[bi] += 1;
      rec.spends[bi] += t.spend;
      buckets[bi].totalCount += 1;
      buckets[bi].totalSpend += t.spend;
    }

    const palette = state.dark ? VENDOR_PALETTE_DARK : VENDOR_PALETTE_LIGHT;
    const vendors = Array.from(agg.values())
      .sort((a, b) => b.totalCount - a.totalCount || b.totalSpend - a.totalSpend)
      .slice(0, state.topN)
      .map((v, idx) => {
        const cumulativeCounts = [];
        const cumulativeSpends = [];
        let cSum = 0;
        let sSum = 0;
        for (let i = 0; i < buckets.length; i++) {
          cSum += v.counts[i];
          sSum += v.spends[i];
          cumulativeCounts.push(cSum);
          cumulativeSpends.push(sSum);
        }
        return { ...v, color: palette[idx % palette.length], cumulativeCounts, cumulativeSpends };
      });

    return { granularity, buckets, vendors, totalTransactions: rows.length };
  }

  function rebuildLeaderboardData({ preserveProgress = false } = {}) {
    const rows = getFilteredSpendingRows();
    if (rows.length === 0) {
      state.lbData = { frames: [], merchants: {} };
      state.lbFloatIndex = 0;
      return;
    }

    const minDate = state.startDate || rows[0].date;
    const maxDate = state.endDate || rows[rows.length - 1].date;
    const sDt = parseIsoUtc(minDate);
    const eDt = parseIsoUtc(maxDate);
    const spanDays = sDt && eDt ? Math.max(1, Math.round((eDt - sDt) / 86_400_000)) : 90;
    const stepDays = spanDays <= 45 ? 2 : spanDays <= 180 ? 7 : spanDays <= 540 ? 14 : 30;
    const rollingDays = spanDays <= 60 ? 14 : spanDays <= 240 ? 30 : 90;
    const multiYear = sDt && eDt ? sDt.getUTCFullYear() !== eDt.getUTCFullYear() : false;

    const overall = new Map();
    for (const t of rows) {
      const k = t.merchantKey || String(t.merchant || "unknown").toLowerCase();
      const cur = overall.get(k) || { key: k, name: t.merchant, spend: 0, count: 0 };
      cur.spend += t.spend;
      cur.count += 1;
      overall.set(k, cur);
    }
    const palette = state.dark ? VENDOR_PALETTE_DARK : VENDOR_PALETTE_LIGHT;
    const merchants = {};
    Array.from(overall.values())
      .sort((a, b) => b.spend - a.spend || b.count - a.count)
      .forEach((m, idx) => {
        merchants[m.key] = { key: m.key, name: m.name, color: palette[idx % palette.length] };
      });

    const cutoffs = [];
    const cur = new Date(sDt.getTime());
    let guard = 0;
    while (cur < eDt && guard < 120) {
      guard += 1;
      cur.setUTCDate(cur.getUTCDate() + stepDays);
      if (cur < eDt) cutoffs.push(formatUtcIso(cur));
    }
    cutoffs.push(formatUtcIso(eDt));

    // Monotonic two-pointer window over chronologically sorted rows: O(rows + frames * uniqueMerchants)
    rows.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const frames = [];
    const runningTotals = new Map();
    let runningSpend = 0;
    let runningCount = 0;
    let leftIdx = 0;
    let rightIdx = 0;

    for (let fi = 0; fi < cutoffs.length; fi++) {
      const cutoffIso = cutoffs[fi];
      const cutoffDt = parseIsoUtc(cutoffIso);
      const winStart =
        state.lbWindowMode === "rolling"
          ? formatUtcIso(new Date(cutoffDt.getTime() - rollingDays * 86_400_000))
          : minDate;

      while (rightIdx < rows.length && rows[rightIdx].date <= cutoffIso) {
        const t = rows[rightIdx];
        if (t.date >= minDate) {
          const k = t.merchantKey || String(t.merchant || "unknown").toLowerCase();
          const rec = runningTotals.get(k) || { spend: 0, count: 0 };
          rec.spend += t.spend;
          rec.count += 1;
          runningTotals.set(k, rec);
          runningSpend += t.spend;
          runningCount += 1;
        }
        rightIdx += 1;
      }

      if (state.lbWindowMode === "rolling") {
        while (leftIdx < rightIdx && rows[leftIdx].date < winStart) {
          const t = rows[leftIdx];
          if (t.date >= minDate) {
            const k = t.merchantKey || String(t.merchant || "unknown").toLowerCase();
            const rec = runningTotals.get(k);
            if (rec) {
              rec.spend = Math.max(0, rec.spend - t.spend);
              rec.count = Math.max(0, rec.count - 1);
              if (rec.count === 0) runningTotals.delete(k);
            }
            runningSpend = Math.max(0, runningSpend - t.spend);
            runningCount = Math.max(0, runningCount - 1);
          }
          leftIdx += 1;
        }
      }

      const totals = {};
      for (const [k, rec] of runningTotals.entries()) {
        if (rec.count > 0 || rec.spend > 0) {
          totals[k] = { spend: rec.spend, count: rec.count };
        }
      }
      frames.push({
        index: fi,
        date: cutoffIso,
        label: formatBucketLabel(cutoffIso, stepDays >= 28 ? "month" : "day", multiYear),
        totalSpend: runningSpend,
        totalCount: runningCount,
        totals,
      });
    }

    const prevMax = Math.max(1, (state.lbData?.frames?.length || 1) - 1);
    const ratio = preserveProgress ? Math.max(0, Math.min(1, state.lbFloatIndex / prevMax)) : 1;
    state.lbData = { frames, merchants, rollingDays };
    state.lbFloatIndex = ratio * Math.max(0, frames.length - 1);
    state.lbVisualRank.clear();
    state.lbVisualValue.clear();
  }

  function interpolateLeaderboard(floatIdx) {
    const frames = state.lbData?.frames || [];
    const merchants = state.lbData?.merchants || {};
    if (frames.length === 0) {
      return { date: "", label: "", totalSpend: 0, totalCount: 0, maxValue: 1, rows: [] };
    }
    const clamped = Math.max(0, Math.min(frames.length - 1, Number(floatIdx) || 0));
    const i0 = Math.floor(clamped);
    const i1 = Math.min(frames.length - 1, i0 + 1);
    const frac = clamped - i0;
    const f0 = frames[i0];
    const f1 = frames[i1];
    const keys = new Set([...Object.keys(f0.totals || {}), ...Object.keys(f1.totals || {})]);
    const scored = [];
    for (const key of keys) {
      const a = f0.totals[key] || { spend: 0, count: 0 };
      const b = f1.totals[key] || { spend: 0, count: 0 };
      const spend = a.spend + (b.spend - a.spend) * frac;
      const count = a.count + (b.count - a.count) * frac;
      const value = state.lbMetric === "count" ? count : spend;
      if (value <= 0.001) continue;
      const meta = merchants[key] || { key, name: key, color: VENDOR_PALETTE_DARK[0] };
      scored.push({ key, name: meta.name, color: meta.color, spend, count, value });
    }
    scored.sort((a, b) => b.value - a.value || b.spend - a.spend || a.name.localeCompare(b.name));
    const top = scored.slice(0, state.lbTopN).map((r, rank) => ({ ...r, rank }));
    const activeFrame = frac >= 0.5 ? f1 : f0;
    return {
      date: activeFrame.date,
      label: activeFrame.label,
      totalSpend: f0.totalSpend + (f1.totalSpend - f0.totalSpend) * frac,
      totalCount: Math.round(f0.totalCount + (f1.totalCount - f0.totalCount) * frac),
      maxValue: top.length > 0 ? Math.max(1, top[0].value) : 1,
      rows: top,
    };
  }

  // --- Stylesheet ---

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
      html[data-milkweed-hub-route="1"] [${HIDDEN_NATIVE_ATTR}="1"] {
        display: none !important;
      }

      #${SIDEBAR_HUB_NAV_ID} {
        display: flex;
        width: 100%;
        box-sizing: border-box;
        container-type: inline-size;
      }
      #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-link {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: var(--mw-nav-gap, 12px);
        width: 100%;
        min-block-size: var(--mw-nav-min-h, 38px);
        min-inline-size: 28px;
        padding: var(--mw-nav-pad, 8px 12px);
        border-radius: var(--mw-nav-radius, 10px);
        color: var(--mw-nav-color, inherit);
        font-family: inherit;
        font-size: var(--mw-nav-font-size, 14px);
        font-weight: var(--mw-nav-font-weight, 500);
        line-height: 1.3;
        text-decoration: none;
        cursor: pointer;
        box-sizing: border-box;
        transition: background-color 120ms ease, color 120ms ease;
      }
      #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-link:hover {
        background: rgba(116, 198, 157, 0.12);
      }
      #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-link[aria-current="page"] {
        background: var(--mw-hub-active-bg, rgba(116, 198, 157, 0.16));
        color: var(--mw-hub-accent, #74c69d);
      }
      #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-link:focus-visible {
        outline: 2px solid var(--mw-hub-accent, #74c69d);
        outline-offset: 2px;
      }
      #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        color: var(--mw-hub-accent, #74c69d);
      }
      #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-label {
        flex: 1 1 auto;
        min-inline-size: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${SIDEBAR_HUB_NAV_ID}[data-mw-collapsed="1"] .mw-hub-nav-link {
        justify-content: center;
        padding-inline: 6px;
      }
      #${SIDEBAR_HUB_NAV_ID}[data-mw-collapsed="1"] .mw-hub-nav-label {
        position: absolute !important;
        clip-path: inset(50%) !important;
        overflow: hidden !important;
        width: 1px !important;
        height: 1px !important;
        white-space: nowrap !important;
      }
      @container (inline-size < 92px) {
        #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-link {
          justify-content: center;
          padding-inline: 6px;
        }
        #${SIDEBAR_HUB_NAV_ID} .mw-hub-nav-label {
          position: absolute !important;
          clip-path: inset(50%) !important;
          overflow: hidden !important;
          width: 1px !important;
          height: 1px !important;
          white-space: nowrap !important;
        }
      }

      /* Full In-Monarch Milkweed Analytics Page */
      #${PAGE_ID} {
        --mw-accent: #74c69d;
        --mw-accent-hover: #8fd4b2;
        --mw-accent-soft: rgba(116, 198, 157, 0.14);
        --mw-accent-ink: #0c1f17;
        --mw-card: #20201e;
        --mw-surface: #171716;
        --mw-border: rgba(255, 255, 255, 0.1);
        --mw-divider: rgba(255, 255, 255, 0.07);
        --mw-text: #f3f3f1;
        --mw-muted: #a1a19d;
        --mw-hover: rgba(255, 255, 255, 0.06);
        width: 100%;
        max-inline-size: 1180px;
        margin: 0 auto;
        padding: 20px 22px 36px 22px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: 14px;
        color: var(--mw-text);
        font-size: 13.5px;
        line-height: 1.4;
      }
      #${PAGE_ID}[data-theme="light"] {
        --mw-accent: #2d6a4f;
        --mw-accent-hover: #23533d;
        --mw-accent-soft: rgba(45, 106, 79, 0.11);
        --mw-accent-ink: #ffffff;
        --mw-card: #ffffff;
        --mw-surface: #f4f4f2;
        --mw-border: rgba(25, 25, 24, 0.12);
        --mw-divider: rgba(25, 25, 24, 0.08);
        --mw-text: #191918;
        --mw-muted: #5d5d59;
        --mw-hover: rgba(25, 25, 24, 0.05);
      }
      #${PAGE_ID} [hidden] {
        display: none !important;
      }
      #${PAGE_ID} :is(button, select, input, a):focus-visible {
        outline: 2px solid var(--mw-accent);
        outline-offset: 2px;
      }

      #${PAGE_ID} .mw-pagenav {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-wrap: wrap;
        align-self: flex-start;
        padding: 3px;
        border-radius: 10px;
        border: 1px solid var(--mw-hub-border);
        background: var(--mw-hub-card);
      }
      #${PAGE_ID} .mw-pagenav a {
        display: inline-flex;
        align-items: center;
        padding: 5px 11px;
        border-radius: 7px;
        font-size: 12.5px;
        font-weight: 500;
        text-decoration: none;
        color: var(--mw-hub-muted);
        white-space: nowrap;
      }
      #${PAGE_ID} .mw-pagenav a:hover {
        color: var(--mw-hub-text);
        background: rgba(116, 198, 157, 0.12);
      }
      #${PAGE_ID} .mw-pagenav a[aria-current="page"] {
        background: var(--mw-hub-accent);
        color: var(--mw-hub-accent-ink);
        font-weight: 600;
      }
      #${PAGE_ID} .mw-hub-header {
        display: flex;
        flex-wrap: wrap;
        align-items: safe center;
        justify-content: space-between;
        gap: 12px;
      }
      #${PAGE_ID} .mw-hub-title-wrap {
        display: flex;
        align-items: center;
        gap: 12px;
        flex-wrap: wrap;
      }
      #${PAGE_ID} .mw-hub-h1 {
        margin: 0;
        font-size: 22px;
        font-weight: 650;
        line-height: 1.2;
      }
      #${PAGE_ID} .mw-hub-tablist {
        display: inline-flex;
        padding: 3px;
        border-radius: 10px;
        border: 1px solid var(--mw-border);
        background: var(--mw-surface);
        gap: 3px;
      }
      #${PAGE_ID} .mw-hub-tab {
        min-block-size: 30px;
        padding: 4px 13px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        color: var(--mw-muted);
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
      }
      #${PAGE_ID} .mw-hub-tab[aria-selected="true"] {
        background: var(--mw-accent);
        color: var(--mw-accent-ink);
      }
      #${PAGE_ID} .mw-hub-toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      #${PAGE_ID} .mw-hub-select,
      #${PAGE_ID} .mw-hub-btn {
        min-block-size: 30px;
        min-inline-size: 28px;
        padding: 4px 10px;
        border-radius: 8px;
        border: 1px solid var(--mw-border);
        background: var(--mw-card);
        color: var(--mw-text);
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 600;
        text-decoration: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${PAGE_ID} .mw-hub-select {
        background: var(--mw-surface);
        font-weight: 500;
      }
      #${PAGE_ID} .mw-hub-btn:hover:not(:disabled) {
        background: var(--mw-hover);
      }
      #${PAGE_ID} .mw-hub-btn-primary {
        border-color: transparent;
        background: var(--mw-accent);
        color: var(--mw-accent-ink);
      }
      #${PAGE_ID} .mw-hub-btn-primary:hover:not(:disabled) {
        background: var(--mw-accent-hover);
      }
      #${PAGE_ID} .mw-hub-seg {
        display: inline-flex;
        padding: 2px;
        border-radius: 8px;
        border: 1px solid var(--mw-border);
        background: var(--mw-surface);
        gap: 2px;
      }
      #${PAGE_ID} .mw-hub-seg button {
        min-block-size: 28px;
        padding: 4px 11px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--mw-muted);
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
      }
      #${PAGE_ID} .mw-hub-seg button[aria-pressed="true"] {
        background: var(--mw-accent);
        color: var(--mw-accent-ink);
      }
      #${PAGE_ID} .mw-hub-card {
        border-radius: 14px;
        border: 1px solid var(--mw-border);
        background: var(--mw-card);
        padding: 16px 18px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      #${PAGE_ID} .mw-hub-card-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      #${PAGE_ID} .mw-hub-card-title {
        margin: 0;
        font-size: 16px;
        font-weight: 650;
      }
      #${PAGE_ID} .mw-hub-progress {
        inline-size: 100%;
        block-size: 4px;
        accent-color: var(--mw-accent);
      }
      #${PAGE_ID} .mw-hub-alert {
        padding: 10px 14px;
        border-radius: 10px;
        border: 1px solid rgba(255, 105, 45, 0.35);
        background: rgba(255, 105, 45, 0.12);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      /* Vendors Over Time SVG Chart */
      #${PAGE_ID} .mw-ven-chart-wrap {
        position: relative;
        width: 100%;
        min-block-size: 360px;
      }
      #${PAGE_ID} .mw-ven-svg {
        display: block;
        width: 100%;
        height: 360px;
        overflow: visible;
      }
      #${PAGE_ID} .mw-ven-tooltip {
        position: absolute;
        inset-block-start: 10px;
        pointer-events: none;
        padding: 9px 11px;
        border-radius: 10px;
        border: 1px solid var(--mw-border);
        background: var(--mw-surface);
        color: var(--mw-text);
        font-size: 12px;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
        min-inline-size: 185px;
        max-inline-size: 260px;
        z-index: 5;
      }
      #${PAGE_ID} .mw-ven-tip-head {
        font-weight: 650;
        margin-bottom: 6px;
        color: var(--mw-text);
      }
      #${PAGE_ID} .mw-ven-tip-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 1.5px 0;
        font-variant-numeric: tabular-nums;
      }
      #${PAGE_ID} .mw-ven-dot {
        inline-size: 8px;
        block-size: 8px;
        border-radius: 999px;
        flex-shrink: 0;
      }
      #${PAGE_ID} .mw-ven-legend {
        display: flex;
        flex-wrap: wrap;
        gap: 7px;
      }
      #${PAGE_ID} .mw-ven-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-block-size: 28px;
        padding: 4px 10px;
        border-radius: 999px;
        border: 1px solid var(--mw-border);
        background: var(--mw-surface);
        color: var(--mw-text);
        font-family: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        font-variant-numeric: tabular-nums;
      }
      #${PAGE_ID} .mw-ven-pill[aria-pressed="false"] {
        opacity: 0.42;
      }

      /* Animated Merchant Leaderboard Race */
      #${PAGE_ID} .mw-lb-controls {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px;
      }
      #${PAGE_ID} .mw-lb-scrubber-wrap {
        display: flex;
        align-items: center;
        gap: 10px;
        flex: 1 1 260px;
        min-inline-size: 200px;
      }
      #${PAGE_ID} .mw-lb-date-chip {
        min-inline-size: 88px;
        text-align: right;
        font-size: 13px;
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        color: var(--mw-accent);
      }

      /* Brand-Consistent Native Range Slider (separate WebKit & Firefox rules + calc fallback) */
      #${PAGE_ID} input[type="range"].mw-lb-slider {
        --slider-track-size: 6px;
        --slider-thumb-size: 16px;
        --slider-track-color: #5d5d58;
        --slider-fill-color: var(--mw-accent);
        --slider-thumb-color: var(--mw-accent);
        --slider-direction: to right;
        --attr-min: 0;
        --attr-max: 100;
        --control-value: 100;
        --slider-progress: calc(
          (var(--control-value) - var(--attr-min)) / max(1, (var(--attr-max) - var(--attr-min))) * 100%
        );
        appearance: none;
        inline-size: 100%;
        block-size: 36px;
        margin: 0;
        padding: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
        cursor: pointer;
      }
      #${PAGE_ID}[data-theme="light"] input[type="range"].mw-lb-slider {
        --slider-track-color: #8a8a84;
      }
      #${PAGE_ID} input[type="range"].mw-lb-slider:dir(rtl) {
        --slider-direction: to left;
      }
      #${PAGE_ID} input[type="range"].mw-lb-slider::-webkit-slider-runnable-track {
        block-size: var(--slider-track-size);
        border: 0;
        border-radius: 999px;
        background: linear-gradient(
          var(--slider-direction),
          var(--slider-fill-color) var(--slider-progress),
          var(--slider-track-color) var(--slider-progress)
        );
      }
      #${PAGE_ID} input[type="range"].mw-lb-slider::-webkit-slider-thumb {
        -webkit-appearance: none;
        appearance: none;
        inline-size: var(--slider-thumb-size);
        block-size: var(--slider-thumb-size);
        margin-block-start: calc((var(--slider-track-size) - var(--slider-thumb-size)) / 2);
        border: 0;
        border-radius: 50%;
        background: var(--slider-thumb-color);
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
      }
      #${PAGE_ID} input[type="range"].mw-lb-slider::-moz-range-track {
        block-size: var(--slider-track-size);
        border: 0;
        border-radius: 999px;
        background: var(--slider-track-color);
      }
      #${PAGE_ID} input[type="range"].mw-lb-slider::-moz-range-progress {
        block-size: var(--slider-track-size);
        border-radius: 999px;
        background: var(--slider-fill-color);
      }
      #${PAGE_ID} input[type="range"].mw-lb-slider::-moz-range-thumb {
        inline-size: var(--slider-thumb-size);
        block-size: var(--slider-thumb-size);
        border: 0;
        border-radius: 50%;
        background: var(--slider-thumb-color);
      }
      #${PAGE_ID} input[type="range"].mw-lb-slider:focus-visible {
        outline: 2px solid var(--mw-accent);
        outline-offset: 4px;
      }

      #${PAGE_ID} .mw-lb-stage {
        position: relative;
        inline-size: 100%;
        overflow: clip;
        padding-block: 4px;
      }
      #${PAGE_ID} .mw-lb-row {
        position: absolute;
        inset-inline: 0;
        inset-block-start: 0;
        block-size: ${ROW_HEIGHT_PX}px;
        display: grid;
        grid-template-columns: 28px minmax(120px, 190px) minmax(0, 1fr) 92px;
        align-items: center;
        gap: 10px;
        will-change: transform, opacity;
      }
      #${PAGE_ID} .mw-lb-rank {
        font-size: 12px;
        font-weight: 700;
        color: var(--mw-muted);
        text-align: right;
        font-variant-numeric: tabular-nums;
      }
      #${PAGE_ID} .mw-lb-name {
        color: var(--mw-text);
        font-size: 13px;
        font-weight: 600;
        text-decoration: none;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${PAGE_ID} .mw-lb-name:hover {
        color: var(--mw-accent);
        text-decoration: underline;
      }
      #${PAGE_ID} .mw-lb-bar-track {
        position: relative;
        inline-size: 100%;
        block-size: 26px;
        border-radius: 7px;
        background: var(--mw-surface);
        overflow: clip;
      }
      #${PAGE_ID} .mw-lb-bar-fill {
        position: absolute;
        inset: 0;
        border-radius: 7px;
        transform-origin: left center;
        will-change: transform;
      }
      #${PAGE_ID} .mw-lb-val {
        font-size: 13px;
        font-weight: 650;
        text-align: right;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      #${PAGE_ID} .mw-lb-watermark {
        position: absolute;
        inset-inline-end: 10px;
        inset-block-end: 8px;
        text-align: right;
        pointer-events: none;
        opacity: 0.72;
      }
      #${PAGE_ID} .mw-lb-wm-date {
        font-size: 28px;
        font-weight: 750;
        line-height: 1.05;
        font-variant-numeric: tabular-nums;
        color: var(--mw-text);
        opacity: 0.22;
      }
      #${PAGE_ID} .mw-lb-wm-sub {
        font-size: 12px;
        font-variant-numeric: tabular-nums;
        color: var(--mw-muted);
      }
      #${PAGE_ID} .mw-lb-footer {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding-top: 10px;
        border-top: 1px solid var(--mw-divider);
      }
      #${PAGE_ID} .mw-lb-footer-group {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      #${PAGE_ID} .mw-lb-footer-label {
        font-size: 12px;
        font-weight: 600;
        color: var(--mw-muted);
      }
    `;
    if (isNew) {
      (document.head || document.documentElement).appendChild(style);
    }
  }

  // --- Data Loading ---

  async function loadTransactions({ forceRefresh = false } = {}) {
    if (state.loading) return;
    stopLeaderboardLoop();
    state.loading = true;
    state.error = "";
    renderPageContents();

    const res = await sendAnalyticsMessage({
      type: "MONARCH_ANALYTICS_FETCH_TRANSACTIONS",
      daysBack: state.daysBack,
      forceRefresh,
    });
    state.loading = false;
    state.loaded = true;

    if (!res || !res.ok) {
      state.error = res?.error || "Could not load Monarch transactions. Refresh Monarch and try again.";
      renderPageContents();
      return;
    }

    state.startDate = res.startDate || "";
    state.endDate = res.endDate || "";
    state.truncated = Boolean(res.truncated);
    state.transactions = Array.isArray(res.transactions) ? res.transactions : [];
    state.hiddenVendorKeys.clear();
    rebuildLeaderboardData({ preserveProgress: false });
    renderPageContents();
  }

  // --- Vendors Over Time SVG Renderer ---

  function computeNiceIntTicks(maxVal) {
    const safeMax = Math.max(1, Math.ceil(maxVal));
    const step = Math.max(1, Math.ceil(safeMax / 4));
    const ticks = [];
    for (let v = 0; v <= safeMax + step; v += step) {
      ticks.push(v);
      if (ticks.length >= 6 || v >= safeMax) break;
    }
    return ticks;
  }

  function buildVendorsCard() {
    const card = document.createElement("section");
    card.className = "mw-hub-card";
    card.id = "mw-vendors-card";
    card.setAttribute("role", "tabpanel");
    card.setAttribute("aria-labelledby", "mw-hub-tab-vendors");
    card.setAttribute("aria-label", "Top vendors over time");

    const data = computeVendorTimeline();

    const head = document.createElement("div");
    head.className = "mw-hub-card-head";
    const title = document.createElement("h2");
    title.className = "mw-hub-card-title";
    title.textContent = "Top Vendors Over Time";

    const controls = document.createElement("div");
    controls.className = "mw-hub-toolbar";

    const topSel = document.createElement("select");
    topSel.id = "mw-ven-topn";
    topSel.className = "mw-hub-select";
    topSel.setAttribute("aria-label", "Top vendors count");
    for (const n of [5, 8, 12]) {
      const o = document.createElement("option");
      o.value = String(n);
      o.textContent = `Top ${n}`;
      if (state.topN === n) o.selected = true;
      topSel.appendChild(o);
    }
    topSel.value = String(state.topN);
    topSel.addEventListener("change", () => {
      state.topN = Number.parseInt(topSel.value, 10) || 8;
      renderPageContents();
    });

    const bucketSel = document.createElement("select");
    bucketSel.id = "mw-ven-bucket";
    bucketSel.className = "mw-hub-select";
    bucketSel.setAttribute("aria-label", "Time bucket");
    for (const opt of [
      { v: "auto", l: "Auto" },
      { v: "day", l: "Daily" },
      { v: "week", l: "Weekly" },
      { v: "month", l: "Monthly" },
    ]) {
      const o = document.createElement("option");
      o.value = opt.v;
      o.textContent = opt.l;
      if (state.bucketMode === opt.v) o.selected = true;
      bucketSel.appendChild(o);
    }
    bucketSel.value = state.bucketMode;
    bucketSel.addEventListener("change", () => {
      state.bucketMode = bucketSel.value;
      renderPageContents();
    });

    const modeSeg = document.createElement("div");
    modeSeg.className = "mw-hub-seg";
    modeSeg.setAttribute("role", "group");
    modeSeg.setAttribute("aria-label", "Series mode");
    for (const m of [
      { cum: false, l: "Per period" },
      { cum: true, l: "Cumulative" },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = m.l;
      b.setAttribute("aria-pressed", state.cumulativeVendors === m.cum ? "true" : "false");
      b.addEventListener("click", () => {
        state.cumulativeVendors = m.cum;
        renderPageContents();
      });
      modeSeg.appendChild(b);
    }

    controls.append(topSel, bucketSel, modeSeg);
    head.append(title, controls);
    card.appendChild(head);

    const visibleVendors = data.vendors.filter((v) => !state.hiddenVendorKeys.has(v.key));
    const chartWrap = document.createElement("div");
    chartWrap.className = "mw-ven-chart-wrap";

    if (data.buckets.length === 0 || data.vendors.length === 0) {
      const empty = document.createElement("p");
      empty.style.color = "var(--mw-muted)";
      empty.textContent = state.loading ? "Loading transactions…" : "No spending transactions in this range.";
      chartWrap.appendChild(empty);
      card.appendChild(chartWrap);
      return card;
    }

    const pageEl = document.getElementById(PAGE_ID);
    const measuredW = Number(pageEl?.clientWidth || 0) > 120 ? pageEl.clientWidth - 80 : lastChartWidth;
    const svgWidth = Math.max(540, Math.min(1100, Math.round(measuredW || 860)));
    lastChartWidth = svgWidth;
    const svgHeight = 360;
    const padL = 54;
    const padR = 18;
    const padT = 16;
    const padB = 38;
    const plotW = svgWidth - padL - padR;
    const plotH = svgHeight - padT - padB;

    let maxY = 1;
    for (const v of visibleVendors) {
      const arr = state.cumulativeVendors ? v.cumulativeCounts : v.counts;
      for (const val of arr) if (val > maxY) maxY = val;
    }
    const yTicks = computeNiceIntTicks(maxY);
    const yMax = yTicks[yTicks.length - 1] || 1;
    const nBuckets = data.buckets.length;
    const xAt = (i) => (nBuckets <= 1 ? padL + plotW / 2 : padL + (i / (nBuckets - 1)) * plotW);
    const yAt = (val) => padT + plotH - (val / yMax) * plotH;

    const svg = createSvgEl("svg", {
      class: "mw-ven-svg",
      viewBox: `0 0 ${svgWidth} ${svgHeight}`,
      role: "img",
      "aria-label": `Top ${visibleVendors.length} vendors by number of transactions over time`,
    });

    const axisColor = state.dark ? "rgba(255,255,255,0.09)" : "rgba(25,25,24,0.1)";
    const labelColor = state.dark ? "#a1a19d" : "#5d5d59";

    // Horizontal Y gridlines & integer ticks
    for (const tick of yTicks) {
      const y = yAt(tick);
      svg.appendChild(
        createSvgEl("line", { x1: padL, y1: y, x2: svgWidth - padR, y2: y, stroke: axisColor, "stroke-width": 1 })
      );
      const t = createSvgEl("text", {
        x: padL - 8,
        y: y + 4,
        "text-anchor": "end",
        fill: labelColor,
        "font-size": "11",
      });
      t.textContent = String(tick);
      svg.appendChild(t);
    }

    // Y axis title
    const yTitle = createSvgEl("text", {
      x: 14,
      y: padT + plotH / 2,
      transform: `rotate(-90 14 ${padT + plotH / 2})`,
      "text-anchor": "middle",
      fill: labelColor,
      "font-size": "11",
      "font-weight": "600",
    });
    yTitle.textContent = state.cumulativeVendors ? "Cumulative transactions" : "# of transactions";
    svg.appendChild(yTitle);

    // X axis labels (~7 evenly spaced)
    const xLabelStep = Math.max(1, Math.ceil(nBuckets / 7));
    for (let i = 0; i < nBuckets; i += xLabelStep) {
      const t = createSvgEl("text", {
        x: xAt(i),
        y: svgHeight - 10,
        "text-anchor": i === 0 ? "start" : i + xLabelStep >= nBuckets ? "end" : "middle",
        fill: labelColor,
        "font-size": "11",
      });
      t.textContent = data.buckets[i].label;
      svg.appendChild(t);
    }

    // Vendor polylines
    for (const v of visibleVendors) {
      const arr = state.cumulativeVendors ? v.cumulativeCounts : v.counts;
      const pts = arr.map((val, i) => `${xAt(i).toFixed(1)},${yAt(val).toFixed(1)}`).join(" ");
      svg.appendChild(
        createSvgEl("polyline", {
          points: pts,
          fill: "none",
          stroke: v.color,
          "stroke-width": "2.25",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "data-vendor-key": v.key,
        })
      );
      if (nBuckets <= 32) {
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] <= 0) continue;
          svg.appendChild(
            createSvgEl("circle", {
              cx: xAt(i).toFixed(1),
              cy: yAt(arr[i]).toFixed(1),
              r: "2.6",
              fill: v.color,
            })
          );
        }
      }
    }

    // Hover crosshair & dynamic markers
    const crosshair = createSvgEl("line", {
      x1: padL,
      y1: padT,
      x2: padL,
      y2: padT + plotH,
      stroke: state.dark ? "rgba(255,255,255,0.3)" : "rgba(25,25,24,0.28)",
      "stroke-width": "1",
      "stroke-dasharray": "4 3",
      visibility: "hidden",
    });
    const hoverDotsGroup = createSvgEl("g");
    svg.append(crosshair, hoverDotsGroup);

    const tooltip = document.createElement("div");
    tooltip.className = "mw-ven-tooltip";
    tooltip.hidden = true;

    const updateHover = (clientX) => {
      const rect = svg.getBoundingClientRect?.() || { left: 0, width: svgWidth };
      const relX = ((clientX - rect.left) / Math.max(1, rect.width)) * svgWidth;
      const clampedX = Math.max(padL, Math.min(svgWidth - padR, relX));
      const idx =
        nBuckets <= 1 ? 0 : Math.round(((clampedX - padL) / Math.max(1, plotW)) * (nBuckets - 1));
      const bx = xAt(idx);
      crosshair.setAttribute("x1", bx.toFixed(1));
      crosshair.setAttribute("x2", bx.toFixed(1));
      crosshair.setAttribute("visibility", "visible");

      const dotNodes = [];
      const rowsAtIdx = visibleVendors
        .map((v) => {
          const count = (state.cumulativeVendors ? v.cumulativeCounts : v.counts)[idx] || 0;
          const spend = (state.cumulativeVendors ? v.cumulativeSpends : v.spends)[idx] || 0;
          if (count > 0) {
            dotNodes.push(
              createSvgEl("circle", {
                cx: bx.toFixed(1),
                cy: yAt(count).toFixed(1),
                r: "4.5",
                fill: v.color,
                stroke: state.dark ? "#161615" : "#ffffff",
                "stroke-width": "1.5",
              })
            );
          }
          return { v, count, spend };
        })
        .sort((a, b) => b.count - a.count || b.spend - a.spend);
      replaceChildrenSafe(hoverDotsGroup, dotNodes);

      const tipChildren = [];
      const tipHead = document.createElement("div");
      tipHead.className = "mw-ven-tip-head";
      tipHead.textContent = `${data.buckets[idx].label} (${data.granularity})`;
      tipChildren.push(tipHead);

      for (const item of rowsAtIdx) {
        if (item.count <= 0 && rowsAtIdx.length > 6) continue;
        const r = document.createElement("div");
        r.className = "mw-ven-tip-row";
        const left = document.createElement("span");
        left.style.display = "inline-flex";
        left.style.alignItems = "center";
        left.style.gap = "6px";
        const dot = document.createElement("span");
        dot.className = "mw-ven-dot";
        dot.style.background = item.v.color;
        const name = document.createElement("span");
        name.textContent = item.v.name;
        left.append(dot, name);
        const val = document.createElement("strong");
        val.textContent = `${item.count} (${formatMoney(item.spend)})`;
        r.append(left, val);
        tipChildren.push(r);
      }
      replaceChildrenSafe(tooltip, tipChildren);
      tooltip.hidden = false;
      const pct = bx / svgWidth;
      tooltip.style.left = pct > 0.62 ? "14px" : "";
      tooltip.style.right = pct > 0.62 ? "" : "14px";
    };

    svg.addEventListener("pointermove", (e) => updateHover(e.clientX));
    svg.addEventListener("pointerleave", () => {
      crosshair.setAttribute("visibility", "hidden");
      replaceChildrenSafe(hoverDotsGroup, []);
      tooltip.hidden = true;
    });

    chartWrap.append(svg, tooltip);
    card.appendChild(chartWrap);

    // Interactive Vendor Legend Chips
    const legend = document.createElement("div");
    legend.className = "mw-ven-legend";
    for (const v of data.vendors) {
      const visible = !state.hiddenVendorKeys.has(v.key);
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "mw-ven-pill";
      pill.setAttribute("data-vendor-key", v.key);
      pill.setAttribute("aria-pressed", visible ? "true" : "false");
      const dot = document.createElement("span");
      dot.className = "mw-ven-dot";
      dot.style.background = v.color;
      const txt = document.createElement("span");
      txt.textContent = `${v.name} · ${v.totalCount} (${formatMoney(v.totalSpend)})`;
      pill.append(dot, txt);
      pill.addEventListener("click", () => {
        if (state.hiddenVendorKeys.has(v.key)) state.hiddenVendorKeys.delete(v.key);
        else state.hiddenVendorKeys.add(v.key);
        renderPageContents();
      });
      legend.appendChild(pill);
    }
    if (state.hiddenVendorKeys.size > 0) {
      const resetPill = document.createElement("button");
      resetPill.type = "button";
      resetPill.className = "mw-hub-btn";
      resetPill.textContent = "Show all";
      resetPill.addEventListener("click", () => {
        state.hiddenVendorKeys.clear();
        renderPageContents();
      });
      legend.appendChild(resetPill);
    }
    card.appendChild(legend);

    return card;
  }

  // --- Animated Merchant Leaderboard Race ---

  function stopSettleLoop() {
    if (lbSettleRafId) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(lbSettleRafId);
      lbSettleRafId = null;
    }
  }

  function stopLeaderboardLoop() {
    state.lbPlaying = false;
    stopSettleLoop();
    if (lbRafId) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(lbRafId);
      lbRafId = null;
    }
    lbLastTs = 0;
  }

  function syncSliderVisual(slider, dateLabel) {
    if (!slider) return;
    const min = Number(slider.min || 0);
    const max = Number(slider.max || 1);
    const val = Number(slider.value || 0);
    slider.style?.setProperty?.("--attr-min", String(min));
    slider.style?.setProperty?.("--attr-max", String(max));
    slider.style?.setProperty?.("--control-value", String(val));
    if (dateLabel) slider.setAttribute("aria-valuetext", dateLabel);
  }

  function paintLeaderboardFrame({ instant = false } = {}) {
    const stage = document.getElementById("mw-lb-stage");
    if (!stage || !state.lbData || state.lbData.frames.length === 0) return;

    const snap = interpolateLeaderboard(state.lbFloatIndex);
    const reduced = instant || prefersReducedMotion();
    const lerpFactor = reduced ? 1 : 0.22;

    const visibleKeys = new Set(snap.rows.map((r) => r.key));
    let maxVisualVal = 1;
    for (const r of snap.rows) {
      const prevVal = state.lbVisualValue.has(r.key) ? state.lbVisualValue.get(r.key) : r.value;
      const nextVal = reduced ? r.value : prevVal + (r.value - prevVal) * 0.35;
      state.lbVisualValue.set(r.key, nextVal);
      if (nextVal > maxVisualVal) maxVisualVal = nextVal;
    }

    for (const r of snap.rows) {
      let rowEl = state.lbRowNodes.get(r.key);
      if (!rowEl) {
        rowEl = document.createElement("div");
        rowEl.className = "mw-lb-row";
        rowEl.setAttribute("data-merchant-key", r.key);

        const rankEl = document.createElement("span");
        rankEl.className = "mw-lb-rank";

        const nameLink = document.createElement("a");
        nameLink.className = "mw-lb-name";
        nameLink.setAttribute("href", `/transactions?search=${encodeURIComponent(r.name)}`);
        nameLink.textContent = r.name;
        nameLink.addEventListener("click", (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button !== undefined && e.button !== 0)) return;
          e.preventDefault();
          navigateSpa(`/transactions?search=${encodeURIComponent(r.name)}`);
        });

        const track = document.createElement("div");
        track.className = "mw-lb-bar-track";
        const fill = document.createElement("div");
        fill.className = "mw-lb-bar-fill";
        fill.style.background = r.color;
        track.appendChild(fill);

        const valEl = document.createElement("span");
        valEl.className = "mw-lb-val";

        rowEl.append(rankEl, nameLink, track, valEl);
        rowEl._parts = { rankEl, fill, valEl };
        state.lbRowNodes.set(r.key, rowEl);
        stage.appendChild(rowEl);
      }

      const prevRank = state.lbVisualRank.has(r.key) ? state.lbVisualRank.get(r.key) : state.lbTopN;
      const nextRank = reduced ? r.rank : prevRank + (r.rank - prevRank) * lerpFactor;
      state.lbVisualRank.set(r.key, nextRank);

      const visVal = state.lbVisualValue.get(r.key) ?? r.value;
      const widthRatio = Math.max(0.02, Math.min(1, visVal / maxVisualVal));

      rowEl.style.transform = `translate3d(0, ${(nextRank * ROW_STEP_PX).toFixed(1)}px, 0)`;
      rowEl.style.opacity = "1";
      rowEl.style.pointerEvents = "auto";
      rowEl._parts.rankEl.textContent = String(r.rank + 1);
      rowEl._parts.fill.style.background = r.color;
      rowEl._parts.fill.style.transform = `scaleX(${widthRatio.toFixed(4)})`;
      rowEl._parts.valEl.textContent =
        state.lbMetric === "count" ? formatCount(r.count) : formatMoney(r.spend);
    }

    // Smoothly fade/slide out rows that fell out of Top N, pruning once fully off-stage
    for (const [key, rowEl] of Array.from(state.lbRowNodes.entries())) {
      if (visibleKeys.has(key)) continue;
      const prevRank = state.lbVisualRank.has(key) ? state.lbVisualRank.get(key) : state.lbTopN;
      const nextRank = reduced ? state.lbTopN + 0.6 : prevRank + (state.lbTopN + 0.6 - prevRank) * lerpFactor;
      if (nextRank >= state.lbTopN + 0.55) {
        rowEl.remove?.();
        state.lbRowNodes.delete(key);
        state.lbVisualRank.delete(key);
        state.lbVisualValue.delete(key);
        continue;
      }
      state.lbVisualRank.set(key, nextRank);
      rowEl.style.transform = `translate3d(0, ${(nextRank * ROW_STEP_PX).toFixed(1)}px, 0)`;
      rowEl.style.opacity = "0";
      rowEl.style.pointerEvents = "none";
    }

    const wmDate = document.getElementById("mw-lb-wm-date");
    if (wmDate) wmDate.textContent = snap.label || snap.date;
    const wmSub = document.getElementById("mw-lb-wm-sub");
    if (wmSub) wmSub.textContent = `${formatMoney(snap.totalSpend)} · ${formatCount(snap.totalCount)}`;
    const dateChip = document.getElementById("mw-lb-date-chip");
    if (dateChip) dateChip.textContent = snap.date || snap.label;
    const slider = document.getElementById("mw-lb-scrubber");
    if (slider) {
      slider.value = String(Math.round(state.lbFloatIndex * 10));
      syncSliderVisual(slider, snap.date || snap.label);
    }
  }

  function stepLeaderboardAnimation(ts) {
    if (!state.lbPlaying) {
      lbRafId = null;
      return;
    }
    const frames = state.lbData?.frames || [];
    const maxIdx = Math.max(0, frames.length - 1);
    if (maxIdx === 0) {
      stopLeaderboardLoop();
      updatePlayButtonLabel();
      return;
    }
    if (!lbLastTs) lbLastTs = ts;
    const dtSec = Math.min(0.1, Math.max(0, (ts - lbLastTs) / 1000));
    lbLastTs = ts;

    // Complete entire race in ~14 seconds at 1× speed
    const framesPerSec = Math.max(1.5, maxIdx / 14) * state.lbSpeed;
    state.lbFloatIndex += dtSec * framesPerSec;

    if (state.lbFloatIndex >= maxIdx) {
      state.lbFloatIndex = maxIdx;
      paintLeaderboardFrame({ instant: true });
      stopLeaderboardLoop();
      updatePlayButtonLabel();
      return;
    }

    paintLeaderboardFrame({ instant: false });
    lbRafId = requestAnimationFrame(stepLeaderboardAnimation);
  }

  function startLeaderboardPlayback() {
    const frames = state.lbData?.frames || [];
    if (frames.length <= 1) return;
    const maxIdx = frames.length - 1;
    if (state.lbFloatIndex >= maxIdx - 0.05) {
      state.lbFloatIndex = 0;
      state.lbVisualRank.clear();
      state.lbVisualValue.clear();
    }
    state.lbPlaying = true;
    lbLastTs = 0;
    updatePlayButtonLabel();
    lbRafId = requestAnimationFrame(stepLeaderboardAnimation);
  }

  function updatePlayButtonLabel() {
    const btn = document.getElementById("mw-lb-play-btn");
    if (btn) {
      btn.textContent = state.lbPlaying ? "Pause" : "Play";
    }
  }

  function buildLeaderboardCard() {
    const card = document.createElement("section");
    card.className = "mw-hub-card";
    card.id = "mw-leaderboard-card";
    card.setAttribute("role", "tabpanel");
    card.setAttribute("aria-labelledby", "mw-hub-tab-leaderboard");
    card.setAttribute("aria-label", "Animated merchant leaderboard");

    if (!state.lbData) rebuildLeaderboardData({ preserveProgress: false });
    const frames = state.lbData?.frames || [];

    const head = document.createElement("div");
    head.className = "mw-hub-card-head";
    const title = document.createElement("h2");
    title.className = "mw-hub-card-title";
    title.textContent = "Merchant Leaderboard";

    const topControls = document.createElement("div");
    topControls.className = "mw-lb-controls";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.id = "mw-lb-play-btn";
    playBtn.className = "mw-hub-btn mw-hub-btn-primary";
    // Note: Do NOT set aria-pressed when button label toggles between Play and Pause (WCAG / motion guidance)
    playBtn.textContent = state.lbPlaying ? "Pause" : "Play";
    playBtn.addEventListener("click", () => {
      if (state.lbPlaying) {
        stopLeaderboardLoop();
        updatePlayButtonLabel();
      } else {
        startLeaderboardPlayback();
      }
    });

    const replayBtn = document.createElement("button");
    replayBtn.type = "button";
    replayBtn.className = "mw-hub-btn";
    replayBtn.textContent = "Restart";
    replayBtn.addEventListener("click", () => {
      stopLeaderboardLoop();
      state.lbFloatIndex = 0;
      state.lbVisualRank.clear();
      state.lbVisualValue.clear();
      startLeaderboardPlayback();
    });

    const speedSel = document.createElement("select");
    speedSel.id = "mw-lb-speed";
    speedSel.className = "mw-hub-select";
    speedSel.setAttribute("aria-label", "Playback speed");
    for (const sp of [0.5, 1, 2, 4]) {
      const o = document.createElement("option");
      o.value = String(sp);
      o.textContent = `${sp}×`;
      if (state.lbSpeed === sp) o.selected = true;
      speedSel.appendChild(o);
    }
    speedSel.value = String(state.lbSpeed);
    speedSel.addEventListener("change", () => {
      state.lbSpeed = Number.parseFloat(speedSel.value) || 1;
    });

    topControls.append(playBtn, replayBtn, speedSel);
    head.append(title, topControls);
    card.appendChild(head);

    if (frames.length === 0) {
      const empty = document.createElement("p");
      empty.style.color = "var(--mw-muted)";
      empty.textContent = state.loading ? "Loading transactions…" : "No spending transactions in this range.";
      card.appendChild(empty);
      return card;
    }

    // Timeline Scrubber Row
    const scrubWrap = document.createElement("div");
    scrubWrap.className = "mw-lb-scrubber-wrap";

    const scrubLbl = document.createElement("label");
    scrubLbl.setAttribute("for", "mw-lb-scrubber");
    scrubLbl.className = "mw-lb-footer-label";
    scrubLbl.textContent = "Timeline";

    const maxTicks = Math.max(1, (frames.length - 1) * 10);
    const slider = document.createElement("input");
    slider.type = "range";
    slider.id = "mw-lb-scrubber";
    slider.className = "mw-lb-slider";
    slider.min = "0";
    slider.max = String(maxTicks);
    slider.step = "1";
    slider.value = String(Math.round(state.lbFloatIndex * 10));
    slider.addEventListener("input", () => {
      stopLeaderboardLoop();
      updatePlayButtonLabel();
      state.lbFloatIndex = Number(slider.value) / 10;
      paintLeaderboardFrame({ instant: true });
    });

    const dateChip = document.createElement("span");
    dateChip.id = "mw-lb-date-chip";
    dateChip.className = "mw-lb-date-chip";
    dateChip.textContent = frames[Math.min(frames.length - 1, Math.round(state.lbFloatIndex))]?.date || "";

    scrubWrap.append(scrubLbl, slider, dateChip);
    card.appendChild(scrubWrap);

    // Animated Race Stage
    const stage = document.createElement("div");
    stage.id = "mw-lb-stage";
    stage.className = "mw-lb-stage";
    stage.style.blockSize = `${state.lbTopN * ROW_STEP_PX + 12}px`;
    state.lbRowNodes.clear();

    const watermark = document.createElement("div");
    watermark.className = "mw-lb-watermark";
    const wmDate = document.createElement("div");
    wmDate.id = "mw-lb-wm-date";
    wmDate.className = "mw-lb-wm-date";
    const wmSub = document.createElement("div");
    wmSub.id = "mw-lb-wm-sub";
    wmSub.className = "mw-lb-wm-sub";
    watermark.append(wmDate, wmSub);
    stage.appendChild(watermark);
    card.appendChild(stage);

    // Bottom Toggle Bar: $ Spend vs # Transactions (plus Cumulative vs Rolling)
    const footer = document.createElement("div");
    footer.className = "mw-lb-footer";
    footer.id = "mw-lb-bottom-bar";

    const metricGroup = document.createElement("div");
    metricGroup.className = "mw-lb-footer-group";
    const metricLbl = document.createElement("span");
    metricLbl.className = "mw-lb-footer-label";
    metricLbl.textContent = "Rank by";
    const metricSeg = document.createElement("div");
    metricSeg.className = "mw-hub-seg";
    metricSeg.setAttribute("role", "group");
    metricSeg.setAttribute("aria-label", "Rank merchants by");
    for (const m of [
      { k: "spend", l: "$ Spend" },
      { k: "count", l: "# Transactions" },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.id = `mw-lb-metric-${m.k}`;
      b.textContent = m.l;
      b.setAttribute("aria-pressed", state.lbMetric === m.k ? "true" : "false");
      b.addEventListener("click", () => {
        if (state.lbMetric === m.k) return;
        state.lbMetric = m.k;
        state.lbVisualValue.clear();
        stopSettleLoop();
        const metricBtns =
          typeof metricSeg.querySelectorAll === "function"
            ? Array.from(metricSeg.querySelectorAll("button"))
            : Array.from(metricSeg.children || []);
        metricBtns.forEach((btn) => {
          btn.setAttribute("aria-pressed", btn.id === `mw-lb-metric-${m.k}` ? "true" : "false");
        });
        const instantNow = state.lbPlaying || prefersReducedMotion();
        paintLeaderboardFrame({ instant: instantNow });
        // Nudge a short settle transition if paused so bars visibly glide into their new order
        if (!instantNow) {
          let steps = 0;
          const settle = () => {
            steps += 1;
            paintLeaderboardFrame({ instant: steps >= 18 });
            if (steps < 18 && !state.lbPlaying) {
              lbSettleRafId = requestAnimationFrame(settle);
            } else {
              lbSettleRafId = null;
            }
          };
          lbSettleRafId = requestAnimationFrame(settle);
        }
      });
      metricSeg.appendChild(b);
    }
    metricGroup.append(metricLbl, metricSeg);

    const winGroup = document.createElement("div");
    winGroup.className = "mw-lb-footer-group";
    const winSeg = document.createElement("div");
    winSeg.className = "mw-hub-seg";
    winSeg.setAttribute("role", "group");
    winSeg.setAttribute("aria-label", "Aggregation window");
    for (const w of [
      { k: "cumulative", l: "Cumulative" },
      { k: "rolling", l: "Rolling" },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = w.l;
      b.setAttribute("aria-pressed", state.lbWindowMode === w.k ? "true" : "false");
      b.addEventListener("click", () => {
        if (state.lbWindowMode === w.k) return;
        state.lbWindowMode = w.k;
        rebuildLeaderboardData({ preserveProgress: true });
        renderPageContents();
      });
      winSeg.appendChild(b);
    }
    winGroup.appendChild(winSeg);

    footer.append(metricGroup, winGroup);
    card.appendChild(footer);
    return card;
  }

  // --- Full Page Render ---

  function renderPageContents() {
    const page = document.getElementById(PAGE_ID);
    if (!page) return;
    state.dark = detectDarkTheme();
    page.setAttribute("data-theme", state.dark ? "dark" : "light");

    const sections = [];

    // 0. Unified same-viewport Milkweed page navigation strip
    const pageNav = document.createElement("nav");
    pageNav.className = "mw-pagenav";
    pageNav.setAttribute("aria-label", "Milkweed pages");
    for (const item of [
      { label: "Reconcile", href: "/transactions/retail-sync", active: false },
      { label: "Map", href: "/transactions?view=milkweed-map", active: false },
      { label: "Analytics", href: "/transactions?view=milkweed", active: true },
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
    sections.push(pageNav);

    // 1. Header with Mode Tabs + Shared Range/Category/Shortcuts
    const header = document.createElement("header");
    header.className = "mw-hub-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "mw-hub-title-wrap";
    const h1 = document.createElement("h1");
    h1.className = "mw-hub-h1";
    h1.textContent = "Milkweed";

    const tablist = document.createElement("div");
    tablist.className = "mw-hub-tablist";
    tablist.setAttribute("role", "tablist");
    const tabDefs = [
      { k: "vendors", l: "Vendors", panel: "mw-vendors-card" },
      { k: "leaderboard", l: "Leaderboard", panel: "mw-leaderboard-card" },
    ];
    for (let ti = 0; ti < tabDefs.length; ti++) {
      const t = tabDefs[ti];
      const tb = document.createElement("button");
      tb.type = "button";
      tb.id = `mw-hub-tab-${t.k}`;
      tb.className = "mw-hub-tab";
      tb.setAttribute("role", "tab");
      tb.setAttribute("aria-selected", state.activeTab === t.k ? "true" : "false");
      tb.setAttribute("aria-controls", t.panel);
      tb.textContent = t.l;
      tb.addEventListener("click", () => {
        if (state.activeTab === t.k) return;
        stopLeaderboardLoop();
        state.activeTab = t.k;
        renderPageContents();
      });
      tb.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        const nextIdx = (ti + (e.key === "ArrowRight" ? 1 : tabDefs.length - 1)) % tabDefs.length;
        stopLeaderboardLoop();
        state.activeTab = tabDefs[nextIdx].k;
        renderPageContents();
        document.getElementById(`mw-hub-tab-${tabDefs[nextIdx].k}`)?.focus?.();
      });
      tablist.appendChild(tb);
    }
    titleWrap.append(h1, tablist);

    const toolbar = document.createElement("div");
    toolbar.className = "mw-hub-toolbar";

    const rangeSel = document.createElement("select");
    rangeSel.id = "mw-hub-range";
    rangeSel.className = "mw-hub-select";
    rangeSel.setAttribute("aria-label", "Date range");
    for (const opt of [
      { v: "30", l: "30 days" },
      { v: "90", l: "90 days" },
      { v: "180", l: "6 months" },
      { v: "365", l: "1 year" },
      { v: "1095", l: "3 years" },
      { v: "1825", l: "5 years" },
    ]) {
      const o = document.createElement("option");
      o.value = opt.v;
      o.textContent = opt.l;
      if (String(state.daysBack) === opt.v) o.selected = true;
      rangeSel.appendChild(o);
    }
    rangeSel.value = String(state.daysBack);
    rangeSel.addEventListener("change", () => {
      state.daysBack = Number.parseInt(rangeSel.value, 10) || 365;
      loadTransactions({ forceRefresh: false });
    });

    const catTotals = new Map();
    for (const t of state.transactions) {
      if (t.isTransfer || t.amount >= 0) continue;
      catTotals.set(t.category, (catTotals.get(t.category) || 0) + t.spend);
    }
    const catSel = document.createElement("select");
    catSel.id = "mw-hub-category";
    catSel.className = "mw-hub-select";
    catSel.setAttribute("aria-label", "Category");
    const allCat = document.createElement("option");
    allCat.value = "";
    allCat.textContent = "All categories";
    catSel.appendChild(allCat);
    for (const [catName] of Array.from(catTotals.entries()).sort((a, b) => b[1] - a[1])) {
      const o = document.createElement("option");
      o.value = catName;
      o.textContent = catName;
      if (state.categoryFilter === catName) o.selected = true;
      catSel.appendChild(o);
    }
    catSel.value = state.categoryFilter;
    catSel.addEventListener("change", () => {
      state.categoryFilter = catSel.value;
      rebuildLeaderboardData({ preserveProgress: false });
      renderPageContents();
    });

    const mapLink = document.createElement("a");
    mapLink.className = "mw-hub-btn";
    mapLink.setAttribute("href", "/transactions?view=milkweed-map");
    mapLink.textContent = "Map";
    mapLink.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button !== undefined && e.button !== 0)) return;
      e.preventDefault();
      navigateSpa("/transactions?view=milkweed-map");
    });

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "mw-hub-btn";
    refreshBtn.disabled = state.loading;
    refreshBtn.textContent = "Refresh";
    refreshBtn.addEventListener("click", () => loadTransactions({ forceRefresh: true }));

    toolbar.append(rangeSel, catSel, mapLink, refreshBtn);
    header.append(titleWrap, toolbar);
    sections.push(header);

    if (state.loading) {
      const prog = document.createElement("progress");
      prog.className = "mw-hub-progress";
      sections.push(prog);
    }

    if (state.error) {
      const alertBox = document.createElement("div");
      alertBox.className = "mw-hub-alert";
      alertBox.setAttribute("role", "alert");
      const msg = document.createElement("span");
      msg.textContent = state.error;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "mw-hub-btn";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => loadTransactions({ forceRefresh: true }));
      alertBox.append(msg, retry);
      sections.push(alertBox);
    }

    if (state.activeTab === "leaderboard") {
      sections.push(buildLeaderboardCard());
    } else {
      sections.push(buildVendorsCard());
    }

    const activeEl = document.activeElement;
    const restoreFocusId = activeEl && page.contains?.(activeEl) && activeEl.id ? activeEl.id : "";
    const restoreVendorPillKey =
      !restoreFocusId && activeEl && page.contains?.(activeEl)
        ? activeEl.getAttribute?.("data-vendor-key") || ""
        : "";

    replaceChildrenSafe(page, sections);
    if (state.activeTab === "leaderboard") {
      paintLeaderboardFrame({ instant: true });
    }
    if (restoreFocusId) {
      document.getElementById(restoreFocusId)?.focus?.();
    } else if (restoreVendorPillKey) {
      const matchingPill = Array.from(page.querySelectorAll?.(".mw-ven-pill") || []).find(
        (el) => el.getAttribute?.("data-vendor-key") === restoreVendorPillKey
      );
      matchingPill?.focus?.();
    }
  }

  // --- Left Sidebar Mounting & Route Lifecycle ---

  function syncSidebarHubNavItem() {
    ensureStylesheet();
    const mapNav = document.getElementById("milkweed-sidebar-map-nav");
    const txLinks = Array.from(document.querySelectorAll?.('a[href="/transactions"]') || []).filter(
      (a) =>
        a &&
        !a.closest?.(`main, [role="dialog"], #${PAGE_ID}, #${SIDEBAR_HUB_NAV_ID}`) &&
        (typeof a.getBoundingClientRect !== "function" ||
          a.getBoundingClientRect().width === 0 ||
          a.getBoundingClientRect().left < 320)
    );
    const txLink = txLinks[0];
    if (!txLink && !mapNav) return;

    let anchor = mapNav || txLink;
    if (!mapNav && txLink) {
      const txParent = txLink.parentElement;
      const txGrandParent = txParent?.parentElement;
      if (
        txParent &&
        txGrandParent &&
        txGrandParent !== document.body &&
        !txGrandParent.querySelector?.("main") &&
        (txParent.tagName === "LI" || txParent.children?.length === 1)
      ) {
        anchor = txParent;
      }
    }
    const parent = anchor?.parentElement;
    if (!parent) return;

    let host = document.getElementById(SIDEBAR_HUB_NAV_ID);
    if (!host) {
      host = document.createElement(anchor.tagName === "LI" ? "li" : "div");
      host.id = SIDEBAR_HUB_NAV_ID;

      const link = document.createElement("a");
      link.className = "mw-hub-nav-link";
      link.setAttribute("href", HUB_ROUTE_URL);

      const iconSpan = document.createElement("span");
      iconSpan.className = "mw-hub-nav-icon";
      iconSpan.appendChild(createMilkweedNavIconSvg(18));

      const labelSpan = document.createElement("span");
      labelSpan.className = "mw-hub-nav-label";
      labelSpan.textContent = "Milkweed";

      link.append(iconSpan, labelSpan);
      link.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button !== undefined && e.button !== 0)) return;
        e.preventDefault();
        e.stopPropagation();
        if (!isOnMilkweedHubRoute()) {
          navigateSpa(HUB_ROUTE_URL);
        }
      });
      host.appendChild(link);
    }

    if (anchor.nextSibling !== host) {
      if (typeof anchor.insertAdjacentElement === "function") {
        anchor.insertAdjacentElement("afterend", host);
      } else if (typeof parent.insertBefore === "function") {
        parent.insertBefore(host, anchor.nextSibling || null);
      } else {
        parent.appendChild(host);
      }
    }

    const link = host.querySelector?.(".mw-hub-nav-link");
    if (link) {
      const dark = detectDarkTheme();
      const themeKey = dark ? "dark" : "light";
      link.style?.setProperty?.("--mw-hub-accent", dark ? "#74c69d" : "#2d6a4f");
      link.style?.setProperty?.(
        "--mw-hub-active-bg",
        dark ? "rgba(116, 198, 157, 0.16)" : "rgba(45, 106, 79, 0.12)"
      );
      if (txLink && !sampledNavStyleByTheme[themeKey]) {
        try {
          const cs = window.getComputedStyle?.(txLink);
          if (cs) {
            sampledNavStyleByTheme[themeKey] = {
              padding: cs.padding && cs.padding !== "0px" ? cs.padding : "",
              borderRadius: cs.borderRadius && cs.borderRadius !== "0px" ? cs.borderRadius : "",
              fontSize: cs.fontSize || "",
              fontWeight: cs.fontWeight || "",
              gap: cs.gap && cs.gap !== "normal" && cs.gap !== "0px" ? cs.gap : "",
              color: cs.color || "",
              minHeight: cs.minHeight && cs.minHeight !== "0px" && cs.minHeight !== "auto" ? cs.minHeight : "",
            };
          }
        } catch (_) {}
      }
      const navStyle = sampledNavStyleByTheme[themeKey];
      if (navStyle && link.style?.setProperty) {
        if (navStyle.padding) link.style.setProperty("--mw-nav-pad", navStyle.padding);
        if (navStyle.borderRadius) link.style.setProperty("--mw-nav-radius", navStyle.borderRadius);
        if (navStyle.fontSize) link.style.setProperty("--mw-nav-font-size", navStyle.fontSize);
        if (navStyle.fontWeight) link.style.setProperty("--mw-nav-font-weight", navStyle.fontWeight);
        if (navStyle.gap) link.style.setProperty("--mw-nav-gap", navStyle.gap);
        if (navStyle.color) link.style.setProperty("--mw-nav-color", navStyle.color);
        if (navStyle.minHeight) link.style.setProperty("--mw-nav-min-h", navStyle.minHeight);
      }
      if (isOnMilkweedHubRoute()) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }

    const railWidth = parent.getBoundingClientRect?.()?.width || 0;
    if (railWidth > 0 && railWidth < 102) host.setAttribute("data-mw-collapsed", "1");
    else host.removeAttribute("data-mw-collapsed");
  }

  function teardownHubPage() {
    stopLeaderboardLoop();
    document.documentElement?.removeAttribute?.("data-milkweed-hub-route");
    document.querySelectorAll?.(`[${HIDDEN_NATIVE_ATTR}="1"]`)?.forEach((el) => {
      el.removeAttribute?.(HIDDEN_NATIVE_ATTR);
    });
    const existing = document.getElementById(PAGE_ID);
    if (existing) {
      existing.remove?.();
      state.loaded = false;
      state.lbRowNodes.clear();
      if (chartResizeObserver) {
        chartResizeObserver.disconnect();
        chartResizeObserver = null;
      }
    }
    if (state.savedDocTitle && typeof document.title === "string") {
      if (document.title === "Milkweed | Monarch") {
        document.title = state.savedDocTitle;
      }
      state.savedDocTitle = "";
    }
  }

  function syncHubPage() {
    if (!isOnMilkweedHubRoute()) {
      teardownHubPage();
      return;
    }

    ensureStylesheet();
    document.documentElement?.setAttribute?.("data-milkweed-hub-route", "1");

    if (typeof document.title === "string" && document.title !== "Milkweed | Monarch") {
      if (document.title !== "Map | Monarch") {
        state.savedDocTitle = document.title;
      } else if (!state.savedDocTitle) {
        state.savedDocTitle = "Transactions | Monarch";
      }
      document.title = "Milkweed | Monarch";
    }

    const host = document.querySelector?.("main") || document.body;
    if (!host) return;

    for (const child of host.children || []) {
      if (!child || child.id === PAGE_ID || child.id === "milkweed-transaction-map-page") continue;
      if (child.getAttribute?.(HIDDEN_NATIVE_ATTR) !== "1") {
        child.setAttribute(HIDDEN_NATIVE_ATTR, "1");
      }
    }

    let page = document.getElementById(PAGE_ID);
    const isFirstMount = !page;
    if (!page) {
      page = document.createElement("div");
      page.id = PAGE_ID;
      host.appendChild(page);
      if (typeof ResizeObserver === "function" && !chartResizeObserver) {
        chartResizeObserver = new ResizeObserver(() => {
          if (state.activeTab !== "vendors" || !isOnMilkweedHubRoute()) return;
          const w = Math.max(540, Math.min(1100, Math.round((page.clientWidth || 940) - 80)));
          if (Math.abs(w - lastChartWidth) > 28) {
            lastChartWidth = w;
            renderPageContents();
          }
        });
        chartResizeObserver.observe(page);
      }
    } else if (page.parentElement !== host) {
      host.appendChild(page);
    }

    if (isFirstMount) {
      renderPageContents();
    }
    if (!state.loaded && !state.loading) {
      loadTransactions({ forceRefresh: false });
    }
  }

  function isInsideOwnUi(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(el.closest(`#${PAGE_ID}`) || el.closest(`#${SIDEBAR_HUB_NAV_ID}`));
  }

  let syncPending = false;
  function scheduleSync() {
    if (syncPending) return;
    syncPending = true;
    requestAnimationFrame(() => {
      syncPending = false;
      syncSidebarHubNavItem();
      syncHubPage();
    });
  }

  window.addEventListener("milkweed:location-change", () => scheduleSync());
  window.addEventListener("popstate", () => scheduleSync());

  if (typeof MutationObserver === "function") {
    const isOwnOnly = (m) => {
      if (isInsideOwnUi(m.target)) return true;
      if (m.type === "childList") {
        const nodes = [...Array.from(m.addedNodes || []), ...Array.from(m.removedNodes || [])];
        if (nodes.length > 0 && nodes.every(isInsideOwnUi)) return true;
      }
      return false;
    };
    const obs = new MutationObserver((mutations) => {
      if (mutations.length > 0 && mutations.every(isOwnOnly)) return;
      scheduleSync();
    });
    if (document.body) {
      obs.observe(document.body, { childList: true, subtree: true });
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        if (document.body) obs.observe(document.body, { childList: true, subtree: true });
      });
    }

    if (document.documentElement) {
      const themeObs = new MutationObserver(() => {
        const nextDark = detectDarkTheme();
        if (nextDark !== state.dark) {
          state.dark = nextDark;
          rebuildLeaderboardData({ preserveProgress: true });
          if (isOnMilkweedHubRoute()) renderPageContents();
        }
      });
      themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    }
  }

  scheduleSync();
})();
