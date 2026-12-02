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
      message: String(err?.message || err || "unknown error").slice(0, 300),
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
