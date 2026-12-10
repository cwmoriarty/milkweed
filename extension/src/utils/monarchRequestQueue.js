/**
 * Shared Monarch GraphQL Request Pacer, Cross-Context 429 Cooldown, and Short-Term Scan Cache.
 * Prevents concurrent GraphQL bursts across Milkweed background scans, tab proxies,
 * and dashboard enhancements so Monarch's API gateway never drops pages into HTTP 429 ErrorPage.
 */

import { logDiag, throwIfAborted } from "./diag.js";

export const SHARED_COOLDOWN_LS_KEY = "milkweed_monarch_cooldown_until";
export const SHARED_COOLDOWN_STORAGE_KEY = "monarch_rate_limit_until";

const IS_NODE_TEST_ENV = Boolean(globalThis.process?.versions?.node);
const DEFAULT_MIN_INTERVAL_MS = IS_NODE_TEST_ENV ? 0 : 240;

function sleepWithSignal(ms, signal = null) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function parseRetryAfterMs(retryAfterHeader, fallbackMs = 2400) {
  if (retryAfterHeader != null && retryAfterHeader !== "") {
    const numeric = Number(retryAfterHeader);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.min(Math.max(Math.round(numeric * 1000), 250), 15_000);
    }
    const parsedDate = Date.parse(String(retryAfterHeader));
    if (!Number.isNaN(parsedDate)) {
      const delta = parsedDate - Date.now();
      if (delta > 0) return Math.min(Math.max(delta, 250), 15_000);
    }
  }
  return fallbackMs;
}

export function createMonarchRequestPacer({
  maxConcurrent = 1,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
} = {}) {
  const concurrencyLimit = Math.max(1, Number(maxConcurrent) || 1);
  let spacingMs = Math.max(0, Number(minIntervalMs) || 0);
  let activeCount = 0;
  let lastStartAt = 0;
  let cooldownUntilMs = 0;
  const queue = [];
  let pumpTimer = null;

  async function readSharedCooldown() {
    let until = cooldownUntilMs;
    if (!IS_NODE_TEST_ENV || typeof globalThis.window !== "undefined") {
      try {
        const lsVal = Number(globalThis.window?.localStorage?.getItem?.(SHARED_COOLDOWN_LS_KEY) || 0);
        if (Number.isFinite(lsVal) && lsVal > until) until = lsVal;
      } catch (e) {
        logDiag("monarchRequestQueue.readLsCooldown", e);
      }
    }
    try {
      const browserAPI = globalThis.browser || globalThis.chrome;
      if (browserAPI?.storage?.local?.get) {
        const res = await browserAPI.storage.local.get(SHARED_COOLDOWN_STORAGE_KEY);
        const storedVal = Number(res?.[SHARED_COOLDOWN_STORAGE_KEY] || 0);
        if (Number.isFinite(storedVal) && storedVal > until) until = storedVal;
      }
    } catch (e) {
      logDiag("monarchRequestQueue.readStorageCooldown", e);
    }
    if (until > cooldownUntilMs) cooldownUntilMs = until;
    return cooldownUntilMs;
  }

  function noteRateLimitMs(pauseMs) {
    const safePause = Math.min(Math.max(Number(pauseMs) || 0, 0), 30_000);
    if (!(safePause > 0)) return cooldownUntilMs;
    const until = Date.now() + safePause;
    if (until > cooldownUntilMs) cooldownUntilMs = until;
    if (!IS_NODE_TEST_ENV || typeof globalThis.window !== "undefined") {
      try {
        globalThis.window?.localStorage?.setItem?.(SHARED_COOLDOWN_LS_KEY, String(cooldownUntilMs));
      } catch (e) {
        logDiag("monarchRequestQueue.writeLsCooldown", e);
      }
    }
    try {
      const browserAPI = globalThis.browser || globalThis.chrome;
      browserAPI?.storage?.local?.set?.({ [SHARED_COOLDOWN_STORAGE_KEY]: cooldownUntilMs })?.catch?.(() => {});
    } catch (e) {
      logDiag("monarchRequestQueue.writeStorageCooldown", e);
    }
    return cooldownUntilMs;
  }

  function noteRateLimitRetryAfter(retryAfterHeader, fallbackMs = 2400) {
    return noteRateLimitMs(parseRetryAfterMs(retryAfterHeader, fallbackMs));
  }

  function schedulePump(delayMs) {
    if (pumpTimer != null) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      void pump();
    }, Math.max(0, delayMs));
  }

  async function pump() {
    if (activeCount >= concurrencyLimit || queue.length === 0) return;

    // Drop any already-aborted entries at head of queue
    while (queue.length > 0 && queue[0].signal?.aborted) {
      const cancelled = queue.shift();
      const err = new Error("Aborted");
      err.name = "AbortError";
      cancelled.reject(err);
    }
    if (queue.length === 0 || activeCount >= concurrencyLimit) return;

    const sharedCooldown = await readSharedCooldown();
    if (activeCount >= concurrencyLimit || queue.length === 0) return;

    const now = Date.now();
    const earliestNext = Math.max(sharedCooldown, lastStartAt + spacingMs);
    if (earliestNext > now) {
      schedulePump(earliestNext - now);
      return;
    }

    const item = queue.shift();
    if (!item) return;
    activeCount += 1;
    lastStartAt = Date.now();

    if (activeCount < concurrencyLimit && queue.length > 0) {
      schedulePump(spacingMs);
    }

    try {
      throwIfAborted(item.signal);
      const result = await item.taskFn();
      item.resolve(result);
    } catch (err) {
      item.reject(err);
    } finally {
      activeCount -= 1;
      if (queue.length > 0) {
        const nextWait = Math.max(0, Math.max(cooldownUntilMs, lastStartAt + spacingMs) - Date.now());
        schedulePump(nextWait);
      }
    }
  }

  function schedule(taskFn, { signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
        return;
      }
      queue.push({ taskFn, signal, resolve, reject });
      void pump();
    });
  }

  function configure({ minIntervalMs: nextInterval } = {}) {
    if (nextInterval != null) spacingMs = Math.max(0, Number(nextInterval) || 0);
  }

  return {
    schedule,
    noteRateLimitMs,
    noteRateLimitRetryAfter,
    sleepWithSignal,
    configure,
  };
}

export const sharedMonarchPacer = createMonarchRequestPacer();

export function createShortLivedTxWindowCache(ttlMs = 90_000) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (Date.now() - hit.at > ttlMs) {
        map.delete(key);
        return null;
      }
      return hit.value;
    },
    set(key, value) {
      if (map.size >= 8) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(key, { at: Date.now(), value });
    },
    clear() {
      map.clear();
    },
  };
}
