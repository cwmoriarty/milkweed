/**
 * Content Script for app.monarch.com and app.monarchmoney.com.
 *
 * 1. "Kill Goldi" setting: hides Monarch's AI assistant ("Goldi") across the corner
 *    floating button, widget sparkle buttons, sidebar rail, shell drawer, and command palette.
 * 2. Unified "Spending ▾" pull-down dashboard widget (toggleable in Milkweed Settings
 *    and Monarch's "Customize dashboard" modal) switching in-place between:
 *      - "Spending" (cumulative spending now vs. then)
 *      - "Earning" (cumulative income now vs. then)
 *      - "Earning versus Spending" (mirror-image +Earning / -Spending / middle Net bar)
 *    across all 5 native comparison windows plus 1-year, 3-year, and 5-year rolling comparisons.
 */

(function initMilkweedMonarchEnhancements() {
  if (window.__milkweedMonarchEnhancementsInstalled) return;
  window.__milkweedMonarchEnhancementsInstalled = true;

  const browserAPI = globalThis.browser || globalThis.chrome;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const STYLE_ID = "milkweed-monarch-enhancements-style";
  const PULLDOWN_CARD_ID = "milkweed-cashflow-pulldown-widget";
  const LEGACY_EARNING_CARD_ID = "milkweed-earning-dashboard-widget";
  const LEGACY_EVS_CARD_ID = "milkweed-earning-vs-spending-dashboard-widget";
  const CUSTOMIZE_GROUP_ID = "milkweed-customize-dashboard-toggles";
  const MONARCH_PREFS_KEY = "milkweed_monarch_prefs";
  const LEGACY_WIDGET_PREFS_KEY = "milkweed_dashboard_widgets";
  const CACHE_TTL_MS = 2 * 60 * 1000;

  const CHART_MODES = {
    SPENDING: "spending",
    EARNING: "earning",
    EARNING_VS_SPENDING: "earningVsSpending",
  };

  const MODE_OPTIONS = [
    { key: CHART_MODES.SPENDING, label: "Spending" },
    { key: CHART_MODES.EARNING, label: "Earning" },
    { key: CHART_MODES.EARNING_VS_SPENDING, label: "Earning versus Spending" },
  ];

  const COMPARE_RANGES = {
    THIS_WEEK_VS_LAST_WEEK: "This week vs. last week",
    THIS_MONTH_VS_LAST_MONTH: "This month vs. last month",
    THIS_MONTH_VS_LAST_YEAR: "This month vs. last year",
    THIS_MONTH_VS_AVERAGE_MONTH: "This month vs. average month",
    THIS_YEAR_VS_LAST_YEAR: "This year vs. last year",
    PAST_1_YEAR_VS_PRIOR_YEAR: "Past 1 year vs. prior year",
    PAST_3_YEARS_VS_PRIOR_3_YEARS: "Past 3 years vs. prior 3 years",
    PAST_5_YEARS_VS_PRIOR_5_YEARS: "Past 5 years vs. prior 5 years",
  };

  const STANDARD_COMPARE_OPTIONS = [
    COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK,
    COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH,
    COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR,
    COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH,
    COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR,
  ];

  const MULTI_YEAR_COMPARE_OPTIONS = [
    COMPARE_RANGES.PAST_1_YEAR_VS_PRIOR_YEAR,
    COMPARE_RANGES.PAST_3_YEARS_VS_PRIOR_3_YEARS,
    COMPARE_RANGES.PAST_5_YEARS_VS_PRIOR_5_YEARS,
  ];

  const COMPARE_OPTIONS = [...STANDARD_COMPARE_OPTIONS, ...MULTI_YEAR_COMPARE_OPTIONS];

  const COMPARE_META = {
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
  };

  const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const SHORT_WEEKDAYS_ISO = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  const DAILY_CASHFLOW_QUERY = `
    query Milkweed_GetDailyCashFlowAggregates($filters: TransactionFilterInput) {
      byDay: aggregates(filters: $filters, fillEmptyValues: true, groupBy: ["day"]) {
        summary {
          sumIncome
          sumExpense
        }
        groupBy {
          day
        }
      }
    }
  `;

  // Shared network cache (keyed by "YYYY-MM-DD:YYYY-MM-DD" <= 365-day chunk)
  const aggregateCache = new Map();
  const inFlightRequests = new Map();

  let prefs = loadLocalPrefs();
  const initialRange = prefs.selectedRange || detectInitialSpendingRange();
  let lastObservedSpendingRange = initialRange;

  const widget = {
    cardId: PULLDOWN_CARD_ID,
    externalId: "milkweed-cashflow-pulldown-widget",
    selectedMode: normalizeMode(prefs.selectedMode),
    selectedRange: normalizeCompareRange(initialRange),
    rawWindows: null,
    spendingSeries: [],
    earningSeries: [],
    evsSeries: [],
    isLoading: false,
    errorText: null,
    fetchGen: 0,
    modeMenuOpen: false,
    compareMenuOpen: false,
    resizeObserver: null,
  };

  let spendingCardObserver = null;
  let observedSpendingEl = null;

  // --- Preferences & Extension Storage Sync ---

  function normalizeMode(val) {
    if (val === CHART_MODES.EARNING || val === CHART_MODES.EARNING_VS_SPENDING || val === CHART_MODES.SPENDING) {
      return val;
    }
    return CHART_MODES.SPENDING;
  }

  function normalizeCompareRange(val) {
    return typeof val === "string" && COMPARE_OPTIONS.includes(val)
      ? val
      : COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH;
  }

  function loadLocalPrefs() {
    let enableEvsChart = true;
    let killGoldi = false;
    let selectedMode = CHART_MODES.SPENDING;
    let selectedRange = null;

    try {
      const legacyRaw = window.localStorage.getItem(LEGACY_WIDGET_PREFS_KEY);
      if (legacyRaw) {
        const leg = JSON.parse(legacyRaw);
        if (leg && typeof leg === "object" && leg.earningVsSpending !== undefined) {
          enableEvsChart = Boolean(leg.earningVsSpending);
        }
      }
    } catch (_) {}

    try {
      const raw = window.localStorage.getItem(MONARCH_PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          if (parsed.enableEvsChart !== undefined) enableEvsChart = Boolean(parsed.enableEvsChart);
          if (parsed.killGoldi !== undefined) killGoldi = Boolean(parsed.killGoldi);
          if (parsed.selectedMode) selectedMode = normalizeMode(parsed.selectedMode);
          if (parsed.selectedRange && COMPARE_OPTIONS.includes(parsed.selectedRange)) {
            selectedRange = parsed.selectedRange;
          }
        }
      }
    } catch (_) {}

    return { enableEvsChart, killGoldi, selectedMode, selectedRange };
  }

  function saveLocalPrefs(patch = {}, { syncExtensionStorage = false } = {}) {
    prefs = {
      enableEvsChart:
        patch.enableEvsChart !== undefined ? Boolean(patch.enableEvsChart) : Boolean(prefs.enableEvsChart),
      killGoldi: patch.killGoldi !== undefined ? Boolean(patch.killGoldi) : Boolean(prefs.killGoldi),
      selectedMode:
        patch.selectedMode !== undefined ? normalizeMode(patch.selectedMode) : normalizeMode(prefs.selectedMode),
      selectedRange:
        patch.selectedRange !== undefined
          ? normalizeCompareRange(patch.selectedRange)
          : prefs.selectedRange,
    };
    try {
      window.localStorage.setItem(MONARCH_PREFS_KEY, JSON.stringify(prefs));
      window.localStorage.setItem(
        LEGACY_WIDGET_PREFS_KEY,
        JSON.stringify({ earning: prefs.enableEvsChart, earningVsSpending: prefs.enableEvsChart })
      );
    } catch (_) {}

    if (syncExtensionStorage && browserAPI?.storage?.local?.set) {
      try {
        const extPayload = {};
        if (patch.enableEvsChart !== undefined) extPayload.enable_evs_chart = prefs.enableEvsChart;
        if (patch.killGoldi !== undefined) extPayload.kill_goldi = prefs.killGoldi;
        if (Object.keys(extPayload).length > 0) {
          browserAPI.storage.local.set(extPayload)?.catch?.(() => {});
        }
      } catch (_) {}
    }
  }

  function applyKillGoldiState() {
    ensureStylesheet();
    const root = document.documentElement;
    if (!root) return;
    if (prefs.killGoldi) {
      root.setAttribute("data-milkweed-kill-goldi", "1");
      const path = String(window.location?.pathname || "");
      if (path === "/assistant" || path.startsWith("/assistant/")) {
        navigateSpa("/dashboard");
      }
    } else {
      root.removeAttribute("data-milkweed-kill-goldi");
    }
  }

  function initExtensionStorageSync() {
    if (!browserAPI?.storage?.local?.get) return;
    try {
      const maybePromise = browserAPI.storage.local.get(["kill_goldi", "enable_evs_chart"], (res) => {
        applyStorageValues(res);
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(applyStorageValues).catch(() => {});
      }
    } catch (_) {}

    try {
      browserAPI.storage.onChanged?.addListener((changes, area) => {
        if (area && area !== "local") return;
        const nextPatch = {};
        if (changes?.kill_goldi !== undefined) {
          nextPatch.killGoldi = Boolean(changes.kill_goldi.newValue);
        }
        if (changes?.enable_evs_chart !== undefined) {
          nextPatch.enableEvsChart =
            changes.enable_evs_chart.newValue !== undefined
              ? Boolean(changes.enable_evs_chart.newValue)
              : true;
        }
        if (Object.keys(nextPatch).length > 0) {
          saveLocalPrefs(nextPatch, { syncExtensionStorage: false });
          applyKillGoldiState();
          refreshCustomizeToggleVisuals();
          scheduleSync();
        }
      });
    } catch (_) {}
  }

  function applyStorageValues(data) {
    if (!data || typeof data !== "object") return;
    const patch = {};
    if (data.kill_goldi !== undefined) {
      patch.killGoldi = Boolean(data.kill_goldi);
    }
    if (data.enable_evs_chart !== undefined) {
      patch.enableEvsChart = Boolean(data.enable_evs_chart);
    }
    if (Object.keys(patch).length > 0) {
      saveLocalPrefs(patch, { syncExtensionStorage: false });
      applyKillGoldiState();
      refreshCustomizeToggleVisuals();
      scheduleSync();
    }
  }

  // --- Date & Cumulative Series Math ---

  function parseIsoParts(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || "").trim());
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
    return { year, month, day };
  }

  function formatIsoParts(parts) {
    return (
      String(parts.year).padStart(4, "0") +
      "-" +
      String(parts.month).padStart(2, "0") +
      "-" +
      String(parts.day).padStart(2, "0")
    );
  }

  function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  function localTodayIso() {
    const now = new Date();
    return formatIsoParts({
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
    });
  }

  function addDaysIso(isoDate, deltaDays) {
    const p = parseIsoParts(isoDate);
    if (!p) return "";
    const dt = new Date(Date.UTC(p.year, p.month - 1, p.day + deltaDays));
    return formatIsoParts({
      year: dt.getUTCFullYear(),
      month: dt.getUTCMonth() + 1,
      day: dt.getUTCDate(),
    });
  }

  function addMonthsClamped(isoDate, deltaMonths) {
    const p = parseIsoParts(isoDate);
    if (!p) return "";
    const totalMonths = p.year * 12 + (p.month - 1) + deltaMonths;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = (totalMonths % 12) + 1;
    return formatIsoParts({
      year: targetYear,
      month: targetMonth,
      day: Math.min(p.day, daysInMonth(targetYear, targetMonth)),
    });
  }

  function startOfIsoWeek(isoDate) {
    const p = parseIsoParts(isoDate);
    if (!p) return "";
    const dt = new Date(Date.UTC(p.year, p.month - 1, p.day));
    const jsDay = dt.getUTCDay();
    const isoOffset = jsDay === 0 ? 6 : jsDay - 1;
    return addDaysIso(isoDate, -isoOffset);
  }

  function startOfUnitIso(isoDate, unit) {
    const p = parseIsoParts(isoDate);
    if (!p) return "";
    if (unit === "week") return startOfIsoWeek(isoDate);
    if (unit === "month") return formatIsoParts({ year: p.year, month: p.month, day: 1 });
    if (unit === "year") return formatIsoParts({ year: p.year, month: 1, day: 1 });
    return isoDate;
  }

  function endOfUnitIso(isoDate, unit) {
    const p = parseIsoParts(isoDate);
    if (!p) return "";
    if (unit === "month") {
      return formatIsoParts({ year: p.year, month: p.month, day: daysInMonth(p.year, p.month) });
    }
    if (unit === "year") return formatIsoParts({ year: p.year, month: 12, day: 31 });
    if (unit === "week") return addDaysIso(startOfIsoWeek(isoDate), 6);
    return isoDate;
  }

  function computeCompareQueryWindows(todayIso, rawRange) {
    const range = normalizeCompareRange(rawRange);
    const rollingYears = COMPARE_META[range]?.rollingYears || 0;

    if (rollingYears > 0) {
      const pivotEnd = addMonthsClamped(todayIso, -12 * rollingYears);
      const priorPivot = addMonthsClamped(todayIso, -24 * rollingYears);
      return {
        range,
        current: { startDate: addDaysIso(pivotEnd, 1), endDate: todayIso },
        previousYear: { startDate: addDaysIso(priorPivot, 1), endDate: pivotEnd },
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
      current: { startDate: currentStart, endDate: todayIso },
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

  function splitIsoWindowIntoYearlyChunks(startDate, endDate, maxChunkDays = 365) {
    const s = parseIsoParts(startDate);
    const e = parseIsoParts(endDate);
    if (!s || !e) return [];
    const DAY_MS = 86400000;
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
    return raw < 0 ? -raw : raw;
  }

  function sortByDayAsc(rows) {
    return [...rows].sort((a, b) =>
      String(a?.groupBy?.day || "").localeCompare(String(b?.groupBy?.day || ""))
    );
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
      running = Math.round((running + extractor(row)) * 100) / 100;
      return { balance: running, date: dayIso };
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
    const nonZeroMonths = Array.from(monthBuckets.values()).filter(
      (rows) => rows.reduce((acc, r) => acc + extractor(r), 0) !== 0
    );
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
    const out = [];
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
      const avgVal = count > 0 ? sum / count : 0;
      out.push({
        summary: {
          [fieldName]: fieldName === "sumExpense" ? -avgVal : avgVal,
        },
        groupBy: {
          day: formatIsoParts({
            year: todayParts.year,
            month: todayParts.month,
            day: Math.min(d, currentMonthMax),
          }),
        },
      });
    }
    return out;
  }

  function buildSingleMetricSeries(params, extractor, fieldName) {
    const range = normalizeCompareRange(params.timeRangeType);
    const rollingYears = COMPARE_META[range]?.rollingYears || 0;
    if (rollingYears > 0) {
      const currCum = toCumulativeMetricSeries(params.currentByDay || [], extractor);
      const prevCum = toCumulativeMetricSeries(params.previousYearByDay || [], extractor);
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
        ? [...(params.previousYearByDay || []), ...(params.currentByDay || [])]
        : [...(params.currentByDay || [])];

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
    const todayIso = params.todayIso || localTodayIso();

    if (isMonthVsAverage) {
      prevCum = toCumulativeMetricSeries(
        buildAverageMonthDailyMetricRows(
          params.averageMonthByDay || [],
          todayIso,
          extractor,
          fieldName
        ),
        extractor
      );
      currCum = toCumulativeMetricSeries(buckets[buckets.length - 1] || [], extractor);
    } else if (buckets.length === 1) {
      const firstDate = buckets[0][0]?.groupBy?.day || "";
      if (startOfUnitIso(firstDate, groupUnit) === startOfUnitIso(todayIso, groupUnit)) {
        currCum = toCumulativeMetricSeries(buckets[0], extractor);
      } else {
        prevCum = toCumulativeMetricSeries(buckets[0], extractor);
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

  function buildMergedEarningVsSpendingFromSingle(earning, spending) {
    const maxLen = Math.max(earning.length, spending.length);
    const out = [];
    for (let i = 0; i < maxLen; i++) {
      const ePt = earning[i] || {};
      const sPt = spending[i] || {};
      const earnCurr = typeof ePt.balance === "number" ? ePt.balance : undefined;
      const spendCurr = typeof sPt.balance === "number" ? sPt.balance : undefined;
      const earnPrev = typeof ePt.previousBalance === "number" ? ePt.previousBalance : undefined;
      const spendPrev = typeof sPt.previousBalance === "number" ? sPt.previousBalance : undefined;
      const hasCurr = earnCurr !== undefined || spendCurr !== undefined;
      const hasPrev = earnPrev !== undefined || spendPrev !== undefined;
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

  function findLastCurrentPoint(mergedData, mode) {
    for (let i = mergedData.length - 1; i >= 0; i--) {
      const pt = mergedData[i];
      if (!pt) continue;
      if (mode === CHART_MODES.EARNING_VS_SPENDING) {
        if (typeof pt.netBalance === "number" && Number.isFinite(pt.netBalance)) return pt;
      } else {
        if (typeof pt.balance === "number" && Number.isFinite(pt.balance)) return pt;
      }
    }
    return null;
  }

  function formatCurrencyFull(amount) {
    const num = Number(amount) || 0;
    const abs = Math.abs(num);
    const formatted = abs.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return num < 0 ? `-$${formatted}` : `$${formatted}`;
  }

  function formatSignedCurrencyFull(amount) {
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

  function formatCurrencyAxis(amount) {
    const num = Number(amount) || 0;
    const abs = Math.abs(num);
    const sign = num < 0 ? "-" : "";
    if (abs === 0) return "$0";
    if (abs >= 1000000) {
      const m = abs / 1000000;
      const str = Number.isInteger(m) ? String(m) : m.toFixed(m >= 10 ? 1 : 2).replace(/\.?0+$/, "");
      return `${sign}$${str}M`;
    }
    if (abs >= 1000) {
      const k = abs / 1000;
      const str = Number.isInteger(k) ? String(k) : k.toFixed(k >= 10 ? 0 : 1).replace(/\.0$/, "");
      return `${sign}$${str}K`;
    }
    return `${sign}$${Math.round(abs)}`;
  }

  function formatMonthYearShort(isoDate) {
    const parts = parseIsoParts(isoDate);
    if (!parts) return String(isoDate || "");
    return `${SHORT_MONTHS[parts.month - 1]} '${String(parts.year).slice(-2)}`;
  }

  function computeNiceYAxisTicks(maxValue) {
    const segments = 4;
    const safeMax = Math.max(0, Number(maxValue) || 0);
    if (safeMax <= 0) return [0, 250, 500, 750, 1000];
    const rawStep = safeMax / segments;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const residual = rawStep / magnitude;
    const mults = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 6.5, 7.5, 8, 10];
    let step = 10 * magnitude;
    for (const m of mults) {
      if (residual <= m) {
        step = m * magnitude;
        break;
      }
    }
    if (step >= 10) step = Math.ceil(step);
    const out = [];
    for (let i = 0; i <= segments; i++) out.push(Math.round(step * i * 100) / 100);
    return out;
  }

  function computeNiceSymmetricYAxisTicks(maxAbsValue) {
    const safeMax = Math.max(0, Number(maxAbsValue) || 0);
    if (safeMax <= 0) return [-1000, -500, 0, 500, 1000];
    const rawStep = safeMax / 2;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const residual = rawStep / magnitude;
    const mults = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 6.5, 7.5, 8, 10];
    let step = 10 * magnitude;
    for (const m of mults) {
      if (residual <= m) {
        step = m * magnitude;
        break;
      }
    }
    if (step >= 10) step = Math.ceil(step);
    const top = Math.round(step * 2 * 100) / 100;
    const mid = Math.round(step * 100) / 100;
    return [-top, -mid, 0, mid, top];
  }

  function computeXAxisTicks(mergedData, rawRange) {
    const range = normalizeCompareRange(rawRange);
    if (!mergedData.length) return [];
    if (range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK) {
      return mergedData.map((pt) => ({
        day: pt.day,
        label: SHORT_WEEKDAYS_ISO[(pt.day - 1) % 7] || `Day ${pt.day}`,
      }));
    }

    const rollingYears = COMPARE_META[range]?.rollingYears || 0;
    if (rollingYears > 0) {
      const monthStarts = [];
      let prevKey = null;
      for (const pt of mergedData) {
        const iso = pt.date || pt.previousDate;
        const parts = parseIsoParts(iso);
        if (!parts) continue;
        const key = `${parts.year}-${parts.month}`;
        if (key !== prevKey) {
          monthStarts.push({ day: pt.day, label: formatMonthYearShort(iso) });
          prevKey = key;
        }
      }
      if (monthStarts.length <= 6) return monthStarts;
      const stride = Math.max(1, Math.ceil(monthStarts.length / 6));
      return monthStarts.filter((_, idx) => idx % stride === 0);
    }

    if (range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR) {
      const monthStarts = [];
      let prevLabel = null;
      for (const pt of mergedData) {
        const parts = parseIsoParts(pt.date || pt.previousDate);
        if (!parts) continue;
        const label = SHORT_MONTHS[parts.month - 1];
        if (label && label !== prevLabel) {
          monthStarts.push({ day: pt.day, label });
          prevLabel = label;
        }
      }
      return monthStarts.length >= 8
        ? monthStarts.filter((_, idx) => idx % 2 === 0)
        : monthStarts;
    }

    const total = mergedData.length;
    const step = total > 20 ? 6 : Math.max(1, Math.floor(total / 5));
    const ticks = [];
    for (let d = 1; d <= total; d += step) {
      ticks.push({ day: d, label: `Day ${d}` });
    }
    return ticks;
  }

  function formatTooltipDateSuffix(point, rawRange) {
    const range = normalizeCompareRange(rawRange);
    if (!point) return "";
    const rollingYears = COMPARE_META[range]?.rollingYears || 0;
    if (rollingYears > 0) {
      const parts = parseIsoParts(point.date || point.previousDate);
      if (parts) return `${SHORT_MONTHS[parts.month - 1]} ${parts.day}, ${parts.year}`;
    }
    if (range === COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR) {
      const parts = parseIsoParts(point.date || point.previousDate);
      if (parts) return `${SHORT_MONTHS[parts.month - 1]} ${parts.day}`;
    }
    if (range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK) {
      const wd = SHORT_WEEKDAYS_ISO[(point.day - 1) % 7];
      if (wd) return wd;
    }
    return `Day ${point.day}`;
  }

  // --- Monarch Auth & GraphQL Client ---

  function readDocumentCookie(name) {
    const prefix = `${name}=`;
    for (const part of String(document.cookie || "").split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        try {
          return decodeURIComponent(trimmed.slice(prefix.length));
        } catch (_) {
          return trimmed.slice(prefix.length);
        }
      }
    }
    return null;
  }

  function readAuthTokenFromPersistRoot() {
    try {
      const raw = window.localStorage.getItem("persist:root");
      if (!raw) return null;
      const root = JSON.parse(raw);
      for (const sliceKey of ["user", "auth"]) {
        if (!root[sliceKey]) continue;
        const slice = typeof root[sliceKey] === "string" ? JSON.parse(root[sliceKey]) : root[sliceKey];
        const tok = slice?.token || slice?.authToken || slice?.accessToken;
        if (typeof tok === "string" && tok.trim().length >= 20) {
          return tok.trim();
        }
      }
    } catch (_) {}
    return null;
  }

  function detectInitialSpendingRange() {
    const attrRange = document.documentElement?.getAttribute("data-milkweed-spending-range");
    if (attrRange && COMPARE_OPTIONS.includes(attrRange)) {
      return attrRange;
    }
    try {
      const raw = window.localStorage.getItem("persist:root");
      if (raw) {
        const root = JSON.parse(raw);
        if (root?.dashboard) {
          const dash = typeof root.dashboard === "string" ? JSON.parse(root.dashboard) : root.dashboard;
          const filter = dash?.config?.web?.widgets?.cash_flow?.filter;
          if (typeof filter === "string" && COMPARE_OPTIONS.includes(filter)) {
            return filter;
          }
        }
      }
    } catch (_) {}
    return COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH;
  }

  function inferRangeFromSpendingDom(spendingEl) {
    if (!spendingEl) return null;
    const descEl =
      spendingEl.querySelector('[data-external-id="dashboard-widget-card-description"]') ||
      spendingEl.querySelector('[data-external-id="dashboard-widget-card-header"]');
    const descText = String(descEl?.textContent || "").toLowerCase();
    const fullText = String(spendingEl.textContent || "").toLowerCase();

    if (fullText.includes("average month (last 12 months)")) {
      return COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH;
    }
    if (fullText.includes("this month last year")) {
      return COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR;
    }
    if (fullText.includes("last week") || descText.includes("this week")) {
      return COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK;
    }
    if (fullText.includes("last year") && descText.includes("this year")) {
      return COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR;
    }
    if (fullText.includes("last month") && descText.includes("this month")) {
      return COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH;
    }
    return null;
  }

  function getGraphqlEndpoint() {
    const host = String(window.location?.hostname || "");
    if (host.endsWith("monarchmoney.com")) {
      return "https://api.monarchmoney.com/graphql";
    }
    return "https://api.monarch.com/graphql";
  }

  async function fetchSingleCashFlowChunk(startDate, endDate) {
    const cacheKey = `${startDate}:${endDate}`;
    const cached = aggregateCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return cached.rows;
    }
    if (inFlightRequests.has(cacheKey)) {
      return inFlightRequests.get(cacheKey);
    }

    const promise = (async () => {
      const headers = {
        Accept: "application/json",
        "Content-Type": "application/json",
        "Client-Platform": "web",
      };
      const csrf = readDocumentCookie("csrftoken");
      if (csrf) headers["X-CSRFToken"] = csrf;
      const deviceUuid = readDocumentCookie("monarchDeviceUUID");
      if (deviceUuid) headers["device-uuid"] = deviceUuid;
      const token = readAuthTokenFromPersistRoot();
      if (token) {
        headers.Authorization = token.startsWith("Token ") ? token : `Token ${token}`;
      }

      const payload = JSON.stringify({
        operationName: "Milkweed_GetDailyCashFlowAggregates",
        query: DAILY_CASHFLOW_QUERY,
        variables: {
          filters: {
            startDate,
            endDate,
          },
        },
      });

      const backoffs = [0, 1400, 3000];
      let lastErr = null;
      for (let attempt = 0; attempt < backoffs.length; attempt++) {
        if (backoffs[attempt] > 0) {
          await new Promise((r) => setTimeout(r, backoffs[attempt]));
        }
        const resp = await fetch(getGraphqlEndpoint(), {
          method: "POST",
          credentials: "include",
          headers,
          body: payload,
        });
        if (resp.status === 429 && attempt < backoffs.length - 1) {
          const retryAfterSec = Number(resp.headers?.get?.("retry-after"));
          if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
            await new Promise((r) => setTimeout(r, Math.min(retryAfterSec * 1000, 8000)));
          }
          continue;
        }
        if (!resp.ok) {
          lastErr = new Error(`Monarch API returned ${resp.status}`);
          break;
        }
        const json = await resp.json();
        if (Array.isArray(json?.errors) && json.errors.length > 0 && !json?.data?.byDay) {
          lastErr = new Error(json.errors[0]?.message || "Unable to load cash flow data");
          break;
        }
        const rows = Array.isArray(json?.data?.byDay) ? json.data.byDay : [];
        aggregateCache.set(cacheKey, { ts: Date.now(), rows });
        return rows;
      }
      throw lastErr || new Error("Unable to load cash flow data");
    })();

    inFlightRequests.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  }

  async function fetchDailyCashFlowWindow(startDate, endDate) {
    const chunks = splitIsoWindowIntoYearlyChunks(startDate, endDate, 365);
    if (chunks.length <= 1) {
      return fetchSingleCashFlowChunk(startDate, endDate);
    }
    const byDay = new Map();
    const concurrency = 3;
    for (let i = 0; i < chunks.length; i += concurrency) {
      const slice = chunks.slice(i, i + concurrency);
      const results = await Promise.all(
        slice.map((c) => fetchSingleCashFlowChunk(c.startDate, c.endDate))
      );
      for (const rows of results) {
        for (const r of rows) {
          const day = r?.groupBy?.day;
          if (day) byDay.set(day, r);
        }
      }
    }
    return sortByDayAsc(Array.from(byDay.values()));
  }

  // --- Theme & Styles ---

  function findAnyReferenceWidgetCard() {
    const allCards = document.querySelectorAll('[data-external-id="dashboard-widget-card"]');
    for (const c of allCards) {
      if (!c.hasAttribute("data-milkweed-hidden-native-spending")) {
        return c;
      }
    }
    return findSpendingCard() || null;
  }

  function isDarkTheme(referenceCard) {
    const htmlTheme = document.documentElement?.getAttribute("data-theme");
    if (htmlTheme === "dark") return true;
    if (htmlTheme === "light") return false;
    if (referenceCard) {
      const bg = window.getComputedStyle(referenceCard).backgroundColor;
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg || "");
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128;
      }
    }
    return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches || false;
  }

  function resolveThemePalette(referenceCard) {
    const ref = referenceCard || findAnyReferenceWidgetCard();
    const dark = isDarkTheme(ref);
    const rootStyle = document.documentElement ? window.getComputedStyle(document.documentElement) : null;
    const monarchGreen = rootStyle?.getPropertyValue("--chart-fill-green")?.trim();
    const monarchRed = rootStyle?.getPropertyValue("--chart-fill-red")?.trim();
    const monarchOrange = rootStyle?.getPropertyValue("--chart-fill-orange")?.trim();
    const monarchBlue = rootStyle?.getPropertyValue("--chart-fill-blue")?.trim();
    const cardStyle = ref ? window.getComputedStyle(ref) : null;

    const cardBg =
      cardStyle && cardStyle.backgroundColor && cardStyle.backgroundColor !== "rgba(0, 0, 0, 0)"
        ? cardStyle.backgroundColor
        : dark
        ? "#222220"
        : "#ffffff";
    const cardBorder =
      cardStyle && cardStyle.borderTopColor && cardStyle.borderTopWidth !== "0px"
        ? `${cardStyle.borderTopWidth} ${cardStyle.borderTopStyle || "solid"} ${cardStyle.borderTopColor}`
        : dark
        ? "1px solid rgba(255, 255, 255, 0.08)"
        : "1px solid rgba(25, 25, 24, 0.1)";
    const cardRadius = (cardStyle && cardStyle.borderRadius) || "12px";
    const cardShadow = (cardStyle && cardStyle.boxShadow) || "none";
    const fontFamily =
      (cardStyle && cardStyle.fontFamily) ||
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

    return {
      dark,
      cardBg,
      cardBorder,
      cardRadius,
      cardShadow,
      fontFamily,
      textPrimary: dark ? "#f5f4f1" : "#191918",
      textSecondary: dark ? "#9c9a94" : "#6f6e69",
      divider: dark ? "rgba(255, 255, 255, 0.07)" : "rgba(25, 25, 24, 0.08)",
      gridLine: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(25, 25, 24, 0.08)",
      zeroLine: dark ? "rgba(255, 255, 255, 0.24)" : "rgba(25, 25, 24, 0.22)",
      earningColor: monarchGreen || (dark ? "#29b87a" : "#1f9d6b"),
      spendingOrangeColor: monarchOrange || (dark ? "#ff692d" : "#e5571e"),
      spendingColor: monarchRed || monarchOrange || (dark ? "#f26444" : "#e54d2e"),
      netBarColor: monarchBlue || (dark ? "#38bdf8" : "#0284c7"),
      netLineColor: dark ? "#f5f4f1" : "#191918",
      previousColor: dark ? "#9c9a94" : "#8b8983",
      buttonBorder: dark ? "rgba(255, 255, 255, 0.16)" : "rgba(25, 25, 24, 0.15)",
      buttonHoverBg: dark ? "rgba(255, 255, 255, 0.06)" : "rgba(25, 25, 24, 0.05)",
      menuBg: dark ? "#242422" : "#ffffff",
      menuBorder: dark ? "rgba(255, 255, 255, 0.12)" : "rgba(25, 25, 24, 0.12)",
      menuHeaderBg: dark ? "rgba(255, 255, 255, 0.05)" : "rgba(25, 25, 24, 0.045)",
      menuHoverBg: dark ? "rgba(255, 255, 255, 0.06)" : "rgba(25, 25, 24, 0.05)",
      menuActiveBg: dark ? "rgba(9, 121, 156, 0.34)" : "rgba(9, 121, 156, 0.13)",
      menuActiveText: dark ? "#3cc3f0" : "#066c8e",
      tooltipBg: dark ? "#1c1c1a" : "#ffffff",
      tooltipBorder: dark ? "rgba(255, 255, 255, 0.14)" : "rgba(25, 25, 24, 0.12)",
    };
  }

  function ensureStylesheet() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      /* Hide native Spending card while Milkweed's unified Spending ▾ pulldown card replaces it in-slot */
      [data-milkweed-hidden-native-spending="1"] {
        display: none !important;
      }

      /* Kill Goldi (Monarch AI Assistant) */
      html[data-milkweed-kill-goldi="1"] {
        --goldi-corner-clearance: 0px !important;
        --goldi-corner-width: 0px !important;
        --goldi-drawer-width: 0px !important;
      }
      html[data-milkweed-kill-goldi="1"] [data-external-id="minimized-assistant-button"],
      html[data-milkweed-kill-goldi="1"] [data-testid="assistant-face-hop"],
      html[data-milkweed-kill-goldi="1"] button:has([data-testid="assistant-face-hop"]),
      html[data-milkweed-kill-goldi="1"] div[style*="--goldi-drawer-width"],
      html[data-milkweed-kill-goldi="1"] button[title="Open Monarch assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Open Monarch assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Restore AI Assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label*="Goldi" i],
      html[data-milkweed-kill-goldi="1"] [data-external-id="insights-button"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Ask AI Assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label^="Ask Goldi" i],
      html[data-milkweed-kill-goldi="1"] a[href="/assistant"],
      html[data-milkweed-kill-goldi="1"] a[href^="/assistant/"],
      html[data-milkweed-kill-goldi="1"] li:has(> a[href="/assistant"]),
      html[data-milkweed-kill-goldi="1"] button[aria-label="Toggle Goldi"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Toggle Assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Toggle Assistant panel"],
      html[data-milkweed-kill-goldi="1"] [data-shell-panel]:has([data-goldi-anchor]),
      html[data-milkweed-kill-goldi="1"] [data-shell-panel]:has([data-external-id^="assistant-"]),
      html[data-milkweed-kill-goldi="1"] div[style*="width"]:has(+ [data-shell-panel]:has([data-goldi-anchor])),
      html[data-milkweed-kill-goldi="1"] div[style*="width"]:has(+ [data-shell-panel]:has([data-external-id^="assistant-"])),
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-header"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-controls"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-chat-head"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-overlay-empty-intro"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-disabled-state"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="persistent-assistant-prompt"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="persistent-assistant-opt-in-modal"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="transaction-explain-modal"],
      html[data-milkweed-kill-goldi="1"] [data-goldi-anchor],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-handoff-item"],
      html[data-milkweed-kill-goldi="1"] [data-assistant-handoff],
      html[data-milkweed-kill-goldi="1"] [data-testid="assistant-handoff-goldi"] {
        display: none !important;
      }

      .mw-monarch-card {
        box-sizing: border-box;
        width: 100%;
        position: relative;
      }
      .mw-monarch-card * {
        box-sizing: border-box;
      }
      .mw-earn-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        min-height: 56px;
        padding: 12px 20px;
        gap: 12px;
      }
      .mw-earn-title-group {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 2px 8px;
        min-width: 0;
        flex: 1;
        position: relative;
      }
      .mw-mode-pulldown-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 3px 8px 3px 6px;
        margin-left: -6px;
        border: 1px solid transparent;
        border-radius: 8px;
        background: transparent;
        font-family: inherit;
        font-size: 16px;
        font-weight: 600;
        line-height: 1.35;
        letter-spacing: -0.01em;
        cursor: pointer;
        transition: background-color 120ms ease, border-color 120ms ease;
      }
      .mw-mode-pulldown-btn:focus-visible {
        outline: 2px solid #3cc3f0;
        outline-offset: 2px;
      }
      .mw-mode-pulldown-chevron {
        display: inline-flex;
        opacity: 0.72;
        transition: transform 140ms ease;
      }
      .mw-mode-pulldown-btn[aria-expanded="true"] .mw-mode-pulldown-chevron {
        transform: rotate(180deg);
      }
      .mw-earn-subtitle {
        font-size: 14px;
        font-weight: 400;
        line-height: 1.35;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .mw-earn-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        position: relative;
        flex-shrink: 0;
      }
      .mw-earn-menu-btn {
        width: 34px;
        height: 34px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: transparent;
        cursor: pointer;
        padding: 0;
        transition: background-color 120ms ease;
      }
      .mw-earn-menu-btn:focus-visible {
        outline: 2px solid #3cc3f0;
        outline-offset: 2px;
      }
      .mw-earn-menu-popover {
        position: fixed;
        inset: auto;
        margin: 0;
        z-index: 9999;
        width: 262px;
        padding: 6px;
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36), 0 2px 8px rgba(0, 0, 0, 0.18);
      }
      .mw-earn-menu-popover.is-mode-menu {
        width: 244px;
      }
      .mw-earn-menu-popover[hidden] {
        display: none !important;
      }
      .mw-earn-menu-header {
        padding: 8px 12px;
        margin-bottom: 4px;
        border-radius: 8px;
        font-size: 13px;
        font-weight: 500;
      }
      .mw-earn-menu-item {
        display: flex;
        width: 100%;
        align-items: center;
        gap: 8px;
        border: 0;
        background: transparent;
        text-align: left;
        text-decoration: none;
        padding: 9px 12px;
        border-radius: 8px;
        font-size: 14px;
        font-weight: 400;
        line-height: 1.3;
        cursor: pointer;
        font-family: inherit;
        transition: background-color 100ms ease, color 100ms ease;
      }
      .mw-earn-menu-item[role="menuitemradio"]::before {
        content: "";
        flex: none;
        inline-size: 14px;
        font-weight: 600;
      }
      .mw-earn-menu-item[role="menuitemradio"][aria-checked="true"]::before {
        content: "✓" / "";
      }
      .mw-earn-menu-item + .mw-earn-menu-item {
        margin-top: 2px;
      }
      .mw-earn-menu-item:focus-visible {
        outline: 2px solid #3cc3f0;
        outline-offset: -2px;
      }
      .mw-menu-sep {
        border: 0;
        height: 1px;
        margin: 5px 6px;
        background: rgba(128, 128, 128, 0.2);
      }
      .mw-menu-link-hint {
        margin-inline-start: auto;
        opacity: 0.7;
        font-size: 12.5px;
      }
      .mw-earn-body {
        padding: 16px 20px 18px 20px;
        position: relative;
      }
      .mw-earn-chart-stage {
        position: relative;
        width: 100%;
        height: 202px;
        user-select: none;
      }
      .mw-earn-chart-stage.is-mirror-stage {
        height: 244px;
      }
      .mw-earn-legend-bar {
        display: inline-block;
        width: 9px;
        height: 9px;
        border-radius: 2px;
      }
      .mw-earn-legend {
        display: flex;
        align-items: center;
        justify-content: center;
        flex-wrap: wrap;
        gap: 6px 16px;
        margin-top: 8px;
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1.3;
      }
      .mw-earn-legend-item {
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      .mw-earn-legend-dash {
        display: inline-block;
        width: 10px;
        height: 2px;
        border-radius: 1px;
      }
      .mw-earn-legend-dash-dotted {
        display: inline-block;
        width: 11px;
        height: 0;
        border-top: 2px dashed currentColor;
      }
      .mw-earn-tooltip {
        position: absolute;
        pointer-events: none;
        z-index: 20;
        min-width: 214px;
        padding: 10px 12px;
        border-radius: 10px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        font-size: 12.5px;
        line-height: 1.35;
      }
      .mw-earn-tooltip[hidden] {
        display: none !important;
      }
      .mw-earn-tooltip-title {
        font-weight: 600;
        margin-bottom: 6px;
      }
      .mw-earn-tooltip-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        font-variant-numeric: tabular-nums;
      }
      .mw-earn-tooltip-row + .mw-earn-tooltip-row {
        margin-top: 4px;
      }
      .mw-earn-tooltip-divider {
        height: 1px;
        margin: 6px 0;
      }
      .mw-earn-tooltip-label {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .mw-earn-tooltip-dot {
        width: 7px;
        height: 7px;
        border-radius: 999px;
        flex-shrink: 0;
      }
      .mw-earn-tooltip-dot-hollow {
        width: 7px;
        height: 7px;
        border-radius: 999px;
        flex-shrink: 0;
        background: transparent;
        border: 1.75px solid currentColor;
      }
      .mw-earn-status {
        height: 202px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 13.5px;
      }
      #${CUSTOMIZE_GROUP_ID} {
        display: flex;
        flex-direction: column;
      }
      .mw-cust-fallback-switch {
        position: relative;
        width: 42px;
        height: 24px;
        border-radius: 999px;
        border: 0;
        padding: 0;
        cursor: pointer;
        transition: background-color 150ms ease;
        flex-shrink: 0;
      }
      .mw-cust-fallback-thumb {
        position: absolute;
        top: 3px;
        left: 3px;
        width: 18px;
        height: 18px;
        border-radius: 999px;
        background: #ffffff;
        transition: transform 150ms ease;
      }
      .mw-cust-fallback-switch[aria-checked="true"] .mw-cust-fallback-thumb {
        transform: translateX(18px);
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function isOnDashboardRoute() {
    const path = String(window.location?.pathname || "");
    return path === "/dashboard" || path.startsWith("/dashboard/");
  }

  function findSpendingCard() {
    const direct = document.querySelector('[data-external-id="cash-flow-dashboard-widget"]');
    if (direct) return direct;
    const cards = document.querySelectorAll('[data-external-id="dashboard-widget-card"]');
    for (const card of cards) {
      const titleEl = card.querySelector('[data-external-id="dashboard-widget-card-title"]');
      if (titleEl && titleEl.textContent?.trim() === "Spending") {
        return card;
      }
    }
    return null;
  }

  function resolveCashFlowHref() {
    const spendingLink = findSpendingCard()?.querySelector(
      '[data-external-id="dashboard-widget-card-title"] a, a[data-external-id="dashboard-widget-card-title"]'
    );
    return spendingLink?.getAttribute("href") || "/cash-flow";
  }

  function navigateSpa(href) {
    if (!href) return;
    try {
      window.history.pushState({}, "", href);
      window.dispatchEvent(new PopStateEvent("popstate"));
    } catch (_) {
      window.location.assign(href);
    }
  }

  function createSvgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        el.setAttribute(k, String(v));
      }
    }
    return el;
  }

  function modeTitle(mode) {
    const found = MODE_OPTIONS.find((m) => m.key === mode);
    return found ? found.label : "Spending";
  }

  function activeSeriesForMode() {
    if (widget.selectedMode === CHART_MODES.EARNING) return widget.earningSeries;
    if (widget.selectedMode === CHART_MODES.EARNING_VS_SPENDING) return widget.evsSeries;
    return widget.spendingSeries;
  }

  // --- Menu Positioning & Keyboard Focus Helpers ---

  function positionMenuViewportAware(triggerBtn, menuEl, align = "end") {
    const rect = triggerBtn.getBoundingClientRect();
    const menuWidth = menuEl.offsetWidth || (align === "start" ? 244 : 262);
    const estHeight = menuEl.offsetHeight || 260;
    const gap = 6;
    const margin = 10;

    let left = align === "start" ? rect.left : rect.right - menuWidth;
    if (left < margin) left = margin;
    if (left + menuWidth > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - menuWidth - margin);
    }

    let top = rect.bottom + gap;
    if (top + estHeight > window.innerHeight - margin && rect.top - gap - estHeight >= margin) {
      top = rect.top - gap - estHeight;
    }

    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(Math.max(margin, top))}px`;
  }

  function closeMenus({ restoreFocusTo = null } = {}) {
    const cardEl = document.getElementById(widget.cardId);
    widget.modeMenuOpen = false;
    widget.compareMenuOpen = false;
    if (!cardEl) return;

    const modeMenu = cardEl.querySelector(".mw-mode-menu-popover");
    const modeBtn = cardEl.querySelector(".mw-mode-pulldown-btn");
    const compareMenu = cardEl.querySelector(".mw-compare-menu-popover");
    const compareBtn = cardEl.querySelector(".mw-earn-menu-btn");

    if (modeMenu) modeMenu.hidden = true;
    if (modeBtn) modeBtn.setAttribute("aria-expanded", "false");
    if (compareMenu) compareMenu.hidden = true;
    if (compareBtn) compareBtn.setAttribute("aria-expanded", "false");

    if (restoreFocusTo === "mode") modeBtn?.focus();
    if (restoreFocusTo === "compare") compareBtn?.focus();
  }

  function openModeMenu({ focusFirst = false } = {}) {
    const cardEl = document.getElementById(widget.cardId);
    if (!cardEl) return;
    closeMenus();
    const menuEl = cardEl.querySelector(".mw-mode-menu-popover");
    const btnEl = cardEl.querySelector(".mw-mode-pulldown-btn");
    if (!menuEl || !btnEl) return;

    widget.modeMenuOpen = true;
    menuEl.hidden = false;
    btnEl.setAttribute("aria-expanded", "true");
    renderAllMenuStates(cardEl);
    positionMenuViewportAware(btnEl, menuEl, "start");
    if (focusFirst) {
      const target =
        menuEl.querySelector('[aria-checked="true"]') ||
        menuEl.querySelector("button, a[href]");
      target?.focus({ preventScroll: true });
    }
  }

  function openCompareMenu({ focusFirst = false } = {}) {
    const cardEl = document.getElementById(widget.cardId);
    if (!cardEl) return;
    closeMenus();
    const menuEl = cardEl.querySelector(".mw-compare-menu-popover");
    const btnEl = cardEl.querySelector(".mw-earn-menu-btn");
    if (!menuEl || !btnEl) return;

    widget.compareMenuOpen = true;
    menuEl.hidden = false;
    btnEl.setAttribute("aria-expanded", "true");
    renderAllMenuStates(cardEl);
    positionMenuViewportAware(btnEl, menuEl, "end");
    if (focusFirst) {
      const target =
        menuEl.querySelector('[aria-checked="true"]') ||
        menuEl.querySelector('[role="menuitemradio"]');
      target?.focus({ preventScroll: true });
    }
  }

  function wireMenuKeyboardNavigation(popoverEl, menuKind) {
    if (!("focusGroup" in HTMLElement.prototype)) {
      popoverEl.setAttribute("role", "menu");
      popoverEl.querySelectorAll("a[href]:not([role]), button:not([role])").forEach((item) => {
        item.setAttribute("role", "menuitem");
      });
    }
    popoverEl.addEventListener("keydown", (e) => {
      const items = Array.from(popoverEl.querySelectorAll("button, a[href]")).filter(
        (el) => !el.disabled && el.getAttribute("aria-disabled") !== "true"
      );
      if (!items.length) return;
      const idx = items.indexOf(document.activeElement);
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenus({ restoreFocusTo: menuKind });
      } else if (e.key === "Tab") {
        closeMenus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextIdx = idx < 0 ? 0 : (idx + 1) % items.length;
        items[nextIdx].focus({ preventScroll: true });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prevIdx = idx <= 0 ? items.length - 1 : idx - 1;
        items[prevIdx].focus({ preventScroll: true });
      } else if (e.key === "Home") {
        e.preventDefault();
        items[0].focus({ preventScroll: true });
      } else if (e.key === "End") {
        e.preventDefault();
        items[items.length - 1].focus({ preventScroll: true });
      }
    });
  }

  function renderAllMenuStates(cardEl) {
    const palette = resolveThemePalette();
    const cashHref = resolveCashFlowHref();

    const modeMenu = cardEl.querySelector(".mw-mode-menu-popover");
    if (modeMenu) {
      modeMenu.style.backgroundColor = palette.menuBg;
      modeMenu.style.border = `1px solid ${palette.menuBorder}`;
      modeMenu.style.color = palette.textPrimary;

      modeMenu.querySelectorAll('[role="menuitemradio"]').forEach((btn) => {
        const val = btn.getAttribute("data-mode-value");
        const active = val === widget.selectedMode;
        btn.setAttribute("aria-checked", active ? "true" : "false");
        btn.style.backgroundColor = active ? palette.menuActiveBg : "transparent";
        btn.style.color = active ? palette.menuActiveText : palette.textPrimary;
        btn.style.fontWeight = active ? "500" : "400";
      });

      const cashLink = modeMenu.querySelector(".mw-cashflow-link");
      if (cashLink) {
        cashLink.href = cashHref;
        cashLink.style.color = palette.textPrimary;
      }
    }

    const compareMenu = cardEl.querySelector(".mw-compare-menu-popover");
    if (compareMenu) {
      compareMenu.style.backgroundColor = palette.menuBg;
      compareMenu.style.border = `1px solid ${palette.menuBorder}`;
      compareMenu.style.color = palette.textPrimary;

      const headerEl = compareMenu.querySelector(".mw-earn-menu-header");
      if (headerEl) {
        headerEl.style.backgroundColor = palette.menuHeaderBg;
        headerEl.style.color = palette.textSecondary;
      }

      compareMenu.querySelectorAll('[role="menuitemradio"]').forEach((btn) => {
        const val = btn.getAttribute("data-range-value");
        const active = val === widget.selectedRange;
        btn.setAttribute("aria-checked", active ? "true" : "false");
        btn.style.backgroundColor = active ? palette.menuActiveBg : "transparent";
        btn.style.color = active ? palette.menuActiveText : palette.textPrimary;
        btn.style.fontWeight = active ? "500" : "400";
      });
    }
  }

  // --- Card Mounting & Unmounting ---

  function restoreNativeSpendingCard() {
    const hiddenCards = document.querySelectorAll('[data-milkweed-hidden-native-spending="1"]');
    hiddenCards.forEach((el) => el.removeAttribute("data-milkweed-hidden-native-spending"));
  }

  function unmountPulldownCard() {
    if (widget.resizeObserver) {
      widget.resizeObserver.disconnect();
      widget.resizeObserver = null;
    }
    widget.modeMenuOpen = false;
    widget.compareMenuOpen = false;
    const el = document.getElementById(widget.cardId);
    if (el) el.remove();
    document.getElementById(LEGACY_EARNING_CARD_ID)?.remove();
    document.getElementById(LEGACY_EVS_CARD_ID)?.remove();
    restoreNativeSpendingCard();
  }

  function buildPulldownCardDom() {
    const card = document.createElement("section");
    card.id = widget.cardId;
    card.className = "mw-monarch-card";
    card.setAttribute("data-external-id", widget.externalId);
    card.setAttribute("aria-label", `${modeTitle(widget.selectedMode)} comparison`);

    const header = document.createElement("div");
    header.className = "mw-earn-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "mw-earn-title-group";

    // Left pull-down trigger: "Spending ▾" / "Earning ▾" / "Earning versus Spending ▾"
    const modeBtnId = "mw-mode-pulldown-trigger";
    const modeBtn = document.createElement("button");
    modeBtn.id = modeBtnId;
    modeBtn.type = "button";
    modeBtn.className = "mw-mode-pulldown-btn";
    modeBtn.setAttribute("aria-haspopup", "menu");
    modeBtn.setAttribute("aria-expanded", "false");
    modeBtn.setAttribute("aria-label", "Select chart view");

    const modeLabel = document.createElement("span");
    modeLabel.className = "mw-mode-pulldown-label";
    modeLabel.textContent = modeTitle(widget.selectedMode);

    const chevronWrap = document.createElement("span");
    chevronWrap.className = "mw-mode-pulldown-chevron";
    chevronWrap.setAttribute("aria-hidden", "true");
    const chevronSvg = createSvgEl("svg", {
      width: "13",
      height: "13",
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    });
    chevronSvg.appendChild(createSvgEl("path", { d: "M4 6l4 4 4-4" }));
    chevronWrap.appendChild(chevronSvg);
    modeBtn.append(modeLabel, chevronWrap);

    // Immediately-following mode menu popover (avoids implicit aria-details)
    const modePopover = document.createElement("div");
    modePopover.className = "mw-earn-menu-popover is-mode-menu mw-mode-menu-popover";
    modePopover.setAttribute("focusgroup", "menu nomemory");
    modePopover.setAttribute("aria-labelledby", modeBtnId);
    modePopover.hidden = true;

    const modeRadioGroup = document.createElement("div");
    modeRadioGroup.setAttribute("role", "group");
    modeRadioGroup.setAttribute("aria-label", "Chart view");

    MODE_OPTIONS.forEach((opt) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "mw-earn-menu-item";
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("data-mode-value", opt.key);
      item.setAttribute("aria-checked", opt.key === widget.selectedMode ? "true" : "false");
      item.textContent = opt.label;

      item.addEventListener("pointermove", () => {
        item.focus({ preventScroll: true });
      });
      item.addEventListener("mouseenter", () => {
        const palette = resolveThemePalette();
        if (opt.key !== widget.selectedMode) {
          item.style.backgroundColor = palette.menuHoverBg;
        }
      });
      item.addEventListener("mouseleave", () => {
        const palette = resolveThemePalette();
        item.style.backgroundColor =
          opt.key === widget.selectedMode ? palette.menuActiveBg : "transparent";
      });
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        const keyboardActivated = e.detail === 0;
        closeMenus({ restoreFocusTo: keyboardActivated ? "mode" : null });
        if (widget.selectedMode !== opt.key) {
          widget.selectedMode = opt.key;
          saveLocalPrefs({ selectedMode: opt.key });
          renderWidgetChartBody();
        }
      });
      modeRadioGroup.appendChild(item);
    });
    modePopover.appendChild(modeRadioGroup);

    const modeSep = document.createElement("hr");
    modeSep.className = "mw-menu-sep";
    modeSep.setAttribute("aria-hidden", "true");
    modePopover.appendChild(modeSep);

    const cashLink = document.createElement("a");
    cashLink.className = "mw-earn-menu-item mw-cashflow-link";
    cashLink.href = resolveCashFlowHref();
    const cashLinkLabel = document.createElement("span");
    cashLinkLabel.textContent = "Open Cash Flow";
    const cashLinkHint = document.createElement("span");
    cashLinkHint.className = "mw-menu-link-hint";
    cashLinkHint.setAttribute("aria-hidden", "true");
    cashLinkHint.textContent = "↗";
    cashLink.append(cashLinkLabel, cashLinkHint);
    cashLink.addEventListener("pointermove", () => {
      cashLink.focus({ preventScroll: true });
    });
    cashLink.addEventListener("mouseenter", () => {
      cashLink.style.backgroundColor = resolveThemePalette().menuHoverBg;
    });
    cashLink.addEventListener("mouseleave", () => {
      cashLink.style.backgroundColor = "transparent";
    });
    cashLink.addEventListener("click", (e) => {
      const href = resolveCashFlowHref();
      cashLink.href = href;
      closeMenus();
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      navigateSpa(href);
    });
    modePopover.appendChild(cashLink);
    wireMenuKeyboardNavigation(modePopover, "mode");

    modeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const keyboardOpen = e.detail === 0;
      if (widget.modeMenuOpen) {
        closeMenus({ restoreFocusTo: keyboardOpen ? "mode" : null });
      } else {
        openModeMenu({ focusFirst: keyboardOpen });
      }
    });
    modeBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        openModeMenu({ focusFirst: true });
      }
    });
    modeBtn.addEventListener("mouseenter", () => {
      modeBtn.style.backgroundColor = resolveThemePalette().buttonHoverBg;
    });
    modeBtn.addEventListener("mouseleave", () => {
      modeBtn.style.backgroundColor = "transparent";
    });

    const subtitle = document.createElement("span");
    subtitle.className = "mw-earn-subtitle";
    subtitle.textContent = COMPARE_META[widget.selectedRange].headerSuffix;

    titleGroup.append(modeBtn, modePopover, subtitle);

    // Right Compare (...) trigger & menu
    const actions = document.createElement("div");
    actions.className = "mw-earn-actions";

    const compareBtnId = "mw-compare-menu-trigger";
    const menuBtn = document.createElement("button");
    menuBtn.id = compareBtnId;
    menuBtn.type = "button";
    menuBtn.className = "mw-earn-menu-btn";
    menuBtn.setAttribute("aria-label", "Compare timeframe options");
    menuBtn.setAttribute("aria-haspopup", "menu");
    menuBtn.setAttribute("aria-expanded", "false");

    const dotsSvg = createSvgEl("svg", {
      width: "16",
      height: "16",
      viewBox: "0 0 16 16",
      fill: "currentColor",
      "aria-hidden": "true",
    });
    for (const cx of [3.25, 8, 12.75]) {
      dotsSvg.appendChild(createSvgEl("circle", { cx, cy: 8, r: 1.35 }));
    }
    menuBtn.appendChild(dotsSvg);

    const comparePopover = document.createElement("div");
    comparePopover.className = "mw-earn-menu-popover mw-compare-menu-popover";
    comparePopover.setAttribute("focusgroup", "menu nomemory");
    comparePopover.setAttribute("aria-labelledby", compareBtnId);
    comparePopover.hidden = true;

    const menuHeader = document.createElement("div");
    menuHeader.className = "mw-earn-menu-header";
    menuHeader.setAttribute("aria-hidden", "true");
    menuHeader.textContent = "Compare";
    comparePopover.appendChild(menuHeader);

    const appendCompareOptionGroup = (groupLabel, optionsList) => {
      const grp = document.createElement("div");
      grp.setAttribute("role", "group");
      grp.setAttribute("aria-label", groupLabel);
      optionsList.forEach((optLabel) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "mw-earn-menu-item";
        item.setAttribute("role", "menuitemradio");
        item.setAttribute("data-range-value", optLabel);
        item.setAttribute("aria-checked", optLabel === widget.selectedRange ? "true" : "false");
        item.textContent = optLabel;

        item.addEventListener("pointermove", () => {
          item.focus({ preventScroll: true });
        });
        item.addEventListener("mouseenter", () => {
          const palette = resolveThemePalette();
          if (optLabel !== widget.selectedRange) {
            item.style.backgroundColor = palette.menuHoverBg;
          }
        });
        item.addEventListener("mouseleave", () => {
          const palette = resolveThemePalette();
          item.style.backgroundColor =
            optLabel === widget.selectedRange ? palette.menuActiveBg : "transparent";
        });
        item.addEventListener("click", (e) => {
          e.stopPropagation();
          const keyboardActivated = e.detail === 0;
          closeMenus({ restoreFocusTo: keyboardActivated ? "compare" : null });
          if (widget.selectedRange !== optLabel) {
            widget.selectedRange = optLabel;
            saveLocalPrefs({ selectedRange: optLabel });
            refreshWidgetData();
          }
        });
        grp.appendChild(item);
      });
      comparePopover.appendChild(grp);
    };

    appendCompareOptionGroup("Standard timeframes", STANDARD_COMPARE_OPTIONS);
    const compareSep = document.createElement("hr");
    compareSep.className = "mw-menu-sep";
    compareSep.setAttribute("aria-hidden", "true");
    comparePopover.appendChild(compareSep);
    appendCompareOptionGroup("Multi-year comparisons", MULTI_YEAR_COMPARE_OPTIONS);
    wireMenuKeyboardNavigation(comparePopover, "compare");

    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const keyboardOpen = e.detail === 0;
      if (widget.compareMenuOpen) {
        closeMenus({ restoreFocusTo: keyboardOpen ? "compare" : null });
      } else {
        openCompareMenu({ focusFirst: keyboardOpen });
      }
    });
    menuBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        openCompareMenu({ focusFirst: true });
      }
    });
    menuBtn.addEventListener("mouseenter", () => {
      menuBtn.style.backgroundColor = resolveThemePalette().buttonHoverBg;
    });
    menuBtn.addEventListener("mouseleave", () => {
      menuBtn.style.backgroundColor = "transparent";
    });

    actions.append(menuBtn, comparePopover);
    header.append(titleGroup, actions);

    const body = document.createElement("div");
    body.className = "mw-earn-body";

    const stage = document.createElement("div");
    stage.className = "mw-earn-chart-stage";

    const tooltip = document.createElement("div");
    tooltip.className = "mw-earn-tooltip";
    tooltip.hidden = true;

    const legend = document.createElement("div");
    legend.className = "mw-earn-legend";

    body.append(stage, tooltip, legend);
    card.append(header, body);
    return card;
  }

  function applyCardChromeStyles(card, refCard) {
    const palette = resolveThemePalette(refCard);
    const titleText = modeTitle(widget.selectedMode);
    card.setAttribute("aria-label", `${titleText} comparison`);
    card.style.backgroundColor = palette.cardBg;
    card.style.border = palette.cardBorder;
    card.style.borderRadius = palette.cardRadius;
    card.style.boxShadow = palette.cardShadow;
    card.style.fontFamily = palette.fontFamily;
    card.style.color = palette.textPrimary;

    const header = card.querySelector(".mw-earn-header");
    if (header) {
      header.style.borderBottom = `1px solid ${palette.divider}`;
    }

    const modeBtn = card.querySelector(".mw-mode-pulldown-btn");
    const modeLabel = card.querySelector(".mw-mode-pulldown-label");
    if (modeBtn) modeBtn.style.color = palette.textPrimary;
    if (modeLabel) modeLabel.textContent = titleText;

    const subtitleEl = card.querySelector(".mw-earn-subtitle");
    if (subtitleEl) {
      const meta = COMPARE_META[widget.selectedRange];
      const data = activeSeriesForMode();
      const lastPt = findLastCurrentPoint(data, widget.selectedMode);

      if (widget.selectedMode === CHART_MODES.EARNING_VS_SPENDING) {
        if (lastPt && typeof lastPt.netBalance === "number") {
          const net = lastPt.netBalance;
          subtitleEl.style.color = net >= 0 ? palette.earningColor : palette.spendingColor;
          subtitleEl.textContent = `${formatSignedCurrencyFull(net)} net ${meta.headerSuffix}`;
        } else {
          subtitleEl.style.color = palette.textSecondary;
          subtitleEl.textContent = widget.isLoading ? meta.headerSuffix : `$0.00 net ${meta.headerSuffix}`;
        }
      } else {
        subtitleEl.style.color = palette.textSecondary;
        if (lastPt && typeof lastPt.balance === "number") {
          subtitleEl.textContent = `${formatCurrencyFull(lastPt.balance)} ${meta.headerSuffix}`;
        } else if (widget.isLoading) {
          subtitleEl.textContent = meta.headerSuffix;
        } else {
          subtitleEl.textContent = `$0.00 ${meta.headerSuffix}`;
        }
      }
    }

    const menuBtn = card.querySelector(".mw-earn-menu-btn");
    if (menuBtn) {
      menuBtn.style.border = `1px solid ${palette.buttonBorder}`;
      menuBtn.style.color = palette.textSecondary;
    }

    renderAllMenuStates(card);
  }

  function syncDashboardCardsMounted() {
    document.getElementById(LEGACY_EARNING_CARD_ID)?.remove();
    document.getElementById(LEGACY_EVS_CARD_ID)?.remove();

    if (!prefs.enableEvsChart || !isOnDashboardRoute()) {
      unmountPulldownCard();
      return;
    }

    const spendingCard = findSpendingCard();
    if (!spendingCard || !spendingCard.parentElement) {
      unmountPulldownCard();
      return;
    }

    observeSpendingCardDom(spendingCard);
    ensureStylesheet();

    spendingCard.setAttribute("data-milkweed-hidden-native-spending", "1");

    let card = document.getElementById(widget.cardId);
    const isNew = !card;
    if (!card) {
      card = buildPulldownCardDom();
    }

    const hostParent = spendingCard.parentElement;
    if (card.parentElement !== hostParent || card.previousElementSibling !== spendingCard) {
      spendingCard.insertAdjacentElement("afterend", card);
    }
    card.style.marginTop = "0px";

    if (!widget.resizeObserver && typeof ResizeObserver === "function") {
      const stage = card.querySelector(".mw-earn-chart-stage");
      if (stage) {
        widget.resizeObserver = new ResizeObserver(() => {
          renderWidgetChartBody();
        });
        widget.resizeObserver.observe(stage);
      }
    }

    applyCardChromeStyles(card, findAnyReferenceWidgetCard());
    if (isNew) {
      refreshWidgetData();
    }
  }

  // --- SVG Chart Rendering (Spending, Earning, and Mirror-Image Earning versus Spending) ---

  function appendLegendEntry(legendEl, labelText, color, styleKind = "solid") {
    const item = document.createElement("span");
    item.className = "mw-earn-legend-item";
    item.style.color = color;
    const sw = document.createElement("span");
    if (styleKind === "dashed") {
      sw.className = "mw-earn-legend-dash-dotted";
      sw.style.color = color;
    } else if (styleKind === "bar") {
      sw.className = "mw-earn-legend-bar";
      sw.style.backgroundColor = color;
    } else {
      sw.className = "mw-earn-legend-dash";
      sw.style.backgroundColor = color;
    }
    item.appendChild(sw);
    item.appendChild(document.createTextNode(labelText));
    legendEl.appendChild(item);
  }

  function downsamplePathPoints(points, maxVertices = 365) {
    if (points.length <= maxVertices) return points;
    const stride = Math.ceil(points.length / maxVertices);
    return points.filter((_, idx) => idx % stride === 0 || idx === points.length - 1);
  }

  function renderWidgetChartBody() {
    const card = document.getElementById(widget.cardId);
    if (!card) return;
    const refCard = findAnyReferenceWidgetCard();
    applyCardChromeStyles(card, refCard);
    const palette = resolveThemePalette(refCard);

    const stage = card.querySelector(".mw-earn-chart-stage");
    const tooltip = card.querySelector(".mw-earn-tooltip");
    const legend = card.querySelector(".mw-earn-legend");
    if (!stage || !tooltip || !legend) return;

    const isEvs = widget.selectedMode === CHART_MODES.EARNING_VS_SPENDING;
    const isSpending = widget.selectedMode === CHART_MODES.SPENDING;
    const primarySingleColor = isSpending ? palette.spendingOrangeColor : palette.earningColor;
    const singleMetricLabel = isSpending ? "Spending" : "Earning";

    stage.classList.toggle("is-mirror-stage", isEvs);
    while (stage.firstChild) stage.removeChild(stage.firstChild);
    while (legend.firstChild) legend.removeChild(legend.firstChild);
    tooltip.hidden = true;

    const meta = COMPARE_META[widget.selectedRange];
    const data = activeSeriesForMode();

    if (widget.isLoading && data.length === 0) {
      const status = document.createElement("div");
      status.className = "mw-earn-status";
      if (isEvs) status.style.height = "244px";
      status.style.color = palette.textSecondary;
      status.textContent = `Loading ${modeTitle(widget.selectedMode).toLowerCase()} data…`;
      stage.appendChild(status);
      return;
    }

    if (widget.errorText && data.length === 0) {
      const status = document.createElement("div");
      status.className = "mw-earn-status";
      if (isEvs) status.style.height = "244px";
      status.style.color = palette.textSecondary;
      status.textContent = widget.errorText;
      stage.appendChild(status);
      return;
    }

    if (!isEvs) {
      appendLegendEntry(legend, meta.currentPeriodLegend, primarySingleColor, "solid");
      appendLegendEntry(legend, meta.previousPeriodLegend, palette.previousColor, "solid");
    } else {
      appendLegendEntry(legend, `+Earning (${meta.currentPeriodLegend})`, palette.earningColor, "solid");
      appendLegendEntry(legend, `-Spending (${meta.currentPeriodLegend})`, palette.spendingColor, "solid");
      appendLegendEntry(legend, `Net (${meta.currentPeriodLegend})`, palette.netBarColor, "bar");
      appendLegendEntry(legend, `Net (${meta.previousPeriodLegend})`, palette.previousColor, "dashed");
    }

    const width = Math.max(260, Math.floor(stage.clientWidth || 480));
    const height = isEvs ? 244 : 202;

    let maxVal = 0;
    for (const pt of data) {
      if (!isEvs) {
        if (typeof pt.balance === "number" && pt.balance > maxVal) maxVal = pt.balance;
        if (typeof pt.previousBalance === "number" && pt.previousBalance > maxVal) {
          maxVal = pt.previousBalance;
        }
      } else {
        for (const k of [
          "earningBalance",
          "spendingBalance",
          "previousEarningBalance",
          "previousSpendingBalance",
          "netBalance",
          "previousNetBalance",
        ]) {
          if (typeof pt[k] === "number" && Math.abs(pt[k]) > maxVal) {
            maxVal = Math.abs(pt[k]);
          }
        }
      }
    }

    const yTicks = isEvs
      ? computeNiceSymmetricYAxisTicks(maxVal)
      : computeNiceYAxisTicks(maxVal);
    const yMin = yTicks[0];
    const yMax = yTicks[yTicks.length - 1] || 1000;
    const ySpan = Math.max(1, yMax - yMin);

    const maxLabelLen = yTicks.reduce(
      (m, v) => Math.max(m, formatCurrencyAxis(v).length + (isEvs && v > 0 ? 1 : 0)),
      3
    );
    const padLeft = Math.max(50, maxLabelLen * 7 + 16);
    const padRight = 14;
    const padTop = 10;
    const padBottom = 28;
    const plotW = Math.max(80, width - padLeft - padRight);
    const plotH = Math.max(80, height - padTop - padBottom);

    const totalDays = Math.max(1, data.length);
    const xForDay = (day) =>
      totalDays <= 1 ? padLeft + plotW / 2 : padLeft + ((day - 1) / (totalDays - 1)) * plotW;
    const yForVal = (val) => padTop + plotH - ((val - yMin) / ySpan) * plotH;

    const svg = createSvgEl("svg", {
      width: String(width),
      height: String(height),
      viewBox: `0 0 ${width} ${height}`,
      style: "display: block; overflow: visible;",
    });

    const defs = createSvgEl("defs");
    const primaryGradId = `mw-primary-grad-${widget.selectedMode}`;
    const primaryGrad = createSvgEl("linearGradient", {
      id: primaryGradId,
      x1: "0",
      y1: "0",
      x2: "0",
      y2: "1",
    });
    primaryGrad.appendChild(
      createSvgEl("stop", {
        offset: "0%",
        "stop-color": isEvs ? palette.earningColor : primarySingleColor,
        "stop-opacity": palette.dark ? "0.28" : "0.2",
      })
    );
    primaryGrad.appendChild(
      createSvgEl("stop", {
        offset: "100%",
        "stop-color": isEvs ? palette.earningColor : primarySingleColor,
        "stop-opacity": "0.04",
      })
    );
    defs.appendChild(primaryGrad);

    const spendGradId = "mw-spend-mirror-grad";
    if (isEvs) {
      const spendGrad = createSvgEl("linearGradient", {
        id: spendGradId,
        x1: "0",
        y1: "0",
        x2: "0",
        y2: "1",
      });
      spendGrad.appendChild(
        createSvgEl("stop", {
          offset: "0%",
          "stop-color": palette.spendingColor,
          "stop-opacity": "0.05",
        })
      );
      spendGrad.appendChild(
        createSvgEl("stop", {
          offset: "100%",
          "stop-color": palette.spendingColor,
          "stop-opacity": palette.dark ? "0.26" : "0.18",
        })
      );
      defs.appendChild(spendGrad);
    }
    svg.appendChild(defs);

    for (const tickVal of yTicks) {
      const y = Math.round(yForVal(tickVal)) + 0.5;
      const isZeroCenter = isEvs && tickVal === 0;
      svg.appendChild(
        createSvgEl("line", {
          x1: padLeft,
          y1: y,
          x2: padLeft + plotW,
          y2: y,
          stroke: isZeroCenter ? palette.zeroLine : palette.gridLine,
          "stroke-width": isZeroCenter ? "1.25" : "1",
        })
      );
      const label = createSvgEl("text", {
        x: padLeft - 10,
        y: y + 4,
        "text-anchor": "end",
        fill: isZeroCenter ? palette.textPrimary : palette.textSecondary,
        "font-size": "12",
        "font-weight": isZeroCenter ? "500" : "400",
      });
      label.textContent =
        isEvs && tickVal > 0 ? `+${formatCurrencyAxis(tickVal)}` : formatCurrencyAxis(tickVal);
      svg.appendChild(label);
    }

    const xTicks = computeXAxisTicks(data, widget.selectedRange);
    for (const xt of xTicks) {
      const x = xForDay(xt.day);
      const textEl = createSvgEl("text", {
        x,
        y: padTop + plotH + 20,
        "text-anchor": "middle",
        fill: palette.textSecondary,
        "font-size": "12",
        "font-weight": "400",
      });
      textEl.textContent = xt.label;
      svg.appendChild(textEl);
    }

    function extractCoords(fieldKey, signMultiplier = 1) {
      const pts = [];
      for (const pt of data) {
        if (typeof pt[fieldKey] === "number" && Number.isFinite(pt[fieldKey])) {
          const signedVal = pt[fieldKey] * signMultiplier;
          pts.push({ x: xForDay(pt.day), y: yForVal(signedVal), signedVal, pt });
        }
      }
      return pts;
    }

    function drawAreaToZero(points, gradientId) {
      const sampled = downsamplePathPoints(points);
      if (sampled.length < 2) return;
      const zeroY = yForVal(0);
      const parts = [`M ${sampled[0].x.toFixed(2)} ${zeroY.toFixed(2)}`];
      for (const p of sampled) parts.push(`L ${p.x.toFixed(2)} ${p.y.toFixed(2)}`);
      parts.push(`L ${sampled[sampled.length - 1].x.toFixed(2)} ${zeroY.toFixed(2)} Z`);
      svg.appendChild(createSvgEl("path", { d: parts.join(" "), fill: `url(#${gradientId})` }));
    }

    function drawPolyline(points, color, strokeWidth, opts = {}) {
      const sampled = downsamplePathPoints(points);
      if (sampled.length >= 2) {
        const d = sampled
          .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
          .join(" ");
        svg.appendChild(
          createSvgEl("path", {
            d,
            fill: "none",
            stroke: color,
            "stroke-width": String(strokeWidth),
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "stroke-dasharray": opts.dashed ? "5 4" : undefined,
            "stroke-opacity": opts.opacity ? String(opts.opacity) : undefined,
          })
        );
      } else if (sampled.length === 1 && !opts.endDot) {
        svg.appendChild(
          createSvgEl("circle", {
            cx: sampled[0].x,
            cy: sampled[0].y,
            r: "3",
            fill: color,
            "fill-opacity": opts.opacity ? String(opts.opacity) : undefined,
          })
        );
      }
      if (opts.endDot && points.length >= 1) {
        const last = points[points.length - 1];
        svg.appendChild(
          createSvgEl("circle", {
            cx: last.x,
            cy: last.y,
            r: "3.5",
            fill: color,
            stroke: palette.cardBg,
            "stroke-width": "1.5",
          })
        );
      }
    }

    function drawMiddleNetBars(netPoints) {
      if (!netPoints.length) return;
      const zeroY = yForVal(0);
      const maxBars = 34;
      const stride = netPoints.length > maxBars ? Math.ceil(netPoints.length / maxBars) : 1;
      const sampled = netPoints.filter(
        (_, idx) => idx % stride === 0 || idx === netPoints.length - 1
      );
      const slotW = sampled.length > 1 ? plotW / (totalDays / stride) : Math.min(28, plotW * 0.25);
      const barW = Math.max(2.5, Math.min(18, slotW * 0.56));

      for (const p of sampled) {
        const rawH = Math.abs(p.y - zeroY);
        const h = Math.max(1.5, rawH);
        const topY = p.signedVal >= 0 ? zeroY - h : zeroY;
        svg.appendChild(
          createSvgEl("rect", {
            x: (p.x - barW / 2).toFixed(2),
            y: topY.toFixed(2),
            width: barW.toFixed(2),
            height: h.toFixed(2),
            rx: "1.5",
            ry: "1.5",
            fill: palette.netBarColor,
            "fill-opacity": palette.dark ? "0.72" : "0.65",
          })
        );
      }
    }

    if (!isEvs) {
      const prevPts = extractCoords("previousBalance", 1);
      const currPts = extractCoords("balance", 1);
      drawAreaToZero(currPts, primaryGradId);
      drawPolyline(prevPts, palette.previousColor, 2.25);
      drawPolyline(currPts, primarySingleColor, 2.5, { endDot: true });
    } else {
      const prevEarnPts = extractCoords("previousEarningBalance", 1);
      const prevSpendMirrorPts = extractCoords("previousSpendingBalance", -1);
      const prevNetPts = extractCoords("previousNetBalance", 1);

      const currEarnPts = extractCoords("earningBalance", 1);
      const currSpendMirrorPts = extractCoords("spendingBalance", -1);
      const currNetPts = extractCoords("netBalance", 1);

      drawAreaToZero(currEarnPts, primaryGradId);
      drawAreaToZero(currSpendMirrorPts, spendGradId);
      drawMiddleNetBars(currNetPts);

      drawPolyline(prevEarnPts, palette.earningColor, 1.4, { dashed: true, opacity: 0.45 });
      drawPolyline(prevSpendMirrorPts, palette.spendingColor, 1.4, { dashed: true, opacity: 0.45 });
      drawPolyline(prevNetPts, palette.previousColor, 1.75, { dashed: true, opacity: 0.78 });

      drawPolyline(currSpendMirrorPts, palette.spendingColor, 2.25, { endDot: true });
      drawPolyline(currEarnPts, palette.earningColor, 2.25, { endDot: true });
      drawPolyline(currNetPts, palette.netLineColor, 2.0, { endDot: true });
    }

    const hoverGroup = createSvgEl("g", { style: "display: none; pointer-events: none;" });
    const hoverLine = createSvgEl("line", {
      x1: padLeft,
      y1: padTop,
      x2: padLeft,
      y2: padTop + plotH,
      stroke: palette.textSecondary,
      "stroke-width": "1",
      "stroke-dasharray": "3 3",
      "stroke-opacity": "0.65",
    });
    hoverGroup.appendChild(hoverLine);

    const seriesSpecs = !isEvs
      ? [
          { field: "balance", sign: 1, color: primarySingleColor, r: "4.5" },
          { field: "previousBalance", sign: 1, color: palette.previousColor, r: "4.5" },
        ]
      : [
          { field: "earningBalance", sign: 1, color: palette.earningColor, r: "4.5" },
          { field: "spendingBalance", sign: -1, color: palette.spendingColor, r: "4.5" },
          { field: "netBalance", sign: 1, color: palette.netBarColor, r: "4.5" },
          { field: "previousNetBalance", sign: 1, color: palette.previousColor, r: "3.5", hollow: true },
        ];

    const hoverDots = seriesSpecs.map((spec) => {
      const dot = createSvgEl("circle", {
        cx: 0,
        cy: 0,
        r: spec.r,
        fill: spec.hollow ? palette.cardBg : spec.color,
        stroke: spec.hollow ? spec.color : palette.cardBg,
        "stroke-width": "2",
      });
      hoverGroup.appendChild(dot);
      return { spec, dot };
    });

    svg.appendChild(hoverGroup);

    const hitRect = createSvgEl("rect", {
      x: padLeft,
      y: padTop,
      width: plotW,
      height: plotH,
      fill: "transparent",
      style: "cursor: crosshair;",
    });

    let hoveredPoint = null;

    function appendTooltipRow(container, labelText, valText, color, opts = {}) {
      const rowEl = document.createElement("div");
      rowEl.className = "mw-earn-tooltip-row";

      const labelWrap = document.createElement("span");
      labelWrap.className = "mw-earn-tooltip-label";
      labelWrap.style.color = palette.textSecondary;

      if (color) {
        const dot = document.createElement("span");
        if (opts.hollow) {
          dot.className = "mw-earn-tooltip-dot-hollow";
          dot.style.color = color;
        } else {
          dot.className = "mw-earn-tooltip-dot";
          dot.style.backgroundColor = color;
        }
        labelWrap.appendChild(dot);
      }
      labelWrap.appendChild(document.createTextNode(labelText));

      const valSpan = document.createElement("span");
      valSpan.style.fontWeight = "600";
      valSpan.style.color = opts.valueColor || palette.textPrimary;
      valSpan.textContent = valText;

      rowEl.appendChild(labelWrap);
      rowEl.appendChild(valSpan);
      container.appendChild(rowEl);
    }

    function updateTooltipDom(point, pxX) {
      while (tooltip.firstChild) tooltip.removeChild(tooltip.firstChild);
      tooltip.style.backgroundColor = palette.tooltipBg;
      tooltip.style.border = `1px solid ${palette.tooltipBorder}`;
      tooltip.style.color = palette.textPrimary;

      const dateLabel = formatTooltipDateSuffix(point, widget.selectedRange);
      const title = document.createElement("div");
      title.className = "mw-earn-tooltip-title";
      title.textContent = !isEvs
        ? `Total ${singleMetricLabel} by ${dateLabel}`
        : `Earning vs. Spending by ${dateLabel}`;
      tooltip.appendChild(title);

      if (!isEvs) {
        appendTooltipRow(
          tooltip,
          meta.tooltipCurrentPeriodLabel,
          typeof point.balance === "number" ? formatCurrencyFull(point.balance) : "-",
          primarySingleColor
        );
        appendTooltipRow(
          tooltip,
          meta.tooltipPreviousPeriodLabel,
          typeof point.previousBalance === "number"
            ? formatCurrencyFull(point.previousBalance)
            : "-",
          palette.previousColor
        );
      } else {
        appendTooltipRow(
          tooltip,
          `+Earning (${meta.tooltipCurrentPeriodLabel})`,
          typeof point.earningBalance === "number"
            ? `+${formatCurrencyFull(point.earningBalance)}`
            : "-",
          palette.earningColor
        );
        appendTooltipRow(
          tooltip,
          `-Spending (${meta.tooltipCurrentPeriodLabel})`,
          typeof point.spendingBalance === "number"
            ? `-${formatCurrencyFull(point.spendingBalance)}`
            : "-",
          palette.spendingColor
        );
        appendTooltipRow(
          tooltip,
          `Net (${meta.tooltipCurrentPeriodLabel})`,
          typeof point.netBalance === "number" ? formatSignedCurrencyFull(point.netBalance) : "-",
          palette.netBarColor,
          {
            valueColor:
              typeof point.netBalance === "number"
                ? point.netBalance >= 0
                  ? palette.earningColor
                  : palette.spendingColor
                : palette.textPrimary,
          }
        );

        const hasPrev =
          typeof point.previousNetBalance === "number" ||
          typeof point.previousEarningBalance === "number" ||
          typeof point.previousSpendingBalance === "number";
        if (hasPrev) {
          const div = document.createElement("div");
          div.className = "mw-earn-tooltip-divider";
          div.style.backgroundColor = palette.divider;
          tooltip.appendChild(div);

          appendTooltipRow(
            tooltip,
            `Net (${meta.tooltipPreviousPeriodLabel})`,
            typeof point.previousNetBalance === "number"
              ? formatSignedCurrencyFull(point.previousNetBalance)
              : "-",
            palette.previousColor,
            { hollow: true }
          );
        }
      }

      tooltip.hidden = false;
      const tipW = tooltip.offsetWidth || 216;
      let tipLeft = pxX + 20 + 12;
      if (tipLeft + tipW > width - 4) {
        tipLeft = Math.max(8, pxX + 20 - tipW - 12);
      }
      tooltip.style.left = `${Math.round(tipLeft)}px`;
      tooltip.style.top = "14px";
    }

    hitRect.addEventListener("mousemove", (e) => {
      if (!data.length) return;
      const svgRect = svg.getBoundingClientRect();
      const relX = Math.max(0, Math.min(plotW, e.clientX - svgRect.left - padLeft));
      const idx =
        totalDays <= 1
          ? 0
          : Math.max(0, Math.min(totalDays - 1, Math.round((relX / plotW) * (totalDays - 1))));
      const pt = data[idx];
      if (!pt) return;
      hoveredPoint = pt;

      const cx = xForDay(pt.day);
      hoverGroup.style.display = "";
      hoverLine.setAttribute("x1", String(cx));
      hoverLine.setAttribute("x2", String(cx));

      for (const { spec, dot } of hoverDots) {
        const val = pt[spec.field];
        if (typeof val === "number" && Number.isFinite(val)) {
          dot.style.display = "";
          dot.setAttribute("cx", String(cx));
          dot.setAttribute("cy", String(yForVal(val * (spec.sign || 1))));
        } else {
          dot.style.display = "none";
        }
      }

      updateTooltipDom(pt, cx);
    });

    hitRect.addEventListener("mouseleave", () => {
      hoveredPoint = null;
      hoverGroup.style.display = "none";
      tooltip.hidden = true;
    });

    hitRect.addEventListener("click", () => {
      if (!hoveredPoint) return;
      const targetDate = hoveredPoint.date || hoveredPoint.previousDate;
      if (targetDate) {
        navigateSpa(
          `/transactions?startDate=${encodeURIComponent(targetDate)}&endDate=${encodeURIComponent(targetDate)}`
        );
      }
    });

    svg.appendChild(hitRect);
    stage.appendChild(svg);
  }

  // --- Data Refresh ---

  async function refreshWidgetData() {
    if (!prefs.enableEvsChart) return;
    const card = document.getElementById(widget.cardId);
    if (!card) return;

    const gen = ++widget.fetchGen;
    widget.isLoading = true;
    widget.errorText = null;
    renderWidgetChartBody();

    try {
      const todayIso = localTodayIso();
      const windows = computeCompareQueryWindows(todayIso, widget.selectedRange);

      const [currentByDay, previousYearByDay, averageMonthByDay] = await Promise.all([
        fetchDailyCashFlowWindow(windows.current.startDate, windows.current.endDate),
        windows.previousYear
          ? fetchDailyCashFlowWindow(windows.previousYear.startDate, windows.previousYear.endDate)
          : Promise.resolve([]),
        windows.averageMonth
          ? fetchDailyCashFlowWindow(windows.averageMonth.startDate, windows.averageMonth.endDate)
          : Promise.resolve([]),
      ]);

      if (gen !== widget.fetchGen) return;

      const baseParams = {
        currentByDay,
        previousYearByDay,
        averageMonthByDay,
        timeRangeType: widget.selectedRange,
        todayIso,
      };
      widget.spendingSeries = buildSingleMetricSeries(
        baseParams,
        extractDailySpending,
        "sumExpense"
      );
      widget.earningSeries = buildSingleMetricSeries(
        baseParams,
        extractDailyIncome,
        "sumIncome"
      );
      widget.evsSeries = buildMergedEarningVsSpendingFromSingle(
        widget.earningSeries,
        widget.spendingSeries
      );
      widget.isLoading = false;
      widget.errorText = null;
    } catch (err) {
      if (gen !== widget.fetchGen) return;
      widget.isLoading = false;
      widget.errorText = err?.message || "Unable to load cash flow data";
    }

    renderWidgetChartBody();
  }

  function syncWidgetToSpendingRange(nextRange) {
    if (!nextRange || !COMPARE_OPTIONS.includes(nextRange)) return;
    lastObservedSpendingRange = nextRange;
    if (widget.selectedRange !== nextRange) {
      widget.selectedRange = nextRange;
      saveLocalPrefs({ selectedRange: nextRange });
      if (prefs.enableEvsChart && document.getElementById(widget.cardId)) {
        refreshWidgetData();
      }
    }
  }

  // --- Customize Dashboard Modal Integration ---

  function findCustomizeDashboardSpendingRow() {
    const dialogs = document.querySelectorAll(
      '[data-external-id="customize-dashboard-modal"], [role="dialog"], [data-external-id="deprecated-modal-card"]'
    );
    for (const dlg of dialogs) {
      const txt = dlg.textContent || "";
      if (!txt.includes("Customize dashboard") && !txt.includes("Select the widgets you want")) {
        continue;
      }
      const spans = dlg.querySelectorAll("span");
      for (const sp of spans) {
        const label = sp.textContent?.trim();
        if (label === "Spending trend" || label === "Income trend" || label === "Net worth") {
          const rowBox =
            sp.closest("div.justify-between") ||
            sp.parentElement?.parentElement ||
            null;
          if (rowBox && rowBox.querySelector('[data-external-id="toggle"], input[type="checkbox"]')) {
            if (label === "Spending trend") return rowBox;
          }
        }
      }
      const anyToggle = dlg.querySelector('[data-external-id="toggle"]');
      if (anyToggle && anyToggle.parentElement) {
        return anyToggle.parentElement;
      }
    }
    return null;
  }

  function createGripIconSvg(color) {
    const svg = createSvgEl("svg", {
      width: "16",
      height: "16",
      viewBox: "0 0 16 16",
      fill: color,
      "aria-hidden": "true",
      style: "opacity: 0.45; flex-shrink: 0;",
    });
    for (const cy of [4, 8, 12]) {
      svg.appendChild(createSvgEl("circle", { cx: 5.5, cy, r: 1.2 }));
      svg.appendChild(createSvgEl("circle", { cx: 10.5, cy, r: 1.2 }));
    }
    return svg;
  }

  function refreshCustomizeToggleVisuals() {
    const group = document.getElementById(CUSTOMIZE_GROUP_ID);
    if (!group) return;
    const isChecked = Boolean(prefs.enableEvsChart);
    const palette = resolveThemePalette();
    group.querySelectorAll('[role="switch"]').forEach((sw) => {
      sw.setAttribute("aria-checked", isChecked ? "true" : "false");
      if (sw.classList.contains("react-toggle")) {
        sw.classList.toggle("react-toggle--checked", isChecked);
      } else if (sw.classList.contains("mw-cust-fallback-switch")) {
        sw.style.backgroundColor = isChecked
          ? "#ff692d"
          : palette.dark
          ? "rgba(255,255,255,0.22)"
          : "rgba(25,25,24,0.22)";
      }
    });
  }

  function buildCustomizeToggleSwitch(labelText, templateToggle) {
    const isChecked = Boolean(prefs.enableEvsChart);
    const palette = resolveThemePalette();

    const flipPref = () => {
      const nextVal = !Boolean(prefs.enableEvsChart);
      saveLocalPrefs({ enableEvsChart: nextVal }, { syncExtensionStorage: true });
      refreshCustomizeToggleVisuals();
      syncDashboardCardsMounted();
    };

    if (templateToggle && templateToggle.classList.contains("react-toggle")) {
      const toggle = document.createElement("div");
      const baseClasses = Array.from(templateToggle.classList).filter(
        (c) => c !== "react-toggle--checked" && c !== "react-toggle--disabled"
      );
      toggle.className = baseClasses.join(" ") + (isChecked ? " react-toggle--checked" : "");
      toggle.setAttribute("data-external-id", "milkweed-customize-toggle");
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-checked", isChecked ? "true" : "false");
      toggle.setAttribute("aria-label", labelText);
      toggle.tabIndex = 0;

      const track = document.createElement("div");
      track.className = "react-toggle-track";
      const trackCheck = document.createElement("div");
      trackCheck.className = "react-toggle-track-check";
      const trackX = document.createElement("div");
      trackX.className = "react-toggle-track-x";
      track.append(trackCheck, trackX);

      const thumb = document.createElement("div");
      thumb.className = "react-toggle-thumb";

      toggle.append(track, thumb);

      toggle.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        flipPref();
      });
      toggle.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          flipPref();
        }
      });
      return toggle;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mw-cust-fallback-switch";
    btn.setAttribute("role", "switch");
    btn.setAttribute("aria-checked", isChecked ? "true" : "false");
    btn.setAttribute("aria-label", labelText);
    btn.style.backgroundColor = isChecked
      ? "#ff692d"
      : palette.dark
      ? "rgba(255,255,255,0.22)"
      : "rgba(25,25,24,0.22)";
    const thumb = document.createElement("span");
    thumb.className = "mw-cust-fallback-thumb";
    btn.appendChild(thumb);
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      flipPref();
    });
    return btn;
  }

  function syncCustomizeDashboardModal() {
    const templateRow = findCustomizeDashboardSpendingRow();
    if (!templateRow || !templateRow.parentElement) return;

    ensureStylesheet();
    if (document.getElementById(CUSTOMIZE_GROUP_ID)) {
      refreshCustomizeToggleVisuals();
      return;
    }

    const palette = resolveThemePalette();
    const templateToggle = templateRow.querySelector('[data-external-id="toggle"]');
    const templateSpan = templateRow.querySelector("span");
    const slotWrapper = templateRow.parentElement;
    const slotMb = window.getComputedStyle(slotWrapper).marginBottom;
    const rowGap = slotMb && slotMb !== "0px" ? slotMb : "12px";

    const group = document.createElement("div");
    group.id = CUSTOMIZE_GROUP_ID;
    group.style.gap = rowGap;
    group.style.marginTop = rowGap;

    const label = "Earning trend & Earning versus Spending pulldown";
    const row = document.createElement("div");
    row.className = templateRow.className;
    row.setAttribute("data-milkweed-customize-row", "earningVsSpending");

    const left = document.createElement("div");
    left.style.display = "flex";
    left.style.alignItems = "center";
    left.appendChild(createGripIconSvg(palette.textSecondary));

    const labelSpan = document.createElement("span");
    if (templateSpan?.className) {
      labelSpan.className = templateSpan.className;
    } else {
      labelSpan.style.marginLeft = "16px";
    }
    labelSpan.textContent = "Earning versus Spending";
    left.appendChild(labelSpan);

    const toggleEl = buildCustomizeToggleSwitch(label, templateToggle);
    row.append(left, toggleEl);
    group.appendChild(row);

    templateRow.insertAdjacentElement("afterend", group);
  }

  // --- Observers & Event Listeners ---

  function observeSpendingCardDom(spendingEl) {
    if (observedSpendingEl === spendingEl && spendingCardObserver) return;
    if (spendingCardObserver) {
      spendingCardObserver.disconnect();
      spendingCardObserver = null;
    }
    observedSpendingEl = spendingEl;
    if (!spendingEl || typeof MutationObserver !== "function") return;

    const checkSpendingSync = () => {
      const inferred = inferRangeFromSpendingDom(spendingEl);
      if (inferred && inferred !== lastObservedSpendingRange && !prefs.selectedRange) {
        syncWidgetToSpendingRange(inferred);
      }
    };

    checkSpendingSync();
    spendingCardObserver = new MutationObserver(checkSpendingSync);
    spendingCardObserver.observe(spendingEl, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  let syncScheduled = false;
  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(() => {
      syncScheduled = false;
      applyKillGoldiState();
      const spendingCard = findSpendingCard();
      if (spendingCard && !document.getElementById(widget.cardId) && !prefs.selectedRange) {
        const inferred = inferRangeFromSpendingDom(spendingCard) || detectInitialSpendingRange();
        lastObservedSpendingRange = inferred;
        widget.selectedRange = inferred;
      }
      syncDashboardCardsMounted();
      syncCustomizeDashboardModal();
    });
  }

  window.addEventListener("milkweed:spending-range", (e) => {
    const nextRange = typeof e?.detail === "string" ? e.detail : null;
    if (nextRange && COMPARE_OPTIONS.includes(nextRange)) {
      syncWidgetToSpendingRange(nextRange);
    }
  });

  window.addEventListener("milkweed:location-change", () => {
    scheduleSync();
  });

  window.addEventListener("popstate", () => {
    scheduleSync();
  });

  document.addEventListener("click", (e) => {
    if (!widget.modeMenuOpen && !widget.compareMenuOpen) return;
    const card = document.getElementById(widget.cardId);
    const titleGroup = card?.querySelector(".mw-earn-title-group");
    const actions = card?.querySelector(".mw-earn-actions");
    const insideMode = widget.modeMenuOpen && titleGroup?.contains(e.target);
    const insideCompare = widget.compareMenuOpen && actions?.contains(e.target);
    if (!insideMode && !insideCompare) {
      closeMenus();
    }
  });

  document.addEventListener("focusin", (e) => {
    if (!widget.modeMenuOpen && !widget.compareMenuOpen) return;
    const card = document.getElementById(widget.cardId);
    if (!card) return;
    const titleGroup = card.querySelector(".mw-earn-title-group");
    const actions = card.querySelector(".mw-earn-actions");
    if (widget.modeMenuOpen && !titleGroup?.contains(e.target)) {
      closeMenus();
    }
    if (widget.compareMenuOpen && !actions?.contains(e.target)) {
      closeMenus();
    }
  });

  window.addEventListener("resize", () => {
    const card = document.getElementById(widget.cardId);
    if (!card) return;
    if (widget.modeMenuOpen) {
      const btn = card.querySelector(".mw-mode-pulldown-btn");
      const menu = card.querySelector(".mw-mode-menu-popover");
      if (btn && menu && !menu.hidden) positionMenuViewportAware(btn, menu, "start");
    }
    if (widget.compareMenuOpen) {
      const btn = card.querySelector(".mw-earn-menu-btn");
      const menu = card.querySelector(".mw-compare-menu-popover");
      if (btn && menu && !menu.hidden) positionMenuViewportAware(btn, menu, "end");
    }
  });

  if (typeof MutationObserver === "function") {
    const docObserver = new MutationObserver(() => {
      scheduleSync();
    });
    if (document.body) {
      docObserver.observe(document.body, { childList: true, subtree: true });
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        if (document.body) {
          docObserver.observe(document.body, { childList: true, subtree: true });
        }
      });
    }

    if (document.documentElement) {
      const themeObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.attributeName === "data-milkweed-spending-range") {
            const attrVal = document.documentElement.getAttribute("data-milkweed-spending-range");
            if (attrVal && COMPARE_OPTIONS.includes(attrVal) && attrVal !== lastObservedSpendingRange) {
              syncWidgetToSpendingRange(attrVal);
            }
          } else if (m.attributeName === "data-theme" || m.attributeName === "class") {
            if (document.getElementById(widget.cardId)) {
              renderWidgetChartBody();
            }
          }
        }
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "class", "data-milkweed-spending-range"],
      });
    }
  }

  applyKillGoldiState();
  initExtensionStorageSync();
  scheduleSync();
})();
