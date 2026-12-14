import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  CHART_MODES,
  COMPARE_RANGES,
  COMPARE_OPTIONS,
  computeCompareQueryWindows,
  splitIsoWindowIntoYearlyChunks,
  buildMergedEarningSeries,
  buildMergedSpendingSeries,
  buildMergedEarningVsSpendingSeries,
  findLastCurrentPoint,
  formatCurrencyFull,
  formatSignedCurrencyFull,
  formatCurrencyAxis,
  computeNiceYAxisTicks,
  computeNiceSymmetricYAxisTicks,
  computeXAxisTicks,
  ZOOM_MIN,
  ZOOM_MAX,
  clampZoomFactor,
  computeAnchoredScrollLeft,
  computeZoomAdaptiveXAxisTicks,
  formatTooltipHeader,
  formatMonthYearShort,
  injectExtendedAccountPresets,
  inferCompareRangeFromSpendingText,
  normalizeDashboardWidgetPrefs,
  parseAccountsChangeLine,
  formatAccountsChangeAverages,
} from "../../extension/src/utils/monarchEnhancementsLogic.js";
import { Transaction, NormalizedReceipt, MatchResult } from "../../extension/src/engine/models.js";
import { findClosestCandidates } from "../../extension/src/engine/matcher.js";
import {
  explainSyncFailureReason,
  createReasonTooltipTrigger,
} from "../../extension/src/popup/reasonTooltip.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../../extension");

test("computeCompareQueryWindows matches Monarch date ranges across all 5 modes", () => {
  // 2026-12-08 is a Tuesday (ISO week starts Mon 2026-12-07; previous week starts Mon 2026-11-30)
  const today = "2026-12-08";

  const wWeek = computeCompareQueryWindows(today, COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK);
  assert.deepEqual(wWeek.current, { startDate: "2026-11-30", endDate: "2026-12-08" });
  assert.equal(wWeek.previousYear, null);
  assert.equal(wWeek.averageMonth, null);

  const wMonth = computeCompareQueryWindows(today, COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH);
  assert.deepEqual(wMonth.current, { startDate: "2026-11-01", endDate: "2026-12-08" });
  assert.equal(wMonth.previousYear, null);

  const wMonthYoY = computeCompareQueryWindows(today, COMPARE_RANGES.THIS_MONTH_VS_LAST_YEAR);
  assert.deepEqual(wMonthYoY.current, { startDate: "2026-12-01", endDate: "2026-12-08" });
  assert.deepEqual(wMonthYoY.previousYear, { startDate: "2025-12-01", endDate: "2025-12-31" });

  const wAvg = computeCompareQueryWindows(today, COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH);
  assert.deepEqual(wAvg.current, { startDate: "2026-12-01", endDate: "2026-12-08" });
  assert.deepEqual(wAvg.averageMonth, { startDate: "2025-12-01", endDate: "2026-11-30" });

  const wYear = computeCompareQueryWindows(today, COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR);
  assert.deepEqual(wYear.current, { startDate: "2026-01-01", endDate: "2026-12-08" });
  assert.deepEqual(wYear.previousYear, { startDate: "2025-01-01", endDate: "2025-12-31" });
});

test("buildMergedEarningSeries computes cumulative curves for week, month, year, and 12-month average", () => {
  // 1. This week vs. last week
  const weekRows = [
    { groupBy: { day: "2026-11-30" }, summary: { sumIncome: 500 } },
    { groupBy: { day: "2026-12-01" }, summary: { sumIncome: 0 } },
    { groupBy: { day: "2026-12-02" }, summary: { sumIncome: 250 } },
    { groupBy: { day: "2026-12-07" }, summary: { sumIncome: 1000 } },
    { groupBy: { day: "2026-12-08" }, summary: { sumIncome: 200 } },
  ];
  const weekMerged = buildMergedEarningSeries({
    currentByDay: weekRows,
    timeRangeType: COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK,
    todayIso: "2026-12-08",
  });
  assert.equal(weekMerged.length, 3);
  assert.equal(weekMerged[0].balance, 1000);
  assert.equal(weekMerged[0].previousBalance, 500);
  assert.equal(weekMerged[1].balance, 1200);
  assert.equal(weekMerged[1].previousBalance, 500);
  assert.equal(weekMerged[2].balance, undefined);
  assert.equal(weekMerged[2].previousBalance, 750);
  assert.equal(findLastCurrentPoint(weekMerged)?.balance, 1200);

  // 2. This month vs. average month (skips all-zero months when averaging)
  const avgRows = [
    // Oct: non-zero
    { groupBy: { day: "2026-10-01" }, summary: { sumIncome: 2000 } },
    { groupBy: { day: "2026-10-02" }, summary: { sumIncome: 400 } },
    // Nov: non-zero
    { groupBy: { day: "2026-11-01" }, summary: { sumIncome: 4000 } },
    { groupBy: { day: "2026-11-02" }, summary: { sumIncome: 0 } },
    // Sep: completely zero -> excluded from average denominator
    { groupBy: { day: "2026-09-01" }, summary: { sumIncome: 0 } },
    { groupBy: { day: "2026-09-02" }, summary: { sumIncome: 0 } },
  ];
  const currMonthRows = [
    { groupBy: { day: "2026-12-01" }, summary: { sumIncome: 3500 } },
  ];
  const avgMerged = buildMergedEarningSeries({
    currentByDay: currMonthRows,
    averageMonthByDay: avgRows,
    timeRangeType: COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH,
    todayIso: "2026-12-01",
  });
  assert.equal(avgMerged.length, 2);
  assert.equal(avgMerged[0].balance, 3500);
  assert.equal(avgMerged[0].previousBalance, 3000); // (2000 + 4000) / 2
  assert.equal(avgMerged[1].previousBalance, 3200); // 3000 + (400 + 0) / 2
});

test("axis formatters, nice ticks, X-axis labels, and Spending range inference", () => {
  assert.equal(formatCurrencyFull(242832.99), "$242,832.99");
  assert.equal(formatCurrencyAxis(0), "$0");
  assert.equal(formatCurrencyAxis(65000), "$65K");
  assert.equal(formatCurrencyAxis(1500000), "$1.5M");
  assert.equal(formatMonthYearShort("2024-03-15"), "Mar '24");

  const yTicks = computeNiceYAxisTicks(242832.99);
  assert.equal(yTicks.length, 5);
  assert.equal(yTicks[0], 0);
  assert.ok(yTicks[4] >= 242832.99);

  const yearPoints = Array.from({ length: 12 }, (_, idx) => ({
    day: idx * 30 + 1,
    date: `2026-${String(idx + 1).padStart(2, "0")}-01`,
    balance: (idx + 1) * 1000,
  }));
  const xTicks = computeXAxisTicks(yearPoints, COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR);
  assert.deepEqual(
    xTicks.map((t) => t.label),
    ["Jan", "Mar", "May", "Jul", "Sep", "Nov"]
  );

  assert.equal(
    formatTooltipHeader({ day: 45, date: "2026-02-14" }, COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR),
    "Total Earning by Feb 14"
  );
  assert.equal(
    inferCompareRangeFromSpendingText("$242,832.99 this year", "— This year — Last year"),
    COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR
  );
  assert.equal(
    inferCompareRangeFromSpendingText("$4,100.00 this month", "— This month — Average month (last 12 months)"),
    COMPARE_RANGES.THIS_MONTH_VS_AVERAGE_MONTH
  );
});

test("injectExtendedAccountPresets inserts 2Y, 3Y, 5Y, and 10Y before ALL", () => {
  const base = [
    { display: "1M", longDisplay: "1 month", duration: { months: 1 } },
    { display: "1Y", longDisplay: "1 year", duration: { years: 1 } },
    { display: "ALL", longDisplay: "All time", duration: { years: 150 } },
  ];
  const perf = injectExtendedAccountPresets(base, "performance");
  assert.deepEqual(
    perf.map((p) => p.longDisplay),
    ["1 month", "1 year", "2 years", "3 years", "5 years", "10 years", "All time"]
  );
  const brk = injectExtendedAccountPresets(base, "breakdown");
  assert.deepEqual(
    brk.map((p) => p.longDisplay),
    ["1 month", "1 year", "Past 2 Years", "Past 3 Years", "Past 5 Years", "Past 10 Years", "All time"]
  );
});

test("monarchMainHook.js patches webpack presets (pre- and post-bootstrap) and persists custom dateRange preferences", async () => {
  const hookJs = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchMainHook.js"), "utf8");

  for (const hookBeforeWebpack of [true, false]) {
    const storage = new Map();
    const dispatched = [];
    let upstreamFetchCalls = 0;

    const ctx = vm.createContext({
      console,
      Response,
      CustomEvent: class CustomEvent {
        constructor(type, opts) {
          this.type = type;
          this.detail = opts?.detail;
        }
      },
      location: { pathname: "/accounts", href: "https://app.monarch.com/accounts" },
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      history: { pushState() {}, replaceState() {} },
      document: {
        documentElement: {
          attrs: {},
          setAttribute(k, v) {
            this.attrs[k] = v;
          },
        },
      },
      addEventListener() {},
      dispatchEvent(ev) {
        dispatched.push(ev);
      },
      fetch: async () => {
        upstreamFetchCalls++;
        return new Response(
          JSON.stringify({
            data: {
              me: { id: "u1", profile: { id: "prof-42", netWorthChartDateRange: "1Y" } },
              myHousehold: {
                preferences: {
                  dashboardConfig: {
                    web: { widgets: { cash_flow: { filter: "This year vs. last year" } } },
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.globalThis = ctx;

    const bootstrapCode = `
      var __mods = {}, __cache = {};
      function __req(id) {
        if (__cache[id]) return __cache[id].exports;
        var m = __cache[id] = { id, exports: {} };
        __mods[id].call(m.exports, m, m.exports, __req);
        return m.exports;
      }
      __req.m = __mods;
      __req.o = (o, p) => Object.prototype.hasOwnProperty.call(o, p);
      __req.d = (exp, def) => {
        for (var k in def) if (__req.o(def, k) && !__req.o(exp, k)) Object.defineProperty(exp, k, { enumerable: true, get: def[k] });
      };
      var chunkCallback = (origPush, data) => {
        var more = data[1];
        for (var k in more) __mods[k] = more[k];
        if (data[2]) data[2](__req);
        if (origPush) origPush(data);
      };
      var arr = window.webpackChunkweb = window.webpackChunkweb || [];
      arr.push = chunkCallback.bind(null, arr.push.bind(arr));
    `;

    if (hookBeforeWebpack) {
      vm.runInContext(hookJs, ctx);
      vm.runInContext(bootstrapCode, ctx);
    } else {
      // Safari web_accessible_resources <script src=...> timing: inline bootstrap runs first, hook runs before deferred main.js
      vm.runInContext(bootstrapCode, ctx);
      vm.runInContext(hookJs, ctx);
    }

    // Push synthetic modules matching Monarch's 20292, 42643, and 64283 signatures
    vm.runInContext(
      `
      window.webpackChunkweb.push([[179], {
        20292: (e, n, a) => {
          const c = () => [
            { display: "1M", longDisplay: "1 month", duration: { months: 1 } },
            { display: "1Y", longDisplay: "1 year", duration: { years: 1 } },
            { display: "ALL", longDisplay: "All time", duration: { years: 150 } },
          ];
          const u = (mode) => mode === "breakdown" ? [
            { display: "1M", longDisplay: "Past Month", duration: { months: 1 } },
            { display: "1Y", longDisplay: "Past Year", duration: { years: 1 } },
            { display: "ALL", longDisplay: "All Time", duration: { years: 150 } },
          ] : c();
          const p = (presets) => (snaps) => presets.filter((x) => x.display === "1M" || x.display === "ALL");
          a.d(n, { fD: () => c, sF: () => u, kr: () => p });
        },
        42643: (e, n, a) => {
          const h = (rows, key, fmt) => {
            const map = new Map();
            rows.forEach((r, i) => {
              const label = fmt(r[key]);
              if (!map.has(label)) map.set(label, []);
              map.get(label).push(i);
            });
            return {
              ticks: Array.from(map.values()).map((idxs) => rows[idxs[0]][key]),
              interval: "preserveStart",
            };
          };
          a.d(n, { Bb: () => h });
        },
        64283: (e, n, a) => {
          const fmt = (iso, pat) => pat + ":" + iso;
          const v = (iso) => fmt(iso, "MMM d");
          const S = (iso) => fmt(iso, "MMMM d, yyyy");
          a.d(n, { SR: () => v, HN: () => S });
        },
      }]);
      const m20292 = __req(20292);
      const m42643 = __req(42643);
      const m64283 = __req(64283);
      globalThis.__displays = m20292.fD().map((x) => x.display);
      globalThis.__krDisplays = m20292.kr(m20292.fD())([{ date: "2025-06-01" }, { date: "2026-12-08" }]).map((x) => x.display);
      const multiYearData = [{ date: "2021-12-08" }, { date: "2024-06-15" }, { date: "2026-12-08" }];
      globalThis.__tickProps = m42643.Bb(multiYearData, "date", m64283.SR);
      globalThis.__formattedMultiYearTick = m64283.SR("2024-06-15");
      globalThis.__formattedOtherDate = m64283.SR("2026-11-20");
      `,
      ctx
    );

    assert.deepEqual(Array.from(ctx.__displays), ["1M", "1Y", "2Y", "3Y", "5Y", "10Y", "ALL"]);
    assert.deepEqual(Array.from(ctx.__krDisplays), ["1M", "2Y", "3Y", "5Y", "10Y", "ALL"]);
    assert.equal(ctx.__formattedMultiYearTick, "Jun '24");
    assert.equal(ctx.__formattedOtherDate, "MMM d:2026-11-20");

    // Verify GraphQL preference round-trip for 5Y without hitting Monarch backend mutation
    const getInitial = await ctx.fetch("https://api.monarch.com/graphql", {
      method: "POST",
      body: JSON.stringify({
        operationName: "Common_GetNetWorthChartDateRangePreference",
        query: "query Common_GetNetWorthChartDateRangePreference { me { profile { id netWorthChartDateRange } } }",
      }),
    });
    const initJson = await getInitial.json();
    assert.equal(initJson.data.me.profile.netWorthChartDateRange, "1Y");
    assert.equal(upstreamFetchCalls, 1);

    const mut5Y = await ctx.fetch("https://api.monarch.com/graphql", {
      method: "POST",
      body: JSON.stringify({
        operationName: "Common_UpdateNetWorthChartDateRangePreference",
        query: "mutation Common_UpdateNetWorthChartDateRangePreference($dateRange: String!) { updateNetWorthChartDateRangePreference(input: { dateRange: $dateRange }) { errors { message } } }",
        variables: { dateRange: "5Y" },
      }),
    });
    const mutJson = await mut5Y.json();
    assert.equal(
      mutJson.data.updateNetWorthChartDateRangePreference.userProfile.netWorthChartDateRange,
      "5Y"
    );
    assert.equal(
      mutJson.data.updateNetWorthChartDateRangePreference.userProfile.id,
      "prof-42"
    );
    assert.equal(upstreamFetchCalls, 1, "custom 5Y mutation is handled locally without backend error");

    const getRehydrated = await ctx.fetch("https://api.monarch.com/graphql", {
      method: "POST",
      body: JSON.stringify({
        operationName: "Common_GetNetWorthChartDateRangePreference",
        query: "query Common_GetNetWorthChartDateRangePreference { me { profile { id netWorthChartDateRange } } }",
      }),
    });
    const rehydratedJson = await getRehydrated.json();
    assert.equal(rehydratedJson.data.me.profile.netWorthChartDateRange, "5Y");

    // Verify Spending dashboardConfig range broadcast
    await ctx.fetch("https://api.monarch.com/graphql", {
      method: "POST",
      body: JSON.stringify({
        operationName: "UpdateDashboardConfig",
        query: "mutation UpdateDashboardConfig($input: JSONString!) { updateDashboardConfig(input: $input) { errors { message } } }",
        variables: {
          input: JSON.stringify({
            web: { widgets: { cash_flow: { filter: "This week vs. last week" } } },
          }),
        },
      }),
    });
    assert.equal(
      ctx.document.documentElement.attrs["data-milkweed-spending-range"],
      "This week vs. last week"
    );
    assert.ok(
      dispatched.some(
        (ev) => ev.type === "milkweed:spending-range" && ev.detail === "This week vs. last week"
      )
    );
  }
});

test("new Monarch enhancement content scripts use safe DOM construction without innerHTML", () => {
  for (const rel of [
    "src/content/monarchInjector.js",
    "src/content/monarchMainHook.js",
    "src/content/monarchEnhancements.js",
    "src/utils/monarchEnhancementsLogic.js",
  ]) {
    const src = fs.readFileSync(path.join(EXT_DIR, rel), "utf8");
    assert.doesNotMatch(src, /\.innerHTML\b/, `${rel} must not assign innerHTML`);
    assert.doesNotMatch(src, /insertAdjacentHTML\b/, `${rel} must not call insertAdjacentHTML`);
  }
  assert.equal(COMPARE_OPTIONS.length, 8);
});

test("buildMergedEarningVsSpendingSeries computes cumulative Earning, Spending, and Net for now and then", () => {
  const rows = [
    // Last month (Nov)
    { groupBy: { day: "2026-11-01" }, summary: { sumIncome: 3000, sumExpense: -1200 } },
    { groupBy: { day: "2026-11-02" }, summary: { sumIncome: 0, sumExpense: -400 } },
    { groupBy: { day: "2026-11-03" }, summary: { sumIncome: 500, sumExpense: -100 } },
    // This month (Dec)
    { groupBy: { day: "2026-12-01" }, summary: { sumIncome: 3400, sumExpense: -1000 } },
    { groupBy: { day: "2026-12-02" }, summary: { sumIncome: 200, sumExpense: -900 } },
  ];

  const merged = buildMergedEarningVsSpendingSeries({
    currentByDay: rows,
    timeRangeType: COMPARE_RANGES.THIS_MONTH_VS_LAST_MONTH,
    todayIso: "2026-12-02",
  });

  assert.equal(merged.length, 3);
  assert.deepEqual(merged[0], {
    day: 1,
    earningBalance: 3400,
    spendingBalance: 1000,
    netBalance: 2400,
    previousEarningBalance: 3000,
    previousSpendingBalance: 1200,
    previousNetBalance: 1800,
    date: "2026-12-01",
    previousDate: "2026-11-01",
  });
  assert.deepEqual(merged[1], {
    day: 2,
    earningBalance: 3600,
    spendingBalance: 1900,
    netBalance: 1700,
    previousEarningBalance: 3000,
    previousSpendingBalance: 1600,
    previousNetBalance: 1400,
    date: "2026-12-02",
    previousDate: "2026-11-02",
  });
  assert.equal(merged[2].earningBalance, undefined);
  assert.equal(merged[2].spendingBalance, undefined);
  assert.equal(merged[2].netBalance, undefined);
  assert.equal(merged[2].previousEarningBalance, 3500);
  assert.equal(merged[2].previousSpendingBalance, 1700);
  assert.equal(merged[2].previousNetBalance, 1800);

  assert.equal(formatSignedCurrencyFull(2400), "+$2,400.00");
  assert.equal(formatSignedCurrencyFull(-350.5), "-$350.50");
  assert.equal(formatSignedCurrencyFull(0), "$0.00");

  assert.deepEqual(normalizeDashboardWidgetPrefs(null), {
    earning: true,
    earningVsSpending: true,
  });
  assert.deepEqual(
    normalizeDashboardWidgetPrefs(JSON.stringify({ earning: false, earningVsSpending: true })),
    { earning: false, earningVsSpending: true }
  );

  const enhSrc = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchEnhancements.js"), "utf8");
  assert.match(enhSrc, /Earning trend/);
  assert.match(enhSrc, /Earning versus Spending/);
  assert.match(enhSrc, /milkweed-customize-dashboard-toggles/);
  assert.match(enhSrc, /drawMiddleNetBars/);
  assert.match(enhSrc, /extractCoords\("spendingBalance",\s*-1\)/);
  assert.match(enhSrc, /\+Earning/);
  assert.match(enhSrc, /-Spending/);
  assert.match(enhSrc, /\/cash-flow/);
  assert.match(enhSrc, /data-milkweed-kill-goldi/);
  assert.match(enhSrc, /mw-mode-pulldown-btn/);
  assert.match(enhSrc, /Past 1 year vs\. prior year/);
  assert.match(enhSrc, /Past 3 years vs\. prior 3 years/);
  assert.match(enhSrc, /Past 5 years vs\. prior 5 years/);
});

test("1, 3, and 5 year rolling comparison windows, chunked yearly queries, Spending series, and Kill Goldi Settings toggles", () => {
  assert.equal(CHART_MODES.SPENDING, "spending");
  assert.equal(CHART_MODES.EARNING, "earning");
  assert.equal(CHART_MODES.EARNING_VS_SPENDING, "earningVsSpending");

  const today = "2026-12-09";
  const w1 = computeCompareQueryWindows(today, COMPARE_RANGES.PAST_1_YEAR_VS_PRIOR_YEAR);
  assert.deepEqual(w1.current, { startDate: "2025-12-10", endDate: "2026-12-09" });
  assert.deepEqual(w1.previousYear, { startDate: "2024-12-10", endDate: "2025-12-09" });

  const w3 = computeCompareQueryWindows(today, COMPARE_RANGES.PAST_3_YEARS_VS_PRIOR_3_YEARS);
  assert.deepEqual(w3.current, { startDate: "2023-12-10", endDate: "2026-12-09" });
  assert.deepEqual(w3.previousYear, { startDate: "2020-12-10", endDate: "2023-12-09" });

  const w5 = computeCompareQueryWindows(today, COMPARE_RANGES.PAST_5_YEARS_VS_PRIOR_5_YEARS);
  assert.deepEqual(w5.current, { startDate: "2021-12-10", endDate: "2026-12-09" });
  assert.deepEqual(w5.previousYear, { startDate: "2016-12-10", endDate: "2021-12-09" });

  // 5-year span chunks into <= 365-day contiguous sub-windows without gaps or overlaps
  const chunks5Y = splitIsoWindowIntoYearlyChunks(w5.current.startDate, w5.current.endDate, 365);
  assert.ok(chunks5Y.length >= 5 && chunks5Y.length <= 6);
  assert.equal(chunks5Y[0].startDate, "2021-12-10");
  assert.equal(chunks5Y[chunks5Y.length - 1].endDate, "2026-12-09");

  // Multi-year Spending cumulative series + X-axis ticks + tooltip header
  const curr3Y = [
    { groupBy: { day: "2024-01-01" }, summary: { sumExpense: -1500 } },
    { groupBy: { day: "2025-02-14" }, summary: { sumExpense: -2500 } },
    { groupBy: { day: "2026-12-09" }, summary: { sumExpense: -800 } },
  ];
  const prev3Y = [
    { groupBy: { day: "2021-01-01" }, summary: { sumExpense: -1000 } },
    { groupBy: { day: "2022-06-01" }, summary: { sumExpense: -1800 } },
  ];
  const spendMerged = buildMergedSpendingSeries({
    currentByDay: curr3Y,
    previousYearByDay: prev3Y,
    timeRangeType: COMPARE_RANGES.PAST_3_YEARS_VS_PRIOR_3_YEARS,
    todayIso: today,
  });
  assert.equal(spendMerged.length, 3);
  assert.equal(spendMerged[0].balance, 1500);
  assert.equal(spendMerged[0].previousBalance, 1000);
  assert.equal(spendMerged[1].balance, 4000);
  assert.equal(spendMerged[1].previousBalance, 2800);
  assert.equal(spendMerged[2].balance, 4800);
  assert.equal(spendMerged[2].previousBalance, undefined);

  assert.equal(
    formatTooltipHeader(
      spendMerged[1],
      COMPARE_RANGES.PAST_3_YEARS_VS_PRIOR_3_YEARS,
      "Spending"
    ),
    "Total Spending by Feb 14, 2025"
  );

  // Verify X-axis tick striding on 36 months stays <= 6 labels in "MMM 'yy" format
  const synthetic36Months = Array.from({ length: 36 }, (_, i) => {
    const yr = 2024 + Math.floor(i / 12);
    const mo = (i % 12) + 1;
    return {
      day: i * 30 + 1,
      date: `${yr}-${String(mo).padStart(2, "0")}-01`,
      balance: (i + 1) * 500,
    };
  });
  const xTicks3Y = computeXAxisTicks(
    synthetic36Months,
    COMPARE_RANGES.PAST_3_YEARS_VS_PRIOR_3_YEARS
  );
  assert.ok(xTicks3Y.length > 0 && xTicks3Y.length <= 6);
  assert.match(xTicks3Y[0].label, /^[A-Z][a-z]{2} '\d{2}$/);

  // Verify Settings toggles in popup.html and popup.js
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, "src/popup/popup.html"), "utf8");
  const popupJs = fs.readFileSync(path.join(EXT_DIR, "src/popup/popup.js"), "utf8");
  assert.match(popupHtml, /id="kill-goldi-toggle"/);
  assert.match(popupHtml, /Kill Goldi/);
  assert.match(popupHtml, /id="evs-chart-toggle"/);
  assert.match(popupHtml, /Earning versus Spending chart/);
  assert.match(popupJs, /kill_goldi/);
  assert.match(popupJs, /enable_evs_chart/);
});

test("computeNiceSymmetricYAxisTicks centers 5 symmetric ticks on $0 for mirror-image Cash Flow", () => {
  assert.deepEqual(computeNiceSymmetricYAxisTicks(0), [-1000, -500, 0, 500, 1000]);
  assert.deepEqual(computeNiceSymmetricYAxisTicks(-20), [-1000, -500, 0, 500, 1000]);

  const ticks = computeNiceSymmetricYAxisTicks(242832.99);
  assert.equal(ticks.length, 5);
  assert.equal(ticks[2], 0);
  assert.equal(ticks[0], -ticks[4]);
  assert.equal(ticks[1], -ticks[3]);
  assert.ok(ticks[4] >= 242832.99);
});

test("findClosestCandidates populates diagnostic failureDetails for near-matches and unmatched charges", () => {
  // 1. Near-match: amount delta exceeding tolerance + late settlement + card conflict
  const nearOrders = [
    new NormalizedReceipt({
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderId: "111-0000001-0000001",
      orderDate: "2026-12-01",
      totalAmount: 48.0,
    }),
    new NormalizedReceipt({
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderId: "111-0000002-0000002",
      orderDate: "2026-11-10",
      totalAmount: 35.0,
    }),
    new NormalizedReceipt({
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderId: "111-0000003-0000003",
      orderDate: "2026-12-02",
      totalAmount: 64.0,
      paymentMethod: { cardBrand: "Visa", last4: "4242" },
    }),
  ];
  const nearTxs = [
    new Transaction({
      id: "tx-delta",
      date: "2026-12-02",
      amount: -51.25,
      merchant: "Amazon",
      accountName: "Chase Visa",
    }),
    new Transaction({
      id: "tx-late",
      date: "2026-12-01",
      amount: -35.0,
      merchant: "Amazon",
      accountName: "Chase Visa",
    }),
    new Transaction({
      id: "tx-card",
      date: "2026-12-03",
      amount: -64.0,
      merchant: "Amazon",
      accountName: "Chase Sapphire ••8811",
    }),
  ];

  const nearRes = findClosestCandidates(
    nearOrders,
    nearTxs,
    new Set(),
    new Set(),
    {},
    50,
    new Set(["amazon"]),
    { tolerance: 0.05, enabledPlatforms: ["amazon"] }
  );
  assert.equal(nearRes.nearMatches.length, 3);
  const byTxId = new Map(nearRes.nearMatches.map((m) => [m.transactions[0].id, m]));

  assert.match(byTxId.get("tx-delta").failureDetails, /±\$0\.05/);
  assert.match(byTxId.get("tx-late").failureDetails, /21 days after/);
  assert.match(byTxId.get("tx-card").failureDetails, /••4242/);

  // MatchResult.fromJSON preserves failureDetails
  const roundTripped = MatchResult.fromJSON(JSON.parse(JSON.stringify(byTxId.get("tx-delta"))));
  assert.equal(roundTripped.failureDetails, byTxId.get("tx-delta").failureDetails);

  // 2. Orphan charges: claimed duplicate, >45d out-of-window, disabled connector, and large amount mismatch
  const orphanOrders = [
    new NormalizedReceipt({
      sourcePlatform: "amazon",
      merchantName: "Amazon",
      orderId: "111-7777777-7777777",
      orderDate: "2026-12-01",
      totalAmount: 29.99,
    }),
    new NormalizedReceipt({
      sourcePlatform: "walmart",
      merchantName: "Walmart",
      orderId: "WM-OLD-99",
      orderDate: "2026-09-15",
      totalAmount: 82.5,
    }),
    new NormalizedReceipt({
      sourcePlatform: "costco",
      merchantName: "Costco",
      orderId: "CS-888",
      orderDate: "2026-12-01",
      totalAmount: 210.0,
    }),
  ];
  const orphanTxs = [
    new Transaction({
      id: "tx-claimed",
      date: "2026-12-02",
      amount: -29.99,
      merchant: "Amazon",
    }),
    new Transaction({
      id: "tx-60d",
      date: "2026-12-01",
      amount: -82.5,
      merchant: "Walmart",
    }),
    new Transaction({
      id: "tx-disabled",
      date: "2026-12-03",
      amount: -44.1,
      merchant: "Target",
    }),
    new Transaction({
      id: "tx-far-amt",
      date: "2026-12-02",
      amount: -45.0,
      merchant: "Costco",
    }),
  ];

  const orphanRes = findClosestCandidates(
    orphanOrders,
    orphanTxs,
    new Set(["111-7777777-7777777"]),
    new Set(),
    {},
    50,
    new Set(["amazon", "walmart", "costco"]),
    { tolerance: 0.01, enabledPlatforms: ["amazon", "walmart", "costco"] }
  );
  assert.equal(orphanRes.orphanCharges.length, 4);
  const orphanById = new Map(orphanRes.orphanCharges.map((c) => [c.id, c]));

  assert.match(orphanById.get("tx-claimed").reason, /already paired with another charge/);
  assert.match(orphanById.get("tx-claimed").failureDetails, /already claimed/);

  assert.match(orphanById.get("tx-60d").reason, /77d after order/);
  assert.match(orphanById.get("tx-60d").failureDetails, /near-match limit is 45 days/);

  assert.match(orphanById.get("tx-disabled").reason, /Target.*connector is turned off/);
  assert.match(orphanById.get("tx-disabled").failureDetails, /Click Retailers in the header/);

  assert.match(orphanById.get("tx-far-amt").reason, /closest: #CS-888 at \$210\.00/);
  assert.match(orphanById.get("tx-far-amt").failureDetails, /could not be solved as a 2–4 shipment split/);
});

test("reasonTooltip explains sync errors and builds accessible trigger buttons without innerHTML", () => {
  const tipSrc = fs.readFileSync(path.join(EXT_DIR, "src/popup/reasonTooltip.js"), "utf8");
  assert.doesNotMatch(tipSrc, /\.innerHTML\b/);
  assert.doesNotMatch(tipSrc, /insertAdjacentHTML\b/);

  assert.match(explainSyncFailureReason(new Error("HTTP 429 Too Many Requests"), "111-222"), /Order #111-222.*rate-limited/s);
  assert.match(explainSyncFailureReason(new Error("401 Unauthorized")), /rejected authentication/);
  assert.match(explainSyncFailureReason(new Error("Invalid split amounts")), /itemized transaction split/);

  const prevDoc = globalThis.document;
  try {
    globalThis.document = {
      createElement(tag) {
        const attrs = new Map();
        const children = [];
        return {
          tagName: tag.toUpperCase(),
          type: "",
          className: "",
          dataset: {},
          textContent: "",
          children,
          setAttribute(k, v) {
            attrs.set(k, String(v));
          },
          getAttribute(k) {
            return attrs.has(k) ? attrs.get(k) : null;
          },
          append(...nodes) {
            children.push(...nodes);
          },
        };
      },
    };

    const btn = createReasonTooltipTrigger({
      label: "Failed",
      className: "type-tag failed",
      tooltipTitle: "Sync to Monarch failed",
      tooltipBody: "HTTP 429 rate limit",
      ariaLabel: "Failed: why sync failed",
    });

    assert.equal(btn.tagName, "BUTTON");
    assert.equal(btn.type, "button");
    assert.equal(btn.className, "type-tag failed has-reason-tooltip");
    assert.equal(btn.dataset.tooltipTitle, "Sync to Monarch failed");
    assert.equal(btn.dataset.tooltipBody, "HTTP 429 rate limit");
    assert.equal(btn.getAttribute("aria-expanded"), "false");
    assert.equal(btn.getAttribute("aria-label"), "Failed: why sync failed");
    assert.equal(btn.children.length, 2);
    assert.equal(btn.children[0].textContent, "Failed");
    assert.equal(btn.children[1].textContent, "?");
    assert.equal(btn.children[1].getAttribute("aria-hidden"), "true");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("single in-place orange Spending graph subtracts net refund days and supports full-dashboard expand, zoom, and pan", () => {
  // 1. Net refund days (positive sumExpense) subtract from cumulative Spending to match Monarch native total
  const rowsWithRefundDay = [
    { groupBy: { day: "2026-01-10" }, summary: { sumExpense: -245801.27 } },
    { groupBy: { day: "2026-03-14" }, summary: { sumExpense: 2417.57 } }, // net refund day
  ];
  const merged = buildMergedSpendingSeries({
    currentByDay: rowsWithRefundDay,
    previousYearByDay: [],
    timeRangeType: COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR,
    todayIso: "2026-12-09",
  });
  assert.equal(merged[0].balance, 245801.27);
  assert.equal(merged[1].balance, 243383.7);

  // 2. Zoom clamping & cursor-anchored scroll preservation
  assert.equal(ZOOM_MIN, 1);
  assert.equal(ZOOM_MAX, 12);
  assert.equal(clampZoomFactor(0.25), 1);
  assert.equal(clampZoomFactor(25), 12);
  assert.equal(clampZoomFactor(3.456), 3.46);

  // Point at x=300 inside a 600px plot (50% mark) under cursor anchorViewportX=300 (scrollLeft=0):
  // zooming 2x to 1200px puts the 50% mark at x=600, so scrollLeft must become 600 - 300 = 300
  const nextScroll = computeAnchoredScrollLeft({
    prevScrollLeft: 0,
    prevPlotWidth: 600,
    nextPlotWidth: 1200,
    anchorViewportX: 300,
    viewportWidth: 600,
  });
  assert.equal(nextScroll, 300);

  // Clamped to max scroll (nextPlotWidth - viewportWidth) near right edge
  const clampedRight = computeAnchoredScrollLeft({
    prevScrollLeft: 550,
    prevPlotWidth: 600,
    nextPlotWidth: 1200,
    anchorViewportX: 590,
    viewportWidth: 600,
  });
  assert.equal(clampedRight, 600);

  // 3. Zoom-adaptive X-axis ticks expand from 6 bi-monthly labels -> all 12 months -> finer day labels
  const fullYearDays = Array.from({ length: 365 }, (_, idx) => {
    const dt = new Date(Date.UTC(2026, 0, 1 + idx));
    const iso = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(
      dt.getUTCDate()
    ).padStart(2, "0")}`;
    return { day: idx + 1, date: iso, balance: (idx + 1) * 100 };
  });
  const ticks1x = computeZoomAdaptiveXAxisTicks(
    fullYearDays,
    COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR,
    1
  );
  const ticks2x = computeZoomAdaptiveXAxisTicks(
    fullYearDays,
    COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR,
    2
  );
  const ticks6x = computeZoomAdaptiveXAxisTicks(
    fullYearDays,
    COMPARE_RANGES.THIS_YEAR_VS_LAST_YEAR,
    6
  );
  assert.equal(ticks1x.length, 6);
  assert.equal(ticks2x.length, 12);
  assert.ok(ticks6x.length > ticks2x.length);
  assert.match(ticks6x[0].label, /^[A-Z][a-z]{2} \d{1,2}$/);

  // 4. Structural checks on monarchEnhancements.js:
  //    - single in-place card inside spendingCard (never sibling afterend)
  //    - native Monarch orange (no --chart-fill-red)
  //    - expand button immediately left of ... menu button
  //    - Top-Layer <dialog> with zoom toolbar and scrollable plot viewport
  const enhSrc = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchEnhancements.js"), "utf8");
  assert.match(enhSrc, /data-milkweed-enhanced-spending/);
  assert.match(enhSrc, /spendingCard\.appendChild\(card\)/);
  assert.doesNotMatch(enhSrc, /spendingCard\.insertAdjacentElement\("afterend"/);
  assert.doesNotMatch(enhSrc, /--chart-fill-red/);
  assert.match(enhSrc, /#ff692d/);
  assert.match(enhSrc, /actions\.append\(expandBtn,\s*menuBtn,\s*comparePopover\)/);
  assert.match(enhSrc, /milkweed-expanded-chart-dialog/);
  assert.match(enhSrc, /dialog\.showModal\(\)/);
  assert.match(enhSrc, /mw-zoom-toolbar/);
  assert.match(enhSrc, /mw-chart-scroll-viewport/);
  assert.match(enhSrc, /mw-expanded-yaxis-pane/);
});

test("Kill Goldi reads Safari 1-arg browser.storage.local.get and hides lower-right Open assistant floating avatar", async () => {
  const enhSrc = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchEnhancements.js"), "utf8");
  assert.match(enhSrc, /button\[aria-label="Open assistant"\]/);
  assert.match(enhSrc, /\[data-external-id="floating-assistant"\]/);
  assert.match(enhSrc, /\[data-external-id="assistant-avatar"\]/);
  assert.match(enhSrc, /\[data-testid="goldi-body"\]/);

  const floatingBtn = {
    tagName: "BUTTON",
    attrs: new Map([["aria-label", "Open assistant"]]),
    styleProps: new Map(),
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    },
    getAttribute(k) {
      return this.attrs.get(k) ?? null;
    },
    removeAttribute(k) {
      this.attrs.delete(k);
    },
    style: {
      setProperty(k, v, pr) {
        floatingBtn.styleProps.set(k, `${v}${pr ? " !" + pr : ""}`);
      },
      removeProperty(k) {
        floatingBtn.styleProps.delete(k);
      },
    },
  };

  const docElAttrs = new Map();
  let injectedStyle = null;
  const ctx = vm.createContext({
    console,
    Promise,
    requestAnimationFrame: (fn) => fn(),
    browser: {
      storage: {
        local: {
          get(...args) {
            if (args.length > 1) {
              throw new TypeError("Too many arguments. Expected at most 1 argument, got 2.");
            }
            return Promise.resolve({ kill_goldi: true, enable_evs_chart: true });
          },
          set() {
            return Promise.resolve();
          },
        },
        onChanged: { addListener() {} },
      },
    },
    localStorage: {
      getItem: () => null,
      setItem() {},
    },
    location: { pathname: "/accounts", hostname: "app.monarch.com" },
    addEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    matchMedia: () => ({ matches: true }),
    document: {
      cookie: "",
      head: {
        appendChild(el) {
          injectedStyle = el;
        },
      },
      body: null,
      documentElement: {
        setAttribute(k, v) {
          docElAttrs.set(k, String(v));
        },
        getAttribute(k) {
          return docElAttrs.get(k) ?? null;
        },
        removeAttribute(k) {
          docElAttrs.delete(k);
        },
      },
      getElementById(id) {
        if (id === "milkweed-monarch-enhancements-style") return injectedStyle;
        return null;
      },
      createElement(tag) {
        const attrs = new Map();
        return {
          tagName: tag.toUpperCase(),
          id: "",
          textContent: "",
          setAttribute(k, v) {
            attrs.set(k, String(v));
          },
          getAttribute(k) {
            return attrs.get(k) ?? null;
          },
        };
      },
      querySelector() {
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes('button[aria-label="Open assistant"]')) {
          return [floatingBtn];
        }
        return [];
      },
      addEventListener() {},
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(enhSrc, ctx);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(docElAttrs.get("data-milkweed-kill-goldi"), "1");
  assert.equal(floatingBtn.getAttribute("data-mw-killed-goldi"), "1");
  assert.equal(floatingBtn.styleProps.get("display"), "none !important");
});

test("Compare pulldown uses Top-Layer popover pinned to dashboard panel on scroll, and switching Compare modes works in Expanded View (including Safari dialog focusin on mousedown)", async () => {
  const enhSrc = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchEnhancements.js"), "utf8");

  // Minimal DOM tree supporting querySelector, closest, events, showModal, and showPopover
  const docListeners = new Map();
  const winListeners = new Map();
  const elementsById = new Map();

  function makeEl(tag, ns = null) {
    const attrs = new Map();
    const listeners = new Map();
    const classSet = new Set();
    let _id = "";
    let _hidden = false;
    let _popoverOpen = false;
    let _rect = { left: 900, right: 932, top: 120, bottom: 152, width: 32, height: 32 };

    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      namespaceURI: ns,
      parentElement: null,
      children: [],
      dataset: {},
      textContent: "",
      tabIndex: 0,
      scrollLeft: 0,
      clientWidth: 820,
      clientHeight: 420,
      offsetWidth: 262,
      offsetHeight: 310,
      open: false,
      style: {
        left: "",
        top: "",
        width: "",
        height: "",
        setProperty(k, v) {
          this[k] = v;
        },
        removeProperty(k) {
          delete this[k];
        },
      },
      classList: {
        add(...cs) {
          cs.forEach((c) => c && classSet.add(c));
        },
        remove(...cs) {
          cs.forEach((c) => classSet.delete(c));
        },
        toggle(c, force) {
          const next = force !== undefined ? Boolean(force) : !classSet.has(c);
          if (next) classSet.add(c);
          else classSet.delete(c);
          return next;
        },
        contains(c) {
          return classSet.has(c);
        },
      },
      get id() {
        return _id;
      },
      set id(v) {
        if (_id) elementsById.delete(_id);
        _id = String(v || "");
        if (_id) elementsById.set(_id, el);
      },
      get className() {
        return Array.from(classSet).join(" ");
      },
      set className(v) {
        classSet.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach((c) => classSet.add(c));
      },
      get hidden() {
        return _hidden;
      },
      set hidden(v) {
        _hidden = Boolean(v);
        if (_hidden) attrs.set("hidden", "");
        else attrs.delete("hidden");
      },
      get firstChild() {
        return this.children[0] || null;
      },
      setRect(r) {
        _rect = { ..._rect, ...r };
      },
      getBoundingClientRect() {
        return { ..._rect };
      },
      setAttribute(k, v) {
        if (k === "id") {
          this.id = v;
          return;
        }
        if (k === "class") {
          this.className = v;
          return;
        }
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        if (k === "id") return _id || null;
        if (k === "class") return this.className || null;
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        if (k === "hidden") _hidden = false;
        attrs.delete(k);
      },
      appendChild(child) {
        if (!child || typeof child !== "object") return child;
        if (child.parentElement) {
          const idx = child.parentElement.children.indexOf(child);
          if (idx !== -1) child.parentElement.children.splice(idx, 1);
        }
        child.parentElement = el;
        el.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === "string") {
            this.textContent += n;
          } else if (n) {
            this.appendChild(n);
          }
        }
      },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx !== -1) {
          el.children.splice(idx, 1);
          child.parentElement = null;
        }
        return child;
      },
      remove() {
        if (el.parentElement) el.parentElement.removeChild(el);
        if (_id && elementsById.get(_id) === el) elementsById.delete(_id);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      matches(sel) {
        return matchSingleSelector(el, sel);
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchSingleSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const selectors = String(sel)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const visit = (node) => {
          for (const child of node.children || []) {
            if (selectors.some((s) => matchSingleSelector(child, s))) {
              out.push(child);
            }
            visit(child);
          }
        };
        visit(el);
        return out;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(evt) {
        evt.target = evt.target || el;
        let stopped = false;
        evt.stopPropagation = () => {
          stopped = true;
        };
        evt.preventDefault = () => {
          evt.defaultPrevented = true;
        };
        let cur = el;
        while (cur) {
          const fns = cur._listeners?.get(evt.type) || [];
          for (const fn of fns) fn(evt);
          if (stopped) break;
          cur = cur.parentElement;
        }
        if (!stopped) {
          for (const fn of docListeners.get(evt.type) || []) fn(evt);
        }
        return !evt.defaultPrevented;
      },
      focus() {
        mockDocument.activeElement = el;
      },
      showModal() {
        el.open = true;
        el.setAttribute("open", "");
      },
      close() {
        el.open = false;
        el.removeAttribute("open");
        for (const fn of listeners.get("close") || []) fn({ type: "close", target: el });
      },
      showPopover() {
        _popoverOpen = true;
        _hidden = false;
        for (const fn of listeners.get("toggle") || []) {
          fn({ type: "toggle", newState: "open", oldState: "closed", target: el });
        }
      },
      hidePopover() {
        _popoverOpen = false;
        for (const fn of listeners.get("toggle") || []) {
          fn({ type: "toggle", newState: "closed", oldState: "open", target: el });
        }
      },
      get _isPopoverOpen() {
        return _popoverOpen;
      },
      _listeners: listeners,
    };
    return el;
  }

  function matchSingleSelector(node, sel) {
    if (!node || !sel) return false;
    if (sel === ":popover-open") return Boolean(node._isPopoverOpen);
    if (sel.startsWith("#")) return node.id === sel.slice(1);
    if (sel.startsWith(".")) return node.classList.contains(sel.slice(1));
    const attrMatch = sel.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, tagPart, attrName, attrVal] = attrMatch;
      if (tagPart && node.tagName !== tagPart.toUpperCase()) return false;
      const actual = node.getAttribute(attrName);
      if (actual === null) return false;
      return attrVal === undefined ? true : actual === attrVal;
    }
    return node.tagName === sel.toUpperCase();
  }

  const docEl = makeEl("html");
  const headEl = makeEl("head");
  const bodyEl = makeEl("body");
  const mainEl = makeEl("main");
  mainEl.setRect({ left: 240, top: 64, right: 1380, bottom: 860, width: 1140, height: 796 });
  const spendingCard = makeEl("div");
  spendingCard.setAttribute("data-external-id", "cash-flow-dashboard-widget");
  mainEl.appendChild(spendingCard);
  bodyEl.appendChild(mainEl);
  docEl.append(headEl, bodyEl);

  const graphqlRequests = [];
  const mockDocument = {
    cookie: "monarch_client_token=test-token",
    documentElement: docEl,
    head: headEl,
    body: bodyEl,
    activeElement: bodyEl,
    createElement: (t) => makeEl(t),
    createElementNS: (ns, t) => makeEl(t, ns),
    createTextNode: (txt) => String(txt),
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (s) => docEl.querySelector(s),
    querySelectorAll: (s) => docEl.querySelectorAll(s),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  function FakeHTMLElement() {}
  FakeHTMLElement.prototype.popover = null;
  FakeHTMLElement.prototype.showPopover = function () {};
  FakeHTMLElement.prototype.hidePopover = function () {};
  function FakeHTMLDialogElement() {}

  const ctx = vm.createContext({
    console,
    Promise,
    setTimeout,
    clearTimeout,
    HTMLElement: FakeHTMLElement,
    HTMLDialogElement: FakeHTMLDialogElement,
    PopStateEvent: class {
      constructor(t) {
        this.type = t;
      }
    },
    innerWidth: 1440,
    innerHeight: 900,
    requestAnimationFrame: (fn) => fn(),
    fetch: async (_url, opts) => {
      const parsed = JSON.parse(opts.body || "{}");
      graphqlRequests.push(parsed.variables?.filters);
      const startDate = parsed.variables?.filters?.startDate || "2026-01-01";
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            byDay: [{ groupBy: { day: startDate }, summary: { sumIncome: 500, sumExpense: -200 } }],
          },
        }),
      };
    },
    browser: {
      storage: {
        local: {
          get: () => Promise.resolve({ kill_goldi: false, enable_evs_chart: true }),
          set: () => Promise.resolve(),
        },
        onChanged: { addListener() {} },
      },
    },
    localStorage: {
      getItem: (k) => (k === "persist:root" ? JSON.stringify({ user: JSON.stringify({ token: "tok-123" }) }) : null),
      setItem() {},
    },
    location: { pathname: "/dashboard", hostname: "app.monarch.com" },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getComputedStyle: () => ({
      backgroundColor: "rgb(25, 25, 24)",
      color: "rgb(255, 255, 255)",
      border: "1px solid rgba(255,255,255,0.1)",
      borderRadius: "16px",
      boxShadow: "none",
      fontFamily: "sans-serif",
      marginBottom: "12px",
      getPropertyValue: () => "",
    }),
    matchMedia: () => ({ matches: true }),
    document: mockDocument,
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(enhSrc, ctx);
  await new Promise((r) => setTimeout(r, 25));

  const card = elementsById.get("milkweed-cashflow-pulldown-widget");
  assert.ok(card, "In-place dashboard chart widget must mount");

  // 1. Compare menu uses Top-Layer popover="auto" so it never clips behind sibling dashboard cards,
  //    and repositions pinned to the dashboard panel's ... trigger button when scrolling
  const cardCompareBtn = card.querySelector(".mw-earn-menu-btn");
  const cardCompareMenu = card.querySelector(".mw-compare-menu-popover");
  assert.equal(cardCompareMenu.getAttribute("popover"), "auto");

  cardCompareBtn.setRect({ left: 900, right: 932, top: 200, bottom: 232, width: 32, height: 32 });
  cardCompareBtn.dispatchEvent({ type: "click", detail: 1, button: 0 });
  assert.equal(cardCompareBtn.getAttribute("aria-expanded"), "true");
  const initialTop = cardCompareMenu.style.top;
  assert.equal(initialTop, "238px");

  // Simulate scrolling the dashboard panel up by 60px -> Compare menu moves with the panel (178px), never floating at 238px
  cardCompareBtn.setRect({ left: 900, right: 932, top: 140, bottom: 172, width: 32, height: 32 });
  for (const fn of docListeners.get("scroll") || []) fn({ type: "scroll" });
  assert.equal(
    cardCompareMenu.style.top,
    "178px",
    "Compare pulldown must stay pinned to the dashboard panel as it scrolls"
  );

  // 2. Open Expanded View <dialog>, open Compare menu, simulate Safari mousedown -> focusin(dialog) -> click on "This week vs. last week"
  const expandBtn = card.querySelector(".mw-earn-expand-btn");
  expandBtn.dispatchEvent({ type: "click", detail: 1, button: 0 });

  const dialog = elementsById.get("milkweed-expanded-chart-dialog");
  assert.ok(dialog && dialog.open, "Expanded view <dialog> must open via showModal()");

  const expCompareBtn = dialog.querySelector(".mw-earn-menu-btn");
  const expCompareMenu = dialog.querySelector(".mw-compare-menu-popover");
  assert.equal(expCompareMenu.getAttribute("popover"), "auto");

  expCompareBtn.dispatchEvent({ type: "click", detail: 1, button: 0 });
  assert.equal(expCompareBtn.getAttribute("aria-expanded"), "true");

  const weekOption = expCompareMenu
    .querySelectorAll('[role="menuitemradio"]')
    .find((b) => b.getAttribute("data-range-value") === "This week vs. last week");
  assert.ok(weekOption);

  // Simulate Safari macOS sequence when clicking a <button> inside <dialog>:
  // pointerdown -> mousedown -> focusin(target: dialog) -> click
  const mousedownEvt = { type: "mousedown", button: 0 };
  weekOption.dispatchEvent(mousedownEvt);
  for (const fn of docListeners.get("focusin") || []) {
    fn({ type: "focusin", target: dialog });
  }
  assert.equal(
    expCompareBtn.getAttribute("aria-expanded"),
    "true",
    "Safari focusin on <dialog> during mousedown must NOT prematurely close the Compare menu before click fires"
  );

  const reqCountBefore = graphqlRequests.length;
  weekOption.dispatchEvent({ type: "click", detail: 1, button: 0 });
  await new Promise((r) => setTimeout(r, 25));

  assert.ok(
    graphqlRequests.length > reqCountBefore,
    "Selecting a Compare mode in Expanded View must fetch new timeframe data"
  );
  const expSubtitle = dialog.querySelector(".mw-earn-subtitle");
  assert.match(
    expSubtitle.textContent,
    /this week/,
    "Expanded View header subtitle and chart must update to the newly selected Compare mode"
  );
});

test("Accounts performance '5 year change' parses yearly/monthly averages cleanly across positive, negative, compact, and All time lines", () => {
  // 1. Positive 5 year change with cents
  const pos5y = parseAccountsChangeLine("↗ $325,412.50 (+42.1%) 5 year change");
  assert.ok(pos5y);
  assert.equal(pos5y.amount, 325412.5);
  assert.equal(pos5y.years, 5);
  assert.equal(pos5y.months, 60);
  assert.equal(pos5y.avgPerYear, 65082.5);
  assert.equal(Math.round(pos5y.avgPerMonth * 100) / 100, 5423.54);
  assert.equal(formatAccountsChangeAverages(pos5y).text, "Avg +$65,082.50/yr · +$5,423.54/mo");

  // 2. Positive 5 year change without cents (matches Monarch's "Hide cents" preference)
  const noCents5y = parseAccountsChangeLine("+$325,412 (+42.1%) 5 year change");
  assert.ok(noCents5y);
  assert.equal(noCents5y.hasCents, false);
  assert.equal(formatAccountsChangeAverages(noCents5y).text, "Avg +$65,082/yr · +$5,424/mo");

  // 3. Negative change via downward arrow + negative percent (no minus on dollar figure)
  const negArrow = parseAccountsChangeLine("↘ $60,000 (-6.6%) 5 year change");
  assert.ok(negArrow);
  assert.equal(negArrow.amount, -60000);
  assert.equal(formatAccountsChangeAverages(negArrow).text, "Avg -$12,000/yr · -$1,000/mo");

  // 4. Negative change via Unicode minus (U+2212) on 10 year change
  const negUnicode = parseAccountsChangeLine("−$120,000.00 (−10.0%) 10 year change");
  assert.ok(negUnicode);
  assert.equal(negUnicode.amount, -120000);
  assert.equal(formatAccountsChangeAverages(negUnicode).text, "Avg -$12,000.00/yr · -$1,000.00/mo");

  // 5. Negative sign inferred from DOM hint (red color / downward icon / negative balanceDelta)
  const negHint = parseAccountsChangeLine("$120,000 (15%) 5 year change", { isNegativeHint: true });
  assert.ok(negHint);
  assert.equal(negHint.amount, -120000);
  assert.equal(formatAccountsChangeAverages(negHint).text, "Avg -$24,000/yr · -$2,000/mo");

  // 6. Compact currency suffix ($250K)
  const compact = parseAccountsChangeLine("+$250K (+35%) 5 year change");
  assert.ok(compact);
  assert.equal(compact.amount, 250000);
  assert.equal(compact.avgPerYear, 50000);

  // 7. Defensive: if a line contains an unrelated leading dollar amount, picks the change figure right before "5 year change"
  const twoAmts = parseAccountsChangeLine("$2,450,000.00 +$325,412.50 (+15.3%) 5 year change");
  assert.ok(twoAmts);
  assert.equal(twoAmts.amount, 325412.5);

  // 8. All time change with spanDays >= 365
  const allTime = parseAccountsChangeLine("+$240,000 (+45%) All time change", { spanDays: 1461 });
  assert.ok(allTime);
  assert.equal(Math.round(allTime.avgPerYear), 60000);
  assert.equal(Math.round(allTime.avgPerMonth), 5000);

  // 9. Short month-only change returns null
  assert.equal(parseAccountsChangeLine("+$4,200 (+1.2%) 1 month change"), null);
});

test("Accounts page DOM integration appends same-line average/yr and average/mo on '5 year change' and cleans up on timeframe switch or hover", async () => {
  const enhSrc = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchEnhancements.js"), "utf8");
  const mainHookSrc = fs.readFileSync(path.join(EXT_DIR, "src/content/monarchMainHook.js"), "utf8");

  // 1. Verify monarchMainHook broadcasts Accounts chart span & delta on /accounts
  const hookDocAttrs = new Map();
  let spanEventDetail = null;
  let registeredTickFn = null;
  const hookCtx = vm.createContext({
    console,
    Date,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    JSON,
    Math,
    Response,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    location: { pathname: "/accounts", search: "?chartType=performance&timeframe=month", hostname: "app.monarch.com" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    history: { pushState() {}, replaceState() {} },
    fetch: async () => new Response("{}"),
    addEventListener() {},
    dispatchEvent(evt) {
      if (evt?.type === "milkweed:accounts-span") spanEventDetail = evt.detail;
    },
    document: {
      documentElement: {
        setAttribute(k, v) { hookDocAttrs.set(k, String(v)); },
        getAttribute(k) { return hookDocAttrs.get(k) ?? null; },
      },
    },
    webpackChunkweb: [],
  });
  hookCtx.window = hookCtx;
  hookCtx.globalThis = hookCtx;
  vm.runInContext(mainHookSrc, hookCtx);

  const mockExports = {};
  const mockWpReq = {
    d(target, def) {
      for (const k of Object.keys(def)) {
        Object.defineProperty(target, k, { get: def[k], enumerable: true });
      }
    },
  };
  const tickFactory = function (_m, exports, req) {
    function calcTicks(data, key, fmt) {
      return { interval: "preserveStart", ticks: data.map((d) => d[key]), tickFormatter: fmt };
    }
    req.d(exports, { default: () => calcTicks });
  };
  hookCtx.webpackChunkweb.push([["accounts_ticks"], { 999: tickFactory }]);
  // Extract the patched factory from the pushed chunk and execute it
  const pushedChunk = hookCtx.webpackChunkweb[hookCtx.webpackChunkweb.length - 1];
  pushedChunk[1][999]({}, mockExports, mockWpReq);
  registeredTickFn = mockExports.default;
  registeredTickFn(
    [
      { date: "2021-12-14", balance: 1000000 },
      { date: "2026-12-14", balance: 1325412.5 },
    ],
    "date",
    (d) => d
  );
  assert.ok(spanEventDetail, "monarchMainHook must dispatch milkweed:accounts-span");
  assert.equal(spanEventDetail.firstDate, "2021-12-14");
  assert.equal(spanEventDetail.lastDate, "2026-12-14");
  assert.equal(spanEventDetail.spanDays, 1826);
  assert.equal(spanEventDetail.delta, 325412.5);
  assert.ok(hookDocAttrs.get("data-milkweed-accounts-span"));

  // 2. Verify monarchEnhancements injects same-line avg/yr and avg/mo next to "5 year change"
  function makeMiniEl(tagName, text = "") {
    const attrs = new Map();
    const children = [];
    const el = {
      tagName: String(tagName || "DIV").toUpperCase(),
      nodeType: 1,
      id: "",
      className: "",
      parentElement: null,
      style: {
        cssText: "",
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
      },
      _text: text,
      get children() { return children; },
      get childNodes() { return children; },
      get textContent() {
        return children.length ? children.map((c) => c.textContent).join("") : this._text;
      },
      set textContent(v) {
        children.length = 0;
        this._text = String(v ?? "");
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "id") this.id = String(v);
        if (k === "class") this.className = String(v);
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        if (child.parentElement && child.parentElement !== this) child.remove?.();
        child.parentElement = this;
        children.push(child);
        return child;
      },
      append(...nodes) { nodes.forEach((n) => this.appendChild(n)); },
      insertAdjacentElement(pos, child) {
        if (pos === "afterend" && this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx !== -1) {
            if (child.parentElement) child.remove?.();
            child.parentElement = this.parentElement;
            this.parentElement.children.splice(idx + 1, 0, child);
          }
        }
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx !== -1) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      },
      matches(sel) {
        return sel.split(",").map((s) => s.trim()).some((part) => {
          if (part.startsWith("#")) return this.id === part.slice(1);
          if (part.startsWith(".")) return this.className.split(/\s+/).includes(part.slice(1));
          if (part.startsWith("[") && part.endsWith("]")) {
            const inner = part.slice(1, -1);
            const [k, v] = inner.split("=");
            const actual = this.getAttribute(k);
            if (v === undefined) return actual !== null;
            return actual === v.replace(/^["']|["']$/g, "");
          }
          return this.tagName === part.toUpperCase();
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (c.matches(sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return el;
  }

  const body = makeMiniEl("body");
  const head = makeMiniEl("head");
  const docEl = makeMiniEl("html");
  docEl.append(head, body);

  const headerCol = makeMiniEl("div");
  headerCol.style.flexDirection = "column";
  const netWorthHeadline = makeMiniEl("div", "$2,450,000.00");
  const changeRow = makeMiniEl("div");
  changeRow.style.display = "flex";
  changeRow.style.flexDirection = "row";
  const deltaSpan = makeMiniEl("span", "↗ $325,412.50 (+15.3%)");
  const periodSpan = makeMiniEl("span", "5 year change");
  changeRow.append(deltaSpan, periodSpan);
  headerCol.append(netWorthHeadline, changeRow);
  body.appendChild(headerCol);

  const winListeners = new Map();
  let bodyObserverCb = null;
  const enhCtx = vm.createContext({
    console,
    Date,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    JSON,
    Math,
    Promise,
    requestAnimationFrame: (fn) => fn(),
    MutationObserver: class MutationObserver {
      constructor(cb) { this._cb = cb; }
      observe(target) {
        if (target === body) bodyObserverCb = this._cb;
      }
      disconnect() {}
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: {
      pathname: "/accounts",
      search: "?chartType=performance&timeframe=month",
      hostname: "app.monarch.com",
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    getComputedStyle: (el) => ({
      flexDirection: el?.style?.flexDirection || "row",
      display: el?.style?.display || "block",
      color: el?.style?.color || "rgb(255, 255, 255)",
      backgroundColor: "rgb(20, 20, 22)",
      getPropertyValue: () => "",
    }),
    matchMedia: () => ({ matches: true }),
    document: {
      cookie: "",
      head,
      body,
      documentElement: docEl,
      getElementById: (id) => docEl.querySelector(`#${id}`),
      querySelector: (sel) => docEl.querySelector(sel),
      querySelectorAll: (sel) => docEl.querySelectorAll(sel),
      createElement: (tag) => makeMiniEl(tag),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  enhCtx.window = enhCtx;
  enhCtx.globalThis = enhCtx;

  vm.runInContext(enhSrc, enhCtx);

  const avgEl = changeRow.querySelector('[data-milkweed-accounts-avg="1"]');
  assert.ok(avgEl, "Same-line average badge must be appended inside the '5 year change' row");
  assert.equal(avgEl.parentElement, changeRow, "Average badge must sit on the exact same row as '5 year change'");
  assert.match(avgEl.textContent, /Avg \+\$65,082\.50\/yr · \+\$5,423\.54\/mo/);
  assert.doesNotMatch(avgEl.textContent, /490,000/, "Must NOT divide the $2,450,000 net worth headline");

  // Switching to "10 year change" updates the average in place
  periodSpan.textContent = "10 year change";
  bodyObserverCb?.([{ target: periodSpan }]);
  const updatedAvgEl = changeRow.querySelector('[data-milkweed-accounts-avg="1"]');
  assert.ok(updatedAvgEl);
  assert.match(updatedAvgEl.textContent, /Avg \+\$32,541\.25\/yr · \+\$2,711\.77\/mo/);

  // Switching to "1 month change" (or hovering a single date) removes the badge cleanly
  periodSpan.textContent = "1 month change";
  bodyObserverCb?.([{ target: periodSpan }]);
  assert.equal(
    changeRow.querySelector('[data-milkweed-accounts-avg="1"]'),
    null,
    "Badge must be removed when switching to '1 month change'"
  );
});
