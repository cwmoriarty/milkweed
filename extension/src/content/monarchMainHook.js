/**
 * MAIN-world early page hook for app.monarch.com / app.monarchmoney.com.
 *
 * 1. Extends Monarch's Accounts page timeframe selector with:
 *      - "2 years" (2Y)
 *      - "3 years" (3Y)
 *      - "5 years" (5Y)
 *      - "10 years" (10Y)
 *    so Monarch's native React Net Worth / Performance / Account Detail charts,
 *    balance deltas, and account sparklines query and render those ranges natively.
 * 2. Persists custom 2Y/3Y/5Y/10Y selections locally when GraphQL date-range
 *    preference queries/mutations run, avoiding backend enum rejection.
 * 3. Broadcasts SPA route changes and Dashboard "Spending" comparison range updates
 *    to Milkweed's isolated content script so the "Earning" graph stays in sync.
 */

(function initMilkweedMonarchMainHook() {
  if (window.__milkweedMonarchMainHookInstalled) return;
  window.__milkweedMonarchMainHookInstalled = true;

  const STORAGE_KEY_ACCOUNTS_RANGE = "milkweed_accounts_date_range";
  const STORAGE_KEY_PROFILE_ID = "milkweed_monarch_profile_id";
  const STORAGE_KEY_COOLDOWN_UNTIL = "milkweed_monarch_cooldown_until";
  const CUSTOM_RANGE_SET = new Set(["2Y", "3Y", "5Y", "10Y"]);
  const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  let timeframeModulePatched = false;

  const EXTENDED_PRESETS = [
    { display: "2Y", longDisplay: "2 years", longDisplaySingular: "2 year", breakdownDisplay: "Past 2 Years", years: 2 },
    { display: "3Y", longDisplay: "3 years", longDisplaySingular: "3 year", breakdownDisplay: "Past 3 Years", years: 3 },
    { display: "5Y", longDisplay: "5 years", longDisplaySingular: "5 year", breakdownDisplay: "Past 5 Years", years: 5 },
    { display: "10Y", longDisplay: "10 years", longDisplaySingular: "10 year", breakdownDisplay: "Past 10 Years", years: 10 },
  ];

  // Tracks active multi-year X-axis tick ISO dates on /accounts so Monarch's short
  // formatter ("MMM d") renders "MMM 'yy" cleanly on 2Y / 3Y / 5Y / 10Y charts.
  const multiYearTickDates = new Set();

  function isOnAccountsRoute() {
    const path = String(window.location?.pathname || "");
    return path === "/accounts" || path.startsWith("/accounts/");
  }

  function hasSavedCustomAccountsRange() {
    try {
      const saved = window.localStorage?.getItem?.(STORAGE_KEY_ACCOUNTS_RANGE);
      return Boolean(saved && CUSTOM_RANGE_SET.has(saved));
    } catch (_) {
      return false;
    }
  }

  function shouldExposeExtendedPresets() {
    return isOnAccountsRoute() || hasSavedCustomAccountsRange();
  }

  function formatMonthYearShort(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || "").trim());
    if (!m) return String(isoDate || "");
    const year = m[1];
    const monthIdx = Number(m[2]) - 1;
    if (monthIdx < 0 || monthIdx > 11) return String(isoDate || "");
    return `${SHORT_MONTHS[monthIdx]} '${year.slice(-2)}`;
  }

  function parseIsoEpochDays(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || "").trim());
    if (!m) return NaN;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000;
  }

  function injectExtendedPresets(baseList, isBreakdown) {
    if (!Array.isArray(baseList)) return baseList;
    const seen = new Set(baseList.map((item) => item && item.display));
    const extras = EXTENDED_PRESETS.filter((p) => !seen.has(p.display)).map((p) =>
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
    if (extras.length === 0) return baseList;
    const allIdx = baseList.findIndex((item) => item && item.display === "ALL");
    if (allIdx === -1) return baseList.concat(extras);
    return baseList.slice(0, allIdx).concat(extras, baseList.slice(allIdx));
  }

  function wrapTimeframePresetsModule(origFactory) {
    timeframeModulePatched = true;
    if (origFactory.__milkweedWrapped) return origFactory;
    const wrapped = function milkweedTimeframeModule(module, exports, wpRequire) {
      timeframeModulePatched = true;
      const proxyRequire = function (id) {
        return wpRequire(id);
      };
      Object.keys(wpRequire).forEach((k) => {
        proxyRequire[k] = wpRequire[k];
      });

      proxyRequire.d = function patchedDefineExports(targetExports, definition) {
        const patchedDef = {};
        Object.keys(definition).forEach((exportKey) => {
          const getter = definition[exportKey];
          patchedDef[exportKey] = function () {
            const val = getter();
            if (typeof val !== "function") return val;
            if (val.__milkweedExportWrapped) return val.__milkweedExportWrapped;

            const fnSrc = Function.prototype.toString.call(val);

            // 1. Mode-aware presets getter: u(chartType) -> breakdown vs performance
            if (/['"]breakdown['"]/.test(fnSrc) && /Past Year/i.test(fnSrc)) {
              const wrappedSF = function (chartType) {
                const base = val.apply(this, arguments);
                if (!shouldExposeExtendedPresets()) return base;
                return injectExtendedPresets(base, chartType === "breakdown");
              };
              val.__milkweedExportWrapped = wrappedSF;
              return wrappedSF;
            }

            // 2. Performance presets list getter: c() -> [{ display: "1M", ... }]
            if (
              val.length === 0 &&
              (/['"]1M['"]/.test(fnSrc) || /1 month/i.test(fnSrc)) &&
              !/['"]breakdown['"]/.test(fnSrc)
            ) {
              const wrappedFD = function () {
                const base = val.apply(this, arguments);
                return shouldExposeExtendedPresets() ? injectExtendedPresets(base, false) : base;
              };
              val.__milkweedExportWrapped = wrappedFD;
              return wrappedFD;
            }

            // 3. Available time-period filter: p(presets)(snapshots) on Account Detail page
            if (/['"]ALL['"]/.test(fnSrc) && fnSrc.includes(".filter(")) {
              const wrappedKR = function (presets) {
                const inner = val.apply(this, arguments);
                if (typeof inner !== "function") return inner;
                return function (snapshots) {
                  const filtered = inner.apply(this, arguments);
                  if (!shouldExposeExtendedPresets() || !Array.isArray(snapshots) || snapshots.length === 0) {
                    return filtered;
                  }
                  if (!Array.isArray(presets) || !Array.isArray(filtered)) return filtered;
                  const present = new Set(filtered.map((item) => item && item.display));
                  const missingCustom = presets.filter(
                    (item) => item && CUSTOM_RANGE_SET.has(item.display) && !present.has(item.display)
                  );
                  if (missingCustom.length === 0) return filtered;
                  const allIdx = filtered.findIndex((item) => item && item.display === "ALL");
                  if (allIdx === -1) return filtered.concat(missingCustom);
                  return filtered.slice(0, allIdx).concat(missingCustom, filtered.slice(allIdx));
                };
              };
              val.__milkweedExportWrapped = wrappedKR;
              return wrappedKR;
            }

            return val;
          };
        });
        return wpRequire.d(targetExports, patchedDef);
      };

      return origFactory.call(this, module, exports, proxyRequire);
    };
    wrapped.__milkweedWrapped = true;
    return wrapped;
  }

  function extractPointNumericValue(pt) {
    if (!pt || typeof pt !== "object") return null;
    for (const k of ["balance", "netWorth", "value", "total", "y"]) {
      const v = Number(pt[k]);
      if (Number.isFinite(v)) return v;
    }
    return null;
  }

  function emitAccountsSpan(data) {
    if (!Array.isArray(data) || data.length < 2) return;
    const first = data[0];
    const last = data[data.length - 1];
    const firstDate = String(first?.date || "");
    const lastDate = String(last?.date || "");
    const firstDays = parseIsoEpochDays(firstDate);
    const lastDays = parseIsoEpochDays(lastDate);
    if (!Number.isFinite(firstDays) || !Number.isFinite(lastDays)) return;
    const spanDays = Math.round(lastDays - firstDays);
    const firstVal = extractPointNumericValue(first);
    const lastVal = extractPointNumericValue(last);
    const delta =
      firstVal !== null && lastVal !== null ? Math.round((lastVal - firstVal) * 100) / 100 : null;
    const detail = { firstDate, lastDate, spanDays, delta };
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute("data-milkweed-accounts-span", JSON.stringify(detail));
      }
      window.dispatchEvent(new CustomEvent("milkweed:accounts-span", { detail }));
    } catch (_) {}
  }

  function wrapChartTicksModule(origFactory) {
    if (origFactory.__milkweedWrapped) return origFactory;
    const wrapped = function milkweedChartTicksModule(module, exports, wpRequire) {
      const proxyRequire = function (id) {
        return wpRequire(id);
      };
      Object.keys(wpRequire).forEach((k) => {
        proxyRequire[k] = wpRequire[k];
      });

      proxyRequire.d = function (targetExports, definition) {
        const patchedDef = {};
        Object.keys(definition).forEach((exportKey) => {
          const getter = definition[exportKey];
          patchedDef[exportKey] = function () {
            const val = getter();
            if (typeof val !== "function") return val;
            if (val.__milkweedExportWrapped) return val.__milkweedExportWrapped;
            const fnSrc = Function.prototype.toString.call(val);
            if (fnSrc.includes("preserveStart")) {
              const wrappedBb = function (data, key, formatter) {
                if (isOnAccountsRoute() && key === "date" && Array.isArray(data) && data.length >= 2) {
                  emitAccountsSpan(data);
                  const firstDays = parseIsoEpochDays(data[0]?.date);
                  const lastDays = parseIsoEpochDays(data[data.length - 1]?.date);
                  if (Number.isFinite(firstDays) && Number.isFinite(lastDays) && lastDays - firstDays > 370) {
                    const res = val.call(this, data, key, formatMonthYearShort);
                    multiYearTickDates.clear();
                    if (res && Array.isArray(res.ticks)) {
                      res.ticks.forEach((t) => multiYearTickDates.add(String(t)));
                    }
                    return Object.assign({}, res, { tickFormatter: formatMonthYearShort });
                  }
                }
                return val.apply(this, arguments);
              };
              val.__milkweedExportWrapped = wrappedBb;
              return wrappedBb;
            }
            return val;
          };
        });
        return wpRequire.d(targetExports, patchedDef);
      };

      return origFactory.call(this, module, exports, proxyRequire);
    };
    wrapped.__milkweedWrapped = true;
    return wrapped;
  }

  function wrapDateFormatModule(origFactory) {
    if (origFactory.__milkweedWrapped) return origFactory;
    const wrapped = function milkweedDateFormatModule(module, exports, wpRequire) {
      const proxyRequire = function (id) {
        return wpRequire(id);
      };
      Object.keys(wpRequire).forEach((k) => {
        proxyRequire[k] = wpRequire[k];
      });

      proxyRequire.d = function (targetExports, definition) {
        const patchedDef = {};
        Object.keys(definition).forEach((exportKey) => {
          const getter = definition[exportKey];
          patchedDef[exportKey] = function () {
            const val = getter();
            if (typeof val !== "function") return val;
            if (val.__milkweedExportWrapped) return val.__milkweedExportWrapped;
            const fnSrc = Function.prototype.toString.call(val);
            if (/['"]MMM d['"]/.test(fnSrc) && !/['"]MMM d, yyyy['"]/.test(fnSrc)) {
              const wrappedSR = function (isoDate) {
                if (isOnAccountsRoute() && multiYearTickDates.has(String(isoDate))) {
                  return formatMonthYearShort(isoDate);
                }
                return val.apply(this, arguments);
              };
              val.__milkweedExportWrapped = wrappedSR;
              return wrappedSR;
            }
            return val;
          };
        });
        return wpRequire.d(targetExports, patchedDef);
      };

      return origFactory.call(this, module, exports, proxyRequire);
    };
    wrapped.__milkweedWrapped = true;
    return wrapped;
  }

  function patchModuleTable(modulesObj) {
    if (!modulesObj || typeof modulesObj !== "object") return;
    const ids = Object.keys(modulesObj);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const factory = modulesObj[id];
      if (typeof factory !== "function" || factory.__milkweedWrapped) continue;
      let src = "";
      try {
        src = Function.prototype.toString.call(factory);
      } catch (_) {
        continue;
      }
      if (
        src.includes("longDisplay") &&
        /['"]1M['"]/.test(src) &&
        /['"]1Y['"]/.test(src) &&
        /['"]ALL['"]/.test(src)
      ) {
        modulesObj[id] = wrapTimeframePresetsModule(factory);
      } else if (/['"]preserveStart['"]/.test(src)) {
        modulesObj[id] = wrapChartTicksModule(factory);
      } else if (/['"]MMM d['"]/.test(src) && /['"]MMMM d, yyyy['"]/.test(src)) {
        modulesObj[id] = wrapDateFormatModule(factory);
      }
    }
  }

  function installWebpackHook() {
    const existing = window.webpackChunkweb;
    if (Array.isArray(existing)) {
      for (let i = 0; i < existing.length; i++) {
        const entry = existing[i];
        if (Array.isArray(entry) && entry[1]) patchModuleTable(entry[1]);
      }
    }

    const chunkArr = Array.isArray(existing) ? existing : [];
    let underlyingPush = chunkArr.push.bind(chunkArr);

    function createInterceptedPush(targetPush) {
      return function milkweedWebpackPush(chunk) {
        try {
          if (Array.isArray(chunk) && chunk[1] && typeof chunk[1] === "object") {
            patchModuleTable(chunk[1]);
          }
        } catch (_) {
          // Never block Monarch chunk loading
        }
        return targetPush.apply(this, arguments);
      };
    }

    let activePush = createInterceptedPush(underlyingPush);

    try {
      Object.defineProperty(chunkArr, "push", {
        configurable: true,
        enumerable: false,
        get() {
          return activePush;
        },
        set(newPushFn) {
          if (typeof newPushFn === "function") {
            underlyingPush = newPushFn;
            activePush = createInterceptedPush(newPushFn);
          }
        },
      });
      window.webpackChunkweb = chunkArr;
    } catch (_) {
      // Fallback if defineProperty on array is restricted
    }

    // If webpack runtime already initialized before this script ran, probe `wpRequire.m` too.
    if (Array.isArray(existing) && existing.push !== Array.prototype.push) {
      try {
        chunkArr.push([
          ["milkweed_init_probe"],
          {},
          function (wpRequire) {
            if (wpRequire && wpRequire.m) {
              patchModuleTable(wpRequire.m);
            }
          },
        ]);
      } catch (_) {}
    }
  }

  function safeGetStorage(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function safeSetStorage(key, value) {
    try {
      if (value === null || value === undefined) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, String(value));
      }
    } catch (_) {}
  }

  function emitSpendingRange(range) {
    if (typeof range !== "string" || !range) return;
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute("data-milkweed-spending-range", range);
      }
      window.dispatchEvent(
        new CustomEvent("milkweed:spending-range", {
          detail: range,
        })
      );
    } catch (_) {}
  }

  function inspectDashboardConfigObject(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    const filter = cfg?.web?.widgets?.cash_flow?.filter;
    if (typeof filter === "string" && filter) {
      emitSpendingRange(filter);
    }
  }

  function isSingleReadOnlyQueryOperation(op) {
    if (!op || typeof op !== "object" || typeof op.query !== "string") return false;
    const stripped = op.query.replace(/^(?:\s*#[^\n]*\n|\s)+/, "");
    if (!stripped) return false;
    if (/^(?:mutation|subscription)\b/i.test(stripped)) return false;
    return /^(?:query\b|\{)/i.test(stripped);
  }

  function isReadOnlyGraphqlPayload(parsedBody, input, init) {
    if (!parsedBody) return false;
    // Only retry when request body is replayable (string init.body, not a consumed Request stream)
    if (!init || typeof init.body !== "string") {
      if (typeof input !== "string" && input?.bodyUsed) return false;
    }
    if (Array.isArray(parsedBody)) {
      return parsedBody.length > 0 && parsedBody.every(isSingleReadOnlyQueryOperation);
    }
    return isSingleReadOnlyQueryOperation(parsedBody);
  }

  function compute429RetryDelayMs(resp, attemptIndex) {
    const baseMs =
      typeof window.__milkweedRetryBaseMs === "number" && window.__milkweedRetryBaseMs >= 0
        ? window.__milkweedRetryBaseMs
        : 1600;
    const fallbackMs = attemptIndex === 0 ? baseMs : Math.round(baseMs * 1.9);
    try {
      const headerVal = resp?.headers?.get?.("retry-after");
      if (headerVal != null && headerVal !== "") {
        const numericSec = Number(headerVal);
        if (Number.isFinite(numericSec) && numericSec > 0) {
          return Math.min(Math.max(Math.round(numericSec * 1000), baseMs), 6000);
        }
      }
    } catch (_) {}
    return fallbackMs;
  }

  function broadcastRateLimitCooldown(pauseMs) {
    if (!(pauseMs > 0)) return;
    const until = Date.now() + pauseMs;
    safeSetStorage(STORAGE_KEY_COOLDOWN_UNTIL, until);
    try {
      window.dispatchEvent(
        new CustomEvent("milkweed:rate-limit", {
          detail: { retryAfterMs: pauseMs, cooldownUntil: until },
        })
      );
    } catch (_) {}
  }

  function installFetchHook() {
    const origFetch = window.fetch;
    if (typeof origFetch !== "function") return;

    window.fetch = async function milkweedFetchInterceptor(input, init) {
      let url = "";
      try {
        url = typeof input === "string" ? input : input?.url || "";
      } catch (_) {}

      const isMonarchGraphql =
        url.includes("/graphql") &&
        (url.includes("monarch.com") || url.includes("monarchmoney.com") || url.startsWith("/"));

      let parsedBody = null;
      if (
        isMonarchGraphql &&
        init &&
        typeof init.body === "string" &&
        (init.body.startsWith("{") || init.body.startsWith("["))
      ) {
        try {
          parsedBody = JSON.parse(init.body);
        } catch (_) {
          parsedBody = null;
        }
      }

      const opName = !Array.isArray(parsedBody) ? parsedBody?.operationName || "" : "";

      // 1. Intercept UpdateDashboardConfig so Earning syncs immediately when user switches Spending's Compare dropdown
      if (
        parsedBody &&
        !Array.isArray(parsedBody) &&
        (opName.includes("UpdateDashboardConfig") || String(parsedBody.query || "").includes("updateDashboardConfig"))
      ) {
        try {
          const rawInput = parsedBody?.variables?.input;
          const cfg = typeof rawInput === "string" ? JSON.parse(rawInput) : rawInput;
          inspectDashboardConfigObject(cfg);
        } catch (_) {}
      }

      // 2. Intercept Common_UpdateNetWorthChartDateRangePreference for custom 2Y/3Y/5Y/10Y presets
      if (
        parsedBody &&
        !Array.isArray(parsedBody) &&
        (opName === "Common_UpdateNetWorthChartDateRangePreference" ||
          String(parsedBody.query || "").includes("updateNetWorthChartDateRangePreference"))
      ) {
        const picked = parsedBody?.variables?.dateRange;
        if (typeof picked === "string") {
          if (CUSTOM_RANGE_SET.has(picked)) {
            safeSetStorage(STORAGE_KEY_ACCOUNTS_RANGE, picked);
            const profileId = safeGetStorage(STORAGE_KEY_PROFILE_ID) || "milkweed-user-profile";
            const syntheticPayload = {
              data: {
                updateNetWorthChartDateRangePreference: {
                  __typename: "UpdateNetWorthChartDateRangePreference",
                  userProfile: {
                    __typename: "UserProfile",
                    id: profileId,
                    netWorthChartDateRange: picked,
                  },
                  errors: null,
                },
              },
            };
            return new Response(JSON.stringify(syntheticPayload), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          } else {
            // User picked one of Monarch's native 6 ranges; clear custom override
            safeSetStorage(STORAGE_KEY_ACCOUNTS_RANGE, null);
          }
        }
      }

      let response = await origFetch.apply(this, arguments);

      if (isMonarchGraphql && response && response.status === 429) {
        const initialPauseMs = compute429RetryDelayMs(response, 0);
        broadcastRateLimitCooldown(initialPauseMs);

        // Transparently retry read-only GraphQL queries (NEVER mutations) up to 2 times
        // so Monarch's Apollo Client never drops the page into "Oops! Something went wrong."
        if (isReadOnlyGraphqlPayload(parsedBody, input, init)) {
          for (let retryIdx = 0; retryIdx < 2 && response?.status === 429; retryIdx++) {
            const waitMs = compute429RetryDelayMs(response, retryIdx);
            broadcastRateLimitCooldown(waitMs);
            await new Promise((r) => setTimeout(r, waitMs));
            response = await origFetch.apply(this, arguments);
          }
        }
      }

      if (!isMonarchGraphql || !parsedBody || Array.isArray(parsedBody)) {
        return response;
      }

      // 3. Observe Common_GetDashboardConfig to sync Earning initial range
      if (opName === "Common_GetDashboardConfig" || String(parsedBody.query || "").includes("dashboardConfig")) {
        try {
          response
            .clone()
            .json()
            .then((json) => {
              const rawCfg = json?.data?.myHousehold?.preferences?.dashboardConfig;
              const cfg = typeof rawCfg === "string" ? JSON.parse(rawCfg) : rawCfg;
              inspectDashboardConfigObject(cfg);
            })
            .catch(() => {});
        } catch (_) {}
      }

      // 4. Rehydrate Common_GetNetWorthChartDateRangePreference ONLY when timeframe presets module is patched
      if (
        opName === "Common_GetNetWorthChartDateRangePreference" ||
        String(parsedBody.query || "").includes("netWorthChartDateRange")
      ) {
        const savedCustom = safeGetStorage(STORAGE_KEY_ACCOUNTS_RANGE);
        try {
          const cloned = response.clone();
          const json = await cloned.json();
          const profileId = json?.data?.me?.profile?.id;
          if (profileId) {
            safeSetStorage(STORAGE_KEY_PROFILE_ID, profileId);
          }
          if (
            timeframeModulePatched &&
            savedCustom &&
            CUSTOM_RANGE_SET.has(savedCustom) &&
            json?.data?.me?.profile
          ) {
            json.data.me.profile.netWorthChartDateRange = savedCustom;
            return new Response(JSON.stringify(json), {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
          }
        } catch (_) {
          return response;
        }
      }

      return response;
    };
  }

  function installHistoryLocationHook() {
    const notifyLocation = () => {
      try {
        window.dispatchEvent(
          new CustomEvent("milkweed:location-change", {
            detail: String(window.location.pathname || ""),
          })
        );
      } catch (_) {}
    };

    const origPushState = window.history?.pushState;
    const origReplaceState = window.history?.replaceState;
    if (typeof origPushState === "function") {
      window.history.pushState = function () {
        const res = origPushState.apply(this, arguments);
        notifyLocation();
        return res;
      };
    }
    if (typeof origReplaceState === "function") {
      window.history.replaceState = function () {
        const res = origReplaceState.apply(this, arguments);
        notifyLocation();
        return res;
      };
    }
    window.addEventListener("popstate", notifyLocation);
  }

  installWebpackHook();
  installFetchHook();
  installHistoryLocationHook();
})();
