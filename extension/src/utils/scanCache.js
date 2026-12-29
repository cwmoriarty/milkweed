/**
 * Persistent IndexedDB scan cache for Milkweed.
 *
 * Avoids re-downloading unchanged retailer history pages, Amazon printable
 * invoices, and Monarch transaction windows across repeated scans and MV3
 * service worker restarts. Automatically no-ops when `indexedDB` is unavailable
 * (e.g. Node unit tests) unless an explicit in-memory `cache` backend is passed.
 */

import { logDiag } from "./diag.js";

const DB_NAME = "milkweed_scan_cache_v1";
const STORE_NAME = "entries";
const DB_VERSION = 1;

export const RETAIL_FRESH_TTL_MS = 20 * 60 * 1000;
export const RETAIL_PARTIAL_FRESH_TTL_MS = 8 * 60 * 1000;
export const RETAIL_DELTA_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const RETAIL_DELTA_LOOKBACK_DAYS = 45;
export const MONARCH_TX_CACHE_TTL_MS = 10 * 60 * 1000;
export const AMAZON_INVOICE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MAP_TILE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SCAN_CACHE_ENTRIES = 2500;

let dbPromise = null;

function openCacheDb() {
  if (typeof globalThis.indexedDB === "undefined" || !globalThis.indexedDB?.open) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try { db.close(); } catch (_) {}
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch (e) {
      logDiag("scanCache.open", e);
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

/**
 * Create a lightweight in-memory cache backend (used by unit tests).
 */
export function createMemoryScanCache() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async deleteByPrefix(prefix) {
      for (const k of Array.from(map.keys())) {
        if (String(k).startsWith(prefix)) map.delete(k);
      }
    },
    async clear() {
      map.clear();
    },
    _map: map,
  };
}

/**
 * Read a cached record if present and younger than `maxAgeMs`.
 * Returns `{ data, savedAt, ageMs }` or `null`.
 */
export async function getScanCacheEntry(key, { maxAgeMs = Infinity, cache = null } = {}) {
  try {
    let rec = null;
    if (cache) {
      rec = await cache.get(key);
    } else {
      const db = await openCacheDb();
      if (!db) return null;
      rec = await new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch (_) {
          resolve(null);
        }
      });
    }
    if (!rec || typeof rec !== "object") return null;
    const savedAt = Number(rec.savedAt || 0);
    const ageMs = Math.max(0, Date.now() - savedAt);
    if (!savedAt || ageMs > maxAgeMs) return null;
    return { data: rec.data, savedAt, ageMs };
  } catch (e) {
    logDiag("scanCache.get", e);
    return null;
  }
}

/**
 * Persist a cache record with a `savedAt` timestamp.
 */
export async function setScanCacheEntry(key, data, { cache = null } = {}) {
  const rec = { key, savedAt: Date.now(), data };
  try {
    if (cache) {
      await cache.set(key, rec);
      return true;
    }
    const db = await openCacheDb();
    if (!db) return false;
    return await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(rec);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (_) {
        resolve(false);
      }
    });
  } catch (e) {
    logDiag("scanCache.set", e);
    return false;
  }
}

/**
 * Batch-read cached records in a single IndexedDB transaction.
 * Returns a Map<string, { data, savedAt, ageMs }>.
 */
export async function getScanCacheEntriesBatch(keys, { maxAgeMs = Infinity, cache = null } = {}) {
  const result = new Map();
  const list = Array.isArray(keys) ? keys.filter(Boolean) : [];
  if (list.length === 0) return result;
  const now = Date.now();
  try {
    if (cache) {
      for (const k of list) {
        const rec = await cache.get(k);
        if (!rec || typeof rec !== "object") continue;
        const savedAt = Number(rec.savedAt || 0);
        const ageMs = Math.max(0, now - savedAt);
        if (savedAt && ageMs <= maxAgeMs) result.set(k, { data: rec.data, savedAt, ageMs });
      }
      return result;
    }
    const db = await openCacheDb();
    if (!db) return result;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        for (const k of list) {
          const req = store.get(k);
          req.onsuccess = () => {
            const rec = req.result;
            if (!rec || typeof rec !== "object") return;
            const savedAt = Number(rec.savedAt || 0);
            const ageMs = Math.max(0, now - savedAt);
            if (savedAt && ageMs <= maxAgeMs) result.set(k, { data: rec.data, savedAt, ageMs });
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.getBatch", e);
  }
  return result;
}

/**
 * Batch-write cached records in a single IndexedDB transaction.
 */
export async function setScanCacheEntriesBatch(entries, { cache = null } = {}) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.key) : [];
  if (list.length === 0) return true;
  const now = Date.now();
  try {
    if (cache) {
      for (const { key, data } of list) {
        await cache.set(key, { key, savedAt: now, data });
      }
      return true;
    }
    const db = await openCacheDb();
    if (!db) return false;
    return await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const { key, data } of list) {
          store.put({ key, savedAt: now, data });
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (_) {
        resolve(false);
      }
    });
  } catch (e) {
    logDiag("scanCache.setBatch", e);
    return false;
  }
}

/**
 * Delete all cached entries whose key starts with `prefix`.
 */
export async function deleteScanCacheByPrefix(prefix, { cache = null } = {}) {
  try {
    if (cache) {
      await cache.deleteByPrefix(prefix);
      return;
    }
    const db = await openCacheDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        let range = null;
        if (prefix && typeof globalThis.IDBKeyRange !== "undefined") {
          const last = prefix.charCodeAt(prefix.length - 1);
          const upper = last < 0xffff ? prefix.slice(0, -1) + String.fromCharCode(last + 1) : null;
          range = upper ? globalThis.IDBKeyRange.bound(prefix, upper, false, true) : globalThis.IDBKeyRange.lowerBound(prefix, false);
        }
        const req = store.openKeyCursor(range);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (String(cursor.key).startsWith(prefix)) {
            store.delete(cursor.key);
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.deleteByPrefix", e);
  }
}

/**
 * Remove stale entries matching a prefix whose age exceeds `maxAgeMs`.
 */
export async function pruneExpiredScanCacheEntries({ prefix = "", maxAgeMs = AMAZON_INVOICE_TTL_MS, cache = null } = {}) {
  try {
    const cutoff = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
    if (cache && cache._map instanceof Map) {
      for (const [k, rec] of Array.from(cache._map.entries())) {
        if (prefix && !String(k).startsWith(prefix)) continue;
        if (!rec?.savedAt || Number(rec.savedAt) < cutoff) cache._map.delete(k);
      }
      return;
    }
    const db = await openCacheDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        let range = null;
        if (prefix && typeof globalThis.IDBKeyRange !== "undefined") {
          const last = prefix.charCodeAt(prefix.length - 1);
          const upper = last < 0xffff ? prefix.slice(0, -1) + String.fromCharCode(last + 1) : null;
          range = upper ? globalThis.IDBKeyRange.bound(prefix, upper, false, true) : globalThis.IDBKeyRange.lowerBound(prefix, false);
        }
        const req = store.openCursor(range);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const rec = cursor.value;
          if ((!prefix || String(cursor.key).startsWith(prefix)) && (!rec?.savedAt || Number(rec.savedAt) < cutoff)) {
            cursor.delete();
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.pruneExpired", e);
  }
}

/**
 * Clear all persistent scan cache entries.
 */
export async function clearAllScanCache({ cache = null } = {}) {
  try {
    if (cache) {
      await cache.clear();
      return;
    }
    const db = await openCacheDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.clear", e);
  }
}

export function formatCacheAge(ageMs) {
  const sec = Math.max(0, Math.round(Number(ageMs || 0) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  return `${hr}h ago`;
}

/**
 * List cached entries matching a prefix (within maxAgeMs) for wider-window slicing.
 */
export async function listScanCacheEntriesByPrefix(prefix, { maxAgeMs = Infinity, cache = null } = {}) {
  const out = [];
  const now = Date.now();
  try {
    if (cache && cache._map instanceof Map) {
      for (const [k, rec] of cache._map.entries()) {
        if (prefix && !String(k).startsWith(prefix)) continue;
        if (!rec || typeof rec !== "object") continue;
        const savedAt = Number(rec.savedAt || 0);
        const ageMs = Math.max(0, now - savedAt);
        if (savedAt && ageMs <= maxAgeMs) out.push({ key: String(k), data: rec.data, savedAt, ageMs });
      }
      return out;
    }
    const db = await openCacheDb();
    if (!db) return out;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        let range = null;
        if (prefix && typeof globalThis.IDBKeyRange !== "undefined") {
          const last = prefix.charCodeAt(prefix.length - 1);
          const upper = last < 0xffff ? prefix.slice(0, -1) + String.fromCharCode(last + 1) : null;
          range = upper
            ? globalThis.IDBKeyRange.bound(prefix, upper, false, true)
            : globalThis.IDBKeyRange.lowerBound(prefix, false);
        }
        const req = store.openCursor(range);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const k = String(cursor.key);
          const rec = cursor.value;
          if ((!prefix || k.startsWith(prefix)) && rec && typeof rec === "object") {
            const savedAt = Number(rec.savedAt || 0);
            const ageMs = Math.max(0, now - savedAt);
            if (savedAt && ageMs <= maxAgeMs) out.push({ key: k, data: rec.data, savedAt, ageMs });
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.listByPrefix", e);
  }
  return out;
}

/**
 * Evict oldest entries when total IndexedDB entry count exceeds `maxEntries`.
 */
export async function pruneExcessScanCacheEntries({ prefix = "", maxEntries = MAX_SCAN_CACHE_ENTRIES, cache = null } = {}) {
  try {
    if (cache && cache._map instanceof Map) {
      const matched = Array.from(cache._map.entries()).filter(([k]) => !prefix || String(k).startsWith(prefix));
      if (matched.length <= maxEntries) return;
      matched.sort((a, b) => Number(a[1]?.savedAt || 0) - Number(b[1]?.savedAt || 0));
      const toDrop = matched.length - maxEntries;
      for (let i = 0; i < toDrop; i++) cache._map.delete(matched[i][0]);
      return;
    }
    const db = await openCacheDb();
    if (!db) return;
    const keysWithAge = [];
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        let range = null;
        if (prefix && typeof globalThis.IDBKeyRange !== "undefined") {
          const last = prefix.charCodeAt(prefix.length - 1);
          const upper = last < 0xffff ? prefix.slice(0, -1) + String.fromCharCode(last + 1) : null;
          range = upper
            ? globalThis.IDBKeyRange.bound(prefix, upper, false, true)
            : globalThis.IDBKeyRange.lowerBound(prefix, false);
        }
        const req = store.openCursor(range);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const k = String(cursor.key);
          if (!prefix || k.startsWith(prefix)) {
            keysWithAge.push({ key: cursor.key, savedAt: Number(cursor.value?.savedAt || 0) });
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
    if (keysWithAge.length <= maxEntries) return;
    keysWithAge.sort((a, b) => a.savedAt - b.savedAt);
    const dropList = keysWithAge.slice(0, keysWithAge.length - maxEntries);
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const item of dropList) store.delete(item.key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.pruneExcess", e);
  }
}

/**
 * Return a PII-free metadata summary of cached IndexedDB buckets for diagnostics.
 */
export async function summarizeScanCache({ cache = null } = {}) {
  const buckets = Object.create(null);
  let totalEntries = 0;
  const now = Date.now();
  const recordKey = (k, rec) => {
    totalEntries += 1;
    const prefix = String(k).includes(":") ? String(k).split(":")[0] : "other";
    if (!buckets[prefix]) {
      buckets[prefix] = { count: 0, newestAgeSec: null, oldestAgeSec: null };
    }
    const b = buckets[prefix];
    b.count += 1;
    const savedAt = Number(rec?.savedAt || 0);
    if (savedAt > 0) {
      const ageSec = Math.max(0, Math.round((now - savedAt) / 1000));
      if (b.newestAgeSec === null || ageSec < b.newestAgeSec) b.newestAgeSec = ageSec;
      if (b.oldestAgeSec === null || ageSec > b.oldestAgeSec) b.oldestAgeSec = ageSec;
    }
  };
  try {
    if (cache && cache._map instanceof Map) {
      for (const [k, rec] of cache._map.entries()) recordKey(k, rec);
      return { totalEntries, buckets };
    }
    const db = await openCacheDb();
    if (!db) return { totalEntries: 0, buckets: {} };
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          recordKey(cursor.key, cursor.value);
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.summarize", e);
  }
  return { totalEntries, buckets };
}
