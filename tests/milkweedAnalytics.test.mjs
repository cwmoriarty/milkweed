import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  normalizeAnalyticsTransactions,
  buildVendorTimelineSeries,
  buildMerchantLeaderboardFrames,
  interpolateLeaderboardAt,
} from "../extension/src/engine/vendorAnalytics.js";
import { handleMonarchMapMessage } from "../extension/src/background/transactionMapBridge.js";
import { MonarchClient } from "../extension/src/clients/monarchClient.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../extension");

test("vendorAnalytics normalizes transactions, buckets top vendors over time, and tracks per-period + cumulative counts", () => {
  const raw = [
    // Pending & transfer & income rows must be excluded from spending series
    { id: "p1", date: "2026-01-05", amount: -25, pending: true, merchant: { name: "Pending Cafe" }, category: { name: "Dining" } },
    { id: "tr1", date: "2026-01-06", amount: -1200, merchant: { name: "Chase Autopay" }, plaidName: "CHASE CREDIT CRD AUTOPAY", category: { name: "Credit Card Payment" } },
    { id: "inc1", date: "2026-01-07", amount: 4000, merchant: { name: "Employer" }, category: { name: "Paycheck" } },
    // Coffee Shop: 6 txns across Jan-Mar (small $)
    { id: "c1", date: "2026-01-03", amount: -6.0, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "c2", date: "2026-01-12", amount: -6.5, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "c3", date: "2026-01-22", amount: -5.5, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "c4", date: "2026-02-04", amount: -7.0, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "c5", date: "2026-02-18", amount: -6.0, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "c6", date: "2026-03-09", amount: -6.25, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    // Amazon: 3 txns
    { id: "a1", date: "2026-01-15", amount: -45.0, merchant: { name: "Amazon" }, category: { name: "Shopping" } },
    { id: "a2", date: "2026-02-15", amount: -82.0, merchant: { name: "Amazon" }, category: { name: "Shopping" } },
    { id: "a3", date: "2026-03-15", amount: -38.0, merchant: { name: "Amazon" }, category: { name: "Shopping" } },
    // Airline: 1 huge txn ($1,250)
    { id: "d1", date: "2026-02-20", amount: -1250.0, merchant: { name: "Delta Air Lines" }, category: { name: "Travel" } },
  ];

  const normalized = normalizeAnalyticsTransactions(raw);
  assert.equal(normalized.length, 12, "Pending transaction should be dropped");
  assert.equal(normalized.find((t) => t.id === "tr1")?.isTransfer, true);
  assert.equal(normalized[0].date, "2026-01-03", "Normalized rows must be sorted chronologically");

  // Monthly series
  const monthly = buildVendorTimelineSeries(normalized, {
    startDate: "2026-01-01",
    endDate: "2026-03-31",
    bucketMode: "month",
    topN: 5,
  });
  assert.equal(monthly.granularity, "month");
  assert.equal(monthly.buckets.length, 3);
  assert.equal(monthly.totalTransactions, 10, "Should include only non-transfer spending rows");
  assert.equal(monthly.vendors[0].name, "Tatte Bakery", "Top vendor by # of transactions should be Tatte Bakery");
  assert.deepEqual(monthly.vendors[0].counts, [3, 2, 1]);
  assert.deepEqual(monthly.vendors[0].cumulativeCounts, [3, 5, 6]);
  assert.equal(monthly.vendors[1].name, "Amazon");
  assert.deepEqual(monthly.vendors[1].counts, [1, 1, 1]);
  assert.equal(monthly.vendors[2].name, "Delta Air Lines");
  assert.deepEqual(monthly.vendors[2].counts, [0, 1, 0]);

  // Auto granularity adapts to span
  const shortSpan = buildVendorTimelineSeries(normalized, {
    startDate: "2026-01-01",
    endDate: "2026-01-25",
    bucketMode: "auto",
  });
  assert.equal(shortSpan.granularity, "day");
  const yearSpan = buildVendorTimelineSeries(normalized, {
    startDate: "2025-01-01",
    endDate: "2026-03-31",
    bucketMode: "auto",
  });
  assert.equal(yearSpan.granularity, "month");

  // Category filter narrows series cleanly
  const coffeeOnly = buildVendorTimelineSeries(normalized, {
    startDate: "2026-01-01",
    endDate: "2026-03-31",
    bucketMode: "month",
    categoryFilter: "Coffee",
  });
  assert.equal(coffeeOnly.vendors.length, 1);
  assert.equal(coffeeOnly.vendors[0].name, "Tatte Bakery");
});

test("vendorAnalytics leaderboard swaps descending merchant order across time, between $ spend and # transactions, and in rolling mode", () => {
  const rows = normalizeAnalyticsTransactions([
    // Early Jan: Costco leads in spend ($400)
    { id: "1", date: "2026-01-05", amount: -400, merchant: { name: "Costco" }, category: { name: "Groceries" } },
    // Steady small visits to Tatte Bakery (8 txns = $48 total)
    { id: "2", date: "2026-01-06", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "3", date: "2026-01-12", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "4", date: "2026-01-20", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "5", date: "2026-02-02", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "6", date: "2026-02-14", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "7", date: "2026-03-01", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "8", date: "2026-03-10", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "9", date: "2026-03-20", amount: -6, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    // Late Feb: Delta overtakes Costco in spend ($950)
    { id: "10", date: "2026-02-22", amount: -950, merchant: { name: "Delta Air Lines" }, category: { name: "Travel" } },
  ]);

  const lb = buildMerchantLeaderboardFrames(rows, {
    startDate: "2026-01-01",
    endDate: "2026-03-31",
    windowMode: "cumulative",
  });
  assert.ok(lb.frames.length >= 6, "Should generate multiple chronological keyframes");

  // Early frame: Costco leads in spend
  const earlySpend = interpolateLeaderboardAt(lb, 1, { metric: "spend" });
  assert.equal(earlySpend.rows[0].name, "Costco");

  // Final frame in spend mode: Delta overtook Costco!
  const finalSpend = interpolateLeaderboardAt(lb, lb.frames.length - 1, { metric: "spend" });
  assert.equal(finalSpend.rows[0].name, "Delta Air Lines");
  assert.equal(finalSpend.rows[1].name, "Costco");
  assert.equal(finalSpend.rows[2].name, "Tatte Bakery");

  // Final frame in count mode: Tatte Bakery (8 txns) jumps to #1!
  const finalCount = interpolateLeaderboardAt(lb, lb.frames.length - 1, { metric: "count" });
  assert.equal(finalCount.rows[0].name, "Tatte Bakery");
  assert.equal(finalCount.rows[0].count, 8);

  // Mid-frame fractional interpolation produces smooth intermediate values
  const midSnap = interpolateLeaderboardAt(lb, 1.5, { metric: "spend" });
  assert.ok(midSnap.rows.length >= 1);
  assert.ok(midSnap.maxValue >= midSnap.rows[0].value);

  // Rolling window drops Costco ($400 on Jan 5) by end of March (30-day rolling window)
  const rolling = buildMerchantLeaderboardFrames(rows, {
    startDate: "2026-01-01",
    endDate: "2026-03-31",
    windowMode: "rolling",
  });
  const rollingEnd = interpolateLeaderboardAt(rolling, rolling.frames.length - 1, { metric: "spend" });
  assert.equal(
    rollingEnd.rows.some((r) => r.name === "Costco"),
    false,
    "Old January spend should age out of the rolling window by late March"
  );
  assert.equal(rollingEnd.rows[0].name, "Tatte Bakery");
});

test("transactionMapBridge handles MONARCH_ANALYTICS_FETCH_TRANSACTIONS with shared range caching", async () => {
  const storeData = { monarch_token: "tok-analytics-test" };
  const mockApi = {
    storage: {
      local: {
        get: async (k) => ({ [k]: storeData[k] }),
        set: async (patch) => Object.assign(storeData, patch),
      },
    },
  };

  let fetchCalls = 0;
  const origFetchRange = MonarchClient.prototype.fetchTransactionsInRange;
  MonarchClient.prototype.fetchTransactionsInRange = async () => {
    fetchCalls += 1;
    return {
      rows: [
        { id: "a1", date: "2026-10-01", amount: -19.5, merchant: { name: "Trader Joe's" }, category: { name: "Groceries" } },
        { id: "a2", date: "2026-10-05", amount: -8.0, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
      ],
      total: 2,
      truncated: false,
    };
  };

  try {
    const first = await handleMonarchMapMessage(
      { type: "MONARCH_ANALYTICS_FETCH_TRANSACTIONS", daysBack: 120, forceRefresh: true },
      { browserAPI: mockApi }
    );
    assert.equal(first.ok, true);
    assert.equal(first.transactions.length, 2);
    assert.equal(first.transactions[0].merchant, "Trader Joe's");
    assert.equal(first.transactions[0].spend, 19.5);
    assert.equal(fetchCalls, 1);

    const second = await handleMonarchMapMessage(
      { type: "MONARCH_ANALYTICS_FETCH_TRANSACTIONS", daysBack: 120, forceRefresh: false },
      { browserAPI: mockApi }
    );
    assert.equal(second.ok, true);
    assert.equal(second.transactions.length, 2);
    assert.equal(fetchCalls, 1, "Second call within TTL should reuse txRangeCache");

    const mapCrossHit = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TRANSACTIONS", daysBack: 120, forceRefresh: false },
      { browserAPI: mockApi }
    );
    assert.equal(mapCrossHit.ok, true);
    assert.equal(
      fetchCalls,
      1,
      "Switching from Milkweed analytics (cap 8000) to Map (cap 3000) for same date range must reuse txRangeCache"
    );
  } finally {
    MonarchClient.prototype.fetchTransactionsInRange = origFetchRange;
  }
});

test("monarchMilkweedPage.js uses no innerHTML, adds left Milkweed page, renders Vendors graph and Leaderboard race with bottom $ / # toggle", async () => {
  const src = fs.readFileSync(
    path.join(EXT_DIR, "src/content/monarchMilkweedPage.js"),
    "utf8"
  );
  assert.doesNotMatch(src, /\.innerHTML\s*=/, "monarchMilkweedPage.js must never use innerHTML");

  const sentMessages = [];
  const winListeners = new Map();
  let pushedUrl = null;

  function makeNode(tag) {
    const attrs = new Map();
    const styleProps = new Map();
    const listeners = new Map();
    let ownText = "";
    const node = {
      nodeType: 1,
      tagName: String(tag || "div").toUpperCase(),
      id: "",
      className: "",
      value: "",
      min: "",
      max: "",
      step: "",
      type: "",
      title: "",
      hidden: false,
      disabled: false,
      clientWidth: 960,
      isConnected: true,
      children: [],
      parentElement: null,
      style: {
        setProperty(k, v) { styleProps.set(k, String(v)); },
        getPropertyValue(k) { return styleProps.get(k) || ""; },
        removeProperty(k) { styleProps.delete(k); },
      },
      get textContent() {
        if (this.children.length === 0) return ownText;
        return [ownText, ...this.children.map((c) => c.textContent)].filter(Boolean).join(" ");
      },
      set textContent(v) {
        ownText = String(v ?? "");
        this.children = [];
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "id") this.id = String(v);
        if (k === "class") this.className = String(v);
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        const evt = { button: 0, preventDefault() {}, stopPropagation() {} };
        for (const fn of listeners.get("click") || []) fn(evt);
        return evt;
      },
      dispatch(type, extra = {}) {
        const evt = { type, preventDefault() {}, stopPropagation() {}, ...extra };
        for (const fn of listeners.get(type) || []) fn(evt);
      },
      appendChild(c) {
        if (!c) return c;
        c.parentElement = this;
        if (!this.children.includes(c)) this.children.push(c);
        return c;
      },
      append(...ns) { ns.forEach((n) => this.appendChild(n)); },
      replaceChildren(...ns) {
        for (const c of [...this.children]) c.parentElement = null;
        this.children = [];
        ownText = "";
        ns.forEach((n) => this.appendChild(n));
      },
      insertAdjacentElement(pos, child) {
        if (!this.parentElement || !child) return null;
        const arr = this.parentElement.children;
        const existingIdx = arr.indexOf(child);
        if (existingIdx >= 0) arr.splice(existingIdx, 1);
        const idx = arr.indexOf(this);
        if (pos === "afterend") arr.splice(idx + 1, 0, child);
        else arr.push(child);
        child.parentElement = this.parentElement;
        return child;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
          this.parentElement = null;
        }
      },
      get nextSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.children.indexOf(this);
        return i >= 0 ? this.parentElement.children[i + 1] || null : null;
      },
      getBoundingClientRect() {
        return { left: 12, top: 10, width: 220, height: 36 };
      },
      matches(sel) {
        return sel.split(",").map((s) => s.trim()).some((part) => {
          if (part.startsWith("#")) return this.id === part.slice(1);
          if (part.startsWith(".")) return String(this.className || "").split(/\s+/).includes(part.slice(1));
          const attrM = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
          if (attrM) {
            const val = this.getAttribute(attrM[1]);
            return attrM[2] !== undefined ? val === attrM[2] : val !== null;
          }
          const tagAttrM = /^([a-z0-9]+)\[([^=\]]+)="([^"]*)"\]$/i.exec(part);
          if (tagAttrM) {
            return this.tagName === tagAttrM[1].toUpperCase() && this.getAttribute(tagAttrM[2]) === tagAttrM[3];
          }
          return this.tagName === part.toUpperCase();
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches?.(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const res = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (c.matches?.(sel)) res.push(c);
            walk(c);
          }
        };
        walk(this);
        return res;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
    };
    return node;
  }

  const docEl = makeNode("html");
  docEl.setAttribute("data-theme", "dark");
  const head = makeNode("head");
  const body = makeNode("body");
  docEl.append(head, body);

  const sidebar = makeNode("nav");
  const txNavLink = makeNode("a");
  txNavLink.setAttribute("href", "/transactions");
  txNavLink.textContent = "Transactions";
  const mapNavHost = makeNode("div");
  mapNavHost.id = "milkweed-sidebar-map-nav";
  sidebar.append(txNavLink, mapNavHost);

  const main = makeNode("main");
  const nativeTxFeed = makeNode("div");
  nativeTxFeed.id = "native-tx-feed";
  main.appendChild(nativeTxFeed);
  body.append(sidebar, main);

  const loc = { pathname: "/transactions", search: "" };
  const doc = {
    documentElement: docEl,
    head,
    body,
    title: "Transactions | Monarch",
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    getElementById: (id) => docEl.querySelector(`#${id}`),
    querySelector: (sel) => docEl.querySelector(sel),
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    addEventListener() {},
  };

  let rafSeq = 0;
  const pendingRafs = new Map();
  const flushRafs = (limit = 10) => {
    let n = 0;
    while (pendingRafs.size > 0 && n < limit) {
      n += 1;
      const entries = Array.from(pendingRafs.entries());
      pendingRafs.clear();
      for (const [, fn] of entries) fn(performance.now());
    }
  };

  const mockTransactions = normalizeAnalyticsTransactions([
    { id: "t1", date: "2026-01-04", amount: -6.0, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "t2", date: "2026-01-12", amount: -6.5, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "t3", date: "2026-02-02", amount: -6.0, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "t4", date: "2026-02-18", amount: -6.25, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "t5", date: "2026-03-04", amount: -6.5, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "t6", date: "2026-03-14", amount: -6.0, merchant: { name: "Tatte Bakery" }, category: { name: "Coffee" } },
    { id: "t7", date: "2026-01-15", amount: -85.0, merchant: { name: "Amazon" }, category: { name: "Shopping" } },
    { id: "t8", date: "2026-02-15", amount: -92.0, merchant: { name: "Amazon" }, category: { name: "Shopping" } },
    { id: "t9", date: "2026-03-10", amount: -1450.0, merchant: { name: "Delta Air Lines" }, category: { name: "Travel" } },
  ]);

  const win = {
    location: {
      get pathname() { return loc.pathname; },
      get search() { return loc.search; },
      assign(u) { pushedUrl = u; },
    },
    history: {
      pushState(_s, _t, url) {
        pushedUrl = url;
        const parsed = new URL(url, "https://app.monarch.com");
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of winListeners.get(evt.type) || []) fn(evt);
    },
    getComputedStyle() {
      return { backgroundColor: "rgb(20, 20, 19)", padding: "8px 12px", borderRadius: "10px", fontSize: "14px", fontWeight: "500" };
    },
    matchMedia() {
      return { matches: false };
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    PopStateEvent: class PopStateEvent { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
    requestAnimationFrame(fn) {
      rafSeq += 1;
      pendingRafs.set(rafSeq, fn);
      return rafSeq;
    },
    cancelAnimationFrame(id) {
      pendingRafs.delete(id);
    },
    chrome: {
      runtime: {
        id: "milkweed-test-id",
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          if (msg.type === "MONARCH_ANALYTICS_FETCH_TRANSACTIONS") {
            return {
              ok: true,
              startDate: "2026-01-01",
              endDate: "2026-03-31",
              daysBack: msg.daysBack,
              truncated: false,
              transactions: mockTransactions,
            };
          }
          return { ok: true };
        },
      },
    },
    URL,
    Date,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Object,
    Promise,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(src, sandbox, { filename: "monarchMilkweedPage.js" });
  flushRafs();

  // 1. Left-sidebar Milkweed nav link mounts right after Map nav item
  const hubNav = doc.getElementById("milkweed-sidebar-hub-nav");
  assert.ok(hubNav, "Milkweed left-sidebar link must mount");
  assert.equal(mapNavHost.nextSibling, hubNav, "Milkweed nav should appear adjacent to Map nav in left sidebar");
  const hubLink = hubNav.querySelector("a");
  assert.equal(hubLink.getAttribute("href"), "/transactions?view=milkweed");
  assert.match(hubLink.textContent, /Milkweed/);

  // 2. Click Milkweed link -> navigates to /transactions?view=milkweed and renders Vendors Over Time
  hubLink.click();
  flushRafs();
  await new Promise((r) => setTimeout(r, 15));
  flushRafs();

  assert.equal(pushedUrl, "/transactions?view=milkweed");
  assert.equal(doc.title, "Milkweed | Monarch");
  assert.equal(nativeTxFeed.getAttribute("data-milkweed-hidden-hub-native"), "1");
  assert.ok(sentMessages.some((m) => m.type === "MONARCH_ANALYTICS_FETCH_TRANSACTIONS"));

  const page = doc.getElementById("milkweed-analytics-page");
  assert.ok(page, "Milkweed analytics page must mount in main");
  const vendorsCard = doc.getElementById("mw-vendors-card");
  assert.ok(vendorsCard, "Vendors Over Time card must render by default");
  const polylines = vendorsCard.querySelectorAll("polyline");
  assert.equal(polylines.length, 3, "Should render polylines for top 3 vendors");

  // Toggle a vendor pill to hide it -> polyline count drops to 2
  const pills = vendorsCard.querySelectorAll(".mw-ven-pill");
  assert.equal(pills.length, 3);
  pills[0].click();
  const afterHidePolylines = doc.getElementById("mw-vendors-card").querySelectorAll("polyline");
  assert.equal(afterHidePolylines.length, 2, "Clicking a vendor legend pill should hide that line");

  // 3. Switch to Animated Merchant Leaderboard mode
  const lbTab = doc.getElementById("mw-hub-tab-leaderboard");
  assert.ok(lbTab);
  lbTab.click();
  flushRafs();

  const lbCard = doc.getElementById("mw-leaderboard-card");
  assert.ok(lbCard, "Leaderboard card must render when Leaderboard tab is active");

  // Play button must NOT set aria-pressed (WCAG / motion guidance when label toggles Play <-> Pause)
  const playBtn = doc.getElementById("mw-lb-play-btn");
  assert.ok(playBtn);
  assert.equal(playBtn.textContent, "Play");
  assert.equal(playBtn.getAttribute("aria-pressed"), null);

  // Scrubber is native <input type="range"> with live aria-valuetext
  const scrubber = doc.getElementById("mw-lb-scrubber");
  assert.ok(scrubber);
  assert.equal(scrubber.type, "range");
  assert.ok(scrubber.getAttribute("aria-valuetext"), "Scrubber must expose formatted date in aria-valuetext");

  // Initially ranked by $ Spend -> Delta Air Lines ($1,450) is #1
  const stage = doc.getElementById("mw-lb-stage");
  const findRowByKey = (key) => stage.querySelectorAll(".mw-lb-row").find((r) => r.getAttribute("data-merchant-key") === key);
  const deltaSpendRow = findRowByKey("delta air lines");
  const tatteSpendRow = findRowByKey("tatte bakery");
  assert.ok(deltaSpendRow && tatteSpendRow);
  assert.equal(deltaSpendRow.querySelector(".mw-lb-rank").textContent, "1", "Delta ($1,450) should be rank #1 under $ Spend");
  assert.match(deltaSpendRow.querySelector(".mw-lb-val").textContent, /^\$1,450/);

  // Bottom bar toggle: switch to # Transactions -> Tatte Bakery (6 txns) swaps to #1!
  const bottomBar = doc.getElementById("mw-lb-bottom-bar");
  assert.ok(bottomBar, "Bottom toggle bar must exist");
  const countBtn = doc.getElementById("mw-lb-metric-count");
  const spendBtn = doc.getElementById("mw-lb-metric-spend");
  assert.ok(countBtn && spendBtn);
  assert.equal(spendBtn.getAttribute("aria-pressed"), "true");
  assert.equal(countBtn.getAttribute("aria-pressed"), "false");

  countBtn.click();
  flushRafs(25);

  assert.equal(countBtn.getAttribute("aria-pressed"), "true");
  assert.equal(spendBtn.getAttribute("aria-pressed"), "false");
  assert.equal(tatteSpendRow.querySelector(".mw-lb-rank").textContent, "1", "Tatte Bakery (6 txns) must swap to rank #1 under # Transactions");
  assert.equal(tatteSpendRow.querySelector(".mw-lb-val").textContent, "6 txns");

  // Play button starts animation and changes label to Pause (still no aria-pressed)
  playBtn.click();
  assert.equal(playBtn.textContent, "Pause");
  assert.equal(playBtn.getAttribute("aria-pressed"), null);
  playBtn.click();
  assert.equal(playBtn.textContent, "Play");
  assert.ok(doc.getElementById("mw-lb-record-video"), "Record Video button must appear on Leaderboard");

  // Switch back to Vendors tab and verify $ Spend + Log scale toggles update the SVG axis
  doc.getElementById("mw-hub-tab-vendors").click();
  const spendMetricBtn = doc.getElementById("mw-ven-metric-spend");
  const logScaleBtn = doc.getElementById("mw-ven-scale-log");
  assert.ok(spendMetricBtn && logScaleBtn, "Vendors chart must include $ Spend and Log scale toggles");
  spendMetricBtn.click();
  assert.equal(doc.getElementById("mw-ven-metric-spend").getAttribute("aria-pressed"), "true");
  logScaleBtn.click();
  assert.equal(doc.getElementById("mw-ven-scale-log").getAttribute("aria-pressed"), "true");
  assert.match(doc.getElementById("mw-vendors-card").textContent, /Spend \(\$\) \(log\)/);

  // 4. Navigate back to /transactions -> clean teardown
  win.history.pushState({}, "", "/transactions");
  win.dispatchEvent(new sandbox.PopStateEvent("popstate"));
  flushRafs();
  assert.equal(doc.getElementById("milkweed-analytics-page"), null);
  assert.equal(nativeTxFeed.getAttribute("data-milkweed-hidden-hub-native"), null);
  assert.equal(doc.title, "Transactions | Monarch");
});

test("Maps tab groups in-person purchases by place and ranks by spend", async () => {
  const { groupPurchasePlaces } = await import("../extension/src/popup/mapsView.js");
  const places = groupPurchasePlaces([
    { merchant: "Tatte", label: "Boston, MA", lat: 42.3601, lng: -71.0589, spend: 10 },
    { merchant: "Flour", label: "Boston, MA", lat: 42.3601, lng: -71.0589, spend: 20 },
    { merchant: "Costco", label: "Danvers, MA", lat: 42.5751, lng: -70.9301, spend: 300 },
    { merchant: "Netflix", label: "Online", lat: 37.3, lng: -122, spend: 15, isOnline: true },
    { merchant: "Refund", label: "Boston, MA", lat: 42.3601, lng: -71.0589, spend: 0 },
    { merchant: "Nowhere", label: "?", lat: null, lng: null, spend: 5 },
  ]);
  assert.equal(places.length, 2);
  assert.equal(places[0].label, "Danvers, MA");
  assert.equal(places[1].count, 2);
  assert.equal(places[1].spend, 30);
  assert.deepEqual(places[1].topMerchants, ["Flour", "Tatte"]);
});

test("Maps tab supports 5 years / All time ranges and rotates sort through distance near/far, qty high/low, amount high/low", async () => {
  const {
    RANGES,
    PROVIDERS,
    MAP_SORT_MODES,
    nextMapSortMode,
    sortPurchasePlaces,
    haversineMiles,
    computeFitView,
  } = await import("../extension/src/popup/mapsView.js");

  assert.ok(RANGES.some(([v, l]) => v === "1825" && l === "5 years"));
  assert.ok(RANGES.some(([v, l]) => v === "all" && l === "All time"));
  assert.equal(PROVIDERS[0][0], "esri");
  assert.ok(PROVIDERS.some(([v, l]) => v === "esri-street" && l === "Street Map"));

  const fittedGlobal = computeFitView(
    [
      { lat: 37.7749, lng: -122.4194 },
      { lat: 48.8566, lng: 2.3522 },
    ],
    426,
    715
  );
  assert.ok(fittedGlobal.zoom < 3, `Transatlantic fit must zoom out instead of clamping to 12 (got ${fittedGlobal.zoom})`);

  // Full 6-mode rotation wraps cleanly back around
  const expectedOrder = ["distance_asc", "distance_desc", "count_desc", "count_asc", "spend_desc", "spend_asc"];
  assert.deepEqual(MAP_SORT_MODES.map((m) => m.key), expectedOrder);
  let cur = expectedOrder[0];
  for (let i = 1; i <= expectedOrder.length; i++) {
    cur = nextMapSortMode(cur);
    assert.equal(cur, expectedOrder[i % expectedOrder.length]);
  }

  // Distance, count, and spend sort behavior from current location (Boston center)
  const origin = { lat: 42.3601, lng: -71.0589 };
  const sample = [
    { key: "sf", label: "San Francisco", lat: 37.7749, lng: -122.4194, count: 8, spend: 400 },
    { key: "cambridge", label: "Cambridge", lat: 42.3736, lng: -71.1097, count: 2, spend: 900 },
    { key: "ny", label: "New York", lat: 40.7128, lng: -74.006, count: 5, spend: 150 },
  ];
  assert.ok(haversineMiles(origin.lat, origin.lng, 42.3736, -71.1097) < 5);

  assert.deepEqual(sortPurchasePlaces(sample, "distance_asc", origin).map((p) => p.key), ["cambridge", "ny", "sf"]);
  assert.deepEqual(sortPurchasePlaces(sample, "distance_desc", origin).map((p) => p.key), ["sf", "ny", "cambridge"]);
  assert.deepEqual(sortPurchasePlaces(sample, "count_desc", origin).map((p) => p.key), ["sf", "ny", "cambridge"]);
  assert.deepEqual(sortPurchasePlaces(sample, "count_asc", origin).map((p) => p.key), ["cambridge", "ny", "sf"]);
  assert.deepEqual(sortPurchasePlaces(sample, "spend_desc", origin).map((p) => p.key), ["cambridge", "sf", "ny"]);
  assert.deepEqual(sortPurchasePlaces(sample, "spend_asc", origin).map((p) => p.key), ["ny", "sf", "cambridge"]);
});

test("vendorAnalytics handles unsorted transactions accurately and scopes totalTransactions to active window", () => {
  const unsorted = [
    { id: "3", date: "2026-03-15", amount: -30, spend: 30, merchant: "Whole Foods", merchantKey: "whole foods", category: "Groceries", isTransfer: false },
    { id: "1", date: "2026-01-10", amount: -12, spend: 12, merchant: "Tatte", merchantKey: "tatte", category: "Coffee", isTransfer: false },
    { id: "2", date: "2026-02-20", amount: -45, spend: 45, merchant: "Whole Foods", merchantKey: "whole foods", category: "Groceries", isTransfer: false },
  ];
  const timeline = buildVendorTimelineSeries(unsorted, { bucketMode: "month" });
  assert.equal(timeline.startDate, "2026-01-10");
  assert.equal(timeline.endDate, "2026-03-15");
  assert.equal(timeline.buckets.length, 3);
  assert.equal(timeline.totalTransactions, 3);

  const clipped = buildVendorTimelineSeries(unsorted, {
    startDate: "2026-02-01",
    endDate: "2026-03-31",
    bucketMode: "month",
  });
  assert.equal(clipped.totalTransactions, 2, "Out-of-window rows must not inflate totalTransactions");

  const lb = buildMerchantLeaderboardFrames(unsorted);
  assert.equal(lb.startDate, "2026-01-10");
  assert.equal(lb.endDate, "2026-03-15");
  assert.ok(lb.frames.length >= 2);
});

test("vendorAnalytics excludes generic bank/card fee rows while keeping real coffee/retail merchants", () => {
  const normalized = normalizeAnalyticsTransactions([
    { id: "f1", date: "2026-02-01", amount: -1.5, merchant: { name: "Fee" }, category: { name: "Fees" } },
    { id: "f2", date: "2026-02-02", amount: -3.0, merchant: { name: "Foreign Transaction Fee" }, category: { name: "Shopping" } },
    { id: "c1", date: "2026-02-03", amount: -6.25, merchant: { name: "Coffee Shop" }, category: { name: "Coffee" } },
  ]);
  const timeline = buildVendorTimelineSeries(normalized, { bucketMode: "month" });
  assert.deepEqual(
    timeline.vendors.map((v) => v.name),
    ["Coffee Shop"],
    "Generic bank fees must be filtered out without affecting Coffee Shop"
  );
});
