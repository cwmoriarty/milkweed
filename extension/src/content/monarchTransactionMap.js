/**
 * Content Script for Monarch Money (`app.monarch.com` / `app.monarchmoney.com`):
 * Adds a "Map" tab in Monarch's left sidebar (and `/transactions` sub-navigation)
 * that opens `/transactions/map` with:
 *   1. A daily calendar spending heat map strip (click any day to filter)
 *   2. An interactive pan/zoom slippy map (CARTO street tiles via background proxy
 *      + instant built-in offline vector basemap fallback) with a geographic heat-map
 *      density overlay and clustered location pins
 *   3. A scrollable Locations / Transactions / Unlocated sidebar with raw bank clue
 *      inspection, opt-in OpenStreetMap search, and one-click manual pin overrides
 */

(function initMilkweedTransactionMap() {
  if (window.__milkweedTransactionMapInstalled) return;
  window.__milkweedTransactionMapInstalled = true;

  const browserAPI = globalThis.browser || globalThis.chrome;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const STYLE_ID = "milkweed-transaction-map-style";
  const STYLE_VERSION = "4";
  const SIDEBAR_MAP_NAV_ID = "milkweed-sidebar-map-nav";
  const MAP_TAB_LINK_ATTR = "data-milkweed-map-tab-link";
  const HIDDEN_NATIVE_MAP_ATTR = "data-milkweed-hidden-map-native";
  const MAP_HOST_ATTR = "data-milkweed-map-host";
  const MAP_PAGE_ID = "milkweed-transaction-map-page";
  const TILE_SIZE = 256;
  const MIN_ZOOM = 1.6;
  const MAX_ZOOM = 17.5;

  // Compact simplified world landmass polygons [ [ [lng, lat], ... ] ] for instant offline basemap
  const OFFLINE_LAND_POLYGONS = [
    // North America (simplified continental outline)
    [
      [-168, 65], [-162, 55], [-148, 60], [-136, 58], [-125, 49], [-124, 42], [-121, 35],
      [-117, 32], [-110, 24], [-105, 20], [-92, 15], [-83, 9], [-78, 9], [-84, 15],
      [-87, 21], [-90, 21], [-97, 26], [-94, 29], [-89, 29], [-84, 30], [-81, 25],
      [-80, 27], [-81, 31], [-76, 35], [-74, 40], [-70, 42], [-67, 45], [-60, 46],
      [-55, 52], [-64, 60], [-78, 62], [-95, 68], [-130, 70], [-156, 71], [-168, 65],
    ],
    // South America
    [
      [-78, 9], [-72, 11], [-61, 10], [-50, 2], [-35, -6], [-38, -14], [-43, -23],
      [-53, -34], [-65, -42], [-68, -54], [-74, -52], [-72, -37], [-71, -18], [-81, -5], [-78, 9],
    ],
    // Europe
    [
      [-9, 37], [-9, 43], [-2, 43], [-5, 48], [2, 51], [8, 54], [10, 58], [5, 61],
      [15, 68], [28, 70], [32, 65], [28, 60], [21, 55], [24, 47], [29, 41], [23, 37],
      [16, 38], [13, 45], [8, 44], [3, 42], [-5, 36], [-9, 37],
    ],
    // Great Britain & Ireland
    [[-6, 50], [-5, 55], [-2, 58], [1, 53], [1, 51], [-6, 50]],
    // Africa
    [
      [-17, 15], [-13, 28], [-6, 36], [10, 37], [32, 31], [43, 12], [51, 11],
      [41, -2], [40, -15], [32, -26], [20, -35], [15, -26], [12, -6], [9, 4], [-8, 5], [-17, 15],
    ],
    // Asia
    [
      [29, 41], [40, 42], [50, 40], [60, 50], [72, 70], [105, 74], [140, 72],
      [170, 66], [160, 55], [141, 53], [130, 42], [122, 38], [122, 31], [114, 22],
      [108, 12], [101, 13], [103, 2], [98, 8], [90, 22], [80, 10], [72, 20],
      [62, 25], [56, 26], [48, 30], [35, 31], [35, 36], [29, 41],
    ],
    // Japan
    [[130, 31], [136, 34], [141, 36], [145, 44], [140, 42], [136, 36], [130, 33], [130, 31]],
    // Australia
    [
      [114, -22], [129, -14], [136, -12], [143, -11], [153, -27], [150, -37],
      [140, -38], [131, -32], [115, -34], [114, -22],
    ],
  ];

  // Simplified US reference grid / major hub labels for offline basemap
  const OFFLINE_REF_LABELS = [
    { label: "Seattle", lat: 47.61, lng: -122.33, minZ: 3 },
    { label: "San Francisco", lat: 37.77, lng: -122.42, minZ: 3 },
    { label: "Los Angeles", lat: 34.05, lng: -118.24, minZ: 3 },
    { label: "Denver", lat: 39.74, lng: -104.99, minZ: 3.5 },
    { label: "Chicago", lat: 41.88, lng: -87.63, minZ: 3 },
    { label: "Austin", lat: 30.27, lng: -97.74, minZ: 3.5 },
    { label: "Atlanta", lat: 33.75, lng: -84.39, minZ: 3.5 },
    { label: "Miami", lat: 25.76, lng: -80.19, minZ: 3 },
    { label: "New York", lat: 40.71, lng: -74.01, minZ: 3 },
    { label: "Boston", lat: 42.36, lng: -71.06, minZ: 3.5 },
    { label: "Toronto", lat: 43.65, lng: -79.38, minZ: 3.5 },
    { label: "London", lat: 51.51, lng: -0.13, minZ: 2.5 },
    { label: "Paris", lat: 48.86, lng: 2.35, minZ: 3 },
    { label: "Tokyo", lat: 35.68, lng: 139.65, minZ: 2.5 },
    { label: "Sydney", lat: -33.87, lng: 151.21, minZ: 2.5 },
  ];

  // Precomputed 256-entry RGBA heat map LUT: emerald -> warm gold -> Monarch orange -> hot coral
  const HEAT_PALETTE = (() => {
    const lut = new Uint8ClampedArray(256 * 4);
    const stops = [
      { t: 0.0, r: 45, g: 106, b: 79, a: 0 },
      { t: 0.18, r: 64, g: 145, b: 108, a: 125 },
      { t: 0.42, r: 116, g: 198, b: 157, a: 175 },
      { t: 0.65, r: 244, g: 162, b: 97, a: 215 },
      { t: 0.85, r: 255, g: 105, b: 45, a: 240 },
      { t: 1.0, r: 255, g: 224, b: 189, a: 252 },
    ];
    for (let i = 0; i < 256; i++) {
      const u = i / 255;
      let s0 = stops[0];
      let s1 = stops[stops.length - 1];
      for (let k = 0; k < stops.length - 1; k++) {
        if (u >= stops[k].t && u <= stops[k + 1].t) {
          s0 = stops[k];
          s1 = stops[k + 1];
          break;
        }
      }
      const f = s1.t === s0.t ? 0 : (u - s0.t) / (s1.t - s0.t);
      lut[i * 4] = Math.round(s0.r + (s1.r - s0.r) * f);
      lut[i * 4 + 1] = Math.round(s0.g + (s1.g - s0.g) * f);
      lut[i * 4 + 2] = Math.round(s0.b + (s1.b - s0.b) * f);
      lut[i * 4 + 3] = Math.round(s0.a + (s1.a - s0.a) * f);
    }
    return lut;
  })();

  const MAP_SORT_MODES = [
    { key: "distance_asc", label: "Sort: Near → Far", title: "Sorted by distance from current location (closest first). Click to rotate." },
    { key: "distance_desc", label: "Sort: Far → Near", title: "Sorted by distance from current location (farthest first). Click to rotate." },
    { key: "count_desc", label: "Sort: Qty High–Low", title: "Sorted by transaction quantity (highest first). Click to rotate." },
    { key: "count_asc", label: "Sort: Qty Low–High", title: "Sorted by transaction quantity (lowest first). Click to rotate." },
    { key: "spend_desc", label: "Sort: Amount High–Low", title: "Sorted by spend amount (highest first). Click to rotate." },
    { key: "spend_asc", label: "Sort: Amount Low–High", title: "Sorted by spend amount (lowest first). Click to rotate." },
  ];

  const state = {
    loading: false,
    loaded: false,
    error: "",
    daysBack: 180,
    startDate: "",
    endDate: "",
    truncated: false,
    hasGeocodePermission: false,
    hasTilePermission: false,
    transactions: [],
    pendingGeocodes: [],
    homeCenter: null,
    summary: null,
    // View controls
    layerMode: "both", // "both" | "heat" | "pins"
    weightMode: "spend", // "spend" | "count"
    includeOnline: false,
    showCalendar: true,
    categoryFilter: "",
    searchQuery: "",
    selectedDate: "",
    sidebarTab: "locations", // "locations" | "transactions" | "unlocated"
    sortModeIdx: 4, // default: spend_desc (rotates through all 6 modes)
    userLocation: null,
    geoRequested: false,
    selectedPlaceKey: null,
    hoveredClusterKey: null,
    txVisibleLimit: 150,
    unlocatedVisibleLimit: 150,
    placeTxVisibleLimit: 40,
    // Geocoding progress
    geocoding: false,
    geocodeDone: 0,
    geocodeTotal: 0,
    // Fix location editor
    editingTx: null, // { id, merchant, merchantKey, label, scope: "merchant"|"tx", results: [], searching: false }
    pickOnMapMode: false,
    // Viewport camera
    centerLat: 39.8,
    centerLng: -98.6,
    zoom: 4.0,
    cameraInitialized: false,
    // Tile cache (key -> { img, status: "loading"|"ready"|"error" })
    provider: "esri",
    tiles: new Map(),
    activeTileFetches: 0,
    anyTileLoaded: false,
    // Rendered clusters on last paint for hit-testing
    paintedClusters: [],
    savedDocTitle: "",
    dark: true,
  };

  let mapCanvasEl = null;
  let searchInputEl = null;
  let heatOffscreenCanvas = null;
  let canvasResizeObserver = null;
  let renderRafId = null;
  let geocodeProgressTimer = null;
  let dragState = null;
  let dataVersion = 0;
  let derivedCache = { key: "", data: null };
  let calendarScrolledOnce = false;
  let lastCalendarScrollLeft = 0;
  const sampledNavStyleByTheme = { dark: null, light: null };

  // --- Utilities ---

  function createSvgEl(tag, attrs = {}) {
    const el =
      typeof document.createElementNS === "function"
        ? document.createElementNS(SVG_NS, tag)
        : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  }

  function createMapPinIconSvg(size = 18) {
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
    svg.appendChild(
      createSvgEl("path", {
        d: "M12 21s-6.5-5.35-6.5-11a6.5 6.5 0 1 1 13 0c0 5.65-6.5 11-6.5 11Z",
      })
    );
    svg.appendChild(createSvgEl("circle", { cx: "12", cy: "10", r: "2.4" }));
    return svg;
  }

  function replaceChildrenSafe(parent, nodes) {
    if (!parent) return;
    if (typeof parent.replaceChildren === "function") {
      parent.replaceChildren(...nodes);
      return;
    }
    const existing = Array.isArray(parent.children) ? [...parent.children] : [];
    for (const c of existing) c.remove?.();
    for (const n of nodes) parent.appendChild(n);
  }

  function formatMoney(amount) {
    const n = Number(amount || 0);
    const abs = Math.abs(n);
    const str = abs.toLocaleString("en-US", {
      minimumFractionDigits: abs >= 1000 ? 0 : 2,
      maximumFractionDigits: abs >= 1000 ? 0 : 2,
    });
    return n < 0 ? `-$${str}` : `$${str}`;
  }

  function formatCompactMoney(amount) {
    const abs = Math.abs(Number(amount || 0));
    if (abs >= 10000) return `$${(abs / 1000).toFixed(0)}k`;
    if (abs >= 1000) return `$${(abs / 1000).toFixed(1)}k`;
    return `$${Math.round(abs)}`;
  }

  const MAP_ROUTE_URL = "/transactions?view=milkweed-map";

  function isOnMapRoute() {
    const path = String(window.location?.pathname || "");
    const search = String(window.location?.search || "");
    if (
      path === "/transactions/map" ||
      path.startsWith("/transactions/map/") ||
      path === "/map" ||
      path.startsWith("/map/")
    ) {
      return true;
    }
    if (path === "/transactions" || path === "/transactions/") {
      return /(?:^\?|&)view=milkweed-map(?:&|$)/i.test(search);
    }
    return false;
  }

  function isOnTransactionsSection() {
    const path = String(window.location?.pathname || "");
    const search = String(window.location?.search || "");
    if ((path === "/transactions" || path === "/transactions/") && /(?:^\?|&)view=milkweed(?:&|$)/i.test(search)) {
      return false;
    }
    return path === "/transactions" || path.startsWith("/transactions/");
  }

  function navigateSpa(url) {
    if (!url) return;
    try {
      window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(new CustomEvent("milkweed:location-change"));
    } catch (_) {
      window.location.assign(url);
    }
  }

  function sendMapMessage(payload) {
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

  function detectDarkTheme() {
    const rootTheme = String(document.documentElement?.getAttribute?.("data-theme") || "").toLowerCase();
    if (rootTheme.includes("dark")) return true;
    if (rootTheme.includes("light")) return false;
    try {
      const bg = window.getComputedStyle?.(document.body)?.backgroundColor || "";
      const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(bg);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128;
      }
    } catch (_) {}
    return Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  }

  // --- Web Mercator Projection Helpers ---

  function clampLat(lat) {
    return Math.max(-84, Math.min(84, Number(lat) || 0));
  }

  function normalizeLng(lng) {
    let x = Number(lng) || 0;
    while (x < -180) x += 360;
    while (x > 180) x -= 360;
    return x;
  }

  function latLngToWorldPx(lat, lng, zoom) {
    const scale = TILE_SIZE * Math.pow(2, zoom);
    const x = ((lng + 180) / 360) * scale;
    const sinLat = Math.sin((clampLat(lat) * Math.PI) / 180);
    const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
    return { x, y };
  }

  function worldPxToLatLng(wx, wy, zoom) {
    const scale = TILE_SIZE * Math.pow(2, zoom);
    const lng = normalizeLng((wx / scale) * 360 - 180);
    const n = Math.PI - (2 * Math.PI * wy) / scale;
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return { lat: clampLat(lat), lng };
  }

  function latLngToScreen(lat, lng, width, height) {
    const center = latLngToWorldPx(state.centerLat, state.centerLng, state.zoom);
    const pt = latLngToWorldPx(lat, lng, state.zoom);
    return {
      x: width / 2 + (pt.x - center.x),
      y: height / 2 + (pt.y - center.y),
    };
  }

  function screenToLatLng(sx, sy, width, height) {
    const center = latLngToWorldPx(state.centerLat, state.centerLng, state.zoom);
    return worldPxToLatLng(center.x + (sx - width / 2), center.y + (sy - height / 2), state.zoom);
  }

  function haversineMiles(lat1, lng1, lat2, lng2) {
    if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return Infinity;
    const R = 3958.7613;
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLng = (lng2 - lng1) * toRad;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function formatDistanceMiles(mi) {
    if (!Number.isFinite(mi)) return "";
    if (mi < 0.1) return "<0.1 mi";
    if (mi < 10) return `${mi.toFixed(1)} mi`;
    return `${Math.round(mi).toLocaleString("en-US")} mi`;
  }

  function formatCoordsBadge(lat, lng, zoom) {
    const la = Number(lat) || 0;
    const ln = Number(lng) || 0;
    const ns = la >= 0 ? "N" : "S";
    const ew = ln >= 0 ? "E" : "W";
    return `${Math.abs(la).toFixed(4)}° ${ns}, ${Math.abs(ln).toFixed(4)}° ${ew} · Z${Number(zoom || 4).toFixed(1)}`;
  }

  function requestUserLocationIfNeeded() {
    if (state.geoRequested || state.userLocation) return;
    state.geoRequested = true;
    try {
      const geo = navigator?.geolocation;
      if (!geo || typeof geo.getCurrentPosition !== "function") return;
      geo.getCurrentPosition(
        (pos) => {
          const lat = Number(pos?.coords?.latitude);
          const lng = Number(pos?.coords?.longitude);
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            state.userLocation = { lat, lng };
            derivedCache = { key: "", data: null };
            if (isOnMapRoute()) renderMapPageContents();
          }
        },
        () => {},
        { enableHighAccuracy: false, timeout: 5000, maximumAge: 600_000 }
      );
    } catch (_) {}
  }

  function exportMapAtlasPng() {
    if (!mapCanvasEl) return;
    const { locations, totalSpend } = getDerivedMapData();
    const W = 1280;
    const H = 800;
    const dpr = 2;
    const out = document.createElement("canvas");
    out.width = W * dpr;
    out.height = H * dpr;
    const ctx = out.getContext?.("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    const dark = state.dark;
    const bg = dark ? "#15120f" : "#f6f0e4";
    const paper = dark ? "#1b1814" : "#fcf9f2";
    const ink = dark ? "#f2ece0" : "#1f1b16";
    const muted = dark ? "#a89f91" : "#5e554a";
    const rule = dark ? "rgba(242,236,224,0.18)" : "rgba(31,27,22,0.18)";
    const accent = dark ? "#74c69d" : "#2d6a4f";
    const brass = dark ? "#d4a259" : "#9c6b27";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = paper;
    ctx.fillRect(24, 22, W - 48, H - 44);
    ctx.strokeStyle = rule;
    ctx.lineWidth = 1;
    ctx.strokeRect(24.5, 22.5, W - 49, H - 45);

    ctx.fillStyle = ink;
    ctx.font = '500 28px Georgia, "Iowan Old Style", serif';
    ctx.fillText("Spending Atlas", 52, 66);

    ctx.fillStyle = muted;
    ctx.font = '500 12.5px ui-monospace, Menlo, monospace';
    const rangeTxt = `${state.startDate || (state.daysBack === "all" ? "All time" : `${state.daysBack}d`)} — ${state.endDate || "today"}  ·  ${formatMoney(totalSpend)} across ${locations.length} places  ·  ${formatCoordsBadge(state.centerLat, state.centerLng, state.zoom)}`;
    ctx.fillText(rangeTxt, 52, 88, W - 104);

    ctx.fillStyle = accent;
    ctx.font = '600 12px Georgia, serif';
    ctx.textAlign = "right";
    ctx.fillText("Milkweed Atlas · milkweed.app", W - 52, 66);
    ctx.textAlign = "left";

    ctx.strokeStyle = brass;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(52, 102);
    ctx.lineTo(W - 52, 102);
    ctx.moveTo(52, 106);
    ctx.lineTo(W - 52, 106);
    ctx.stroke();

    // Draw live map viewport inside double cartographic mat with aspect-preserving center crop
    const topBySpend = [...locations].sort((a, b) => b.spend - a.spend || b.count - a.count);
    const hasFooter = topBySpend.length > 0;
    const mapX = 52;
    const mapY = 122;
    const mapW = W - 104;
    const mapH = hasFooter ? H - 216 : H - 160;
    ctx.save();
    ctx.beginPath();
    ctx.rect(mapX, mapY, mapW, mapH);
    ctx.clip();
    try {
      const srcW = Number(mapCanvasEl.width) || mapW;
      const srcH = Number(mapCanvasEl.height) || mapH;
      const srcAspect = srcW / Math.max(1, srcH);
      const dstAspect = mapW / Math.max(1, mapH);
      let sx = 0;
      let sy = 0;
      let sw = srcW;
      let sh = srcH;
      if (srcAspect > dstAspect) {
        sw = srcH * dstAspect;
        sx = (srcW - sw) / 2;
      } else if (srcAspect < dstAspect) {
        sh = srcW / dstAspect;
        sy = (srcH - sh) / 2;
      }
      ctx.drawImage(mapCanvasEl, sx, sy, sw, sh, mapX, mapY, mapW, mapH);
    } catch (_) {
      ctx.fillStyle = dark ? "#141614" : "#ebe5d8";
      ctx.fillRect(mapX, mapY, mapW, mapH);
    }
    ctx.restore();
    ctx.strokeStyle = rule;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(mapX + 0.5, mapY + 0.5, mapW - 1, mapH - 1);

    // Bottom top-places ledger bar (omitted when no mapped places)
    if (hasFooter) {
      ctx.fillStyle = muted;
      ctx.font = '600 11px ui-monospace, Menlo, monospace';
      ctx.fillText("TOP LOCATIONS", 52, H - 64);
      let tx = 52;
      const ty = H - 44;
      ctx.font = '500 12.5px system-ui, -apple-system, sans-serif';
      for (const loc of topBySpend.slice(0, 5)) {
        const seg = `${loc.label} (${formatMoney(loc.spend)} · ${loc.count})`;
        const sw = ctx.measureText(seg).width + 24;
        if (tx + sw > W - 52) break;
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(tx + 4, ty - 4, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = ink;
        ctx.fillText(seg, tx + 12, ty);
        tx += sw + 10;
      }
    }

    out.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `milkweed-atlas-${state.startDate || "map"}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    }, "image/png");
  }

  // --- Filtering & Grouping ---

  function filterTransactionsList({ ignoreSelectedDate = false } = {}) {
    const q = state.searchQuery.trim().toLowerCase();
    const cat = state.categoryFilter;
    const selDay = ignoreSelectedDate ? "" : state.selectedDate;
    return state.transactions.filter((tx) => {
      if (tx.isTransfer) return false;
      if (!state.includeOnline && tx.isOnline) return false;
      if (cat && tx.category !== cat) return false;
      if (selDay && tx.date !== selDay) return false;
      if (q) {
        const hay = `${tx.merchant} ${tx.label} ${tx.plaidName} ${tx.category} ${tx.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function getFilteredTransactions() {
    return getDerivedMapData().filtered;
  }

  function getDerivedMapData() {
    const refOrigin = state.userLocation || state.homeCenter;
    const key = [
      dataVersion,
      state.includeOnline ? 1 : 0,
      state.weightMode,
      state.sortModeIdx,
      refOrigin ? `${refOrigin.lat.toFixed(3)},${refOrigin.lng.toFixed(3)}` : "",
      state.categoryFilter,
      state.selectedDate,
      state.searchQuery.trim().toLowerCase(),
    ].join("\x1f");
    if (derivedCache.key === key && derivedCache.data) {
      return derivedCache.data;
    }
    const calendarTxs = filterTransactionsList({ ignoreSelectedDate: true });
    const filtered = state.selectedDate
      ? calendarTxs.filter((tx) => tx.date === state.selectedDate)
      : calendarTxs;
    const { locations, unlocated } = groupLocations(filtered);
    const totalSpend = filtered.reduce((acc, t) => acc + t.spend, 0);
    const data = { calendarTxs, filtered, locations, unlocated, totalSpend };
    derivedCache = { key, data };
    return data;
  }

  function groupLocations(txList) {
    const map = new Map();
    const unlocated = [];

    for (const tx of txList) {
      if (!Number.isFinite(tx.lat) || !Number.isFinite(tx.lng)) {
        unlocated.push(tx);
        continue;
      }
      // Group co-located points to ~100m grid
      const key = `${tx.lat.toFixed(3)},${tx.lng.toFixed(3)}`;
      let g = map.get(key);
      if (!g) {
        g = {
          key,
          lat: tx.lat,
          lng: tx.lng,
          label: tx.label || tx.merchant,
          precision: tx.precision,
          source: tx.source,
          isOnline: tx.isOnline,
          spend: 0,
          count: 0,
          merchants: new Map(),
          transactions: [],
        };
        map.set(key, g);
      }
      g.spend += tx.spend;
      g.count += 1;
      g.transactions.push(tx);
      g.merchants.set(tx.merchant, (g.merchants.get(tx.merchant) || 0) + tx.spend);
      if (tx.source === "custom" || (tx.source === "osm" && g.source !== "custom")) {
        g.source = tx.source;
        g.precision = tx.precision;
        if (tx.label) g.label = tx.label;
      }
      if (!tx.isOnline) g.isOnline = false;
    }

    const locations = Array.from(map.values());
    const refOrigin = state.userLocation || state.homeCenter;
    for (const loc of locations) {
      loc.distanceMi = refOrigin
        ? haversineMiles(refOrigin.lat, refOrigin.lng, loc.lat, loc.lng)
        : Infinity;
      loc.transactions.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      loc.topMerchants = Array.from(loc.merchants.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name]) => name);
    }
    const sortKey = MAP_SORT_MODES[state.sortModeIdx % MAP_SORT_MODES.length]?.key || "spend_desc";
    locations.sort((a, b) => {
      if (sortKey === "distance_asc") return a.distanceMi - b.distanceMi || b.spend - a.spend;
      if (sortKey === "distance_desc") {
        const ad = Number.isFinite(a.distanceMi) ? a.distanceMi : -1;
        const bd = Number.isFinite(b.distanceMi) ? b.distanceMi : -1;
        return bd - ad || b.spend - a.spend;
      }
      if (sortKey === "count_desc") return b.count - a.count || b.spend - a.spend;
      if (sortKey === "count_asc") return a.count - b.count || a.spend - b.spend;
      if (sortKey === "spend_asc") return a.spend - b.spend || a.count - b.count;
      return b.spend - a.spend || b.count - a.count;
    });

    unlocated.sort((a, b) => b.spend - a.spend || String(b.date).localeCompare(String(a.date)));
    return { locations, unlocated };
  }

  function fitCameraToLocations(locations, width = 760, height = 500) {
    const pts = (locations || []).filter((l) => Number.isFinite(l.lat) && Number.isFinite(l.lng));
    if (pts.length === 0) {
      if (state.homeCenter) {
        state.centerLat = state.homeCenter.lat;
        state.centerLng = state.homeCenter.lng;
        state.zoom = 10;
      } else {
        state.centerLat = 39.8;
        state.centerLng = -98.6;
        state.zoom = 4;
      }
      return;
    }
    if (pts.length === 1) {
      state.centerLat = pts[0].lat;
      state.centerLng = pts[0].lng;
      state.zoom = pts[0].precision === "poi" || pts[0].precision === "custom" ? 13 : 10.5;
      return;
    }

    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    for (const p of pts) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lng < minLng) minLng = p.lng;
      if (p.lng > maxLng) maxLng = p.lng;
    }
    const padW = Math.max(200, width * 0.78);
    const padH = Math.max(160, height * 0.78);
    let chosenZoom = 12.5;
    for (let z = 13.5; z >= 2; z -= 0.5) {
      const nw = latLngToWorldPx(maxLat, minLng, z);
      const se = latLngToWorldPx(minLat, maxLng, z);
      if (Math.abs(se.x - nw.x) <= padW && Math.abs(se.y - nw.y) <= padH) {
        chosenZoom = z;
        break;
      }
    }
    state.zoom = Math.max(MIN_ZOOM, Math.min(13.5, chosenZoom));
    const nwFinal = latLngToWorldPx(maxLat, minLng, state.zoom);
    const seFinal = latLngToWorldPx(minLat, maxLng, state.zoom);
    const midCenter = worldPxToLatLng((nwFinal.x + seFinal.x) / 2, (nwFinal.y + seFinal.y) / 2, state.zoom);
    state.centerLat = midCenter.lat;
    state.centerLng = midCenter.lng;
  }

  // --- Stylesheet ---

  function ensureStylesheet() {
    let style = document.getElementById(STYLE_ID);
    if (style && style.getAttribute("data-mw-style-ver") === STYLE_VERSION) return;
    const isNew = !style;
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
    }
    style.setAttribute("data-mw-style-ver", STYLE_VERSION);
    style.textContent = `
      html[data-milkweed-map-route="1"] [${HIDDEN_NATIVE_MAP_ATTR}="1"] {
        display: none !important;
      }
      html[data-milkweed-map-route="1"] [${MAP_HOST_ATTR}="1"] {
        min-inline-size: 0 !important;
        overflow-y: auto !important;
      }

      #${SIDEBAR_MAP_NAV_ID} {
        display: flex;
        width: 100%;
        box-sizing: border-box;
        container-type: inline-size;
      }
      #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-link {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: var(--mw-nav-gap, 12px);
        width: 100%;
        min-block-size: var(--mw-nav-min-h, 38px);
        min-inline-size: 28px;
        padding: var(--mw-nav-pad, 8px 12px);
        border-radius: var(--mw-nav-radius, 10px);
        color: var(--mw-nav-color, inherit);
        font-family: inherit;
        font-size: var(--mw-nav-font-size, 14px);
        font-weight: var(--mw-nav-font-weight, 500);
        line-height: 1.3;
        text-decoration: none;
        cursor: pointer;
        box-sizing: border-box;
        transition: background-color 120ms ease, color 120ms ease;
      }
      #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-link:hover {
        background: var(--mw-nav-hover-bg, rgba(255, 255, 255, 0.08));
      }
      #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-link[aria-current="page"] {
        background: var(--mw-nav-active-bg, rgba(116, 198, 157, 0.16));
        color: var(--mw-nav-active-color, inherit);
      }
      #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-link:focus-visible {
        outline: 2px solid var(--mw-map-accent, #74c69d);
        outline-offset: 2px;
      }
      #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-label {
        flex: 1 1 auto;
        min-inline-size: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${SIDEBAR_MAP_NAV_ID}[data-mw-collapsed="1"] .mw-map-nav-link {
        justify-content: center;
        padding-inline: 6px;
      }
      #${SIDEBAR_MAP_NAV_ID}[data-mw-collapsed="1"] .mw-map-nav-label {
        position: absolute !important;
        clip-path: inset(50%) !important;
        overflow: hidden !important;
        width: 1px !important;
        height: 1px !important;
        white-space: nowrap !important;
      }
      @container (inline-size < 92px) {
        #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-link {
          justify-content: center;
          padding-inline: 6px;
        }
        #${SIDEBAR_MAP_NAV_ID} .mw-map-nav-label {
          position: absolute !important;
          clip-path: inset(50%) !important;
          overflow: hidden !important;
          width: 1px !important;
          height: 1px !important;
          white-space: nowrap !important;
        }
      }

      [${MAP_TAB_LINK_ATTR}="1"] {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-inline-start: 6px;
      }
      .mw-map-subnav-link {
        display: inline-flex;
        align-items: center;
        min-block-size: 28px;
        padding: 4px 10px;
        border-radius: 3px;
        border: 1px solid rgba(45, 106, 79, 0.35);
        background: rgba(45, 106, 79, 0.11);
        color: #2d6a4f;
        font-size: 12.5px;
        font-weight: 600;
        text-decoration: none;
        cursor: pointer;
      }
      html[data-theme="dark"] .mw-map-subnav-link,
      html.dark .mw-map-subnav-link {
        border-color: rgba(116, 198, 157, 0.35);
        background: rgba(116, 198, 157, 0.12);
        color: #74c69d;
      }
      .mw-map-subnav-link[aria-current="page"] {
        background: #2d6a4f;
        border-color: #2d6a4f;
        color: #ffffff;
      }

      /* Full In-Monarch Map Workspace — Vintage Archival Cartography & Ledger */
      #${MAP_PAGE_ID} {
        color-scheme: dark;
        --mw-map-accent: #74c69d;
        --mw-map-accent-hover: #8fd4b2;
        --mw-map-accent-soft: rgba(116, 198, 157, 0.14);
        --mw-map-accent-ink: #0c1f17;
        --mw-map-brass: #d4a259;
        --mw-map-bg: #15120f;
        --mw-map-card: #1b1814;
        --mw-map-border: rgba(242, 236, 224, 0.14);
        --mw-map-divider: rgba(242, 236, 224, 0.09);
        --mw-map-text: #f2ece0;
        --mw-map-muted: #a89f91;
        --mw-map-input-bg: #12100d;
        --mw-map-hover: rgba(242, 236, 224, 0.06);
        --mw-serif: Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, serif;
        --mw-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        width: 100%;
        min-block-size: calc(100dvh - 24px);
        padding: 18px 22px 26px 22px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: 12px;
        background: var(--mw-map-bg);
        color: var(--mw-map-text);
        font-size: 13.5px;
        line-height: 1.4;
        container-type: inline-size;
      }
      #${MAP_PAGE_ID}[data-theme="light"] {
        color-scheme: light;
        --mw-map-accent: #2d6a4f;
        --mw-map-accent-hover: #23533d;
        --mw-map-accent-soft: rgba(45, 106, 79, 0.11);
        --mw-map-accent-ink: #ffffff;
        --mw-map-brass: #9c6b27;
        --mw-map-bg: #f6f0e4;
        --mw-map-card: #fcf9f2;
        --mw-map-border: rgba(31, 27, 22, 0.16);
        --mw-map-divider: rgba(31, 27, 22, 0.1);
        --mw-map-text: #1f1b16;
        --mw-map-muted: #5e554a;
        --mw-map-input-bg: #efe8da;
        --mw-map-hover: rgba(31, 27, 22, 0.05);
      }
      @media (forced-colors: active) {
        #${MAP_PAGE_ID} .mw-map-btn,
        #${MAP_PAGE_ID} .mw-map-select,
        #${MAP_PAGE_ID} .mw-map-input,
        #${MAP_PAGE_ID} .mw-map-seg,
        #${MAP_PAGE_ID} .mw-map-calendar-card {
          border: 1px solid CanvasText;
        }
        #${MAP_PAGE_ID} .mw-map-btn-primary,
        #${MAP_PAGE_ID} .mw-map-seg button[aria-pressed="true"] {
          forced-color-adjust: auto;
          background: Highlight;
          color: HighlightText;
        }
      }
      #${MAP_PAGE_ID} [hidden] {
        display: none !important;
      }
      #${MAP_PAGE_ID} :is(button, select, input, a, canvas):focus-visible {
        outline: 2px solid var(--mw-map-accent);
        outline-offset: 2px;
      }

      #${MAP_PAGE_ID} .mw-map-header {
        display: flex;
        flex-wrap: wrap;
        align-items: safe center;
        justify-content: space-between;
        gap: 10px 14px;
        padding-bottom: 10px;
        border-bottom: 3px double var(--mw-map-border);
      }
      #${MAP_PAGE_ID} .mw-map-title-block {
        display: flex;
        align-items: baseline;
        gap: 12px;
        flex-wrap: wrap;
        min-inline-size: 0;
      }
      #${MAP_PAGE_ID} .mw-map-h1 {
        margin: 0;
        font-family: var(--mw-serif);
        font-size: 24px;
        font-weight: 500;
        letter-spacing: -0.015em;
        line-height: 1.18;
      }
      #${MAP_PAGE_ID} .mw-map-summary {
        font-family: var(--mw-mono);
        font-size: 12px;
        color: var(--mw-map-muted);
        font-variant-numeric: tabular-nums;
      }
      #${MAP_PAGE_ID} .mw-map-toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      #${MAP_PAGE_ID} .mw-map-seg {
        display: inline-flex;
        border-radius: 3px;
        border: 1px solid var(--mw-map-border);
        background: var(--mw-map-input-bg);
        padding: 2px;
        gap: 2px;
      }
      #${MAP_PAGE_ID} .mw-map-seg button {
        min-block-size: 26px;
        min-inline-size: 40px;
        padding: 3px 9px;
        border: 0;
        border-radius: 2px;
        background: transparent;
        color: var(--mw-map-muted);
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      #${MAP_PAGE_ID} .mw-map-seg button[aria-pressed="true"] {
        background: var(--mw-map-accent);
        color: var(--mw-map-accent-ink);
      }
      #${MAP_PAGE_ID} .mw-map-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        min-block-size: 30px;
        min-inline-size: 28px;
        padding: 4px 10px;
        border-radius: 3px;
        border: 1px solid var(--mw-map-border);
        background: var(--mw-map-card);
        color: var(--mw-map-text);
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      #${MAP_PAGE_ID} .mw-map-btn:hover:not(:disabled) {
        background: var(--mw-map-hover);
      }
      #${MAP_PAGE_ID} .mw-map-btn[aria-pressed="true"],
      #${MAP_PAGE_ID} .mw-map-btn-primary {
        border-color: transparent;
        background: var(--mw-map-accent);
        color: var(--mw-map-accent-ink);
      }
      #${MAP_PAGE_ID} .mw-map-btn-primary:hover:not(:disabled) {
        background: var(--mw-map-accent-hover);
      }
      #${MAP_PAGE_ID} .mw-map-btn-xs {
        min-block-size: 24px;
        padding: 2px 8px;
        font-size: 11.5px;
      }
      #${MAP_PAGE_ID} .mw-map-select,
      #${MAP_PAGE_ID} .mw-map-input {
        min-block-size: 30px;
        padding: 4px 10px;
        border-radius: 3px;
        border: 1px solid var(--mw-map-border);
        background: var(--mw-map-input-bg);
        color: var(--mw-map-text);
        font-family: inherit;
        font-size: 12.5px;
        box-sizing: border-box;
      }
      #${MAP_PAGE_ID} .mw-map-input {
        min-inline-size: 180px;
        flex: 1 1 200px;
      }
      #${MAP_PAGE_ID} .mw-map-filter-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      #${MAP_PAGE_ID} .mw-map-progress {
        inline-size: 100%;
        block-size: 4px;
        accent-color: var(--mw-map-accent);
        border-radius: 999px;
      }
      #${MAP_PAGE_ID} .mw-map-alert {
        padding: 10px 14px;
        border-radius: 10px;
        border: 1px solid rgba(255, 105, 45, 0.35);
        background: rgba(255, 105, 45, 0.12);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }

      /* Calendar Heat Map Strip */
      #${MAP_PAGE_ID} .mw-map-calendar-card {
        border-radius: 4px;
        background: var(--mw-map-card);
        border: 1px solid var(--mw-map-border);
        padding: 10px 14px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      #${MAP_PAGE_ID} .mw-map-cal-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      #${MAP_PAGE_ID} .mw-map-cal-title {
        margin: 0;
        font-size: 12.5px;
        font-weight: 600;
        color: var(--mw-map-muted);
      }
      #${MAP_PAGE_ID} .mw-map-cal-legend {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        color: var(--mw-map-muted);
      }
      #${MAP_PAGE_ID} .mw-map-cal-swatch {
        inline-size: 10px;
        block-size: 10px;
        border-radius: 2px;
        display: inline-block;
      }
      #${MAP_PAGE_ID} .mw-map-cal-scroll {
        overflow-x: auto;
        overscroll-behavior: contain;
        padding-bottom: 2px;
      }
      #${MAP_PAGE_ID} .mw-map-cal-grid {
        display: inline-grid;
        grid-auto-flow: column;
        grid-template-rows: repeat(7, 12px);
        grid-auto-columns: 12px;
        gap: 3px;
      }
      #${MAP_PAGE_ID} .mw-map-cal-cell {
        inline-size: 12px;
        block-size: 12px;
        padding: 0;
        border: 1px solid transparent;
        border-radius: 2.5px;
        cursor: pointer;
        background: var(--mw-map-divider);
      }
      #${MAP_PAGE_ID} .mw-map-cal-cell[data-level="1"] { background: rgba(116, 198, 157, 0.28); }
      #${MAP_PAGE_ID} .mw-map-cal-cell[data-level="2"] { background: rgba(116, 198, 157, 0.52); }
      #${MAP_PAGE_ID} .mw-map-cal-cell[data-level="3"] { background: rgba(116, 198, 157, 0.78); }
      #${MAP_PAGE_ID} .mw-map-cal-cell[data-level="4"] { background: #74c69d; }
      #${MAP_PAGE_ID}[data-theme="light"] .mw-map-cal-cell[data-level="1"] { background: rgba(45, 106, 79, 0.22); }
      #${MAP_PAGE_ID}[data-theme="light"] .mw-map-cal-cell[data-level="2"] { background: rgba(45, 106, 79, 0.45); }
      #${MAP_PAGE_ID}[data-theme="light"] .mw-map-cal-cell[data-level="3"] { background: rgba(45, 106, 79, 0.72); }
      #${MAP_PAGE_ID}[data-theme="light"] .mw-map-cal-cell[data-level="4"] { background: #2d6a4f; }
      #${MAP_PAGE_ID} .mw-map-cal-cell[aria-pressed="true"] {
        border-color: #ff692d;
        box-shadow: 0 0 0 1px #ff692d;
      }

      #${MAP_PAGE_ID} .mw-pagenav {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        flex-wrap: wrap;
        align-self: flex-start;
        padding: 0;
        border-radius: 0;
        border: 0;
        border-bottom: 1px solid var(--mw-map-border);
        background: transparent;
      }
      #${MAP_PAGE_ID} .mw-pagenav a {
        display: inline-flex;
        align-items: center;
        padding: 6px 12px 7px;
        border-radius: 2px 2px 0 0;
        border-bottom: 2px solid transparent;
        margin-bottom: -1px;
        font-family: var(--mw-serif);
        font-size: 13px;
        font-weight: 500;
        letter-spacing: 0.01em;
        text-decoration: none;
        color: var(--mw-map-muted);
        white-space: nowrap;
        transition: color 120ms ease, border-color 120ms ease, background-color 120ms ease;
      }
      #${MAP_PAGE_ID} .mw-pagenav a:hover {
        color: var(--mw-map-text);
        background: rgba(116, 198, 157, 0.08);
      }
      #${MAP_PAGE_ID} .mw-pagenav a[aria-current="page"] {
        background: transparent;
        color: var(--mw-map-accent);
        border-bottom-color: var(--mw-map-accent);
        font-weight: 600;
      }
      #${MAP_PAGE_ID} .mw-pagenav a:focus-visible {
        outline: 2px solid var(--mw-map-accent);
        outline-offset: 2px;
      }
      /* Split Map + Scrollable Location Sidebar */
      #${MAP_PAGE_ID} .mw-map-split {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 360px;
        gap: 12px;
        flex: 1 1 auto;
        inline-size: 100%;
        max-inline-size: 100%;
        box-sizing: border-box;
        min-block-size: 520px;
      }
      @container (inline-size < 880px) {
        #${MAP_PAGE_ID} .mw-map-split {
          grid-template-columns: minmax(0, 1fr);
        }
        #${MAP_PAGE_ID} .mw-map-stage {
          min-block-size: 380px;
        }
        #${MAP_PAGE_ID} .mw-map-sidebar {
          max-block-size: 440px;
        }
      }

      #${MAP_PAGE_ID} .mw-map-stage {
        position: relative;
        border-radius: 4px;
        border: 1px solid var(--mw-map-border);
        background: #141918;
        overflow: clip;
        min-block-size: 520px;
        min-inline-size: 0;
      }
      #${MAP_PAGE_ID}[data-theme="light"] .mw-map-stage {
        background: #e9eff0;
      }
      #${MAP_PAGE_ID} .mw-map-canvas {
        display: block;
        inline-size: 100%;
        block-size: 100%;
        touch-action: none;
        cursor: grab;
      }
      #${MAP_PAGE_ID} .mw-map-canvas.is-dragging {
        cursor: grabbing;
      }
      #${MAP_PAGE_ID} .mw-map-canvas.is-picking {
        cursor: crosshair;
      }

      #${MAP_PAGE_ID} .mw-map-zoom-controls {
        position: absolute;
        inset-block-start: 12px;
        inset-inline-end: 12px;
        z-index: 4;
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      #${MAP_PAGE_ID} .mw-map-zoom-controls button {
        inline-size: 32px;
        block-size: 32px;
        padding: 0;
        border-radius: 3px;
        border: 1px solid var(--mw-map-border);
        background: var(--mw-map-card);
        color: var(--mw-map-text);
        font-size: 14px;
        font-weight: 700;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
      }
      #${MAP_PAGE_ID} .mw-map-zoom-controls button:hover:not(:disabled) {
        background: var(--mw-map-accent);
        color: var(--mw-map-accent-ink);
      }
      #${MAP_PAGE_ID} .mw-map-zoom-controls button:disabled {
        opacity: 0.42;
        cursor: not-allowed;
      }
      #${MAP_PAGE_ID} .mw-map-pick-banner {
        position: absolute;
        inset-block-start: 12px;
        inset-inline-start: 12px;
        padding: 7px 12px;
        border-radius: 4px;
        background: var(--mw-map-accent);
        color: var(--mw-map-accent-ink);
        font-size: 12.5px;
        font-weight: 600;
        display: flex;
        align-items: center;
        gap: 8px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
      }
      #${MAP_PAGE_ID} .mw-map-tooltip {
        position: absolute;
        pointer-events: none;
        padding: 6px 10px;
        border-radius: 4px;
        background: var(--mw-map-card);
        border: 1px solid var(--mw-map-border);
        color: var(--mw-map-text);
        font-size: 12px;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32);
        max-inline-size: 240px;
        z-index: 4;
      }
      @media (prefers-reduced-motion: reduce) {
        #${MAP_PAGE_ID} *, #${MAP_PAGE_ID} *::before, #${MAP_PAGE_ID} *::after {
          animation-duration: 0.01ms !important;
          animation-iteration-count: 1 !important;
          transition-duration: 0.01ms !important;
        }
      }
      #${MAP_PAGE_ID} .mw-map-credit {
        position: absolute;
        inset-block-end: 8px;
        inset-inline-end: 10px;
        padding: 2px 7px;
        border-radius: 2px;
        background: rgba(21, 18, 15, 0.72);
        border: 1px solid rgba(242, 236, 224, 0.14);
        color: #d6d0c4;
        font-family: var(--mw-mono);
        font-size: 10.5px;
        pointer-events: none;
      }
      #${MAP_PAGE_ID} .mw-map-coords {
        position: absolute;
        inset-block-end: 8px;
        inset-inline-start: 10px;
        padding: 2px 8px;
        border-radius: 2px;
        background: rgba(21, 18, 15, 0.74);
        border: 1px solid rgba(242, 236, 224, 0.16);
        color: #e6dfd2;
        font-family: var(--mw-mono);
        font-size: 10.5px;
        font-variant-numeric: tabular-nums;
        letter-spacing: 0.02em;
        pointer-events: none;
      }

      /* Right Scrollable Locations Sidebar */
      #${MAP_PAGE_ID} .mw-map-sidebar {
        border-radius: 4px;
        border: 1px solid var(--mw-map-border);
        background: var(--mw-map-card);
        display: flex;
        flex-direction: column;
        min-inline-size: 0;
        max-block-size: calc(100dvh - 190px);
        min-block-size: 460px;
      }
      #${MAP_PAGE_ID} .mw-map-sort-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 8px;
        border-bottom: 1px solid var(--mw-map-divider);
        background: var(--mw-map-input-bg);
      }
      #${MAP_PAGE_ID} .mw-map-sort-btn {
        font-family: var(--mw-mono);
        font-size: 11px;
        letter-spacing: 0.02em;
      }
      #${MAP_PAGE_ID} .mw-map-card-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 11px;
        color: var(--mw-map-muted);
        font-variant-numeric: tabular-nums;
      }
      #${MAP_PAGE_ID} .mw-map-card-gmaps {
        color: var(--mw-map-accent);
        text-decoration: none;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
      }
      #${MAP_PAGE_ID} .mw-map-card-gmaps:hover {
        text-decoration: underline;
      }
      #${MAP_PAGE_ID} .mw-map-tablist {
        display: flex;
        border-bottom: 1px solid var(--mw-map-divider);
        padding: 6px 8px 0 8px;
        gap: 4px;
      }
      #${MAP_PAGE_ID} .mw-map-tab {
        flex: 1 1 0;
        min-block-size: 32px;
        padding: 6px 8px;
        border: 0;
        border-bottom: 2px solid transparent;
        background: transparent;
        color: var(--mw-map-muted);
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      #${MAP_PAGE_ID} .mw-map-tab[aria-selected="true"] {
        color: var(--mw-map-accent);
        border-bottom-color: var(--mw-map-accent);
      }
      #${MAP_PAGE_ID} .mw-map-list-scroll {
        flex: 1 1 auto;
        overflow-y: auto;
        scrollbar-gutter: stable;
        overscroll-behavior: contain;
        padding: 8px;
      }
      #${MAP_PAGE_ID} .mw-map-list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      #${MAP_PAGE_ID} .mw-map-loc-card {
        border-radius: 3px;
        border: 1px solid var(--mw-map-divider);
        background: var(--mw-map-input-bg);
        padding: 9px 10px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      #${MAP_PAGE_ID} .mw-map-loc-card.is-selected {
        border-color: var(--mw-map-accent);
        background: var(--mw-map-accent-soft);
      }
      #${MAP_PAGE_ID} .mw-map-gmaps-link {
        text-decoration: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        width: fit-content;
      }
      #${MAP_PAGE_ID} .mw-map-tx-loc-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      #${MAP_PAGE_ID} .mw-map-loc-trigger {
        width: 100%;
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font-family: inherit;
        text-align: left;
        cursor: pointer;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      #${MAP_PAGE_ID} .mw-map-loc-top {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
      }
      #${MAP_PAGE_ID} .mw-map-loc-name {
        font-weight: 600;
        font-size: 13px;
        min-inline-size: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${MAP_PAGE_ID} .mw-map-loc-amt {
        font-weight: 650;
        font-size: 13px;
        font-variant-numeric: tabular-nums;
        flex-shrink: 0;
      }
      #${MAP_PAGE_ID} .mw-map-loc-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 11.5px;
        color: var(--mw-map-muted);
      }
      #${MAP_PAGE_ID} .mw-map-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 5px;
        border-radius: 2px;
        border: 1px solid var(--mw-map-border);
        font-family: var(--mw-mono);
        font-size: 10px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        background: var(--mw-map-accent-soft);
        color: var(--mw-map-accent);
        flex-shrink: 0;
      }
      #${MAP_PAGE_ID} .mw-map-tx-sublist {
        border-top: 1px solid var(--mw-map-divider);
        padding-top: 6px;
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      #${MAP_PAGE_ID} .mw-map-tx-row {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 5px 6px;
        border-radius: 6px;
        background: var(--mw-map-card);
      }
      #${MAP_PAGE_ID} .mw-map-tx-line {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 12px;
      }
      #${MAP_PAGE_ID} .mw-map-tx-link {
        color: var(--mw-map-accent);
        text-decoration: none;
        font-weight: 600;
        min-inline-size: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${MAP_PAGE_ID} .mw-map-tx-link:hover {
        text-decoration: underline;
      }
      #${MAP_PAGE_ID} .mw-map-tx-clue {
        font-size: 11px;
        color: var(--mw-map-muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${MAP_PAGE_ID} .mw-map-fix-panel {
        border-top: 1px solid var(--mw-map-divider);
        padding: 10px;
        background: var(--mw-map-input-bg);
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      #${MAP_PAGE_ID} .mw-map-fix-row {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      #${MAP_PAGE_ID} .mw-map-fix-results {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 4px;
        max-block-size: 140px;
        overflow-y: auto;
      }
      #${MAP_PAGE_ID} .mw-map-fix-result-btn {
        width: 100%;
        text-align: left;
        padding: 5px 8px;
        border-radius: 6px;
        border: 1px solid var(--mw-map-divider);
        background: var(--mw-map-card);
        color: var(--mw-map-text);
        font-size: 12px;
        cursor: pointer;
      }
      #${MAP_PAGE_ID} .mw-map-fix-result-btn:hover {
        border-color: var(--mw-map-accent);
      }
    `;
    if (isNew) {
      (document.head || document.documentElement).appendChild(style);
    }
  }

  // --- Tile Loader ---

  function requestMapTile(z, x, y, style, provider = state.provider) {
    if (provider === "vector") return null;
    const key = `${provider}/${style}/${z}/${x}/${y}`;
    if (state.tiles.has(key)) return state.tiles.get(key);
    if (!state.hasTilePermission) return null;
    const maxConcurrent = provider === "osm" ? 2 : 6;
    if (state.activeTileFetches >= maxConcurrent) return null;

    const record = { img: null, status: "loading" };
    state.tiles.set(key, record);
    state.activeTileFetches += 1;

    sendMapMessage({ type: "MONARCH_MAP_FETCH_TILE", z, x, y, style, provider })
      .then((res) => {
        state.activeTileFetches = Math.max(0, state.activeTileFetches - 1);
        if (res?.needsPermission) {
          state.hasTilePermission = false;
          state.tiles.delete(key);
          scheduleCanvasPaint();
          return;
        }
        if (!res?.ok || !res.dataUrl || typeof Image !== "function") {
          record.status = "error";
          scheduleCanvasPaint();
          return;
        }
        const img = new Image();
        img.onload = () => {
          if (!isOnMapRoute() || !mapCanvasEl) return;
          record.img = img;
          record.status = "ready";
          state.anyTileLoaded = true;
          scheduleCanvasPaint();
        };
        img.onerror = () => {
          record.status = "error";
          scheduleCanvasPaint();
        };
        img.src = res.dataUrl;
      })
      .catch(() => {
        state.activeTileFetches = Math.max(0, state.activeTileFetches - 1);
        record.status = "error";
        scheduleCanvasPaint();
      });

    // Keep client-side tile map bounded
    if (state.tiles.size > 260) {
      const oldest = state.tiles.keys().next().value;
      const oldRec = state.tiles.get(oldest);
      if (oldRec?.img) {
        try {
          oldRec.img.onload = null;
          oldRec.img.onerror = null;
          oldRec.img.src = "";
        } catch (_) {}
      }
      state.tiles.delete(oldest);
    }
    return record;
  }

  // --- Canvas Rendering (Basemap + Heat Map + Clustered Pins) ---

  function scheduleCanvasPaint() {
    if (renderRafId) return;
    renderRafId = requestAnimationFrame(() => {
      renderRafId = null;
      paintMapCanvas();
    });
  }

  function paintOfflineVectorBasemap(ctx, width, height) {
    const dark = state.dark;
    ctx.fillStyle = dark ? "#141614" : "#ebe5d8";
    ctx.fillRect(0, 0, width, height);

    // Subtle cartographic graticule lines
    const step = state.zoom >= 7 ? 2 : state.zoom >= 4.5 ? 10 : 20;
    ctx.strokeStyle = dark ? "rgba(239,233,222,0.06)" : "rgba(31,27,22,0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let lng = -180; lng <= 180; lng += step) {
      const p1 = latLngToScreen(80, lng, width, height);
      const p2 = latLngToScreen(-70, lng, width, height);
      if (p1.x >= -20 && p1.x <= width + 20) {
        ctx.moveTo(p1.x, 0);
        ctx.lineTo(p2.x, height);
      }
    }
    for (let lat = -60; lat <= 75; lat += step) {
      const p1 = latLngToScreen(lat, -180, width, height);
      if (p1.y >= -20 && p1.y <= height + 20) {
        ctx.moveTo(0, p1.y);
        ctx.lineTo(width, p1.y);
      }
    }
    ctx.stroke();

    // Warm archival landmass fills
    ctx.fillStyle = dark ? "#22211d" : "#f7f4ee";
    ctx.strokeStyle = dark ? "rgba(116,198,157,0.24)" : "rgba(45,106,79,0.28)";
    ctx.lineWidth = 1;
    for (const poly of OFFLINE_LAND_POLYGONS) {
      ctx.beginPath();
      for (let i = 0; i < poly.length; i++) {
        const pt = latLngToScreen(poly[i][1], poly[i][0], width, height);
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Reference labels (shown when street tiles haven't loaded yet)
    if (!state.anyTileLoaded) {
      ctx.font = "500 11px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = dark ? "rgba(220,224,220,0.45)" : "rgba(40,48,44,0.5)";
      ctx.textAlign = "center";
      for (const ref of OFFLINE_REF_LABELS) {
        if (state.zoom < ref.minZ) continue;
        const p = latLngToScreen(ref.lat, ref.lng, width, height);
        if (p.x > 20 && p.x < width - 20 && p.y > 16 && p.y < height - 16) {
          ctx.fillText(ref.label, p.x, p.y);
        }
      }
    }
  }

  function paintSlippyTiles(ctx, width, height) {
    if (!state.hasTilePermission || state.provider === "vector") return;
    const style = state.dark ? "dark" : "light";
    const provider = state.provider || "esri";
    const tileZ = Math.max(0, Math.min(18, Math.round(state.zoom)));
    const scaleFactor = Math.pow(2, state.zoom - tileZ);
    const drawSize = TILE_SIZE * scaleFactor;
    const maxTile = 1 << tileZ;

    const centerWorld = latLngToWorldPx(state.centerLat, state.centerLng, state.zoom);
    const leftWorld = centerWorld.x - width / 2;
    const topWorld = centerWorld.y - height / 2;

    const minX = Math.floor(leftWorld / drawSize);
    const maxX = Math.floor((leftWorld + width) / drawSize);
    const minY = Math.max(0, Math.floor(topWorld / drawSize));
    const maxY = Math.min(maxTile - 1, Math.floor((topWorld + height) / drawSize));

    const useTileFilter = (provider === "osm" || provider === "esri" || provider === "esri-street") && "filter" in ctx;
    if (useTileFilter) {
      ctx.save();
      ctx.filter = state.dark
        ? "invert(0.92) hue-rotate(180deg) sepia(0.14) brightness(0.90) contrast(0.94) saturate(0.82)"
        : "sepia(0.14) contrast(0.96) saturate(0.88)";
    }
    try {
      for (let ty = minY; ty <= maxY; ty++) {
        for (let tx = minX; tx <= maxX; tx++) {
          const wrappedX = ((tx % maxTile) + maxTile) % maxTile;
          const dx = Math.floor(tx * drawSize - leftWorld);
          const dy = Math.floor(ty * drawSize - topWorld);
          const dw = Math.ceil(drawSize) + 1;
          const rec = requestMapTile(tileZ, wrappedX, ty, style, provider);
          if (rec && rec.status === "ready" && rec.img) {
            ctx.drawImage(rec.img, dx, dy, dw, dw);
          } else if (tileZ > 0) {
            // Draw parent tile crop as immediate placeholder while child tile fetches
            const pz = tileZ - 1;
            const px = wrappedX >> 1;
            const py = ty >> 1;
            const parent = state.tiles.get(`${provider}/${style}/${pz}/${px}/${py}`);
            if (parent && parent.status === "ready" && parent.img) {
              const sx = (wrappedX & 1) * (TILE_SIZE / 2);
              const sy = (ty & 1) * (TILE_SIZE / 2);
              ctx.drawImage(parent.img, sx, sy, TILE_SIZE / 2, TILE_SIZE / 2, dx, dy, dw, dw);
            }
          }
        }
      }
    } finally {
      if (useTileFilter) ctx.restore();
    }
  }

  function paintHeatLayer(ctx, locations, width, height) {
    if (!locations || locations.length === 0) return;
    const scale = 0.5;
    const hw = Math.max(1, Math.floor(width * scale));
    const hh = Math.max(1, Math.floor(height * scale));
    if (!heatOffscreenCanvas) {
      heatOffscreenCanvas = document.createElement("canvas");
    }
    if (heatOffscreenCanvas.width !== hw) heatOffscreenCanvas.width = hw;
    if (heatOffscreenCanvas.height !== hh) heatOffscreenCanvas.height = hh;

    const hctx = heatOffscreenCanvas.getContext?.("2d", { willReadFrequently: true });
    if (!hctx) return;
    hctx.clearRect(0, 0, hw, hh);

    // Compute normalization ceiling from visible locations
    let maxVal = 0;
    const screenPts = [];
    const radius = Math.max(18, Math.min(44, 16 + state.zoom * 2.1)) * scale;
    for (const loc of locations) {
      const p = latLngToScreen(loc.lat, loc.lng, width, height);
      if (p.x < -radius * 3 || p.x > width + radius * 3 || p.y < -radius * 3 || p.y > height + radius * 3) {
        continue;
      }
      const rawVal = state.weightMode === "count" ? loc.count : Math.log1p(Math.max(1, loc.spend));
      if (rawVal > maxVal) maxVal = rawVal;
      screenPts.push({ x: p.x * scale, y: p.y * scale, val: rawVal });
    }
    if (screenPts.length === 0 || maxVal <= 0) return;

    for (const pt of screenPts) {
      const intensity = Math.max(0.2, Math.min(0.92, (pt.val / maxVal) * 0.85));
      const grad = hctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, radius);
      grad.addColorStop(0, `rgba(0,0,0,${intensity.toFixed(3)})`);
      grad.addColorStop(0.55, `rgba(0,0,0,${(intensity * 0.42).toFixed(3)})`);
      grad.addColorStop(1, "rgba(0,0,0,0)");
      hctx.fillStyle = grad;
      hctx.beginPath();
      hctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
      hctx.fill();
    }

    const imgData = hctx.getImageData(0, 0, hw, hh);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a === 0) continue;
      const p = a * 4;
      data[i] = HEAT_PALETTE[p];
      data[i + 1] = HEAT_PALETTE[p + 1];
      data[i + 2] = HEAT_PALETTE[p + 2];
      data[i + 3] = HEAT_PALETTE[p + 3];
    }
    hctx.putImageData(imgData, 0, 0);

    ctx.save();
    ctx.globalAlpha = state.layerMode === "heat" ? 0.88 : 0.72;
    ctx.drawImage(heatOffscreenCanvas, 0, 0, width, height);
    ctx.restore();
    const coordsEl = document.querySelector?.(`#${MAP_PAGE_ID} .mw-map-coords`);
    if (coordsEl) {
      coordsEl.textContent = formatCoordsBadge(state.centerLat, state.centerLng, state.zoom);
    }
  }

  function clusterLocationsOnScreen(locations, width, height) {
    const clusterRadius = 34;
    const clusters = [];

    for (const loc of locations) {
      const p = latLngToScreen(loc.lat, loc.lng, width, height);
      if (p.x < -50 || p.x > width + 50 || p.y < -50 || p.y > height + 50) continue;

      let merged = null;
      for (const c of clusters) {
        const dx = c.x - p.x;
        const dy = c.y - p.y;
        if (dx * dx + dy * dy <= clusterRadius * clusterRadius) {
          merged = c;
          break;
        }
      }
      if (merged) {
        const totalW = merged.count + loc.count;
        merged.x = (merged.x * merged.count + p.x * loc.count) / totalW;
        merged.y = (merged.y * merged.count + p.y * loc.count) / totalW;
        merged.count = totalW;
        merged.spend += loc.spend;
        merged.members.push(loc);
        if (loc.key === state.selectedPlaceKey) merged.containsSelected = true;
      } else {
        clusters.push({
          key: loc.key,
          x: p.x,
          y: p.y,
          lat: loc.lat,
          lng: loc.lng,
          count: loc.count,
          spend: loc.spend,
          label: loc.label,
          isOnline: loc.isOnline,
          precision: loc.precision,
          containsSelected: loc.key === state.selectedPlaceKey,
          members: [loc],
        });
      }
    }
    return clusters;
  }

  function paintClustersLayer(ctx, locations, width, height) {
    const clusters = clusterLocationsOnScreen(locations, width, height);
    state.paintedClusters = clusters;

    const accent = state.dark ? "#74c69d" : "#2d6a4f";
    const accentInk = state.dark ? "#0c1f17" : "#ffffff";
    const highlight = "#ff692d";

    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (const cl of clusters) {
      const isSelected = cl.containsSelected || cl.key === state.selectedPlaceKey;
      const isHovered = cl.key === state.hoveredClusterKey;
      const isMulti = cl.members.length > 1 || cl.count > 1;
      const radius = isMulti
        ? Math.max(13, Math.min(24, 11 + Math.log2(cl.count + 1) * 3.2))
        : 9.5;
      cl.hitRadius = radius + 5;

      ctx.save();
      ctx.beginPath();
      ctx.arc(cl.x, cl.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = isSelected || isHovered ? highlight : accent;
      ctx.shadowColor = "rgba(0,0,0,0.35)";
      ctx.shadowBlur = 6;
      ctx.fill();

      ctx.shadowBlur = 0;
      ctx.lineWidth = isSelected ? 2.5 : 1.75;
      if (cl.isOnline || cl.precision === "state") {
        ctx.setLineDash([3, 2]);
      }
      ctx.strokeStyle = isSelected ? "#ffffff" : state.dark ? "#161615" : "#ffffff";
      ctx.stroke();
      ctx.setLineDash([]);

      // Badge label inside pin
      const badgeText =
        cl.members.length > 1
          ? String(cl.count)
          : state.weightMode === "spend" && radius >= 15
            ? formatCompactMoney(cl.spend)
            : cl.count > 1
              ? String(cl.count)
              : "";
      if (badgeText) {
        ctx.fillStyle = isSelected || isHovered ? "#1f1b16" : accentInk;
        ctx.font = `700 ${badgeText.length > 4 ? 9.5 : 11}px system-ui, -apple-system, sans-serif`;
        ctx.fillText(badgeText, cl.x, cl.y + 0.5);
      }

      // Draw crisp label below selected or standalone zoomed-in pins
      if (isSelected || (state.zoom >= 10.5 && cl.members.length === 1)) {
        const shortLbl = String(cl.label || "").slice(0, 26);
        if (shortLbl) {
          ctx.font = "600 11px system-ui, -apple-system, sans-serif";
          const tw = ctx.measureText(shortLbl).width + 10;
          const bx = cl.x - tw / 2;
          const by = cl.y + radius + 5;
          ctx.fillStyle = state.dark ? "rgba(22, 22, 21, 0.86)" : "rgba(255, 255, 255, 0.92)";
          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(bx, by, tw, 18, 5);
          } else {
            ctx.rect(bx, by, tw, 18);
          }
          ctx.fill();
          ctx.fillStyle = state.dark ? "#f3f3f1" : "#191918";
          ctx.fillText(shortLbl, cl.x, by + 9.5);
        }
      }
      ctx.restore();
    }
  }

  function paintMapCanvas() {
    if (!mapCanvasEl) return;
    const ctx = mapCanvasEl.getContext?.("2d");
    if (!ctx) return;

    const rect = mapCanvasEl.getBoundingClientRect?.() || { width: 760, height: 520 };
    const width = Math.max(240, Math.round(rect.width || 760));
    const height = Math.max(240, Math.round(rect.height || 520));
    const dpr = Math.min(2, Number(window.devicePixelRatio || 1));

    if (mapCanvasEl.width !== Math.round(width * dpr) || mapCanvasEl.height !== Math.round(height * dpr)) {
      mapCanvasEl.width = Math.round(width * dpr);
      mapCanvasEl.height = Math.round(height * dpr);
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const { locations } = getDerivedMapData();

    paintOfflineVectorBasemap(ctx, width, height);
    paintSlippyTiles(ctx, width, height);

    if (state.layerMode === "heat" || state.layerMode === "both") {
      paintHeatLayer(ctx, locations, width, height);
    }
    if (state.layerMode === "pins" || state.layerMode === "both") {
      paintClustersLayer(ctx, locations, width, height);
    } else {
      state.paintedClusters = [];
    }

    ctx.restore();
    const coordsEl = document.querySelector?.(`#${MAP_PAGE_ID} .mw-map-coords`);
    if (coordsEl) {
      coordsEl.textContent = formatCoordsBadge(state.centerLat, state.centerLng, state.zoom);
    }
  }

  // --- Data Loading & Geocoding ---

  async function loadTransactionsForMap({ forceRefresh = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    state.error = "";
    renderMapPageContents();

    const res = await sendMapMessage({
      type: "MONARCH_MAP_FETCH_TRANSACTIONS",
      daysBack: state.daysBack,
      forceRefresh,
    });
    state.loading = false;
    state.loaded = true;

    if (!res || !res.ok) {
      state.error = res?.error || "Could not load Monarch transactions. Refresh Monarch and try again.";
      state.hasGeocodePermission = Boolean(res?.hasGeocodePermission);
      state.hasTilePermission = Boolean(res?.hasTilePermission);
      renderMapPageContents();
      return;
    }

    state.startDate = res.startDate || "";
    state.endDate = res.endDate || "";
    state.truncated = Boolean(res.truncated);
    state.hasGeocodePermission = Boolean(res.hasGeocodePermission);
    state.hasTilePermission = Boolean(res.hasTilePermission);
    state.transactions = Array.isArray(res.transactions) ? res.transactions : [];
    state.pendingGeocodes = Array.isArray(res.pendingGeocodes) ? res.pendingGeocodes : [];
    state.homeCenter = res.homeCenter || null;
    state.summary = res.summary || null;
    dataVersion += 1;

    if (!state.cameraInitialized) {
      const { locations } = getDerivedMapData();
      const rect = mapCanvasEl?.getBoundingClientRect?.();
      fitCameraToLocations(locations, rect?.width || 760, rect?.height || 520);
      state.cameraInitialized = true;
    }

    renderMapPageContents();
  }

  async function startBatchGeocode() {
    if (state.geocoding || state.pendingGeocodes.length === 0) return;
    const batch = state.pendingGeocodes.slice(0, 30);
    state.geocoding = true;
    state.geocodeDone = 0;
    state.geocodeTotal = batch.length;
    renderMapPageContents();

    const res = await sendMapMessage({
      type: "MONARCH_MAP_GEOCODE_BATCH",
      items: batch,
    });
    state.geocoding = false;

    if (res?.needsPermission) {
      state.hasGeocodePermission = false;
      renderMapPageContents();
      return;
    }
    if (res?.resolved && typeof res.resolved === "object") {
      applyResolvedGeocodeEntries(res.resolved);
    }
    if (res?.rateLimited && res.error) {
      state.error = res.error;
    }
    renderMapPageContents();
  }

  function applyResolvedGeocodeEntries(entriesMap) {
    const resolvedKeys = new Set(Object.keys(entriesMap || {}));
    if (resolvedKeys.size === 0) return;
    for (const tx of state.transactions) {
      if (!tx.geocodeKey || !resolvedKeys.has(tx.geocodeKey)) continue;
      const hit = entriesMap[tx.geocodeKey];
      if (hit?.found && Number.isFinite(Number(hit.lat)) && Number.isFinite(Number(hit.lng))) {
        tx.lat = Number(hit.lat);
        tx.lng = Number(hit.lng);
        tx.label = String(hit.label || tx.label || tx.merchant);
        tx.precision = hit.precision || "poi";
        tx.source = "osm";
      }
      tx.geocodeKey = null;
    }
    state.pendingGeocodes = state.pendingGeocodes.filter((p) => !resolvedKeys.has(p.cacheKey));
    dataVersion += 1;
  }

  async function saveManualLocationOverride(lat, lng, label) {
    const ed = state.editingTx;
    if (!ed) return;
    const scope = ed.scope === "tx" ? "tx" : "merchant";
    const key = scope === "tx" ? ed.id : ed.merchantKey;
    const res = await sendMapMessage({
      type: "MONARCH_MAP_SET_OVERRIDE",
      scope,
      key,
      lat,
      lng,
      label,
    });
    if (!res?.ok) {
      state.error = res?.error || "Could not save location override.";
      renderMapPageContents();
      return;
    }

    for (const tx of state.transactions) {
      if ((scope === "tx" && tx.id === ed.id) || (scope === "merchant" && tx.merchantKey === ed.merchantKey)) {
        tx.lat = lat;
        tx.lng = lng;
        tx.label = label;
        tx.precision = "custom";
        tx.source = "custom";
        tx.isOnline = false;
        tx.geocodeKey = null;
      }
    }
    state.selectedPlaceKey = `${lat.toFixed(3)},${lng.toFixed(3)}`;
    state.centerLat = lat;
    state.centerLng = lng;
    if (state.zoom < 11) state.zoom = 12;
    state.editingTx = null;
    state.pickOnMapMode = false;
    dataVersion += 1;
    renderMapPageContents();
  }

  // --- UI Construction ---

  function buildCalendarStrip(filteredTxs) {
    const card = document.createElement("section");
    card.className = "mw-map-calendar-card";
    card.id = "mw-map-calendar-strip";
    card.setAttribute("aria-label", "Daily transaction heat map");

    const byDay = new Map();
    for (const tx of filteredTxs) {
      if (!tx.date) continue;
      const cur = byDay.get(tx.date) || { spend: 0, count: 0 };
      cur.spend += tx.spend;
      cur.count += 1;
      byDay.set(tx.date, cur);
    }

    const endD = state.endDate ? new Date(`${state.endDate}T12:00:00Z`) : new Date();
    const spanDays = state.daysBack === "all" ? 370 : Math.min(Number(state.daysBack) || 180, 370);
    const startD = new Date(endD.getTime() - spanDays * 86_400_000);
    // Align to Sunday start so rows match Sun–Sat cleanly
    startD.setUTCDate(startD.getUTCDate() - startD.getUTCDay());
    const stripStartIso = startD.toISOString().slice(0, 10);
    const stripEndIso = endD.toISOString().slice(0, 10);

    const head = document.createElement("div");
    head.className = "mw-map-cal-head";
    const title = document.createElement("h2");
    title.className = "mw-map-cal-title";
    title.textContent =
      state.selectedDate
        ? `Daily activity · Filtered to ${state.selectedDate}`
        : `Daily activity (${stripStartIso} – ${stripEndIso})`;

    const legend = document.createElement("div");
    legend.className = "mw-map-cal-legend";
    const lessSpan = document.createElement("span");
    lessSpan.textContent = "Less";
    legend.appendChild(lessSpan);
    for (const lvl of ["0", "1", "2", "3", "4"]) {
      const sw = document.createElement("span");
      sw.className = "mw-map-cal-swatch mw-map-cal-cell";
      sw.setAttribute("data-level", lvl);
      sw.setAttribute("aria-hidden", "true");
      legend.appendChild(sw);
    }
    const moreSpan = document.createElement("span");
    moreSpan.textContent = "More";
    legend.appendChild(moreSpan);

    if (state.selectedDate) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "mw-map-btn mw-map-btn-xs";
      clearBtn.textContent = "Clear day";
      clearBtn.addEventListener("click", () => {
        state.selectedDate = "";
        renderMapPageContents();
      });
      legend.appendChild(clearBtn);
    }
    head.append(title, legend);
    card.appendChild(head);

    const vals = [];
    for (const v of byDay.values()) {
      const metric = state.weightMode === "count" ? v.count : v.spend;
      if (metric > 0) vals.push(metric);
    }
    vals.sort((a, b) => a - b);
    const q1 = vals[Math.floor(vals.length * 0.25)] || 1;
    const q2 = vals[Math.floor(vals.length * 0.5)] || q1 * 2;
    const q3 = vals[Math.floor(vals.length * 0.78)] || q2 * 2;

    const scrollWrap = document.createElement("div");
    scrollWrap.className = "mw-map-cal-scroll";
    const grid = document.createElement("div");
    grid.className = "mw-map-cal-grid";

    const cursor = new Date(startD.getTime());
    while (cursor <= endD) {
      const iso = cursor.toISOString().slice(0, 10);
      const d = byDay.get(iso);
      const metric = d ? (state.weightMode === "count" ? d.count : d.spend) : 0;
      const lvl = metric <= 0 ? 0 : metric <= q1 ? 1 : metric <= q2 ? 2 : metric <= q3 ? 3 : 4;

      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "mw-map-cal-cell";
      cell.setAttribute("data-level", String(lvl));
      cell.setAttribute("data-date", iso);
      cell.setAttribute("aria-pressed", state.selectedDate === iso ? "true" : "false");
      const summaryLabel = d
        ? `${iso}: ${formatMoney(d.spend)} (${d.count} ${d.count === 1 ? "charge" : "charges"})`
        : `${iso}: $0`;
      cell.title = summaryLabel;
      cell.setAttribute("aria-label", summaryLabel);
      cell.addEventListener("click", () => {
        state.selectedDate = state.selectedDate === iso ? "" : iso;
        renderMapPageContents();
      });
      grid.appendChild(cell);
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    scrollWrap.appendChild(grid);
    scrollWrap.addEventListener("scroll", () => {
      lastCalendarScrollLeft = scrollWrap.scrollLeft || 0;
    });
    card.appendChild(scrollWrap);
    requestAnimationFrame(() => {
      if (!calendarScrolledOnce && scrollWrap.scrollWidth > scrollWrap.clientWidth) {
        scrollWrap.scrollLeft = scrollWrap.scrollWidth;
        lastCalendarScrollLeft = scrollWrap.scrollLeft;
        calendarScrolledOnce = true;
      } else if (lastCalendarScrollLeft > 0) {
        scrollWrap.scrollLeft = lastCalendarScrollLeft;
      }
    });
    return card;
  }

  function wireCanvasInteractions(canvas, tooltipEl) {
    const findHitCluster = (sx, sy) => {
      for (let i = state.paintedClusters.length - 1; i >= 0; i--) {
        const cl = state.paintedClusters[i];
        const dx = cl.x - sx;
        const dy = cl.y - sy;
        const r = cl.hitRadius || 16;
        if (dx * dx + dy * dy <= r * r) return cl;
      }
      return null;
    };

    const zoomAtPoint = (deltaZoom, sx, sy) => {
      const rect = canvas.getBoundingClientRect?.() || { width: 760, height: 520 };
      const width = rect.width || 760;
      const height = rect.height || 520;
      const before = screenToLatLng(sx, sy, width, height);
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.zoom + deltaZoom));
      if (nextZoom === state.zoom) return;
      state.zoom = nextZoom;
      const afterPt = latLngToWorldPx(before.lat, before.lng, state.zoom);
      const newCenterWorldX = afterPt.x - (sx - width / 2);
      const newCenterWorldY = afterPt.y - (sy - height / 2);
      const newCenter = worldPxToLatLng(newCenterWorldX, newCenterWorldY, state.zoom);
      state.centerLat = newCenter.lat;
      state.centerLng = newCenter.lng;
      scheduleCanvasPaint();
    };

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      canvas.setPointerCapture?.(e.pointerId);
      const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0, width: 760, height: 520 };
      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        rect,
      };
      if (!state.pickOnMapMode) canvas.classList?.add?.("is-dragging");
    });

    canvas.addEventListener("pointermove", (e) => {
      const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0, width: 760, height: 520 };
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (dragState && dragState.pointerId === e.pointerId) {
        const dx = e.clientX - dragState.lastX;
        const dy = e.clientY - dragState.lastY;
        if (Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY) > 4) {
          dragState.moved = true;
        }
        dragState.lastX = e.clientX;
        dragState.lastY = e.clientY;
        const centerWorld = latLngToWorldPx(state.centerLat, state.centerLng, state.zoom);
        const nextCenter = worldPxToLatLng(centerWorld.x - dx, centerWorld.y - dy, state.zoom);
        state.centerLat = nextCenter.lat;
        state.centerLng = nextCenter.lng;
        if (tooltipEl) tooltipEl.hidden = true;
        scheduleCanvasPaint();
        return;
      }

      if (state.pickOnMapMode) {
        if (tooltipEl) tooltipEl.hidden = true;
        return;
      }

      const hit = findHitCluster(sx, sy);
      const nextHover = hit ? hit.key : null;
      if (nextHover !== state.hoveredClusterKey) {
        state.hoveredClusterKey = nextHover;
        scheduleCanvasPaint();
      }
      if (tooltipEl) {
        if (hit) {
          tooltipEl.hidden = false;
          const title = hit.members.length > 1 ? `${hit.members.length} places` : hit.label;
          tooltipEl.textContent = `${title} · ${formatMoney(hit.spend)} (${hit.count})`;
          tooltipEl.style.left = `${Math.min(Math.max(8, sx + 14), Math.max(8, (rect.width || 760) - 220))}px`;
          tooltipEl.style.top = `${Math.max(8, sy - 32)}px`;
        } else {
          tooltipEl.hidden = true;
        }
      }
    });

    canvas.addEventListener("pointerup", (e) => {
      if (!dragState || dragState.pointerId !== e.pointerId) return;
      const wasDrag = dragState.moved;
      const rect = canvas.getBoundingClientRect?.() || dragState.rect;
      dragState = null;
      canvas.classList?.remove?.("is-dragging");
      if (wasDrag) return;

      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (state.pickOnMapMode && state.editingTx) {
        const picked = screenToLatLng(sx, sy, rect.width || 760, rect.height || 520);
        saveManualLocationOverride(
          Number(picked.lat.toFixed(5)),
          Number(picked.lng.toFixed(5)),
          state.editingTx.label || `${picked.lat.toFixed(4)}, ${picked.lng.toFixed(4)}`
        );
        return;
      }

      const hit = findHitCluster(sx, sy);
      if (hit) {
        if (hit.members.length > 1 && state.zoom < 15) {
          fitCameraToLocations(hit.members, rect.width || 760, rect.height || 520);
          state.zoom = Math.max(state.zoom, Math.min(15, state.zoom + 1.5));
          scheduleCanvasPaint();
        } else {
          state.selectedPlaceKey = hit.members[0].key;
          state.sidebarTab = "locations";
          renderMapPageContents();
        }
      }
    });

    canvas.addEventListener("pointercancel", () => {
      dragState = null;
      canvas.classList?.remove?.("is-dragging");
    });

    canvas.addEventListener("pointerleave", () => {
      if (state.hoveredClusterKey) {
        state.hoveredClusterKey = null;
        scheduleCanvasPaint();
      }
      if (tooltipEl) tooltipEl.hidden = true;
    });

    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0, width: 760, height: 520 };
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
        const dy = Number(e.deltaY) * unit;
        if (!Number.isFinite(dy) || dy === 0) return;
        const sensitivity = e.ctrlKey ? 0.003 : 0.0011;
        const delta = Math.max(-0.18, Math.min(0.18, -dy * sensitivity));
        zoomAtPoint(delta, sx, sy);
      },
      { passive: false }
    );

    canvas.addEventListener("dblclick", (e) => {
      if (state.pickOnMapMode) return;
      const rect = canvas.getBoundingClientRect?.() || { left: 0, top: 0, width: 760, height: 520 };
      zoomAtPoint(1.4, e.clientX - rect.left, e.clientY - rect.top);
    });

    canvas.addEventListener("keydown", (e) => {
      const panStep = 64;
      const centerWorld = latLngToWorldPx(state.centerLat, state.centerLng, state.zoom);
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        const next = worldPxToLatLng(centerWorld.x - panStep, centerWorld.y, state.zoom);
        state.centerLat = next.lat;
        state.centerLng = next.lng;
        scheduleCanvasPaint();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        const next = worldPxToLatLng(centerWorld.x + panStep, centerWorld.y, state.zoom);
        state.centerLat = next.lat;
        state.centerLng = next.lng;
        scheduleCanvasPaint();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const next = worldPxToLatLng(centerWorld.x, centerWorld.y - panStep, state.zoom);
        state.centerLat = next.lat;
        state.centerLng = next.lng;
        scheduleCanvasPaint();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = worldPxToLatLng(centerWorld.x, centerWorld.y + panStep, state.zoom);
        state.centerLat = next.lat;
        state.centerLng = next.lng;
        scheduleCanvasPaint();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        state.zoom = Math.min(MAX_ZOOM, state.zoom + 1);
        scheduleCanvasPaint();
      } else if (e.key === "-") {
        e.preventDefault();
        state.zoom = Math.max(MIN_ZOOM, state.zoom - 1);
        scheduleCanvasPaint();
      } else if (e.key === "0") {
        e.preventDefault();
        const { locations } = groupLocations(getFilteredTransactions());
        const rect = canvas.getBoundingClientRect?.();
        fitCameraToLocations(locations, rect?.width || 760, rect?.height || 520);
        scheduleCanvasPaint();
      }
    });
  }

  function sourceBadgeLabel(source, isOnline) {
    if (source === "custom") return "Pinned";
    if (isOnline) return "Online";
    if (source === "osm") return "OSM";
    if (source === "parsed_airport") return "Airport";
    if (source === "parsed_transit") return "Transit";
    if (source === "parsed_zip") return "ZIP";
    if (source === "parsed_state") return "State";
    if (source === "parsed_city") return "City";
    return "Unlocated";
  }

  function buildFixEditorPanel() {
    const ed = state.editingTx;
    if (!ed) return null;
    const panel = document.createElement("div");
    panel.className = "mw-map-fix-panel";

    const head = document.createElement("div");
    head.className = "mw-map-loc-top";
    const title = document.createElement("strong");
    title.textContent = `Set location: ${ed.merchant}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "mw-map-btn mw-map-btn-xs";
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", () => {
      state.editingTx = null;
      state.pickOnMapMode = false;
      renderMapPageContents();
    });
    head.append(title, closeBtn);
    panel.appendChild(head);

    const searchRow = document.createElement("div");
    searchRow.className = "mw-map-fix-row";
    const inp = document.createElement("input");
    inp.type = "search";
    inp.id = "mw-map-fix-search";
    inp.className = "mw-map-input";
    inp.setAttribute("aria-label", "Search place or enter latitude, longitude");
    inp.placeholder = "City, address, or lat, lng…";
    inp.value = ed.query || "";
    inp.addEventListener("input", () => {
      ed.query = inp.value;
    });

    const doSearch = async () => {
      const q = inp.value.trim();
      ed.query = q;
      // Direct "lat, lng" input support
      const coord = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(q);
      if (coord) {
        await saveManualLocationOverride(Number(coord[1]), Number(coord[2]), ed.merchant);
        return;
      }
      if (q.length < 2) return;
      ed.searching = true;
      renderMapPageContents();
      const res = await sendMapMessage({
        type: "MONARCH_MAP_SEARCH_PLACE",
        query: q,
        biasLat: state.homeCenter?.lat ?? null,
        biasLng: state.homeCenter?.lng ?? null,
      });
      ed.searching = false;
      if (res && !res.ok && !res.needsPermission) {
        state.error = res.error || "Place search failed.";
      }
      ed.results = Array.isArray(res?.results) ? res.results : [];
      renderMapPageContents();
    };

    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doSearch();
      }
    });

    const findBtn = document.createElement("button");
    findBtn.type = "button";
    findBtn.className = "mw-map-btn mw-map-btn-primary mw-map-btn-xs";
    findBtn.textContent = ed.searching ? "…" : "Search";
    findBtn.addEventListener("click", doSearch);

    const pickBtn = document.createElement("button");
    pickBtn.type = "button";
    pickBtn.className = "mw-map-btn mw-map-btn-xs";
    pickBtn.setAttribute("aria-pressed", state.pickOnMapMode ? "true" : "false");
    pickBtn.textContent = state.pickOnMapMode ? "Cancel pin" : "Pick on map";
    pickBtn.addEventListener("click", () => {
      state.pickOnMapMode = !state.pickOnMapMode;
      renderMapPageContents();
    });
    searchRow.append(inp, findBtn, pickBtn);
    panel.appendChild(searchRow);

    const scopeRow = document.createElement("div");
    scopeRow.className = "mw-map-fix-row";
    const scopeSeg = document.createElement("div");
    scopeSeg.className = "mw-map-seg";
    for (const opt of [
      { key: "merchant", label: "All matching merchant" },
      { key: "tx", label: "This charge only" },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = opt.label;
      b.setAttribute("aria-pressed", ed.scope === opt.key ? "true" : "false");
      b.addEventListener("click", () => {
        ed.scope = opt.key;
        renderMapPageContents();
      });
      scopeSeg.appendChild(b);
    }
    scopeRow.appendChild(scopeSeg);
    panel.appendChild(scopeRow);

    if (Array.isArray(ed.results) && ed.results.length > 0) {
      const ul = document.createElement("ul");
      ul.className = "mw-map-fix-results";
      ul.setAttribute("role", "list");
      for (const hit of ed.results) {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "mw-map-fix-result-btn";
        btn.textContent = `${hit.label} (${hit.lat.toFixed(3)}, ${hit.lng.toFixed(3)})`;
        btn.addEventListener("click", () => {
          saveManualLocationOverride(hit.lat, hit.lng, hit.label);
        });
        li.appendChild(btn);
        ul.appendChild(li);
      }
      panel.appendChild(ul);
    }
    return panel;
  }

  function buildGoogleMapsUrl(lat, lng, label) {
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat.toFixed(5)},${lng.toFixed(5)}`)}`;
    }
    if (label) {
      return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(String(label))}`;
    }
    return "";
  }

  function buildTxRowElement(tx) {
    const row = document.createElement("div");
    row.className = "mw-map-tx-row";

    const top = document.createElement("div");
    top.className = "mw-map-tx-line";

    const link = document.createElement("a");
    link.className = "mw-map-tx-link";
    link.setAttribute("href", `/transactions/${encodeURIComponent(tx.id)}`);
    link.textContent = tx.merchant;
    link.setAttribute("aria-label", `${tx.merchant} ${formatMoney(tx.amount)} on ${tx.date}`);
    link.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button !== undefined && e.button !== 0)) return;
      e.preventDefault();
      navigateSpa(`/transactions/${encodeURIComponent(tx.id)}`);
    });

    const rightWrap = document.createElement("span");
    rightWrap.style.display = "inline-flex";
    rightWrap.style.alignItems = "center";
    rightWrap.style.gap = "6px";

    const amtSpan = document.createElement("span");
    amtSpan.className = "mw-map-loc-amt";
    amtSpan.textContent = formatMoney(tx.amount);

    const fixBtn = document.createElement("button");
    fixBtn.type = "button";
    fixBtn.className = "mw-map-btn mw-map-btn-xs";
    fixBtn.textContent = "Fix";
    fixBtn.setAttribute("aria-label", `Fix location for ${tx.merchant}`);
    fixBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.editingTx = {
        id: tx.id,
        merchant: tx.merchant,
        merchantKey: tx.merchantKey,
        label: tx.label || tx.merchant,
        query: tx.label || tx.merchant,
        scope: "merchant",
        results: [],
        searching: false,
      };
      state.pickOnMapMode = false;
      renderMapPageContents();
    });

    rightWrap.append(amtSpan, fixBtn);
    top.append(link, rightWrap);
    row.appendChild(top);

    const sub = document.createElement("div");
    sub.className = "mw-map-tx-clue";
    sub.textContent = [tx.date, tx.category, tx.plaidName && tx.plaidName !== tx.merchant ? tx.plaidName : ""]
      .filter(Boolean)
      .join(" · ");
    row.appendChild(sub);

    return row;
  }

  function renderMapPageContents() {
    const page = document.getElementById(MAP_PAGE_ID);
    if (!page) return;

    state.dark = detectDarkTheme();
    page.setAttribute("data-theme", state.dark ? "dark" : "light");

    const prevListScrollEl = page.querySelector?.(".mw-map-list-scroll");
    const prevListScrollTop = prevListScrollEl ? Number(prevListScrollEl.scrollTop || 0) : 0;

    const { calendarTxs, filtered, locations, unlocated, totalSpend } = getDerivedMapData();

    const children = [];

    // 0. Unified same-viewport Milkweed page navigation strip
    const pageNav = document.createElement("nav");
    pageNav.className = "mw-pagenav";
    pageNav.setAttribute("aria-label", "Milkweed pages");
    for (const item of [
      { label: "Reconcile", href: "/transactions/retail-sync", active: false },
      { label: "Map", href: "/transactions?view=milkweed-map", active: true },
      { label: "Analytics", href: "/transactions?view=milkweed", active: false },
      { label: "Settings", href: "/settings/referrals", active: false },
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
    children.push(pageNav);

    // 1. Header + Primary Controls
    const header = document.createElement("header");
    header.className = "mw-map-header";

    const titleBlock = document.createElement("div");
    titleBlock.className = "mw-map-title-block";
    const h1 = document.createElement("h1");
    h1.className = "mw-map-h1";
    h1.textContent = "Map";
    const summaryEl = document.createElement("span");
    summaryEl.className = "mw-map-summary";
    summaryEl.setAttribute("role", "status");
    summaryEl.setAttribute("aria-live", "polite");
    summaryEl.textContent = state.loading
      ? "Loading Monarch transactions…"
      : `${formatMoney(totalSpend)} · ${locations.length} ${locations.length === 1 ? "place" : "places"} · ${unlocated.length} unlocated`;
    titleBlock.append(h1, summaryEl);

    const toolbar = document.createElement("div");
    toolbar.className = "mw-map-toolbar";

    // Range select
    const rangeSel = document.createElement("select");
    rangeSel.id = "mw-map-range";
    rangeSel.className = "mw-map-select";
    rangeSel.setAttribute("aria-label", "Date range");
    for (const opt of [
      { v: "30", l: "30 days" },
      { v: "90", l: "90 days" },
      { v: "180", l: "6 months" },
      { v: "365", l: "1 year" },
      { v: "1095", l: "3 years" },
      { v: "1825", l: "5 years" },
      { v: "3650", l: "10 years" },
      { v: "all", l: "All time" },
    ]) {
      const o = document.createElement("option");
      o.value = opt.v;
      o.textContent = opt.l;
      if (String(state.daysBack) === opt.v) o.selected = true;
      rangeSel.appendChild(o);
    }
    rangeSel.value = String(state.daysBack);
    rangeSel.addEventListener("change", () => {
      state.daysBack = rangeSel.value === "all" ? "all" : (Number.parseInt(rangeSel.value, 10) || 180);
      state.selectedDate = "";
      state.cameraInitialized = false;
      loadTransactionsForMap({ forceRefresh: false });
    });

    // Layer segmented toggle (Both / Heat / Pins)
    const layerSeg = document.createElement("div");
    layerSeg.className = "mw-map-seg";
    layerSeg.setAttribute("role", "group");
    layerSeg.setAttribute("aria-label", "Map overlay");
    for (const m of [
      { k: "both", l: "Both" },
      { k: "heat", l: "Heat" },
      { k: "pins", l: "Pins" },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = m.l;
      b.setAttribute("aria-pressed", state.layerMode === m.k ? "true" : "false");
      b.addEventListener("click", () => {
        state.layerMode = m.k;
        renderMapPageContents();
      });
      layerSeg.appendChild(b);
    }

    // Weight segmented toggle (Spend / Count)
    const weightSeg = document.createElement("div");
    weightSeg.className = "mw-map-seg";
    weightSeg.setAttribute("role", "group");
    weightSeg.setAttribute("aria-label", "Weight by");
    for (const w of [
      { k: "spend", l: "Spend" },
      { k: "count", l: "Count" },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = w.l;
      b.setAttribute("aria-pressed", state.weightMode === w.k ? "true" : "false");
      b.addEventListener("click", () => {
        state.weightMode = w.k;
        renderMapPageContents();
      });
      weightSeg.appendChild(b);
    }

    const onlineBtn = document.createElement("button");
    onlineBtn.type = "button";
    onlineBtn.className = "mw-map-btn";
    onlineBtn.id = "mw-map-online-toggle";
    onlineBtn.setAttribute("aria-pressed", state.includeOnline ? "true" : "false");
    onlineBtn.textContent = state.includeOnline ? "+ Online" : "In-person";
    onlineBtn.addEventListener("click", () => {
      state.includeOnline = !state.includeOnline;
      renderMapPageContents();
    });

    const calBtn = document.createElement("button");
    calBtn.type = "button";
    calBtn.className = "mw-map-btn";
    calBtn.setAttribute("aria-pressed", state.showCalendar ? "true" : "false");
    calBtn.textContent = "Calendar";
    calBtn.addEventListener("click", () => {
      state.showCalendar = !state.showCalendar;
      renderMapPageContents();
    });

    const providerSel = document.createElement("select");
    providerSel.id = "mw-map-provider";
    providerSel.className = "mw-map-select";
    providerSel.setAttribute("aria-label", "Map provider");
    for (const p of [
      { v: "esri", l: "ArcGIS Map" },
      { v: "osm", l: "OpenStreetMap" },
      { v: "esri-street", l: "Street Map" },
      { v: "esri-sat", l: "Satellite" },
      { v: "vector", l: "Vector" },
    ]) {
      const o = document.createElement("option");
      o.value = p.v;
      o.textContent = p.l;
      if (state.provider === p.v) o.selected = true;
      providerSel.appendChild(o);
    }
    providerSel.value = state.provider;
    providerSel.addEventListener("change", () => {
      state.provider = providerSel.value || "esri";
      state.anyTileLoaded = false;
      scheduleCanvasPaint();
      renderMapPageContents();
    });

    toolbar.append(rangeSel, providerSel, layerSeg, weightSeg, onlineBtn, calBtn);

    if (!state.hasTilePermission && state.provider !== "vector") {
      const tilesBtn = document.createElement("button");
      tilesBtn.type = "button";
      tilesBtn.id = "mw-map-tiles-btn";
      tilesBtn.className = "mw-map-btn mw-map-btn-primary";
      tilesBtn.textContent = "Enable map tiles ↗";
      tilesBtn.title = "Allow Milkweed to load street map tiles from ArcGIS / OpenStreetMap.";
      tilesBtn.addEventListener("click", () => {
        sendMapMessage({ type: "OPEN_PERMISSIONS_HELPER", grant: "maps" });
      });
      toolbar.appendChild(tilesBtn);
    }

    // Optional OpenStreetMap location lookup button
    if (state.geocoding) {
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "mw-map-btn";
      stopBtn.textContent = `Stop (${state.geocodeDone}/${state.geocodeTotal})`;
      stopBtn.addEventListener("click", () => {
        sendMapMessage({ type: "MONARCH_MAP_CANCEL_GEOCODE" });
      });
      toolbar.appendChild(stopBtn);
    } else if (state.pendingGeocodes.length > 0) {
      const locBtn = document.createElement("button");
      locBtn.type = "button";
      locBtn.id = "mw-map-locate-btn";
      locBtn.className = "mw-map-btn mw-map-btn-primary";
      if (state.hasGeocodePermission) {
        locBtn.textContent = `Locate (${Math.min(30, state.pendingGeocodes.length)})`;
        locBtn.title = "Look up up to 30 merchant/city names via OpenStreetMap Nominatim (amounts and dates are never sent).";
        locBtn.addEventListener("click", startBatchGeocode);
      } else {
        locBtn.textContent = "Enable OSM Search ↗";
        locBtn.addEventListener("click", () => {
          sendMapMessage({ type: "OPEN_PERMISSIONS_HELPER", grant: "maps" });
        });
      }
      toolbar.appendChild(locBtn);
    }

    const pngBtn = document.createElement("button");
    pngBtn.type = "button";
    pngBtn.id = "mw-map-export-png";
    pngBtn.className = "mw-map-btn";
    pngBtn.textContent = "Save PNG";
    pngBtn.title = "Download a high-resolution vintage Spending Atlas PNG";
    pngBtn.disabled = state.loading;
    pngBtn.addEventListener("click", () => exportMapAtlasPng());
    toolbar.appendChild(pngBtn);

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "mw-map-btn";
    refreshBtn.disabled = state.loading;
    refreshBtn.textContent = "Refresh";
    refreshBtn.addEventListener("click", () => loadTransactionsForMap({ forceRefresh: true }));
    toolbar.appendChild(refreshBtn);

    header.append(titleBlock, toolbar);
    children.push(header);

    // 2. Filter Row (Category + Search)
    const filterRow = document.createElement("div");
    filterRow.className = "mw-map-filter-row";

    const catTotals = new Map();
    for (const tx of state.transactions) {
      if (tx.isTransfer) continue;
      catTotals.set(tx.category, (catTotals.get(tx.category) || 0) + tx.spend);
    }
    const catSel = document.createElement("select");
    catSel.id = "mw-map-category";
    catSel.className = "mw-map-select";
    catSel.setAttribute("aria-label", "Category");
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = "All categories";
    catSel.appendChild(allOpt);
    for (const [catName] of Array.from(catTotals.entries()).sort((a, b) => b[1] - a[1])) {
      const o = document.createElement("option");
      o.value = catName;
      o.textContent = catName;
      if (state.categoryFilter === catName) o.selected = true;
      catSel.appendChild(o);
    }
    catSel.value = state.categoryFilter;
    catSel.addEventListener("change", () => {
      state.categoryFilter = catSel.value;
      renderMapPageContents();
    });

    if (!searchInputEl) {
      searchInputEl = document.createElement("input");
      searchInputEl.type = "search";
      searchInputEl.id = "mw-map-search";
      searchInputEl.className = "mw-map-input";
      searchInputEl.setAttribute("aria-label", "Filter transactions or places");
      searchInputEl.placeholder = "Filter merchant, city, or note…";
      searchInputEl.addEventListener("input", () => {
        state.searchQuery = searchInputEl.value;
        state.txVisibleLimit = 150;
        renderMapPageContents();
      });
    }
    if (searchInputEl.value !== state.searchQuery) {
      searchInputEl.value = state.searchQuery;
    }

    filterRow.append(catSel, searchInputEl);
    children.push(filterRow);

    if (state.loading || state.geocoding) {
      const prog = document.createElement("progress");
      prog.className = "mw-map-progress";
      if (state.geocoding && state.geocodeTotal > 0) {
        prog.max = state.geocodeTotal;
        prog.value = state.geocodeDone;
      }
      children.push(prog);
    }

    if (state.error) {
      const alertBox = document.createElement("div");
      alertBox.className = "mw-map-alert";
      alertBox.setAttribute("role", "alert");
      const msg = document.createElement("span");
      msg.textContent = state.error;
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "mw-map-btn mw-map-btn-xs";
      retryBtn.textContent = "Retry";
      retryBtn.addEventListener("click", () => loadTransactionsForMap({ forceRefresh: true }));
      alertBox.append(msg, retryBtn);
      children.push(alertBox);
    }

    // 3. Calendar Heat Map Strip (uses calendarTxs so clicking a day highlights it without blanking other days)
    if (state.showCalendar && state.transactions.length > 0) {
      children.push(buildCalendarStrip(calendarTxs));
    }

    // 4. Split View: Map Stage + Scrollable Locations Sidebar
    const split = document.createElement("div");
    split.className = "mw-map-split";

    // Preserve existing canvas DOM node when already mounted so drag/tiles stay rock-solid
    let stage = page.querySelector?.(".mw-map-stage");
    let tooltipEl = stage?.querySelector?.(".mw-map-tooltip") || null;
    if (!stage || !mapCanvasEl) {
      stage = document.createElement("div");
      stage.className = "mw-map-stage";

      mapCanvasEl = document.createElement("canvas");
      mapCanvasEl.className = "mw-map-canvas";
      mapCanvasEl.tabIndex = 0;
      mapCanvasEl.setAttribute("role", "application");
      mapCanvasEl.setAttribute(
        "aria-label",
        "Interactive transaction map. Use arrow keys to pan, plus or minus to zoom, and 0 to fit all locations."
      );

      tooltipEl = document.createElement("div");
      tooltipEl.className = "mw-map-tooltip";
      tooltipEl.hidden = true;

      const zoomControls = document.createElement("div");
      zoomControls.className = "mw-map-zoom-controls";
      const makeZoomBtn = (label, aria, onClick, id = "") => {
        const b = document.createElement("button");
        b.type = "button";
        if (id) b.id = id;
        b.textContent = label;
        b.title = aria;
        b.setAttribute("aria-label", aria);
        b.addEventListener("click", onClick);
        return b;
      };
      const homeBtn = makeZoomBtn(
        "⌂",
        state.homeCenter ? "Center on home area" : "Home area unavailable",
        () => {
          if (state.homeCenter) {
            state.centerLat = state.homeCenter.lat;
            state.centerLng = state.homeCenter.lng;
            state.zoom = 11;
            scheduleCanvasPaint();
          }
        },
        "mw-map-home-btn"
      );
      homeBtn.disabled = !state.homeCenter;
      zoomControls.append(
        makeZoomBtn("+", "Zoom in", () => {
          state.zoom = Math.min(MAX_ZOOM, state.zoom + 1);
          scheduleCanvasPaint();
        }),
        makeZoomBtn("−", "Zoom out", () => {
          state.zoom = Math.max(MIN_ZOOM, state.zoom - 1);
          scheduleCanvasPaint();
        }),
        makeZoomBtn("⊡", "Fit all pins", () => {
          const { locations: locs } = groupLocations(getFilteredTransactions());
          const rect = mapCanvasEl?.getBoundingClientRect?.();
          fitCameraToLocations(locs, rect?.width || 760, rect?.height || 520);
          scheduleCanvasPaint();
        }),
        homeBtn
      );

      const credit = document.createElement("div");
      credit.className = "mw-map-credit";
      const setCreditNode = (el) => {
        el.replaceChildren();
        if (!state.hasTilePermission || state.provider === "vector") {
          el.textContent = "Offline basemap";
        } else if (state.provider === "osm") {
          const a = document.createElement("a");
          a.href = "https://www.openstreetmap.org/copyright";
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = "© OpenStreetMap contributors";
          a.style.color = "inherit";
          el.appendChild(a);
        } else {
          el.textContent = "Tiles © Esri";
        }
      };
      setCreditNode(credit);

      const coords = document.createElement("div");
      coords.className = "mw-map-coords";
      coords.textContent = formatCoordsBadge(state.centerLat, state.centerLng, state.zoom);

      stage.append(mapCanvasEl, tooltipEl, zoomControls, coords, credit);
      wireCanvasInteractions(mapCanvasEl, tooltipEl);

      if (typeof ResizeObserver === "function") {
        if (canvasResizeObserver) canvasResizeObserver.disconnect();
        canvasResizeObserver = new ResizeObserver(() => scheduleCanvasPaint());
        canvasResizeObserver.observe(stage);
      }
    }

    mapCanvasEl.classList?.toggle?.("is-picking", Boolean(state.pickOnMapMode));
    const liveHomeBtn = stage.querySelector?.("#mw-map-home-btn");
    if (liveHomeBtn) {
      liveHomeBtn.disabled = !state.homeCenter;
      const homeLabel = state.homeCenter ? "Center on home area" : "Home area unavailable";
      liveHomeBtn.title = homeLabel;
      liveHomeBtn.setAttribute("aria-label", homeLabel);
    }
    const creditEl = stage.querySelector?.(".mw-map-credit");
    if (creditEl) {
      creditEl.replaceChildren();
      if (!state.hasTilePermission || state.provider === "vector") {
        creditEl.textContent = "Offline basemap";
      } else if (state.provider === "osm") {
        const a = document.createElement("a");
        a.href = "https://www.openstreetmap.org/copyright";
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = "© OpenStreetMap contributors";
        a.style.color = "inherit";
        creditEl.appendChild(a);
      } else {
        creditEl.textContent = "Tiles © Esri";
      }
    }
    const existingPickBanner = stage.querySelector?.(".mw-map-pick-banner");
    if (existingPickBanner) existingPickBanner.remove?.();
    if (state.pickOnMapMode && state.editingTx) {
      const pickBanner = document.createElement("div");
      pickBanner.className = "mw-map-pick-banner";
      pickBanner.textContent = `Click the map to pin ${state.editingTx.merchant}`;
      const cancelPick = document.createElement("button");
      cancelPick.type = "button";
      cancelPick.className = "mw-map-btn mw-map-btn-xs";
      cancelPick.textContent = "Cancel";
      cancelPick.addEventListener("click", () => {
        state.pickOnMapMode = false;
        renderMapPageContents();
      });
      pickBanner.appendChild(cancelPick);
      stage.appendChild(pickBanner);
    }

    // Right Sidebar
    const sidebar = document.createElement("aside");
    sidebar.className = "mw-map-sidebar";
    sidebar.setAttribute("aria-label", "Locations and transactions");

    const tablist = document.createElement("div");
    tablist.className = "mw-map-tablist";
    tablist.setAttribute("role", "tablist");
    const mapTabDefs = [
      { k: "locations", label: `Places (${locations.length})` },
      { k: "transactions", label: `Charges (${filtered.length})` },
      { k: "unlocated", label: `Unlocated (${unlocated.length})` },
    ];
    for (let ti = 0; ti < mapTabDefs.length; ti++) {
      const t = mapTabDefs[ti];
      const tabBtn = document.createElement("button");
      tabBtn.type = "button";
      tabBtn.id = `mw-map-tab-${t.k}`;
      tabBtn.className = "mw-map-tab";
      tabBtn.setAttribute("role", "tab");
      const isSelectedTab = state.sidebarTab === t.k;
      tabBtn.setAttribute("aria-selected", isSelectedTab ? "true" : "false");
      tabBtn.tabIndex = isSelectedTab ? 0 : -1;
      tabBtn.textContent = t.label;
      tabBtn.addEventListener("click", () => {
        state.sidebarTab = t.k;
        renderMapPageContents();
      });
      tabBtn.addEventListener("keydown", (e) => {
        let nextIdx = -1;
        if (e.key === "ArrowRight") nextIdx = (ti + 1) % mapTabDefs.length;
        else if (e.key === "ArrowLeft") nextIdx = (ti + mapTabDefs.length - 1) % mapTabDefs.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = mapTabDefs.length - 1;
        if (nextIdx < 0) return;
        e.preventDefault();
        state.sidebarTab = mapTabDefs[nextIdx].k;
        renderMapPageContents();
        document.getElementById(`mw-map-tab-${mapTabDefs[nextIdx].k}`)?.focus?.();
      });
      tablist.appendChild(tabBtn);
    }
    sidebar.appendChild(tablist);

    if (state.sidebarTab === "locations") {
      const sortBar = document.createElement("div");
      sortBar.className = "mw-map-sort-bar";
      const curSort = MAP_SORT_MODES[state.sortModeIdx % MAP_SORT_MODES.length];
      const sortBtn = document.createElement("button");
      sortBtn.type = "button";
      sortBtn.id = "mw-map-sort-btn";
      sortBtn.className = "mw-map-btn mw-map-btn-xs mw-map-sort-btn";
      sortBtn.textContent = curSort.label;
      sortBtn.title = curSort.title;
      sortBtn.setAttribute("aria-label", `${curSort.label}. Click to rotate sort order.`);
      sortBtn.addEventListener("click", () => {
        state.sortModeIdx = (state.sortModeIdx + 1) % MAP_SORT_MODES.length;
        const nextKey = MAP_SORT_MODES[state.sortModeIdx].key;
        if (nextKey === "distance_asc" || nextKey === "distance_desc") {
          requestUserLocationIfNeeded();
        }
        renderMapPageContents();
      });
      const sortHint = document.createElement("span");
      sortHint.className = "mw-map-summary";
      sortHint.textContent = state.userLocation ? "GPS" : state.homeCenter ? "Home area" : "";
      sortBar.append(sortBtn, sortHint);
      sidebar.appendChild(sortBar);
    }

    const listScroll = document.createElement("div");
    listScroll.className = "mw-map-list-scroll";
    listScroll.setAttribute("role", "tabpanel");
    listScroll.setAttribute("aria-labelledby", `mw-map-tab-${state.sidebarTab}`);
    const ul = document.createElement("ul");
    ul.className = "mw-map-list";
    ul.setAttribute("role", "list");

    if (state.sidebarTab === "locations") {
      for (const loc of locations) {
        const li = document.createElement("li");
        const isSel = loc.key === state.selectedPlaceKey;
        li.className = `mw-map-loc-card${isSel ? " is-selected" : ""}`;

        const trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "mw-map-loc-trigger";
        trigger.setAttribute("aria-expanded", isSel ? "true" : "false");

        const top = document.createElement("div");
        top.className = "mw-map-loc-top";
        const nameEl = document.createElement("span");
        nameEl.className = "mw-map-loc-name";
        nameEl.textContent = loc.label;
        const amtEl = document.createElement("span");
        amtEl.className = "mw-map-loc-amt";
        amtEl.textContent = formatMoney(loc.spend);
        top.append(nameEl, amtEl);

        const meta = document.createElement("div");
        meta.className = "mw-map-loc-meta";
        const subText = document.createElement("span");
        subText.textContent = `${loc.count} ${loc.count === 1 ? "charge" : "charges"} · ${loc.topMerchants.join(", ")}`;
        const badge = document.createElement("span");
        badge.className = "mw-map-badge";
        badge.textContent = sourceBadgeLabel(loc.source, loc.isOnline);
        meta.append(subText, badge);

        trigger.append(top, meta);
        trigger.addEventListener("click", () => {
          state.selectedPlaceKey = isSel ? null : loc.key;
          state.placeTxVisibleLimit = 40;
          if (!isSel) {
            state.centerLat = loc.lat;
            state.centerLng = loc.lng;
            if (state.zoom < 10.5) state.zoom = loc.precision === "poi" || loc.precision === "custom" ? 13 : 11;
          }
          renderMapPageContents();
        });
        li.appendChild(trigger);

        const cardGmapsUrl = buildGoogleMapsUrl(loc.lat, loc.lng, loc.label);
        const distTxt = formatDistanceMiles(loc.distanceMi);
        if (distTxt || cardGmapsUrl) {
          const foot = document.createElement("div");
          foot.className = "mw-map-card-foot";
          const distEl = document.createElement("span");
          distEl.textContent = distTxt || "";
          foot.appendChild(distEl);
          if (cardGmapsUrl) {
            const quickMaps = document.createElement("a");
            quickMaps.className = "mw-map-card-gmaps";
            quickMaps.href = cardGmapsUrl;
            quickMaps.target = "_blank";
            quickMaps.rel = "noopener noreferrer";
            quickMaps.textContent = "Google Maps ↗";
            quickMaps.setAttribute("aria-label", `Open ${loc.label} in Google Maps`);
            foot.appendChild(quickMaps);
          }
          li.appendChild(foot);
        }

        if (isSel) {
          const subList = document.createElement("div");
          subList.className = "mw-map-tx-sublist";
          for (const tx of loc.transactions.slice(0, state.placeTxVisibleLimit)) {
            subList.appendChild(buildTxRowElement(tx));
          }
          if (loc.transactions.length > state.placeTxVisibleLimit) {
            const moreSubBtn = document.createElement("button");
            moreSubBtn.type = "button";
            moreSubBtn.className = "mw-map-btn mw-map-btn-xs";
            moreSubBtn.style.width = "100%";
            moreSubBtn.textContent = `Show more (${loc.transactions.length - state.placeTxVisibleLimit} remaining)`;
            moreSubBtn.addEventListener("click", () => {
              state.placeTxVisibleLimit += 40;
              renderMapPageContents();
            });
            subList.appendChild(moreSubBtn);
          }
          li.appendChild(subList);
        }
        ul.appendChild(li);
      }
    } else if (state.sidebarTab === "transactions") {
      const sortedTxs = [...filtered].sort((a, b) => String(b.date).localeCompare(String(a.date)));
      for (const tx of sortedTxs.slice(0, state.txVisibleLimit)) {
        const li = document.createElement("li");
        li.className = "mw-map-loc-card";
        const row = buildTxRowElement(tx);
        if (Number.isFinite(tx.lat) && Number.isFinite(tx.lng)) {
          const locRow = document.createElement("div");
          locRow.className = "mw-map-tx-loc-row";
          const locLine = document.createElement("button");
          locLine.type = "button";
          locLine.className = "mw-map-loc-trigger";
          locLine.style.fontSize = "11.5px";
          locLine.style.color = "var(--mw-map-muted)";
          locLine.style.flexDirection = "row";
          locLine.style.alignItems = "center";
          locLine.style.gap = "4px";
          const pinSvg = createSvgEl("svg", {
            width: "12",
            height: "12",
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "2",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "aria-hidden": "true",
          });
          pinSvg.appendChild(createSvgEl("path", { d: "M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z" }));
          pinSvg.appendChild(createSvgEl("circle", { cx: "12", cy: "11", r: "2.2" }));
          const pinText = document.createElement("span");
          pinText.textContent = `${tx.label} (${sourceBadgeLabel(tx.source, tx.isOnline)})`;
          locLine.append(pinSvg, pinText);
          locLine.addEventListener("click", () => {
            state.selectedPlaceKey = `${tx.lat.toFixed(3)},${tx.lng.toFixed(3)}`;
            state.centerLat = tx.lat;
            state.centerLng = tx.lng;
            if (state.zoom < 11) state.zoom = 12;
            scheduleCanvasPaint();
          });
          locRow.appendChild(locLine);
          const gmapsUrl = buildGoogleMapsUrl(tx.lat, tx.lng, tx.label);
          if (gmapsUrl) {
            const gmapsLink = document.createElement("a");
            gmapsLink.className = "mw-map-btn mw-map-btn-xs mw-map-gmaps-link";
            gmapsLink.href = gmapsUrl;
            gmapsLink.target = "_blank";
            gmapsLink.rel = "noopener noreferrer";
            gmapsLink.textContent = "Google Maps ↗";
            gmapsLink.setAttribute("aria-label", `Open ${tx.label} in Google Maps`);
            locRow.appendChild(gmapsLink);
          }
          row.appendChild(locRow);
        }
        li.appendChild(row);
        ul.appendChild(li);
      }
      if (sortedTxs.length > state.txVisibleLimit) {
        const moreLi = document.createElement("li");
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "mw-map-btn";
        moreBtn.style.width = "100%";
        moreBtn.textContent = `Show more (${sortedTxs.length - state.txVisibleLimit} remaining)`;
        moreBtn.addEventListener("click", () => {
          state.txVisibleLimit += 150;
          renderMapPageContents();
        });
        moreLi.appendChild(moreBtn);
        ul.appendChild(moreLi);
      }
    } else {
      for (const tx of unlocated.slice(0, state.unlocatedVisibleLimit)) {
        const li = document.createElement("li");
        li.className = "mw-map-loc-card";
        li.appendChild(buildTxRowElement(tx));
        ul.appendChild(li);
      }
      if (unlocated.length > state.unlocatedVisibleLimit) {
        const moreLi = document.createElement("li");
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "mw-map-btn";
        moreBtn.style.width = "100%";
        moreBtn.textContent = `Show more (${unlocated.length - state.unlocatedVisibleLimit} remaining)`;
        moreBtn.addEventListener("click", () => {
          state.unlocatedVisibleLimit += 150;
          renderMapPageContents();
        });
        moreLi.appendChild(moreBtn);
        ul.appendChild(moreLi);
      }
    }

    const activeCount =
      state.sidebarTab === "locations"
        ? locations.length
        : state.sidebarTab === "transactions"
          ? filtered.length
          : unlocated.length;
    const hasActiveFilter = Boolean(state.searchQuery.trim() || state.categoryFilter || state.selectedDate);
    if (activeCount === 0 && hasActiveFilter) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "mw-map-loc-card";
      emptyLi.style.alignItems = "flex-start";
      const emptyMsg = document.createElement("span");
      emptyMsg.style.color = "var(--mw-map-muted)";
      emptyMsg.textContent = "No items match the current filters.";
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "mw-map-btn mw-map-btn-xs";
      clearBtn.textContent = "Clear filters";
      clearBtn.addEventListener("click", () => {
        state.searchQuery = "";
        state.categoryFilter = "";
        state.selectedDate = "";
        renderMapPageContents();
      });
      emptyLi.append(emptyMsg, clearBtn);
      ul.appendChild(emptyLi);
    } else if (activeCount === 0 && !state.loading) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "mw-map-loc-card";
      emptyLi.style.alignItems = "flex-start";
      const emptyMsg = document.createElement("span");
      emptyMsg.style.color = "var(--mw-map-muted)";
      emptyMsg.textContent =
        state.transactions.length === 0
          ? "No transactions found in this range."
          : state.sidebarTab === "locations"
            ? "No in-person places located yet."
            : "Nothing in this view.";
      emptyLi.appendChild(emptyMsg);
      ul.appendChild(emptyLi);
    }

    listScroll.appendChild(ul);
    if (prevListScrollTop > 0) {
      listScroll.scrollTop = prevListScrollTop;
    }
    sidebar.appendChild(listScroll);

    const fixPanel = buildFixEditorPanel();
    if (fixPanel) sidebar.appendChild(fixPanel);

    split.append(stage, sidebar);
    children.push(split);

    const activeEl = document.activeElement;
    const searchWasFocused =
      searchInputEl && (activeEl === searchInputEl || page.querySelector?.(":focus") === searchInputEl);
    const restoreFocusId =
      !searchWasFocused && activeEl && page.contains?.(activeEl) && activeEl.id ? activeEl.id : "";
    replaceChildrenSafe(page, children);
    if (searchWasFocused && document.activeElement !== searchInputEl) {
      searchInputEl.focus?.();
    } else if (restoreFocusId) {
      document.getElementById(restoreFocusId)?.focus?.();
    }
    scheduleCanvasPaint();
  }

  // --- Sidebar & Route Mounting ---

  function syncSidebarMapNavItem() {
    ensureStylesheet();
    const txLinks = Array.from(document.querySelectorAll?.('a[href="/transactions"]') || []).filter(
      (a) =>
        a &&
        !a.closest?.(`main, [role="dialog"], #${MAP_PAGE_ID}, #${SIDEBAR_MAP_NAV_ID}`) &&
        (typeof a.getBoundingClientRect !== "function" ||
          a.getBoundingClientRect().width === 0 ||
          a.getBoundingClientRect().left < 320)
    );
    const txLink = txLinks[0];
    if (!txLink || !txLink.parentElement) return;

    // Insert right after the Transactions nav item (or its dedicated single-link row wrapper inside the sidebar)
    let anchor = txLink;
    const txParent = txLink.parentElement;
    const txGrandParent = txParent?.parentElement;
    if (
      txParent &&
      txGrandParent &&
      txGrandParent !== document.body &&
      !txGrandParent.querySelector?.("main") &&
      (txParent.tagName === "LI" || txParent.children?.length === 1)
    ) {
      anchor = txParent;
    }
    const parent = anchor.parentElement;
    if (!parent) return;

    let host = document.getElementById(SIDEBAR_MAP_NAV_ID);
    if (!host) {
      host = document.createElement(anchor.tagName === "LI" ? "li" : "div");
      host.id = SIDEBAR_MAP_NAV_ID;

      const link = document.createElement("a");
      link.className = "mw-map-nav-link";
      link.setAttribute("href", MAP_ROUTE_URL);

      const iconSpan = document.createElement("span");
      iconSpan.className = "mw-map-nav-icon";
      iconSpan.appendChild(createMapPinIconSvg(18));

      const labelSpan = document.createElement("span");
      labelSpan.className = "mw-map-nav-label";
      labelSpan.textContent = "Map";

      link.append(iconSpan, labelSpan);
      link.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button !== undefined && e.button !== 0)) return;
        e.preventDefault();
        e.stopPropagation();
        if (!isOnMapRoute()) {
          navigateSpa(MAP_ROUTE_URL);
        }
      });
      host.appendChild(link);
    }

    if (anchor.nextSibling !== host) {
      if (typeof anchor.insertAdjacentElement === "function") {
        anchor.insertAdjacentElement("afterend", host);
      } else if (typeof parent.insertBefore === "function") {
        parent.insertBefore(host, anchor.nextSibling || null);
      } else {
        parent.appendChild(host);
      }
    }

    // Mirror Monarch's native Transactions nav item styling (cached once per theme to avoid layout thrash)
    const link = host.querySelector?.(".mw-map-nav-link");
    if (link) {
      const dark = detectDarkTheme();
      const themeKey = dark ? "dark" : "light";
      link.style?.setProperty?.("--mw-map-accent", dark ? "#74c69d" : "#2d6a4f");
      if (!sampledNavStyleByTheme[themeKey]) {
        try {
          const cs = window.getComputedStyle?.(txLink);
          if (cs) {
            sampledNavStyleByTheme[themeKey] = {
              padding: cs.padding && cs.padding !== "0px" ? cs.padding : "",
              borderRadius: cs.borderRadius && cs.borderRadius !== "0px" ? cs.borderRadius : "",
              fontSize: cs.fontSize || "",
              fontWeight: cs.fontWeight || "",
              gap: cs.gap && cs.gap !== "normal" && cs.gap !== "0px" ? cs.gap : "",
              color: cs.color || "",
              minHeight: cs.minHeight && cs.minHeight !== "0px" && cs.minHeight !== "auto" ? cs.minHeight : "",
            };
          }
        } catch (_) {}
      }
      const navStyle = sampledNavStyleByTheme[themeKey];
      if (navStyle && link.style?.setProperty) {
        if (navStyle.padding) link.style.setProperty("--mw-nav-pad", navStyle.padding);
        if (navStyle.borderRadius) link.style.setProperty("--mw-nav-radius", navStyle.borderRadius);
        if (navStyle.fontSize) link.style.setProperty("--mw-nav-font-size", navStyle.fontSize);
        if (navStyle.fontWeight) link.style.setProperty("--mw-nav-font-weight", navStyle.fontWeight);
        if (navStyle.gap) link.style.setProperty("--mw-nav-gap", navStyle.gap);
        if (navStyle.color) link.style.setProperty("--mw-nav-color", navStyle.color);
        if (navStyle.minHeight) link.style.setProperty("--mw-nav-min-h", navStyle.minHeight);
      }

      if (isOnMapRoute()) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
    }

    const railWidth = parent.getBoundingClientRect?.()?.width || 0;
    if (railWidth > 0 && railWidth < 102) {
      host.setAttribute("data-mw-collapsed", "1");
    } else {
      host.removeAttribute("data-mw-collapsed");
    }
  }

  /**
   * Locate Monarch's primary right-hand content pane so Map mounts cleanly beside
   * the left sidebar even on Monarch shells that omit a semantic `<main>` element.
   */
  function findMonarchMainContentHost() {
    const mainEl = document.querySelector?.("main");
    if (mainEl) return mainEl;

    const navAnchor =
      document.querySelector?.('a[href="/transactions"], a[href="/accounts"], a[href="/dashboard"]');
    if (navAnchor && typeof navAnchor.getBoundingClientRect === "function") {
      let col = navAnchor;
      while (col && col.parentElement && col.parentElement !== document.body) {
        const parent = col.parentElement;
        const colRect = col.getBoundingClientRect?.();
        const siblings = Array.from(parent.children || []).filter(
          (ch) => ch && ch !== col && ch.id !== MAP_PAGE_ID && ch.id !== "milkweed-analytics-page"
        );
        const wideSibling = siblings.find((sib) => {
          const sr = sib.getBoundingClientRect?.();
          return sr && sr.width >= 360 && (!colRect || sr.left >= colRect.left + 80);
        });
        if (wideSibling && colRect && colRect.width <= 420) {
          return wideSibling;
        }
        col = parent;
      }
    }
    return document.body;
  }

  function syncTransactionsMapTabLink() {
    if (!isOnTransactionsSection() || isOnMapRoute()) {
      document.querySelectorAll?.(`[${MAP_TAB_LINK_ATTR}="1"]`)?.forEach((el) => el.remove?.());
      return;
    }
    const existing = document.querySelector?.(`[${MAP_TAB_LINK_ATTR}="1"]`);
    if (existing && existing.isConnected !== false) return;

    // Attach next to Milkweed's Retail Sync subnav wrapper if present, else next to the Transactions h1
    const rsWrap = document.querySelector?.('[data-milkweed-retail-tab-link="1"]');
    const mainEl = findMonarchMainContentHost();
    const targetAnchor =
      rsWrap ||
      Array.from(mainEl?.querySelectorAll?.("h1, h2") || []).find((h) =>
        /^transactions$/i.test(String(h.textContent || "").trim())
      );
    if (!targetAnchor || !targetAnchor.parentElement) return;

    const wrap = document.createElement("span");
    wrap.setAttribute(MAP_TAB_LINK_ATTR, "1");
    const a = document.createElement("a");
    a.className = "mw-map-subnav-link";
    a.setAttribute("href", MAP_ROUTE_URL);
    a.textContent = "Map";
    a.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button !== undefined && e.button !== 0)) return;
      e.preventDefault();
      navigateSpa(MAP_ROUTE_URL);
    });
    wrap.appendChild(a);
    if (typeof targetAnchor.insertAdjacentElement === "function") {
      targetAnchor.insertAdjacentElement("afterend", wrap);
    } else {
      targetAnchor.parentElement.appendChild(wrap);
    }
  }

  const MILKWEED_TITLES = new Set(["Milkweed | Monarch", "Map | Monarch"]);
  const SAVED_TITLE_ATTR = "data-milkweed-saved-title";

  function teardownMapPage() {
    if (renderRafId) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(renderRafId);
      renderRafId = null;
    }
    if (geocodeProgressTimer) {
      clearTimeout(geocodeProgressTimer);
      geocodeProgressTimer = null;
    }
    dragState = null;
    calendarScrolledOnce = false;
    lastCalendarScrollLeft = 0;
    document.documentElement?.removeAttribute?.("data-milkweed-map-route");
    document.querySelectorAll?.(`[${HIDDEN_NATIVE_MAP_ATTR}="1"]`)?.forEach((el) => {
      el.removeAttribute?.(HIDDEN_NATIVE_MAP_ATTR);
      const prev = el.getAttribute?.("data-milkweed-map-prev-display");
      el.removeAttribute?.("data-milkweed-map-prev-display");
      if (prev) el.style?.setProperty?.("display", prev);
      else el.style?.removeProperty?.("display");
    });
    document.querySelectorAll?.(`[${MAP_HOST_ATTR}="1"]`)?.forEach((el) => {
      el.removeAttribute?.(MAP_HOST_ATTR);
    });
    const existing = document.getElementById(MAP_PAGE_ID);
    if (existing) {
      existing.remove?.();
      mapCanvasEl = null;
      searchInputEl = null;
      if (heatOffscreenCanvas) {
        heatOffscreenCanvas.width = 0;
        heatOffscreenCanvas.height = 0;
        heatOffscreenCanvas = null;
      }
      for (const rec of state.tiles.values()) {
        if (rec?.img) {
          try {
            rec.img.onload = null;
            rec.img.onerror = null;
            rec.img.src = "";
          } catch (_) {}
        }
      }
      state.tiles.clear();
      state.anyTileLoaded = false;
      if (canvasResizeObserver) {
        canvasResizeObserver.disconnect();
        canvasResizeObserver = null;
      }
      if (state.geocoding) {
        sendMapMessage({ type: "MONARCH_MAP_CANCEL_GEOCODE" });
        state.geocoding = false;
      }
      state.loaded = false;
      state.editingTx = null;
      state.pickOnMapMode = false;
    }
    const savedTitle = document.documentElement?.getAttribute?.(SAVED_TITLE_ATTR) || state.savedDocTitle;
    if (savedTitle && typeof document.title === "string") {
      if (MILKWEED_TITLES.has(document.title)) {
        document.title = savedTitle;
      }
      if (!document.documentElement?.getAttribute?.("data-milkweed-hub-route") &&
          !document.documentElement?.getAttribute?.("data-milkweed-config-route")) {
        document.documentElement?.removeAttribute?.(SAVED_TITLE_ATTR);
      }
      state.savedDocTitle = "";
    }
  }

  function syncMapPage() {
    if (!isOnMapRoute()) {
      teardownMapPage();
      return;
    }

    ensureStylesheet();
    document.documentElement?.setAttribute?.("data-milkweed-map-route", "1");

    if (typeof document.title === "string" && document.title !== "Map | Monarch") {
      if (!MILKWEED_TITLES.has(document.title)) {
        state.savedDocTitle = document.title;
        document.documentElement?.setAttribute?.(SAVED_TITLE_ATTR, document.title);
      } else if (!document.documentElement?.getAttribute?.(SAVED_TITLE_ATTR)) {
        state.savedDocTitle = "Transactions | Monarch";
        document.documentElement?.setAttribute?.(SAVED_TITLE_ATTR, "Transactions | Monarch");
      }
      document.title = "Map | Monarch";
    }

    const host = findMonarchMainContentHost();
    if (!host) return;

    if (host !== document.body && host.id !== "root") {
      if (host.getAttribute?.(MAP_HOST_ATTR) !== "1") {
        host.setAttribute?.(MAP_HOST_ATTR, "1");
      }
      for (const child of host.children || []) {
        if (!child || child.id === MAP_PAGE_ID || child.id === "milkweed-analytics-page" || child.id === "milkweed-monarch-config-page") continue;
        if (child.getAttribute?.(HIDDEN_NATIVE_MAP_ATTR) !== "1") {
          const prevDisp = child.style?.getPropertyValue?.("display") || "";
          if (prevDisp) child.setAttribute?.("data-milkweed-map-prev-display", prevDisp);
          child.setAttribute(HIDDEN_NATIVE_MAP_ATTR, "1");
          child.style?.setProperty?.("display", "none", "important");
        }
      }
    }

    let page = document.getElementById(MAP_PAGE_ID);
    const isFirstMount = !page;
    if (!page) {
      page = document.createElement("div");
      page.id = MAP_PAGE_ID;
      host.appendChild(page);
    } else if (page.parentElement !== host) {
      host.appendChild(page);
    }

    if (isFirstMount) {
      renderMapPageContents();
    }
    if (!state.loaded && !state.loading) {
      loadTransactionsForMap({ forceRefresh: false });
    }
  }

  function scheduleGeocodeProgressRender() {
    if (geocodeProgressTimer) return;
    geocodeProgressTimer = setTimeout(() => {
      geocodeProgressTimer = null;
      if (isOnMapRoute()) renderMapPageContents();
    }, 250);
  }

  function isInsideOwnUi(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(
      el.closest(`#${MAP_PAGE_ID}`) ||
        el.closest(`#${SIDEBAR_MAP_NAV_ID}`) ||
        el.closest(`[${MAP_TAB_LINK_ATTR}="1"]`) ||
        el.closest("#milkweed-analytics-page") ||
        el.closest("#milkweed-sidebar-hub-nav")
    );
  }

  let syncPending = false;
  function scheduleSync() {
    if (syncPending) return;
    syncPending = true;
    requestAnimationFrame(() => {
      syncPending = false;
      syncSidebarMapNavItem();
      syncTransactionsMapTabLink();
      syncMapPage();
    });
  }

  window.addEventListener("milkweed:location-change", () => scheduleSync());
  window.addEventListener("popstate", () => scheduleSync());
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !isOnMapRoute()) return;
    if (state.pickOnMapMode) {
      e.preventDefault();
      state.pickOnMapMode = false;
      renderMapPageContents();
    } else if (state.editingTx) {
      e.preventDefault();
      state.editingTx = null;
      renderMapPageContents();
    }
  });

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

  browserAPI?.runtime?.onMessage?.addListener?.((msg, sender) => {
    if (!isTrustedExtensionSender(sender)) return false;
    if (msg?.type === "MILKWEED_MAP_GEOCODE_PROGRESS") {
      state.geocodeDone = Number(msg.completed || state.geocodeDone);
      state.geocodeTotal = Number(msg.total || state.geocodeTotal);
      if (msg.cacheKey && msg.entry) {
        applyResolvedGeocodeEntries({ [msg.cacheKey]: msg.entry });
      }
      if (isOnMapRoute()) {
        scheduleGeocodeProgressRender();
      }
    }
    return false;
  });

  browserAPI?.storage?.onChanged?.addListener?.((changes, area) => {
    if (area && area !== "local") return;
    if (changes?.milkweed_permissions_updated_at !== undefined && isOnMapRoute()) {
      state.tiles.clear();
      state.anyTileLoaded = false;
      loadTransactionsForMap({ forceRefresh: false });
    }
  });

  if (typeof MutationObserver === "function") {
    const isOwnOnly = (m) => {
      if (isInsideOwnUi(m.target)) return true;
      if (m.type === "childList") {
        const nodes = [...Array.from(m.addedNodes || []), ...Array.from(m.removedNodes || [])];
        if (nodes.length > 0 && nodes.every(isInsideOwnUi)) return true;
      }
      return false;
    };
    const obs = new MutationObserver((mutations) => {
      if (mutations.length > 0 && mutations.every(isOwnOnly)) return;
      scheduleSync();
    });
    if (document.body) {
      obs.observe(document.body, { childList: true, subtree: true });
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        if (document.body) obs.observe(document.body, { childList: true, subtree: true });
      });
    }

    if (document.documentElement) {
      const themeObs = new MutationObserver(() => {
        const nextDark = detectDarkTheme();
        if (nextDark !== state.dark) {
          state.dark = nextDark;
          if (isOnMapRoute()) renderMapPageContents();
        }
      });
      themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    }
  }

  scheduleSync();
})();
