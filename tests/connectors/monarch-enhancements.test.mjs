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
  formatTooltipHeader,
  formatMonthYearShort,
  injectExtendedAccountPresets,
  inferCompareRangeFromSpendingText,
  normalizeDashboardWidgetPrefs,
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
