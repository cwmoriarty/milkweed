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
  const STYLE_VERSION = "17";
  const KILL_GOLDI_DIRECT_KEY = "milkweed_kill_goldi";
  const RECONCILED_ORDERS_KEY = "milkweed_reconciled_orders";
  const ACCOUNTS_AVG_ATTR = "data-milkweed-accounts-avg";
  const RETAIL_SYNC_BAR_ID = "milkweed-retail-sync-bar";
  const RETAIL_SYNC_ROW_ATTR = "data-milkweed-retail-row";
  const RETAIL_SYNC_DRAWER_ID = "milkweed-retail-drawer-card";
  const RETAIL_SYNC_TAB_ATTR = "data-milkweed-retail-tab-link";
  const HEADER_BRAND_BTN_ID = "milkweed-header-brand-btn";
  const INVITE_REPLACEMENT_ATTR = "data-milkweed-invite-replacement";
  const HIDDEN_INVITE_ATTR = "data-milkweed-hidden-invite";
  const HIDDEN_REFERRALS_PANE_ATTR = "data-milkweed-hidden-referrals";
  const CONFIG_PAGE_ID = "milkweed-monarch-config-page";
  const PULLDOWN_CARD_ID = "milkweed-cashflow-pulldown-widget";
  const EXPANDED_DIALOG_ID = "milkweed-expanded-chart-dialog";
  const LEGACY_EARNING_CARD_ID = "milkweed-earning-dashboard-widget";
  const LEGACY_EVS_CARD_ID = "milkweed-earning-vs-spending-dashboard-widget";
  const CUSTOMIZE_GROUP_ID = "milkweed-customize-dashboard-toggles";
  const MONARCH_PREFS_KEY = "milkweed_monarch_prefs";
  const LEGACY_WIDGET_PREFS_KEY = "milkweed_dashboard_widgets";
  const PERSISTENT_CHUNK_PREFIX = "milkweed_cf_chunk_v1:";
  const SHARED_COOLDOWN_LS_KEY = "milkweed_monarch_cooldown_until";
  const ACTIVE_CACHE_TTL_MS = 15 * 60 * 1000;
  const HISTORICAL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const DASHBOARD_SETTLE_MS =
    typeof window.__milkweedDashboardSettleMs === "number" ? window.__milkweedDashboardSettleMs : 950;
  const CHUNK_SPACING_MS =
    typeof window.__milkweedChunkSpacingMs === "number" ? window.__milkweedChunkSpacingMs : 260;
  const ZOOM_MIN = 1;
  const ZOOM_MAX = 12;
  const ZOOM_STEP = 1.4;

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
    openMenuHost: null,
    resizeObserver: null,
    isExpanded: false,
    zoomFactor: 1,
    expandedScrollLeft: 0,
    lastExpandedBasePlotW: 0,
    expandedResizeObserver: null,
    sampledNativeOrange: null,
  };

  let spendingCardObserver = null;
  let observedSpendingEl = null;
  let reconciledOrdersLedger = loadLocalReconciledOrders();
  let observedRetailOrders = loadInitialObservedRetailOrders();
  const sidebarSettings = {
    autoSyncTier1: false,
    lookbackDays: 60,
    tolerance: 0.01,
    toleranceDays: 14,
    splitMode: "split",
    customTag: "",
    sampledByTheme: { light: null, dark: null },
  };
  const DEFAULT_CONNECTOR_SIGNIN_URLS = {
    amazon: "https://www.amazon.com/your-orders/orders",
    target: "https://www.target.com/orders",
    shop_app: "https://shop.com/orders",
    walmart: "https://www.walmart.com/orders",
    costco: "https://www.costco.com/myaccount/#/app/4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf/ordersandpurchases",
  };
  const DEFAULT_CONNECTOR_LOGOUT_URLS = {
    amazon: "https://www.amazon.com/gp/flex/sign-out.html?path=%2Fgp%2Fyourstore%2Fhome&signIn=1&useRedirectOnSuccess=1&action=sign-out",
    target: "https://www.target.com/account",
    shop_app: "https://shop.com/account",
    walmart: "https://www.walmart.com/account",
    costco: "https://www.costco.com/Logoff",
  };
  const configPageState = {
    hydrated: false,
    hydrating: false,
    rechecking: false,
    monarchConnected: true,
    monarchRateLimited: false,
    hasMapPermissions: false,
    hasStoredMonarchToken: false,
    manualTokenStatus: "",
    manualTokenError: false,
    allConnectors: [
      { id: "amazon", displayName: "Amazon", enabled: true, signinUrl: DEFAULT_CONNECTOR_SIGNIN_URLS.amazon, logoutUrl: DEFAULT_CONNECTOR_LOGOUT_URLS.amazon },
      { id: "target", displayName: "Target & Target Circle", enabled: true, signinUrl: DEFAULT_CONNECTOR_SIGNIN_URLS.target, logoutUrl: DEFAULT_CONNECTOR_LOGOUT_URLS.target },
      { id: "shop_app", displayName: "Shop Pay (Shopify DTC)", enabled: true, signinUrl: DEFAULT_CONNECTOR_SIGNIN_URLS.shop_app, logoutUrl: DEFAULT_CONNECTOR_LOGOUT_URLS.shop_app },
      { id: "walmart", displayName: "Walmart", enabled: true, signinUrl: DEFAULT_CONNECTOR_SIGNIN_URLS.walmart, logoutUrl: DEFAULT_CONNECTOR_LOGOUT_URLS.walmart },
      { id: "costco", displayName: "Costco Wholesale", enabled: true, signinUrl: DEFAULT_CONNECTOR_SIGNIN_URLS.costco, logoutUrl: DEFAULT_CONNECTOR_LOGOUT_URLS.costco },
    ],
    retailers: [],
    tags: [],
    ignoredCount: 0,
    permissionNeededFor: null,
    lastNonConfigRoute: "/dashboard",
    savedDocTitle: "",
  };

  function loadLocalReconciledOrders() {
    try {
      const raw = window.localStorage?.getItem?.(RECONCILED_ORDERS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      }
    } catch (_) {}
    return {};
  }

  function saveLocalReconciledOrders(nextObj) {
    const clean = nextObj && typeof nextObj === "object" && !Array.isArray(nextObj) ? nextObj : {};
    reconciledOrdersLedger = clean;
    try {
      window.localStorage?.setItem?.(RECONCILED_ORDERS_KEY, JSON.stringify(clean));
    } catch (_) {}
  }

  function loadInitialObservedRetailOrders() {
    try {
      const raw = document.documentElement?.getAttribute?.("data-milkweed-retail-orders");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (_) {}
    return [];
  }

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
      const directKill = window.localStorage.getItem(KILL_GOLDI_DIRECT_KEY);
      if (directKill === "1") killGoldi = true;
      else if (directKill === "0") killGoldi = false;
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
      window.localStorage.setItem(KILL_GOLDI_DIRECT_KEY, prefs.killGoldi ? "1" : "0");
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

  const FLOATING_GOLDI_SWEEP_SELECTOR = [
    "[data-story-assistant]",
    "[data-goldi-anchor]",
    '[data-is-ai="true"]',
    "[data-assistant-handoff]",
    '[data-external-id^="assistant-"]',
    '[data-external-id*="-assistant-"]',
    '[data-external-id$="-assistant"]',
    '[data-external-id="minimized-assistant-button"]',
    '[data-external-id="floating-assistant"]',
    '[data-external-id="persistent-assistant"]',
    '[data-external-id="modal-assistant"]',
    '[data-external-id="animated-modal-assistant"]',
    '[data-external-id="assistant-rail"]',
    '[data-external-id="assistant-avatar"]',
    '[data-external-id="assistant-avatar-legacy"]',
    '[data-external-id="monarch-agent-route"]',
    '[data-external-id="onboarding-attribution-ai-follow-up"]',
    '[data-external-id="insights-button"]',
    '[data-external-id="transaction-explain-modal"]',
    '[data-testid^="assistant-"]',
    '[data-testid*="-assistant"]',
    '[data-testid="assistant-face-hop"]',
    '[data-testid="goldi-body"]',
    '[data-testid*="goldi" i]',
    '[data-resize-handle][aria-label*="assistant" i]',
    '[data-resize-handle][aria-label*="goldi" i]',
    '[data-external-id="panel-resize-handle"][aria-label*="assistant" i]',
    '[data-external-id="panel-resize-handle"][aria-label*="goldi" i]',
    'button[aria-label="Open assistant"]',
    'button[aria-label="Open Monarch assistant"]',
    'button[title="Open Monarch assistant"]',
    'button[title="Open assistant"]',
    'button[aria-label="Restore AI Assistant"]',
    'button[aria-label*="assistant" i]',
    'button[title*="assistant" i]',
    'button[aria-label*="Goldi" i]',
    'button[title*="Goldi" i]',
    'button[aria-label*="Ask AI" i]',
    'button[aria-label*="Monarch AI" i]',
    'button[aria-label*="AI insight" i]',
    'button[aria-label*="Explain with AI" i]',
    'svg[name="goldi-face"]',
    '[style*="--sparkle-entrance-delay"]',
    'div[style*="--goldi-drawer-width"]',
    'div[aria-hidden="true"][style*="2147483646"]',
    'a[href="/assistant"]',
    'a[href^="/assistant/"]',
    'a[href="/assistant-arena"]',
    'a[href^="/assistant-arena/"]',
  ].join(", ");

  const AI_CMDK_ITEM_TEXT_RE =
    /^(?:Toggle\s+(?:Goldi|Assistant(?:\s+panel)?)|Open\s+(?:Goldi|(?:AI\s+|Monarch\s+)?Assistant)|Ask\s+(?:Goldi|(?:AI\s+|Monarch\s+)?Assistant)\b|AI\s+Assistant\b)/i;

  function markNodeKilled(target) {
    if (!target || isInsideMilkweedUi(target)) return;
    if (target.getAttribute?.("data-mw-killed-goldi") === "1") return;
    const prevDisplay = target.style?.getPropertyValue?.("display") || "";
    const prevPriority = target.style?.getPropertyPriority?.("display") || "";
    if (prevDisplay) {
      target.setAttribute("data-mw-prev-display", prevDisplay);
      if (prevPriority) target.setAttribute("data-mw-prev-display-priority", prevPriority);
    }
    target.setAttribute("data-mw-killed-goldi", "1");
    target.style?.setProperty?.("display", "none", "important");
  }

  function restoreNodeKilled(el) {
    if (!el) return;
    const prevDisplay = el.getAttribute?.("data-mw-prev-display");
    if (prevDisplay !== null && prevDisplay !== undefined) {
      const prevPriority = el.getAttribute?.("data-mw-prev-display-priority") || "";
      el.style?.setProperty?.("display", prevDisplay, prevPriority);
      el.removeAttribute?.("data-mw-prev-display");
      el.removeAttribute?.("data-mw-prev-display-priority");
    } else {
      el.style?.removeProperty?.("display");
    }
    el.removeAttribute?.("data-mw-killed-goldi");
  }

  function resolveAiKillTarget(el) {
    if (!el) return null;
    const tagUpper = String(el.tagName || "").toUpperCase();
    if (tagUpper === "SPAN" || tagUpper === "SVG") {
      let cur = el.parentElement;
      for (let depth = 0; cur && depth < 4; depth++) {
        if (String(cur.tagName || "").toUpperCase() === "BUTTON") return cur;
        cur = cur.parentElement;
      }
    }
    return el;
  }

  function sweepFloatingGoldiNodes(kill) {
    if (!document.documentElement) return;
    if (!kill) {
      document.querySelectorAll('[data-mw-killed-goldi="1"]').forEach(restoreNodeKilled);
      document
        .querySelectorAll("[data-assistant-handoff-palette] input")
        .forEach((inp) => {
          const orig = inp.getAttribute?.("data-mw-orig-placeholder");
          if (orig) {
            inp.setAttribute("placeholder", orig);
            inp.removeAttribute("data-mw-orig-placeholder");
          }
        });
      return;
    }

    document.querySelectorAll(FLOATING_GOLDI_SWEEP_SELECTOR).forEach((el) => {
      markNodeKilled(resolveAiKillTarget(el));
    });

    document.querySelectorAll("[data-shell-panel]").forEach((panel) => {
      const hasAi = panel.querySelector?.(
        '[data-story-assistant], [data-goldi-anchor], [data-external-id^="assistant-"], [data-testid^="assistant-"], [data-testid="goldi-body"]'
      );
      if (hasAi) {
        markNodeKilled(panel);
        const prev = panel.previousElementSibling;
        if (prev?.tagName === "DIV" && String(prev.getAttribute?.("style") || "").includes("width")) {
          markNodeKilled(prev);
        }
      }
    });

    document.querySelectorAll("[cmdk-item]").forEach((item) => {
      const label = String(item.textContent || "").trim();
      if (
        item.getAttribute?.("data-is-ai") === "true" ||
        item.getAttribute?.("data-assistant-handoff") !== null ||
        AI_CMDK_ITEM_TEXT_RE.test(label)
      ) {
        markNodeKilled(item);
      }
    });

    document.querySelectorAll("[data-assistant-handoff-palette] input").forEach((inp) => {
      const ph = String(inp.getAttribute?.("placeholder") || inp.placeholder || "");
      if (/\bask\b.*\bquestion\b/i.test(ph)) {
        if (!inp.getAttribute?.("data-mw-orig-placeholder")) {
          inp.setAttribute("data-mw-orig-placeholder", ph);
        }
        inp.setAttribute("placeholder", "Search or type a command...");
      }
    });
  }

  function applyKillGoldiState() {
    ensureStylesheet();
    const root = document.documentElement;
    if (!root) return;
    if (prefs.killGoldi) {
      root.setAttribute("data-milkweed-kill-goldi", "1");
      sweepFloatingGoldiNodes(true);
      const path = String(window.location?.pathname || "");
      if (
        path === "/assistant" ||
        path.startsWith("/assistant/") ||
        path === "/assistant-arena" ||
        path.startsWith("/assistant-arena/")
      ) {
        navigateSpa("/dashboard", { replace: true });
      }
    } else {
      root.removeAttribute("data-milkweed-kill-goldi");
      sweepFloatingGoldiNodes(false);
    }
  }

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

  function refreshExtensionStoragePrefs() {
    if (!browserAPI?.storage?.local?.get) return;
    const keys = [
      "kill_goldi",
      "enable_evs_chart",
      "monarch_rate_limit_until",
      RECONCILED_ORDERS_KEY,
      "auto_sync_tier1",
      "lookback_days",
      "tolerance",
      "tolerance_days",
      "split_mode",
      "custom_tag",
    ];
    try {
      // Safari & Firefox `browser.storage.local.get` reject >1 argument with TypeError ("Too many arguments");
      // Chrome MV3, Safari, and Firefox all return a Promise when called with 1 argument.
      if (globalThis.browser?.storage?.local?.get) {
        Promise.resolve(globalThis.browser.storage.local.get(keys))
          .then(applyStorageValues)
          .catch(() => {});
      } else {
        const maybePromise = browserAPI.storage.local.get(keys);
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(applyStorageValues).catch(() => {});
        } else {
          browserAPI.storage.local.get(keys, applyStorageValues);
        }
      }
    } catch (_) {
      try {
        globalThis.chrome?.storage?.local?.get?.(keys, applyStorageValues);
      } catch (_) {}
    }
  }

  function emitMainWorldKillGoldiSync(killGoldi) {
    if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
      try {
        window.dispatchEvent(
          new CustomEvent("milkweed:kill-goldi-change", { detail: { killGoldi: Boolean(killGoldi) } })
        );
      } catch (_) {}
    }
  }

  function initExtensionStorageSync() {
    refreshExtensionStoragePrefs();

    try {
      browserAPI?.storage?.onChanged?.addListener((changes, area) => {
        if (area && area !== "local") return;
        if (changes?.monarch_rate_limit_until !== undefined) {
          const until = Number(changes.monarch_rate_limit_until.newValue || 0);
          if (Number.isFinite(until) && until > Date.now()) {
            applyMonotonicCooldownUntil(until, { syncExtensionStorage: false });
          }
        }
        if (changes?.[RECONCILED_ORDERS_KEY] !== undefined) {
          saveLocalReconciledOrders(changes[RECONCILED_ORDERS_KEY].newValue || {});
          scheduleSync();
        }
        let sidebarFieldsChanged = false;
        if (changes?.auto_sync_tier1 !== undefined) {
          sidebarSettings.autoSyncTier1 = Boolean(changes.auto_sync_tier1.newValue);
          sidebarFieldsChanged = true;
        }
        if (changes?.lookback_days !== undefined) {
          const lb = Number(changes.lookback_days.newValue);
          if (Number.isFinite(lb) && lb > 0) {
            sidebarSettings.lookbackDays = lb;
            sidebarFieldsChanged = true;
          }
        }
        if (changes?.tolerance !== undefined) {
          const tol = Number(changes.tolerance.newValue);
          if (Number.isFinite(tol) && tol >= 0) {
            sidebarSettings.tolerance = tol;
            sidebarFieldsChanged = true;
          }
        }
        if (changes?.tolerance_days !== undefined) {
          const days = Number(changes.tolerance_days.newValue);
          if (Number.isFinite(days) && days >= 0) {
            sidebarSettings.toleranceDays = days;
            sidebarFieldsChanged = true;
          }
        }
        if (changes?.split_mode !== undefined && changes.split_mode.newValue) {
          sidebarSettings.splitMode = String(changes.split_mode.newValue);
          sidebarFieldsChanged = true;
        }
        if (changes?.custom_tag !== undefined) {
          sidebarSettings.customTag = changes.custom_tag.newValue ? String(changes.custom_tag.newValue) : "";
          sidebarFieldsChanged = true;
        }
        if (sidebarFieldsChanged) {
          refreshConfigPageControls();
        }
        if (
          (changes?.enabled_connectors !== undefined ||
            changes?.retailer_last_scan_counts !== undefined ||
            changes?.milkweed_permissions_updated_at !== undefined) &&
          isOnMilkweedConfigRoute()
        ) {
          hydrateConfigPageFromBackground({
            forceLiveCheck: changes?.milkweed_permissions_updated_at !== undefined,
          });
        }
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
          if (nextPatch.killGoldi !== undefined) emitMainWorldKillGoldiSync(prefs.killGoldi);
          applyKillGoldiState();
          refreshCustomizeToggleVisuals();
          refreshConfigPageControls();
          scheduleSync();
        }
      });
    } catch (_) {}

    try {
      browserAPI?.runtime?.onMessage?.addListener?.((message, sender, sendResponse) => {
        if (!isTrustedExtensionSender(sender)) return false;
        if (message?.type === "MILKWEED_SET_KILL_GOLDI" && message.killGoldi !== undefined) {
          const nextVal = Boolean(message.killGoldi);
          saveLocalPrefs({ killGoldi: nextVal }, { syncExtensionStorage: false });
          emitMainWorldKillGoldiSync(nextVal);
          applyKillGoldiState();
          refreshCustomizeToggleVisuals();
          scheduleSync();
          sendResponse?.({ ok: true, killGoldi: nextVal });
        } else if (message?.type === "SYNC_RECONCILED_ORDERS" && message.reconciledOrders !== undefined) {
          saveLocalReconciledOrders(message.reconciledOrders);
          scheduleSync();
          sendResponse?.({ ok: true });
        } else if (message?.type === "MILKWEED_NAVIGATE" && typeof message.route === "string") {
          const nextRoute = message.route.trim();
          if (nextRoute.startsWith("/") && !nextRoute.startsWith("//") && !/[\r\n]/.test(nextRoute)) {
            navigateSpa(nextRoute);
            sendResponse?.({ ok: true, route: nextRoute });
          } else {
            sendResponse?.({ ok: false, error: "Invalid route" });
          }
        }
        return false;
      });
    } catch (_) {}
  }

  function applyStorageValues(data) {
    if (!data || typeof data !== "object") return;
    if (data.monarch_rate_limit_until !== undefined) {
      const until = Number(data.monarch_rate_limit_until || 0);
      if (Number.isFinite(until) && until > Date.now()) {
        applyMonotonicCooldownUntil(until, { syncExtensionStorage: false });
      }
    }
    if (data[RECONCILED_ORDERS_KEY] !== undefined) {
      saveLocalReconciledOrders(data[RECONCILED_ORDERS_KEY]);
      scheduleSync();
    }
    if (data.auto_sync_tier1 !== undefined) {
      sidebarSettings.autoSyncTier1 = Boolean(data.auto_sync_tier1);
    }
    if (data.lookback_days !== undefined) {
      const lb = Number(data.lookback_days);
      if (Number.isFinite(lb) && lb > 0) sidebarSettings.lookbackDays = lb;
    }
    if (data.tolerance !== undefined) {
      const tol = Number(data.tolerance);
      if (Number.isFinite(tol) && tol >= 0) sidebarSettings.tolerance = tol;
    }
    if (data.tolerance_days !== undefined) {
      const days = Number(data.tolerance_days);
      if (Number.isFinite(days) && days >= 0) sidebarSettings.toleranceDays = days;
    }
    if (data.split_mode) {
      sidebarSettings.splitMode = String(data.split_mode);
    }
    if (data.custom_tag !== undefined) {
      sidebarSettings.customTag = data.custom_tag ? String(data.custom_tag) : "";
    }
    refreshConfigPageControls();
    const patch = {};
    if (data.kill_goldi !== undefined) {
      patch.killGoldi = Boolean(data.kill_goldi);
    }
    if (data.enable_evs_chart !== undefined) {
      patch.enableEvsChart = Boolean(data.enable_evs_chart);
    }
    if (Object.keys(patch).length > 0) {
      const prevKill = prefs.killGoldi;
      saveLocalPrefs(patch, { syncExtensionStorage: false });
      if (patch.killGoldi !== undefined && prefs.killGoldi !== prevKill) {
        emitMainWorldKillGoldiSync(prefs.killGoldi);
      }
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
    return -raw;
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
    const loopMax = Math.min(maxDay, currentMonthMax);
    const out = [];
    for (let d = 1; d <= loopMax; d++) {
      let sum = 0;
      for (const rows of nonZeroMonths) {
        const match = rows.find((r) => parseIsoParts(r?.groupBy?.day)?.day === d);
        if (match) {
          sum += extractor(match);
        }
      }
      const avgVal = sum / nonZeroMonths.length;
      out.push({
        summary: {
          [fieldName]: fieldName === "sumExpense" ? -avgVal : avgVal,
        },
        groupBy: {
          day: formatIsoParts({
            year: todayParts.year,
            month: todayParts.month,
            day: d,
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

  function computeNiceYAxisTicks(maxValue, minValue = 0) {
    const segments = 4;
    const safeMin = Math.min(0, Number(minValue) || 0);
    const safeMax = Math.max(0, Number(maxValue) || 0);
    if (safeMin < 0) {
      const span = Math.max(1, safeMax - safeMin);
      const rawStep = span / segments;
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
      const start = Math.floor(safeMin / step) * step;
      const out = [];
      for (let i = 0; i <= segments; i++) out.push(Math.round((start + step * i) * 100) / 100);
      if (out[out.length - 1] < safeMax) {
        out.push(Math.round((out[out.length - 1] + step) * 100) / 100);
      }
      return out;
    }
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

  function clampZoomFactor(zoom) {
    const num = Number(zoom);
    if (!Number.isFinite(num)) return ZOOM_MIN;
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(num * 100) / 100));
  }

  function computeAnchoredScrollLeft({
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

  function computeZoomAdaptiveXAxisTicks(mergedData, rawRange, zoomFactor = 1) {
    const zoom = clampZoomFactor(zoomFactor);
    if (zoom <= 1.05) {
      return computeXAxisTicks(mergedData, rawRange);
    }
    const range = normalizeCompareRange(rawRange);
    if (!mergedData.length) return [];

    if (range === COMPARE_RANGES.THIS_WEEK_VS_LAST_WEEK) {
      return mergedData.map((pt) => {
        const wd = SHORT_WEEKDAYS_ISO[(pt.day - 1) % 7] || `Day ${pt.day}`;
        const dateStr = zoom >= 2 ? formatShortDayLabel(pt.date || pt.previousDate, false) : "";
        return { day: pt.day, label: dateStr ? `${wd} (${dateStr})` : wd };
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
        ticks.push({
          day: pt.day,
          label: formatShortDayLabel(iso, rollingYears > 0) || `Day ${pt.day}`,
        });
      }
      return ticks;
    }

    const step = Math.max(1, Math.ceil(total / targetTicks));
    const ticks = [];
    for (let idx = 0; idx < total; idx += step) {
      const pt = mergedData[idx];
      const iso = pt?.date || pt?.previousDate;
      const dateStr = zoom >= 2.5 ? formatShortDayLabel(iso, false) : "";
      ticks.push({ day: pt.day, label: dateStr || `Day ${pt.day}` });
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
    const graphEl = spendingEl.querySelector('[data-external-id="cash-flow-dashboard-widget-graph"]');
    const descText = String(descEl?.textContent || "").toLowerCase();
    const fullText = `${descText} ${String(graphEl?.textContent || "").toLowerCase()}`;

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

  let chartQueueChain = Promise.resolve();
  let lastChartFetchAt = 0;
  let observedRateLimitUntilMs = 0;
  const PERSISTENT_CHUNK_INDEX_KEY = "milkweed_cf_chunk_index_v1";
  const PERSISTENT_CHUNK_SCOPE_KEY = "milkweed_cf_chunk_scope_v1";

  function hashUserScope(raw) {
    let h = 5381;
    const str = String(raw || "");
    for (let i = 0; i < str.length; i++) {
      h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    }
    return h.toString(36);
  }

  function getActiveUserCacheScope() {
    try {
      const profId = window.localStorage?.getItem?.("milkweed_monarch_profile_id");
      if (profId && profId !== "milkweed-user-profile") {
        return `p_${hashUserScope(profId)}`;
      }
      const token = readAuthTokenFromPersistRoot();
      if (token) return `t_${hashUserScope(token)}`;
    } catch (_) {}
    return "anon";
  }

  function purgeAllPersistentCashFlowChunks() {
    aggregateCache.clear();
    try {
      const ls = window.localStorage;
      if (!ls) return;
      const toRemove = [];
      if (typeof ls.length === "number" && typeof ls.key === "function") {
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k && k.startsWith(PERSISTENT_CHUNK_PREFIX)) toRemove.push(k);
        }
      }
      for (const k of toRemove) ls.removeItem?.(k);
      ls.removeItem?.(PERSISTENT_CHUNK_INDEX_KEY);
    } catch (_) {}
  }

  function ensureCacheScopeMatchesActiveUser() {
    const scope = getActiveUserCacheScope();
    try {
      const ls = window.localStorage;
      const savedScope = ls?.getItem?.(PERSISTENT_CHUNK_SCOPE_KEY);
      if (savedScope && savedScope !== scope) {
        purgeAllPersistentCashFlowChunks();
      }
      if (savedScope !== scope) {
        ls?.setItem?.(PERSISTENT_CHUNK_SCOPE_KEY, scope);
      }
    } catch (_) {}
    return scope;
  }

  function applyMonotonicCooldownUntil(untilMs, { syncExtensionStorage = true } = {}) {
    if (!Number.isFinite(untilMs) || untilMs <= Date.now()) return observedRateLimitUntilMs;
    let merged = Math.max(observedRateLimitUntilMs, untilMs);
    try {
      const lsVal = Number(window.localStorage?.getItem?.(SHARED_COOLDOWN_LS_KEY) || 0);
      if (Number.isFinite(lsVal) && lsVal > merged) merged = lsVal;
      observedRateLimitUntilMs = merged;
      window.localStorage?.setItem?.(SHARED_COOLDOWN_LS_KEY, String(merged));
    } catch (_) {
      observedRateLimitUntilMs = merged;
    }
    if (syncExtensionStorage && browserAPI?.storage?.local?.set) {
      try {
        Promise.resolve(browserAPI.storage.local.get?.("monarch_rate_limit_until"))
          .then((res) => {
            const stored = Number(res?.monarch_rate_limit_until || 0);
            const next = Math.max(merged, Number.isFinite(stored) ? stored : 0);
            if (next > stored) {
              return browserAPI.storage.local.set({ monarch_rate_limit_until: next });
            }
          })
          .catch(() => {});
      } catch (_) {}
    }
    return observedRateLimitUntilMs;
  }

  function readSharedCooldownUntilMs() {
    let until = observedRateLimitUntilMs;
    try {
      const lsVal = Number(window.localStorage?.getItem?.(SHARED_COOLDOWN_LS_KEY) || 0);
      if (Number.isFinite(lsVal) && lsVal > until) until = lsVal;
    } catch (_) {}
    if (until > observedRateLimitUntilMs) observedRateLimitUntilMs = until;
    return observedRateLimitUntilMs;
  }

  function recordSharedCooldownMs(pauseMs) {
    const safe = Math.min(Math.max(Number(pauseMs) || 0, 0), 60_000);
    if (!(safe > 0)) return;
    applyMonotonicCooldownUntil(Date.now() + safe, { syncExtensionStorage: true });
  }

  function chunkTtlMs(endDate) {
    const historicalCutoffIso = addDaysIso(localTodayIso(), -14);
    if (endDate && historicalCutoffIso && String(endDate) < historicalCutoffIso) {
      return HISTORICAL_CACHE_TTL_MS;
    }
    return ACTIVE_CACHE_TTL_MS;
  }

  function readCachedCashFlowChunk(startDate, endDate, { allowStale = false } = {}) {
    const scope = ensureCacheScopeMatchesActiveUser();
    const cacheKey = `${scope}:${startDate}:${endDate}`;
    const ttl = chunkTtlMs(endDate);
    const now = Date.now();
    const mem = aggregateCache.get(cacheKey);
    if (mem && (allowStale || now - mem.ts < ttl)) {
      return mem.rows;
    }
    try {
      const raw = window.localStorage?.getItem?.(`${PERSISTENT_CHUNK_PREFIX}${cacheKey}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.rows) && typeof parsed.ts === "number") {
          if (allowStale || now - parsed.ts < ttl) {
            aggregateCache.set(cacheKey, { ts: parsed.ts, rows: parsed.rows });
            return parsed.rows;
          }
        }
      }
    } catch (_) {}
    return null;
  }

  function writeCachedCashFlowChunk(startDate, endDate, rows) {
    const scope = ensureCacheScopeMatchesActiveUser();
    const cacheKey = `${scope}:${startDate}:${endDate}`;
    const fullKey = `${PERSISTENT_CHUNK_PREFIX}${cacheKey}`;
    const ts = Date.now();
    aggregateCache.set(cacheKey, { ts, rows });
    try {
      const ls = window.localStorage;
      if (!ls || typeof ls.setItem !== "function") return;
      let index = [];
      try {
        const rawIdx = ls.getItem?.(PERSISTENT_CHUNK_INDEX_KEY);
        if (rawIdx) {
          const parsedIdx = JSON.parse(rawIdx);
          if (Array.isArray(parsedIdx)) index = parsedIdx;
        }
      } catch (_) {}
      index = index.filter((entry) => entry && entry.key && entry.key !== fullKey);
      index.push({ key: fullKey, ts });
      while (index.length > 24) {
        const oldest = index.shift();
        if (oldest?.key) ls.removeItem?.(oldest.key);
      }
      const serialized = JSON.stringify({ ts, rows });
      try {
        ls.setItem(fullKey, serialized);
      } catch (_) {
        // QuotaExceededError: evict oldest chunks and retry once
        while (index.length > 1) {
          const oldest = index.shift();
          if (oldest?.key && oldest.key !== fullKey) ls.removeItem?.(oldest.key);
        }
        try {
          ls.setItem(fullKey, serialized);
        } catch (_err) {
          return;
        }
      }
      try {
        ls.setItem(PERSISTENT_CHUNK_INDEX_KEY, JSON.stringify(index));
      } catch (_) {}
    } catch (_) {}
  }

  function runPacedChartNetworkTask(taskFn) {
    const run = async () => {
      const cooldownUntil = readSharedCooldownUntilMs();
      const earliest = Math.max(cooldownUntil, lastChartFetchAt > 0 ? lastChartFetchAt + CHUNK_SPACING_MS : 0);
      const waitMs = earliest - Date.now();
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(waitMs, 15_000)));
      }
      lastChartFetchAt = Date.now();
      return taskFn();
    };
    const next = chartQueueChain.then(run, run);
    chartQueueChain = next.catch(() => {});
    return next;
  }

  async function fetchSingleCashFlowChunk(startDate, endDate) {
    const scope = ensureCacheScopeMatchesActiveUser();
    const cacheKey = `${scope}:${startDate}:${endDate}`;
    const freshCached = readCachedCashFlowChunk(startDate, endDate, { allowStale: false });
    if (freshCached) {
      return freshCached;
    }
    if (inFlightRequests.has(cacheKey)) {
      return inFlightRequests.get(cacheKey);
    }

    const promise = runPacedChartNetworkTask(async () => {
      const rechecked = readCachedCashFlowChunk(startDate, endDate, { allowStale: false });
      if (rechecked) return rechecked;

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

      const backoffs = [0, 1600, 3200];
      let lastErr = null;
      for (let attempt = 0; attempt < backoffs.length; attempt++) {
        if (backoffs[attempt] > 0) {
          await new Promise((r) => setTimeout(r, backoffs[attempt]));
        }
        const cooldownWait = readSharedCooldownUntilMs() - Date.now();
        if (cooldownWait > 0) {
          await new Promise((r) => setTimeout(r, Math.min(cooldownWait, 10_000)));
        }
        lastChartFetchAt = Date.now();
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => controller.abort(), 25_000) : null;
        let resp;
        try {
          resp = await fetch(getGraphqlEndpoint(), {
            method: "POST",
            credentials: "include",
            headers,
            body: payload,
            signal: controller?.signal,
          });
        } catch (fetchErr) {
          lastErr = fetchErr?.name === "AbortError" ? new Error("Monarch request timed out") : fetchErr;
          break;
        } finally {
          if (timeoutId) clearTimeout(timeoutId);
        }
        if (resp.status === 401 || resp.status === 403) {
          purgeAllPersistentCashFlowChunks();
          lastErr = new Error(`Monarch API returned ${resp.status}`);
          break;
        }
        if (resp.status === 429) {
          const retryRaw = resp.headers?.get?.("retry-after");
          const retryAfterSec = Number(retryRaw);
          let cooldownMs = 2400;
          if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
            cooldownMs = Math.min(retryAfterSec * 1000, 60_000);
          } else if (retryRaw) {
            const dt = Date.parse(String(retryRaw));
            if (!Number.isNaN(dt) && dt > Date.now()) cooldownMs = Math.min(dt - Date.now(), 60_000);
          }
          const pauseMs = Math.min(cooldownMs, 10_000);
          recordSharedCooldownMs(cooldownMs);
          if (attempt < backoffs.length - 1) {
            await new Promise((r) => setTimeout(r, pauseMs));
            continue;
          }
        }
        if (!resp.ok) {
          lastErr = new Error(`Monarch API returned ${resp.status}`);
          break;
        }
        const json = await resp.json();
        if ((Array.isArray(json?.errors) && json.errors.length > 0) || !Array.isArray(json?.data?.byDay)) {
          lastErr = new Error(json?.errors?.[0]?.message || "Unable to load cash flow data");
          break;
        }
        const rows = json.data.byDay;
        writeCachedCashFlowChunk(startDate, endDate, rows);
        return rows;
      }
      const staleFallback = readCachedCashFlowChunk(startDate, endDate, { allowStale: true });
      if (staleFallback) return staleFallback;
      throw lastErr || new Error("Unable to load cash flow data");
    });

    inFlightRequests.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  }

  function isCashFlowWindowFullyCached(startDate, endDate) {
    const chunks = splitIsoWindowIntoYearlyChunks(startDate, endDate, 365);
    return chunks.every((c) => readCachedCashFlowChunk(c.startDate, c.endDate, { allowStale: false }) !== null);
  }

  async function fetchDailyCashFlowWindow(startDate, endDate, expectedGen = null) {
    const chunks = splitIsoWindowIntoYearlyChunks(startDate, endDate, 365);
    if (chunks.length <= 1) {
      return fetchSingleCashFlowChunk(startDate, endDate);
    }
    const byDay = new Map();
    // Paced sequential execution (concurrency = 1) so multi-year comparisons never burst 6-10 queries at once
    for (const c of chunks) {
      if (expectedGen !== null && expectedGen !== widget.fetchGen) return [];
      const rows = await fetchSingleCashFlowChunk(c.startDate, c.endDate);
      if (expectedGen !== null && expectedGen !== widget.fetchGen) return [];
      for (const r of rows) {
        const day = r?.groupBy?.day;
        if (day) byDay.set(day, r);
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

  function isWarmNativeOrange(colorStr) {
    const s = String(colorStr || "").trim();
    if (!s) return false;
    const hex = /^#([0-9a-f]{6})$/i.exec(s);
    if (hex) {
      const r = parseInt(hex[1].slice(0, 2), 16);
      const g = parseInt(hex[1].slice(2, 4), 16);
      const b = parseInt(hex[1].slice(4, 6), 16);
      return r >= 200 && g >= 75 && g <= 170 && b <= 120 && r - g >= 60;
    }
    const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
    if (rgb) {
      const r = Number(rgb[1]);
      const g = Number(rgb[2]);
      const b = Number(rgb[3]);
      return r >= 200 && g >= 75 && g <= 170 && b <= 120 && r - g >= 60;
    }
    return false;
  }

  function sampleNativeSpendingOrange(spendingCard) {
    if (!spendingCard) return;
    const nativeGraph = spendingCard.querySelector(
      '[data-external-id="cash-flow-dashboard-widget-graph"]'
    );
    if (!nativeGraph) return;
    const candidates = nativeGraph.querySelectorAll(
      ".recharts-area-curve, .recharts-line-curve, .recharts-area-area, path[stroke]"
    );
    for (const el of candidates) {
      const attrStroke = el.getAttribute("stroke");
      if (isWarmNativeOrange(attrStroke)) {
        widget.sampledNativeOrange = attrStroke.trim();
        return;
      }
      const attrFill = el.getAttribute("fill");
      if (isWarmNativeOrange(attrFill)) {
        widget.sampledNativeOrange = attrFill.trim();
        return;
      }
      const cs = window.getComputedStyle(el);
      if (isWarmNativeOrange(cs?.stroke)) {
        widget.sampledNativeOrange = cs.stroke.trim();
        return;
      }
    }
  }

  function resolveThemePalette(referenceCard) {
    const ref = referenceCard || findSpendingCard() || findAnyReferenceWidgetCard();
    const dark = isDarkTheme(ref);
    const rootStyle = document.documentElement ? window.getComputedStyle(document.documentElement) : null;
    const monarchGreen = rootStyle?.getPropertyValue("--chart-fill-green")?.trim();
    const monarchOrangeRaw = rootStyle?.getPropertyValue("--chart-fill-orange")?.trim();
    const monarchOrange = isWarmNativeOrange(monarchOrangeRaw) ? monarchOrangeRaw : null;
    const monarchBlue = rootStyle?.getPropertyValue("--chart-fill-blue")?.trim();
    const nativeSpendingOrange =
      widget.sampledNativeOrange || monarchOrange || (dark ? "#ff692d" : "#c2410c");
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
      textSecondary: dark ? "#9c9a94" : "#5e554a",
      divider: dark ? "rgba(255, 255, 255, 0.07)" : "rgba(25, 25, 24, 0.08)",
      gridLine: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(25, 25, 24, 0.08)",
      zeroLine: dark ? "rgba(255, 255, 255, 0.24)" : "rgba(25, 25, 24, 0.22)",
      earningColor: monarchGreen || (dark ? "#29b87a" : "#187a52"),
      spendingOrangeColor: nativeSpendingOrange,
      spendingColor: nativeSpendingOrange,
      netBarColor: monarchBlue || (dark ? "#38bdf8" : "#0284c7"),
      netLineColor: dark ? "#f5f4f1" : "#191918",
      previousColor: dark ? "#9c9a94" : "#66645e",
      buttonBorder: dark ? "rgba(255, 255, 255, 0.16)" : "rgba(25, 25, 24, 0.15)",
      buttonHoverBg: dark ? "rgba(255, 255, 255, 0.07)" : "rgba(25, 25, 24, 0.06)",
      menuBg: dark ? "#242422" : "#ffffff",
      menuBorder: dark ? "rgba(255, 255, 255, 0.12)" : "rgba(25, 25, 24, 0.12)",
      menuHeaderBg: dark ? "rgba(255, 255, 255, 0.05)" : "rgba(25, 25, 24, 0.045)",
      menuHoverBg: dark ? "rgba(255, 255, 255, 0.06)" : "rgba(25, 25, 24, 0.05)",
      menuActiveBg: dark ? "rgba(116, 198, 157, 0.16)" : "rgba(45, 106, 79, 0.11)",
      menuActiveText: dark ? "#74c69d" : "#2d6a4f",
      tooltipBg: dark ? "#1c1c1a" : "#ffffff",
      tooltipBorder: dark ? "rgba(255, 255, 255, 0.14)" : "rgba(25, 25, 24, 0.12)",
    };
  }

  function ensureStylesheet() {
    let style = document.getElementById(STYLE_ID);
    if (style && style.getAttribute("data-mw-ver") === STYLE_VERSION) return;
    const isNew = !style;
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
    }
    style.setAttribute("data-mw-ver", STYLE_VERSION);
    style.textContent = `
      :root {
        --mw-focus-ring: #2d6a4f;
      }
      html.dark,
      html[data-theme="dark"] {
        --mw-focus-ring: #74c69d;
      }
      /* Replace native Spending card contents in-place so there is strictly ONE Spending graph */
      [data-milkweed-enhanced-spending="1"] > :not(#${PULLDOWN_CARD_ID}) {
        display: none !important;
      }
      [data-milkweed-hidden-native-spending="1"] {
        display: none !important;
      }

      /* Kill Goldi (Eliminate all Monarch AI surfaces) */
      html[data-milkweed-kill-goldi="1"] {
        --goldi-corner-clearance: 0px !important;
        --goldi-corner-width: 0px !important;
        --goldi-drawer-width: 0px !important;
      }
      html[data-milkweed-kill-goldi="1"] [data-mw-killed-goldi="1"],
      html[data-milkweed-kill-goldi="1"] [data-story-assistant],
      html[data-milkweed-kill-goldi="1"] [data-goldi-anchor],
      html[data-milkweed-kill-goldi="1"] [data-is-ai="true"],
      html[data-milkweed-kill-goldi="1"] [data-assistant-handoff],
      html[data-milkweed-kill-goldi="1"] [data-external-id^="assistant-"],
      html[data-milkweed-kill-goldi="1"] [data-external-id*="-assistant-"],
      html[data-milkweed-kill-goldi="1"] [data-external-id$="-assistant"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="minimized-assistant-button"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="floating-assistant"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="persistent-assistant"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="modal-assistant"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="animated-modal-assistant"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-rail"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-avatar"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-avatar-legacy"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="monarch-agent-route"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="onboarding-attribution-ai-follow-up"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="insights-button"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="transaction-explain-modal"],
      html[data-milkweed-kill-goldi="1"] [data-testid^="assistant-"],
      html[data-milkweed-kill-goldi="1"] [data-testid*="-assistant"],
      html[data-milkweed-kill-goldi="1"] [data-testid="assistant-face-hop"],
      html[data-milkweed-kill-goldi="1"] button:has([data-testid="assistant-face-hop"]),
      html[data-milkweed-kill-goldi="1"] [data-testid="goldi-body"],
      html[data-milkweed-kill-goldi="1"] button:has([data-testid="goldi-body"]),
      html[data-milkweed-kill-goldi="1"] [data-testid*="goldi" i],
      html[data-milkweed-kill-goldi="1"] .goldi-avatar__eyes--blink,
      html[data-milkweed-kill-goldi="1"] button:has(.goldi-avatar__eyes--blink),
      html[data-milkweed-kill-goldi="1"] svg[aria-label*="Goldi" i],
      html[data-milkweed-kill-goldi="1"] svg[name="goldi-face"],
      html[data-milkweed-kill-goldi="1"] button:has(svg[aria-label*="Goldi" i]),
      html[data-milkweed-kill-goldi="1"] button:has(svg[name="goldi-face"]),
      html[data-milkweed-kill-goldi="1"] button:has([style*="--sparkle-entrance-delay"]),
      html[data-milkweed-kill-goldi="1"] button:has([class*="transform-sparkle"]),
      html[data-milkweed-kill-goldi="1"] button:has(.ease-sparkle),
      html[data-milkweed-kill-goldi="1"] div[style*="--goldi-drawer-width"],
      html[data-milkweed-kill-goldi="1"] div[aria-hidden="true"][style*="2147483646"],
      html[data-milkweed-kill-goldi="1"] [data-resize-handle][aria-label*="assistant" i],
      html[data-milkweed-kill-goldi="1"] [data-resize-handle][aria-label*="goldi" i],
      html[data-milkweed-kill-goldi="1"] [data-external-id="panel-resize-handle"][aria-label*="assistant" i],
      html[data-milkweed-kill-goldi="1"] [data-external-id="panel-resize-handle"][aria-label*="goldi" i],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Open assistant"],
      html[data-milkweed-kill-goldi="1"] button[title="Open assistant"],
      html[data-milkweed-kill-goldi="1"] button[title="Open Monarch assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Open Monarch assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Restore AI Assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label*="assistant" i],
      html[data-milkweed-kill-goldi="1"] button[title*="assistant" i],
      html[data-milkweed-kill-goldi="1"] button[aria-label*="Goldi" i],
      html[data-milkweed-kill-goldi="1"] button[title*="Goldi" i],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Ask AI Assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label*="Ask AI" i],
      html[data-milkweed-kill-goldi="1"] button[aria-label*="Monarch AI" i],
      html[data-milkweed-kill-goldi="1"] button[aria-label*="AI insight" i],
      html[data-milkweed-kill-goldi="1"] button[aria-label*="Explain with AI" i],
      html[data-milkweed-kill-goldi="1"] button[aria-label^="Ask Goldi" i],
      html[data-milkweed-kill-goldi="1"] a[href="/assistant"],
      html[data-milkweed-kill-goldi="1"] a[href^="/assistant/"],
      html[data-milkweed-kill-goldi="1"] a[href^="/assistant?"],
      html[data-milkweed-kill-goldi="1"] a[href="/assistant-arena"],
      html[data-milkweed-kill-goldi="1"] a[href^="/assistant-arena/"],
      html[data-milkweed-kill-goldi="1"] li:has(> a[href="/assistant"]),
      html[data-milkweed-kill-goldi="1"] li:has(> a[href^="/assistant/"]),
      html[data-milkweed-kill-goldi="1"] li:has(> a[href="/assistant-arena"]),
      html[data-milkweed-kill-goldi="1"] button[aria-label="Toggle Goldi"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Toggle Assistant"],
      html[data-milkweed-kill-goldi="1"] button[aria-label="Toggle Assistant panel"],
      html[data-milkweed-kill-goldi="1"] [data-shell-panel]:has([data-story-assistant]),
      html[data-milkweed-kill-goldi="1"] [data-shell-panel]:has([data-goldi-anchor]),
      html[data-milkweed-kill-goldi="1"] [data-shell-panel]:has([data-external-id^="assistant-"]),
      html[data-milkweed-kill-goldi="1"] [data-shell-panel]:has([data-testid^="assistant-"]),
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-header"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-controls"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-chat-head"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-overlay-empty-intro"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-disabled-state"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="persistent-assistant-prompt"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="persistent-assistant-opt-in-modal"],
      html[data-milkweed-kill-goldi="1"] [data-external-id="assistant-handoff-item"],
      html[data-milkweed-kill-goldi="1"] [data-testid="assistant-handoff-goldi"] {
        display: none !important;
      }

      .mw-monarch-card,
      dialog#${EXPANDED_DIALOG_ID} {
        box-sizing: border-box;
      }
      .mw-monarch-card *,
      dialog#${EXPANDED_DIALOG_ID} * {
        box-sizing: border-box;
      }
      .mw-monarch-card {
        width: 100%;
        position: relative;
      }
      .mw-earn-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        min-height: 56px;
        padding: 12px 20px;
        gap: 12px;
        flex-shrink: 0;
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
        outline: 2px solid var(--mw-focus-ring, #2d6a4f);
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
      }
      .mw-accounts-avg-change {
        display: inline-flex;
        flex-wrap: nowrap;
        flex-shrink: 0;
        white-space: nowrap;
        align-items: baseline;
        gap: 0.25em;
        margin-inline-start: 0.45em;
        font-size: 0.88em;
        font-weight: 400;
        line-height: 1.35;
        font-variant-numeric: tabular-nums;
      }
      .mw-accounts-avg-sep {
        opacity: 0.6;
        user-select: none;
      }
      .mw-earn-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        position: relative;
        flex-shrink: 0;
      }
      .mw-earn-icon-btn {
        width: 32px;
        height: 32px;
        min-inline-size: 28px;
        min-block-size: 28px;
        border: 0;
        border-radius: 8px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: transparent;
        cursor: pointer;
        padding: 0;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .mw-earn-icon-btn:focus-visible {
        outline: 2px solid var(--mw-focus-ring, #2d6a4f);
        outline-offset: 2px;
      }
      .mw-earn-menu-popover {
        width: 262px;
        padding: 6px;
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36), 0 2px 8px rgba(0, 0, 0, 0.18);
        max-height: min(440px, calc(100dvh - 24px));
        overflow-y: auto;
      }
      .mw-earn-menu-popover:not([popover]) {
        position: fixed;
        inset: auto;
        margin: 0;
        z-index: 2147483645;
      }
      .mw-earn-menu-popover[popover]:not(:is(:popover-open, .\:popover-open)) {
        display: none;
      }
      @supports (anchor-name: --mw-a) and (position-area: block-end) {
        .mw-earn-menu-popover[popover] {
          inset: auto;
          margin: 0;
          margin-block: 6px;
          position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
        }
        .mw-mode-menu-popover[popover] {
          position-area: block-end span-inline-end;
        }
        .mw-compare-menu-popover[popover] {
          position-area: block-end span-inline-start;
        }
      }
      @supports not ((anchor-name: --mw-a) and (position-area: block-end)) {
        .mw-earn-menu-popover[popover] {
          position: fixed;
          inset: auto;
          margin: 0;
        }
      }
      .mw-earn-menu-popover.is-mode-menu {
        width: 244px;
      }
      .mw-earn-menu-popover[hidden] {
        display: none !important;
      }
      .mw-earn-menu-inner {
        display: flex;
        flex-direction: column;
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
        outline: 2px solid var(--mw-focus-ring, #2d6a4f);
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
        z-index: 30;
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

      /* Full-Dashboard Expanded Chart <dialog> + Zoom & Left/Right Pan */
      dialog#${EXPANDED_DIALOG_ID} {
        position: fixed;
        inset: auto;
        margin: 0;
        padding: 0;
        border: 0;
        max-width: none;
        max-height: none;
        overflow: hidden;
      }
      dialog#${EXPANDED_DIALOG_ID}[open] {
        display: flex;
        flex-direction: column;
      }
      dialog#${EXPANDED_DIALOG_ID}:modal {
        overscroll-behavior: contain;
      }
      dialog#${EXPANDED_DIALOG_ID}::backdrop {
        background: rgba(0, 0, 0, 0.44);
        overflow: hidden;
        overscroll-behavior: contain;
      }
      dialog#${EXPANDED_DIALOG_ID} .mw-earn-body {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        padding: 16px 22px 18px 22px;
      }
      dialog#${EXPANDED_DIALOG_ID} .mw-earn-chart-stage {
        flex: 1;
        min-height: 240px;
        height: auto;
      }
      .mw-expanded-stage-row {
        display: flex;
        align-items: stretch;
        width: 100%;
        height: 100%;
        position: relative;
      }
      .mw-expanded-yaxis-pane {
        flex-shrink: 0;
        pointer-events: none;
      }
      .mw-chart-scroll-viewport {
        flex: 1;
        min-width: 0;
        overflow-x: auto;
        overflow-y: hidden;
        overscroll-behavior-x: contain;
        scrollbar-width: thin;
        position: relative;
      }
      .mw-chart-scroll-viewport.is-zoomed {
        cursor: grab;
      }
      .mw-chart-scroll-viewport.is-dragging {
        cursor: grabbing;
      }
      .mw-chart-scroll-viewport:focus-visible {
        outline: 2px solid var(--mw-focus-ring, #2d6a4f);
        outline-offset: -2px;
        border-radius: 6px;
      }
      .mw-zoom-toolbar {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 2px;
        border-radius: 8px;
        margin-right: 4px;
      }
      .mw-zoom-btn {
        min-inline-size: 28px;
        min-block-size: 28px;
        height: 28px;
        padding: 0 7px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        font-family: inherit;
        font-size: 13px;
        font-weight: 500;
        line-height: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: background-color 110ms ease, opacity 110ms ease;
      }
      .mw-zoom-btn.mw-zoom-reset-btn {
        min-inline-size: 44px;
        font-size: 12.5px;
      }
      .mw-zoom-btn[aria-disabled="true"] {
        opacity: 0.38;
        cursor: not-allowed;
      }
      .mw-zoom-btn:focus-visible {
        outline: 2px solid var(--mw-focus-ring, #2d6a4f);
        outline-offset: 1px;
      }
      .mw-expanded-hint {
        font-size: 12px;
        margin-left: 6px;
        opacity: 0.72;
        white-space: nowrap;
      }
      @media (max-width: 820px) {
        .mw-expanded-hint {
          display: none;
        }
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

      /* Milkweed icon next to Monarch logo + "Invite a friend, get $30" replacement + Config Page */
      [${HIDDEN_INVITE_ATTR}="1"] {
        display: none !important;
      }
      html[data-milkweed-config-route="1"] [${HIDDEN_REFERRALS_PANE_ATTR}="1"] {
        display: none !important;
      }

      .mw-cfg-pagenav {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        flex-wrap: wrap;
        align-self: flex-start;
        padding: 0;
        border-radius: 0;
        border: 0;
        border-bottom: 1px solid var(--mw-cfg-border, rgba(239, 233, 222, 0.16));
        background: transparent;
      }
      .mw-cfg-pagenav a {
        display: inline-flex;
        align-items: center;
        padding: 6px 12px 7px;
        border-radius: 2px 2px 0 0;
        border-bottom: 2px solid transparent;
        margin-bottom: -1px;
        font-family: Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, serif;
        font-size: 13px;
        font-weight: 500;
        letter-spacing: 0.01em;
        text-decoration: none;
        color: var(--mw-cfg-muted, #a69e92);
        white-space: nowrap;
        transition: color 120ms ease, border-color 120ms ease, background-color 120ms ease;
      }
      .mw-cfg-pagenav a:hover {
        color: var(--mw-cfg-text, inherit);
        background: rgba(116, 198, 157, 0.08);
      }
      .mw-cfg-pagenav a[aria-current="page"] {
        background: transparent;
        color: var(--mw-cfg-accent, #74c69d);
        border-bottom-color: var(--mw-cfg-accent, #74c69d);
        font-weight: 600;
      }
      .mw-cfg-pagenav a:focus-visible {
        outline: 2px solid var(--mw-cfg-accent, #74c69d);
        outline-offset: 2px;
      }
      #${HEADER_BRAND_BTN_ID} {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 30px;
        height: 30px;
        min-inline-size: 28px;
        min-block-size: 28px;
        padding: 2px;
        border-radius: 8px;
        border: 1px solid transparent;
        background: transparent;
        cursor: pointer;
        flex-shrink: 0;
        box-sizing: border-box;
        transition: transform 120ms ease, background-color 120ms ease, border-color 120ms ease;
      }
      #${HEADER_BRAND_BTN_ID}:hover {
        background: rgba(116, 198, 157, 0.14);
        transform: translateY(-0.5px);
      }
      #${HEADER_BRAND_BTN_ID}[aria-current="page"] {
        background: rgba(116, 198, 157, 0.18);
        border-color: var(--mw-cfg-accent, #74c69d);
      }
      #${HEADER_BRAND_BTN_ID}:focus-visible {
        outline: 2px solid var(--mw-cfg-accent, #74c69d);
        outline-offset: 2px;
      }
      #${HEADER_BRAND_BTN_ID}[hidden] {
        display: none !important;
      }
      #${HEADER_BRAND_BTN_ID} > svg {
        width: 24px !important;
        height: 24px !important;
        min-width: 24px !important;
        min-height: 24px !important;
        display: block !important;
        flex-shrink: 0 !important;
        pointer-events: none;
      }

      .mw-invite-replacement-host {
        display: flex;
        width: 100%;
        box-sizing: border-box;
        container-type: inline-size;
      }
      .mw-invite-replacement-link {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: var(--mw-invite-gap, 10px);
        width: 100%;
        min-block-size: var(--mw-invite-min-h, 36px);
        min-inline-size: 28px;
        padding: var(--mw-invite-pad, 8px 12px);
        border-radius: var(--mw-invite-radius, 8px);
        border: var(--mw-invite-border, 1px solid transparent);
        background: var(--mw-invite-bg, transparent);
        color: var(--mw-invite-fg, #ff692d);
        font-family: inherit;
        font-size: var(--mw-invite-font-size, 14px);
        font-weight: var(--mw-invite-font-weight, 500);
        line-height: 1.3;
        text-align: left;
        text-decoration: none;
        cursor: pointer;
        box-sizing: border-box;
        transition: background-color 120ms ease, border-color 120ms ease;
      }
      .mw-invite-replacement-link:hover,
      .mw-invite-replacement-link[aria-current="page"] {
        background: var(--mw-invite-hover-bg, rgba(255, 105, 45, 0.14));
      }
      .mw-invite-replacement-link[aria-current="page"] {
        border-color: var(--mw-nav-orange, #ff692d);
      }
      .mw-invite-replacement-link:focus-visible {
        outline: 2px solid var(--mw-nav-orange, #ff692d);
        outline-offset: 2px;
      }
      .mw-invite-replacement-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        color: inherit;
      }
      .mw-invite-replacement-label {
        flex: 1 1 auto;
        min-inline-size: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .mw-invite-replacement-host[data-mw-collapsed="1"] .mw-invite-replacement-link {
        justify-content: center;
        padding-inline: 6px;
      }
      .mw-invite-replacement-host[data-mw-collapsed="1"] .mw-invite-replacement-label {
        position: absolute !important;
        clip-path: inset(50%) !important;
        overflow: hidden !important;
        width: 1px !important;
        height: 1px !important;
        white-space: nowrap !important;
      }
      @container (inline-size < 92px) {
        .mw-invite-replacement-link {
          justify-content: center;
          padding-inline: 6px;
        }
        .mw-invite-replacement-label {
          position: absolute !important;
          clip-path: inset(50%) !important;
          overflow: hidden !important;
          width: 1px !important;
          height: 1px !important;
          white-space: nowrap !important;
        }
      }

      /* Full In-Monarch Milkweed Config Page (/settings/referrals) — Vintage Ledger */
      #${CONFIG_PAGE_ID} {
        max-inline-size: 780px;
        width: 100%;
        margin: 0 auto;
        padding: 24px 24px 48px 24px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: 18px;
        color: var(--mw-cfg-text, #efe9de);
        font-size: 14px;
        line-height: 1.45;
      }
      #${CONFIG_PAGE_ID} [hidden] {
        display: none !important;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 16px;
        flex-wrap: wrap;
        padding-bottom: 12px;
        border-bottom: 3px double var(--mw-cfg-border, rgba(239, 233, 222, 0.14));
      }
      #${CONFIG_PAGE_ID} .mw-cfg-title-group {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-h1 {
        margin: 0;
        font-family: Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, serif;
        font-size: 25px;
        font-weight: 500;
        letter-spacing: -0.015em;
        line-height: 1.18;
        display: flex;
        align-items: baseline;
        gap: 8px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-ver {
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-size: 12px;
        font-weight: 500;
        font-style: normal;
        color: var(--mw-cfg-muted, #a69e92);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-subtitle {
        margin: 3px 0 0 0;
        font-size: 13px;
        color: var(--mw-cfg-muted, #a69e92);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-header-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-card {
        border-radius: 4px;
        background: var(--mw-cfg-card-bg, #1b1814);
        border: 1px solid var(--mw-cfg-border, rgba(239, 233, 222, 0.14));
        padding: 15px 18px;
        display: flex;
        flex-direction: column;
        gap: 11px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-card-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-card-title {
        margin: 0;
        font-family: Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, serif;
        font-size: 16.5px;
        font-weight: 500;
        line-height: 1.3;
      }
      @media (forced-colors: active) {
        #${CONFIG_PAGE_ID} .mw-cfg-card,
        #${CONFIG_PAGE_ID} .mw-cfg-btn,
        #${CONFIG_PAGE_ID} .mw-cfg-select {
          border: 1px solid CanvasText;
        }
        #${CONFIG_PAGE_ID} .mw-cfg-btn-primary {
          forced-color-adjust: auto;
          background: Highlight;
          color: HighlightText;
        }
      }
      #${CONFIG_PAGE_ID} .mw-cfg-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        min-block-size: 38px;
        padding: 4px 0;
        border-top: 1px solid var(--mw-cfg-divider, rgba(255, 255, 255, 0.07));
      }
      #${CONFIG_PAGE_ID} .mw-cfg-row:first-of-type {
        border-top: 0;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-row-left {
        display: flex;
        align-items: center;
        gap: 10px;
        min-inline-size: 0;
        flex: 1 1 auto;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-row-right {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
        justify-content: flex-end;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-meta {
        font-size: 12.5px;
        color: var(--mw-cfg-muted, #a1a19d);
        font-variant-numeric: tabular-nums;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        flex-shrink: 0;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-dot.is-ok {
        background: #22c55e;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-dot.is-warn {
        background: #f59e0b;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-dot.is-off {
        background: rgba(128, 128, 128, 0.45);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-switch {
        position: relative;
        width: 40px;
        height: 22px;
        min-inline-size: 40px;
        min-block-size: 24px;
        padding: 0;
        border: 0;
        border-radius: 999px;
        background: var(--mw-cfg-switch-off, rgba(128, 128, 128, 0.35));
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        background-clip: content-box;
        transition: background-color 140ms ease;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-switch[aria-checked="true"] {
        background-color: var(--mw-cfg-accent, #2d6a4f);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-switch-thumb {
        width: 16px;
        height: 16px;
        margin-left: 3px;
        border-radius: 999px;
        background: #ffffff;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
        transition: transform 140ms ease;
        pointer-events: none;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-switch[aria-checked="true"] .mw-cfg-switch-thumb {
        transform: translateX(18px);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-select {
        min-block-size: 32px;
        min-inline-size: 148px;
        padding: 4px 10px;
        border-radius: 8px;
        border: 1px solid var(--mw-cfg-btn-border, rgba(255, 255, 255, 0.16));
        background: var(--mw-cfg-input-bg, #191918);
        color: inherit;
        font-family: inherit;
        font-size: 13px;
        cursor: pointer;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-btn {
        min-block-size: 32px;
        min-inline-size: 28px;
        padding: 5px 12px;
        border-radius: 8px;
        border: 1px solid var(--mw-cfg-btn-border, rgba(255, 255, 255, 0.16));
        background: transparent;
        color: inherit;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.2;
        text-decoration: none;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        white-space: nowrap;
        transition: background-color 120ms ease, opacity 120ms ease;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-btn:hover:not(:disabled) {
        background: var(--mw-cfg-hover-bg, rgba(255, 255, 255, 0.06));
      }
      #${CONFIG_PAGE_ID} .mw-cfg-btn-primary {
        border-color: transparent;
        background: var(--mw-cfg-accent, #2d6a4f);
        color: var(--mw-cfg-accent-ink, #ffffff);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-btn-primary:hover:not(:disabled) {
        background: var(--mw-cfg-accent-hover, #23533d);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-btn-xs {
        min-block-size: 26px;
        padding: 3px 9px;
        font-size: 12px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-ext-link {
        color: var(--mw-cfg-accent-text, #74c69d);
        font-size: 12.5px;
        font-weight: 600;
        text-decoration: none;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-ext-link:hover {
        text-decoration: underline;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-logout-link {
        font-size: 12px;
        font-weight: 500;
        white-space: nowrap;
      }
      @media (prefers-reduced-motion: reduce) {
        #${CONFIG_PAGE_ID} *, #${CONFIG_PAGE_ID} *::before, #${CONFIG_PAGE_ID} *::after,
        #${PULLDOWN_CARD_ID} *, dialog#${EXPANDED_DIALOG_ID} * {
          animation-duration: 0.01ms !important;
          animation-iteration-count: 1 !important;
          transition-duration: 0.01ms !important;
        }
      }
      #${CONFIG_PAGE_ID} .mw-cfg-notice {
        padding: 9px 12px;
        border-radius: 8px;
        background: var(--mw-cfg-soft, rgba(116, 198, 157, 0.14));
        font-size: 12.5px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-details {
        border-top: 1px solid var(--mw-cfg-divider, rgba(255, 255, 255, 0.08));
        padding-top: 10px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-details summary {
        cursor: pointer;
        font-size: 12.5px;
        font-weight: 600;
        color: var(--mw-cfg-muted, #a69e92);
        list-style: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-details summary::-webkit-details-marker {
        display: none;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-details summary::before {
        content: "▸";
        font-size: 11px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-details[open] summary::before {
        content: "▾";
      }
      #${CONFIG_PAGE_ID} .mw-cfg-token-row {
        margin-top: 10px;
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-input {
        flex: 1 1 220px;
        min-block-size: 32px;
        padding: 4px 10px;
        border-radius: 8px;
        border: 1px solid var(--mw-cfg-btn-border, rgba(255, 255, 255, 0.16));
        background: var(--mw-cfg-input-bg, #191918);
        color: inherit;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 12.5px;
      }
      #${CONFIG_PAGE_ID} .mw-cfg-token-status {
        margin-top: 8px;
        font-size: 12px;
        color: var(--mw-cfg-accent-text, #74c69d);
      }
      #${CONFIG_PAGE_ID} .mw-cfg-token-status.is-err {
        color: var(--mw-cfg-err, #f87171);
      }
      #${CONFIG_PAGE_ID} :is(button, select, input, summary, a):focus-visible {
        outline: 2px solid var(--mw-cfg-accent, #74c69d);
        outline-offset: 2px;
      }
    `;
    if (isNew) {
      (document.head || document.documentElement).appendChild(style);
    }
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

  function navigateSpa(href, { replace = false } = {}) {
    if (!href) return;
    try {
      if (replace && typeof window.history?.replaceState === "function") {
        window.history.replaceState({}, "", href);
      } else {
        window.history.pushState({}, "", href);
      }
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(new CustomEvent("milkweed:location-change"));
    } catch (_) {
      if (replace && typeof window.location?.replace === "function") {
        window.location.replace(href);
      } else {
        window.location.assign(href);
      }
    }
  }

  function createSvgEl(tag, attrs = {}) {
    const el =
      typeof document.createElementNS === "function"
        ? document.createElementNS(SVG_NS, tag)
        : document.createElement(tag);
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

  function supportsNativePopover(el) {
    return Boolean(
      typeof HTMLElement !== "undefined" &&
        Object.hasOwn(HTMLElement.prototype, "popover") &&
        el &&
        typeof el.showPopover === "function" &&
        typeof el.hidePopover === "function"
    );
  }

  function supportsCssAnchorPositioning() {
    try {
      return Boolean(
        typeof CSS !== "undefined" &&
          typeof CSS.supports === "function" &&
          CSS.supports("anchor-name: --mw-a") &&
          CSS.supports("position-area: block-end")
      );
    } catch (_) {
      return false;
    }
  }

  function isMenuPopoverOpen(menuEl) {
    if (!menuEl) return false;
    if (supportsNativePopover(menuEl)) {
      try {
        return menuEl.matches(":popover-open");
      } catch (_) {
        return !menuEl.hidden;
      }
    }
    return !menuEl.hidden;
  }

  function positionMenuViewportAware(triggerBtn, menuEl, align = "end") {
    if (supportsNativePopover(menuEl) && supportsCssAnchorPositioning()) {
      menuEl.style.left = "";
      menuEl.style.top = "";
      return;
    }
    const rect = triggerBtn.getBoundingClientRect();
    const menuWidth = menuEl.offsetWidth || (align === "start" ? 244 : 262);
    const estHeight = menuEl.offsetHeight || 290;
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

  function showMenuOverlay(menuEl, btnEl, align = "end") {
    menuEl.removeAttribute("hidden");
    menuEl.hidden = false;
    if (supportsNativePopover(menuEl)) {
      if (!isMenuPopoverOpen(menuEl)) {
        try {
          menuEl.showPopover({ source: btnEl });
        } catch (_) {
          try {
            menuEl.showPopover();
          } catch (_err) {
            // Fallback to attribute display if disconnected
          }
        }
      }
    }
    positionMenuViewportAware(btnEl, menuEl, align);
  }

  function hideMenuOverlay(menuEl) {
    if (!menuEl) return;
    if (supportsNativePopover(menuEl)) {
      if (isMenuPopoverOpen(menuEl)) {
        try {
          menuEl.hidePopover();
        } catch (_) {}
      }
    } else {
      menuEl.hidden = true;
    }
  }

  function syncOpenMenusOnScroll() {
    if (!widget.modeMenuOpen && !widget.compareMenuOpen) return;
    const host = widget.openMenuHost || document.getElementById(widget.cardId);
    if (!host) return;

    const isMode = widget.modeMenuOpen;
    const btn = host.querySelector(isMode ? ".mw-mode-pulldown-btn" : ".mw-earn-menu-btn");
    const menu = host.querySelector(isMode ? ".mw-mode-menu-popover" : ".mw-compare-menu-popover");
    if (!btn || !menu || !isMenuPopoverOpen(menu)) return;

    // If the dashboard panel scrolled underneath Monarch's sticky top bar or off-screen, close cleanly
    // so the pulldown never floats detached over other UI chrome.
    if (host.id !== EXPANDED_DIALOG_ID) {
      const rect = btn.getBoundingClientRect();
      const mainEl = host.closest?.("main") || document.querySelector("main");
      const minVisibleTop = mainEl ? Math.max(0, mainEl.getBoundingClientRect().top) : 0;
      if (rect.bottom <= minVisibleTop + 4 || rect.top >= (window.innerHeight || 900) - 4) {
        closeMenus();
        return;
      }
      if (typeof document.elementFromPoint === "function" && rect.width > 0 && rect.height > 0) {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const topHit = document.elementFromPoint(cx, cy);
        if (topHit && !btn.contains(topHit) && !menu.contains(topHit) && !host.contains(topHit)) {
          closeMenus();
          return;
        }
      }
    }

    positionMenuViewportAware(btn, menu, isMode ? "start" : "end");
  }

  function getMenuHosts() {
    const hosts = [];
    const cardEl = document.getElementById(widget.cardId);
    if (cardEl) hosts.push(cardEl);
    const dlgEl = document.getElementById(EXPANDED_DIALOG_ID);
    if (dlgEl) hosts.push(dlgEl);
    return hosts;
  }

  function closeMenus({ restoreFocusTo = null } = {}) {
    const prevHost = widget.openMenuHost;
    widget.modeMenuOpen = false;
    widget.compareMenuOpen = false;
    widget.openMenuHost = null;

    for (const hostEl of getMenuHosts()) {
      const modeMenu = hostEl.querySelector(".mw-mode-menu-popover");
      const modeBtn = hostEl.querySelector(".mw-mode-pulldown-btn");
      const compareMenu = hostEl.querySelector(".mw-compare-menu-popover");
      const compareBtn = hostEl.querySelector(".mw-earn-menu-btn");

      if (modeMenu) hideMenuOverlay(modeMenu);
      if (modeBtn) modeBtn.setAttribute("aria-expanded", "false");
      if (compareMenu) hideMenuOverlay(compareMenu);
      if (compareBtn) compareBtn.setAttribute("aria-expanded", "false");
    }

    const focusHost = prevHost || document.getElementById(widget.cardId);
    if (focusHost) {
      if (restoreFocusTo === "mode") focusHost.querySelector(".mw-mode-pulldown-btn")?.focus();
      if (restoreFocusTo === "compare") focusHost.querySelector(".mw-earn-menu-btn")?.focus();
    }
  }

  function openModeMenu(hostEl, { focusFirst = false } = {}) {
    const targetHost = hostEl || document.getElementById(widget.cardId);
    if (!targetHost) return;
    closeMenus();
    const menuEl = targetHost.querySelector(".mw-mode-menu-popover");
    const btnEl = targetHost.querySelector(".mw-mode-pulldown-btn");
    if (!menuEl || !btnEl) return;

    widget.modeMenuOpen = true;
    widget.openMenuHost = targetHost;
    btnEl.setAttribute("aria-expanded", "true");
    renderAllMenuStates(targetHost);
    showMenuOverlay(menuEl, btnEl, "start");
    if (focusFirst) {
      const target =
        menuEl.querySelector('[aria-checked="true"]') ||
        menuEl.querySelector("button, a[href]");
      target?.focus({ preventScroll: true });
    }
  }

  function openCompareMenu(hostEl, { focusFirst = false } = {}) {
    const targetHost = hostEl || document.getElementById(widget.cardId);
    if (!targetHost) return;
    closeMenus();
    const menuEl = targetHost.querySelector(".mw-compare-menu-popover");
    const btnEl = targetHost.querySelector(".mw-earn-menu-btn");
    if (!menuEl || !btnEl) return;

    widget.compareMenuOpen = true;
    widget.openMenuHost = targetHost;
    btnEl.setAttribute("aria-expanded", "true");
    renderAllMenuStates(targetHost);
    showMenuOverlay(menuEl, btnEl, "end");
    if (focusFirst) {
      const target =
        menuEl.querySelector('[aria-checked="true"]') ||
        menuEl.querySelector('[role="menuitemradio"]');
      target?.focus({ preventScroll: true });
    }
  }

  function wireMenuKeyboardNavigation(popoverEl, focusGroupEl, triggerBtn, hostEl, menuKind) {
    if (
      typeof HTMLElement === "undefined" ||
      !("focusGroup" in HTMLElement.prototype)
    ) {
      focusGroupEl.setAttribute("role", "menu");
      focusGroupEl.querySelectorAll("a[href]:not([role]), button:not([role])").forEach((item) => {
        item.setAttribute("role", "menuitem");
      });
    }
    popoverEl.addEventListener("toggle", (e) => {
      if (e?.newState === "closed") {
        triggerBtn.setAttribute("aria-expanded", "false");
        if (menuKind === "mode" && widget.openMenuHost === hostEl) {
          widget.modeMenuOpen = false;
          if (!widget.compareMenuOpen) widget.openMenuHost = null;
        } else if (menuKind === "compare" && widget.openMenuHost === hostEl) {
          widget.compareMenuOpen = false;
          if (!widget.modeMenuOpen) widget.openMenuHost = null;
        }
      }
    });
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

  // --- Card Mounting, In-Place Native Replacement & Expanded Dashboard <dialog> ---

  function restoreNativeSpendingCard() {
    document
      .querySelectorAll('[data-milkweed-hidden-native-spending="1"]')
      .forEach((el) => el.removeAttribute("data-milkweed-hidden-native-spending"));
    document
      .querySelectorAll('[data-milkweed-enhanced-spending="1"]')
      .forEach((el) => el.removeAttribute("data-milkweed-enhanced-spending"));
    document.querySelectorAll('[data-mw-hidden-native-child="1"]').forEach((el) => {
      el.style.removeProperty("display");
      el.removeAttribute("data-mw-hidden-native-child");
    });
  }

  function closeExpandedChartDialog() {
    const dlg = document.getElementById(EXPANDED_DIALOG_ID);
    if (dlg && dlg.open) {
      try {
        dlg.close();
      } catch (_) {
        dlg.removeAttribute("open");
      }
    }
    if (widget.expandedResizeObserver) {
      widget.expandedResizeObserver.disconnect();
      widget.expandedResizeObserver = null;
    }
    widget.isExpanded = false;
    const cardExpandBtn = document
      .getElementById(widget.cardId)
      ?.querySelector(".mw-earn-expand-btn");
    if (cardExpandBtn) {
      cardExpandBtn.setAttribute("aria-expanded", "false");
    }
  }

  function unmountPulldownCard() {
    widget.fetchGen += 1;
    closeExpandedChartDialog();
    if (widget.expandedResizeObserver) {
      widget.expandedResizeObserver.disconnect();
      widget.expandedResizeObserver = null;
    }
    document.getElementById(EXPANDED_DIALOG_ID)?.remove();
    if (widget.resizeObserver) {
      widget.resizeObserver.disconnect();
      widget.resizeObserver = null;
    }
    if (spendingCardObserver) {
      spendingCardObserver.disconnect();
      spendingCardObserver = null;
    }
    observedSpendingEl = null;
    widget.modeMenuOpen = false;
    widget.compareMenuOpen = false;
    widget.openMenuHost = null;
    document.querySelectorAll(`#${widget.cardId}`).forEach((el) => el.remove());
    document.getElementById(LEGACY_EARNING_CARD_ID)?.remove();
    document.getElementById(LEGACY_EVS_CARD_ID)?.remove();
    restoreNativeSpendingCard();
  }

  function createExpandIconSvg(isCollapse = false) {
    const svg = createSvgEl("svg", {
      width: "15",
      height: "15",
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.75",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    });
    if (isCollapse) {
      svg.appendChild(createSvgEl("path", { d: "M14 6h-4V2" }));
      svg.appendChild(createSvgEl("path", { d: "M10 6l4.2-4.2" }));
      svg.appendChild(createSvgEl("path", { d: "M2 10h4v4" }));
      svg.appendChild(createSvgEl("path", { d: "M6 10l-4.2 4.2" }));
    } else {
      svg.appendChild(createSvgEl("path", { d: "M10 2h4v4" }));
      svg.appendChild(createSvgEl("path", { d: "M14 2L9.5 6.5" }));
      svg.appendChild(createSvgEl("path", { d: "M6 14H2v-4" }));
      svg.appendChild(createSvgEl("path", { d: "M2 14l4.5-4.5" }));
    }
    return svg;
  }

  function formatZoomLabel(zoom) {
    const rounded = Math.round(zoom * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}×` : `${rounded.toFixed(1)}×`;
  }

  function wireToolbarRovingFallback(toolbarEl) {
    if ("focusGroup" in HTMLElement.prototype) return;
    const getItems = () =>
      Array.from(toolbarEl.querySelectorAll("button")).filter((el) => !el.disabled);
    const initItems = getItems();
    initItems.forEach((btn, i) => {
      btn.tabIndex = i === 0 ? 0 : -1;
    });
    toolbarEl.addEventListener("keydown", (e) => {
      const items = getItems();
      const idx = items.indexOf(document.activeElement);
      if (idx < 0) return;
      let next = -1;
      if (e.key === "ArrowRight") next = (idx + 1) % items.length;
      else if (e.key === "ArrowLeft") next = (idx - 1 + items.length) % items.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = items.length - 1;
      if (next < 0) return;
      e.preventDefault();
      items[idx].tabIndex = -1;
      items[next].tabIndex = 0;
      items[next].focus({ preventScroll: true });
    });
  }

  function buildZoomToolbarDom() {
    const toolbar = document.createElement("div");
    toolbar.className = "mw-zoom-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("focusgroup", "toolbar wrap");
    toolbar.setAttribute("aria-label", "Chart zoom controls");

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "mw-zoom-btn mw-zoom-out-btn";
    zoomOutBtn.setAttribute("aria-label", "Zoom out");
    zoomOutBtn.setAttribute("title", "Zoom out (-)");
    zoomOutBtn.textContent = "−";

    const zoomResetBtn = document.createElement("button");
    zoomResetBtn.type = "button";
    zoomResetBtn.className = "mw-zoom-btn mw-zoom-reset-btn";
    zoomResetBtn.setAttribute("aria-label", "Reset zoom to 1x");
    zoomResetBtn.setAttribute("title", "Reset zoom (0)");
    zoomResetBtn.textContent = formatZoomLabel(widget.zoomFactor);

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "mw-zoom-btn mw-zoom-in-btn";
    zoomInBtn.setAttribute("aria-label", "Zoom in");
    zoomInBtn.setAttribute("title", "Zoom in (+)");
    zoomInBtn.textContent = "+";

    for (const btn of [zoomOutBtn, zoomResetBtn, zoomInBtn]) {
      btn.addEventListener("mouseenter", () => {
        if (btn.getAttribute("aria-disabled") !== "true") {
          btn.style.backgroundColor = resolveThemePalette().buttonHoverBg;
        }
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.backgroundColor = "transparent";
      });
    }

    zoomOutBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (zoomOutBtn.getAttribute("aria-disabled") === "true") return;
      setExpandedZoom(widget.zoomFactor / ZOOM_STEP);
    });
    zoomResetBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (zoomResetBtn.getAttribute("aria-disabled") === "true") return;
      setExpandedZoom(ZOOM_MIN);
    });
    zoomInBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (zoomInBtn.getAttribute("aria-disabled") === "true") return;
      setExpandedZoom(widget.zoomFactor * ZOOM_STEP);
    });

    toolbar.append(zoomOutBtn, zoomResetBtn, zoomInBtn);
    wireToolbarRovingFallback(toolbar);
    return toolbar;
  }

  function buildSurfaceHeaderDom(hostEl, { idPrefix, isExpanded = false }) {
    const header = document.createElement("div");
    header.className = "mw-earn-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "mw-earn-title-group";

    const modeAnchorName = `--${idPrefix}-mode-anchor`;
    const modeBtnId = `${idPrefix}-mode-pulldown-trigger`;
    const modeBtn = document.createElement("button");
    modeBtn.id = modeBtnId;
    modeBtn.type = "button";
    modeBtn.className = "mw-mode-pulldown-btn";
    modeBtn.style.setProperty("anchor-name", modeAnchorName);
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

    const modePopover = document.createElement("div");
    modePopover.id = `${idPrefix}-mode-menu-popover`;
    modePopover.className = "mw-earn-menu-popover is-mode-menu mw-mode-menu-popover";
    modePopover.setAttribute("popover", "auto");
    modePopover.style.setProperty("position-anchor", modeAnchorName);
    if (!supportsNativePopover(modePopover)) {
      modePopover.hidden = true;
    }

    const modeMenuInner = document.createElement("div");
    modeMenuInner.className = "mw-earn-menu-inner";
    modeMenuInner.setAttribute("focusgroup", "menu nomemory");
    modeMenuInner.setAttribute("aria-labelledby", modeBtnId);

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

      // Prevent Safari on macOS from blurring the menu onto <dialog> during mousedown before click fires
      item.addEventListener("mousedown", (e) => {
        if (e.button === 0) e.preventDefault();
      });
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
    modeMenuInner.appendChild(modeRadioGroup);

    const modeSep = document.createElement("hr");
    modeSep.className = "mw-menu-sep";
    modeSep.setAttribute("aria-hidden", "true");
    modeMenuInner.appendChild(modeSep);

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
    cashLink.addEventListener("mousedown", (e) => {
      if (e.button === 0) e.preventDefault();
    });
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
      if (isExpanded) closeExpandedChartDialog();
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      navigateSpa(href);
    });
    modeMenuInner.appendChild(cashLink);
    modePopover.appendChild(modeMenuInner);
    wireMenuKeyboardNavigation(modePopover, modeMenuInner, modeBtn, hostEl, "mode");

    let modeWasOpenOnPointerDown = false;
    modeBtn.addEventListener("pointerdown", () => {
      modeWasOpenOnPointerDown = Boolean(widget.modeMenuOpen && widget.openMenuHost === hostEl);
    });
    modeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const keyboardOpen = e.detail === 0;
      const shouldClose = modeWasOpenOnPointerDown || (widget.modeMenuOpen && widget.openMenuHost === hostEl);
      modeWasOpenOnPointerDown = false;
      if (shouldClose) {
        closeMenus({ restoreFocusTo: keyboardOpen ? "mode" : null });
      } else {
        openModeMenu(hostEl, { focusFirst: keyboardOpen });
      }
    });
    modeBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        openModeMenu(hostEl, { focusFirst: true });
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

    // Right actions: [Zoom toolbar in expanded view] + Expand/Collapse button (left of ...) + ... Compare button
    const actions = document.createElement("div");
    actions.className = "mw-earn-actions";

    if (isExpanded) {
      actions.appendChild(buildZoomToolbarDom());
    }

    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "mw-earn-icon-btn mw-earn-expand-btn";
    if (isExpanded) {
      expandBtn.setAttribute("aria-label", "Collapse chart");
      expandBtn.setAttribute("title", "Collapse chart (Esc)");
      expandBtn.setAttribute("aria-pressed", "true");
      expandBtn.appendChild(createExpandIconSvg(true));
      expandBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeMenus();
        closeExpandedChartDialog();
      });
    } else {
      expandBtn.setAttribute("aria-label", "Expand chart to dashboard");
      expandBtn.setAttribute("title", "Expand chart");
      expandBtn.setAttribute("aria-haspopup", "dialog");
      expandBtn.setAttribute("aria-expanded", widget.isExpanded ? "true" : "false");
      expandBtn.appendChild(createExpandIconSvg(false));
      expandBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeMenus();
        openExpandedChartDialog();
      });
    }
    expandBtn.addEventListener("mouseenter", () => {
      const pal = resolveThemePalette();
      expandBtn.style.backgroundColor = pal.buttonHoverBg;
      expandBtn.style.color = pal.textPrimary;
    });
    expandBtn.addEventListener("mouseleave", () => {
      expandBtn.style.backgroundColor = "transparent";
      expandBtn.style.color = resolveThemePalette().textSecondary;
    });

    const compareAnchorName = `--${idPrefix}-compare-anchor`;
    const compareBtnId = `${idPrefix}-compare-menu-trigger`;
    const menuBtn = document.createElement("button");
    menuBtn.id = compareBtnId;
    menuBtn.type = "button";
    menuBtn.className = "mw-earn-icon-btn mw-earn-menu-btn";
    menuBtn.style.setProperty("anchor-name", compareAnchorName);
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
    comparePopover.id = `${idPrefix}-compare-menu-popover`;
    comparePopover.className = "mw-earn-menu-popover mw-compare-menu-popover";
    comparePopover.setAttribute("popover", "auto");
    comparePopover.style.setProperty("position-anchor", compareAnchorName);
    if (!supportsNativePopover(comparePopover)) {
      comparePopover.hidden = true;
    }

    const compareMenuInner = document.createElement("div");
    compareMenuInner.className = "mw-earn-menu-inner";
    compareMenuInner.setAttribute("focusgroup", "menu nomemory");
    compareMenuInner.setAttribute("aria-labelledby", compareBtnId);

    const menuHeader = document.createElement("div");
    menuHeader.className = "mw-earn-menu-header";
    menuHeader.setAttribute("aria-hidden", "true");
    menuHeader.textContent = "Compare";
    compareMenuInner.appendChild(menuHeader);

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

        // Prevent Safari on macOS from blurring the menu onto <dialog> during mousedown before click fires
        item.addEventListener("mousedown", (e) => {
          if (e.button === 0) e.preventDefault();
        });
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
            widget.expandedScrollLeft = 0;
            const expScroller = document
              .getElementById(EXPANDED_DIALOG_ID)
              ?.querySelector(".mw-chart-scroll-viewport");
            if (expScroller) expScroller.scrollLeft = 0;
            widget.spendingSeries = [];
            widget.earningSeries = [];
            widget.evsSeries = [];
            saveLocalPrefs({ selectedRange: optLabel });
            refreshWidgetData({ immediate: true });
          }
        });
        grp.appendChild(item);
      });
      compareMenuInner.appendChild(grp);
    };

    appendCompareOptionGroup("Standard timeframes", STANDARD_COMPARE_OPTIONS);
    const compareSep = document.createElement("hr");
    compareSep.className = "mw-menu-sep";
    compareSep.setAttribute("aria-hidden", "true");
    compareMenuInner.appendChild(compareSep);
    appendCompareOptionGroup("Multi-year comparisons", MULTI_YEAR_COMPARE_OPTIONS);
    comparePopover.appendChild(compareMenuInner);
    wireMenuKeyboardNavigation(comparePopover, compareMenuInner, menuBtn, hostEl, "compare");

    let compareWasOpenOnPointerDown = false;
    menuBtn.addEventListener("pointerdown", () => {
      compareWasOpenOnPointerDown = Boolean(widget.compareMenuOpen && widget.openMenuHost === hostEl);
    });
    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const keyboardOpen = e.detail === 0;
      const shouldClose = compareWasOpenOnPointerDown || (widget.compareMenuOpen && widget.openMenuHost === hostEl);
      compareWasOpenOnPointerDown = false;
      if (shouldClose) {
        closeMenus({ restoreFocusTo: keyboardOpen ? "compare" : null });
      } else {
        openCompareMenu(hostEl, { focusFirst: keyboardOpen });
      }
    });
    menuBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        openCompareMenu(hostEl, { focusFirst: true });
      }
    });
    menuBtn.addEventListener("mouseenter", () => {
      const pal = resolveThemePalette();
      menuBtn.style.backgroundColor = pal.buttonHoverBg;
      menuBtn.style.color = pal.textPrimary;
    });
    menuBtn.addEventListener("mouseleave", () => {
      menuBtn.style.backgroundColor = "transparent";
      menuBtn.style.color = resolveThemePalette().textSecondary;
    });

    actions.append(expandBtn, menuBtn, comparePopover);
    header.append(titleGroup, actions);
    return header;
  }

  function buildPulldownCardDom() {
    const card = document.createElement("section");
    card.id = widget.cardId;
    card.className = "mw-monarch-card";
    card.setAttribute("data-external-id", widget.externalId);
    card.setAttribute("aria-label", `${modeTitle(widget.selectedMode)} comparison`);

    const header = buildSurfaceHeaderDom(card, { idPrefix: "mw-card", isExpanded: false });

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

  function computeDashboardAreaBounds() {
    const vw = Math.max(320, window.innerWidth || 1024);
    const vh = Math.max(320, window.innerHeight || 768);
    const spendingCard = findSpendingCard();
    const mainEl = spendingCard?.closest("main") || document.querySelector("main");
    const inset = 12;

    if (mainEl) {
      const r = mainEl.getBoundingClientRect();
      const visLeft = Math.max(0, r.left);
      const visTop = Math.max(0, r.top);
      const visRight = Math.min(vw, r.right);
      const visBottom = Math.min(vh, r.bottom);
      const availW = visRight - visLeft - inset * 2;
      const availH = visBottom - visTop - inset * 2;
      if (availW >= 320 && availH >= 280) {
        return {
          left: Math.round(visLeft + inset),
          top: Math.round(visTop + inset),
          width: Math.round(availW),
          height: Math.round(availH),
        };
      }
    }

    return {
      left: 16,
      top: 16,
      width: Math.max(288, vw - 32),
      height: Math.max(288, vh - 32),
    };
  }

  function positionExpandedDialogToDashboard(dialog) {
    if (!dialog) return;
    const b = computeDashboardAreaBounds();
    dialog.style.left = `${b.left}px`;
    dialog.style.top = `${b.top}px`;
    dialog.style.width = `${b.width}px`;
    dialog.style.height = `${b.height}px`;
  }

  function ensureExpandedChartDialog() {
    let dialog = document.getElementById(EXPANDED_DIALOG_ID);
    if (dialog) return dialog;

    dialog = document.createElement("dialog");
    dialog.id = EXPANDED_DIALOG_ID;
    dialog.setAttribute("closedby", "any");
    dialog.setAttribute("aria-label", `${modeTitle(widget.selectedMode)} expanded chart`);

    const header = buildSurfaceHeaderDom(dialog, { idPrefix: "mw-exp", isExpanded: true });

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
    dialog.append(header, body);

    if (
      typeof HTMLDialogElement === "undefined" ||
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      let downOutside = false;
      const inBounds = (x, y) => {
        const r = dialog.getBoundingClientRect();
        return r.left <= x && x <= r.right && r.top <= y && y <= r.bottom;
      };
      dialog.addEventListener("pointerdown", (e) => {
        downOutside = e.target === dialog && !inBounds(e.clientX, e.clientY);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (downOutside && e.target === dialog && !inBounds(e.clientX, e.clientY)) {
          dialog.close();
        }
        downOutside = false;
      });
    }

    dialog.addEventListener("keydown", (e) => {
      if (widget.modeMenuOpen || widget.compareMenuOpen) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setExpandedZoom(widget.zoomFactor * ZOOM_STEP);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        setExpandedZoom(widget.zoomFactor / ZOOM_STEP);
      } else if (e.key === "0") {
        e.preventDefault();
        setExpandedZoom(ZOOM_MIN);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const toolbar = dialog.querySelector(".mw-zoom-toolbar");
        if (toolbar && toolbar.contains(document.activeElement)) return;
        const scroller = dialog.querySelector(".mw-chart-scroll-viewport");
        if (scroller && widget.zoomFactor > 1) {
          e.preventDefault();
          const delta = e.key === "ArrowLeft" ? -90 : 90;
          scroller.scrollLeft = Math.max(0, scroller.scrollLeft + delta);
          widget.expandedScrollLeft = scroller.scrollLeft;
        }
      }
    });

    dialog.addEventListener("close", () => {
      if (widget.expandedResizeObserver) {
      widget.expandedResizeObserver.disconnect();
      widget.expandedResizeObserver = null;
    }
    widget.isExpanded = false;
      if (widget.openMenuHost === dialog) {
        closeMenus();
      }
      const cardExpandBtn = document
        .getElementById(widget.cardId)
        ?.querySelector(".mw-earn-expand-btn");
      if (cardExpandBtn) {
        cardExpandBtn.setAttribute("aria-expanded", "false");
      }
    });

    (document.body || document.documentElement).appendChild(dialog);
    return dialog;
  }

  function openExpandedChartDialog() {
    ensureStylesheet();
    const dialog = ensureExpandedChartDialog();
    positionExpandedDialogToDashboard(dialog);
    widget.isExpanded = true;
    const cardExpandBtn = document
      .getElementById(widget.cardId)
      ?.querySelector(".mw-earn-expand-btn");
    if (cardExpandBtn) {
      cardExpandBtn.setAttribute("aria-expanded", "true");
    }

    if (!dialog.open) {
      try {
        dialog.showModal();
      } catch (_) {
        dialog.setAttribute("open", "");
      }
    }

    if (!widget.expandedResizeObserver && typeof ResizeObserver === "function") {
      const stage = dialog.querySelector(".mw-earn-chart-stage");
      if (stage) {
        widget.expandedResizeObserver = new ResizeObserver(() => {
          if (widget.isExpanded && dialog.open) {
            renderChartSurface(dialog, { isExpanded: true });
          }
        });
        widget.expandedResizeObserver.observe(stage);
      }
    }

    renderChartSurface(dialog, { isExpanded: true });
  }

  function setExpandedZoom(nextZoom, anchorViewportX = null) {
    const clamped = clampZoomFactor(nextZoom);
    const dialog = document.getElementById(EXPANDED_DIALOG_ID);
    const scroller = dialog?.querySelector(".mw-chart-scroll-viewport");
    const viewportW = Math.max(200, scroller?.clientWidth || 640);
    const padRight = 18;
    const basePlotW = Math.max(180, viewportW - padRight * 2);
    const prevPlotW = Math.round(basePlotW * widget.zoomFactor);
    const nextPlotW = Math.round(basePlotW * clamped);
    const prevScroll = scroller ? scroller.scrollLeft : widget.expandedScrollLeft;
    const anchor = anchorViewportX !== null ? anchorViewportX : viewportW / 2;

    if (clamped === widget.zoomFactor) return;
    widget.zoomFactor = clamped;
    widget.expandedScrollLeft =
      clamped <= ZOOM_MIN
        ? 0
        : computeAnchoredScrollLeft({
            prevScrollLeft: prevScroll,
            prevPlotWidth: prevPlotW,
            nextPlotWidth: nextPlotW,
            anchorViewportX: anchor,
            viewportWidth: viewportW,
          });

    if (dialog && dialog.open) {
      renderChartSurface(dialog, { isExpanded: true, preserveDomScroll: false });
    }
  }

  function applySurfaceChromeStyles(hostEl, refCard, { isExpanded = false } = {}) {
    const palette = resolveThemePalette(refCard);
    const titleText = modeTitle(widget.selectedMode);
    const isEmbeddedInNative =
      !isExpanded && hostEl.parentElement?.getAttribute("data-milkweed-enhanced-spending") === "1";

    hostEl.setAttribute(
      "aria-label",
      isExpanded ? `${titleText} expanded chart` : `${titleText} comparison`
    );
    hostEl.style.backgroundColor = isEmbeddedInNative ? "transparent" : palette.cardBg;
    hostEl.style.border = isEmbeddedInNative ? "0" : palette.cardBorder;
    hostEl.style.borderRadius = palette.cardRadius;
    hostEl.style.boxShadow = isExpanded
      ? "0 24px 64px rgba(0, 0, 0, 0.44)"
      : isEmbeddedInNative
      ? "none"
      : palette.cardShadow;
    hostEl.style.fontFamily = palette.fontFamily;
    hostEl.style.color = palette.textPrimary;

    const header = hostEl.querySelector(".mw-earn-header");
    if (header) {
      header.style.borderBottom = `1px solid ${palette.divider}`;
    }

    const modeBtn = hostEl.querySelector(".mw-mode-pulldown-btn");
    const modeLabel = hostEl.querySelector(".mw-mode-pulldown-label");
    if (modeBtn) modeBtn.style.color = palette.textPrimary;
    if (modeLabel) modeLabel.textContent = titleText;

    const hintEl = hostEl.querySelector(".mw-expanded-hint");
    if (hintEl) hintEl.style.color = palette.textSecondary;

    const subtitleEl = hostEl.querySelector(".mw-earn-subtitle");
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

    hostEl.querySelectorAll(".mw-earn-icon-btn").forEach((btn) => {
      btn.style.color = palette.textSecondary;
    });

    if (isExpanded) {
      const toolbar = hostEl.querySelector(".mw-zoom-toolbar");
      if (toolbar) {
        toolbar.style.border = `1px solid ${palette.buttonBorder}`;
        toolbar.style.backgroundColor = palette.dark
          ? "rgba(255, 255, 255, 0.03)"
          : "rgba(25, 25, 24, 0.03)";
      }
      const outBtn = hostEl.querySelector(".mw-zoom-out-btn");
      const resetBtn = hostEl.querySelector(".mw-zoom-reset-btn");
      const inBtn = hostEl.querySelector(".mw-zoom-in-btn");
      if (outBtn) {
        outBtn.style.color = palette.textPrimary;
        outBtn.setAttribute("aria-disabled", widget.zoomFactor <= ZOOM_MIN ? "true" : "false");
      }
      if (resetBtn) {
        resetBtn.style.color =
          widget.zoomFactor > ZOOM_MIN ? palette.spendingOrangeColor : palette.textSecondary;
        resetBtn.textContent = formatZoomLabel(widget.zoomFactor);
        resetBtn.setAttribute("aria-disabled", widget.zoomFactor <= ZOOM_MIN ? "true" : "false");
      }
      if (inBtn) {
        inBtn.style.color = palette.textPrimary;
        inBtn.setAttribute("aria-disabled", widget.zoomFactor >= ZOOM_MAX ? "true" : "false");
      }
    }

    renderAllMenuStates(hostEl);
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

    sampleNativeSpendingOrange(spendingCard);
    observeSpendingCardDom(spendingCard);
    ensureStylesheet();

    // Remove any legacy standalone sibling pulldown card outside spendingCard so there is strictly ONE graph
    document.querySelectorAll(`#${widget.cardId}`).forEach((existing) => {
      if (existing.parentElement !== spendingCard) {
        existing.remove();
      }
    });

    spendingCard.removeAttribute("data-milkweed-hidden-native-spending");
    spendingCard.setAttribute("data-milkweed-enhanced-spending", "1");

    for (const child of Array.from(spendingCard.children)) {
      if (child.id !== widget.cardId) {
        child.setAttribute("data-mw-hidden-native-child", "1");
        child.style.setProperty("display", "none", "important");
      }
    }

    let card = spendingCard.querySelector(`#${widget.cardId}`);
    const isNew = !card;
    if (!card) {
      card = buildPulldownCardDom();
      spendingCard.appendChild(card);
    }
    card.style.marginTop = "0px";

    if ((isNew || !widget.resizeObserver) && typeof ResizeObserver === "function") {
      if (widget.resizeObserver) {
        widget.resizeObserver.disconnect();
        widget.resizeObserver = null;
      }
      const stage = card.querySelector(".mw-earn-chart-stage");
      if (stage) {
        widget.resizeObserver = new ResizeObserver(() => {
          const currentCard = document.getElementById(widget.cardId);
          if (currentCard) {
            renderChartSurface(currentCard, { isExpanded: false });
          }
        });
        widget.resizeObserver.observe(stage);
      }
    }

    applySurfaceChromeStyles(card, spendingCard, { isExpanded: false });
    if (isNew) {
      refreshWidgetData();
    }
  }

  // --- SVG Chart Rendering (Spending, Earning, Mirror-Image Earning vs. Spending, and Zoomable Expanded View) ---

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

  function renderChartSurface(hostEl, { isExpanded = false, preserveDomScroll = true } = {}) {
    if (!hostEl) return;
    const refCard = findSpendingCard() || findAnyReferenceWidgetCard();
    applySurfaceChromeStyles(hostEl, refCard, { isExpanded });
    const palette = resolveThemePalette(refCard);

    const stage = hostEl.querySelector(".mw-earn-chart-stage");
    const tooltip = hostEl.querySelector(".mw-earn-tooltip");
    const legend = hostEl.querySelector(".mw-earn-legend");
    if (!stage || !tooltip || !legend) return;

    const existingScroller =
      isExpanded && preserveDomScroll
        ? stage.querySelector(".mw-chart-scroll-viewport")
        : null;
    if (existingScroller) {
      widget.expandedScrollLeft = existingScroller.scrollLeft;
    }

    const isEvs = widget.selectedMode === CHART_MODES.EARNING_VS_SPENDING;
    const isSpending = widget.selectedMode === CHART_MODES.SPENDING;
    const primarySingleColor = isSpending ? palette.spendingOrangeColor : palette.earningColor;
    const singleMetricLabel = isSpending ? "Spending" : "Earning";
    const zoom = isExpanded ? clampZoomFactor(widget.zoomFactor) : 1;

    stage.classList.toggle("is-mirror-stage", !isExpanded && isEvs);
    while (stage.firstChild) stage.removeChild(stage.firstChild);
    while (legend.firstChild) legend.removeChild(legend.firstChild);
    tooltip.hidden = true;

    const meta = COMPARE_META[widget.selectedRange];
    const data = activeSeriesForMode();

    if (widget.isLoading && data.length === 0) {
      const status = document.createElement("div");
      status.className = "mw-earn-status";
      if (!isExpanded && isEvs) status.style.height = "244px";
      if (isExpanded) status.style.height = "100%";
      status.style.color = palette.textSecondary;
      status.textContent = `Loading ${modeTitle(widget.selectedMode).toLowerCase()} data…`;
      stage.appendChild(status);
      return;
    }

    if (widget.errorText && data.length === 0) {
      const status = document.createElement("div");
      status.className = "mw-earn-status";
      if (!isExpanded && isEvs) status.style.height = "244px";
      if (isExpanded) status.style.height = "100%";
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

    const stageWidth = Math.max(260, Math.floor(stage.clientWidth || (isExpanded ? 780 : 480)));
    const stageHeight = isExpanded
      ? Math.max(240, Math.floor(stage.clientHeight || 420))
      : isEvs
      ? 244
      : 202;

    let maxVal = 0;
    let minVal = 0;
    for (const pt of data) {
      if (!isEvs) {
        if (typeof pt.balance === "number") {
          if (pt.balance > maxVal) maxVal = pt.balance;
          if (pt.balance < minVal) minVal = pt.balance;
        }
        if (typeof pt.previousBalance === "number") {
          if (pt.previousBalance > maxVal) maxVal = pt.previousBalance;
          if (pt.previousBalance < minVal) minVal = pt.previousBalance;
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
      : computeNiceYAxisTicks(maxVal, minVal);
    const yMin = yTicks[0];
    const yMax = yTicks[yTicks.length - 1] || 1000;
    const ySpan = Math.max(1, yMax - yMin);

    const maxLabelLen = yTicks.reduce(
      (m, v) => Math.max(m, formatCurrencyAxis(v).length + (isEvs && v > 0 ? 1 : 0)),
      3
    );
    const padLeft = Math.max(52, maxLabelLen * 7 + 16);
    const padRight = isExpanded ? 18 : 14;
    const padTop = 12;
    const padBottom = isExpanded ? 34 : 28;
    const plotH = Math.max(80, stageHeight - padTop - padBottom);

    const viewportW = isExpanded ? Math.max(180, stageWidth - padLeft) : stageWidth;
    const basePlotW = isExpanded
      ? Math.max(160, viewportW - padRight * 2)
      : Math.max(80, stageWidth - padLeft - padRight);
    const plotW = isExpanded ? Math.round(basePlotW * zoom) : basePlotW;
    const plotOriginX = isExpanded ? padRight : padLeft;
    const plotSvgWidth = isExpanded ? plotW + padRight * 2 : stageWidth;

    const totalDays = Math.max(1, data.length);
    const xForDay = (day) =>
      totalDays <= 1
        ? plotOriginX + plotW / 2
        : plotOriginX + ((day - 1) / (totalDays - 1)) * plotW;
    const yForVal = (val) => padTop + plotH - ((val - yMin) / ySpan) * plotH;

    const maxVertices = isExpanded ? Math.max(730, Math.round(600 * zoom)) : 365;
    const gradSuffix = isExpanded ? "exp" : "card";

    const svg = createSvgEl("svg", {
      width: String(plotSvgWidth),
      height: String(stageHeight),
      viewBox: `0 0 ${plotSvgWidth} ${stageHeight}`,
      style: "display: block; overflow: visible;",
    });

    const defs = createSvgEl("defs");
    const primaryGradId = `mw-primary-grad-${widget.selectedMode}-${gradSuffix}`;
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

    const spendGradId = `mw-spend-mirror-grad-${gradSuffix}`;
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
          "stop-opacity": "0.06",
        })
      );
      spendGrad.appendChild(
        createSvgEl("stop", {
          offset: "100%",
          "stop-color": palette.spendingColor,
          "stop-opacity": palette.dark ? "0.34" : "0.22",
        })
      );
      defs.appendChild(spendGrad);
    }
    svg.appendChild(defs);

    const yAxisSvg = isExpanded
      ? createSvgEl("svg", {
          width: String(padLeft),
          height: String(stageHeight),
          viewBox: `0 0 ${padLeft} ${stageHeight}`,
          style: "display: block;",
        })
      : null;

    for (const tickVal of yTicks) {
      const y = Math.round(yForVal(tickVal)) + 0.5;
      const isZeroCenter = isEvs && tickVal === 0;
      svg.appendChild(
        createSvgEl("line", {
          x1: isExpanded ? 0 : plotOriginX,
          y1: y,
          x2: isExpanded ? plotSvgWidth : plotOriginX + plotW,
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
      (yAxisSvg || svg).appendChild(label);
    }

    const xTicks = isExpanded
      ? computeZoomAdaptiveXAxisTicks(data, widget.selectedRange, zoom)
      : computeXAxisTicks(data, widget.selectedRange);
    const xRightEdge = isExpanded ? plotSvgWidth : plotOriginX + plotW;
    for (let xi = 0; xi < xTicks.length; xi++) {
      const xt = xTicks[xi];
      const x = xForDay(xt.day);
      const anchor =
        xi === 0 && x < plotOriginX + 26
          ? "start"
          : xi === xTicks.length - 1 && x > xRightEdge - 26
            ? "end"
            : "middle";
      const textEl = createSvgEl("text", {
        x,
        y: padTop + plotH + 20,
        "text-anchor": anchor,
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

    function drawAreaToZero(points, fillSpec, fillOpacity = null) {
      const sampled = downsamplePathPoints(points, maxVertices);
      if (sampled.length < 2) return;
      const zeroY = yForVal(0);
      const parts = [`M ${sampled[0].x.toFixed(2)} ${zeroY.toFixed(2)}`];
      for (const p of sampled) parts.push(`L ${p.x.toFixed(2)} ${p.y.toFixed(2)}`);
      parts.push(`L ${sampled[sampled.length - 1].x.toFixed(2)} ${zeroY.toFixed(2)} Z`);
      svg.appendChild(
        createSvgEl("path", {
          d: parts.join(" "),
          fill: fillSpec,
          "fill-opacity": fillOpacity !== null ? String(fillOpacity) : undefined,
        })
      );
    }

    function drawPolyline(points, color, strokeWidth, opts = {}) {
      const sampled = downsamplePathPoints(points, maxVertices);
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
        const useWhiteCenter = Boolean(opts.whiteCenterDot);
        svg.appendChild(
          createSvgEl("circle", {
            cx: last.x,
            cy: last.y,
            r: useWhiteCenter ? "3.75" : "3.5",
            fill: useWhiteCenter ? "#ffffff" : color,
            stroke: useWhiteCenter ? color : palette.cardBg,
            "stroke-width": useWhiteCenter ? "2.25" : "1.5",
          })
        );
      }
    }

    function drawMiddleNetBars(netPoints) {
      if (!netPoints.length) return;
      const zeroY = yForVal(0);
      const maxBars = isExpanded ? Math.min(netPoints.length, Math.round(48 * zoom)) : 34;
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
      if (isSpending) {
        // Match Monarch's native uniform translucent warm orange area fill and crisp thick stroke
        drawAreaToZero(currPts, primarySingleColor, palette.dark ? 0.45 : 0.22);
        drawPolyline(prevPts, palette.previousColor, 3.0);
        drawPolyline(currPts, primarySingleColor, 3.25, { endDot: true, whiteCenterDot: true });
      } else {
        drawAreaToZero(currPts, `url(#${primaryGradId})`);
        drawPolyline(prevPts, palette.previousColor, 2.5);
        drawPolyline(currPts, primarySingleColor, 2.75, { endDot: true, whiteCenterDot: true });
      }
    } else {
      const prevEarnPts = extractCoords("previousEarningBalance", 1);
      const prevSpendMirrorPts = extractCoords("previousSpendingBalance", -1);
      const prevNetPts = extractCoords("previousNetBalance", 1);

      const currEarnPts = extractCoords("earningBalance", 1);
      const currSpendMirrorPts = extractCoords("spendingBalance", -1);
      const currNetPts = extractCoords("netBalance", 1);

      drawAreaToZero(currEarnPts, `url(#${primaryGradId})`);
      drawAreaToZero(currSpendMirrorPts, `url(#${spendGradId})`);
      drawMiddleNetBars(currNetPts);

      drawPolyline(prevEarnPts, palette.earningColor, 1.4, { dashed: true, opacity: 0.45 });
      drawPolyline(prevSpendMirrorPts, palette.spendingColor, 1.4, { dashed: true, opacity: 0.45 });
      drawPolyline(prevNetPts, palette.previousColor, 1.75, { dashed: true, opacity: 0.78 });

      drawPolyline(currSpendMirrorPts, palette.spendingColor, 2.5, { endDot: true });
      drawPolyline(currEarnPts, palette.earningColor, 2.5, { endDot: true });
      drawPolyline(currNetPts, palette.netLineColor, 2.0, { endDot: true });
    }

    const hoverGroup = createSvgEl("g", { style: "display: none; pointer-events: none;" });
    const hoverLine = createSvgEl("line", {
      x1: plotOriginX,
      y1: padTop,
      x2: plotOriginX,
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
      x: plotOriginX,
      y: padTop,
      width: plotW,
      height: plotH,
      fill: "transparent",
      style: isExpanded && zoom > 1 ? "cursor: inherit;" : "cursor: crosshair;",
    });

    let hoveredPoint = null;
    let scrollerEl = null;
    let suppressNextClick = false;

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

    function updateTooltipDom(point, stagePxX) {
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
            ? formatSignedCurrencyFull(point.earningBalance)
            : "-",
          palette.earningColor
        );
        appendTooltipRow(
          tooltip,
          `-Spending (${meta.tooltipCurrentPeriodLabel})`,
          typeof point.spendingBalance === "number"
            ? formatSignedCurrencyFull(-point.spendingBalance)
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
      const bodyPaddingX = isExpanded ? 22 : 20;
      let tipLeft = stagePxX + bodyPaddingX + 12;
      if (tipLeft + tipW > stageWidth + bodyPaddingX - 4) {
        tipLeft = Math.max(8, stagePxX + bodyPaddingX - tipW - 12);
      }
      tooltip.style.left = `${Math.round(tipLeft)}px`;
      tooltip.style.top = "14px";
    }

    hitRect.addEventListener("mousemove", (e) => {
      if (!data.length) return;
      const svgRect = svg.getBoundingClientRect();
      const relX = Math.max(0, Math.min(plotW, e.clientX - svgRect.left - plotOriginX));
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

      const stagePxX = isExpanded && scrollerEl ? padLeft + (cx - scrollerEl.scrollLeft) : cx;
      updateTooltipDom(pt, stagePxX);
    });

    hitRect.addEventListener("mouseleave", () => {
      hoveredPoint = null;
      hoverGroup.style.display = "none";
      tooltip.hidden = true;
    });

    hitRect.addEventListener("click", () => {
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      if (!hoveredPoint) return;
      const targetDate = hoveredPoint.date || hoveredPoint.previousDate;
      if (targetDate) {
        if (isExpanded) closeExpandedChartDialog();
        navigateSpa(
          `/transactions?startDate=${encodeURIComponent(targetDate)}&endDate=${encodeURIComponent(targetDate)}`
        );
      }
    });

    svg.appendChild(hitRect);

    if (!isExpanded) {
      stage.appendChild(svg);
      return;
    }

    const rowWrap = document.createElement("div");
    rowWrap.className = "mw-expanded-stage-row";

    const yAxisPane = document.createElement("div");
    yAxisPane.className = "mw-expanded-yaxis-pane";
    yAxisPane.style.width = `${padLeft}px`;
    if (yAxisSvg) yAxisPane.appendChild(yAxisSvg);

    const scroller = document.createElement("div");
    scroller.className = "mw-chart-scroll-viewport" + (zoom > 1 ? " is-zoomed" : "");
    scroller.tabIndex = 0;
    scroller.setAttribute(
      "aria-label",
      `${modeTitle(widget.selectedMode)} scrollable chart area (${formatZoomLabel(zoom)} zoom)`
    );
    scroller.appendChild(svg);
    scrollerEl = scroller;

    scroller.addEventListener(
      "scroll",
      () => {
        widget.expandedScrollLeft = scroller.scrollLeft;
      },
      { passive: true }
    );

    // Wheel / trackpad pinch zoom + horizontal pan
    scroller.addEventListener(
      "wheel",
      (e) => {
        const rect = scroller.getBoundingClientRect();
        const anchorX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const factor = Math.exp(-e.deltaY * 0.01);
          setExpandedZoom(widget.zoomFactor * factor, anchorX);
          return;
        }
        if (e.shiftKey && Math.abs(e.deltaX) === 0 && Math.abs(e.deltaY) > 0) {
          e.preventDefault();
          scroller.scrollLeft = Math.max(0, scroller.scrollLeft + e.deltaY);
          widget.expandedScrollLeft = scroller.scrollLeft;
          return;
        }
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) * 1.35 && Math.abs(e.deltaX) < 4) {
          e.preventDefault();
          const factor = Math.exp(-e.deltaY * 0.0025);
          setExpandedZoom(widget.zoomFactor * factor, anchorX);
        }
      },
      { passive: false }
    );

    // Click-and-drag horizontal grab panning when zoomed in
    let dragActive = false;
    let dragPointerId = null;
    let dragStartX = 0;
    let dragStartScroll = 0;
    let dragMoved = false;

    scroller.addEventListener("pointerdown", (e) => {
      if (zoom <= 1 || e.button !== 0) return;
      dragActive = true;
      dragPointerId = e.pointerId;
      dragStartX = e.clientX;
      dragStartScroll = scroller.scrollLeft;
      dragMoved = false;
    });

    scroller.addEventListener("pointermove", (e) => {
      if (!dragActive || e.pointerId !== dragPointerId) return;
      const dx = e.clientX - dragStartX;
      if (!dragMoved && Math.abs(dx) > 4) {
        dragMoved = true;
        scroller.classList.add("is-dragging");
        hoverGroup.style.display = "none";
        tooltip.hidden = true;
        try {
          scroller.setPointerCapture(e.pointerId);
        } catch (_) {}
      }
      if (dragMoved) {
        scroller.scrollLeft = Math.max(0, dragStartScroll - dx);
        widget.expandedScrollLeft = scroller.scrollLeft;
      }
    });

    const endDrag = (e) => {
      if (!dragActive || (e && e.pointerId !== undefined && e.pointerId !== dragPointerId)) return;
      if (dragMoved) {
        suppressNextClick = true;
        scroller.classList.remove("is-dragging");
        try {
          scroller.releasePointerCapture(dragPointerId);
        } catch (_) {}
      }
      dragActive = false;
      dragPointerId = null;
      dragMoved = false;
    };
    scroller.addEventListener("pointerup", endDrag);
    scroller.addEventListener("pointercancel", endDrag);

    rowWrap.append(yAxisPane, scroller);
    stage.appendChild(rowWrap);

    if (zoom > 1 && widget.expandedScrollLeft > 0) {
      scroller.scrollLeft = widget.expandedScrollLeft;
    }
  }

  function renderWidgetChartBody() {
    const card = document.getElementById(widget.cardId);
    if (card) {
      renderChartSurface(card, { isExpanded: false });
    }
    const dialog = document.getElementById(EXPANDED_DIALOG_ID);
    if (widget.isExpanded && dialog && dialog.open) {
      renderChartSurface(dialog, { isExpanded: true });
    }
  }

  // --- Data Refresh ---

  async function refreshWidgetData({ immediate = false } = {}) {
    if (!prefs.enableEvsChart) return;
    const card = document.getElementById(widget.cardId);
    const dialog = document.getElementById(EXPANDED_DIALOG_ID);
    if (!card && !(dialog && dialog.open)) return;

    const gen = ++widget.fetchGen;
    widget.isLoading = true;
    widget.errorText = null;
    renderWidgetChartBody();

    try {
      const todayIso = localTodayIso();
      const windows = computeCompareQueryWindows(todayIso, widget.selectedRange);

      const allCached =
        isCashFlowWindowFullyCached(windows.current.startDate, windows.current.endDate) &&
        (!windows.previousYear ||
          isCashFlowWindowFullyCached(windows.previousYear.startDate, windows.previousYear.endDate)) &&
        (!windows.averageMonth ||
          isCashFlowWindowFullyCached(windows.averageMonth.startDate, windows.averageMonth.endDate));

      // On auto-mount when network queries are needed, let Monarch's own native dashboard startup
      // GraphQL batch finish first so Milkweed doesn't collide and trigger HTTP 429 ErrorPage.
      if (!immediate && !allCached && DASHBOARD_SETTLE_MS > 0) {
        await new Promise((r) => setTimeout(r, DASHBOARD_SETTLE_MS));
        if (gen !== widget.fetchGen) return;
      }

      const currentByDay = await fetchDailyCashFlowWindow(
        windows.current.startDate,
        windows.current.endDate,
        gen
      );
      if (gen !== widget.fetchGen) return;
      const previousYearByDay = windows.previousYear
        ? await fetchDailyCashFlowWindow(
            windows.previousYear.startDate,
            windows.previousYear.endDate,
            gen
          )
        : [];
      if (gen !== widget.fetchGen) return;
      const averageMonthByDay = windows.averageMonth
        ? await fetchDailyCashFlowWindow(
            windows.averageMonth.startDate,
            windows.averageMonth.endDate,
            gen
          )
        : [];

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
        refreshWidgetData({ immediate: true });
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

  // --- Accounts Performance Average Change (Per Year / Per Month) ---

  const ACCOUNTS_CHANGE_PERIOD_RE = /\b(?:(\d+)[\s-]+years?|(all\s+time))\s+change\b/i;
  const CURRENCY_TOKEN_GLOBAL_RE =
    /([+\-\u2212])?\s*\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?)\s*([KMB])?(?![A-Za-z0-9])/gi;
  let lastAccountsSpan = null;

  function isOnAccountsRoute() {
    const path = String(window.location?.pathname || "");
    return path === "/accounts" || path.startsWith("/accounts/");
  }

  function readAccountsSpanMeta() {
    const curPath = String(window.location?.pathname || "");
    if (lastAccountsSpan) {
      if (!lastAccountsSpan.pathname || lastAccountsSpan.pathname === curPath) {
        return lastAccountsSpan;
      }
      lastAccountsSpan = null;
    }
    try {
      const raw = document.documentElement?.getAttribute?.("data-milkweed-accounts-span");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && (!parsed.pathname || parsed.pathname === curPath)) {
          lastAccountsSpan = parsed;
          return parsed;
        }
      }
    } catch (_) {}
    return null;
  }

  function parseAccountsChangeLine(rowText, { isNegativeHint = false, spanDays = null } = {}) {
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
      const signRaw = m[1] || "";
      const numStr = String(m[2] || "").replace(/,/g, "");
      const suffix = String(m[3] || "").toUpperCase();
      const base = Number.parseFloat(numStr);
      if (!Number.isFinite(base)) continue;
      const mult = suffix === "B" ? 1e9 : suffix === "M" ? 1e6 : suffix === "K" ? 1e3 : 1;
      tokens.push({
        absValue: base * mult,
        isNegative: signRaw === "-" || signRaw === "\u2212",
        hasExplicitSign: Boolean(signRaw),
        hasCents: !suffix && /\.\d{2}\b/.test(numStr),
        index: m.index,
        endIndex: m.index + m[0].length,
      });
    }
    if (tokens.length === 0) return null;

    const beforeLabel = tokens.filter((t) => t.index < periodMatch.index);
    const chosen = beforeLabel.length > 0 ? beforeLabel[beforeLabel.length - 1] : tokens[0];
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
    if (rounded === 0) return preferCents ? "$0.00" : "$0";
    const formatted = Math.abs(rounded).toLocaleString("en-US", {
      minimumFractionDigits: useCents ? 2 : 0,
      maximumFractionDigits: useCents ? 2 : 0,
    });
    return rounded > 0 ? `+$${formatted}` : `-$${formatted}`;
  }

  function formatAccountsChangeAverages(stats) {
    if (!stats || !Number.isFinite(stats.avgPerYear) || !Number.isFinite(stats.avgPerMonth)) {
      return { text: "", tooltip: "" };
    }
    const yrStr = formatSignedAverageAmount(stats.avgPerYear, stats.hasCents);
    const moStr = formatSignedAverageAmount(stats.avgPerMonth, stats.hasCents);
    const exactYr = formatSignedCurrencyFull(stats.avgPerYear);
    const exactMo = formatSignedCurrencyFull(stats.avgPerMonth);
    return {
      text: `Avg ${yrStr}/yr · ${moStr}/mo`,
      tooltip: `${stats.periodLabel} average: ${exactYr}/yr, ${exactMo}/mo (${Math.round(stats.months)} months)`,
    };
  }

  function getTextExcludingMilkweedAvg(el) {
    if (!el) return "";
    if (el.getAttribute?.(ACCOUNTS_AVG_ATTR) === "1") return "";
    const children = el.childNodes || el.children || [];
    if (!children.length) return String(el.textContent || "");
    let out = "";
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (!child) continue;
      if (child.nodeType === 3) {
        out += String(child.nodeValue ?? child.textContent ?? "");
      } else if (child.nodeType === 1) {
        if (child.getAttribute?.(ACCOUNTS_AVG_ATTR) === "1") continue;
        const part = getTextExcludingMilkweedAvg(child);
        if (part) out += (out && !/\s$/.test(out) && !/^\s/.test(part) ? " " : "") + part;
      }
    }
    return out;
  }

  function detectNegativeDeltaHint(rowEl, spanMeta) {
    try {
      const candidates = [rowEl, ...(rowEl.querySelectorAll?.("span, div, svg") || [])];
      for (const node of candidates) {
        if (!node || node.getAttribute?.(ACCOUNTS_AVG_ATTR) === "1") continue;
        const txt = String(node.textContent || "");
        const attrHint = `${node.getAttribute?.("aria-label") || ""} ${node.getAttribute?.("data-testid") || ""} ${node.className || ""}`;
        if (/\b(?:down|decrease|negative|loss)\b/i.test(attrHint)) return true;
        if (txt.includes("$") && typeof window.getComputedStyle === "function") {
          const rgb = String(window.getComputedStyle(node)?.color || "");
          const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(rgb);
          if (m) {
            const r = Number(m[1]);
            const g = Number(m[2]);
            const b = Number(m[3]);
            if (r >= 175 && g <= 125 && b <= 125) return true;
            if (g >= 145 && r <= 125) return false;
          }
        }
      }
    } catch (_) {}
    return typeof spanMeta?.delta === "number" && spanMeta.delta < 0;
  }

  function syncAccountsChangeAverages() {
    if (!document.body) return;
    if (!isOnAccountsRoute()) {
      document.querySelectorAll?.(`[${ACCOUNTS_AVG_ATTR}="1"]`)?.forEach((el) => el.remove?.());
      return;
    }

    ensureStylesheet();
    const palette = resolveThemePalette();
    const spanMeta = readAccountsSpanMeta();
    const activeBadges = new Set();

    const scopeRoot = document.querySelector?.("main") || document.body;
    const candidates = scopeRoot.querySelectorAll?.("span, div, p") || [];
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || isInsideMilkweedUi(el)) continue;
      const rawLen = String(el.textContent || "").length;
      if (rawLen === 0 || rawLen > 260) continue;
      if (el.closest?.('button, select, option, [role="option"], [role="menuitem"], [role="listbox"], svg')) {
        continue;
      }
      const ownClean = getTextExcludingMilkweedAvg(el).replace(/\s+/g, " ").trim();
      if (!ownClean || ownClean.length > 180 || !ACCOUNTS_CHANGE_PERIOD_RE.test(ownClean)) {
        continue;
      }

      // Only anchor on the deepest element matching the period label
      let hasMatchingChild = false;
      const kids = el.children || [];
      for (let k = 0; k < kids.length; k++) {
        const kid = kids[k];
        if (!kid || kid.getAttribute?.(ACCOUNTS_AVG_ATTR) === "1") continue;
        if (ACCOUNTS_CHANGE_PERIOD_RE.test(getTextExcludingMilkweedAvg(kid))) {
          hasMatchingChild = true;
          break;
        }
      }
      if (hasMatchingChild) continue;

      // Walk up at most 3 ancestors to find the inline row containing BOTH the $ change and the label
      let rowEl = el;
      let rowText = ownClean;
      for (let depth = 0; depth < 3 && !rowText.includes("$"); depth++) {
        const parent = rowEl.parentElement;
        if (!parent || parent === document.body || parent === document.documentElement) break;
        if (parent.querySelector?.("svg.recharts-surface")) break;
        const pText = getTextExcludingMilkweedAvg(parent).replace(/\s+/g, " ").trim();
        if (pText.length > 220) break;
        rowEl = parent;
        rowText = pText;
      }

      if (!rowText.includes("$")) continue;

      const isNegativeHint = detectNegativeDeltaHint(rowEl, spanMeta);
      const stats = parseAccountsChangeLine(rowText, {
        isNegativeHint,
        spanDays: spanMeta?.spanDays ?? null,
      });
      if (!stats) continue;

      const formatted = formatAccountsChangeAverages(stats);
      if (!formatted.text) continue;

      let badge = rowEl.querySelector?.(`[${ACCOUNTS_AVG_ATTR}="1"]`) || null;
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "mw-accounts-avg-change";
        badge.setAttribute(ACCOUNTS_AVG_ATTR, "1");
        let rowIsColumn = false;
        try {
          rowIsColumn = String(window.getComputedStyle?.(rowEl)?.flexDirection || "").startsWith("column");
        } catch (_) {}
        if (rowIsColumn && el !== rowEl) {
          el.appendChild(badge);
        } else if (el !== rowEl && el.parentElement === rowEl && typeof el.insertAdjacentElement === "function") {
          el.insertAdjacentElement("afterend", badge);
        } else {
          rowEl.appendChild(badge);
        }
      }

      const fullDisplay = `· ${formatted.text}`;
      if (badge.getAttribute("data-mw-rendered") !== fullDisplay) {
        badge.textContent = "";
        const sep = document.createElement("span");
        sep.className = "mw-accounts-avg-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "· ";
        const valSpan = document.createElement("span");
        valSpan.textContent = formatted.text;
        badge.append(sep, valSpan);
        badge.setAttribute("data-mw-rendered", fullDisplay);
      }
      badge.title = formatted.tooltip;
      badge.style.color = palette.textSecondary;
      activeBadges.add(badge);
    }

    document.querySelectorAll?.(`[${ACCOUNTS_AVG_ATTR}="1"]`)?.forEach((el) => {
      if (!activeBadges.has(el)) {
        el.remove?.();
      }
    });
  }

  function isOnRetailSyncRoute() {
    const path = String(window.location?.pathname || "");
    return path === "/transactions/retail-sync" || path.startsWith("/transactions/retail-sync/");
  }

  // --- Milkweed Header Icon (Next to Monarch Logo) + "Invite a friend, get $30" Config Page ---

  let detectedReferralsRoute = "/settings/referrals";

  function isOnMilkweedConfigRoute() {
    const path = String(window.location?.pathname || "");
    if (
      path === "/settings/referrals" ||
      path.startsWith("/settings/referrals/") ||
      path === "/referrals" ||
      path.startsWith("/referrals/")
    ) {
      return true;
    }
    if (detectedReferralsRoute && path === detectedReferralsRoute) {
      return true;
    }
    return false;
  }

  function openMilkweedConfigPageInMonarch() {
    const curPath = String(window.location?.pathname || "");
    if (isOnMilkweedConfigRoute()) {
      navigateSpa(configPageState.lastNonConfigRoute || "/dashboard");
      return;
    }
    if (curPath) {
      const search = String(window.location?.search || "");
      configPageState.lastNonConfigRoute = `${curPath}${search}`;
    }
    navigateSpa(detectedReferralsRoute || "/settings/referrals");
  }

  function parseCssRgba(colorStr) {
    const s = String(colorStr || "").trim();
    if (!s) return null;
    const hex = /^#([0-9a-f]{6})$/i.exec(s);
    if (hex) {
      return {
        r: Number.parseInt(hex[1].slice(0, 2), 16),
        g: Number.parseInt(hex[1].slice(2, 4), 16),
        b: Number.parseInt(hex[1].slice(4, 6), 16),
        a: 1,
      };
    }
    const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*[,/]\s*([0-9.]+))?\s*\)/i.exec(s);
    if (rgb) {
      return {
        r: Number(rgb[1]),
        g: Number(rgb[2]),
        b: Number(rgb[3]),
        a: rgb[4] !== undefined ? Number(rgb[4]) : 1,
      };
    }
    return null;
  }

  function isInviteOrangeColor(colorStr) {
    const c = parseCssRgba(colorStr);
    if (!c || c.a <= 0.02) return false;
    return c.r >= 180 && c.g >= 48 && c.g <= 178 && c.b <= 125 && c.r - c.g >= 42 && c.r - c.b >= 90;
  }

  function formatOrangeSoftTint(colorStr, alpha = 0.12) {
    const c = parseCssRgba(colorStr);
    if (!c) return `rgba(255, 105, 45, ${alpha})`;
    return `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha})`;
  }

  function createMilkweedBotanicalIconSvg(size = 18) {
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

  function createMilkweedAppIconSvg(size = 24) {
    const svg = createSvgEl("svg", {
      width: String(size),
      height: String(size),
      viewBox: "0 0 24 24",
      fill: "none",
      "aria-hidden": "true",
    });
    // Rounded deep-green Milkweed badge
    svg.appendChild(
      createSvgEl("rect", {
        x: "1",
        y: "1",
        width: "22",
        height: "22",
        rx: "5.5",
        fill: "#1e523a",
        stroke: "rgba(116, 198, 157, 0.42)",
        "stroke-width": "0.8",
      })
    );
    // Stem
    svg.appendChild(
      createSvgEl("path", {
        d: "M10.8 20.6V7.2",
        stroke: "#95d5b2",
        "stroke-width": "1.45",
        "stroke-linecap": "round",
      })
    );
    // Lower opposite milkweed leaves
    svg.appendChild(
      createSvgEl("path", {
        d: "M10.8 18.6C7.1 17.8 4.9 14.7 4.6 10.4C7.9 11.3 10.1 14.3 10.8 18.6Z",
        fill: "#74c69d",
      })
    );
    svg.appendChild(
      createSvgEl("path", {
        d: "M10.8 18.6C14.4 17.7 16.8 14.9 17.5 11.2C14.1 11.9 11.7 14.6 10.8 18.6Z",
        fill: "#74c69d",
      })
    );
    // Upper opposite leaves
    svg.appendChild(
      createSvgEl("path", {
        d: "M10.8 11.8C8.3 11.1 6.7 9.1 6.4 6.5C8.8 7.2 10.3 9.1 10.8 11.8Z",
        fill: "#95d5b2",
      })
    );
    svg.appendChild(
      createSvgEl("path", {
        d: "M10.8 11.6C13.2 10.8 14.8 8.8 15.2 6.2C12.8 6.9 11.3 8.9 10.8 11.6Z",
        fill: "#95d5b2",
      })
    );
    // Opening milkweed seed pod (upper right)
    svg.appendChild(
      createSvgEl("path", {
        d: "M16.4 10.1C16.2 7.8 17.1 5.9 18.6 4.7C19.5 6.4 19.1 8.8 16.4 10.1Z",
        fill: "#74c69d",
      })
    );
    svg.appendChild(
      createSvgEl("path", {
        d: "M16.9 9.4C17.1 7.9 17.6 6.6 18.4 5.6C18.5 7.0 18.1 8.4 16.9 9.4Z",
        fill: "#fef3c7",
      })
    );
    // Monarch-orange crown flower umbel florets
    svg.appendChild(createSvgEl("circle", { cx: "10.5", cy: "4.2", r: "1.15", fill: "#ff782e" }));
    svg.appendChild(createSvgEl("circle", { cx: "8.4", cy: "5.2", r: "1.05", fill: "#ff9248" }));
    svg.appendChild(createSvgEl("circle", { cx: "12.5", cy: "5.1", r: "1.05", fill: "#ff9248" }));
    svg.appendChild(createSvgEl("circle", { cx: "10.5", cy: "5.8", r: "0.95", fill: "#ffb347" }));
    return svg;
  }

  function findLeftSidebarRoot() {
    const navSeeds =
      document.querySelectorAll?.(
        'a[href="/accounts"], a[href*="/accounts?"], a[href="/transactions"], a[href*="/transactions?"], a[href="/cash-flow"], a[href*="/cash-flow?"], a[href="/dashboard"], a[href*="/dashboard?"]'
      ) || [];
    for (const link of navSeeds) {
      if (!link || isInsideMilkweedUi(link)) continue;
      if (link.closest?.('main, [role="dialog"]')) continue;
      if (typeof link.getBoundingClientRect === "function") {
        const r = link.getBoundingClientRect();
        if (r.width > 0 && r.left >= 320) continue;
      }
      let best = null;
      let bestHasMeasuredWidth = false;
      let cur = link.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.querySelector?.("main")) break;
        if (typeof cur.getBoundingClientRect === "function") {
          const cr = cur.getBoundingClientRect();
          if (cr.width > 420 || cr.right > 440) break;
          if (cr.width === 0 && bestHasMeasuredWidth) {
            const hasWideChild = Array.from(cur.children || []).some((kid) => {
              const kr = kid?.getBoundingClientRect?.();
              return Boolean(kr && (kr.width > 420 || kr.right > 440));
            });
            if (hasWideChild) break;
          }
          if (cr.width > 0) bestHasMeasuredWidth = true;
        }
        best = cur;
        cur = cur.parentElement;
      }
      if (best) return best;
    }

    const fallbackNavs = document.querySelectorAll?.("[data-shell-panel], nav, aside") || [];
    for (const nav of fallbackNavs) {
      if (!nav || nav.closest?.('main, [role="dialog"], header')) continue;
      if (typeof nav.getBoundingClientRect === "function") {
        const r = nav.getBoundingClientRect();
        if (r.width > 0 && (r.left >= 280 || r.width > 420)) continue;
      }
      return nav;
    }
    return null;
  }

  function isHeaderUtilityControl(el) {
    if (!el) return false;
    const href = String(el.getAttribute?.("href") || "");
    if (/^\/(?:settings|notifications|assistant)/i.test(href)) return true;
    const meta = `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""} ${el.getAttribute?.("data-testid") || ""} ${el.getAttribute?.("data-external-id") || ""}`;
    return /\b(?:notifications?|bell|settings?|collapse|expand|sidebar|rail|panel|search|command|assistant|goldi)\b/i.test(meta);
  }

  function findMonarchHeaderLogoElement(sidebarRoot) {
    if (!sidebarRoot) return null;

    // Collect every element inside sidebarRoot that appears BEFORE the Search box or primary nav links
    const preNavSet = new Set();
    const preNavList = [];
    let hitCutoff = false;
    function collectBeforeNav(parent) {
      const kids = parent.children || [];
      for (let i = 0; i < kids.length; i++) {
        if (hitCutoff) return;
        const child = kids[i];
        if (!child || child.id === HEADER_BRAND_BTN_ID || isInsideMilkweedUi(child)) continue;
        const tagUpper = String(child.tagName || "").toUpperCase();
        const href = String(child.getAttribute?.("href") || "");
        const txt = String(child.textContent || "").replace(/\s+/g, " ").trim();
        const ph = String(child.getAttribute?.("placeholder") || "");
        const isPrimaryNavLink =
          tagUpper === "A" &&
          (/^\/(?:accounts|transactions|cash-flow|reports|budget|plan|recurring|goals|investments|advice|forecasting)(?:\/|[?#]|$)/i.test(
            href
          ) ||
            (/^\/dashboard(?:\/|[?#]|$)/i.test(href) && /\bdashboard\b/i.test(txt)));
        const isSearchControl =
          (tagUpper === "INPUT" && /search/i.test(ph)) ||
          ((tagUpper === "BUTTON" || child.getAttribute?.("role") === "button") &&
            /^search\b/i.test(txt));
        if (isPrimaryNavLink || isSearchControl) {
          hitCutoff = true;
          return;
        }
        preNavSet.add(child);
        preNavList.push(child);
        collectBeforeNav(child);
      }
    }
    collectBeforeNav(sidebarRoot);

    // Find the first (leftmost) graphic (<svg> or <img>) in the top header row before Search / Dashboard.
    // In HTML DOM, <svg>.tagName is lowercase "svg" while <img>.tagName is uppercase "IMG".
    let logoGfx = null;
    for (const el of preNavList) {
      const tagUpper = String(el.tagName || "").toUpperCase();
      if (tagUpper !== "SVG" && tagUpper !== "IMG") continue;
      const interactiveParent = el.closest?.('a, button, [role="button"]');
      if (interactiveParent && sidebarRoot.contains?.(interactiveParent)) {
        if (isHeaderUtilityControl(interactiveParent)) continue;
      }
      if (isHeaderUtilityControl(el) || isHeaderUtilityControl(el.parentElement)) continue;
      logoGfx = el;
      break;
    }

    if (!logoGfx) return null;

    // Step up through any dedicated single-logo wrapper (<a>, <button>, <span>, <div>) until
    // `anchor.parentElement` is the shared header row that also holds the right-hand utility icons.
    let anchor = logoGfx;
    const interactiveLogo = logoGfx.closest?.('a, button, [role="button"]');
    if (interactiveLogo && preNavSet.has(interactiveLogo)) {
      anchor = interactiveLogo;
    }

    while (anchor.parentElement && anchor.parentElement !== sidebarRoot) {
      const box = anchor.parentElement;
      if (!preNavSet.has(box)) break;
      const otherControls = Array.from(
        box.querySelectorAll?.("svg, img, button, a, input") || []
      ).filter(
        (n) =>
          n !== anchor &&
          !anchor.contains?.(n) &&
          !n.contains?.(anchor) &&
          !isInsideMilkweedUi(n)
      );
      if (otherControls.length === 0) {
        anchor = box;
      } else {
        break;
      }
    }

    return anchor;
  }

  function syncHeaderMilkweedBrandIcon() {
    ensureStylesheet();
    const sidebarRoot = findLeftSidebarRoot();
    const logoEl = findMonarchHeaderLogoElement(sidebarRoot);
    const existingBtn = document.getElementById(HEADER_BRAND_BTN_ID);

    if (!logoEl || !logoEl.parentElement) {
      return;
    }

    const palette = resolveThemePalette(sidebarRoot);
    let btn = existingBtn;
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.id = HEADER_BRAND_BTN_ID;
      btn.setAttribute("aria-label", "Milkweed configuration");
      btn.appendChild(createMilkweedAppIconSvg(24));
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openMilkweedConfigPageInMonarch();
      });
    }

    const sidebarWidth = sidebarRoot?.getBoundingClientRect?.()?.width || 0;
    btn.hidden = Boolean(sidebarWidth > 0 && sidebarWidth < 96);

    const manifestVer = browserAPI?.runtime?.getManifest?.()?.version || "";
    btn.title = manifestVer
      ? `Milkweed v${manifestVer} — Open Milkweed configuration`
      : "Milkweed — Open Milkweed configuration";

    if (isOnMilkweedConfigRoute()) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }

    btn.style?.setProperty?.("--mw-cfg-accent", palette.dark ? "#74c69d" : "#2d6a4f");

    // Keep Milkweed icon snug right next to the Monarch butterfly icon across flex-row, flex-column, and grid headers
    const parentEl = logoEl.parentElement;
    let display = "";
    let flexDir = "";
    let justify = "";
    try {
      const parentCs = window.getComputedStyle?.(parentEl);
      display = String(parentCs?.display || "");
      flexDir = String(parentCs?.flexDirection || "");
      justify = String(parentCs?.justifyContent || "");
    } catch (_) {}

    const isColumnOrGridParent =
      (display.includes("flex") && flexDir.startsWith("column")) || display.includes("grid");

    if (isColumnOrGridParent && String(logoEl.tagName || "").toUpperCase() === "DIV") {
      logoEl.style?.setProperty?.("display", "inline-flex");
      logoEl.style?.setProperty?.("align-items", "center");
      logoEl.style?.setProperty?.("width", "auto");
      logoEl.style?.setProperty?.("overflow", "visible");
      if (logoEl.children?.[logoEl.children.length - 1] !== btn) {
        logoEl.appendChild(btn);
      }
      btn.style.marginInlineStart = "6px";
      btn.style.marginInlineEnd = "0px";
    } else {
      if (logoEl.nextSibling !== btn) {
        if (typeof logoEl.insertAdjacentElement === "function") {
          logoEl.insertAdjacentElement("afterend", btn);
        } else if (typeof parentEl.insertBefore === "function") {
          parentEl.insertBefore(btn, logoEl.nextSibling || null);
        } else {
          parentEl.appendChild(btn);
        }
      }
      const visibleSiblings = Array.from(parentEl.children || []).filter(
        (c) => c !== btn && !c.hidden && c.getAttribute?.("data-mw-killed-goldi") !== "1"
      );
      // Clear any Monarch auto-margin / flex-grow on the logo anchor so Milkweed hugs it directly
      if (typeof logoEl.style?.setProperty === "function") {
        logoEl.style.setProperty("margin-right", "0px", "important");
        logoEl.style.setProperty("margin-inline-end", "0px", "important");
        logoEl.style.setProperty("flex-grow", "0", "important");
      } else if (logoEl.style) {
        logoEl.style.marginInlineEnd = "0px";
      }
      btn.style.marginInlineStart = "6px";
      if (visibleSiblings.length >= 2) {
        btn.style.marginInlineEnd = "auto";
      } else {
        btn.style.marginInlineEnd = "0px";
      }
    }
  }

  // --- Replace "Invite a friend, get $30" Links/Cards Across Sidebar & Settings ---

  const INVITE_TEXT_RE =
    /\b(?:invite\s+(?:a\s+)?friends?|refer\s+(?:a\s+)?friends?)(?:\b|\s*,\s*get\s*\$\d+)/i;
  const REFERRAL_HREF_RE = /^\/(?:settings\/)?referrals(?:\/|[?#]|$)/i;
  const INVITE_EXT_ID_RE =
    /(?:^|[-_])(?:invite[-_]?a?[-_]?friend|referrals?[-_]?nav|nav[-_]?referrals?|sidebar[-_]?referral|referral[-_]?banner)(?:$|[-_])/i;

  function findAllInviteElements() {
    const results = [];
    const seen = new Set();

    const addTarget = (el) => {
      if (!el || seen.has(el)) return;
      for (const existing of seen) {
        if (existing.contains?.(el) || el.contains?.(existing)) return;
      }
      seen.add(el);
      results.push(el);
    };

    // Keep already-hidden targets pinned so React nodes stay hidden in-place
    const hiddenExisting = document.querySelectorAll?.(`[${HIDDEN_INVITE_ATTR}="1"]`) || [];
    for (const el of hiddenExisting) {
      if (el && el.isConnected !== false) {
        const href = String(el.getAttribute?.("href") || "");
        if (REFERRAL_HREF_RE.test(href)) {
          detectedReferralsRoute = href.split(/[?#]/)[0];
        }
        addTarget(el);
      }
    }

    // 1. Interactive links / buttons / menu items anywhere in sidebar, gear popover, or `/settings`
    const interactive = document.querySelectorAll?.('a, button, [role="button"], [role="menuitem"]') || [];
    for (const el of interactive) {
      if (!el || isInsideMilkweedUi(el)) continue;
      if (el.closest?.(`[${HIDDEN_REFERRALS_PANE_ATTR}="1"]`)) continue;

      const href = String(el.getAttribute?.("href") || "");
      const aria = String(el.getAttribute?.("aria-label") || el.getAttribute?.("title") || "");
      const extId = String(el.getAttribute?.("data-external-id") || el.getAttribute?.("data-testid") || "");
      const txt = String(el.textContent || "").replace(/\s+/g, " ").trim();
      if (txt.length > 140) continue;

      const matchesHref = REFERRAL_HREF_RE.test(href);
      const matchesText = INVITE_TEXT_RE.test(txt) || INVITE_TEXT_RE.test(aria) || INVITE_EXT_ID_RE.test(extId);
      if (!matchesHref && !matchesText) continue;

      if (matchesHref) {
        detectedReferralsRoute = href.split(/[?#]/)[0];
      }
      addTarget(el);
    }

    // 2. Clickable React `<div>` / `<li>` / `<span>` rows without semantic `<a>`/`<button>` (e.g. "Invite a friend, get $30")
    // Scope to left sidebar, floating menus/dialogs, and `/settings*` so we never scan thousands of `<main>` table/chart divs!
    const textScopes = [];
    const sidebarScope = findLeftSidebarRoot();
    if (sidebarScope) textScopes.push(sidebarScope);
    const popovers =
      document.querySelectorAll?.('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]') || [];
    for (const pop of popovers) {
      if (pop && !textScopes.includes(pop)) textScopes.push(pop);
    }
    const curPath = String(window.location?.pathname || "");
    const mainScope = document.querySelector?.("main");
    if (/^\/(?:settings|referrals)(?:\/|$)/i.test(curPath) && mainScope && !textScopes.includes(mainScope)) {
      textScopes.push(mainScope);
    }
    if (textScopes.length === 0 && document.body) {
      textScopes.push(document.body);
    }

    for (const scope of textScopes) {
      const textNodes = scope.querySelectorAll?.("span, div, li") || [];
      for (const el of textNodes) {
        if (!el || (el.children?.length || 0) > 6 || isInsideMilkweedUi(el)) continue;
        if (scope === document.body && mainScope && mainScope.contains?.(el)) continue;
        if (el.closest?.(`[${HIDDEN_REFERRALS_PANE_ATTR}="1"], h1, h2, h3`)) continue;
        if (el.closest?.(`[${HIDDEN_INVITE_ATTR}="1"]`)) continue;

        const txt = String(el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 110 || !INVITE_TEXT_RE.test(txt)) continue;

        // Only start from the deepest matching element
        let childMatches = false;
        for (const kid of el.children || []) {
          const kTxt = String(kid?.textContent || "").replace(/\s+/g, " ").trim();
          if (kTxt && INVITE_TEXT_RE.test(kTxt)) {
            childMatches = true;
            break;
          }
        }
        if (childMatches) continue;

        // Walk up at most 3 dedicated row/card wrappers (to include sibling icon + subtitle like "get $30")
        let rowTarget = el;
        for (let d = 0; d < 3; d++) {
          const parent = rowTarget.parentElement;
          if (
            !parent ||
            parent === document.body ||
            parent === document.documentElement ||
            String(parent.tagName || "").toUpperCase() === "MAIN"
          ) {
            break;
          }
          const pTxt = String(parent.textContent || "").replace(/\s+/g, " ").trim();
          if (pTxt.length > 140) break;
          const otherInteractive = Array.from(parent.querySelectorAll?.("a, button") || []).filter(
            (item) => !rowTarget.contains?.(item)
          );
          if (otherInteractive.length > 0) break;
          rowTarget = parent;
        }

        addTarget(rowTarget);
      }
    }

    return results;
  }

  function sampleInviteVisuals(inviteEl, dark) {
    const themeKey = dark ? "dark" : "light";
    const rootStyle = document.documentElement ? window.getComputedStyle?.(document.documentElement) : null;
    const brandVar =
      rootStyle?.getPropertyValue?.("--content-brand")?.trim() ||
      rootStyle?.getPropertyValue?.("--color-content-brand")?.trim() ||
      rootStyle?.getPropertyValue?.("--chart-fill-orange")?.trim() ||
      "";
    const defaultOrange = isInviteOrangeColor(brandVar)
      ? brandVar
      : widget.sampledNativeOrange || (dark ? "#ff692d" : "#f25f22");

    const baseCached = sidebarSettings.sampledByTheme[themeKey];
    const visuals = baseCached
      ? { ...baseCached }
      : {
          orangeColor: defaultOrange,
          fgColor: defaultOrange,
          bgColor: "transparent",
          hoverBg: formatOrangeSoftTint(defaultOrange, dark ? 0.14 : 0.1),
          border: "1px solid transparent",
          radius: "8px",
          padding: "8px 12px",
          minHeight: "36px",
          fontSize: "14px",
          fontWeight: "500",
          gap: "10px",
        };

    if (!inviteEl || inviteEl.getAttribute?.(HIDDEN_INVITE_ATTR) === "1") {
      return visuals;
    }

    try {
      const cs = window.getComputedStyle?.(inviteEl);
      if (cs) {
        if (cs.borderRadius && cs.borderRadius !== "0px") visuals.radius = cs.borderRadius;
        if (cs.padding && cs.padding !== "0px") visuals.padding = cs.padding;
        if (cs.fontSize) visuals.fontSize = cs.fontSize;
        if (cs.fontWeight) visuals.fontWeight = cs.fontWeight;
        if (cs.gap && cs.gap !== "normal" && cs.gap !== "0px") visuals.gap = cs.gap;
        if (cs.minHeight && cs.minHeight !== "0px" && cs.minHeight !== "auto") {
          visuals.minHeight = cs.minHeight;
        } else if (cs.height && cs.height !== "0px" && cs.height !== "auto") {
          visuals.minHeight = cs.height;
        }

        let detectedOrange = "";
        const bgRgba = parseCssRgba(cs.backgroundColor);
        const hasVisibleBg = Boolean(bgRgba && bgRgba.a > 0.04);

        const nodesToProbe = [
          inviteEl,
          ...(inviteEl.querySelectorAll?.("svg, path, span, div") || []),
        ];
        for (const n of nodesToProbe) {
          const ncs = n === inviteEl ? cs : window.getComputedStyle?.(n);
          for (const candidate of [
            ncs?.color,
            ncs?.fill,
            ncs?.stroke,
            n.getAttribute?.("fill"),
            n.getAttribute?.("stroke"),
          ]) {
            if (isInviteOrangeColor(candidate)) {
              detectedOrange = String(candidate).trim();
              break;
            }
          }
          if (detectedOrange) break;
        }

        if (hasVisibleBg && isInviteOrangeColor(cs.backgroundColor)) {
          if (bgRgba.a >= 0.5) {
            visuals.orangeColor = cs.backgroundColor;
            visuals.bgColor = cs.backgroundColor;
            visuals.fgColor = cs.color || "#ffffff";
            visuals.hoverBg = cs.backgroundColor;
          } else {
            visuals.orangeColor = detectedOrange || defaultOrange;
            visuals.bgColor = cs.backgroundColor;
            visuals.fgColor = detectedOrange || defaultOrange;
            visuals.hoverBg = formatOrangeSoftTint(visuals.orangeColor, dark ? 0.2 : 0.16);
          }
        } else if (detectedOrange) {
          visuals.orangeColor = detectedOrange;
          visuals.fgColor = detectedOrange;
          visuals.hoverBg = formatOrangeSoftTint(detectedOrange, dark ? 0.14 : 0.1);
        }

        if (cs.borderTopWidth && cs.borderTopWidth !== "0px" && cs.borderTopStyle !== "none") {
          visuals.border = `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`;
        }
      }
      sidebarSettings.sampledByTheme[themeKey] = { ...visuals };
    } catch (_) {}

    return visuals;
  }

  function syncInviteReplacements() {
    ensureStylesheet();
    const inviteEls = findAllInviteElements();
    const activeHosts = new Set();
    const onConfigRoute = isOnMilkweedConfigRoute();
    const targetHref = detectedReferralsRoute || "/settings/referrals";

    for (const inviteEl of inviteEls) {
      if (!inviteEl || !inviteEl.parentElement) continue;
      const palette = resolveThemePalette(inviteEl.parentElement);
      const visuals = sampleInviteVisuals(inviteEl, palette.dark);

      if (inviteEl.getAttribute?.(HIDDEN_INVITE_ATTR) !== "1") {
        inviteEl.setAttribute(HIDDEN_INVITE_ATTR, "1");
      }

      let host = inviteEl.nextSibling;
      if (!host || host.getAttribute?.(INVITE_REPLACEMENT_ATTR) !== "1") {
        host = document.createElement("div");
        host.className = "mw-invite-replacement-host";
        host.setAttribute(INVITE_REPLACEMENT_ATTR, "1");

        const link = document.createElement("a");
        link.className = "mw-invite-replacement-link";
        link.setAttribute("href", targetHref);
        link.setAttribute("title", "Milkweed — Settings");
        link.setAttribute("aria-label", "Milkweed configuration");

        const iconSpan = document.createElement("span");
        iconSpan.className = "mw-invite-replacement-icon";
        iconSpan.appendChild(createMilkweedBotanicalIconSvg(18));

        const labelSpan = document.createElement("span");
        labelSpan.className = "mw-invite-replacement-label";
        labelSpan.textContent = "Milkweed";

        link.append(iconSpan, labelSpan);
        link.addEventListener("click", (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button !== undefined && e.button !== 0)) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          // Dismiss any open gear/user dropdown popover before navigating
          if (
            link.closest?.('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]') &&
            typeof KeyboardEvent === "function"
          ) {
            try {
              document.body?.dispatchEvent?.(
                new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
              );
            } catch (_) {}
          }
          if (!isOnMilkweedConfigRoute()) {
            const curPath = String(window.location?.pathname || "");
            if (curPath) {
              configPageState.lastNonConfigRoute = `${curPath}${window.location?.search || ""}`;
            }
            navigateSpa(detectedReferralsRoute || "/settings/referrals");
          }
        });

        host.appendChild(link);
        if (typeof inviteEl.insertAdjacentElement === "function") {
          inviteEl.insertAdjacentElement("afterend", host);
        } else if (typeof inviteEl.parentElement.insertBefore === "function") {
          inviteEl.parentElement.insertBefore(host, inviteEl.nextSibling || null);
        } else {
          inviteEl.parentElement.appendChild(host);
        }
      }

      const railContainer = inviteEl.closest?.("nav, aside") || inviteEl.parentElement;
      const railWidth = railContainer?.getBoundingClientRect?.()?.width || 0;
      if (railWidth > 0 && railWidth < 102) {
        host.setAttribute("data-mw-collapsed", "1");
      } else {
        host.removeAttribute("data-mw-collapsed");
      }

      const link = host.querySelector?.(".mw-invite-replacement-link");
      if (link) {
        link.setAttribute("href", targetHref);
        if (onConfigRoute) {
          link.setAttribute("aria-current", "page");
        } else {
          link.removeAttribute("aria-current");
        }
        if (link.style?.setProperty) {
          link.style.setProperty("--mw-nav-orange", visuals.orangeColor);
          link.style.setProperty("--mw-invite-fg", visuals.fgColor);
          link.style.setProperty("--mw-invite-bg", visuals.bgColor);
          link.style.setProperty("--mw-invite-hover-bg", visuals.hoverBg);
          link.style.setProperty("--mw-invite-border", visuals.border);
          link.style.setProperty("--mw-invite-radius", visuals.radius);
          link.style.setProperty("--mw-invite-pad", visuals.padding);
          link.style.setProperty("--mw-invite-min-h", visuals.minHeight);
          link.style.setProperty("--mw-invite-font-size", visuals.fontSize);
          link.style.setProperty("--mw-invite-font-weight", visuals.fontWeight);
          link.style.setProperty("--mw-invite-gap", visuals.gap);
        }
      }
      activeHosts.add(host);
    }

    const allReplacementHosts = document.querySelectorAll?.(`[${INVITE_REPLACEMENT_ATTR}="1"]`) || [];
    for (const host of allReplacementHosts) {
      if (!activeHosts.has(host)) {
        host.remove?.();
      }
    }
  }

  // --- Full In-Monarch Milkweed Config Page (Replaces "Invite a friend, get $30" Page) ---

  function persistExtensionStoragePatch(patch) {
    try {
      browserAPI?.storage?.local?.set?.(patch)?.catch?.(() => {});
    } catch (_) {}
  }

  function sendBackgroundBridgeMessage(payload) {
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

  async function hydrateConfigPageFromBackground({ forceLiveCheck = false } = {}) {
    if (configPageState.hydrating) return;
    configPageState.hydrating = true;
    if (forceLiveCheck) {
      configPageState.rechecking = true;
      renderMilkweedConfigPageContents();
    }
    try {
      const res = await sendBackgroundBridgeMessage({
        type: "MONARCH_RS_GET_STATE",
        checkRetailers: true,
        forceRetailerCheck: Boolean(forceLiveCheck),
        includeTags: true,
      });
      configPageState.hydrated = true;
      if (res && res.ok) {
        configPageState.monarchConnected = Boolean(res.monarchConnected);
        configPageState.monarchRateLimited = Boolean(res.monarchRateLimited);
        if (res.hasMapPermissions !== undefined) {
          configPageState.hasMapPermissions = Boolean(res.hasMapPermissions);
        }
        if (res.hasStoredMonarchToken !== undefined) {
          configPageState.hasStoredMonarchToken = Boolean(res.hasStoredMonarchToken);
        }
        if (forceLiveCheck) {
          configPageState.permissionNeededFor = null;
        }
        if (res.settings) {
          if (res.settings.lookbackDays) sidebarSettings.lookbackDays = Number(res.settings.lookbackDays);
          if (res.settings.tolerance !== undefined) sidebarSettings.tolerance = Number(res.settings.tolerance);
          if (res.settings.toleranceDays !== undefined) sidebarSettings.toleranceDays = Number(res.settings.toleranceDays);
          if (res.settings.splitMode) sidebarSettings.splitMode = String(res.settings.splitMode);
          if (res.settings.customTag !== undefined) sidebarSettings.customTag = String(res.settings.customTag || "");
          if (res.settings.autoSyncTier1 !== undefined) sidebarSettings.autoSyncTier1 = Boolean(res.settings.autoSyncTier1);
        }
        if (Array.isArray(res.allConnectors) && res.allConnectors.length > 0) {
          configPageState.allConnectors = res.allConnectors;
        }
        if (Array.isArray(res.retailers)) {
          configPageState.retailers = res.retailers;
        }
        if (Array.isArray(res.tags)) {
          configPageState.tags = res.tags;
        }
        if (typeof res.ignoredCount === "number") {
          configPageState.ignoredCount = res.ignoredCount;
        }
      }
    } finally {
      configPageState.hydrating = false;
      configPageState.rechecking = false;
      if (isOnMilkweedConfigRoute()) {
        renderMilkweedConfigPageContents();
      }
    }
  }

  function refreshConfigPageControls() {
    const page = document.getElementById(CONFIG_PAGE_ID);
    if (!page) return;
    const swKill = page.querySelector?.('[data-mw-cfg-switch="killGoldi"]');
    if (swKill) swKill.setAttribute("aria-checked", prefs.killGoldi ? "true" : "false");

    const swEvs = page.querySelector?.('[data-mw-cfg-switch="enableEvsChart"]');
    if (swEvs) swEvs.setAttribute("aria-checked", prefs.enableEvsChart ? "true" : "false");

    const swAuto = page.querySelector?.('[data-mw-cfg-switch="autoSyncTier1"]');
    if (swAuto) swAuto.setAttribute("aria-checked", sidebarSettings.autoSyncTier1 ? "true" : "false");

    const selLb = page.querySelector?.("#mw-cfg-lookback");
    if (selLb) selLb.value = String(sidebarSettings.lookbackDays || 60);

    const selTol = page.querySelector?.("#mw-cfg-tolerance");
    if (selTol) selTol.value = Number(sidebarSettings.tolerance ?? 0.01).toFixed(2);

    const selTolDays = page.querySelector?.("#mw-cfg-tolerance-days");
    if (selTolDays) selTolDays.value = String(sidebarSettings.toleranceDays ?? 14);

    const selSplit = page.querySelector?.("#mw-cfg-split-mode");
    if (selSplit) selSplit.value = String(sidebarSettings.splitMode || "split");

    const selTag = page.querySelector?.("#mw-cfg-custom-tag");
    if (selTag) {
      const wantTag = String(sidebarSettings.customTag || "");
      if (wantTag) {
        const hasOpt = Array.from(selTag.children || []).some((opt) => String(opt.value) === wantTag);
        if (!hasOpt) {
          const opt = document.createElement("option");
          opt.value = wantTag;
          opt.textContent = wantTag;
          selTag.appendChild(opt);
        }
      }
      selTag.value = wantTag;
    }
  }

  function findConfigPageHostPane() {
    const mainEl = document.querySelector?.("main") || document.body;
    if (!mainEl) return null;

    // Preserve Monarch's `/settings/*` left sub-navigation column (even when `<main>` is absent).
    // Anchor on sub-nav-only settings links first so the app sidebar's gear icon (`/settings/profile`)
    // and bottom-left Milkweed link (`/settings/referrals`) never pull the LCA up to `div#root`.
    const SUBNAV_ONLY_SELECTOR =
      'a[href*="/settings/preferences"], a[href*="/settings/household"], a[href*="/settings/security"], a[href*="/settings/billing"], a[href*="/settings/categories"], a[href*="/settings/notifications"], a[href*="/settings/display"], a[href*="/settings/members"], a[href*="/settings/institutions"], a[href*="/settings/merchants"], a[href*="/settings/rules"], a[href*="/settings/tags"], a[href*="/settings/data"], a[href*="/settings/businesses"], a[href*="/settings/early-access"], a[href*="/settings/integrations"]';
    const subnavOnlyItems = Array.from(
      mainEl.querySelectorAll?.(SUBNAV_ONLY_SELECTOR) || []
    ).filter((el) => !el.closest?.(`#${CONFIG_PAGE_ID}`));
    const hasSettingsSubnavLandmark =
      subnavOnlyItems.length > 0 ||
      Boolean(mainEl.querySelector?.('a[href*="/settings/profile"]'));
    if (hasSettingsSubnavLandmark) {
      const subnavItems =
        subnavOnlyItems.length > 0
          ? subnavOnlyItems
          : Array.from(
              mainEl.querySelectorAll?.(
                'a[href*="/settings/"], [data-milkweed-invite-replacement="1"], [data-milkweed-hidden-invite="1"]'
              ) || []
            ).filter((el) => !el.closest?.(`#${CONFIG_PAGE_ID}`));

      if (subnavItems.length > 0) {
        let lca = subnavItems[0];
        for (let i = 1; i < subnavItems.length; i++) {
          const other = subnavItems[i];
          while (lca && lca !== mainEl && !lca.contains?.(other)) {
            lca = lca.parentElement;
          }
        }
        let subNavCol =
          lca && ["A", "BUTTON"].includes(String(lca.tagName || "").toUpperCase())
            ? lca.parentElement
            : lca;

        const NON_PANE_TAGS = new Set([
          "A",
          "BUTTON",
          "H1",
          "H2",
          "H3",
          "H4",
          "H5",
          "H6",
          "NAV",
          "UL",
          "OL",
          "LI",
          "HR",
          "SVG",
          "SPAN",
          "P",
          "LABEL",
        ]);
        const isCandidateDetailPane = (c) => {
          if (!c || c.id === CONFIG_PAGE_ID || c.id === "monarchWatermark") return false;
          if (NON_PANE_TAGS.has(String(c.tagName || "").toUpperCase())) return false;
          const clsStr = String(c.className || "");
          if (/FooterButtonContainer|Portal|Modal|Toast|Tooltip/i.test(clsStr)) return false;
          if (
            c.getAttribute?.(INVITE_REPLACEMENT_ATTR) === "1" ||
            c.getAttribute?.(HIDDEN_INVITE_ATTR) === "1"
          ) {
            return false;
          }
          if (subnavItems.some((item) => c === item || c.contains?.(item))) return false;
          return true;
        };

        while (subNavCol && subNavCol !== mainEl && subNavCol.parentElement) {
          const parent = subNavCol.parentElement;
          const children = Array.from(parent.children || []);
          const navIdx = children.indexOf(subNavCol);
          const afterSiblings =
            navIdx >= 0 ? children.slice(navIdx + 1).filter(isCandidateDetailPane) : [];
          if (afterSiblings.length > 0) {
            return afterSiblings[0];
          }
          const anySiblings = children.filter(
            (c) => c !== subNavCol && isCandidateDetailPane(c)
          );
          if (anySiblings.length > 0 && parent === mainEl) {
            return anySiblings[0];
          }
          subNavCol = parent;
        }
      }
    }

    return mainEl;
  }

  function applyConfigPageTheme(page, palette) {
    if (!page?.style?.setProperty) return;
    page.style.fontFamily = palette.fontFamily;
    page.style.setProperty("--mw-cfg-accent", palette.dark ? "#74c69d" : "#2d6a4f");
    page.style.setProperty("--mw-cfg-accent-hover", palette.dark ? "#8fd4b2" : "#23533d");
    page.style.setProperty("--mw-cfg-accent-ink", palette.dark ? "#0c1f17" : "#ffffff");
    page.style.setProperty("--mw-cfg-accent-text", palette.dark ? "#74c69d" : "#2d6a4f");
    page.style.setProperty("--mw-cfg-soft", palette.dark ? "rgba(116, 198, 157, 0.14)" : "rgba(45, 106, 79, 0.11)");
    page.style.setProperty("--mw-cfg-card-bg", palette.cardBg);
    page.style.setProperty("--mw-cfg-border", palette.menuBorder);
    page.style.setProperty("color-scheme", palette.dark ? "dark" : "light");
    page.style.setProperty("--mw-cfg-card-bg", palette.dark ? "#1c1a18" : "#fdfbf7");
    page.style.setProperty("--mw-cfg-border", palette.dark ? "rgba(239, 233, 222, 0.12)" : "rgba(31, 27, 22, 0.14)");
    page.style.setProperty("--mw-cfg-divider", palette.dark ? "rgba(239, 233, 222, 0.08)" : "rgba(31, 27, 22, 0.09)");
    page.style.setProperty("--mw-cfg-btn-border", palette.dark ? "rgba(239, 233, 222, 0.20)" : "rgba(31, 27, 22, 0.20)");
    page.style.setProperty("--mw-cfg-hover-bg", palette.dark ? "rgba(239, 233, 222, 0.06)" : "rgba(31, 27, 22, 0.05)");
    page.style.setProperty("--mw-cfg-input-bg", palette.dark ? "#151412" : "#efe9df");
    page.style.setProperty("--mw-cfg-text", palette.dark ? "#efe9de" : "#1f1b16");
    page.style.setProperty("--mw-cfg-muted", palette.dark ? "#a69e92" : "#5e554a");
    page.style.setProperty("--mw-cfg-err", palette.dark ? "#f87171" : "#b91c1c");
    page.style.setProperty(
      "--mw-cfg-switch-off",
      palette.dark ? "rgba(239, 233, 222, 0.24)" : "rgba(31, 27, 22, 0.22)"
    );
  }

  function replaceChildrenSafe(parent, nodes) {
    if (typeof parent.replaceChildren === "function") {
      parent.replaceChildren(...nodes);
      return;
    }
    const cur = Array.isArray(parent.children) ? [...parent.children] : [];
    for (const c of cur) c.remove?.();
    for (const n of nodes) parent.appendChild(n);
  }

  function renderMilkweedConfigPageContents() {
    const page = document.getElementById(CONFIG_PAGE_ID);
    if (!page) return;
    const palette = resolveThemePalette(page.parentElement || document.body);
    applyConfigPageTheme(page, palette);

    const sections = [];

    // Unified same-viewport Milkweed page navigation strip
    const pageNav = document.createElement("nav");
    pageNav.className = "mw-cfg-pagenav";
    pageNav.setAttribute("aria-label", "Milkweed pages");
    for (const item of [
      { label: "Reconcile", href: "/transactions/retail-sync", active: false },
      { label: "Map", href: "/transactions?view=milkweed-map", active: false },
      { label: "Analytics", href: "/transactions?view=milkweed", active: false },
      { label: "Settings", href: detectedReferralsRoute || "/settings/referrals", active: true },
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

    // 1. Page Header
    const header = document.createElement("header");
    header.className = "mw-cfg-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "mw-cfg-title-group";
    titleGroup.appendChild(createMilkweedAppIconSvg(34));

    const titleTextWrap = document.createElement("div");
    const h1 = document.createElement("h1");
    h1.className = "mw-cfg-h1";
    const h1Name = document.createElement("span");
    h1Name.textContent = "Milkweed";
    h1.appendChild(h1Name);
    const manifestVer = browserAPI?.runtime?.getManifest?.()?.version || "";
    if (manifestVer) {
      const verSpan = document.createElement("span");
      verSpan.className = "mw-cfg-ver";
      verSpan.textContent = `v${manifestVer}`;
      h1.appendChild(verSpan);
    }

    titleTextWrap.appendChild(h1);
    titleGroup.appendChild(titleTextWrap);

    const headActions = document.createElement("div");
    headActions.className = "mw-cfg-header-actions";

    const retailSyncBtn = document.createElement("button");
    retailSyncBtn.type = "button";
    retailSyncBtn.className = "mw-cfg-btn mw-cfg-btn-primary";
    retailSyncBtn.textContent = "Open Reconcile →";
    retailSyncBtn.addEventListener("click", () => {
      navigateSpa("/transactions/retail-sync");
    });

    headActions.append(retailSyncBtn);
    header.append(titleGroup, headActions);
    sections.push(header);

    if (configPageState.monarchRateLimited) {
      const rateNotice = document.createElement("div");
      rateNotice.className = "mw-cfg-notice";
      rateNotice.setAttribute("role", "status");
      rateNotice.textContent = "Monarch is rate-limiting requests. Try again in a moment.";
      sections.push(rateNotice);
    } else if (configPageState.hydrated && !configPageState.monarchConnected) {
      const connNotice = document.createElement("div");
      connNotice.className = "mw-cfg-notice";
      connNotice.setAttribute("role", "status");
      connNotice.textContent = "Monarch session unavailable. Sign in to Monarch or paste a manual API token below.";
      sections.push(connNotice);
    }

    const makeSwitch = ({ id, key, checked, labelId, ariaLabel, onToggle }) => {
      const sw = document.createElement("button");
      sw.type = "button";
      if (id) sw.id = id;
      sw.className = "mw-cfg-switch";
      sw.setAttribute("role", "switch");
      if (key) sw.setAttribute("data-mw-cfg-switch", key);
      if (ariaLabel) sw.setAttribute("aria-label", ariaLabel);
      else if (labelId) sw.setAttribute("aria-labelledby", labelId);
      sw.setAttribute("aria-checked", checked ? "true" : "false");
      const thumb = document.createElement("span");
      thumb.className = "mw-cfg-switch-thumb";
      sw.appendChild(thumb);
      sw.addEventListener("click", () => {
        const next = sw.getAttribute("aria-checked") !== "true";
        sw.setAttribute("aria-checked", next ? "true" : "false");
        onToggle(next, sw);
      });
      return sw;
    };

    // 2. Retail Connectors Card
    const retailersCard = document.createElement("section");
    retailersCard.className = "mw-cfg-card";
    retailersCard.setAttribute("aria-label", "Retail Connectors");

    const rHead = document.createElement("div");
    rHead.className = "mw-cfg-card-head";
    const rTitle = document.createElement("h2");
    rTitle.className = "mw-cfg-card-title";
    rTitle.textContent = "Retail Connectors";

    const rActions = document.createElement("div");
    rActions.className = "mw-cfg-row-right";

    const allConnsList = configPageState.allConnectors || [];
    const enabledConnCount = allConnsList.filter((c) => Boolean(c.enabled)).length;
    const allChecked = allConnsList.length > 0 && enabledConnCount === allConnsList.length;
    const checkAllBtn = document.createElement("button");
    checkAllBtn.type = "button";
    checkAllBtn.className = "mw-cfg-btn mw-cfg-btn-xs";
    checkAllBtn.textContent = allChecked ? "Uncheck all" : "Check all";
    checkAllBtn.addEventListener("click", async () => {
      configPageState.permissionNeededFor = null;
      const res = await sendBackgroundBridgeMessage({
        type: "MONARCH_RS_SET_CONNECTOR_ENABLED",
        connectorId: "all",
        enabled: !allChecked,
      });
      if (res?.ok) {
        if (Array.isArray(res.allConnectors)) configPageState.allConnectors = res.allConnectors;
        if (Array.isArray(res.retailers)) configPageState.retailers = res.retailers;
        renderMilkweedConfigPageContents();
      } else if (res?.needsPermissionGrant) {
        if (Array.isArray(res.allConnectors)) configPageState.allConnectors = res.allConnectors;
        if (Array.isArray(res.retailers)) configPageState.retailers = res.retailers;
        configPageState.permissionNeededFor = {
          id: "all",
          displayName: res.displayName || "selected retailers",
        };
        renderMilkweedConfigPageContents();
      }
    });

    const recheckBtn = document.createElement("button");
    recheckBtn.type = "button";
    recheckBtn.className = "mw-cfg-btn mw-cfg-btn-xs";
    recheckBtn.disabled = configPageState.rechecking;
    recheckBtn.textContent = configPageState.rechecking ? "Checking…" : "Recheck";
    recheckBtn.addEventListener("click", () => {
      hydrateConfigPageFromBackground({ forceLiveCheck: true });
    });
    rActions.append(checkAllBtn, recheckBtn);
    rHead.append(rTitle, rActions);
    retailersCard.appendChild(rHead);

    const statusById = new Map();
    for (const r of configPageState.retailers || []) {
      if (r?.id) statusById.set(r.id, r);
    }

    for (const conn of allConnsList) {
      const live = statusById.get(conn.id) || null;
      const row = document.createElement("div");
      row.className = "mw-cfg-row";

      const left = document.createElement("div");
      left.className = "mw-cfg-row-left";

      const lblId = `mw-cfg-conn-${conn.id}-label`;
      const sw = makeSwitch({
        id: `mw-cfg-conn-${conn.id}`,
        key: `connector:${conn.id}`,
        checked: Boolean(conn.enabled),
        ariaLabel: `Enable ${conn.displayName}`,
        onToggle: async (next, switchEl) => {
          configPageState.permissionNeededFor = null;
          const res = await sendBackgroundBridgeMessage({
            type: "MONARCH_RS_SET_CONNECTOR_ENABLED",
            connectorId: conn.id,
            enabled: next,
          });
          if (res?.ok) {
            if (Array.isArray(res.allConnectors)) configPageState.allConnectors = res.allConnectors;
            if (Array.isArray(res.retailers)) configPageState.retailers = res.retailers;
            renderMilkweedConfigPageContents();
          } else if (res?.needsPermissionGrant) {
            switchEl.setAttribute("aria-checked", "false");
            configPageState.permissionNeededFor = {
              id: conn.id,
              displayName: res.displayName || conn.displayName,
            };
            renderMilkweedConfigPageContents();
          } else {
            switchEl.setAttribute("aria-checked", conn.enabled ? "true" : "false");
          }
        },
      });

      const dot = document.createElement("span");
      dot.className = `mw-cfg-dot ${!conn.enabled ? "is-off" : live?.authenticated ? "is-ok" : "is-warn"}`;
      dot.setAttribute("aria-hidden", "true");

      const toSafeHttpHref = (u) => {
        if (!u) return null;
        const s = String(u).trim();
        if (!/^https?:\/\//i.test(s)) return null;
        if (typeof URL === "function") {
          try {
            const p = new URL(s);
            return p.protocol === "https:" || p.protocol === "http:" ? p.href : null;
          } catch (_) {
            return null;
          }
        }
        return s;
      };

      const openHref = toSafeHttpHref(live?.signinUrl || conn.signinUrl || DEFAULT_CONNECTOR_SIGNIN_URLS[conn.id]);
      let nameNode;
      if (openHref) {
        nameNode = document.createElement("a");
        nameNode.id = lblId;
        nameNode.className = "mw-cfg-ext-link";
        nameNode.setAttribute("href", openHref);
        nameNode.setAttribute("target", "_blank");
        nameNode.setAttribute("rel", "noopener noreferrer");
        nameNode.setAttribute("aria-label", `Open ${conn.displayName}`);
        nameNode.textContent = conn.displayName;
      } else {
        nameNode = document.createElement("span");
        nameNode.id = lblId;
        nameNode.textContent = conn.displayName;
      }
      left.append(sw, dot, nameNode);

      const right = document.createElement("div");
      right.className = "mw-cfg-row-right";

      const txCount =
        typeof live?.lastScanCount === "number"
          ? live.lastScanCount
          : typeof conn.lastScanCount === "number"
            ? conn.lastScanCount
            : 0;
      const acctEmail = live?.email || conn.email || null;
      const friendlyIdentity =
        acctEmail ||
        (live?.userIdentifier && !/\bsession\b/i.test(String(live.userIdentifier)) ? live.userIdentifier : null);

      if (!conn.enabled) {
        const meta = document.createElement("span");
        meta.className = "mw-cfg-meta";
        meta.textContent = `Disabled · ${txCount} ${txCount === 1 ? "transaction" : "transactions"}`;
        right.appendChild(meta);
      } else if (live?.authenticated) {
        const accountLabel = friendlyIdentity || "Connected";
        const metaAcct = document.createElement("span");
        metaAcct.className = "mw-cfg-meta";
        metaAcct.textContent = accountLabel;
        right.appendChild(metaAcct);
        const metaCount = document.createElement("span");
        metaCount.className = "mw-cfg-meta";
        metaCount.textContent = `${txCount} ${txCount === 1 ? "transaction" : "transactions"}`;
        right.appendChild(metaCount);
        const logoutHref = toSafeHttpHref(live?.logoutUrl || conn.logoutUrl || DEFAULT_CONNECTOR_LOGOUT_URLS[conn.id]);
        if (logoutHref) {
          const outA = document.createElement("a");
          outA.className = "mw-cfg-ext-link mw-cfg-logout-link";
          outA.setAttribute("href", logoutHref);
          outA.setAttribute("target", "_blank");
          outA.setAttribute("rel", "noopener noreferrer");
          outA.setAttribute("aria-label", `Sign out of ${conn.displayName} (${accountLabel})`);
          outA.textContent = "Sign out ↗";
          right.appendChild(outA);
        }
      } else if (live?.needsPermission) {
        const grantRowBtn = document.createElement("button");
        grantRowBtn.type = "button";
        grantRowBtn.className = "mw-cfg-btn mw-cfg-btn-primary mw-cfg-btn-xs";
        grantRowBtn.textContent = "Allow access ↗";
        grantRowBtn.setAttribute("aria-label", `Allow browser access for ${conn.displayName}`);
        grantRowBtn.addEventListener("click", () => {
          sendBackgroundBridgeMessage({
            type: "OPEN_PERMISSIONS_HELPER",
            grant: conn.id,
          });
        });
        right.appendChild(grantRowBtn);
      } else {
        const meta = document.createElement("span");
        meta.className = "mw-cfg-meta";
        meta.textContent = `${live?.reason || "Sign in required"} · ${txCount} ${txCount === 1 ? "transaction" : "transactions"}`;
        right.appendChild(meta);
      }

      row.append(left, right);
      retailersCard.appendChild(row);
    }

    if (configPageState.permissionNeededFor) {
      const notice = document.createElement("div");
      notice.className = "mw-cfg-notice";
      const msg = document.createElement("span");
      msg.textContent = `Allow browser access for ${configPageState.permissionNeededFor.displayName}.`;
      const grantBtn = document.createElement("button");
      grantBtn.type = "button";
      grantBtn.className = "mw-cfg-btn mw-cfg-btn-primary mw-cfg-btn-xs";
      grantBtn.textContent = "Allow access ↗";
      grantBtn.addEventListener("click", () => {
        sendBackgroundBridgeMessage({
          type: "OPEN_PERMISSIONS_HELPER",
          grant: configPageState.permissionNeededFor.id || "all",
        });
      });
      notice.append(msg, grantBtn);
      retailersCard.appendChild(notice);
    }

    sections.push(retailersCard);

    // 3. Sync Defaults Card
    const syncCard = document.createElement("section");
    syncCard.className = "mw-cfg-card";
    syncCard.setAttribute("aria-label", "Sync Defaults");

    const sTitle = document.createElement("h2");
    sTitle.className = "mw-cfg-card-title";
    sTitle.textContent = "Sync Defaults";
    syncCard.appendChild(sTitle);

    const makeSelectConfigRow = (selectId, labelText, options, currentVal, onChange) => {
      const row = document.createElement("div");
      row.className = "mw-cfg-row";
      const lbl = document.createElement("label");
      lbl.setAttribute("for", selectId);
      lbl.textContent = labelText;

      const sel = document.createElement("select");
      sel.id = selectId;
      sel.className = "mw-cfg-select";
      for (const optDef of options) {
        const opt = document.createElement("option");
        opt.value = optDef.value;
        opt.textContent = optDef.label;
        if (String(optDef.value) === String(currentVal)) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.value = String(currentVal);
      sel.addEventListener("change", () => onChange(sel.value));
      row.append(lbl, sel);
      return row;
    };

    syncCard.append(
      makeSelectConfigRow(
        "mw-cfg-lookback",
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
        String(sidebarSettings.lookbackDays || 60),
        (val) => {
          const num = Number.parseInt(val, 10) || 60;
          sidebarSettings.lookbackDays = num;
          persistExtensionStoragePatch({ lookback_days: num });
        }
      ),
      makeSelectConfigRow(
        "mw-cfg-tolerance",
        "Tolerance",
        [
          { value: "0.00", label: "Exact" },
          { value: "0.01", label: "±$0.01" },
          { value: "0.05", label: "±$0.05" },
          { value: "0.25", label: "±$0.25" },
        ],
        Number(sidebarSettings.tolerance ?? 0.01).toFixed(2),
        (val) => {
          const num = Number.parseFloat(val);
          if (Number.isFinite(num)) {
            sidebarSettings.tolerance = num;
            persistExtensionStoragePatch({ tolerance: num });
          }
        }
      ),
      makeSelectConfigRow(
        "mw-cfg-tolerance-days",
        "Days",
        [
          { value: "0", label: "Same day" },
          { value: "3", label: "±3 days" },
          { value: "7", label: "±7 days" },
          { value: "14", label: "±14 days" },
          { value: "30", label: "±30 days" },
        ],
        String(sidebarSettings.toleranceDays ?? 14),
        (val) => {
          const days = Number.parseInt(val, 10);
          if (Number.isFinite(days)) {
            sidebarSettings.toleranceDays = days;
            persistExtensionStoragePatch({ tolerance_days: days });
          }
        }
      ),
      makeSelectConfigRow(
        "mw-cfg-split-mode",
        "Multi-item",
        [
          { value: "split", label: "Itemized splits" },
          { value: "single", label: "Single category" },
        ],
        String(sidebarSettings.splitMode || "split"),
        (val) => {
          sidebarSettings.splitMode = val === "single" ? "single" : "split";
          persistExtensionStoragePatch({ split_mode: sidebarSettings.splitMode });
        }
      ),
      makeSelectConfigRow(
        "mw-cfg-custom-tag",
        "Extra tag",
        (() => {
          const savedTag = String(sidebarSettings.customTag || "");
          const opts = [{ value: "", label: "None" }];
          const seen = new Set([""]);
          for (const t of configPageState.tags || []) {
            const name = String(t?.name || t?.id || "");
            if (!name || seen.has(name)) continue;
            seen.add(name);
            opts.push({ value: name, label: name });
          }
          if (savedTag && !seen.has(savedTag)) {
            opts.push({ value: savedTag, label: savedTag });
          }
          return opts;
        })(),
        String(sidebarSettings.customTag || ""),
        (val) => {
          sidebarSettings.customTag = val;
          persistExtensionStoragePatch({ custom_tag: val });
        }
      )
    );

    const autoRow = document.createElement("div");
    autoRow.className = "mw-cfg-row";
    const autoLbl = document.createElement("span");
    autoLbl.id = "mw-cfg-autosync-label";
    autoLbl.textContent = "Auto-sync exact matches";
    const autoSw = makeSwitch({
      id: "mw-cfg-autosync",
      key: "autoSyncTier1",
      checked: Boolean(sidebarSettings.autoSyncTier1),
      labelId: "mw-cfg-autosync-label",
      onToggle: (next) => {
        sidebarSettings.autoSyncTier1 = next;
        persistExtensionStoragePatch({ auto_sync_tier1: next });
      },
    });
    autoRow.append(autoLbl, autoSw);
    syncCard.appendChild(autoRow);

    if (configPageState.ignoredCount > 0) {
      const ignoredRow = document.createElement("div");
      ignoredRow.className = "mw-cfg-row";
      const ignoredLbl = document.createElement("span");
      ignoredLbl.textContent = `Ignored charges: ${configPageState.ignoredCount}`;
      ignoredRow.appendChild(ignoredLbl);
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "mw-cfg-btn mw-cfg-btn-xs";
      clearBtn.textContent = "Restore all";
      clearBtn.addEventListener("click", async () => {
        const res = await sendBackgroundBridgeMessage({ type: "MONARCH_RS_CLEAR_IGNORED_CHARGES" });
        if (res?.ok) {
          configPageState.ignoredCount = 0;
          renderMilkweedConfigPageContents();
        }
      });
      ignoredRow.appendChild(clearBtn);
      syncCard.appendChild(ignoredRow);
    }
    sections.push(syncCard);

    // 4. Monarch UI Card
    const uiCard = document.createElement("section");
    uiCard.className = "mw-cfg-card";
    uiCard.setAttribute("aria-label", "Monarch UI");

    const uTitle = document.createElement("h2");
    uTitle.className = "mw-cfg-card-title";
    uTitle.textContent = "Monarch UI";
    uiCard.appendChild(uTitle);

    const killRow = document.createElement("div");
    killRow.className = "mw-cfg-row";
    const killLbl = document.createElement("span");
    killLbl.id = "mw-cfg-kill-goldi-label";
    killLbl.textContent = "Kill Goldi (disable AI)";
    const killSw = makeSwitch({
      id: "mw-cfg-kill-goldi",
      key: "killGoldi",
      checked: Boolean(prefs.killGoldi),
      labelId: "mw-cfg-kill-goldi-label",
      onToggle: (next) => {
        saveLocalPrefs({ killGoldi: next }, { syncExtensionStorage: true });
        emitMainWorldKillGoldiSync(next);
        applyKillGoldiState();
        refreshCustomizeToggleVisuals();
        scheduleSync();
      },
    });
    killRow.append(killLbl, killSw);

    const evsRow = document.createElement("div");
    evsRow.className = "mw-cfg-row";
    const evsLbl = document.createElement("span");
    evsLbl.id = "mw-cfg-evs-label";
    evsLbl.textContent = "Earning vs Spending chart";
    const evsSw = makeSwitch({
      id: "mw-cfg-evs-chart",
      key: "enableEvsChart",
      checked: Boolean(prefs.enableEvsChart),
      labelId: "mw-cfg-evs-label",
      onToggle: (next) => {
        saveLocalPrefs({ enableEvsChart: next }, { syncExtensionStorage: true });
        refreshCustomizeToggleVisuals();
        scheduleSync();
      },
    });
    evsRow.append(evsLbl, evsSw);

    const mapPermRow = document.createElement("div");
    mapPermRow.className = "mw-cfg-row";
    const mapPermLbl = document.createElement("span");
    mapPermLbl.textContent = "Map tiles & OpenStreetMap";
    if (configPageState.hasMapPermissions) {
      const allowedMeta = document.createElement("span");
      allowedMeta.className = "mw-cfg-meta";
      allowedMeta.textContent = "Allowed";
      mapPermRow.append(mapPermLbl, allowedMeta);
    } else {
      const allowMapBtn = document.createElement("button");
      allowMapBtn.type = "button";
      allowMapBtn.id = "mw-cfg-allow-maps";
      allowMapBtn.className = "mw-cfg-btn mw-cfg-btn-xs";
      allowMapBtn.textContent = "Allow access ↗";
      allowMapBtn.addEventListener("click", () => {
        sendBackgroundBridgeMessage({ type: "OPEN_PERMISSIONS_HELPER", grant: "maps" });
      });
      mapPermRow.append(mapPermLbl, allowMapBtn);
    }

    uiCard.append(killRow, evsRow, mapPermRow);
    sections.push(uiCard);

    // 5. Diagnostics Card
    const diagCard = document.createElement("section");
    diagCard.className = "mw-cfg-card";
    diagCard.setAttribute("aria-label", "Diagnostics");

    const dHead = document.createElement("div");
    dHead.className = "mw-cfg-card-head";
    const dTitle = document.createElement("h2");
    dTitle.className = "mw-cfg-card-title";
    dTitle.textContent = "Diagnostics";

    const dActions = document.createElement("div");
    dActions.className = "mw-cfg-row-right";

    const copyDiagBtn = document.createElement("button");
    copyDiagBtn.type = "button";
    copyDiagBtn.id = "mw-cfg-copy-diag";
    copyDiagBtn.className = "mw-cfg-btn mw-cfg-btn-xs";
    copyDiagBtn.textContent = "Copy debug info";
    copyDiagBtn.addEventListener("click", async () => {
      const res = await sendBackgroundBridgeMessage({ type: "MONARCH_RS_GET_DIAGNOSTICS" });
      const text = JSON.stringify(res?.report || { ok: false }, null, 2);
      try {
        await navigator.clipboard.writeText(text);
        copyDiagBtn.textContent = "Copied!";
        setTimeout(() => {
          if (copyDiagBtn.isConnected) copyDiagBtn.textContent = "Copy debug info";
        }, 1600);
      } catch (_) {
        copyDiagBtn.textContent = "Clipboard unavailable";
        setTimeout(() => {
          if (copyDiagBtn.isConnected) copyDiagBtn.textContent = "Copy debug info";
        }, 2000);
      }
    });

    dActions.append(copyDiagBtn);
    dHead.append(dTitle, dActions);
    diagCard.appendChild(dHead);

    const tokenDetails = document.createElement("details");
    tokenDetails.className = "mw-cfg-details";
    if (configPageState.manualTokenStatus) tokenDetails.open = true;
    const tokenSummary = document.createElement("summary");
    tokenSummary.textContent = "Manual API token";
    tokenDetails.appendChild(tokenSummary);

    const tokenRow = document.createElement("div");
    tokenRow.className = "mw-cfg-token-row";
    const tokenInput = document.createElement("input");
    tokenInput.type = "password";
    tokenInput.id = "mw-cfg-manual-token";
    tokenInput.className = "mw-cfg-input";
    tokenInput.setAttribute("autocomplete", "off");
    tokenInput.setAttribute("aria-label", "Monarch API token");
    tokenInput.placeholder = configPageState.hasStoredMonarchToken ? "Saved (paste to replace)" : "Paste Monarch token";

    const saveTokenBtn = document.createElement("button");
    saveTokenBtn.type = "button";
    saveTokenBtn.id = "mw-cfg-save-token";
    saveTokenBtn.className = "mw-cfg-btn mw-cfg-btn-primary mw-cfg-btn-xs";
    saveTokenBtn.textContent = "Save";
    tokenInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !saveTokenBtn.disabled) {
        event.preventDefault();
        saveTokenBtn.click();
      }
    });
    saveTokenBtn.addEventListener("click", async () => {
      const val = String(tokenInput.value || "").trim();
      if (!val) return;
      saveTokenBtn.disabled = true;
      const res = await sendBackgroundBridgeMessage({
        type: "MONARCH_RS_SET_MANUAL_TOKEN",
        token: val,
      });
      saveTokenBtn.disabled = false;
      if (res?.ok && res.monarchConnected) {
        configPageState.hasStoredMonarchToken = true;
        configPageState.monarchConnected = true;
        configPageState.manualTokenStatus = "Token saved and connected.";
        configPageState.manualTokenError = false;
      } else {
        configPageState.hasStoredMonarchToken = Boolean(res?.hasStoredMonarchToken);
        configPageState.manualTokenStatus = res?.error || "Could not verify token.";
        configPageState.manualTokenError = true;
      }
      renderMilkweedConfigPageContents();
    });

    tokenRow.append(tokenInput, saveTokenBtn);
    if (configPageState.hasStoredMonarchToken) {
      const clearTokenBtn = document.createElement("button");
      clearTokenBtn.type = "button";
      clearTokenBtn.id = "mw-cfg-clear-token";
      clearTokenBtn.className = "mw-cfg-btn mw-cfg-btn-xs";
      clearTokenBtn.textContent = "Clear";
      clearTokenBtn.addEventListener("click", async () => {
        clearTokenBtn.disabled = true;
        const res = await sendBackgroundBridgeMessage({
          type: "MONARCH_RS_SET_MANUAL_TOKEN",
          token: "",
        });
        clearTokenBtn.disabled = false;
        configPageState.hasStoredMonarchToken = false;
        configPageState.manualTokenStatus = res?.ok ? "Manual token cleared." : res?.error || "Could not clear token.";
        configPageState.manualTokenError = !res?.ok;
        renderMilkweedConfigPageContents();
      });
      tokenRow.appendChild(clearTokenBtn);
    }
    tokenDetails.appendChild(tokenRow);

    if (configPageState.manualTokenStatus) {
      const tokenStatusEl = document.createElement("div");
      tokenStatusEl.className = `mw-cfg-token-status${configPageState.manualTokenError ? " is-err" : ""}`;
      tokenStatusEl.setAttribute("role", "status");
      tokenStatusEl.setAttribute("aria-live", "polite");
      tokenStatusEl.textContent = configPageState.manualTokenStatus;
      tokenDetails.appendChild(tokenStatusEl);
    }
    diagCard.appendChild(tokenDetails);
    sections.push(diagCard);

    const activeEl = document.activeElement;
    const restoreId = activeEl && page.contains?.(activeEl) && activeEl.id ? activeEl.id : "";
    const restoreSwitchKey =
      !restoreId && activeEl && page.contains?.(activeEl)
        ? activeEl.getAttribute?.("data-mw-cfg-switch") || ""
        : "";
    replaceChildrenSafe(page, sections);
    if (restoreId) {
      document.getElementById(restoreId)?.focus?.();
    } else if (restoreSwitchKey) {
      page.querySelector?.(`[data-mw-cfg-switch="${restoreSwitchKey}"]`)?.focus?.();
    }
  }

  const MILKWEED_TITLES = new Set(["Milkweed | Monarch", "Map | Monarch"]);
  const SAVED_TITLE_ATTR = "data-milkweed-saved-title";

  function teardownMilkweedConfigPage() {
    document.documentElement?.removeAttribute?.("data-milkweed-config-route");
    document.querySelectorAll?.(`[${HIDDEN_REFERRALS_PANE_ATTR}="1"]`)?.forEach((el) => {
      el.removeAttribute?.(HIDDEN_REFERRALS_PANE_ATTR);
    });
    const existing = document.getElementById(CONFIG_PAGE_ID);
    if (existing) {
      existing.remove?.();
      configPageState.hydrated = false;
      configPageState.permissionNeededFor = null;
    }
    const savedTitle = document.documentElement?.getAttribute?.(SAVED_TITLE_ATTR) || configPageState.savedDocTitle;
    if (savedTitle && typeof document.title === "string") {
      if (MILKWEED_TITLES.has(document.title)) {
        document.title = savedTitle;
      }
      if (!document.documentElement?.getAttribute?.("data-milkweed-map-route") &&
          !document.documentElement?.getAttribute?.("data-milkweed-hub-route")) {
        document.documentElement?.removeAttribute?.(SAVED_TITLE_ATTR);
      }
      configPageState.savedDocTitle = "";
    }
  }

  function syncMilkweedConfigPage() {
    if (!isOnMilkweedConfigRoute()) {
      teardownMilkweedConfigPage();
      return;
    }

    ensureStylesheet();
    document.documentElement?.setAttribute?.("data-milkweed-config-route", "1");

    if (typeof document.title === "string" && document.title !== "Milkweed | Monarch") {
      if (!MILKWEED_TITLES.has(document.title)) {
        configPageState.savedDocTitle = document.title;
        document.documentElement?.setAttribute?.(SAVED_TITLE_ATTR, document.title);
      } else if (!document.documentElement?.getAttribute?.(SAVED_TITLE_ATTR)) {
        configPageState.savedDocTitle = "Monarch";
        document.documentElement?.setAttribute?.(SAVED_TITLE_ATTR, "Monarch");
      }
      document.title = "Milkweed | Monarch";
    }

    const hostPane = findConfigPageHostPane();
    if (!hostPane) return;

    // Clear stale hidden flags on ancestors outside the active detail pane (e.g. if Settings sub-nav mounted asynchronously)
    document.querySelectorAll?.(`[${HIDDEN_REFERRALS_PANE_ATTR}="1"]`)?.forEach((el) => {
      if (el.parentElement !== hostPane) {
        el.removeAttribute?.(HIDDEN_REFERRALS_PANE_ATTR);
      }
    });

    // Never hide top-level body/#root children if Monarch's settings pane hasn't mounted yet
    const isUnsafeRootHost =
      hostPane === document.body || String(hostPane.id || "") === "root";
    if (!isUnsafeRootHost) {
      // Hide Monarch's native "Invite a friend, get $30" referral pane children while on the config route
      for (const child of hostPane.children || []) {
        if (!child || child.id === CONFIG_PAGE_ID || isInsideMilkweedUi(child)) continue;
        if (child.getAttribute?.(HIDDEN_REFERRALS_PANE_ATTR) !== "1") {
          child.setAttribute(HIDDEN_REFERRALS_PANE_ATTR, "1");
        }
        child.querySelectorAll?.(`[${INVITE_REPLACEMENT_ATTR}="1"]`)?.forEach((el) => el.remove?.());
        child.querySelectorAll?.(`[${HIDDEN_INVITE_ATTR}="1"]`)?.forEach((el) =>
          el.removeAttribute?.(HIDDEN_INVITE_ATTR)
        );
      }
    }

    let page = document.getElementById(CONFIG_PAGE_ID);
    const isFirstMount = !page;
    if (!page) {
      page = document.createElement("div");
      page.id = CONFIG_PAGE_ID;
      page.setAttribute("role", "region");
      page.setAttribute("aria-label", "Milkweed configuration");
      hostPane.appendChild(page);
    } else if (page.parentElement !== hostPane) {
      hostPane.appendChild(page);
    }

    if (isFirstMount) {
      renderMilkweedConfigPageContents();
    } else {
      applyConfigPageTheme(page, resolveThemePalette(hostPane));
      refreshConfigPageControls();
    }

    if (!configPageState.hydrated && !configPageState.hydrating) {
      hydrateConfigPageFromBackground();
    }
  }

  // --- Observers & Event Listeners ---

  function isInsideMilkweedUi(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(
      el.closest(`#${PULLDOWN_CARD_ID}`) ||
        el.closest(`#${EXPANDED_DIALOG_ID}`) ||
        el.closest(`#${CUSTOMIZE_GROUP_ID}`) ||
        el.closest(`#${RETAIL_SYNC_BAR_ID}`) ||
        el.closest(`#${RETAIL_SYNC_DRAWER_ID}`) ||
        el.closest(`#${HEADER_BRAND_BTN_ID}`) ||
        el.closest(`#${CONFIG_PAGE_ID}`) ||
        el.closest(`[${INVITE_REPLACEMENT_ATTR}="1"]`) ||
        el.closest(`[${ACCOUNTS_AVG_ATTR}="1"]`) ||
        el.closest(`[${RETAIL_SYNC_ROW_ATTR}="1"]`) ||
        el.closest(`[${RETAIL_SYNC_TAB_ATTR}="1"]`) ||
        el.closest("#milkweed-transaction-map-page") ||
        el.closest("#milkweed-sidebar-map-nav") ||
        el.closest('[data-milkweed-map-tab-link="1"]') ||
        el.closest("#milkweed-analytics-page") ||
        el.closest("#milkweed-sidebar-hub-nav")
    );
  }

  function observeSpendingCardDom(spendingEl) {
    if (observedSpendingEl === spendingEl && spendingCardObserver) return;
    if (spendingCardObserver) {
      spendingCardObserver.disconnect();
      spendingCardObserver = null;
    }
    observedSpendingEl = spendingEl;
    if (!spendingEl || typeof MutationObserver !== "function") return;

    const checkSpendingSync = (mutations) => {
      if (
        Array.isArray(mutations) &&
        mutations.length > 0 &&
        mutations.every((m) => isInsideMilkweedUi(m.target))
      ) {
        return;
      }
      sampleNativeSpendingOrange(spendingEl);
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
  let pendingStructuralSync = false;
  function scheduleSync({ structural = true } = {}) {
    if (structural) pendingStructuralSync = true;
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(() => {
      syncScheduled = false;
      const runStructural = pendingStructuralSync;
      pendingStructuralSync = false;
      if (!runStructural) {
        // Text-only (characterData) mutations such as hovering native chart tooltips never add/remove elements;
        // only refresh /accounts change-line averages when on /accounts.
        const path = String(window.location?.pathname || "");
        if (path === "/accounts" || path.startsWith("/accounts/")) {
          syncAccountsChangeAverages();
        }
        return;
      }
      applyKillGoldiState();
      const spendingCard = findSpendingCard();
      if (spendingCard && !document.getElementById(widget.cardId) && !prefs.selectedRange) {
        const inferred = inferRangeFromSpendingDom(spendingCard) || detectInitialSpendingRange();
        lastObservedSpendingRange = inferred;
        widget.selectedRange = inferred;
      }
      syncDashboardCardsMounted();
      syncCustomizeDashboardModal();
      syncAccountsChangeAverages();
      syncHeaderMilkweedBrandIcon();
      syncMilkweedConfigPage();
      syncInviteReplacements();
    });
  }

  window.addEventListener("milkweed:retail-orders", (e) => {
    if (Array.isArray(e?.detail)) {
      observedRetailOrders = e.detail;
      scheduleSync();
    }
  });

  window.addEventListener("milkweed:reconciled-orders-change", (e) => {
    const incoming = e?.detail?.reconciledOrders;
    if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
      reconciledOrdersLedger = incoming;
      scheduleSync();
    }
  });

  window.addEventListener("milkweed:accounts-span", (e) => {
    if (e?.detail && typeof e.detail === "object") {
      lastAccountsSpan = e.detail;
      scheduleSync();
    }
  });

  window.addEventListener("milkweed:rate-limit", (e) => {
    const ms = Number(e?.detail?.retryAfterMs || 0);
    if (ms > 0) recordSharedCooldownMs(ms);
  });

  window.addEventListener("milkweed:spending-range", (e) => {
    const nextRange = typeof e?.detail === "string" ? e.detail : null;
    const source = document.documentElement?.getAttribute?.("data-milkweed-spending-range-source") || "mutation";
    if (nextRange && COMPARE_OPTIONS.includes(nextRange)) {
      if (source === "mutation" || !prefs.selectedRange) {
        syncWidgetToSpendingRange(nextRange);
      }
    }
  });

  window.addEventListener("milkweed:kill-goldi-change", (e) => {
    const nextVal = Boolean(e?.detail?.killGoldi);
    if (nextVal !== Boolean(prefs.killGoldi)) {
      saveLocalPrefs({ killGoldi: nextVal }, { syncExtensionStorage: false });
      applyKillGoldiState();
      refreshCustomizeToggleVisuals();
      scheduleSync();
    }
  });

  window.addEventListener("focus", () => {
    refreshExtensionStoragePrefs();
  });

  window.addEventListener("pageshow", () => {
    refreshExtensionStoragePrefs();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && document.visibilityState !== "hidden") {
      refreshExtensionStoragePrefs();
    }
  });

  window.addEventListener("milkweed:location-change", () => {
    lastAccountsSpan = null;
    scheduleSync();
  });

  window.addEventListener("popstate", () => {
    lastAccountsSpan = null;
    scheduleSync();
  });

  document.addEventListener("click", (e) => {
    if (!widget.modeMenuOpen && !widget.compareMenuOpen) return;
    const host = widget.openMenuHost || document.getElementById(widget.cardId);
    const titleGroup = host?.querySelector(".mw-earn-title-group");
    const actions = host?.querySelector(".mw-earn-actions");
    const insideMode = widget.modeMenuOpen && titleGroup?.contains(e.target);
    const insideCompare = widget.compareMenuOpen && actions?.contains(e.target);
    if (!insideMode && !insideCompare) {
      closeMenus();
    }
  });

  document.addEventListener("focusin", (e) => {
    if (!widget.modeMenuOpen && !widget.compareMenuOpen) return;
    const host = widget.openMenuHost || document.getElementById(widget.cardId);
    if (!host) return;
    if (
      !e.target ||
      e.target === host ||
      e.target === document.body ||
      e.target === document.documentElement
    ) {
      return;
    }
    const titleGroup = host.querySelector(".mw-earn-title-group");
    const actions = host.querySelector(".mw-earn-actions");
    if (widget.modeMenuOpen && !titleGroup?.contains(e.target)) {
      closeMenus();
    }
    if (widget.compareMenuOpen && !actions?.contains(e.target)) {
      closeMenus();
    }
  });

  document.addEventListener("scroll", syncOpenMenusOnScroll, { capture: true, passive: true });

  window.addEventListener("resize", () => {
    const dialog = document.getElementById(EXPANDED_DIALOG_ID);
    if (widget.isExpanded && dialog && dialog.open) {
      positionExpandedDialogToDashboard(dialog);
      renderChartSurface(dialog, { isExpanded: true });
    }
    const host = widget.openMenuHost || document.getElementById(widget.cardId);
    if (!host) return;
    if (widget.modeMenuOpen) {
      const btn = host.querySelector(".mw-mode-pulldown-btn");
      const menu = host.querySelector(".mw-mode-menu-popover");
      if (btn && menu && isMenuPopoverOpen(menu)) positionMenuViewportAware(btn, menu, "start");
    }
    if (widget.compareMenuOpen) {
      const btn = host.querySelector(".mw-earn-menu-btn");
      const menu = host.querySelector(".mw-compare-menu-popover");
      if (btn && menu && isMenuPopoverOpen(menu)) positionMenuViewportAware(btn, menu, "end");
    }
  });

  if (typeof MutationObserver === "function") {
    const isMilkweedOnlyMutation = (m) => {
      if (isInsideMilkweedUi(m.target)) return true;
      if (m.type === "childList") {
        const added = Array.from(m.addedNodes || []);
        const removed = Array.from(m.removedNodes || []);
        if (added.length + removed.length > 0) {
          return [...added, ...removed].every((n) => isInsideMilkweedUi(n));
        }
      }
      return false;
    };
    const docObserver = new MutationObserver((mutations) => {
      if (mutations.length > 0 && mutations.every(isMilkweedOnlyMutation)) {
        return;
      }
      const hasChildList = mutations.some((m) => m.type === "childList");
      scheduleSync({ structural: hasChildList });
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
            const source =
              document.documentElement.getAttribute("data-milkweed-spending-range-source") || "mutation";
            if (
              attrVal &&
              COMPARE_OPTIONS.includes(attrVal) &&
              attrVal !== lastObservedSpendingRange &&
              (source === "mutation" || !prefs.selectedRange)
            ) {
              syncWidgetToSpendingRange(attrVal);
            }
          } else if (m.attributeName === "data-theme" || m.attributeName === "class") {
            if (document.getElementById(widget.cardId)) {
              renderWidgetChartBody();
            }
            scheduleSync();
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
