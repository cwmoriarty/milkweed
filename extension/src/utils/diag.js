/**
 * Lightweight diagnostics ring buffer.
 * Records errors that are caught (instead of silently swallowing them) and persists the most
 * recent entries to `storage.local.error_log` so the popup debug panel can show them.
 * Must never throw.
 */

const MAX_ENTRIES = 80;
const pending = [];
let flushTimer = null;

function getStorage() {
  const api = globalThis.browser || globalThis.chrome;
  return api?.storage?.local?.set ? api.storage.local : null;
}

function scheduleFlush() {
  const storage = getStorage();
  if (!storage || flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    const batch = pending.splice(0);
    if (batch.length === 0) return;
    try {
      const prev = await storage.get("error_log");
      const existing = Array.isArray(prev?.error_log) ? prev.error_log : [];
      await storage.set({ error_log: [...existing, ...batch].slice(-MAX_ENTRIES) });
    } catch (flushErr) {
      console.warn("Milkweed diag flush failed:", flushErr?.message || flushErr);
    }
  }, 1500);
  flushTimer?.unref?.();
}

/**
 * Scrub secrets, bearer tokens, JWTs, API keys, and email addresses from diagnostic strings.
 */
export function redactDiagMessage(value) {
  let str = String(value ?? "");
  if (!str) return "";
  str = str.replace(/\b(Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
  str = str.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]");
  str = str.replace(
    /([?&](?:token|key|api_?key|access_token|id_token|refresh_token|secret|auth|password|session)=)[^&\s"'<>]+/gi,
    "$1[redacted]"
  );
  str = str.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]");
  return str;
}

/**
 * Record a caught error.
 * @param {string} scope - Short origin label, e.g. "monarchClient.autoDetectToken"
 * @param {unknown} err - Caught error or message
 */
export function logDiag(scope, err) {
  try {
    if (err?.name === "AbortError") return;
    pending.push({
      at: new Date().toISOString(),
      scope: String(scope || "unknown"),
      message: redactDiagMessage(err?.message || err || "unknown error").slice(0, 300),
    });
    if (pending.length > MAX_ENTRIES) pending.splice(0, pending.length - MAX_ENTRIES);
    scheduleFlush();
  } catch (logErr) {
    console.warn("Milkweed diag log failed:", logErr?.message || logErr);
  }
}

/**
 * Throw an AbortError if the signal has been aborted (used by long-running scan loops).
 */
export function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error("Scan cancelled");
    err.name = "AbortError";
    throw err;
  }
}

/**
 * Return true when an error represents cancellation rather than a failure.
 */
export function isAbortError(err) {
  return err?.name === "AbortError";
}

/**
 * Wrapper around `fetch()` with a per-request timeout that also honors a caller's AbortSignal.
 * Prevents one stalled retailer endpoint from hanging an entire scan indefinitely.
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = 20_000) {
  const callerSignal = options?.signal || null;
  if (callerSignal?.aborted) {
    throwIfAborted(callerSignal);
  }
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    const timeoutErr = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    timeoutErr.name = "TimeoutError";
    controller.abort(timeoutErr);
  }, timeoutMs);
  timer?.unref?.();
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}
