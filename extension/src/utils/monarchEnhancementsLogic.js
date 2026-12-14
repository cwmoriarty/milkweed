/**
 * Pure date, aggregation, formatting, and preset helpers for Milkweed's
 * Monarch Money web app enhancements (Dashboard "Earning" comparison chart
 * and Accounts 2Y/3Y/5Y/10Y timeframe presets).
 */

export const CHART_MODES = Object.freeze({
  SPENDING: "spending",
  EARNING: "earning",
  EARNING_VS_SPENDING: "earningVsSpending",
});

export const COMPARE_RANGES = Object.freeze({
  THIS_WEEK_VS_LAST_WEEK: "This week vs. last week",
  THIS_MONTH_VS_LAST_MONTH: "This month vs. last month",
  THIS_MONTH_VS_LAST_YEAR: "This month vs. last year",
  THIS_MONTH_VS_AVERAGE_MONTH: "This month vs. average month",
  THIS_YEAR_VS_LAST_YEAR: "This year vs. last year",
  PAST_1_YEAR_VS_PRIOR_YEAR: "Past 1 year vs. prior year",
  PAST_3_YEARS_VS_PRIOR_3_YEARS: "Past 3 years vs. prior 3 years",
  PAST_5_YEARS_VS_PRIOR_5_YEARS: "Past 5 years vs. prior 5 years",
});

export const COMPARE_OPTIONS = Object.freeze([
  COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK,
  COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH,
  COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR,
  COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH,
  COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR,
  COMPARE_RANGES.PAST_1_YEAR_VS_PRIOR_YEAR,
  COMPARE_RANGES.PAST_3_YEARS_VS_PRIOR_3_YEARS,
  COMPARE_RANGES.PAST_5_YEARS_VS_PRIOR_5_YEARS,
]);

export const COMPARE_META = Object.freeze({
  [COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK]: {
    currentPeriodLegend: "This week",
    previousPeriodLegend: "Last week",
    tooltipCurrentPeriodLabel: "This week",
    tooltipPreviousPeriodLabel: "Last week",
    headerSuffix: "this week",
    rollingYears: 0,
  },
  [COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH]: {
    currentPeriodLegend: "This month",
    previousPeriodLegend: "Last month",
    tooltipCurrentPeriodLabel: "This month",
    tooltipPreviousPeriodLabel: "Last month",
    headerSuffix: "this month",
    rollingYears: 0,
  },
  [COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR]: {
    currentPeriodLegend: "This month",
    previousPeriodLegend: "This month last year",
    tooltipCurrentPeriodLabel: "This month",
    tooltipPreviousPeriodLabel: "This month last year",
    headerSuffix: "this month",
    rollingYears: 0,
  },
  [COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH]: {
    currentPeriodLegend: "This month",
    previousPeriodLegend: "Average month (last 12 months)",
    tooltipCurrentPeriodLabel: "This month",
    tooltipPreviousPeriodLabel: "Average month (last 12 months)",
    headerSuffix: "this month",
    rollingYears: 0,
  },
  [COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR]: {
    currentPeriodLegend: "This year",
    previousPeriodLegend: "Last year",
    tooltipCurrentPeriodLabel: "This year",
    tooltipPreviousPeriodLabel: "Last year",
    headerSuffix: "this year",
    rollingYears: 0,
  },
  [COMPARE_RANGES.PAST_1_YEAR_VS_PRIOR_YEAR]: {
    currentPeriodLegend: "Past 1 year",
    previousPeriodLegend: "Prior 1 year",
    tooltipCurrentPeriodLabel: "Past 1 year",
    tooltipPreviousPeriodLabel: "Prior 1 year",
    headerSuffix: "past 1 year",
    rollingYears: 1,
  },
  [COMPARE_RANGES.PAST_3_YEARS_VS_PRIOR_3_YEARS]: {
    currentPeriodLegend: "Past 3 years",
    previousPeriodLegend: "Prior 3 years",
    tooltipCurrentPeriodLabel: "Past 3 years",
    tooltipPreviousPeriodLabel: "Prior 3 years",
    headerSuffix: "past 3 years",
    rollingYears: 3,
  },
  [COMPARE_RANGES.PAST_5_YEARS_VS_PRIOR_5_YEARS]: {
    currentPeriodLegend: "Past 5 years",
    previousPeriodLegend: "Prior 5 years",
    tooltipCurrentPeriodLabel: "Past 5 years",
    tooltipPreviousPeriodLabel: "Prior 5 years",
    headerSuffix: "past 5 years",
    rollingYears: 5,
  },
});

export const EXTENDED_ACCOUNTS_PRESETS = Object.freeze([
  { display: "2Y", longDisplay: "2 years", longDisplaySingular: "2 year", breakdownDisplay: "Past 2 Years", years: 2 },
  { display: "3Y", longDisplay: "3 years", longDisplaySingular: "3 year", breakdownDisplay: "Past 3 Years", years: 3 },
  { display: "5Y", longDisplay: "5 years", longDisplaySingular: "5 year", breakdownDisplay: "Past 5 Years", years: 5 },
  { display: "10Y", longDisplay: "10 years", longDisplaySingular: "10 year", breakdownDisplay: "Past 10 Years", years: 10 },
]);

export const EXTENDED_ACCOUNTS_DISPLAY_SET = new Set(
  EXTENDED_ACCOUNTS_PRESETS.map((p) => p.display)
);

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SHORT_WEEKDAYS_ISO = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function normalizeCompareRange(value) {
  if (typeof value === "string" && COMPARE_OPTIONS.includes(value)) {
    return value;
  }
  return COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH;
}

export function inferCompareRangeFromSpendingText(headerDescText = "", legendText = "") {
  const desc = String(headerDescText || "").toLowerCase();
  const leg = String(legendText || "").toLowerCase();
  if (leg.includes("average month")) return COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH;
  if (leg.includes("this month last year")) return COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR;
  if (leg.includes("last week") || desc.includes("this week")) return COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK;
  if (leg.includes("this year") || desc.includes("this year")) return COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR;
  if (leg.includes("last month") || desc.includes("this month")) return COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH;
  return null;
}

/**
 * Parse "YYYY-MM-DD" into { year, month (1..12), day (1..31) } without UTC timezone drift.
 */
export function parseIsoParts(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || "").trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

export function formatIsoParts({ year, month, day }) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function localTodayIso(now = new Date()) {
  return formatIsoParts({
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
  });
}

export function addDaysIso(isoDate, deltaDays) {
  const p = parseIsoParts(isoDate);
  if (!p) return "";
  const dt = new Date(Date.UTC(p.year, p.month - 1, p.day + deltaDays));
  return formatIsoParts({
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  });
}

export function addMonthsClamped(isoDate, deltaMonths) {
  const p = parseIsoParts(isoDate);
  if (!p) return "";
  const totalMonths = p.year * 12 + (p.month - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const maxDay = daysInMonth(targetYear, targetMonth);
  return formatIsoParts({
    year: targetYear,
    month: targetMonth,
    day: Math.min(p.day, maxDay),
  });
}

/**
 * ISO week start (Monday), matching Luxon's default `DateTime.startOf("week")`.
 */
export function startOfIsoWeek(isoDate) {
  const p = parseIsoParts(isoDate);
  if (!p) return "";
  const dt = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const jsDay = dt.getUTCDay(); // 0=Sun..6=Sat
  const isoOffset = jsDay === 0 ? 6 : jsDay - 1; // 0=Mon..6=Sun
  return addDaysIso(isoDate, -isoOffset);
}

export function startOfUnitIso(isoDate, unit) {
  const p = parseIsoParts(isoDate);
  if (!p) return "";
  if (unit === "week") return startOfIsoWeek(isoDate);
  if (unit === "month") return formatIsoParts({ year: p.year, month: p.month, day: 1 });
  if (unit === "year") return formatIsoParts({ year: p.year, month: 1, day: 1 });
  return isoDate;
}

export function endOfUnitIso(isoDate, unit) {
  const p = parseIsoParts(isoDate);
  if (!p) return "";
  if (unit === "month") {
    return formatIsoParts({ year: p.year, month: p.month, day: daysInMonth(p.year, p.month) });
  }
  if (unit === "year") {
    return formatIsoParts({ year: p.year, month: 12, day: 31 });
  }
  if (unit === "week") {
    return addDaysIso(startOfIsoWeek(isoDate), 6);
  }
  return isoDate;
}

/**
 * Matches Monarch's `Ile` date window calculation for all 5 native comparison modes,
 * plus 1-year, 3-year, and 5-year rolling multi-year comparison windows.
 */
export function computeCompareQueryWindows(todayIso, rawRange) {
  const range = normalizeCompareRange(rawRange);
  const rollingYears = COMPARE_META[range]?.rollingYears || 0;

  if (rollingYears > 0) {
    const pivotEnd = addMonthsClamped(todayIso, -12 * rollingYears);
    const priorPivot = addMonthsClamped(todayIso, -24 * rollingYears);
    return {
      range,
      current: {
        startDate: addDaysIso(pivotEnd, 1),
        endDate: todayIso,
      },
      previousYear: {
        startDate: addDaysIso(priorPivot, 1),
        endDate: pivotEnd,
      },
      averageMonth: null,
    };
  }

  let currentStart;
  if (range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK) {
    currentStart = startOfIsoWeek(addDaysIso(todayIso, -7));
  } else if (range === COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH) {
    currentStart = startOfUnitIso(addMonthsClamped(todayIso, -1), "month");
  } else if (range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR) {
    currentStart = startOfUnitIso(todayIso, "year");
  } else {
    currentStart = startOfUnitIso(todayIso, "month");
  }

  const oneYearAgo = addMonthsClamped(todayIso, -12);
  const prevUnit = range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR ? "year" : "month";
  const needsPreviousYear =
    range === COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR ||
    range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR;
  const needsAverageMonth = range === COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH;

  return {
    range,
    current: {
      startDate: currentStart,
      endDate: todayIso,
    },
    previousYear: needsPreviousYear
      ? {
          startDate: startOfUnitIso(oneYearAgo, prevUnit),
          endDate: endOfUnitIso(oneYearAgo, prevUnit),
        }
      : null,
    averageMonth: needsAverageMonth
      ? {
          startDate: startOfUnitIso(addMonthsClamped(todayIso, -12), "month"),
          endDate: endOfUnitIso(addMonthsClamped(todayIso, -1), "month"),
        }
      : null,
  };
}

/**
 * Splits a multi-year `[startDate, endDate]` ISO range into `<= maxChunkDays` sub-windows
 * so daily `aggregates(..., fillEmptyValues: true, groupBy: ["day"])` requests stay bounded.
 */
export function splitIsoWindowIntoYearlyChunks(startDate, endDate, maxChunkDays = 365) {
  const s = parseIsoParts(startDate);
  const e = parseIsoParts(endDate);
  if (!s || !e) return [];
  const DAY_MS = 86_400_000;
  let cursorMs = Date.UTC(s.year, s.month - 1, s.day);
  const endMs = Date.UTC(e.year, e.month - 1, e.day);
  if (cursorMs > endMs) return [];

  const stepMs = Math.max(1, maxChunkDays - 1) * DAY_MS;
  const chunks = [];
  while (cursorMs <= endMs) {
    const chunkEndMs = Math.min(endMs, cursorMs + stepMs);
    const cs = new Date(cursorMs);
    const ce = new Date(chunkEndMs);
    chunks.push({
      startDate: formatIsoParts({
        year: cs.getUTCFullYear(),
        month: cs.getUTCMonth() + 1,
        day: cs.getUTCDate(),
      }),
      endDate: formatIsoParts({
        year: ce.getUTCFullYear(),
        month: ce.getUTCMonth() + 1,
        day: ce.getUTCDate(),
      }),
    });
    cursorMs = chunkEndMs + DAY_MS;
  }
  return chunks;
}

function extractDailyIncome(row) {
  const val = Number(row?.summary?.sumIncome);
  return Number.isFinite(val) ? val : 0;
}

function extractDailySpending(row) {
  const raw = Number(row?.summary?.sumExpense);
  if (!Number.isFinite(raw) || raw === 0) return 0;
  // Monarch returns sumExpense as negative for purchases (e.g. -125.40) and positive on net-refund days;
  // Monarch's native `$le` negates `sumExpense` (`-sumExpense`) so net refunds reduce cumulative spending.
  return -raw;
}

export const DEFAULT_DASHBOARD_WIDGET_PREFS = Object.freeze({
  earning: true,
  earningVsSpending: true,
});

export function normalizeDashboardWidgetPrefs(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = null;
    }
  }
  if (!obj || typeof obj !== "object") {
    return { ...DEFAULT_DASHBOARD_WIDGET_PREFS };
  }
  return {
    earning: obj.earning !== undefined ? Boolean(obj.earning) : true,
    earningVsSpending: obj.earningVsSpending !== undefined ? Boolean(obj.earningVsSpending) : true,
  };
}

function sortByDayAsc(rows) {
  return [...rows].sort((a, b) => {
    const da = String(a?.groupBy?.day || "");
    const db = String(b?.groupBy?.day || "");
    return da.localeCompare(db);
  });
}

function groupRowsByUnitStart(rows, unit) {
  const groups = new Map();
  for (const row of rows) {
    const dayIso = row?.groupBy?.day;
    if (!dayIso || !parseIsoParts(dayIso)) continue;
    const key = startOfUnitIso(dayIso, unit);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return Array.from(groups.keys())
    .sort()
    .map((k) => sortByDayAsc(groups.get(k)));
}

function toCumulativeMetricSeries(rows, extractor) {
  let running = 0;
  return sortByDayAsc(rows).map((row) => {
    const dayIso = String(row?.groupBy?.day || "");
    const parts = parseIsoParts(dayIso);
    running = Math.round((running + extractor(row)) * 100) / 100;
    return {
      dayOfMonth: parts ? parts.day : 0,
      balance: running,
      date: dayIso,
    };
  });
}

function buildAverageMonthDailyMetricRows(averageByDay, todayIso, extractor, fieldName) {
  const monthBuckets = new Map();
  for (const row of averageByDay) {
    const dayIso = row?.groupBy?.day;
    if (!dayIso || !parseIsoParts(dayIso)) continue;
    const monthKey = startOfUnitIso(dayIso, "month");
    if (!monthBuckets.has(monthKey)) monthBuckets.set(monthKey, []);
    monthBuckets.get(monthKey).push(row);
  }

  const nonZeroMonths = Array.from(monthBuckets.values()).filter((rows) => {
    const total = rows.reduce((acc, r) => acc + extractor(r), 0);
    return total !== 0;
  });

  if (nonZeroMonths.length === 0) return [];

  let maxDay = 0;
  for (const rows of nonZeroMonths) {
    for (const r of rows) {
      const p = parseIsoParts(r?.groupBy?.day);
      if (p && p.day > maxDay) maxDay = p.day;
    }
  }

  const todayParts = parseIsoParts(todayIso) || { year: 2026, month: 1, day: 1 };
  const currentMonthMax = daysInMonth(todayParts.year, todayParts.month);
  const result = [];

  for (let d = 1; d <= maxDay; d++) {
    let sum = 0;
    let count = 0;
    for (const rows of nonZeroMonths) {
      const match = rows.find((r) => parseIsoParts(r?.groupBy?.day)?.day === d);
      if (match) {
        sum += extractor(match);
        count += 1;
      }
    }
    const syntheticDay = formatIsoParts({
      year: todayParts.year,
      month: todayParts.month,
      day: Math.min(d, currentMonthMax),
    });
    const avgVal = count > 0 ? sum / count : 0;
    result.push({
      summary: {
        [fieldName]: fieldName === "sumExpense" ? -avgVal : avgVal,
      },
      groupBy: { day: syntheticDay },
    });
  }

  return result;
}

function buildSingleMetricSeries({
  currentByDay = [],
  previousYearByDay = [],
  averageMonthByDay = [],
  timeRangeType,
  todayIso = localTodayIso(),
  extractor,
  fieldName,
}) {
  const range = normalizeCompareRange(timeRangeType);
  const rollingYears = COMPARE_META[range]?.rollingYears || 0;
  if (rollingYears > 0) {
    const currCum = toCumulativeMetricSeries(currentByDay || [], extractor);
    const prevCum = toCumulativeMetricSeries(previousYearByDay || [], extractor);
    const maxLen = Math.max(currCum.length, prevCum.length);
    const merged = [];
    for (let i = 0; i < maxLen; i++) {
      merged.push({
        day: i + 1,
        balance: currCum[i] ? currCum[i].balance : undefined,
        previousBalance: prevCum[i] ? prevCum[i].balance : undefined,
        date: currCum[i] ? currCum[i].date : undefined,
        previousDate: prevCum[i] ? prevCum[i].date : undefined,
      });
    }
    return merged;
  }

  const isMonthVsLastYear = range === COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR;
  const isYearVsLastYear = range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR;
  const isMonthVsAverage = range === COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH;

  const combined =
    isMonthVsLastYear || isYearVsLastYear
      ? [...previousYearByDay, ...currentByDay]
      : [...currentByDay];

  const groupUnit =
    range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK
      ? "week"
      : isMonthVsLastYear || isYearVsLastYear
      ? "year"
      : "month";

  const buckets = groupRowsByUnitStart(combined, groupUnit);
  if (buckets.length === 0 && !isMonthVsAverage) return [];

  let prevCum = [];
  let currCum = [];

  if (isMonthVsAverage) {
    const avgRows = buildAverageMonthDailyMetricRows(
      averageMonthByDay,
      todayIso,
      extractor,
      fieldName
    );
    prevCum = toCumulativeMetricSeries(avgRows, extractor);
    currCum = toCumulativeMetricSeries(buckets[buckets.length - 1] || [], extractor);
  } else if (buckets.length === 1) {
    const firstDate = buckets[0][0]?.groupBy?.day || "";
    const todayUnitStart = startOfUnitIso(todayIso, groupUnit);
    if (startOfUnitIso(firstDate, groupUnit) === todayUnitStart) {
      prevCum = [];
      currCum = toCumulativeMetricSeries(buckets[0], extractor);
    } else {
      prevCum = toCumulativeMetricSeries(buckets[0], extractor);
      currCum = [];
    }
  } else {
    prevCum = toCumulativeMetricSeries(buckets[0] || [], extractor);
    currCum = toCumulativeMetricSeries(buckets[buckets.length - 1] || [], extractor);
  }

  const maxLen = Math.max(currCum.length, prevCum.length);
  const merged = [];
  for (let i = 0; i < maxLen; i++) {
    merged.push({
      day: i + 1,
      balance: currCum[i] ? currCum[i].balance : undefined,
      previousBalance: prevCum[i] ? prevCum[i].balance : undefined,
      date: currCum[i] ? currCum[i].date : undefined,
      previousDate: prevCum[i] ? prevCum[i].date : undefined,
    });
  }
  return merged;
}

/**
 * Builds the merged cumulative `[{ day, balance, previousBalance, date, previousDate }]`
 * series matching Monarch's `fle` comparison logic for `Earning`.
 */
export function buildMergedEarningSeries(params) {
  return buildSingleMetricSeries({
    ...params,
    extractor: extractDailyIncome,
    fieldName: "sumIncome",
  });
}

export function buildMergedSpendingSeries(params) {
  return buildSingleMetricSeries({
    ...params,
    extractor: extractDailySpending,
    fieldName: "sumExpense",
  });
}

/**
 * Builds the merged cumulative `Earning versus Spending` series across both
 * current ("now") and comparison ("then") periods for all 5 comparison modes.
 */
export function buildMergedEarningVsSpendingSeries(params) {
  const earning = buildSingleMetricSeries({
    ...params,
    extractor: extractDailyIncome,
    fieldName: "sumIncome",
  });
  const spending = buildSingleMetricSeries({
    ...params,
    extractor: extractDailySpending,
    fieldName: "sumExpense",
  });
  const maxLen = Math.max(earning.length, spending.length);
  const out = [];
  for (let i = 0; i < maxLen; i++) {
    const ePt = earning[i] || {};
    const sPt = spending[i] || {};
    const hasCurr =
      typeof ePt.balance === "number" || typeof sPt.balance === "number";
    const hasPrev =
      typeof ePt.previousBalance === "number" || typeof sPt.previousBalance === "number";
    const earnCurr = typeof ePt.balance === "number" ? ePt.balance : undefined;
    const spendCurr = typeof sPt.balance === "number" ? sPt.balance : undefined;
    const earnPrev = typeof ePt.previousBalance === "number" ? ePt.previousBalance : undefined;
    const spendPrev = typeof sPt.previousBalance === "number" ? sPt.previousBalance : undefined;
    out.push({
      day: i + 1,
      earningBalance: earnCurr,
      spendingBalance: spendCurr,
      netBalance: hasCurr
        ? Math.round(((earnCurr || 0) - (spendCurr || 0)) * 100) / 100
        : undefined,
      previousEarningBalance: earnPrev,
      previousSpendingBalance: spendPrev,
      previousNetBalance: hasPrev
        ? Math.round(((earnPrev || 0) - (spendPrev || 0)) * 100) / 100
        : undefined,
      date: ePt.date || sPt.date,
      previousDate: ePt.previousDate || sPt.previousDate,
    });
  }
  return out;
}

export function findLastCurrentPoint(mergedData = []) {
  for (let i = mergedData.length - 1; i >= 0; i--) {
    if (typeof mergedData[i]?.balance === "number" && Number.isFinite(mergedData[i].balance)) {
      return mergedData[i];
    }
  }
  return null;
}

export function formatCurrencyFull(amount) {
  const num = Number(amount) || 0;
  const abs = Math.abs(num);
  const formatted = abs.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return num < 0 ? `-$${formatted}` : `$${formatted}`;
}

export function formatSignedCurrencyFull(amount) {
  const num = Number(amount) || 0;
  const abs = Math.abs(num);
  const formatted = abs.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (num > 0) return `+$${formatted}`;
  if (num < 0) return `-$${formatted}`;
  return `$${formatted}`;
}

export function formatCurrencyAxis(amount) {
  const num = Number(amount) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? "-" : "";
  if (abs === 0) return "$0";
  if (abs >= 1_000_000) {
    const m = abs / 1_000_000;
    const str = Number.isInteger(m) ? String(m) : m.toFixed(m >= 10 ? 1 : 2).replace(/\.?0+$/, "");
    return `${sign}$${str}M`;
  }
  if (abs >= 1_000) {
    const k = abs / 1_000;
    const str = Number.isInteger(k) ? String(k) : k.toFixed(k >= 10 ? 0 : 1).replace(/\.0$/, "");
    return `${sign}$${str}K`;
  }
  return `${sign}$${Math.round(abs)}`;
}

/**
 * Computes 5 clean Y-axis ticks [0, step, 2*step, 3*step, 4*step] matching Monarch's 5-line grid.
 */
export function computeNiceYAxisTicks(maxValue, tickCount = 5) {
  const segments = Math.max(1, tickCount - 1);
  const safeMax = Math.max(0, Number(maxValue) || 0);
  if (safeMax <= 0) {
    return [0, 250, 500, 750, 1000];
  }
  const rawStep = safeMax / segments;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const residual = rawStep / magnitude;
  const niceMultipliers = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 6.5, 7.5, 8, 10];
  let step = 10 * magnitude;
  for (const mult of niceMultipliers) {
    if (residual <= mult) {
      step = mult * magnitude;
      break;
    }
  }
  if (step >= 10) step = Math.ceil(step);
  const ticks = [];
  for (let i = 0; i <= segments; i++) {
    ticks.push(Math.round(step * i * 100) / 100);
  }
  return ticks;
}

/**
 * Computes 5 symmetric Y-axis ticks [-2*step, -step, 0, +step, +2*step] centered at $0
 * for the mirror-image "Earning versus Spending" (+Earning / -Spending / middle Net bar) chart.
 */
export function computeNiceSymmetricYAxisTicks(maxAbsValue) {
  const safeMax = Math.max(0, Number(maxAbsValue) || 0);
  if (safeMax <= 0) {
    return [-1000, -500, 0, 500, 1000];
  }
  const halfSegments = 2;
  const rawStep = safeMax / halfSegments;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const residual = rawStep / magnitude;
  const niceMultipliers = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 6.5, 7.5, 8, 10];
  let step = 10 * magnitude;
  for (const mult of niceMultipliers) {
    if (residual <= mult) {
      step = mult * magnitude;
      break;
    }
  }
  if (step >= 10) step = Math.ceil(step);
  const top = Math.round(step * 2 * 100) / 100;
  const mid = Math.round(step * 100) / 100;
  return [-top, -mid, 0, mid, top];
}

export function computeXAxisTicks(mergedData, rawRange) {
  const range = normalizeCompareRange(rawRange);
  if (!Array.isArray(mergedData) || mergedData.length === 0) return [];

  if (range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK) {
    return mergedData.map((pt) => ({
      day: pt.day,
      label: SHORT_WEEKDAYS_ISO[(pt.day - 1) % 7] || `Day ${pt.day}`,
    }));
  }

  const rollingYears = COMPARE_META[range]?.rollingYears || 0;
  if (rollingYears > 0) {
    const monthStarts = [];
    let lastMonthKey = null;
    for (const pt of mergedData) {
      const iso = pt.date || pt.previousDate;
      const parts = parseIsoParts(iso);
      if (!parts) continue;
      const key = `${parts.year}-${parts.month}`;
      if (key !== lastMonthKey) {
        monthStarts.push({
          day: pt.day,
          label: formatMonthYearShort(iso),
          month: parts.month,
          year: parts.year,
        });
        lastMonthKey = key;
      }
    }
    if (monthStarts.length <= 6) return monthStarts;
    const stride = Math.max(1, Math.ceil(monthStarts.length / 6));
    return monthStarts.filter((_, idx) => idx % stride === 0);
  }

  if (range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR) {
    const monthStarts = [];
    let lastMonthLabel = null;
    for (const pt of mergedData) {
      const iso = pt.date || pt.previousDate;
      const parts = parseIsoParts(iso);
      if (!parts) continue;
      const label = SHORT_MONTHS[parts.month - 1];
      if (label && label !== lastMonthLabel) {
        monthStarts.push({ day: pt.day, label, month: parts.month });
        lastMonthLabel = label;
      }
    }
    // Show every 2nd month (Jan, Mar, May, Jul, Sep, Nov) when >= 8 months exist, matching Monarch's clean spacing
    if (monthStarts.length >= 8) {
      return monthStarts.filter((_, idx) => idx % 2 === 0);
    }
    return monthStarts;
  }

  // Monthly comparison (28..31 days): ~6 evenly spaced day labels
  const total = mergedData.length;
  const step = total > 20 ? 6 : Math.max(1, Math.floor(total / 5));
  const ticks = [];
  for (let d = 1; d <= total; d += step) {
    ticks.push({ day: d, label: `Day ${d}` });
  }
  return ticks;
}

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 12;

export function clampZoomFactor(zoom) {
  const num = Number(zoom);
  if (!Number.isFinite(num)) return ZOOM_MIN;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(num * 100) / 100));
}

/**
 * Computes the horizontal scroll offset (`scrollLeft`) after changing plot width
 * so the data point under `anchorViewportX` remains stationary under the cursor/center.
 */
export function computeAnchoredScrollLeft({
  prevScrollLeft = 0,
  prevPlotWidth = 1,
  nextPlotWidth = 1,
  anchorViewportX = 0,
  viewportWidth = 0,
} = {}) {
  const safePrevW = Math.max(1, Number(prevPlotWidth) || 1);
  const safeNextW = Math.max(1, Number(nextPlotWidth) || 1);
  const safePrevScroll = Math.max(0, Number(prevScrollLeft) || 0);
  const safeAnchor = Math.max(0, Number(anchorViewportX) || 0);
  const frac = Math.min(1, Math.max(0, (safePrevScroll + safeAnchor) / safePrevW));
  const rawNext = frac * safeNextW - safeAnchor;
  const maxScroll =
    viewportWidth > 0 ? Math.max(0, safeNextW - Number(viewportWidth)) : Infinity;
  return Math.round(Math.min(maxScroll, Math.max(0, rawNext)));
}

function formatShortDayLabel(isoDate, includeYear = false) {
  const parts = parseIsoParts(isoDate);
  if (!parts) return "";
  const base = `${SHORT_MONTHS[parts.month - 1]} ${parts.day}`;
  return includeYear ? `${base} '${String(parts.year).slice(-2)}` : base;
}

/**
 * Computes X-axis ticks that reveal finer date granularity (all months -> bi-weekly -> weekly -> daily)
 * as the user zooms into the expanded chart.
 */
export function computeZoomAdaptiveXAxisTicks(mergedData, rawRange, zoomFactor = 1) {
  const zoom = clampZoomFactor(zoomFactor);
  if (zoom <= 1.05) {
    return computeXAxisTicks(mergedData, rawRange);
  }
  const range = normalizeCompareRange(rawRange);
  if (!Array.isArray(mergedData) || mergedData.length === 0) return [];

  if (range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK) {
    return mergedData.map((pt) => {
      const wd = SHORT_WEEKDAYS_ISO[(pt.day - 1) % 7] || `Day ${pt.day}`;
      const dateStr = zoom >= 2 ? formatShortDayLabel(pt.date || pt.previousDate, false) : "";
      return {
        day: pt.day,
        label: dateStr ? `${wd} (${dateStr})` : wd,
      };
    });
  }

  const targetTicks = Math.max(6, Math.round(6 * zoom));
  const total = mergedData.length;
  const rollingYears = COMPARE_META[range]?.rollingYears || 0;
  const isYearLike = rollingYears > 0 || range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR;

  if (isYearLike) {
    const approxStepDays = total / targetTicks;
    if (approxStepDays >= 24) {
      const monthStarts = [];
      let lastKey = null;
      for (const pt of mergedData) {
        const iso = pt.date || pt.previousDate;
        const parts = parseIsoParts(iso);
        if (!parts) continue;
        const key = `${parts.year}-${parts.month}`;
        if (key !== lastKey) {
          monthStarts.push({
            day: pt.day,
            label: rollingYears > 0 ? formatMonthYearShort(iso) : SHORT_MONTHS[parts.month - 1],
          });
          lastKey = key;
        }
      }
      if (monthStarts.length <= targetTicks) return monthStarts;
      const stride = Math.max(1, Math.ceil(monthStarts.length / targetTicks));
      return monthStarts.filter((_, idx) => idx % stride === 0);
    }

    const step = Math.max(1, Math.ceil(total / targetTicks));
    const ticks = [];
    for (let idx = 0; idx < total; idx += step) {
      const pt = mergedData[idx];
      const iso = pt?.date || pt?.previousDate;
      const label = formatShortDayLabel(iso, rollingYears > 0) || `Day ${pt.day}`;
      ticks.push({ day: pt.day, label });
    }
    return ticks;
  }

  // Monthly comparison (28..31 days)
  const step = Math.max(1, Math.ceil(total / targetTicks));
  const ticks = [];
  for (let idx = 0; idx < total; idx += step) {
    const pt = mergedData[idx];
    const iso = pt?.date || pt?.previousDate;
    const dateStr = zoom >= 2.5 ? formatShortDayLabel(iso, false) : "";
    ticks.push({
      day: pt.day,
      label: dateStr || `Day ${pt.day}`,
    });
  }
  return ticks;
}

export function formatTooltipHeader(point, rawRange, metricTitle = "Earning") {
  const range = normalizeCompareRange(rawRange);
  if (!point) return `Total ${metricTitle}`;
  const rollingYears = COMPARE_META[range]?.rollingYears || 0;
  if (rollingYears > 0) {
    const iso = point.date || point.previousDate;
    const parts = parseIsoParts(iso);
    if (parts) {
      return `Total ${metricTitle} by ${SHORT_MONTHS[parts.month - 1]} ${parts.day}, ${parts.year}`;
    }
  }
  if (range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR) {
    const iso = point.date || point.previousDate;
    const parts = parseIsoParts(iso);
    if (parts) {
      return `Total ${metricTitle} by ${SHORT_MONTHS[parts.month - 1]} ${parts.day}`;
    }
  }
  if (range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK) {
    const wd = SHORT_WEEKDAYS_ISO[(point.day - 1) % 7];
    if (wd) return `Total ${metricTitle} by ${wd}`;
  }
  return `Total ${metricTitle} by Day ${point.day}`;
}

export function formatMonthYearShort(isoDate) {
  const parts = parseIsoParts(isoDate);
  if (!parts) return String(isoDate || "");
  return `${SHORT_MONTHS[parts.month - 1]} '${String(parts.year).slice(-2)}`;
}

/**
 * Injects 2Y, 3Y, 5Y, and 10Y presets before "ALL" in Monarch's Accounts preset list.
 */
export function injectExtendedAccountPresets(basePresets = [], mode = "performance") {
  if (!Array.isArray(basePresets)) return basePresets;
  const existing = new Set(basePresets.map((p) => p?.display));
  const isBreakdown = mode === "breakdown";
  const additions = EXTENDED_ACCOUNTS_PRESETS.filter((p) => !existing.has(p.display)).map((p) =>
    isBreakdown
      ? {
          display: p.display,
          longDisplay: p.breakdownDisplay,
          duration: { years: p.years },
        }
      : {
          display: p.display,
          longDisplay: p.longDisplay,
          longDisplaySingular: p.longDisplaySingular,
          duration: { years: p.years },
        }
  );
  if (additions.length === 0) return basePresets;

  const allIdx = basePresets.findIndex((p) => p?.display === "ALL");
  if (allIdx === -1) {
    return [...basePresets, ...additions];
  }
  return [
    ...basePresets.slice(0, allIdx),
    ...additions,
    ...basePresets.slice(allIdx),
  ];
}

const ACCOUNTS_CHANGE_PERIOD_RE = /\b(?:(\d+)[\s-]+years?|(all\s+time))\s+change\b/i;
const CURRENCY_TOKEN_GLOBAL_RE = /([+\-\u2212])?\s*\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?)\s*([KMB])?(?![A-Za-z0-9])/gi;

function parseCurrencyTokenMatch(m) {
  const signRaw = m[1] || "";
  const numStr = String(m[2] || "").replace(/,/g, "");
  const suffix = String(m[3] || "").toUpperCase();
  const base = Number.parseFloat(numStr);
  if (!Number.isFinite(base)) return null;
  const mult = suffix === "B" ? 1e9 : suffix === "M" ? 1e6 : suffix === "K" ? 1e3 : 1;
  const absValue = base * mult;
  const isNegative = signRaw === "-" || signRaw === "\u2212";
  const hasExplicitSign = Boolean(signRaw);
  const hasCents = !suffix && /\.\d{2}\b/.test(numStr);
  return {
    absValue,
    isNegative,
    hasExplicitSign,
    hasCents,
    index: m.index,
    endIndex: m.index + m[0].length,
  };
}

/**
 * Parses an Accounts Performance change line such as:
 *   "↗ $325,412.50 (+42.1%) 5 year change"
 *   "↘ $60,000 (-6.6%) 5 year change"
 *   "+$240,000 (+45%) All time change" (when spanDays >= 365 is provided)
 * and computes average change per year and per month.
 */
export function parseAccountsChangeLine(rowText, { isNegativeHint = false, spanDays = null } = {}) {
  const clean = String(rowText || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 220) return null;

  const periodMatch = ACCOUNTS_CHANGE_PERIOD_RE.exec(clean);
  if (!periodMatch) return null;

  let years = null;
  let months = null;
  let periodLabel = "";
  if (periodMatch[1]) {
    const parsedYears = Number.parseInt(periodMatch[1], 10);
    if (!Number.isFinite(parsedYears) || parsedYears < 1 || parsedYears > 100) return null;
    years = parsedYears;
    months = parsedYears * 12;
    periodLabel = `${parsedYears}-year`;
  } else if (periodMatch[2]) {
    const days = Number(spanDays);
    if (!Number.isFinite(days) || days < 365) return null;
    years = days / 365.25;
    months = days / 30.4375;
    periodLabel = `All-time (${years.toFixed(1)} yrs)`;
  } else {
    return null;
  }

  const tokens = [];
  CURRENCY_TOKEN_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = CURRENCY_TOKEN_GLOBAL_RE.exec(clean)) !== null) {
    const parsed = parseCurrencyTokenMatch(m);
    if (parsed) tokens.push(parsed);
  }
  if (tokens.length === 0) return null;

  // Prefer the last currency token immediately preceding the "N year change" label
  // so any leading total balance (e.g. Net Worth) is never mistaken for the period delta.
  const beforeLabel = tokens.filter((t) => t.index < periodMatch.index);
  const chosen = beforeLabel.length > 0 ? beforeLabel[beforeLabel.length - 1] : tokens[0];

  // Determine sign from explicit token sign, adjacent percent sign, directional arrow, or DOM hint
  const localWindow = clean.slice(
    Math.max(0, chosen.index - 8),
    Math.min(clean.length, Math.max(chosen.endIndex + 24, periodMatch.index))
  );
  let negative = false;
  if (chosen.hasExplicitSign) {
    negative = chosen.isNegative;
  } else if (/\(\s*[-\u2212]\s*\d/.test(localWindow)) {
    negative = true;
  } else if (/\(\s*\+\s*\d/.test(localWindow)) {
    negative = false;
  } else if (/[↓↘▼▾]/.test(localWindow)) {
    negative = true;
  } else if (/[↑↗▲▴]/.test(localWindow)) {
    negative = false;
  } else {
    negative = Boolean(isNegativeHint);
  }

  const amount = negative && chosen.absValue > 0 ? -chosen.absValue : chosen.absValue;
  return {
    amount,
    years,
    months,
    avgPerYear: amount / years,
    avgPerMonth: amount / months,
    hasCents: chosen.hasCents,
    periodLabel,
  };
}

function formatSignedAverageAmount(amount, preferCents) {
  const num = Number(amount) || 0;
  const abs = Math.abs(num);
  const useCents = preferCents || (abs > 0 && abs < 100);
  const rounded = useCents ? Math.round(num * 100) / 100 : Math.round(num);
  if (rounded === 0) {
    return preferCents ? "$0.00" : "$0";
  }
  const formatted = Math.abs(rounded).toLocaleString("en-US", {
    minimumFractionDigits: useCents ? 2 : 0,
    maximumFractionDigits: useCents ? 2 : 0,
  });
  return rounded > 0 ? `+$${formatted}` : `-$${formatted}`;
}

export function formatAccountsChangeAverages(stats) {
  if (!stats || !Number.isFinite(stats.avgPerYear) || !Number.isFinite(stats.avgPerMonth)) {
    return { text: "", tooltip: "" };
  }
  const yrStr = formatSignedAverageAmount(stats.avgPerYear, stats.hasCents);
  const moStr = formatSignedAverageAmount(stats.avgPerMonth, stats.hasCents);
  const exactYr = formatSignedCurrencyFull(stats.avgPerYear);
  const exactMo = formatSignedCurrencyFull(stats.avgPerMonth);
  const roundedMonths = Math.round(stats.months);
  return {
    text: `Avg ${yrStr}/yr · ${moStr}/mo`,
    tooltip: `${stats.periodLabel} average: ${exactYr}/yr, ${exactMo}/mo (${roundedMonths} months)`,
  };
}
