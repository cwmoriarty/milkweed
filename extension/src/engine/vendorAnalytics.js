/**
 * Pure analytics helpers for Milkweed's in-Monarch Vendors Over Time graph
 * and Animated Merchant Leaderboard race.
 */

export const VENDOR_PALETTE = Object.freeze([
  "#74c69d", // milkweed green
  "#e07a5f", // terracotta
  "#d4a359", // brass ochre
  "#7ba6c2", // slate steel
  "#b5838d", // vintage rose
  "#a3b18a", // sage olive
  "#c98a5b", // burnt sienna
  "#8fa8c8", // denim slate
  "#d69f7e", // sandstone
  "#6b9080", // verdigris
  "#bc6c64", // rust crimson
  "#c4b28a", // parchment gold
]);

export const VENDOR_PALETTE_LIGHT = Object.freeze([
  "#2d6a4f", // milkweed light-mode green
  "#b84a27", // terracotta ink
  "#9c6b27", // antique brass
  "#2c5d7c", // prussian blue
  "#844052", // burgundy
  "#5a7247", // moss olive
  "#a0522d", // sienna
  "#48607e", // slate indigo
  "#9a5b32", // copper
  "#38665c", // pine teal
  "#8f3b3b", // brick red
  "#7c6a3e", // raw umber
]);

const TRANSFER_CATEGORY_RE =
  /\b(?:transfers?|credit card payments?|loan payments?|debt payments?|paychecks?|income|interest|dividends?|investments?|brokerage|401k|ira|internal|balance adjustments?|bank fees?)\b/i;

const TRANSFER_MERCHANT_RE =
  /\b(?:wire transfer|direct dep|payroll|plan contribution|money market|index fund|fidelity|vanguard|schwab|401k|roth ira|chase credit crd|amex epayment|citi card online|capital one mobile pmt|discover e-payment|(?:chase|amex|citi|capital one|discover|wells fargo|bofa|bank of america|us bank|barclays|synchrony|ally|marcus|goldman)\b.*(?:autopay|online payment|ach\b))\b/i;

const BANK_FEE_MERCHANT_RE =
  /^(?:fee|fees|bank fee|atm fee|service fee|monthly fee|maintenance fee|overdraft fee|late fee|foreign transaction fee|finance charge|interest charge|annual fee|wire fee|nsf fee|returned item fee)$|\b(?:bank fee|annual fee|membership fee|late fee|service fee|monthly fee|wire fee|nsf fee|returned item fee|foreign transaction fee|overdraft fee|atm fee|finance charge|interest charge|monthly maintenance fee)\b/i;

export function normalizeVendorKey(name) {
  return String(name || "Unknown")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function isTransferTransaction(tx) {
  if (typeof tx?.isTransfer === "boolean") return tx.isTransfer;
  const groupType = String(tx?.category?.group?.type || "").trim().toLowerCase();
  if (groupType === "transfer" || groupType === "income") return true;
  const cat = String(tx?.category?.name || tx?.category || "").trim();
  const merch = String(tx?.merchant?.name || tx?.merchant || tx?.plaidName || "").trim();
  const plaid = String(tx?.plaidName || "").trim();
  return (
    TRANSFER_CATEGORY_RE.test(cat) ||
    TRANSFER_MERCHANT_RE.test(`${merch} ${plaid}`) ||
    BANK_FEE_MERCHANT_RE.test(merch) ||
    BANK_FEE_MERCHANT_RE.test(plaid)
  );
}

export function normalizeAnalyticsTransactions(rawRows) {
  const out = [];
  for (const r of rawRows || []) {
    if (!r || r.pending) continue;
    const date = String(r.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const amount = Number(r.amount || 0);
    const merchant = String(r.merchant?.name || r.merchant || r.plaidName || "Unknown").trim() || "Unknown";
    const category = String(r.category?.name || r.category || "Uncategorized").trim() || "Uncategorized";
    const isTransfer = isTransferTransaction(r);
    out.push({
      id: String(r.id || ""),
      date,
      amount,
      spend: amount < 0 ? Math.abs(amount) : 0,
      merchant,
      merchantKey: normalizeVendorKey(merchant),
      category,
      isTransfer,
    });
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

function parseIsoUtc(iso) {
  const [y, m, d] = String(iso || "").split("-").map((n) => Number.parseInt(n, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  return new Date(Date.UTC(y, m - 1, d));
}

function formatUtcIso(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatBucketLabel(iso, granularity, multiYear) {
  const d = parseIsoUtc(iso);
  if (!d) return iso;
  const mon = SHORT_MONTHS[d.getUTCMonth()];
  const yr = String(d.getUTCFullYear()).slice(-2);
  if (granularity === "month") {
    return multiYear ? `${mon} '${yr}` : mon;
  }
  return multiYear ? `${mon} ${d.getUTCDate()} '${yr}` : `${mon} ${d.getUTCDate()}`;
}

function bucketStartForDate(iso, granularity) {
  const d = parseIsoUtc(iso);
  if (!d) return iso;
  if (granularity === "month") {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
  }
  if (granularity === "week") {
    // Monday-aligned week start
    const day = d.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    d.setUTCDate(d.getUTCDate() + diff);
    return formatUtcIso(d);
  }
  return formatUtcIso(d);
}

function formatLocalIsoToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function generateBucketSequence(startDate, endDate, granularity) {
  const s = parseIsoUtc(bucketStartForDate(startDate, granularity));
  const e = parseIsoUtc(endDate);
  if (!s || !e || s > e) return [];
  const multiYear = s.getUTCFullYear() !== e.getUTCFullYear();
  const buckets = [];
  const cur = new Date(s.getTime());
  let guard = 0;
  while (cur <= e && guard < 10_000) {
    guard += 1;
    const key = formatUtcIso(cur);
    buckets.push({
      key,
      label: formatBucketLabel(key, granularity, multiYear),
      totalCount: 0,
      totalSpend: 0,
    });
    if (granularity === "month") {
      cur.setUTCMonth(cur.getUTCMonth() + 1, 1);
    } else if (granularity === "week") {
      cur.setUTCDate(cur.getUTCDate() + 7);
    } else {
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
  }
  return buckets;
}

/**
 * Build X=time, Y=# of transactions series for the top N vendors over time.
 */
export function buildVendorTimelineSeries(
  transactions,
  {
    startDate = "",
    endDate = "",
    bucketMode = "auto",
    topN = 8,
    categoryFilter = "",
    includeTransfers = false,
    dark = true,
  } = {}
) {
  const rows = (transactions || [])
    .filter((t) => {
      if (!t || !t.date) return false;
      if (!includeTransfers && t.isTransfer) return false;
      if (t.amount >= 0) return false; // Spending transactions
      if (categoryFilter && t.category !== categoryFilter) return false;
      return true;
    })
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const rawStart = startDate === "2000-01-01" && rows[0]?.date ? rows[0].date : startDate;
  const minDate = rawStart || rows[0]?.date || formatLocalIsoToday();
  const maxDate = endDate || rows[rows.length - 1]?.date || formatLocalIsoToday();
  const sDt = parseIsoUtc(minDate);
  const eDt = parseIsoUtc(maxDate);
  const spanDays = sDt && eDt ? Math.max(1, Math.round((eDt - sDt) / 86_400_000)) : 90;

  let granularity = bucketMode;
  if (!["day", "week", "month"].includes(granularity)) {
    granularity = spanDays <= 45 ? "day" : spanDays <= 210 ? "week" : "month";
  } else if (granularity === "day" && spanDays > 2000) {
    granularity = "week";
  }

  const buckets = generateBucketSequence(minDate, maxDate, granularity);
  const bucketIdx = new Map(buckets.map((b, i) => [b.key, i]));

  // Aggregate vendor totals and per-bucket arrays
  const vendorAgg = new Map();
  let inWindowCount = 0;
  for (const t of rows) {
    if (t.date < minDate || t.date > maxDate) continue;
    const bKey = bucketStartForDate(t.date, granularity);
    const bi = bucketIdx.get(bKey);
    if (bi === undefined) continue;
    inWindowCount += 1;
    const vKey = t.merchantKey || normalizeVendorKey(t.merchant);
    let rec = vendorAgg.get(vKey);
    if (!rec) {
      rec = {
        key: vKey,
        name: t.merchant,
        totalCount: 0,
        totalSpend: 0,
        counts: new Array(buckets.length).fill(0),
        spends: new Array(buckets.length).fill(0),
      };
      vendorAgg.set(vKey, rec);
    }
    rec.totalCount += 1;
    rec.totalSpend += t.spend;
    rec.counts[bi] += 1;
    rec.spends[bi] += t.spend;
    buckets[bi].totalCount += 1;
    buckets[bi].totalSpend += t.spend;
  }

  const palette = dark ? VENDOR_PALETTE : VENDOR_PALETTE_LIGHT;
  const topVendors = Array.from(vendorAgg.values())
    .sort((a, b) => b.totalCount - a.totalCount || b.totalSpend - a.totalSpend)
    .slice(0, Math.max(1, Math.min(16, Number(topN) || 8)))
    .map((v, idx) => {
      const cumulativeCounts = [];
      const cumulativeSpends = [];
      let cAcc = 0;
      let sAcc = 0;
      for (let i = 0; i < buckets.length; i++) {
        cAcc += v.counts[i];
        sAcc += v.spends[i];
        cumulativeCounts.push(cAcc);
        cumulativeSpends.push(Number(sAcc.toFixed(2)));
      }
      return {
        ...v,
        totalSpend: Number(v.totalSpend.toFixed(2)),
        color: palette[idx % palette.length],
        cumulativeCounts,
        cumulativeSpends,
      };
    });

  let maxCount = 0;
  let maxCumulativeCount = 0;
  for (const v of topVendors) {
    for (const c of v.counts) if (c > maxCount) maxCount = c;
    const lastCum = v.cumulativeCounts[v.cumulativeCounts.length - 1] || 0;
    if (lastCum > maxCumulativeCount) maxCumulativeCount = lastCum;
  }

  return {
    granularity,
    startDate: minDate,
    endDate: maxDate,
    buckets,
    vendors: topVendors,
    maxCount: Math.max(1, maxCount),
    maxCumulativeCount: Math.max(1, maxCumulativeCount),
    totalTransactions: inWindowCount,
  };
}

/**
 * Build chronological keyframe snapshots for the Animated Merchant Leaderboard race.
 */
export function buildMerchantLeaderboardFrames(
  transactions,
  {
    startDate = "",
    endDate = "",
    windowMode = "cumulative", // "cumulative" | "rolling"
    categoryFilter = "",
    includeTransfers = false,
    dark = true,
  } = {}
) {
  const rows = (transactions || [])
    .filter((t) => {
      if (!t || !t.date) return false;
      if (!includeTransfers && t.isTransfer) return false;
      if (t.amount >= 0) return false;
      if (categoryFilter && t.category !== categoryFilter) return false;
      return true;
    })
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  if (rows.length === 0) {
    return { frames: [], merchants: {}, startDate, endDate, windowMode };
  }

  const effectiveStart =
    startDate && startDate !== "2000-01-01"
      ? startDate
      : rows[0].date;
  const minDate = effectiveStart;
  const maxDate = endDate || rows[rows.length - 1].date;
  const sDt = parseIsoUtc(minDate);
  const eDt = parseIsoUtc(maxDate);
  if (!sDt || !eDt || sDt > eDt) {
    return { frames: [], merchants: {}, startDate: minDate, endDate: maxDate, windowMode };
  }
  const spanDays = Math.max(1, Math.round((eDt - sDt) / 86_400_000));

  // Choose keyframe step to produce ~20..60 crisp frames across any timeframe (including 10Y / All time)
  const stepDays = Math.max(
    spanDays <= 45 ? 2 : spanDays <= 180 ? 7 : spanDays <= 540 ? 14 : 30,
    Math.ceil(spanDays / 60)
  );
  const rollingDays = spanDays <= 60 ? 14 : spanDays <= 240 ? 30 : 90;
  const multiYear = sDt.getUTCFullYear() !== eDt.getUTCFullYear();

  // Assign deterministic colors ranked by overall in-window spend so colors stay stable during the race
  const overall = new Map();
  for (const t of rows) {
    if (t.date < minDate || t.date > maxDate) continue;
    const k = t.merchantKey || normalizeVendorKey(t.merchant);
    const cur = overall.get(k) || { key: k, name: t.merchant, spend: 0, count: 0 };
    cur.spend += t.spend;
    cur.count += 1;
    overall.set(k, cur);
  }
  const palette = dark ? VENDOR_PALETTE : VENDOR_PALETTE_LIGHT;
  const merchants = {};
  Array.from(overall.values())
    .sort((a, b) => b.spend - a.spend || b.count - a.count)
    .forEach((m, idx) => {
      merchants[m.key] = {
        key: m.key,
        name: m.name,
        color: palette[idx % palette.length],
      };
    });

  // Build keyframe cutoff dates
  const cutoffs = [];
  const cur = new Date(sDt.getTime());
  let guard = 0;
  while (cur < eDt && guard < 180) {
    guard += 1;
    cur.setUTCDate(cur.getUTCDate() + stepDays);
    if (cur < eDt) cutoffs.push(formatUtcIso(cur));
  }
  cutoffs.push(formatUtcIso(eDt));

  // Ensure chronological order so a monotonic two-pointer window builds all frames in O(rows + frames * merchants)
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
    const windowStartIso =
      windowMode === "rolling"
        ? formatUtcIso(new Date(cutoffDt.getTime() - Math.max(0, rollingDays - 1) * 86_400_000))
        : minDate;

    while (rightIdx < rows.length && rows[rightIdx].date <= cutoffIso) {
      const t = rows[rightIdx];
      if (t.date >= minDate) {
        const k = t.merchantKey || normalizeVendorKey(t.merchant);
        const rec = runningTotals.get(k) || { spend: 0, count: 0 };
        rec.spend += t.spend;
        rec.count += 1;
        runningTotals.set(k, rec);
        runningSpend += t.spend;
        runningCount += 1;
      }
      rightIdx += 1;
    }

    if (windowMode === "rolling") {
      while (leftIdx < rightIdx && rows[leftIdx].date < windowStartIso) {
        const t = rows[leftIdx];
        if (t.date >= minDate) {
          const k = t.merchantKey || normalizeVendorKey(t.merchant);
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
        totals[k] = { spend: Number(rec.spend.toFixed(2)), count: rec.count };
      }
    }

    frames.push({
      index: fi,
      date: cutoffIso,
      label: formatBucketLabel(cutoffIso, stepDays >= 28 ? "month" : "day", multiYear),
      totalSpend: Number(runningSpend.toFixed(2)),
      totalCount: runningCount,
      totals,
    });
  }

  return { frames, merchants, startDate: minDate, endDate: maxDate, windowMode, rollingDays };
}

/**
 * Interpolate merchant values and descending ranks at any fractional frame position `t`
 * so bars grow smoothly and overtake each other cleanly during playback.
 */
export function interpolateLeaderboardAt(leaderboardData, floatIndex, { metric = "spend", topN = 10 } = {}) {
  const frames = leaderboardData?.frames || [];
  const merchants = leaderboardData?.merchants || {};
  if (frames.length === 0) {
    return { date: "", label: "", totalSpend: 0, totalCount: 0, maxValue: 1, rows: [] };
  }

  const clamped = Math.max(0, Math.min(frames.length - 1, Number(floatIndex) || 0));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(frames.length - 1, i0 + 1);
  const frac = clamped - i0;
  const f0 = frames[i0];
  const f1 = frames[i1];

  const allKeys = new Set([...Object.keys(f0.totals || {}), ...Object.keys(f1.totals || {})]);
  const scored = [];
  for (const key of allKeys) {
    const a = f0.totals[key] || { spend: 0, count: 0 };
    const b = f1.totals[key] || { spend: 0, count: 0 };
    const spend = a.spend + (b.spend - a.spend) * frac;
    const count = a.count + (b.count - a.count) * frac;
    const value = metric === "count" ? count : spend;
    if (value <= 0.001) continue;
    const meta = merchants[key] || { key, name: key, color: VENDOR_PALETTE[0] };
    scored.push({
      key,
      name: meta.name,
      color: meta.color,
      spend,
      count,
      value,
    });
  }

  scored.sort((a, b) => b.value - a.value || b.spend - a.spend || a.name.localeCompare(b.name));
  const top = scored.slice(0, Math.max(1, Math.min(20, Number(topN) || 10))).map((item, rank) => ({
    ...item,
    rank,
  }));

  const maxValue = top.length > 0 ? Math.max(1, top[0].value) : 1;
  const activeFrame = frac >= 0.5 ? f1 : f0;
  return {
    date: activeFrame.date,
    label: activeFrame.label,
    totalSpend: f0.totalSpend + (f1.totalSpend - f0.totalSpend) * frac,
    totalCount: Math.round(f0.totalCount + (f1.totalCount - f0.totalCount) * frac),
    maxValue,
    rows: top,
  };
}
