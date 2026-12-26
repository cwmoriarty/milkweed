import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  extractTransactionLocationClue,
  resolveTransactionLocations,
  inferHomeCentroid,
  searchLocalGazetteer,
} from "../extension/src/engine/locationResolver.js";
import { handleMonarchMapMessage } from "../extension/src/background/transactionMapBridge.js";
import { MonarchClient } from "../extension/src/clients/monarchClient.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../extension");

test("locationResolver extracts cities, towns, ZIPs, transit, airports, international places, and separates online/HQ charges", () => {
  const boston = extractTransactionLocationClue({
    merchant: "Tatte Bakery",
    plaidName: "SQ *TATTE BAKERY BOSTON MA",
    category: "Restaurants",
  });
  assert.equal(boston.isOnline, false);
  assert.equal(boston.source, "parsed_city");
  assert.equal(boston.label, "Boston, MA");
  assert.ok(Math.abs(boston.lat - 42.3601) < 0.05);

  // Small town not in top-250 gazetteer -> extracts town + state fallback + OSM geocode candidate
  const smallTown = extractTransactionLocationClue({
    merchant: "Harbor Coffee",
    plaidName: "TST* HARBOR COFFEE HALF MOON BAY CA",
    category: "Coffee Shops",
  });
  assert.equal(smallTown.isOnline, false);
  assert.equal(smallTown.region, "CA");
  assert.ok(Number.isFinite(smallTown.lat), "Should have immediate state centroid fallback");
  assert.equal(smallTown.geocodeCandidate?.refinesExisting, false);
  assert.match(smallTown.geocodeCandidate?.query || "", /CA, USA/);

  // Costco physical warehouse is physical, NOT online
  const costco = extractTransactionLocationClue({
    merchant: "Costco",
    plaidName: "COSTCO WHSE #0301 DANVERS MA 01923",
    category: "Groceries",
  });
  assert.equal(costco.isOnline, false);
  assert.equal(costco.label, "Danvers, MA");

  // Amazon / Apple / Netflix billing HQ cities are flagged as online
  const amzn = extractTransactionLocationClue({
    merchant: "Amazon",
    plaidName: "AMZN Mktp US*2A9B8 SEATTLE WA",
    category: "Shopping",
  });
  assert.equal(amzn.isOnline, true);

  const apple = extractTransactionLocationClue({
    merchant: "Apple",
    plaidName: "APPLE.COM/BILL 866-712-7753 CA",
    category: "Subscriptions",
  });
  assert.equal(apple.isOnline, true);

  // Regional transit & airport cues
  const mbta = extractTransactionLocationClue({
    merchant: "MBTA",
    plaidName: "MBTA CHARLIECARD",
    category: "Public Transit",
  });
  assert.equal(mbta.source, "parsed_transit");
  assert.equal(mbta.label, "Boston, MA");

  const airport = extractTransactionLocationClue({
    merchant: "Delta Air Lines",
    plaidName: "DELTA AIR 00623456 BOS TERMINAL A",
    category: "Travel",
  });
  assert.equal(airport.source, "parsed_airport");
  assert.match(airport.label, /BOS/);

  // International city
  const paris = extractTransactionLocationClue({
    merchant: "Cafe de Flore",
    plaidName: "CAFE DE FLORE PARIS FR",
    category: "Restaurants",
  });
  assert.equal(paris.label, "Paris, France");
  assert.ok(Math.abs(paris.lat - 48.8566) < 0.05);

  // Raw Monarch GraphQL nested { merchant: { name }, category: { name } } object shape + bare unique major city
  const nestedLondon = extractTransactionLocationClue({
    merchant: { name: "Tate Modern" },
    plaidName: "TATE MODERN LONDON",
    category: { name: "Entertainment" },
  });
  assert.equal(nestedLondon.label, "London, UK");
  assert.equal(nestedLondon.isTransfer, false);

  // Local gazetteer search
  const hits = searchLocalGazetteer("Boston");
  assert.ok(hits.some((h) => h.label === "Boston, MA"));
});

test("resolveTransactionLocations infers home centroid, biases bare merchants to travel-day proximity, and applies overrides + cache", () => {
  const txs = [
    // Home cluster around Boston/Danvers
    { id: "t1", date: "2026-11-01", amount: -12.5, merchant: { name: "Tatte" }, plaidName: "SQ *TATTE BOSTON MA", category: { name: "Dining" } },
    { id: "t2", date: "2026-11-02", amount: -88.0, merchant: { name: "Costco" }, plaidName: "COSTCO WHSE #0301 DANVERS MA", category: { name: "Groceries" } },
    { id: "t3", date: "2026-11-03", amount: -24.0, merchant: { name: "Flour" }, plaidName: "TST* FLOUR CAMBRIDGE MA", category: { name: "Dining" } },
    // Bare local merchant at home (no city in plaidName)
    { id: "t4", date: "2026-11-04", amount: -45.0, merchant: { name: "Joe's Pizza" }, plaidName: "TST* JOE'S PIZZA #4", category: { name: "Dining" } },
    // Trip to San Francisco on Nov 20 -> bare merchant on Nov 21 should bias to SF, NOT Boston!
    { id: "t5", date: "2026-11-20", amount: -62.0, merchant: { name: "Tartine" }, plaidName: "SQ *TARTINE BAKERY SAN FRANCISCO CA", category: { name: "Dining" } },
    { id: "t6", date: "2026-11-21", amount: -18.0, merchant: { name: "Sightglass Coffee" }, plaidName: "SQ *SIGHTGLASS COFFEE", category: { name: "Coffee" } },
    // Transfer excluded from physical spending
    { id: "t7", date: "2026-11-22", amount: -1500.0, merchant: { name: "Chase Autopay" }, plaidName: "CHASE CREDIT CRD AUTOPAY", category: { name: "Credit Card Payment" } },
    // Pending & positive refund/deposit rows must be dropped from spending map
    { id: "t8", date: "2026-11-23", amount: -40.0, pending: true, merchant: { name: "Pending Bistro" }, plaidName: "PENDING BISTRO BOSTON MA", category: { name: "Dining" } },
    { id: "t9", date: "2026-11-24", amount: 55.0, merchant: { name: "Refund Store" }, plaidName: "REFUND BOSTON MA", category: { name: "Shopping" } },
  ];

  const home = inferHomeCentroid([
    { lat: 42.36, lng: -71.06, source: "parsed_city", isOnline: false, isTransfer: false },
    { lat: 42.57, lng: -70.93, source: "parsed_city", isOnline: false, isTransfer: false },
    { lat: 37.77, lng: -122.42, source: "parsed_city", isOnline: false, isTransfer: false },
  ]);
  assert.ok(home && Math.abs(home.lat - 42.46) < 0.25, "Densest 1° cluster should select Boston area over single SF trip");

  const res = resolveTransactionLocations(txs, {
    overrides: {
      "merchant:joe s pizza": { lat: 42.5584, lng: -70.88, label: "Joe's Pizza, Beverly, MA" },
    },
  });

  assert.ok(res.homeCenter && Math.abs(res.homeCenter.lat - 42.4) < 0.3);
  const joes = res.transactions.find((t) => t.id === "t4");
  assert.equal(joes.source, "custom");
  assert.equal(joes.label, "Joe's Pizza, Beverly, MA");

  const sfBare = res.pendingGeocodes.find((p) => p.query === "Sightglass Coffee");
  assert.ok(sfBare, "Unlocated SF trip merchant must appear in pendingGeocodes");
  assert.ok(Math.abs(sfBare.biasLat - 37.7749) < 0.1, "Travel-day bare merchant must bias toward San Francisco, not home");

  const transfer = res.transactions.find((t) => t.id === "t7");
  assert.equal(transfer.isTransfer, true);
  assert.equal(res.transactions.some((t) => t.id === "t8" || t.id === "t9"), false, "Pending and positive credit rows must be excluded");
});

test("transactionMapBridge fetches transactions, proxies tiles with LRU cache, runs rate-limited Nominatim batch, and saves overrides", async () => {
  const storeData = { monarch_token: "tok-map-test" };
  let permGranted = true;
  const progressEvents = [];
  const mockApi = {
    permissions: {
      contains: async () => permGranted,
    },
    storage: {
      local: {
        get: async (keys) => {
          if (typeof keys === "string") return { [keys]: storeData[keys] };
          const out = {};
          for (const k of [].concat(keys || [])) if (k in storeData) out[k] = storeData[k];
          return out;
        },
        set: async (patch) => Object.assign(storeData, patch),
      },
    },
    tabs: {
      sendMessage: async (tabId, payload) => {
        progressEvents.push({ tabId, payload });
      },
    },
  };

  const origFetchRange = MonarchClient.prototype.fetchTransactionsInRange;
  MonarchClient.prototype.fetchTransactionsInRange = async () => ({
    rows: [
      { id: "tx-1", date: "2026-12-10", amount: -14.5, merchant: { name: "Tatte" }, plaidName: "SQ *TATTE BOSTON MA", category: { name: "Dining" }, account: { displayName: "Sapphire" } },
      { id: "tx-2", date: "2026-12-11", amount: -32.0, merchant: { name: "Local Roasters" }, plaidName: "SQ *LOCAL ROASTERS", category: { name: "Coffee" }, account: { displayName: "Sapphire" } },
    ],
    total: 2,
    truncated: false,
  });

  const fetchedUrls = [];
  const mockFetch = async (url) => {
    fetchedUrls.push(String(url));
    if (String(url).includes("nominatim.openstreetmap.org")) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            lat: "42.3712",
            lon: "-71.1189",
            name: "Local Roasters",
            address: { city: "Cambridge", state_code: "MA", country_code: "us" },
          },
        ],
      };
    }
    // Minimal >64 byte dummy PNG payload
    const bytes = new Uint8Array(80);
    bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes.buffer,
    };
  };

  try {
    // 1. Fetch & resolve transactions
    const fetchRes = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TRANSACTIONS", daysBack: 90, forceRefresh: true },
      { browserAPI: mockApi, fetchFn: mockFetch, nominatimIntervalMs: 0, senderTabId: 7 }
    );
    assert.equal(fetchRes.ok, true);
    assert.equal(fetchRes.transactions.length, 2);
    assert.equal(fetchRes.summary.physicalLocatedCount, 1);
    assert.equal(fetchRes.summary.unlocatedPhysicalCount, 1);
    assert.ok(fetchRes.pendingGeocodes.length >= 1);

    // 2. Geocode batch resolves unlocated merchant with bounded viewbox & caches permanently
    const localItem = fetchRes.pendingGeocodes.find((p) => p.query === "Local Roasters");
    assert.ok(localItem);
    const geoRes = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_GEOCODE_BATCH", items: [localItem] },
      { browserAPI: mockApi, fetchFn: mockFetch, nominatimIntervalMs: 0, senderTabId: 7 }
    );
    assert.equal(geoRes.ok, true);
    assert.equal(geoRes.completed, 1);
    assert.equal(geoRes.resolved[localItem.cacheKey]?.found, true);
    assert.equal(geoRes.resolved[localItem.cacheKey]?.label, "Local Roasters, Cambridge, MA");
    assert.ok(fetchedUrls.some((u) => u.includes("bounded=1") && u.includes("viewbox=")));
    assert.equal(progressEvents.length, 1);
    assert.equal(progressEvents[0].payload.type, "MILKWEED_MAP_GEOCODE_PROGRESS");
    assert.ok(storeData.milkweed_geocode_cache_v1[localItem.cacheKey]?.found);

    // 3. Tile proxy defaults to ArcGIS Esri (avoiding OSM 403 block PNGs) and caches on second request
    const tile1 = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TILE", z: 10, x: 309, y: 378, style: "dark" },
      { browserAPI: mockApi, fetchFn: mockFetch }
    );
    assert.equal(tile1.ok, true);
    assert.match(tile1.dataUrl, /^data:image\/png;base64,/);
    assert.ok(fetchedUrls.some((u) => u.includes("server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/10/378/309")));
    assert.ok(!fetchedUrls.some((u) => u.includes("cartocdn.com")), "Must not use Carto");
    const tile2 = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TILE", z: 10, x: 309, y: 378, style: "dark" },
      { browserAPI: mockApi, fetchFn: mockFetch }
    );
    assert.equal(tile2.cached, true);
    const osmTile = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TILE", z: 10, x: 309, y: 378, style: "dark", provider: "osm" },
      { browserAPI: mockApi, fetchFn: mockFetch }
    );
    assert.equal(osmTile.ok, true);
    assert.ok(fetchedUrls.some((u) => u.startsWith("https://tile.openstreetmap.org/10/309/378.png")));

    // 4. Manual override persistence
    const ovRes = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_SET_OVERRIDE", scope: "merchant", key: "local roasters", lat: 42.35, lng: -71.05, label: "Local Roasters HQ" },
      { browserAPI: mockApi }
    );
    assert.equal(ovRes.ok, true);
    assert.equal(storeData.milkweed_merchant_location_overrides_v1["merchant:local roasters"].label, "Local Roasters HQ");

    // 5. Missing optional permission returns needsPermission cleanly
    permGranted = false;
    const deniedTile = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TILE", z: 5, x: 9, y: 11, style: "light" },
      { browserAPI: mockApi, fetchFn: mockFetch }
    );
    assert.equal(deniedTile.ok, false);
    assert.equal(deniedTile.needsPermission, true);

    // 6. Supports "all" (All time) range and Esri ArcGIS tile provider
    permGranted = true;
    const allRes = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TRANSACTIONS", daysBack: "all", forceRefresh: true },
      { browserAPI: mockApi, fetchFn: mockFetch, nominatimIntervalMs: 0, senderTabId: 7 }
    );
    assert.equal(allRes.ok, true);
    assert.equal(allRes.startDate, "2000-01-01");

    const esriTile = await handleMonarchMapMessage(
      { type: "MONARCH_MAP_FETCH_TILE", z: 10, x: 309, y: 378, style: "dark", provider: "esri" },
      { browserAPI: mockApi, fetchFn: mockFetch }
    );
    assert.equal(esriTile.ok, true);
    assert.ok(fetchedUrls.some((u) => u.includes("server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/10/378/309")));
  } finally {
    MonarchClient.prototype.fetchTransactionsInRange = origFetchRange;
  }
});

test("monarchTransactionMap.js uses no innerHTML, adds Monarch sidebar Map tab, renders heat map + calendar + locations, and tears down cleanly", async () => {
  const mapSrc = fs.readFileSync(
    path.join(EXT_DIR, "src/content/monarchTransactionMap.js"),
    "utf8"
  );
  assert.doesNotMatch(mapSrc, /\.innerHTML\s*=/, "monarchTransactionMap.js must never use innerHTML");

  const sentMessages = [];
  const winListeners = new Map();
  let pushedUrl = null;
  let runtimeMsgListener = null;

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
      title: "",
      hidden: false,
      disabled: false,
      width: 760,
      height: 520,
      scrollWidth: 300,
      clientWidth: 300,
      scrollLeft: 0,
      isConnected: true,
      children: [],
      parentElement: null,
      classList: {
        add() {},
        remove() {},
        toggle() {},
      },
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
        child.parentElement = this.parentElement;
        const idx = this.parentElement.children.indexOf(this);
        if (pos === "afterend" && idx !== -1) this.parentElement.children.splice(idx + 1, 0, child);
        else this.parentElement.children.push(child);
        return child;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
          this.parentElement = null;
        }
      },
      get nextSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
      },
      getBoundingClientRect() {
        return { left: 12, top: 10, right: 772, bottom: 530, width: 220, height: 40 };
      },
      closest(sel) {
        const parts = String(sel).split(",").map((s) => s.trim()).filter(Boolean);
        let cur = this;
        while (cur) {
          if (parts.some((p) => matchesSimple(cur, p))) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(s) { return queryAll(this, s)[0] || null; },
      querySelectorAll(s) { return queryAll(this, s); },
      getContext() {
        return {
          save() {},
          restore() {},
          setTransform() {},
          clearRect() {},
          fillRect() {},
          beginPath() {},
          moveTo() {},
          lineTo() {},
          closePath() {},
          arc() {},
          rect() {},
          fill() {},
          stroke() {},
          setLineDash() {},
          fillText() {},
          measureText: (t) => ({ width: String(t).length * 6 }),
          createRadialGradient: () => ({ addColorStop() {} }),
          getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
          putImageData() {},
          drawImage() {},
        };
      },
    };
    return node;
  }

  function walkAll(root) {
    const out = [];
    for (const c of root.children || []) out.push(c, ...walkAll(c));
    return out;
  }
  function matchesSimple(el, sel) {
    if (sel.startsWith("#")) return el.id === sel.slice(1);
    if (sel.startsWith(".")) return String(el.className || "").split(/\s+/).includes(sel.slice(1));
    const m = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)="([^"]*)"\]$/i);
    if (m) return (!m[1] || el.tagName === m[1].toUpperCase()) && el.getAttribute(m[2]) === m[3];
    return el.tagName === sel.toUpperCase();
  }
  function queryAll(root, list) {
    const parts = String(list).split(",").map((s) => s.trim()).filter(Boolean);
    return walkAll(root).filter((el) => parts.some((p) => matchesSimple(el, p)));
  }

  const docEl = makeNode("html");
  docEl.setAttribute("data-theme", "dark");
  const head = makeNode("head");
  const body = makeNode("body");
  const sidebar = makeNode("div");
  const txNav = makeNode("a");
  txNav.setAttribute("href", "/transactions");
  txNav.textContent = "Transactions";
  sidebar.appendChild(txNav);

  const main = makeNode("main");
  const nativeTxList = makeNode("div");
  nativeTxList.textContent = "Native Monarch Transactions";
  main.appendChild(nativeTxList);
  body.append(sidebar, main);
  docEl.append(head, body);

  const ctx = vm.createContext({
    console,
    Promise,
    Date,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    JSON,
    Math,
    Uint8ClampedArray,
    devicePixelRatio: 1,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    PopStateEvent: class { constructor(type) { this.type = type; } },
    history: {
      pushState(_s, _t, url) {
        pushedUrl = url;
        const [p, q] = String(url).split("?");
        ctx.location.pathname = p;
        ctx.location.search = q ? `?${q}` : "";
      },
    },
    browser: {
      runtime: {
        id: "milkweed-ext",
        sendMessage: (msg) => {
          sentMessages.push(msg);
          if (msg?.type === "MONARCH_MAP_FETCH_TRANSACTIONS") {
            return Promise.resolve({
              ok: true,
              startDate: "2026-11-01",
              endDate: "2026-12-19",
              hasGeocodePermission: true,
              hasTilePermission: false,
              homeCenter: { lat: 42.3601, lng: -71.0589 },
              transactions: [
                {
                  id: "tx-bos-1",
                  date: "2026-12-10",
                  amount: -28.5,
                  spend: 28.5,
                  merchant: "Tatte Bakery",
                  merchantKey: "tatte bakery",
                  plaidName: "SQ *TATTE BAKERY BOSTON MA",
                  notes: "",
                  category: "Dining",
                  lat: 42.3601,
                  lng: -71.0589,
                  label: "Boston, MA",
                  precision: "city",
                  source: "parsed_city",
                  isOnline: false,
                  isTransfer: false,
                  geocodeKey: null,
                },
                {
                  id: "tx-unloc-2",
                  date: "2026-12-12",
                  amount: -42.0,
                  spend: 42.0,
                  merchant: "Neighborhood Cafe",
                  merchantKey: "neighborhood cafe",
                  plaidName: "SQ *NEIGHBORHOOD CAFE",
                  notes: "",
                  category: "Coffee",
                  lat: null,
                  lng: null,
                  label: "",
                  precision: "none",
                  source: "unlocated",
                  isOnline: false,
                  isTransfer: false,
                  geocodeKey: "merchant:neighborhood cafe@42.4,-71.1",
                },
              ],
              pendingGeocodes: [
                {
                  cacheKey: "merchant:neighborhood cafe@42.4,-71.1",
                  query: "Neighborhood Cafe",
                  needsLocalBias: true,
                  biasLat: 42.3601,
                  biasLng: -71.0589,
                  totalSpend: 42.0,
                  txCount: 1,
                },
              ],
            });
          }
          if (msg?.type === "MONARCH_MAP_GEOCODE_BATCH") {
            return Promise.resolve({
              ok: true,
              completed: 1,
              total: 1,
              resolved: {
                "merchant:neighborhood cafe@42.4,-71.1": {
                  found: true,
                  lat: 42.3736,
                  lng: -71.1097,
                  label: "Neighborhood Cafe, Cambridge, MA",
                  precision: "poi",
                },
              },
            });
          }
          return Promise.resolve({ ok: true });
        },
        onMessage: { addListener(fn) { runtimeMsgListener = fn; } },
      },
    },
    location: { pathname: "/dashboard", search: "", hostname: "app.monarch.com" },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of winListeners.get(evt.type) || []) fn(evt);
    },
    getComputedStyle: () => ({}),
    matchMedia: () => ({ matches: true }),
    document: {
      title: "Dashboard | Monarch",
      head,
      body,
      documentElement: docEl,
      getElementById: (id) => walkAll(docEl).find((el) => el.id === id) || null,
      createElement: (tag) => makeNode(tag),
      createElementNS: (_ns, tag) => makeNode(tag),
      querySelector: (s) => queryAll(docEl, s)[0] || null,
      querySelectorAll: (s) => queryAll(docEl, s),
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(mapSrc, ctx);
  await new Promise((r) => setTimeout(r, 15));

  // 1. Sidebar Map nav item mounts right after Transactions
  const mapNavHost = ctx.document.getElementById("milkweed-sidebar-map-nav");
  assert.ok(mapNavHost, "Map nav item must mount in Monarch's left sidebar");
  assert.equal(txNav.nextSibling, mapNavHost);
  const mapLink = mapNavHost.querySelector(".mw-map-nav-link");
  assert.equal(mapLink.getAttribute("href"), "/transactions?view=milkweed-map");

  // 2. Clicking Map opens the full in-Monarch Map workspace with calendar heat map + map canvas + location list
  mapLink.click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(pushedUrl, "/transactions?view=milkweed-map");
  assert.equal(docEl.getAttribute("data-milkweed-map-route"), "1");
  assert.equal(ctx.document.title, "Map | Monarch");
  assert.equal(nativeTxList.getAttribute("data-milkweed-hidden-map-native"), "1");

  const page = ctx.document.getElementById("milkweed-transaction-map-page");
  assert.ok(page, "Map page must mount inside <main>");
  assert.ok(ctx.document.getElementById("mw-map-calendar-strip"), "Daily calendar heat map must render");
  assert.ok(page.querySelector(".mw-map-canvas"), "Slippy map canvas must render");
  assert.match(page.textContent, /Boston, MA/);
  assert.match(page.textContent, /1 place · 1 unlocated/);

  // 3. Clicking Locate runs opt-in OSM geocode batch and updates the page to 2 places · 0 unlocated
  const locateBtn = ctx.document.getElementById("mw-map-locate-btn");
  assert.ok(locateBtn, "Locate button must appear when pending OSM lookups exist");
  locateBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sentMessages.some((m) => m.type === "MONARCH_MAP_GEOCODE_BATCH"));
  assert.match(page.textContent, /2 places · 0 unlocated/);
  assert.match(page.textContent, /Neighborhood Cafe, Cambridge, MA/);

  // Verify OpenStreetMap option, Save PNG button, coords badge, direct Google Maps links, and 6-mode rotating sort
  const providerSel = ctx.document.getElementById("mw-map-provider");
  assert.ok(providerSel);
  assert.ok(
    providerSel.children.some((o) => o.value === "osm" && /OpenStreetMap/i.test(o.textContent)),
    "In-Monarch Map provider dropdown must include OpenStreetMap"
  );
  assert.ok(ctx.document.getElementById("mw-map-export-png"), "Save PNG atlas export button must exist");
  assert.ok(page.querySelector(".mw-map-coords"), "Cartographic coordinate readout must render");
  assert.ok(page.querySelector(".mw-map-card-gmaps"), "Direct Google Maps link must appear on unexpanded place cards");

  const sortBtn = ctx.document.getElementById("mw-map-sort-btn");
  assert.ok(sortBtn, "Rotating sort button must exist in Places sidebar");
  assert.equal(sortBtn.textContent, "Sort: Amount High–Low");
  // Click 6 times to rotate cleanly through all 6 modes back to start
  const seenSortLabels = [sortBtn.textContent];
  for (let i = 0; i < 6; i++) {
    ctx.document.getElementById("mw-map-sort-btn").click();
    seenSortLabels.push(ctx.document.getElementById("mw-map-sort-btn").textContent);
  }
  assert.equal(seenSortLabels[0], seenSortLabels[6], "Sort button must wrap back around after 6 clicks");
  assert.ok(seenSortLabels.includes("Sort: Near → Far"));
  assert.ok(seenSortLabels.includes("Sort: Qty High–Low"));

  // Also test live progress message listener, persistent search input node, and non-destructive calendar day filter
  assert.equal(typeof runtimeMsgListener, "function");
  const searchBefore = ctx.document.getElementById("mw-map-search");
  assert.ok(searchBefore);
  searchBefore.value = "Boston";
  searchBefore.dispatch("input");
  const searchAfter = ctx.document.getElementById("mw-map-search");
  assert.equal(searchAfter, searchBefore, "Typing in #mw-map-search must preserve the live <input> element");
  searchBefore.value = "";
  searchBefore.dispatch("input");

  const calStrip = ctx.document.getElementById("mw-map-calendar-strip");
  const dec10Btn = calStrip.querySelectorAll("button").find((b) => b.getAttribute("data-date") === "2026-12-10");
  assert.ok(dec10Btn);
  dec10Btn.click();
  const calAfterDayClick = ctx.document.getElementById("mw-map-calendar-strip");
  const dec12AfterClick = calAfterDayClick.querySelectorAll("button").find((b) => b.getAttribute("data-date") === "2026-12-12");
  assert.notEqual(
    dec12AfterClick?.getAttribute("data-level"),
    "0",
    "Selecting one day on the calendar must not wipe out other active days' heat-map levels"
  );

  // 4. Navigating back to /transactions tears down the Map page and restores Monarch's native transactions view
  ctx.location.pathname = "/transactions";
  ctx.location.search = "";
  ctx.dispatchEvent(new ctx.CustomEvent("milkweed:location-change"));
  assert.equal(docEl.getAttribute("data-milkweed-map-route"), null);
  assert.equal(ctx.document.getElementById("milkweed-transaction-map-page"), null);
  assert.equal(nativeTxList.getAttribute("data-milkweed-hidden-map-native"), null);
  assert.equal(ctx.document.title, "Dashboard | Monarch");
});

test("locationResolver avoids brand-name city, ambiguous airport, and company-suffix false positives + mounts cleanly without <main>", async () => {
  // 1. False-positive guards
  const bww = extractTransactionLocationClue({
    merchant: "Buffalo Wild Wings",
    plaidName: "BUFFALO WILD WINGS #0123",
  });
  assert.equal(bww.source, "unlocated", "Buffalo Wild Wings must not geocode to Buffalo, NY");

  const bm = extractTransactionLocationClue({
    merchant: "Boston Market",
    plaidName: "BOSTON MARKET 442",
  });
  assert.equal(bm.source, "unlocated", "Boston Market must not geocode to Boston, MA");

  const uaSf = extractTransactionLocationClue({
    merchant: "United Airlines",
    plaidName: "UNITED AIRLINES SAN FRANCISCO",
  });
  assert.notEqual(uaSf.label, "San Diego Airport (SAN)", "SAN FRANCISCO must never false-match SAN airport");

  const roofing = extractTransactionLocationClue({
    merchant: "Acme Roofing Co",
    plaidName: "ACME ROOFING CO",
  });
  assert.equal(roofing.source, "unlocated", "ROOFING CO must not geocode to Colorado");

  // 2. Binary-search temporal bias still locates travel-day unlocated merchant accurately
  const travelBatch = resolveTransactionLocations([
    { id: "t1", date: "2026-06-10", amount: -20, merchant: { name: "Blue Bottle" }, plaidName: "BLUE BOTTLE SAN FRANCISCO CA" },
    { id: "t2", date: "2026-06-11", amount: -8, merchant: { name: "Corner Espresso" }, plaidName: "CORNER ESPRESSO" },
    { id: "t3", date: "2026-06-01", amount: -50, merchant: { name: "Tatte" }, plaidName: "TATTE BOSTON MA" },
    { id: "t4", date: "2026-06-02", amount: -40, merchant: { name: "Flour" }, plaidName: "FLOUR BOSTON MA" },
  ]);
  const espressoJob = travelBatch.pendingGeocodes.find((j) => /corner espresso/i.test(j.query));
  assert.ok(espressoJob, "Unlocated physical coffee shop must produce a pending geocode job");
  assert.ok(Math.abs(espressoJob.biasLat - 37.77) < 0.2, `Expected SF travel bias, got ${espressoJob.biasLat}`);

  // 3. <main>-less Monarch shell: Map mounts inside wide right-hand sibling, leaving left sidebar untouched
  const src = fs.readFileSync(
    path.resolve(__dirname, "../extension/src/content/monarchTransactionMap.js"),
    "utf8"
  );
  function mkEl(tag, rect) {
    const attrs = new Map();
    const styleProps = new Map();
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      children: [],
      parentElement: null,
      style: {
        setProperty(k, v) { styleProps.set(k, String(v)); },
        getPropertyValue(k) { return styleProps.get(k) || ""; },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === "id") this.id = String(v); if (k === "class") this.className = String(v); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener() {},
      appendChild(c) { c.parentElement = this; if (!this.children.includes(c)) this.children.push(c); return c; },
      append(...ns) { ns.forEach((n) => this.appendChild(n)); },
      replaceChildren(...ns) { this.children = []; ns.forEach((n) => this.appendChild(n)); },
      remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((x) => x !== this); },
      getBoundingClientRect() { return rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const ch of n.children || []) {
            if (sel === "main" && ch.tagName === "MAIN") out.push(ch);
            else if (sel.includes('a[href="/transactions"]') && ch.tagName === "A" && ch.getAttribute("href") === "/transactions") out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      closest() { return null; },
    };
    return el;
  }
  const rootEl = mkEl("div", { left: 0, width: 1440, right: 1440, top: 0, height: 900 });
  rootEl.id = "root";
  const shell = mkEl("div", { left: 0, width: 1440, right: 1440, top: 0, height: 900 });
  const leftRail = mkEl("div", { left: 0, width: 216, right: 216, top: 0, height: 900 });
  const txNav = mkEl("a", { left: 12, width: 192, right: 204, top: 120, height: 36 });
  txNav.setAttribute("href", "/transactions");
  leftRail.appendChild(txNav);
  const rightPane = mkEl("div", { left: 216, width: 1224, right: 1440, top: 0, height: 900 });
  const nativeContent = mkEl("div", { left: 216, width: 1224, right: 1440, top: 0, height: 900 });
  rightPane.appendChild(nativeContent);
  shell.append(leftRail, rightPane);
  rootEl.appendChild(shell);

  const docEl = mkEl("html");
  const head = mkEl("head");
  const body = mkEl("body", { left: 0, width: 1440, right: 1440, top: 0, height: 900 });
  body.appendChild(rootEl);

  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => { fn(0); return 1; },
    cancelAnimationFrame: () => {},
    window: null,
    document: {
      title: "Transactions | Monarch",
      documentElement: docEl,
      head,
      body,
      createElement: (t) => mkEl(t),
      createElementNS: (_ns, t) => mkEl(t),
      getElementById: (id) => {
        const find = (n) => {
          if (n.id === id) return n;
          for (const ch of n.children || []) { const r = find(ch); if (r) return r; }
          return null;
        };
        return find(head) || find(body);
      },
      querySelector: (s) => body.querySelector(s),
      querySelectorAll: (s) => body.querySelectorAll(s),
    },
    location: { pathname: "/transactions", search: "?view=milkweed-map" },
    history: { pushState() {} },
    addEventListener() {},
    dispatchEvent() {},
    getComputedStyle: () => ({ backgroundColor: "rgb(22,21,19)" }),
    browser: { runtime: { sendMessage: async () => ({ ok: true, transactions: [], pendingGeocodes: [] }), onMessage: { addListener() {} } } },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(src, ctx);

  const mapPage = ctx.document.getElementById("milkweed-transaction-map-page");
  assert.ok(mapPage, "Map page must mount even when Monarch omits <main>");
  assert.equal(mapPage.parentElement, rightPane, "Map page must mount inside the right content pane, never document.body");
  assert.equal(nativeContent.getAttribute("data-milkweed-hidden-map-native"), "1", "Native right-pane content must be hidden");
  assert.equal(leftRail.getAttribute("data-milkweed-hidden-map-native"), null, "Left sidebar must remain visible");
});
