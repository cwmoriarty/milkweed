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
export const RETAIL_DELTA_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const RETAIL_DELTA_LOOKBACK_DAYS = 45;
export const MONARCH_TX_CACHE_TTL_MS = 10 * 60 * 1000;
export const AMAZON_INVOICE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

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
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => resolve(null);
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
        const range = typeof globalThis.IDBKeyRange !== "undefined"
          ? globalThis.IDBKeyRange.bound(prefix, `${prefix}\uffff`)
          : null;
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
      } catch (_) {
        resolve();
      }
    });
  } catch (e) {
    logDiag("scanCache.deleteByPrefix", e);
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
