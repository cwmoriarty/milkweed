import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extSrcDir = path.resolve(__dirname, "../../extension/src");

const ORIGINAL_GLOBALS = {
  chrome: globalThis.chrome,
  browser: globalThis.browser,
  fetch: globalThis.fetch,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_GLOBALS)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

test("Part 1: shared Monarch request pacer enforces concurrency=1, request spacing, and global 429 Retry-After cooldown", async () => {
  const { createMonarchRequestPacer } = await import("../../extension/src/utils/monarchRequestQueue.js");

  const pacer = createMonarchRequestPacer({ maxConcurrent: 1, minIntervalMs: 35 });
  const starts = [];
  let active = 0;
  let maxObservedActive = 0;

  await Promise.all(
    [1, 2, 3].map((idx) =>
      pacer.schedule(async () => {
        active += 1;
        if (active > maxObservedActive) maxObservedActive = active;
        starts.push({ idx, at: Date.now() });
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
        return idx;
      })
    )
  );

  assert.equal(maxObservedActive, 1, "Pacer must serialize requests when maxConcurrent = 1");
  assert.ok(starts[1].at - starts[0].at >= 28, `Expected >=28ms spacing, got ${starts[1].at - starts[0].at}ms`);
  assert.ok(starts[2].at - starts[1].at >= 28, `Expected >=28ms spacing, got ${starts[2].at - starts[1].at}ms`);

  // Signaling a 429 cooldown pauses subsequent scheduled requests until cooldown expires
  pacer.noteRateLimitMs(80);
  const beforeCooldownCall = Date.now();
  await pacer.schedule(async () => "ok");
  const waitedMs = Date.now() - beforeCooldownCall;
  assert.ok(waitedMs >= 65, `Expected pacer to pause >=65ms for 429 cooldown, got ${waitedMs}ms`);
});

test("Part 2: monarchEnhancements persists multi-year byDay chunks in localStorage (0 GraphQL calls on reload) and monarchTokenSync stops unsolicited UPDATE_BADGE polling", async () => {
  const enhSrc = fs.readFileSync(path.join(extSrcDir, "content/monarchEnhancements.js"), "utf8");
  const tokenSyncSrc = fs.readFileSync(path.join(extSrcDir, "content/monarchTokenSync.js"), "utf8");

  // 1. Verify monarchTokenSync no longer fires unsolicited UPDATE_BADGE GraphQL scans on every Monarch tab load
  const sentMessages = [];
  const tokenSyncSandbox = {
    window: null,
    document: { cookie: "csrftoken=abc" },
    location: { origin: "https://app.monarch.com", pathname: "/dashboard" },
    localStorage: {
      length: 1,
      key: (i) => (i === 0 ? "persist:root" : null),
      getItem: (k) =>
        k === "persist:root"
          ? JSON.stringify({ user: JSON.stringify({ token: "monarch_live_session_token_1234567890" }) })
          : null,
    },
    sessionStorage: { length: 0, key: () => null, getItem: () => null },
    setTimeout: () => 1,
    browser: {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      runtime: {
        id: "milkweed-ext",
        sendMessage: async (msg) => {
          sentMessages.push(msg);
        },
        onMessage: { addListener() {} },
      },
    },
  };
  tokenSyncSandbox.window = tokenSyncSandbox;
  tokenSyncSandbox.globalThis = tokenSyncSandbox;
  vm.runInNewContext(tokenSyncSrc, tokenSyncSandbox);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    sentMessages.filter((m) => m?.type === "UPDATE_BADGE").length,
    0,
    "monarchTokenSync must not trigger unsolicited background UPDATE_BADGE GraphQL scans when browsing Monarch"
  );

  // 2. Run monarchEnhancements twice with shared localStorage in 3-year compare mode:
  //    First boot populates persistent localStorage chunk cache; second boot (reload) makes 0 GraphQL calls!
  const sharedLocalStorageMap = new Map([
    ["persist:root", JSON.stringify({ user: JSON.stringify({ token: "tok-12345678901234567890" }) })],
    [
      "milkweed_monarch_prefs",
      JSON.stringify({
        killGoldi: false,
        enableEvsChart: true,
        selectedMode: "earningVsSpending",
        selectedRange: "Past 3 years vs. prior 3 years",
      }),
    ],
  ]);

  function mountDashboardOnce() {
    const elementsById = new Map();
    const makeEl = (tag) => {
      let _id = "";
      const attrs = new Map();
      const el = {
        tagName: String(tag).toUpperCase(),
        nodeType: 1,
        style: { setProperty() {}, removeProperty() {} },
        children: [],
        parentElement: null,
        textContent: "",
        className: "",
        hidden: false,
        classList: {
          add() {},
          remove() {},
          toggle() {},
          contains: () => false,
        },
        get id() {
          return _id;
        },
        set id(v) {
          if (_id) elementsById.delete(_id);
          _id = String(v || "");
          if (_id) elementsById.set(_id, el);
        },
        get firstChild() {
          return this.children[0] || null;
        },
        getBoundingClientRect: () => ({ left: 100, top: 100, right: 600, bottom: 350, width: 500, height: 250 }),
        setAttribute(k, v) {
          if (k === "id") this.id = v;
          else if (k === "class") this.className = String(v);
          else attrs.set(k, String(v));
        },
        getAttribute(k) {
          if (k === "id") return _id || null;
          if (k === "class") return this.className || null;
          return attrs.get(k) ?? null;
        },
        removeAttribute(k) {
          attrs.delete(k);
        },
        appendChild(c) {
          if (c && typeof c === "object") {
            c.parentElement = el;
            el.children.push(c);
          }
          return c;
        },
        append(...nodes) {
          for (const n of nodes) if (n && typeof n === "object") el.appendChild(n);
        },
        removeChild(c) {
          const i = el.children.indexOf(c);
          if (i !== -1) el.children.splice(i, 1);
          return c;
        },
        remove() {
          if (el.parentElement) el.parentElement.removeChild(el);
        },
        contains: () => false,
        closest: () => null,
        querySelector(sel) {
          return el.querySelectorAll(sel)[0] || null;
        },
        querySelectorAll(sel) {
          const out = [];
          const selectors = String(sel)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const matchOne = (node, s) => {
            if (!node || !s) return false;
            if (s === ":popover-open") return false;
            if (s.startsWith("#")) return node.id === s.slice(1);
            if (s.startsWith(".")) return String(node.className || "").split(/\s+/).includes(s.slice(1));
            const am = s.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
            if (am) {
              if (am[1] && node.tagName !== am[1].toUpperCase()) return false;
              const actual = node.getAttribute(am[2]);
              if (actual === null) return false;
              return am[3] === undefined ? true : actual === am[3];
            }
            return node.tagName === s.toUpperCase();
          };
          const visit = (node) => {
            for (const c of node.children || []) {
              if (selectors.some((s) => matchOne(c, s))) {
                out.push(c);
              }
              visit(c);
            }
          };
          visit(el);
          return out;
        },
        addEventListener() {},
      };
      return el;
    };

    const docEl = makeEl("html");
    const headEl = makeEl("head");
    const bodyEl = makeEl("body");
    const spendingCard = makeEl("div");
    spendingCard.setAttribute("data-external-id", "cash-flow-dashboard-widget");
    bodyEl.appendChild(spendingCard);
    docEl.append(headEl, bodyEl);

    let networkCalls = 0;
    const ctx = vm.createContext({
      console,
      Promise,
      setTimeout,
      clearTimeout,
      __milkweedDashboardSettleMs: 0,
      __milkweedChunkSpacingMs: 0,
      HTMLElement: function () {},
      HTMLDialogElement: function () {},
      requestAnimationFrame: (fn) => fn(),
      fetch: async (_url, opts) => {
        networkCalls += 1;
        const parsed = JSON.parse(opts.body || "{}");
        const startDate = parsed.variables?.filters?.startDate || "2026-01-01";
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            data: {
              byDay: [{ groupBy: { day: startDate }, summary: { sumIncome: 1000, sumExpense: -400 } }],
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
        get length() {
          return sharedLocalStorageMap.size;
        },
        key: (i) => Array.from(sharedLocalStorageMap.keys())[i] ?? null,
        getItem: (k) => (sharedLocalStorageMap.has(k) ? sharedLocalStorageMap.get(k) : null),
        setItem: (k, v) => {
          sharedLocalStorageMap.set(k, String(v));
        },
        removeItem: (k) => {
          sharedLocalStorageMap.delete(k);
        },
      },
      location: { pathname: "/dashboard", hostname: "app.monarch.com" },
      addEventListener() {},
      getComputedStyle: () => ({
        backgroundColor: "rgb(25, 25, 24)",
        color: "rgb(255, 255, 255)",
        borderTopColor: "rgba(255,255,255,0.1)",
        borderTopWidth: "1px",
        borderTopStyle: "solid",
        borderRadius: "16px",
        boxShadow: "none",
        fontFamily: "sans-serif",
        marginBottom: "12px",
        getPropertyValue: () => "",
      }),
      matchMedia: () => ({ matches: true }),
      document: {
        cookie: "csrftoken=test",
        documentElement: docEl,
        head: headEl,
        body: bodyEl,
        createElement: (t) => makeEl(t),
        createElementNS: (_ns, t) => makeEl(t),
        createTextNode: (t) => String(t),
        getElementById: (id) => elementsById.get(id) || null,
        querySelector: (s) => docEl.querySelector(s),
        querySelectorAll: (s) => docEl.querySelectorAll(s),
        addEventListener() {},
      },
    });
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.runInContext(enhSrc, ctx);
    return { getNetworkCalls: () => networkCalls };
  }

  const firstBoot = mountDashboardOnce();
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(
    firstBoot.getNetworkCalls() >= 4,
    `First uncached 3Y vs 3Y load should fetch yearly chunks (got ${firstBoot.getNetworkCalls()}, keys=${Array.from(sharedLocalStorageMap.keys()).join(",")})`
  );

  const cachedChunkKeys = Array.from(sharedLocalStorageMap.keys()).filter((k) =>
    k.startsWith("milkweed_cf_chunk_v1:")
  );
  assert.ok(cachedChunkKeys.length >= 4, "Completed yearly byDay chunks must be persisted in localStorage");

  const secondBoot = mountDashboardOnce();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    secondBoot.getNetworkCalls(),
    0,
    "Reloading /dashboard with warm localStorage chunk cache must fire 0 GraphQL queries"
  );
});

test("Part 3 & Part 4: monarchMainHook keeps 2Y/3Y/5Y/10Y presets valid across non-/accounts routes, guards unpatched bundles, and transparently retries read-only 429 GraphQL queries (never mutations)", async () => {
  const hookSrc = fs.readFileSync(path.join(extSrcDir, "content/monarchMainHook.js"), "utf8");

  const storage = new Map([["milkweed_accounts_date_range", "5Y"]]);
  const dispatchedEvents = [];
  let fetchCalls = [];

  const createMockResponse = (bodyObj, status = 200, headersMap = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Too Many Requests",
    headers: {
      get: (k) => headersMap[String(k).toLowerCase()] ?? null,
    },
    clone() {
      return createMockResponse(bodyObj, status, headersMap);
    },
    json: async () => JSON.parse(JSON.stringify(bodyObj)),
    text: async () => JSON.stringify(bodyObj),
  });

  class FakeResponse {
    constructor(bodyStr, init = {}) {
      this._bodyStr = bodyStr;
      this.status = init.status || 200;
      this.ok = this.status >= 200 && this.status < 300;
      this.statusText = init.statusText || "OK";
      this.headers = init.headers || { get: () => null };
    }
    clone() {
      return new FakeResponse(this._bodyStr, this);
    }
    async json() {
      return JSON.parse(this._bodyStr);
    }
    async text() {
      return this._bodyStr;
    }
  }

  let upstreamMode = "unpatched_pref_check";
  let rateLimitAttempts = 0;
  let mutationAttempts = 0;

  const sandbox = {
    __milkweedRetryBaseMs: 25,
    Response: FakeResponse,
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    location: { pathname: "/dashboard", hostname: "app.monarch.com" },
    history: { pushState() {}, replaceState() {} },
    document: { documentElement: { setAttribute() {} } },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    webpackChunkweb: [],
    dispatchEvent: (evt) => dispatchedEvents.push(evt),
    addEventListener() {},
    setTimeout,
    clearTimeout,
    fetch: async (url, init = {}) => {
      fetchCalls.push({ url, init });
      const body = init.body ? JSON.parse(init.body) : {};

      if (upstreamMode === "unpatched_pref_check") {
        return createMockResponse({
          data: { me: { profile: { id: "prof-1", netWorthChartDateRange: "1M" } } },
        });
      }

      if (body.operationName === "Web_GetDashboardWidgets") {
        rateLimitAttempts += 1;
        if (rateLimitAttempts === 1) {
          return createMockResponse({ errors: [{ message: "Rate limited" }] }, 429, { "retry-after": "0.03" });
        }
        return createMockResponse({ data: { widgets: ["ok"] } }, 200);
      }

      if (body.operationName === "Web_UpdateTransaction") {
        mutationAttempts += 1;
        return createMockResponse({ errors: [{ message: "Rate limited" }] }, 429, { "retry-after": "0.03" });
      }

      return createMockResponse({
        data: { me: { profile: { id: "prof-1", netWorthChartDateRange: "1M" } } },
      });
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(hookSrc, sandbox);

  // A. Before timeframe webpack module is patched, Common_GetNetWorthChartDateRangePreference MUST NOT inject "5Y"
  const unpatchedPrefResp = await sandbox.fetch("https://api.monarch.com/graphql", {
    method: "POST",
    body: JSON.stringify({
      operationName: "Common_GetNetWorthChartDateRangePreference",
      query: "query Common_GetNetWorthChartDateRangePreference { me { profile { id netWorthChartDateRange } } }",
    }),
  });
  const unpatchedJson = await unpatchedPrefResp.json();
  assert.equal(
    unpatchedJson.data.me.profile.netWorthChartDateRange,
    "1M",
    "Must not rewrite netWorthChartDateRange to 5Y when timeframe preset module has not been patched"
  );

  // B. Simulate Monarch pushing its timeframe presets webpack chunk, then verify 5Y preset resolves even on /dashboard!
  const exported = {};
  const wpRequire = (id) => id;
  wpRequire.d = (target, def) => {
    for (const [k, getter] of Object.entries(def)) {
      Object.defineProperty(target, k, { enumerable: true, get: getter });
    }
  };
  const fakeTimeframeFactory = function (_mod, exportsObj, req) {
    const perfList = () => [
      { display: "1M", longDisplay: "1 month", duration: { months: 1 } },
      { display: "1Y", longDisplay: "1 year", duration: { years: 1 } },
      { display: "ALL", longDisplay: "All time", duration: {} },
    ];
    const byMode = (chartType) =>
      chartType === "breakdown"
        ? [{ display: "1Y", longDisplay: "Past Year" }, { display: "ALL", longDisplay: "All Time" }]
        : perfList();
    req.d(exportsObj, { getPresets: () => byMode, getPerfPresets: () => perfList });
  };
  const chunkTable = { 777: fakeTimeframeFactory };
  sandbox.webpackChunkweb.push([["main"], chunkTable]);
  chunkTable[777]({}, exported, wpRequire);

  // While on `/dashboard` (NOT `/accounts`!) with `5Y` saved, `exported.getPresets("performance")` MUST still include `5Y`!
  sandbox.location.pathname = "/dashboard";
  const presetsOnDashboard = exported.getPresets("performance");
  assert.ok(
    presetsOnDashboard.some((p) => p.display === "5Y"),
    "Extended 5Y preset must remain defined outside /accounts whenever custom range is active in Apollo Cache"
  );

  // Now that timeframe module IS patched, Common_GetNetWorthChartDateRangePreference rehydrates "5Y"
  upstreamMode = "live";
  const patchedPrefResp = await sandbox.fetch("https://api.monarch.com/graphql", {
    method: "POST",
    body: JSON.stringify({
      operationName: "Common_GetNetWorthChartDateRangePreference",
      query: "query Common_GetNetWorthChartDateRangePreference { me { profile { id netWorthChartDateRange } } }",
    }),
  });
  const patchedJson = await patchedPrefResp.json();
  assert.equal(patchedJson.data.me.profile.netWorthChartDateRange, "5Y");

  // C. Part 4: Read-only GraphQL query hitting HTTP 429 transparently backs off, sets shared cooldown, and retries to 200 OK
  const queryResp = await sandbox.fetch("https://api.monarch.com/graphql", {
    method: "POST",
    body: JSON.stringify({
      operationName: "Web_GetDashboardWidgets",
      query: "query Web_GetDashboardWidgets { widgets }",
      variables: {},
    }),
  });
  assert.equal(queryResp.status, 200, "Read-only GraphQL query must recover from transient 429 via transparent retry");
  assert.equal(rateLimitAttempts, 2);
  assert.ok(
    Number(storage.get("milkweed_monarch_cooldown_until") || 0) > 0,
    "429 response must write shared milkweed_monarch_cooldown_until timestamp for Milkweed scripts to back off"
  );

  // D. Part 4 safety: GraphQL mutation hitting HTTP 429 must NEVER be retried automatically
  const mutResp = await sandbox.fetch("https://api.monarch.com/graphql", {
    method: "POST",
    body: JSON.stringify({
      operationName: "Web_UpdateTransaction",
      query: "mutation Web_UpdateTransaction($input: UpdateInput!) { updateTransaction(input: $input) { id } }",
      variables: { input: { id: "1" } },
    }),
  });
  assert.equal(mutResp.status, 429);
  assert.equal(mutationAttempts, 1, "GraphQL mutations must never be retried automatically on 429");
});
