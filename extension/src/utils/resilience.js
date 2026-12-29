/**
 * Shared resilience utilities for retail connectors:
 * HTTP status classification, abort-aware jittered exponential backoff,
 * and Retry-After handling.
 */

import { throwIfAborted } from "./diag.js";

export function classifyHttpStatus(status) {
  const s = Number(status);
  if (!Number.isFinite(s) || s <= 0) return "network_error";
  if (s >= 200 && s < 300) return "ok";
  if (s === 401) return "auth_expired";
  if (s === 403 || s === 418 || s === 451) return "blocked";
  if (s === 410) return "gone";
  if (s === 429) return "rate_limited";
  if (s >= 500 && s < 600) return "server_error";
  return "client_error";
}

export function isTransientRetailerStatus(status) {
  const s = Number(status);
  return s === 429 || s === 500 || s === 502 || s === 503 || s === 504;
}

export function parseRetryAfterMs(retryAfterHeader, fallbackMs = 1000, maxMs = 15_000) {
  if (retryAfterHeader != null && retryAfterHeader !== "") {
    const raw = String(retryAfterHeader).trim();
    const numericSec = Number.parseFloat(raw);
    if (Number.isFinite(numericSec) && numericSec > 0) {
      return Math.min(maxMs, Math.max(250, Math.ceil(numericSec * 1000)));
    }
    const parsedDate = Date.parse(raw);
    if (!Number.isNaN(parsedDate)) {
      const deltaMs = parsedDate - Date.now();
      if (deltaMs > 0) return Math.min(maxMs, Math.max(250, deltaMs));
    }
  }
  return Math.min(maxMs, Math.max(250, fallbackMs));
}

export function abortableSleep(ms, signal = null) {
  throwIfAborted(signal);
  const wait = Math.max(0, Number(ms) || 0);
  if (wait === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      fn(val);
    };
    const onAbort = () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      finish(reject, err);
    };
    const timer = setTimeout(() => finish(resolve), wait);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function readRetryAfterHeader(res) {
  try {
    if (res?.headers && typeof res.headers.get === "function") {
      return res.headers.get("retry-after");
    }
    if (res?.retryAfter != null) return res.retryAfter;
  } catch (_) {
    // Ignore header access issues on synthetic responses
  }
  return null;
}

/**
 * Execute an async request factory with jittered exponential backoff on transient
 * HTTP statuses (429/5xx) and network errors. Respects AbortSignal and Retry-After.
 * Never retries 401/403/410/418.
 */
export async function retryWithBackoff(
  fn,
  {
    label = "Request",
    maxRetries = 2,
    baseDelayMs = 450,
    maxDelayMs = 6000,
    shouldRetryStatus = isTransientRetailerStatus,
    onProgress = null,
    signal = null,
  } = {}
) {
  const attempts = Math.max(0, Math.floor(maxRetries)) + 1;
  let lastResult = null;
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    throwIfAborted(signal);
    try {
      const res = await fn(attempt);
      lastResult = res;
      const status = typeof res?.status === "number" ? res.status : null;
      const retryable =
        status !== null &&
        !res?.ok &&
        shouldRetryStatus(status) &&
        attempt < attempts - 1;
      if (!retryable) {
        return res;
      }
      const retryAfterRaw = readRetryAfterHeader(res);
      const rawServerMs = retryAfterRaw ? parseRetryAfterMs(retryAfterRaw, 0, 120_000) : 0;
      if (rawServerMs > maxDelayMs) {
        onProgress?.(`${label}: HTTP ${status} requested ${(rawServerMs / 1000).toFixed(0)}s cooldown — stopping retries.`);
        return res;
      }
      const expMs = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
      const jitterMs = Math.floor(Math.random() * Math.min(250, Math.max(50, expMs * 0.2)));
      const delayMs = retryAfterRaw ? rawServerMs : Math.min(maxDelayMs, expMs + jitterMs);
      onProgress?.(
        `${label}: HTTP ${status} (${classifyHttpStatus(status)}) — retrying in ${(delayMs / 1000).toFixed(1)}s (attempt ${attempt + 2}/${attempts})...`
      );
      await abortableSleep(delayMs, signal);
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError" || err instanceof SyntaxError || err instanceof TypeError) {
        throw err;
      }
      lastError = err;
      if (attempt >= attempts - 1) throw err;
      const expMs = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
      const delayMs = Math.min(maxDelayMs, expMs + Math.floor(Math.random() * 150));
      onProgress?.(
        `${label}: transient error — retrying in ${(delayMs / 1000).toFixed(1)}s (attempt ${attempt + 2}/${attempts})...`
      );
      await abortableSleep(delayMs, signal);
    }
  }

  if (lastResult !== null) return lastResult;
  throw lastError || new Error(`${label} failed`);
}
