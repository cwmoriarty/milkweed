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
  const STORAGE_KEY_KILL_GOLDI = "milkweed_kill_goldi";
  const STORAGE_KEY_RECONCILED_ORDERS = "milkweed_reconciled_orders";
  const observedRetailOrdersById = new Map();
  const CUSTOM_RANGE_SET = new Set(["2Y", "3Y", "5Y", "10Y"]);
  const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const AI_SPLIT_FLAG_RE =
    /^(?:feat-monarch-agent|feat-agentic|ai-assistant)|(?:goldi|ai[-_]?assistant|monarch[-_]?agent|ai[-_]?features)/i;
  const AI_GQL_BOOLEAN_KEYS = new Set([
    "aiAssistantOptedIn",
    "isAiFeaturesEnabled",
    "aiFeaturesEnabled",
    "hasAiAssistantAccess",
    "isMonarchAgentEnabled",
  ]);
  let timeframeModulePatched = false;

  function isAiSplitFlagName(name) {
    return typeof name === "string" && AI_SPLIT_FLAG_RE.test(name);
  }

  function isKillGoldiActive() {
    try {
      if (document.documentElement?.getAttribute?.("data-milkweed-kill-goldi") === "1") {
        return true;
      }
      const direct = window.localStorage?.getItem?.(STORAGE_KEY_KILL_GOLDI);
      if (direct === "1") return true;
      if (direct === "0") return false;
      const rawPrefs = window.localStorage?.getItem?.("milkweed_monarch_prefs");
      if (rawPrefs) {
        const parsed = JSON.parse(rawPrefs);
        if (parsed && typeof parsed.killGoldi === "boolean") return parsed.killGoldi;
      }
    } catch (_) {}
    return false;
  }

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
    const detail = {
      firstDate,
      lastDate,
      spanDays,
      delta,
      pathname: String(window.location?.pathname || ""),
    };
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
                  multiYearTickDates.clear();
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

  function wrapSplitFlagsModule(origFactory) {
    if (origFactory.__milkweedWrapped) return origFactory;
    const wrapped = function milkweedSplitFlagsModule(module, exports, wpRequire) {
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
            const wrappedFn = function () {
              const res = val.apply(this, arguments);
              if (!isKillGoldiActive()) return res;
              const firstArg = arguments[0];
              if (typeof firstArg === "string" && isAiSplitFlagName(firstArg)) {
                if (typeof res === "boolean") return false;
                if (typeof res === "string") return "off";
                if (res && typeof res === "object" && !Array.isArray(res)) {
                  return Object.assign({}, res, { isOn: false, isEnabled: false, treatment: "off" });
                }
              } else if (Array.isArray(firstArg) && res && typeof res === "object" && !Array.isArray(res)) {
                const hasAi = firstArg.some(isAiSplitFlagName);
                if (!hasAi) return res;
                const next = Object.assign({}, res);
                if (res.flags && typeof res.flags === "object") {
                  next.flags = Object.assign({}, res.flags);
                  firstArg.forEach((k) => {
                    if (isAiSplitFlagName(k)) next.flags[k] = false;
                  });
                }
                if (res.rawFlags && typeof res.rawFlags === "object") {
                  next.rawFlags = Object.assign({}, res.rawFlags);
                  firstArg.forEach((k) => {
                    if (isAiSplitFlagName(k)) next.rawFlags[k] = false;
                  });
                }
                if (res.treatments && typeof res.treatments === "object") {
                  next.treatments = Object.assign({}, res.treatments);
                  firstArg.forEach((k) => {
                    if (isAiSplitFlagName(k)) next.treatments[k] = "off";
                  });
                }
                return next;
              }
              return res;
            };
            val.__milkweedExportWrapped = wrappedFn;
            return wrappedFn;
          };
        });
        return wpRequire.d(targetExports, patchedDef);
      };

      return origFactory.call(this, module, exports, proxyRequire);
    };
    wrapped.__milkweedWrapped = true;
    return wrapped;
  }

  function wrapAiHooksModule(origFactory) {
    if (origFactory.__milkweedWrapped) return origFactory;
    const wrapped = function milkweedAiHooksModule(module, exports, wpRequire) {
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
            let fnSrc = "";
            try {
              fnSrc = Function.prototype.toString.call(val);
            } catch (_) {}
            if (
              !fnSrc ||
              fnSrc.includes("createElement") ||
              !/(?:isAiFeaturesEnabled|shouldShowOptInModal|aiAssistantOptedIn|isMonarchAgentEnabled|feat-monarch-agent-|feat-agentic-shell|ai-assistant-)/.test(
                fnSrc
              )
            ) {
              return val;
            }
            const isAgentFlagWrapper = /(?:feat-monarch-agent-|feat-agentic-shell|ai-assistant-)/.test(fnSrc);
            const wrappedHook = function () {
              const res = val.apply(this, arguments);
              if (!isKillGoldiActive()) return res;
              if (typeof res === "boolean" && isAgentFlagWrapper) {
                return false;
              }
              if (res && typeof res === "object" && !Array.isArray(res) && !res.$$typeof) {
                const next = Object.assign({}, res);
                let changed = false;
                if ("isAiFeaturesEnabled" in next) {
                  next.isAiFeaturesEnabled = false;
                  changed = true;
                }
                if ("shouldShowOptInModal" in next) {
                  next.shouldShowOptInModal = false;
                  changed = true;
                }
                if ("aiAssistantOptedIn" in next) {
                  next.aiAssistantOptedIn = false;
                  changed = true;
                }
                if ("isMonarchAgentEnabled" in next) {
                  next.isMonarchAgentEnabled = false;
                  changed = true;
                }
                if (isAgentFlagWrapper) {
                  if ("isOn" in next) {
                    next.isOn = false;
                    changed = true;
                  }
                  if ("isSplitOn" in next) {
                    next.isSplitOn = false;
                    changed = true;
                  }
                  if ("isEnabled" in next) {
                    next.isEnabled = false;
                    changed = true;
                  }
                }
                return changed ? next : res;
              }
              return res;
            };
            val.__milkweedExportWrapped = wrappedHook;
            return wrappedHook;
          };
        });
        return wpRequire.d(targetExports, patchedDef);
      };

      return origFactory.call(this, module, exports, proxyRequire);
    };
    wrapped.__milkweedWrapped = true;
    return wrapped;
  }

  function wrapRetailSyncPreviewModule(origFactory) {
    if (origFactory.__milkweedWrapped) return origFactory;
    const wrapped = function milkweedRetailSyncPreviewModule(module, exports, wpRequire) {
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
            let fnSrc = "";
            try {
              fnSrc = Function.prototype.toString.call(val);
            } catch (_) {}
            if (!fnSrc || fnSrc.includes("createElement") || !fnSrc.includes("shouldShowInlinePreview")) {
              return val;
            }
            const wrappedPreviewHook = function () {
              const res = val.apply(this, arguments);
              if (res && typeof res === "object" && !Array.isArray(res) && !res.$$typeof && "shouldShowInlinePreview" in res) {
                return Object.assign({}, res, {
                  isResolved: true,
                  shouldShowInlinePreview: false,
                });
              }
              return res;
            };
            val.__milkweedExportWrapped = wrappedPreviewHook;
            return wrappedPreviewHook;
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
      } else if (src.includes("isReadyFromCache") && src.includes("hasTimedout")) {
        modulesObj[id] = wrapSplitFlagsModule(factory);
      } else if (
        /(?:isAiFeaturesEnabled|shouldShowOptInModal|isMonarchAgentEnabled|feat-monarch-agent-|feat-agentic-shell|ai-assistant-)/.test(
          src
        )
      ) {
        modulesObj[id] = wrapAiHooksModule(factory);
      } else if (src.includes("shouldShowInlinePreview")) {
        modulesObj[id] = wrapRetailSyncPreviewModule(factory);
      }
    }
  }

  function installWebpackHook() {
    const existing = window.webpackChunkweb;
    const runtimeAlreadyBooted =
      Array.isArray(existing) && existing.push !== Array.prototype.push;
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
    if (runtimeAlreadyBooted) {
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

  function emitSpendingRange(range, source = "query") {
    if (typeof range !== "string" || !range) return;
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute("data-milkweed-spending-range-source", source);
        document.documentElement.setAttribute("data-milkweed-spending-range", range);
      }
      window.dispatchEvent(
        new CustomEvent("milkweed:spending-range", {
          detail: range,
        })
      );
    } catch (_) {}
  }

  function inspectDashboardConfigObject(cfg, source = "query") {
    if (!cfg || typeof cfg !== "object") return;
    const filter = cfg?.web?.widgets?.cash_flow?.filter;
    if (typeof filter === "string" && filter) {
      emitSpendingRange(filter, source);
    }
  }

  function isSingleReadOnlyQueryOperation(op) {
    if (!op || typeof op !== "object" || typeof op.query !== "string") return false;
    const stripped = op.query
      .replace(/#[^\n]*/g, "")
      .replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"/g, '""')
      .trim();
    if (!stripped) return false;
    if (/\b(?:mutation|subscription)\b/i.test(stripped)) return false;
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
    const jitter = baseMs > 0 ? Math.round(Math.random() * Math.min(400, baseMs * 0.25)) : 0;
    const fallbackMs = (attemptIndex === 0 ? baseMs : Math.round(baseMs * 1.9)) + jitter;
    try {
      const headerVal = resp?.headers?.get?.("retry-after");
      if (headerVal != null && headerVal !== "") {
        const numericSec = Number(headerVal);
        if (Number.isFinite(numericSec) && numericSec > 0) {
          return Math.min(Math.max(Math.round(numericSec * 1000), baseMs), 10_000) + jitter;
        }
        const parsedDate = Date.parse(String(headerVal));
        if (!Number.isNaN(parsedDate) && parsedDate > Date.now()) {
          return Math.min(Math.max(parsedDate - Date.now(), baseMs), 10_000) + jitter;
        }
      }
    } catch (_) {}
    return fallbackMs;
  }

  function broadcastRateLimitCooldown(pauseMs) {
    if (!(pauseMs > 0)) return;
    const candidate = Date.now() + pauseMs;
    const existing = Number(safeGetStorage(STORAGE_KEY_COOLDOWN_UNTIL) || 0);
    const until = Math.max(candidate, Number.isFinite(existing) ? existing : 0);
    safeSetStorage(STORAGE_KEY_COOLDOWN_UNTIL, until);
    try {
      window.dispatchEvent(
        new CustomEvent("milkweed:rate-limit", {
          detail: { retryAfterMs: pauseMs, cooldownUntil: until },
        })
      );
    } catch (_) {}
  }

  const ALLOWED_MONARCH_GQL_HOSTS = new Set([
    "api.monarch.com",
    "api.monarchmoney.com",
    "app.monarch.com",
    "app.monarchmoney.com",
  ]);

  function isMonarchGraphqlUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    const trimmed = rawUrl.trim();
    if (typeof URL === "function") {
      try {
        const origin =
          window.location?.origin && window.location.origin !== "null"
            ? window.location.origin
            : `https://${window.location?.hostname || "app.monarch.com"}`;
        const parsed = new URL(trimmed, origin);
        if (parsed.protocol !== "https:") return false;
        if (!ALLOWED_MONARCH_GQL_HOSTS.has(parsed.hostname)) return false;
        return parsed.pathname === "/graphql" || parsed.pathname.startsWith("/graphql/");
      } catch (_) {
        return false;
      }
    }
    return /^(?:https:\/\/(?:api|app)\.monarch(?:money)?\.com)?\/graphql(?:\/|[?#]|$)/i.test(trimmed);
  }

  function installFetchHook() {
    const origFetch = window.fetch;
    if (typeof origFetch !== "function") return;

    window.fetch = async function milkweedFetchInterceptor(input, init) {
      let url = "";
      try {
        url = typeof input === "string" ? input : input?.url || "";
      } catch (_) {}

      const isMonarchGraphql = isMonarchGraphqlUrl(url);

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
          inspectDashboardConfigObject(cfg, "mutation");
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
            if (init?.signal?.aborted) break;
            const waitMs = compute429RetryDelayMs(response, retryIdx);
            broadcastRateLimitCooldown(waitMs);
            const sharedUntil = Number(safeGetStorage(STORAGE_KEY_COOLDOWN_UNTIL) || 0);
            const effectiveWait = Math.min(
              Math.max(waitMs, Number.isFinite(sharedUntil) ? sharedUntil - Date.now() : 0),
              10_000
            );
            await new Promise((r) => setTimeout(r, Math.max(0, effectiveWait)));
            if (init?.signal?.aborted) break;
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
              inspectDashboardConfigObject(cfg, "query");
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
            if (isKillGoldiActive()) {
              sanitizeAiFieldsInPlace(json);
            }
            return buildCleanJsonResponse(json, response);
          }
        } catch (_) {
          return response;
        }
      }

      // 5. Reconcile Retail Sync (`retailOrdersConnection` / `retailOrder`) status with Milkweed's reconciled ledger
      if (
        isReadOnlyGraphqlPayload(parsedBody, input, init) &&
        /\b(?:retailOrdersConnection|retailOrders|retailOrder)\b/.test(String(parsedBody.query || ""))
      ) {
        try {
          const cloned = response.clone();
          const json = await cloned.json();
          const retailChanged = reconcileRetailOrdersResponseInPlace(json);
          const aiChanged = isKillGoldiActive() ? sanitizeAiFieldsInPlace(json) : false;
          if (retailChanged || aiChanged) {
            return buildCleanJsonResponse(json, response);
          }
        } catch (_) {}
      }

      // 6. Sanitize AI opt-in / enabled booleans in read-only GraphQL profile/bootstrap responses when Kill Goldi is active
      if (
        isKillGoldiActive() &&
        isReadOnlyGraphqlPayload(parsedBody, input, init) &&
        /\b(?:aiAssistantOptedIn|isAiFeaturesEnabled|aiFeaturesEnabled|hasAiAssistantAccess|isMonarchAgentEnabled|me|profile|myHousehold)\b/.test(
          String(parsedBody.query || "")
        )
      ) {
        try {
          const cloned = response.clone();
          const json = await cloned.json();
          if (sanitizeAiFieldsInPlace(json)) {
            return buildCleanJsonResponse(json, response);
          }
        } catch (_) {}
      }

      return response;
    };
  }

  function mapVendorKey(vendor) {
    const key = String(vendor || "").trim().toLowerCase().replace(/[\s&/-]+/g, "_");
    if (key.includes("amazon") || key.includes("amzn") || key.includes("whole_foods")) return "amazon";
    if (key.includes("target")) return "target";
    if (key.includes("walmart") || key.includes("wal_mart")) return "walmart";
    if (key.includes("costco")) return "costco";
    if (key.includes("shop")) return "shop_app";
    return key || "retail";
  }

  function readReconciledOrdersLedger() {
    try {
      const raw = safeGetStorage(STORAGE_KEY_RECONCILED_ORDERS);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function lookupReconciledNode(ledger, vendor, orderId) {
    if (!ledger || typeof ledger !== "object") return null;
    const oid = String(orderId || "").trim().toLowerCase().replace(/^#/, "");
    if (!oid) return null;
    const plat = mapVendorKey(vendor);
    if (plat && ledger[`${plat}::${oid}`]) return ledger[`${plat}::${oid}`];
    const entries = Object.values(ledger);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || typeof entry !== "object") continue;
      const entryOid = String(entry.orderId || "").trim().toLowerCase().replace(/^#/, "");
      if (entryOid !== oid) continue;
      const entryPlat = String(entry.sourcePlatform || "").trim().toLowerCase();
      if (!plat || plat === "retail" || !entryPlat || entryPlat === "retail" || entryPlat === plat) {
        return entry;
      }
    }
    return null;
  }

  function isRetailNodeNativeUnmatched(node) {
    if (!node || typeof node !== "object") return false;
    const status = String(node.displayStatus || "").trim().toLowerCase();
    if (status.includes("unmatched")) return true;
    const txs = Array.isArray(node.retailTransactions) ? node.retailTransactions : [];
    if (txs.length === 0) return true;
    const nonGift = txs.filter((rt) => !/^(?:gift_card|giftcard)$/i.test(String(rt?.transactionType || "")));
    if (nonGift.length === 0) return false;
    return !nonGift.every((rt) => rt?.transaction?.id && !rt.transactionUpdateSkipped);
  }

  function emitObservedRetailOrders() {
    try {
      const list = Array.from(observedRetailOrdersById.values()).slice(-250);
      if (document.documentElement) {
        document.documentElement.setAttribute("data-milkweed-retail-orders", JSON.stringify(list));
      }
      window.dispatchEvent(new CustomEvent("milkweed:retail-orders", { detail: list }));
    } catch (_) {}
  }

  function reconcileRetailOrdersResponseInPlace(json) {
    if (!json || typeof json !== "object" || !json.data) return false;
    const data = json.data;
    const nodes = [];
    if (Array.isArray(data.retailOrdersConnection?.edges)) {
      data.retailOrdersConnection.edges.forEach((edge) => {
        if (edge?.node && typeof edge.node === "object") nodes.push(edge.node);
      });
    }
    if (Array.isArray(data.retailOrders)) {
      data.retailOrders.forEach((n) => {
        if (n && typeof n === "object") nodes.push(n);
      });
    }
    if (data.retailOrder && typeof data.retailOrder === "object") {
      nodes.push(data.retailOrder);
    }
    if (nodes.length === 0) return false;

    const ledger = readReconciledOrdersLedger();
    let mutated = false;

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const orderId = String(node.vendorOrderId || node.id || "").trim().replace(/^#/, "");
      const nativeUnmatched = isRetailNodeNativeUnmatched(node);
      const reconciled = orderId ? lookupReconciledNode(ledger, node.vendor, orderId) : null;
      const cacheKey = String(node.id || `${mapVendorKey(node.vendor)}::${orderId}`);
      if (cacheKey) {
        if (observedRetailOrdersById.size >= 400 && !observedRetailOrdersById.has(cacheKey)) {
          const oldestKey = observedRetailOrdersById.keys().next().value;
          if (oldestKey !== undefined) observedRetailOrdersById.delete(oldestKey);
        }
        observedRetailOrdersById.set(cacheKey, {
          id: String(node.id || ""),
          vendor: String(node.vendor || ""),
          platform: mapVendorKey(node.vendor),
          vendorOrderId: orderId,
          date: String(node.date || "").slice(0, 10),
          grandTotal: Number(node.grandTotal ?? node.totalForProducts ?? 0) || 0,
          nativeDisplayStatus: String(node.displayStatus || ""),
          nativeUnmatched,
          milkweedReconciled: Boolean(reconciled),
          primaryTransactionId: String(reconciled?.primaryTransactionId || ""),
          syncState: String(reconciled?.syncState || ""),
        });
      }
      if (reconciled && typeof node.displayStatus === "string" && /unmatched/i.test(node.displayStatus)) {
        node.displayStatus = "Matched";
        mutated = true;
      }
    }

    emitObservedRetailOrders();
    return mutated;
  }

  function sanitizeAiFieldsInPlace(node, depth = 0) {
    if (!node || typeof node !== "object" || depth > 12) return false;
    let mutated = false;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (sanitizeAiFieldsInPlace(node[i], depth + 1)) mutated = true;
      }
      return mutated;
    }
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = node[k];
      if (AI_GQL_BOOLEAN_KEYS.has(k) && v === true) {
        node[k] = false;
        mutated = true;
      } else if (v && typeof v === "object") {
        if (sanitizeAiFieldsInPlace(v, depth + 1)) mutated = true;
      }
    }
    return mutated;
  }

  function buildCleanJsonResponse(jsonObj, sourceResponse) {
    let headers = { "Content-Type": "application/json" };
    if (typeof Headers === "function") {
      try {
        const copied = new Headers(sourceResponse?.headers || undefined);
        copied.delete("content-encoding");
        copied.delete("content-length");
        if (!copied.has("content-type")) copied.set("content-type", "application/json");
        headers = copied;
      } catch (_) {}
    }
    return new Response(JSON.stringify(jsonObj), {
      status: sourceResponse?.status || 200,
      statusText: sourceResponse?.statusText || "",
      headers,
    });
  }

  function installKillGoldiSyncHook() {
    window.addEventListener("milkweed:kill-goldi-change", (e) => {
      let active = false;
      try {
        active = Boolean(e?.detail?.killGoldi);
      } catch (_) {
        // Gecko/Waterfox Xray wrapper may block reading cross-world CustomEvent detail properties
        active = document.documentElement?.getAttribute?.("data-milkweed-kill-goldi") === "1";
      }
      safeSetStorage(STORAGE_KEY_KILL_GOLDI, active ? "1" : "0");
      try {
        if (active) {
          document.documentElement?.setAttribute?.("data-milkweed-kill-goldi", "1");
        } else {
          document.documentElement?.removeAttribute?.("data-milkweed-kill-goldi");
        }
      } catch (_) {}
    });
  }

  function installHistoryLocationHook() {
    const notifyLocation = () => {
      multiYearTickDates.clear();
      try {
        document.documentElement?.removeAttribute?.("data-milkweed-accounts-span");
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

  installKillGoldiSyncHook();
  installWebpackHook();
  installFetchHook();
  installHistoryLocationHook();
})();
