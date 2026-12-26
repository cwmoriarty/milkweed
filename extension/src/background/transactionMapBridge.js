/**
 * Background message bridge powering Milkweed's in-Monarch Transaction Map tab.
 *
 * Handles `MONARCH_MAP_*` requests from `monarchTransactionMap.js`:
 *   - Fetching date-ranged Monarch transactions with in-memory TTL caching
 *   - Resolving transaction locations via `locationResolver.js`, cached geocodes, and user overrides
 *   - Optional rate-limited OpenStreetMap Nominatim geocoding (<=1 req / 1.1s, permanent local cache)
 *   - CSP-safe OpenStreetMap raster tile proxying (`tile.openstreetmap.org`) with LRU cache
 */

import { MonarchClient } from "../clients/monarchClient.js";
import { classifyMonarchError } from "../utils/monarchRecovery.js";
import { logDiag, isAbortError } from "../utils/diag.js";
import { resolveTransactionLocations, searchLocalGazetteer } from "../engine/locationResolver.js";
import { normalizeAnalyticsTransactions } from "../engine/vendorAnalytics.js";

const GEOCODE_CACHE_KEY = "milkweed_geocode_cache_v1";
const LOCATION_OVERRIDES_KEY = "milkweed_merchant_location_overrides_v1";
const GEOCODE_CACHE_MAX = 1500;
const NEGATIVE_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TX_RANGE_CACHE_TTL_MS = 10 * 60 * 1000;
const TX_RANGE_CACHE_MAX = 6;
const TILE_CACHE_MAX = 260;
const DEFAULT_NOMINATIM_INTERVAL_MS = 1100;

export const MAP_GEOCODE_ORIGINS = Object.freeze(["https://nominatim.openstreetmap.org/*"]);
export const MAP_TILE_ORIGINS = Object.freeze(["https://tile.openstreetmap.org/*"]);
export const MAP_ESRI_TILE_ORIGINS = Object.freeze(["https://server.arcgisonline.com/*"]);
export const ALL_MAP_ORIGINS = Object.freeze([...MAP_GEOCODE_ORIGINS, ...MAP_TILE_ORIGINS, ...MAP_ESRI_TILE_ORIGINS]);

const txRangeCache = new Map();
const tileLruCache = new Map();
let activeGeocodeAbort = null;
let lastNominatimRequestAt = 0;

function formatLocalIsoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function setTileLru(key, dataUrl) {
  if (tileLruCache.has(key)) tileLruCache.delete(key);
  tileLruCache.set(key, dataUrl);
  while (tileLruCache.size > TILE_CACHE_MAX) {
    const oldest = tileLruCache.keys().next().value;
    tileLruCache.delete(oldest);
  }
}

function getCachedTransactionsRange(startDate, endDate, maxTransactions) {
  const key = `${startDate}:${endDate}`;
  const entry = txRangeCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts >= TX_RANGE_CACHE_TTL_MS) {
    txRangeCache.delete(key);
    return null;
  }
  // A non-truncated fetch covers the entire date range regardless of requested cap;
  // a truncated fetch is reusable whenever its cap >= the requested cap.
  if (!entry.truncated || entry.maxTransactions >= maxTransactions) {
    txRangeCache.delete(key);
    txRangeCache.set(key, entry);
    const sliced = entry.rows.length > maxTransactions ? entry.rows.slice(0, maxTransactions) : entry.rows;
    return {
      rows: sliced,
      truncated: Boolean(entry.truncated || entry.rows.length > maxTransactions),
    };
  }
  return null;
}

function setCachedTransactionsRange(startDate, endDate, maxTransactions, rows, truncated) {
  const key = `${startDate}:${endDate}`;
  if (txRangeCache.has(key)) txRangeCache.delete(key);
  txRangeCache.set(key, {
    rows,
    truncated: Boolean(truncated),
    maxTransactions,
    ts: Date.now(),
  });
  while (txRangeCache.size > TX_RANGE_CACHE_MAX) {
    const oldest = txRangeCache.keys().next().value;
    txRangeCache.delete(oldest);
  }
}

async function hasOriginsPermission(browserAPI, origins) {
  try {
    if (typeof browserAPI?.permissions?.contains !== "function") return true;
    return Boolean(await browserAPI.permissions.contains({ origins }));
  } catch (e) {
    logDiag("transactionMapBridge.permCheck", e);
    return false;
  }
}

async function readGeocodeCache(browserAPI) {
  try {
    const data = await browserAPI?.storage?.local?.get?.(GEOCODE_CACHE_KEY);
    const raw = data?.[GEOCODE_CACHE_KEY];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const now = Date.now();
    const clean = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== "object") continue;
      if (v.notFound && v.ts && now - Number(v.ts) > NEGATIVE_CACHE_TTL_MS) continue;
      clean[k] = v;
    }
    return clean;
  } catch (e) {
    logDiag("transactionMapBridge.readGeocodeCache", e);
    return {};
  }
}

async function writeGeocodeCache(browserAPI, cacheObj) {
  try {
    const entries = Object.entries(cacheObj || {});
    if (entries.length > GEOCODE_CACHE_MAX) {
      entries.sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0));
      cacheObj = Object.fromEntries(entries.slice(0, GEOCODE_CACHE_MAX));
    }
    await browserAPI?.storage?.local?.set?.({ [GEOCODE_CACHE_KEY]: cacheObj });
  } catch (e) {
    logDiag("transactionMapBridge.writeGeocodeCache", e);
  }
}

async function readLocationOverrides(browserAPI) {
  try {
    const data = await browserAPI?.storage?.local?.get?.(LOCATION_OVERRIDES_KEY);
    const raw = data?.[LOCATION_OVERRIDES_KEY];
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch (e) {
    logDiag("transactionMapBridge.readOverrides", e);
    return {};
  }
}

function formatNominatimLabel(hit, fallbackQuery) {
  const addr = hit?.address || {};
  const locality = addr.city || addr.town || addr.village || addr.hamlet || addr.municipality || addr.suburb || "";
  const state = addr.state_code || addr.state || "";
  const countryCode = String(addr.country_code || "").toUpperCase();
  const poiName = hit?.name && hit.name !== locality && hit.name !== state ? hit.name : "";

  const parts = [];
  if (poiName) parts.push(poiName);
  if (locality) parts.push(locality);
  if (state && countryCode === "US") {
    parts.push(state);
  } else if (addr.country && countryCode !== "US") {
    parts.push(addr.country);
  } else if (state) {
    parts.push(state);
  }
  if (parts.length > 0) return parts.slice(0, 3).join(", ");
  if (hit?.display_name) return String(hit.display_name).split(",").slice(0, 2).join(",").trim();
  return String(fallbackQuery || "Located place");
}

async function queryNominatimSingle(query, { biasLat = null, biasLng = null, bounded = false, limit = 1, signal = null, minIntervalMs = DEFAULT_NOMINATIM_INTERVAL_MS, fetchFn = fetch } = {}) {
  const effectiveInterval = Math.max(0, minIntervalMs);
  const now = Date.now();
  const scheduledAt = Math.max(now, lastNominatimRequestAt + effectiveInterval);
  lastNominatimRequestAt = scheduledAt;
  const waitMs = Math.max(0, scheduledAt - now);
  if (waitMs > 0) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, waitMs);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(t);
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      }
    });
  }

  const params = new URLSearchParams({
    format: "jsonv2",
    addressdetails: "1",
    limit: String(limit),
    q: String(query || "").trim(),
  });
  if (Number.isFinite(biasLat) && Number.isFinite(biasLng)) {
    const dLat = bounded ? 0.55 : 0.9;
    const dLng = bounded ? 0.75 : 1.2;
    params.set(
      "viewbox",
      `${(biasLng - dLng).toFixed(4)},${(biasLat + dLat).toFixed(4)},${(biasLng + dLng).toFixed(4)},${(biasLat - dLat).toFixed(4)}`
    );
    if (bounded) params.set("bounded", "1");
  }

  const resp = await fetchFn(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!resp.ok) {
    const err = new Error(`Nominatim HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  const rows = await resp.json();
  return Array.isArray(rows) ? rows : [];
}

async function getAuthenticatedMonarchClient(browserAPI, storedToken = null) {
  let token = storedToken;
  if (!token) {
    try {
      const data = await browserAPI?.storage?.local?.get?.("monarch_token");
      token = data?.monarch_token || null;
    } catch (e) {
      logDiag("transactionMapBridge.readToken", e);
    }
  }
  const client = new MonarchClient(token || null);
  if (!client.token) {
    await client.autoDetectToken();
  }
  return client;
}

export async function handleMonarchMapMessage(message, deps = {}) {
  const type = message?.type;
  const browserAPI = deps.browserAPI || globalThis.browser || globalThis.chrome;
  const fetchFn = deps.fetchFn || globalThis.fetch;
  const minIntervalMs =
    typeof deps.nominatimIntervalMs === "number" ? deps.nominatimIntervalMs : DEFAULT_NOMINATIM_INTERVAL_MS;
  const senderTabId = deps.senderTabId ?? null;

  if (type === "MONARCH_MAP_GET_STATE") {
    const [hasGeocodePermission, hasOsmTilePerm, hasEsriTilePerm, geocodeCache, overrides] = await Promise.all([
      hasOriginsPermission(browserAPI, MAP_GEOCODE_ORIGINS),
      hasOriginsPermission(browserAPI, MAP_TILE_ORIGINS),
      hasOriginsPermission(browserAPI, MAP_ESRI_TILE_ORIGINS),
      readGeocodeCache(browserAPI),
      readLocationOverrides(browserAPI),
    ]);
    return {
      ok: true,
      hasGeocodePermission,
      hasTilePermission: hasOsmTilePerm || hasEsriTilePerm,
      cachedPlaceCount: Object.keys(geocodeCache).length,
      overrideCount: Object.keys(overrides).length,
    };
  }

  if (type === "MONARCH_ANALYTICS_FETCH_TRANSACTIONS") {
    const isAllTime = message?.daysBack === "all" || message?.daysBack === 0;
    const daysBack = isAllTime ? 0 : Math.max(7, Math.min(3650, Math.round(Number(message?.daysBack) || 365)));
    const forceRefresh = Boolean(message?.forceRefresh);
    const maxTransactions = Math.max(500, Math.min(20000, Math.round(Number(message?.maxTransactions) || (isAllTime ? 15000 : 8000))));
    const endDateObj = new Date();
    let startDate = "2000-01-01";
    if (!isAllTime) {
      const startDateObj = new Date();
      startDateObj.setDate(startDateObj.getDate() - daysBack);
      startDate = formatLocalIsoDate(startDateObj);
    }
    const endDate = formatLocalIsoDate(endDateObj);

    let rawRows = null;
    let truncated = false;
    const cached = !forceRefresh ? getCachedTransactionsRange(startDate, endDate, maxTransactions) : null;
    if (cached) {
      rawRows = cached.rows;
      truncated = cached.truncated;
    } else {
      try {
        const client = await getAuthenticatedMonarchClient(browserAPI);
        const fetched = await client.fetchTransactionsInRange({
          startDate,
          endDate,
          maxTransactions,
        });
        rawRows = Array.isArray(fetched?.rows) ? fetched.rows : [];
        truncated = Boolean(fetched?.truncated);
        setCachedTransactionsRange(startDate, endDate, maxTransactions, rawRows, truncated);
      } catch (e) {
        logDiag("transactionMapBridge.analyticsFetch", e);
        const classified = classifyMonarchError(e);
        return {
          ok: false,
          error: classified?.shortMessage || e?.message || "Could not load Monarch transactions",
          kind: classified?.kind || "unknown",
          status: e?.status ?? null,
          retryAfterSeconds: classified?.retryAfterSeconds ?? e?.retryAfterSeconds ?? null,
        };
      }
    }

    const transactions = normalizeAnalyticsTransactions(rawRows);
    return {
      ok: true,
      startDate,
      endDate,
      daysBack,
      truncated,
      transactions,
    };
  }

  if (type === "MONARCH_MAP_FETCH_TRANSACTIONS") {
    const isAllTime = message?.daysBack === "all" || Number(message?.daysBack) >= 7300;
    const daysBack = isAllTime
      ? "all"
      : Math.max(7, Math.min(3650, Math.round(Number(message?.daysBack) || 180)));
    const forceRefresh = Boolean(message?.forceRefresh);
    const defaultMax = isAllTime || daysBack >= 3650 ? 12000 : daysBack >= 1825 ? 8000 : 3000;
    const maxTransactions = Math.max(200, Math.min(15000, Math.round(Number(message?.maxTransactions) || defaultMax)));
    const endDateObj = new Date();
    let startDate;
    if (isAllTime) {
      startDate = "2000-01-01";
    } else {
      const startDateObj = new Date();
      startDateObj.setDate(startDateObj.getDate() - daysBack);
      startDate = formatLocalIsoDate(startDateObj);
    }
    const endDate = formatLocalIsoDate(endDateObj);

    const [hasGeocodePermission, hasOsmTilePerm, hasEsriTilePerm, geocodeCache, overrides] = await Promise.all([
      hasOriginsPermission(browserAPI, MAP_GEOCODE_ORIGINS),
      hasOriginsPermission(browserAPI, MAP_TILE_ORIGINS),
      hasOriginsPermission(browserAPI, MAP_ESRI_TILE_ORIGINS),
      readGeocodeCache(browserAPI),
      readLocationOverrides(browserAPI),
    ]);
    const hasTilePermission = hasOsmTilePerm || hasEsriTilePerm;

    let rawRows = null;
    let truncated = false;
    const cached = !forceRefresh ? getCachedTransactionsRange(startDate, endDate, maxTransactions) : null;
    if (cached) {
      rawRows = cached.rows;
      truncated = cached.truncated;
    } else {
      try {
        const client = await getAuthenticatedMonarchClient(browserAPI);
        const fetched = await client.fetchTransactionsInRange({
          startDate,
          endDate,
          maxTransactions,
        });
        rawRows = Array.isArray(fetched?.rows) ? fetched.rows : [];
        truncated = Boolean(fetched?.truncated);
        setCachedTransactionsRange(startDate, endDate, maxTransactions, rawRows, truncated);
      } catch (e) {
        logDiag("transactionMapBridge.fetchTransactions", e);
        const classified = classifyMonarchError(e);
        return {
          ok: false,
          error: classified?.shortMessage || e?.message || "Could not load Monarch transactions",
          kind: classified?.kind || "unknown",
          status: e?.status ?? null,
          retryAfterSeconds: classified?.retryAfterSeconds ?? e?.retryAfterSeconds ?? null,
          hasGeocodePermission,
          hasTilePermission,
        };
      }
    }

    const resolved = resolveTransactionLocations(rawRows, { geocodeCache, overrides });
    return {
      ok: true,
      startDate,
      endDate,
      daysBack,
      truncated,
      hasGeocodePermission,
      hasTilePermission,
      ...resolved,
    };
  }

  if (type === "MONARCH_MAP_FETCH_TILE") {
    const z = Number.parseInt(message?.z, 10);
    const x = Number.parseInt(message?.x, 10);
    const y = Number.parseInt(message?.y, 10);
    const style = message?.style === "light" ? "light" : "dark";
    const reqProvider =
      message?.provider === "osm" || message?.provider === "esri" || message?.provider === "esri-sat" || message?.provider === "esri-street"
        ? message.provider
        : "esri";
    if (!Number.isInteger(z) || z < 0 || z > 18) {
      return { ok: false, error: "Invalid zoom level" };
    }
    const maxTile = 1 << z;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= maxTile || y < 0 || y >= maxTile) {
      return { ok: false, error: "Invalid tile coordinates" };
    }

    const tileKey = `v3:${reqProvider}:${style}:${z}/${x}/${y}`;
    if (tileLruCache.has(tileKey)) {
      const cachedUrl = tileLruCache.get(tileKey);
      setTileLru(tileKey, cachedUrl);
      return { ok: true, dataUrl: cachedUrl, cached: true, provider: reqProvider };
    }

    const esriService =
      reqProvider === "esri-sat"
        ? "World_Imagery"
        : "World_Street_Map";
    const buildTileUrl = (prov) =>
      prov === "osm"
        ? `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
        : `https://server.arcgisonline.com/ArcGIS/rest/services/${esriService}/MapServer/tile/${z}/${y}/${x}`;

    const fetchTileDataUrl = async (url) => {
      try {
        const resp = await fetchFn(url, { method: "GET" });
        if (resp?.ok) {
          const buf = await resp.arrayBuffer();
          if (buf && buf.byteLength >= 64) {
            const rawCt = String(resp.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
            const mime = rawCt.startsWith("image/") ? rawCt : "image/png";
            return `data:${mime};base64,${arrayBufferToBase64(buf)}`;
          }
        }
      } catch (e) {
        logDiag("transactionMapBridge.fetchTile", e);
      }
      return null;
    };

    if (reqProvider === "osm") {
      const hasOsmPerm = await hasOriginsPermission(browserAPI, MAP_TILE_ORIGINS);
      if (!hasOsmPerm) {
        const hasEsriPerm = await hasOriginsPermission(browserAPI, MAP_ESRI_TILE_ORIGINS);
        if (!hasEsriPerm) return { ok: false, needsPermission: true };
        const fallbackDataUrl = await fetchTileDataUrl(buildTileUrl("esri"));
        if (fallbackDataUrl) {
          setTileLru(tileKey, fallbackDataUrl);
          return { ok: true, dataUrl: fallbackDataUrl, provider: "esri" };
        }
        return { ok: false, error: "Tile unavailable" };
      }
      const osmDataUrl = await fetchTileDataUrl(buildTileUrl("osm"));
      if (osmDataUrl) {
        setTileLru(tileKey, osmDataUrl);
        return { ok: true, dataUrl: osmDataUrl, provider: "osm" };
      }
      if (await hasOriginsPermission(browserAPI, MAP_ESRI_TILE_ORIGINS)) {
        const esriFallbackUrl = await fetchTileDataUrl(buildTileUrl("esri"));
        if (esriFallbackUrl) {
          setTileLru(tileKey, esriFallbackUrl);
          return { ok: true, dataUrl: esriFallbackUrl, provider: "esri" };
        }
      }
      return { ok: false, error: "Tile unavailable" };
    }

    const hasEsriPerm = await hasOriginsPermission(browserAPI, MAP_ESRI_TILE_ORIGINS);
    if (!hasEsriPerm) {
      return { ok: false, needsPermission: true };
    }
    const esriDataUrl = await fetchTileDataUrl(buildTileUrl(reqProvider));
    if (esriDataUrl) {
      setTileLru(tileKey, esriDataUrl);
      return { ok: true, dataUrl: esriDataUrl, provider: reqProvider };
    }
    return { ok: false, error: "Tile unavailable" };
  }

  if (type === "MONARCH_MAP_CANCEL_GEOCODE") {
    if (activeGeocodeAbort) {
      activeGeocodeAbort.abort();
      activeGeocodeAbort = null;
    }
    return { ok: true };
  }

  if (type === "MONARCH_MAP_GEOCODE_BATCH") {
    const hasGeoPerm = await hasOriginsPermission(browserAPI, MAP_GEOCODE_ORIGINS);
    if (!hasGeoPerm) {
      return { ok: false, needsPermission: true, error: "OpenStreetMap permission not granted" };
    }

    const items = Array.isArray(message?.items) ? message.items.slice(0, 35) : [];
    if (items.length === 0) return { ok: true, resolved: {}, completed: 0, total: 0 };

    if (activeGeocodeAbort) activeGeocodeAbort.abort();
    const controller = new AbortController();
    activeGeocodeAbort = controller;

    const cacheObj = await readGeocodeCache(browserAPI);
    const resolvedOut = {};
    let completed = 0;
    let dirtyCacheWrites = 0;

    try {
      for (const item of items) {
        if (controller.signal.aborted) break;
        const key = String(item?.cacheKey || "").trim();
        if (!key) continue;

        if (cacheObj[key]) {
          resolvedOut[key] = cacheObj[key];
          completed += 1;
          continue;
        }

        let entry = null;
        const attempts = [];
        if (item.merchantQuery) {
          attempts.push({ q: item.merchantQuery, bounded: false, precision: "poi" });
        }
        if (item.query) {
          attempts.push({
            q: item.query,
            bounded: Boolean(item.needsLocalBias && Number.isFinite(item.biasLat) && Number.isFinite(item.biasLng)),
            precision: item.needsLocalBias ? "poi" : "city",
          });
        }
        if (item.fallbackQuery) {
          attempts.push({ q: item.fallbackQuery, bounded: false, precision: "city" });
        }

        for (const att of attempts) {
          if (controller.signal.aborted) break;
          try {
            const rows = await queryNominatimSingle(att.q, {
              biasLat: Number.isFinite(item.biasLat) ? item.biasLat : null,
              biasLng: Number.isFinite(item.biasLng) ? item.biasLng : null,
              bounded: att.bounded,
              limit: 1,
              signal: controller.signal,
              minIntervalMs,
              fetchFn,
            });
            if (rows.length > 0) {
              const hit = rows[0];
              const lat = Number.parseFloat(hit.lat);
              const lng = Number.parseFloat(hit.lon);
              if (Number.isFinite(lat) && Number.isFinite(lng)) {
                entry = {
                  found: true,
                  lat,
                  lng,
                  label: formatNominatimLabel(hit, att.q),
                  precision: att.precision,
                  ts: Date.now(),
                };
                break;
              }
            }
          } catch (e) {
            if (isAbortError(e)) throw e;
            logDiag("transactionMapBridge.geocodeItem", e);
            if (e?.status === 429) {
              return {
                ok: false,
                rateLimited: true,
                error: "OpenStreetMap rate limit reached; try again shortly.",
                resolved: resolvedOut,
                completed,
                total: items.length,
              };
            }
          }
        }

        if (!entry && !controller.signal.aborted) {
          entry = { found: false, notFound: true, ts: Date.now() };
        }
        if (entry) {
          cacheObj[key] = entry;
          resolvedOut[key] = entry;
          completed += 1;
          dirtyCacheWrites += 1;
          if (dirtyCacheWrites >= 4) {
            await writeGeocodeCache(browserAPI, cacheObj);
            dirtyCacheWrites = 0;
          }
          if (senderTabId && browserAPI?.tabs?.sendMessage) {
            browserAPI.tabs
              .sendMessage(senderTabId, {
                type: "MILKWEED_MAP_GEOCODE_PROGRESS",
                cacheKey: key,
                entry,
                completed,
                total: items.length,
              })
              .catch((e) => logDiag("transactionMapBridge.progress", e));
          }
        }
      }
      return {
        ok: true,
        cancelled: controller.signal.aborted,
        resolved: resolvedOut,
        completed,
        total: items.length,
      };
    } catch (e) {
      if (isAbortError(e)) {
        return { ok: true, cancelled: true, resolved: resolvedOut, completed, total: items.length };
      }
      logDiag("transactionMapBridge.geocodeBatch", e);
      return { ok: false, error: e?.message || "Geocode failed", resolved: resolvedOut, completed, total: items.length };
    } finally {
      if (dirtyCacheWrites > 0) {
        await writeGeocodeCache(browserAPI, cacheObj);
      }
      if (activeGeocodeAbort === controller) activeGeocodeAbort = null;
    }
  }

  if (type === "MONARCH_MAP_SEARCH_PLACE") {
    const query = String(message?.query || "").trim();
    if (query.length < 2) return { ok: true, results: [] };

    const localHits = searchLocalGazetteer(query, 5);
    const hasGeoPerm = await hasOriginsPermission(browserAPI, MAP_GEOCODE_ORIGINS);
    if (!hasGeoPerm) {
      return { ok: true, results: localHits, usedExternal: false };
    }

    try {
      const osmRows = await queryNominatimSingle(query, {
        biasLat: Number.isFinite(message?.biasLat) ? Number(message.biasLat) : null,
        biasLng: Number.isFinite(message?.biasLng) ? Number(message.biasLng) : null,
        bounded: false,
        limit: 5,
        minIntervalMs: Math.min(minIntervalMs, 600),
        fetchFn,
      });
      const osmHits = osmRows
        .map((hit) => ({
          label: formatNominatimLabel(hit, query),
          detail: String(hit?.display_name || ""),
          lat: Number.parseFloat(hit?.lat),
          lng: Number.parseFloat(hit?.lon),
          source: "osm",
        }))
        .filter((h) => Number.isFinite(h.lat) && Number.isFinite(h.lng));

      const merged = [...osmHits];
      for (const loc of localHits) {
        if (!merged.some((m) => Math.abs(m.lat - loc.lat) < 0.05 && Math.abs(m.lng - loc.lng) < 0.05)) {
          merged.push(loc);
        }
      }
      return { ok: true, results: merged.slice(0, 6), usedExternal: true };
    } catch (e) {
      logDiag("transactionMapBridge.searchPlace", e);
      return { ok: true, results: localHits, usedExternal: false };
    }
  }

  if (type === "MONARCH_MAP_SET_OVERRIDE") {
    const scope = message?.scope === "tx" ? "tx" : "merchant";
    const keyPart = String(message?.key || "").trim();
    if (!keyPart) return { ok: false, error: "Missing override key" };
    const fullKey = `${scope}:${keyPart}`;
    const overrides = await readLocationOverrides(browserAPI);

    if (message?.remove) {
      delete overrides[fullKey];
    } else {
      const lat = Number(message?.lat);
      const lng = Number(message?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return { ok: false, error: "Invalid coordinates" };
      }
      overrides[fullKey] = {
        lat,
        lng,
        label: String(message?.label || `${lat.toFixed(4)}, ${lng.toFixed(4)}`).slice(0, 120),
        updatedAt: Date.now(),
      };
    }

    try {
      await browserAPI?.storage?.local?.set?.({ [LOCATION_OVERRIDES_KEY]: overrides });
      return { ok: true, key: fullKey, override: overrides[fullKey] || null };
    } catch (e) {
      logDiag("transactionMapBridge.setOverride", e);
      return { ok: false, error: e?.message || "Could not save location override" };
    }
  }

  return { ok: false, error: `Unknown map message type: ${type}` };
}
