/**
 * "Maps" tab for the Milkweed full-tab app: interactive street map + ranked place list.
 * Supports multi-provider raster tiles (ArcGIS World Street / Dark Gray, Satellite, OpenStreetMap)
 * with instant vector coastline/city fallback, 5-year / All-time lookbacks, and rotating sort.
 */
import { MAP_EXTERNAL_ORIGINS } from "./helpers.js";
import { logDiag } from "../utils/diag.js";

const TILE = 256;
const MIN_ZOOM = 1;
const MAX_ZOOM = 17;
const MAX_ACTIVE_TILES = 16;

export const RANGES = [
  ["30", "30 days"],
  ["90", "90 days"],
  ["180", "6 months"],
  ["365", "1 year"],
  ["1095", "3 years"],
  ["1825", "5 years"],
  ["3650", "10 years"],
  ["all", "All time"],
];

export const PROVIDERS = [
  ["esri", "ArcGIS Map"],
  ["osm", "OpenStreetMap"],
  ["esri-street", "Street Map"],
  ["esri-sat", "Satellite"],
  ["vector", "Vector only"],
];

export const MAP_SORT_MODES = [
  { key: "distance_asc", label: "Sort: Near → Far", title: "Sorted by distance from current location (closest first). Click to rotate." },
  { key: "distance_desc", label: "Sort: Far → Near", title: "Sorted by distance from current location (farthest first). Click to rotate." },
  { key: "count_desc", label: "Sort: Qty High–Low", title: "Sorted by transaction quantity (highest first). Click to rotate." },
  { key: "count_asc", label: "Sort: Qty Low–High", title: "Sorted by transaction quantity (lowest first). Click to rotate." },
  { key: "spend_desc", label: "Sort: Amount High–Low", title: "Sorted by spend amount (highest first). Click to rotate." },
  { key: "spend_asc", label: "Sort: Amount Low–High", title: "Sorted by spend amount (lowest first). Click to rotate." },
];

const LAND_POLYGONS = [
  [
    [-168, 65], [-162, 55], [-148, 60], [-136, 58], [-125, 49], [-124, 42], [-121, 35],
    [-117, 32], [-110, 24], [-105, 20], [-92, 15], [-83, 9], [-78, 9], [-84, 15],
    [-87, 21], [-90, 21], [-97, 26], [-94, 29], [-89, 29], [-84, 30], [-81, 25],
    [-80, 27], [-81, 31], [-76, 35], [-74, 40], [-70, 42], [-67, 45], [-60, 46],
    [-55, 52], [-64, 60], [-78, 62], [-95, 68], [-130, 70], [-156, 71], [-168, 65],
  ],
  [
    [-78, 9], [-72, 11], [-61, 10], [-50, 2], [-35, -6], [-38, -14], [-43, -23],
    [-53, -34], [-65, -42], [-68, -54], [-74, -52], [-72, -37], [-71, -18], [-81, -5], [-78, 9],
  ],
  [
    [-9, 37], [-9, 43], [-2, 43], [-5, 48], [2, 51], [8, 54], [10, 58], [5, 61],
    [15, 68], [28, 70], [32, 65], [28, 60], [21, 55], [24, 47], [29, 41], [23, 37],
    [16, 38], [13, 45], [8, 44], [3, 42], [-5, 36], [-9, 37],
  ],
  [[-6, 50], [-5, 55], [-2, 58], [1, 53], [1, 51], [-6, 50]],
  [
    [-17, 15], [-13, 28], [-6, 36], [10, 37], [32, 31], [43, 12], [51, 11],
    [41, -2], [40, -15], [32, -26], [20, -35], [15, -26], [12, -6], [9, 4], [-8, 5], [-17, 15],
  ],
  [
    [29, 41], [40, 42], [50, 40], [60, 50], [72, 70], [105, 74], [140, 72],
    [170, 66], [160, 55], [141, 53], [130, 42], [122, 38], [122, 31], [114, 22],
    [108, 12], [101, 13], [103, 2], [98, 8], [90, 22], [80, 10], [72, 20],
    [62, 25], [56, 26], [48, 30], [35, 31], [35, 36], [29, 41],
  ],
  [[130, 31], [136, 34], [141, 36], [145, 44], [140, 42], [136, 36], [130, 33], [130, 31]],
  [
    [114, -22], [129, -14], [136, -12], [143, -11], [153, -27], [150, -37],
    [140, -38], [131, -32], [115, -34], [114, -22],
  ],
];

const REF_CITIES = [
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
];

const clampLat = (v) => Math.max(-84, Math.min(84, Number(v) || 0));
const money = (n) => `$${Math.abs(Number(n) || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

export function haversineMiles(lat1, lng1, lat2, lng2) {
  if (!Number.isFinite(lat1) || !Number.isFinite(lng1) || !Number.isFinite(lat2) || !Number.isFinite(lng2)) {
    return null;
  }
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function nextMapSortMode(currentKey) {
  const idx = MAP_SORT_MODES.findIndex((m) => m.key === currentKey);
  if (idx === -1) return MAP_SORT_MODES[0].key;
  return MAP_SORT_MODES[(idx + 1) % MAP_SORT_MODES.length].key;
}

export function sortPurchasePlaces(places, sortMode = "spend_desc", origin = null) {
  const hasOrigin = Boolean(origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng));
  const withDist = (places || []).map((p) => ({
    ...p,
    distanceMi: hasOrigin ? haversineMiles(origin.lat, origin.lng, p.lat, p.lng) : null,
  }));

  withDist.sort((a, b) => {
    if (sortMode === "distance_asc" || sortMode === "distance_desc") {
      const da = Number.isFinite(a.distanceMi) ? a.distanceMi : Infinity;
      const db = Number.isFinite(b.distanceMi) ? b.distanceMi : Infinity;
      if (da !== db) {
        return sortMode === "distance_asc" ? da - db : db - da;
      }
      return b.spend - a.spend;
    }
    if (sortMode === "count_desc") {
      return b.count - a.count || b.spend - a.spend;
    }
    if (sortMode === "count_asc") {
      return a.count - b.count || a.spend - b.spend;
    }
    if (sortMode === "spend_asc") {
      return a.spend - b.spend || a.count - b.count;
    }
    return b.spend - a.spend || b.count - a.count;
  });
  return withDist;
}

function toWorld(lat, lng, zoom) {
  const scale = TILE * 2 ** zoom;
  const s = Math.sin((clampLat(lat) * Math.PI) / 180);
  return { x: ((lng + 180) / 360) * scale, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale };
}

function fromWorld(x, y, zoom) {
  const scale = TILE * 2 ** zoom;
  const safeX = Number.isFinite(x) ? x : 0;
  const safeY = Number.isFinite(y) ? y : 0;
  const rawLng = (safeX / scale) * 360 - 180;
  const lng = ((((rawLng + 180) % 360) + 360) % 360) - 180;
  const n = Math.PI - (2 * Math.PI * safeY) / scale;
  return { lat: clampLat((180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)))), lng };
}

function directTileUrl(provider, style, z, x, y) {
  if (provider === "osm") {
    return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  }
  const service =
    provider === "esri-sat"
      ? "World_Imagery"
      : "World_Street_Map";
  return `https://server.arcgisonline.com/ArcGIS/rest/services/${service}/MapServer/tile/${z}/${y}/${x}`;
}

export function computeFitView(places, width = 800, height = 500) {
  const pts = Array.isArray(places) ? places.filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lng)) : [];
  if (pts.length === 0) return null;
  const w = Math.max(240, Number(width) || 800);
  const h = Math.max(240, Number(height) || 500);
  let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
  for (const p of pts) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLng = Math.min(minLng, p.lng);
    maxLng = Math.max(maxLng, p.lng);
  }
  if (Math.abs(maxLat - minLat) < 1e-4 && Math.abs(maxLng - minLng) < 1e-4) {
    return { lat: maxLat, lng: maxLng, zoom: 11 };
  }
  let z = MIN_ZOOM;
  for (let t = 13; t >= MIN_ZOOM; t -= 0.25) {
    const a = toWorld(maxLat, minLng, t);
    const b = toWorld(minLat, maxLng, t);
    if (Math.abs(b.x - a.x) <= w * 0.8 && Math.abs(b.y - a.y) <= h * 0.8) {
      z = t;
      break;
    }
  }
  const zoom = Math.max(MIN_ZOOM, z);
  const a = toWorld(maxLat, minLng, zoom);
  const b = toWorld(minLat, maxLng, zoom);
  const c = fromWorld((a.x + b.x) / 2, (a.y + b.y) / 2, zoom);
  return { lat: c.lat, lng: c.lng, zoom };
}

export function groupPurchasePlaces(transactions) {
  const byKey = new Map();
  for (const tx of transactions || []) {
    if (!tx || tx.isTransfer || tx.isOnline || !(tx.spend > 0)) continue;
    if (!Number.isFinite(tx.lat) || !Number.isFinite(tx.lng)) continue;
    const key = `${tx.lat.toFixed(3)},${tx.lng.toFixed(3)}`;
    let p = byKey.get(key);
    if (!p) {
      p = { key, lat: tx.lat, lng: tx.lng, label: tx.label || tx.merchant, count: 0, spend: 0, merchants: new Map() };
      byKey.set(key, p);
    }
    p.count += 1;
    p.spend += tx.spend;
    p.merchants.set(tx.merchant, (p.merchants.get(tx.merchant) || 0) + tx.spend);
  }
  return Array.from(byKey.values())
    .map((p) => ({
      ...p,
      topMerchants: Array.from(p.merchants.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name]) => name),
    }))
    .sort((a, b) => b.spend - a.spend);
}

export function createMapsView({ browserAPI, mountEl }) {
  const state = {
    daysBack: "365",
    provider: "esri",
    sortMode: "spend_desc",
    loading: false,
    loaded: false,
    loadedDaysBack: null,
    pendingReload: false,
    rawPlaces: [],
    places: [],
    selectedKey: null,
    hoveredKey: null,
    lat: 39.8,
    lng: -98.6,
    zoom: 4,
    hasTiles: false,
    anyTileLoaded: false,
    tiles: new Map(),
    activeFetches: 0,
    userLocation: null,
    homeCenter: null,
    locating: false,
    locationSource: null,
  };
  let canvas = null;
  let listEl = null;
  let statusEl = null;
  let tileBtn = null;
  let sortBtn = null;
  let rafId = null;
  let drag = null;
  let built = false;
  let pins = [];

  const send = (payload) => {
    try {
      return Promise.resolve(browserAPI?.runtime?.sendMessage?.(payload)).catch(() => null);
    } catch (_) {
      return Promise.resolve(null);
    }
  };
  const dark = () => Boolean(globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  const currentOrigin = () => state.userLocation || state.homeCenter || null;

  function schedulePaint() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      paint();
    });
  }

  function applySortAndRender() {
    state.places = sortPurchasePlaces(state.rawPlaces, state.sortMode, currentOrigin());
    if (sortBtn) {
      const meta = MAP_SORT_MODES.find((m) => m.key === state.sortMode) || MAP_SORT_MODES[4];
      sortBtn.textContent = meta.label;
      sortBtn.title = meta.title;
    }
    renderList();
    schedulePaint();
  }

  function requestUserGeolocation({ centerOnResult = false } = {}) {
    const geo = globalThis.navigator?.geolocation;
    if (!geo?.getCurrentPosition || state.locating) return;
    state.locating = true;
    geo.getCurrentPosition(
      (pos) => {
        state.locating = false;
        const lat = Number(pos?.coords?.latitude);
        const lng = Number(pos?.coords?.longitude);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          state.userLocation = { lat, lng };
          state.locationSource = "gps";
          if (centerOnResult) {
            state.lat = lat;
            state.lng = lng;
            if (state.zoom < 10) state.zoom = 11;
          }
          applySortAndRender();
        }
      },
      () => {
        state.locating = false;
        if (!state.userLocation && state.homeCenter) {
          state.locationSource = "home";
          applySortAndRender();
        }
      },
      { enableHighAccuracy: false, timeout: 6000, maximumAge: 300_000 }
    );
  }

  function fit() {
    const rect = canvas?.getBoundingClientRect?.() || { width: 800, height: 500 };
    const fitted = computeFitView(state.places, rect.width, rect.height);
    if (!fitted) return;
    state.zoom = fitted.zoom;
    state.lat = fitted.lat;
    state.lng = fitted.lng;
  }

  function requestTile(z, x, y, style, provider) {
    if (!state.hasTiles || provider === "vector" || state.activeFetches >= MAX_ACTIVE_TILES) return null;
    const key = `${provider}/${style}/${z}/${x}/${y}`;
    const existing = state.tiles.get(key);
    if (existing) {
      if (existing.failedAt && Date.now() - existing.failedAt > 15_000) {
        state.tiles.delete(key);
      } else {
        return existing;
      }
    }

    const rec = { img: null, ready: false, failedAt: 0 };
    state.tiles.set(key, rec);
    if (state.tiles.size > 360) state.tiles.delete(state.tiles.keys().next().value);
    state.activeFetches += 1;

    const finishProxy = () => {
      if (!state.hasTiles) {
        state.activeFetches = Math.max(0, state.activeFetches - 1);
        rec.failedAt = Date.now();
        return;
      }
      send({ type: "MONARCH_MAP_FETCH_TILE", z, x, y, style, provider }).then((res) => {
        state.activeFetches = Math.max(0, state.activeFetches - 1);
        if (!res?.ok || !res.dataUrl || typeof Image !== "function") {
          rec.failedAt = Date.now();
          return;
        }
        const img = new Image();
        img.onload = () => {
          rec.img = img;
          rec.ready = true;
          state.anyTileLoaded = true;
          schedulePaint();
        };
        img.onerror = () => {
          rec.failedAt = Date.now();
        };
        img.src = res.dataUrl;
      });
    };

    if (typeof Image === "function") {
      const directImg = new Image();
      directImg.referrerPolicy = provider === "osm" ? "strict-origin-when-cross-origin" : "no-referrer";
      directImg.onload = () => {
        state.activeFetches = Math.max(0, state.activeFetches - 1);
        rec.img = directImg;
        rec.ready = true;
        state.anyTileLoaded = true;
        schedulePaint();
      };
      directImg.onerror = () => {
        finishProxy();
      };
      directImg.src = directTileUrl(provider, style, z, x, y);
    } else {
      finishProxy();
    }
    return rec;
  }

  function paintVectorBasemap(ctx, w, h, left, top, isDark) {
    ctx.fillStyle = isDark ? "#15120f" : "#e7dfd1";
    ctx.fillRect(0, 0, w, h);

    const step = state.zoom >= 7 ? 2 : state.zoom >= 4.5 ? 10 : 20;
    ctx.strokeStyle = isDark ? "rgba(242,236,224,0.06)" : "rgba(31,27,22,0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let lng = -180; lng <= 180; lng += step) {
      const px = toWorld(0, lng, state.zoom).x - left;
      if (px >= -20 && px <= w + 20) {
        ctx.moveTo(px, 0);
        ctx.lineTo(px, h);
      }
    }
    for (let lat = -60; lat <= 75; lat += step) {
      const py = toWorld(lat, 0, state.zoom).y - top;
      if (py >= -20 && py <= h + 20) {
        ctx.moveTo(0, py);
        ctx.lineTo(w, py);
      }
    }
    ctx.stroke();

    ctx.fillStyle = isDark ? "#231f1a" : "#f7f1e3";
    ctx.strokeStyle = isDark ? "rgba(116,198,157,0.24)" : "rgba(45,106,79,0.28)";
    ctx.lineWidth = 1;
    for (const poly of LAND_POLYGONS) {
      ctx.beginPath();
      for (let i = 0; i < poly.length; i++) {
        const pt = toWorld(poly[i][1], poly[i][0], state.zoom);
        const x = pt.x - left;
        const y = pt.y - top;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    if (state.provider === "vector" || !state.anyTileLoaded) {
      ctx.font = "500 11px Georgia, \"Iowan Old Style\", serif";
      ctx.fillStyle = isDark ? "rgba(242,236,224,0.52)" : "rgba(31,27,22,0.56)";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const c of REF_CITIES) {
        if (state.zoom < c.minZ) continue;
        const pt = toWorld(c.lat, c.lng, state.zoom);
        const x = pt.x - left;
        const y = pt.y - top;
        if (x > 20 && x < w - 20 && y > 16 && y < h - 16) {
          ctx.fillText(c.label, x, y);
        }
      }
    }
  }

  function paint() {
    if (!canvas || !canvas.isConnected) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.round(rect.width));
    const h = Math.max(240, Math.round(rect.height));
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const isDark = dark();

    const center = toWorld(state.lat, state.lng, state.zoom);
    const left = center.x - w / 2;
    const top = center.y - h / 2;

    paintVectorBasemap(ctx, w, h, left, top, isDark);

    if (state.provider !== "vector" && state.hasTiles) {
      const tz = Math.max(0, Math.min(18, Math.round(state.zoom)));
      const size = TILE * 2 ** (state.zoom - tz);
      const max = 2 ** tz;
      const style = isDark ? "dark" : "light";
      const invertDark = (state.provider === "osm" || state.provider === "esri") && isDark && "filter" in ctx;
      if (invertDark) {
        ctx.save();
        ctx.filter = "invert(0.92) hue-rotate(180deg) brightness(0.92) contrast(0.94) saturate(0.85)";
      }
      try {
        for (let ty = Math.max(0, Math.floor(top / size)); ty <= Math.min(max - 1, Math.floor((top + h) / size)); ty++) {
          for (let tx = Math.floor(left / size); tx <= Math.floor((left + w) / size); tx++) {
            const wrappedX = ((tx % max) + max) % max;
            const dx = Math.floor(tx * size - left);
            const dy = Math.floor(ty * size - top);
            const dw = Math.ceil(size) + 1;
            const rec = requestTile(tz, wrappedX, ty, style, state.provider);
            if (rec?.ready && rec.img) {
              ctx.drawImage(rec.img, dx, dy, dw, dw);
            } else if (tz > 0) {
              const pz = tz - 1;
              const parent = state.tiles.get(`${state.provider}/${style}/${pz}/${wrappedX >> 1}/${ty >> 1}`);
              if (parent?.ready && parent.img) {
                const sx = (wrappedX & 1) * (TILE / 2);
                const sy = (ty & 1) * (TILE / 2);
                ctx.drawImage(parent.img, sx, sy, TILE / 2, TILE / 2, dx, dy, dw, dw);
              }
            }
          }
        }
      } finally {
        if (invertDark) ctx.restore();
      }
    }

    const origin = currentOrigin();
    if (origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng)) {
      const op = toWorld(origin.lat, origin.lng, state.zoom);
      const ox = op.x - left;
      const oy = op.y - top;
      if (ox >= -20 && ox <= w + 20 && oy >= -20 && oy <= h + 20) {
        ctx.beginPath();
        ctx.arc(ox, oy, 11, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(59, 130, 246, 0.22)";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(ox, oy, 5, 0, Math.PI * 2);
        ctx.fillStyle = "#3b82f6";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      }
    }

    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#2d6a4f";
    pins = [];
    const maxSpend = state.places.reduce((m, p) => Math.max(m, p.spend || 0), 1);
    for (const p of state.places) {
      const wp = toWorld(p.lat, p.lng, state.zoom);
      const x = wp.x - left;
      const y = wp.y - top;
      if (x < -30 || y < -30 || x > w + 30 || y > h + 30) continue;
      const r = 5 + 11 * Math.sqrt((p.spend || 0) / maxSpend);
      pins.push({ p, x, y, r });
    }
    for (const { p, x, y, r } of pins) {
      const active = p.key === state.selectedKey || p.key === state.hoveredKey;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = p.key === state.selectedKey ? "#c2410c" : accent;
      ctx.globalAlpha = active ? 1 : 0.85;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = active ? 2.5 : 1.5;
      ctx.strokeStyle = isDark ? "#1b1814" : "#fcf9f2";
      ctx.stroke();
    }
    const labelPin =
      pins.find((q) => q.p.key === state.hoveredKey) ||
      pins.find((q) => q.p.key === state.selectedKey);
    if (labelPin) {
      ctx.font = "600 12px system-ui, -apple-system, sans-serif";
      const distText = Number.isFinite(labelPin.p.distanceMi)
        ? ` · ${labelPin.p.distanceMi < 10 ? labelPin.p.distanceMi.toFixed(1) : Math.round(labelPin.p.distanceMi)} mi`
        : "";
      const text = `${labelPin.p.label} · ${money(labelPin.p.spend)} · ${labelPin.p.count} tx${distText}`;
      const tw = ctx.measureText(text).width + 14;
      const bx = Math.min(Math.max(6, labelPin.x - tw / 2), w - tw - 6);
      const by = Math.max(6, labelPin.y - labelPin.r - 30);
      ctx.fillStyle = isDark ? "rgba(27,24,20,0.95)" : "rgba(252,249,242,0.96)";
      ctx.fillRect(bx, by, tw, 22);
      ctx.strokeStyle = isDark ? "rgba(242,236,224,0.22)" : "rgba(31,27,22,0.22)";
      ctx.lineWidth = 1;
      ctx.strokeRect(bx + 0.5, by + 0.5, tw - 1, 21);
      ctx.fillStyle = isDark ? "#f2ece0" : "#1f1b16";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(text, bx + 7, by + 11);
    }
  }

  function zoomAt(delta, sx, sy) {
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    const c = toWorld(state.lat, state.lng, state.zoom);
    const before = fromWorld(c.x + (sx - w / 2), c.y + (sy - h / 2), state.zoom);
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.zoom + delta));
    if (next === state.zoom) return;
    state.zoom = next;
    const a = toWorld(before.lat, before.lng, next);
    const nc = fromWorld(a.x - (sx - w / 2), a.y - (sy - h / 2), next);
    state.lat = nc.lat;
    state.lng = nc.lng;
    schedulePaint();
  }

  function select(key, { center = false } = {}) {
    state.selectedKey = key;
    const p = state.places.find((q) => q.key === key);
    if (p && center) {
      state.lat = p.lat;
      state.lng = p.lng;
      if (state.zoom < 11) state.zoom = 12;
    }
    renderList();
    schedulePaint();
  }

  function renderList() {
    if (!listEl) return;
    if (state.loading) {
      const li = document.createElement("li");
      li.className = "maps-list-empty";
      li.textContent = "Loading Monarch transactions…";
      listEl.replaceChildren(li);
      return;
    }
    if (state.places.length === 0) {
      const li = document.createElement("li");
      li.className = "maps-list-empty";
      li.textContent = state.loaded ? "No physical purchase locations in this range." : "Ready";
      listEl.replaceChildren(li);
      return;
    }
    const items = state.places.slice(0, 250).map((p) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "maps-place";
      btn.setAttribute("aria-pressed", String(p.key === state.selectedKey));
      const name = document.createElement("span");
      name.className = "maps-place-name";
      name.textContent = p.label;
      const amt = document.createElement("span");
      amt.className = "maps-place-amt";
      amt.textContent = money(p.spend);
      const meta = document.createElement("span");
      meta.className = "maps-place-meta";
      const distStr = Number.isFinite(p.distanceMi)
        ? `${p.distanceMi < 10 ? p.distanceMi.toFixed(1) : Math.round(p.distanceMi)} mi · `
        : "";
      meta.textContent = `${distStr}${p.count} ${p.count === 1 ? "tx" : "txs"} · ${p.topMerchants.join(", ")}`;
      btn.append(name, amt, meta);
      btn.addEventListener("click", () => select(p.key, { center: true }));
      li.appendChild(btn);
      if (p.key === state.selectedKey && Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
        const gmaps = document.createElement("a");
        gmaps.className = "maps-gmaps-link";
        gmaps.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.lat.toFixed(5)},${p.lng.toFixed(5)}`)}`;
        gmaps.target = "_blank";
        gmaps.rel = "noopener noreferrer";
        gmaps.textContent = "Open in Google Maps ↗";
        gmaps.setAttribute("aria-label", `Open ${p.label} in Google Maps`);
        li.appendChild(gmaps);
      }
      return li;
    });
    listEl.replaceChildren(...items);
  }

  function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
  }

  function wire() {
    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      canvas.setPointerCapture?.(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: false };
    });
    canvas.addEventListener("pointermove", (e) => {
      if (drag && drag.id === e.pointerId) {
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
        drag.x = e.clientX;
        drag.y = e.clientY;
        const c = toWorld(state.lat, state.lng, state.zoom);
        const n = fromWorld(c.x - dx, c.y - dy, state.zoom);
        state.lat = n.lat;
        state.lng = n.lng;
        schedulePaint();
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const hit = [...pins].reverse().find((q) => (q.x - sx) ** 2 + (q.y - sy) ** 2 <= (q.r + 4) ** 2);
      const nextHover = hit ? hit.p.key : null;
      canvas.style.cursor = hit ? "pointer" : "grab";
      if (nextHover !== state.hoveredKey) {
        state.hoveredKey = nextHover;
        schedulePaint();
      }
    });
    canvas.addEventListener("pointerleave", () => {
      if (state.hoveredKey) {
        state.hoveredKey = null;
        schedulePaint();
      }
    });
    canvas.addEventListener("pointerup", (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const moved = drag.moved;
      drag = null;
      if (moved) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const hit = [...pins].reverse().find((q) => (q.x - sx) ** 2 + (q.y - sy) ** 2 <= (q.r + 4) ** 2);
      select(hit ? hit.p.key : null);
    });
    canvas.addEventListener("pointercancel", () => {
      drag = null;
    });
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
        const dy = Number(e.deltaY) * unit;
        if (!Number.isFinite(dy) || dy === 0) return;
        const sensitivity = e.ctrlKey ? 0.003 : 0.0011;
        const delta = Math.max(-0.18, Math.min(0.18, -dy * sensitivity));
        zoomAt(delta, e.clientX - rect.left, e.clientY - rect.top);
      },
      { passive: false }
    );
    canvas.addEventListener("dblclick", (e) => {
      const rect = canvas.getBoundingClientRect();
      zoomAt(1.2, e.clientX - rect.left, e.clientY - rect.top);
    });
    canvas.addEventListener("keydown", (e) => {
      const step = 64;
      const c = toWorld(state.lat, state.lng, state.zoom);
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (moves[e.key]) {
        e.preventDefault();
        const n = fromWorld(c.x + moves[e.key][0], c.y + moves[e.key][1], state.zoom);
        state.lat = n.lat;
        state.lng = n.lng;
        schedulePaint();
      } else if (e.key === "+" || e.key === "=") {
        zoomAt(1, canvas.clientWidth / 2, canvas.clientHeight / 2);
      } else if (e.key === "-") {
        zoomAt(-1, canvas.clientWidth / 2, canvas.clientHeight / 2);
      } else if (e.key === "0") {
        fit();
        schedulePaint();
      }
    });
    if (typeof ResizeObserver === "function") new ResizeObserver(schedulePaint).observe(canvas);
  }

  function build() {
    built = true;
    const bar = document.createElement("div");
    bar.className = "maps-bar";

    const range = document.createElement("select");
    range.setAttribute("aria-label", "Date range");
    for (const [v, l] of RANGES) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = l;
      range.appendChild(o);
    }
    range.value = String(state.daysBack);
    range.addEventListener("change", () => {
      state.daysBack = range.value === "all" ? "all" : String(Number.parseInt(range.value, 10) || 365);
      load({ force: false });
    });

    const providerSel = document.createElement("select");
    providerSel.setAttribute("aria-label", "Map provider");
    for (const [v, l] of PROVIDERS) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = l;
      providerSel.appendChild(o);
    }
    providerSel.value = state.provider;
    providerSel.addEventListener("change", () => {
      state.provider = providerSel.value;
      state.anyTileLoaded = false;
      if (tileBtn) tileBtn.hidden = state.hasTiles || state.provider === "vector";
      schedulePaint();
    });

    sortBtn = document.createElement("button");
    sortBtn.type = "button";
    sortBtn.id = "maps-sort-btn";
    sortBtn.className = "btn btn-secondary btn-xs";
    const initMeta = MAP_SORT_MODES.find((m) => m.key === state.sortMode) || MAP_SORT_MODES[4];
    sortBtn.textContent = initMeta.label;
    sortBtn.title = initMeta.title;
    sortBtn.addEventListener("click", () => {
      state.sortMode = nextMapSortMode(state.sortMode);
      if ((state.sortMode === "distance_asc" || state.sortMode === "distance_desc") && !state.userLocation) {
        requestUserGeolocation();
      }
      applySortAndRender();
    });

    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "btn btn-secondary btn-xs";
    refresh.textContent = "Refresh";
    refresh.addEventListener("click", () => load({ force: true }));

    const fitBtn = document.createElement("button");
    fitBtn.type = "button";
    fitBtn.className = "btn btn-secondary btn-xs";
    fitBtn.textContent = "Fit";
    fitBtn.addEventListener("click", () => {
      fit();
      schedulePaint();
    });

    tileBtn = document.createElement("button");
    tileBtn.type = "button";
    tileBtn.className = "btn btn-accent btn-xs";
    tileBtn.textContent = "Enable map tiles";
    tileBtn.hidden = true;
    tileBtn.addEventListener("click", () => {
      Promise.resolve(browserAPI?.permissions?.request?.({ origins: MAP_EXTERNAL_ORIGINS }))
        .then((granted) => {
          state.hasTiles = Boolean(granted);
          if (state.hasTiles) state.tiles.clear();
          tileBtn.hidden = state.hasTiles || state.provider === "vector";
          schedulePaint();
        })
        .catch((e) => logDiag("maps.tilePerm", e));
    });

    statusEl = document.createElement("span");
    statusEl.className = "maps-status";
    statusEl.setAttribute("role", "status");
    statusEl.setAttribute("aria-live", "polite");

    bar.append(range, providerSel, sortBtn, refresh, fitBtn, tileBtn, statusEl);

    const split = document.createElement("div");
    split.className = "maps-split";
    const stage = document.createElement("div");
    stage.className = "maps-stage";
    canvas = document.createElement("canvas");
    canvas.className = "maps-canvas";
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "application");
    canvas.setAttribute("aria-label", "Map of places you've purchased from. Arrow keys pan, plus and minus zoom, 0 fits all.");

    const zoom = document.createElement("div");
    zoom.className = "maps-zoom";
    for (const [label, aria, onClick] of [
      ["+", "Zoom in", () => zoomAt(1, canvas.clientWidth / 2, canvas.clientHeight / 2)],
      ["−", "Zoom out", () => zoomAt(-1, canvas.clientWidth / 2, canvas.clientHeight / 2)],
      [
        "◎",
        "Center on current location",
        () => {
          if (state.userLocation) {
            state.lat = state.userLocation.lat;
            state.lng = state.userLocation.lng;
            if (state.zoom < 10) state.zoom = 11;
            schedulePaint();
          } else {
            requestUserGeolocation({ centerOnResult: true });
          }
        },
      ],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.title = aria;
      b.setAttribute("aria-label", aria);
      b.addEventListener("click", onClick);
      zoom.appendChild(b);
    }
    stage.append(canvas, zoom);

    listEl = document.createElement("ul");
    listEl.className = "maps-list";
    listEl.setAttribute("aria-label", "Places");
    split.append(stage, listEl);
    mountEl.replaceChildren(bar, split);
    wire();
  }

  async function load({ force = false } = {}) {
    if (state.loading) {
      state.pendingReload = true;
      return;
    }
    state.loading = true;
    state.pendingReload = false;
    setStatus("Loading…");
    renderList();
    const targetDays = String(state.daysBack);
    const daysParam = targetDays === "all" ? "all" : Number.parseInt(targetDays, 10) || 365;
    const res = await send({ type: "MONARCH_MAP_FETCH_TRANSACTIONS", daysBack: daysParam, forceRefresh: force });
    state.loading = false;
    state.loaded = true;
    state.loadedDaysBack = targetDays;
    if (state.pendingReload || String(state.daysBack) !== targetDays) {
      state.pendingReload = false;
      return load({ force });
    }
    if (!res?.ok) {
      state.rawPlaces = [];
      state.places = [];
      renderList();
      setStatus(res?.error || "Open Monarch to load transactions.");
      schedulePaint();
      return;
    }
    state.hasTiles = Boolean(res.hasTilePermission);
    state.homeCenter = res.homeCenter || null;
    if (tileBtn) tileBtn.hidden = state.hasTiles || state.provider === "vector";
    state.rawPlaces = groupPurchasePlaces(res.transactions);
    state.places = sortPurchasePlaces(state.rawPlaces, state.sortMode, currentOrigin());
    state.selectedKey = null;
    const spend = state.places.reduce((a, p) => a + p.spend, 0);
    setStatus(`${state.places.length} places · ${money(spend)}${res.truncated ? " (capped)" : ""}`);
    renderList();
    fit();
    schedulePaint();
  }

  return {
    show() {
      if (!built) build();
      schedulePaint();
      if (!state.loaded && !state.loading) load();
    },
  };
}
