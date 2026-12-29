/**
 * Monarch Auth & Rate-Limit (429) Error Classification, Tab Injection, and One-Click Recovery.
 * Keeps user-facing error copy minimal while automating background tab reload,
 * dynamic content-script injection, session verification, and status-bar recovery actions.
 */

import { sleepMs, isMutationOperation, parseRetryAfterSeconds } from "../clients/monarchUtils.js";
import { logDiag } from "./diag.js";

const MONARCH_DASHBOARD_URL = "https://app.monarch.com/dashboard";
const MONARCH_TAB_PATTERNS = ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"];
const TOKEN_SYNC_SCRIPT = "src/content/monarchTokenSync.js";

/**
 * Send a message to an open Monarch tab, dynamically injecting `monarchTokenSync.js`
 * if the tab was opened prior to extension install/reload.
 * Never resends non-idempotent GraphQL mutations when the message port closed mid-flight.
 */
export async function sendMonarchTabMessage(browserAPI, tabId, message) {
  const api = browserAPI || globalThis.browser || globalThis.chrome;
  const isMutation =
    message?.type === "MONARCH_GQL_PROXY" && isMutationOperation(message?.query);
  try {
    return await api.tabs.sendMessage(tabId, message);
  } catch (firstErr) {
    const msg = String(firstErr?.message || firstErr || "");
    const receiverNotLoaded = /receiving end does not exist|could not establish connection/i.test(msg);
    const portClosed = /message port closed/i.test(msg);
    if (!receiverNotLoaded && !(portClosed && !isMutation)) throw firstErr;
    if (api?.scripting?.executeScript) {
      await api.scripting.executeScript({
        target: { tabId },
        files: [TOKEN_SYNC_SCRIPT],
      });
    } else if (api?.tabs?.executeScript) {
      await api.tabs.executeScript(tabId, { file: TOKEN_SYNC_SCRIPT });
    } else {
      throw firstErr;
    }
    return await api.tabs.sendMessage(tabId, message);
  }
}

export function sortTabsByPreference(tabs, preferredTabId = null) {
  if (!Array.isArray(tabs) || tabs.length <= 1) return Array.isArray(tabs) ? tabs : [];
  return [...tabs].sort((a, b) => {
    const score = (t) => {
      if (!t) return -1;
      if (preferredTabId != null && t.id === preferredTabId) return 100;
      if (t.active && !t.discarded) return 50;
      if (!t.discarded) return 10;
      return 0;
    };
    return score(b) - score(a);
  });
}

function extractHttpDetail(responseBody) {
  if (!responseBody || typeof responseBody !== "string") return "";
  const trimmed = responseBody.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.detail === "string" && parsed.detail.trim()) return parsed.detail.trim();
    if (typeof parsed?.error === "string" && parsed.error.trim()) return parsed.error.trim();
  } catch (_) {}
  return trimmed.slice(0, 240);
}

/**
 * Construct a concise, structured Monarch HTTP Error (`401`/`403` auth/CSRF, `429` rate limit, or generic API error).
 */
export function buildMonarchHttpError(status, statusText = "", pinpointedLines = [], retryAfterHeader = null, responseBody = "") {
  if (status === 401 || status === 403) {
    const detail = extractHttpDetail(responseBody);
    if (/csrf failed|origin checking failed|does not match any trusted origins/i.test(detail)) {
      const err = new Error("Monarch blocked the request (CSRF origin check). Refresh the Monarch tab and retry.");
      err.status = status;
      err.code = "MONARCH_CSRF_ORIGIN_BLOCKED";
      err.detail = detail;
      return err;
    }
    if (/\bcsrf\b/i.test(detail)) {
      const err = new Error("Monarch CSRF check failed. Refresh the Monarch tab and retry.");
      err.status = status;
      err.code = "MONARCH_CSRF_FAILED";
      err.detail = detail;
      return err;
    }
    const err = new Error("Monarch sign-in needed.");
    err.status = status;
    err.code = "MONARCH_AUTH_FAILED";
    if (detail) err.detail = detail;
    return err;
  }
  if (status === 429) {
    const err = new Error("Monarch busy (429).");
    err.status = 429;
    err.code = "MONARCH_RATE_LIMIT";
    err.retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader, 5, 300);
    return err;
  }
  const detail = pinpointedLines.length > 0 ? ` — ${pinpointedLines.join(" | ")}` : "";
  const err = new Error(`Monarch API error: ${status} ${statusText || ""}${detail}`.trim());
  err.status = status;
  err.pinpointedLines = pinpointedLines;
  return err;
}

/**
 * Classify a Monarch error into `"auth"`, `"rate_limit"`, or `null`.
 * @param {unknown} err
 * @returns {{ kind: "auth" | "rate_limit" | null, retryAfterSeconds: number }}
 */
export function classifyMonarchError(err) {
  if (!err) return { kind: null, retryAfterSeconds: 0 };

  const status = typeof err === "object" && typeof err.status === "number" ? err.status : null;
  const code = typeof err === "object" && typeof err.code === "string" ? err.code : "";
  const rawMsg =
    typeof err === "string"
      ? err
      : String(err?.message || err?.error || "");

  const rawRetry =
    typeof err === "object" && Number.isFinite(Number(err.retryAfterSeconds))
      ? Number(err.retryAfterSeconds)
      : 0;
  const clampRetry = (n) => Math.min(300, Math.max(1, Math.ceil(n || 5)));

  if (
    status === 429 ||
    code === "MONARCH_RATE_LIMIT" ||
    /\b429\b|too many requests|rate[- ]?limit|monarch busy/i.test(rawMsg)
  ) {
    return { kind: "rate_limit", retryAfterSeconds: clampRetry(rawRetry || 5) };
  }

  if (
    status === 401 ||
    status === 403 ||
    code === "MONARCH_AUTH_FAILED" ||
    /could not authenticate with monarch|monarch sign-in|monarch auth|\b(401|403)\b|unauthorized|forbidden|csrf/i.test(rawMsg)
  ) {
    return { kind: "auth", retryAfterSeconds: 0 };
  }

  return { kind: null, retryAfterSeconds: 0 };
}

/**
 * Compute an exponential backoff recommendation (in seconds) for consecutive 429 rate-limit hits:
 * 15s -> 30s -> 60s -> 120s -> 300s (capped at 5m), respecting any larger server Retry-After value.
 */
export function computeRateLimitBackoffSeconds(consecutiveHits = 1, retryAfterSeconds = 0) {
  const hits = Math.max(1, Math.floor(Number(consecutiveHits) || 1));
  const expSeconds = Math.min(300, 15 * Math.pow(2, hits - 1));
  const serverSeconds = Number.isFinite(Number(retryAfterSeconds)) ? Math.ceil(Number(retryAfterSeconds)) : 0;
  return Math.min(300, Math.max(expSeconds, serverSeconds));
}

export function formatBackoffDuration(seconds) {
  const s = Math.max(1, Math.ceil(Number(seconds) || 15));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

/**
 * Build short, plain user-facing status text and one-click button label.
 */
export function formatMonarchRecoveryBanner({
  kind,
  context = "idle",
  completedCount = 0,
  consecutiveHits = 1,
  retryAfterSeconds = 0,
} = {}) {
  const n = Math.max(0, Number(completedCount) || 0);
  let prefix = "";
  if (n > 0) {
    if (context === "apply") prefix = `Applied ${n}. `;
    else if (context === "undo") prefix = `Reverted ${n}. `;
  }

  if (kind === "rate_limit") {
    const waitSec = computeRateLimitBackoffSeconds(consecutiveHits, retryAfterSeconds);
    return {
      message: `${prefix}Monarch busy (429). Wait ~${formatBackoffDuration(waitSec)} before refreshing.`,
      actionLabel: "Retry",
      waitSeconds: waitSec,
    };
  }

  const actionByContext = {
    apply: "Reconnect & retry",
    scan: "Reconnect & scan",
    undo: "Reconnect & undo",
    idle: "Connect Monarch",
  };

  return {
    message: `${prefix}Monarch sign-in needed.`,
    actionLabel: actionByContext[context] || "Connect Monarch",
  };
}

function isMonarchLoginUrl(url) {
  if (typeof url !== "string" || !url) return false;
  return /\/(login|signin|sign-in|auth)\b/i.test(url);
}

async function waitForTabComplete(browserAPI, tabId, timeoutMs = 7500) {
  if (!browserAPI?.tabs?.get || tabId == null) return null;
  const deadline = Date.now() + timeoutMs;
  let lastTab = null;
  while (Date.now() < deadline) {
    try {
      lastTab = await browserAPI.tabs.get(tabId);
      if (lastTab?.status === "complete") {
        return lastTab;
      }
    } catch (e) {
      logDiag("monarchRecovery.waitTab", e);
      return lastTab;
    }
    await sleepMs(200);
  }
  return lastTab;
}

async function injectMonarchSyncScript(browserAPI, tabId) {
  if (tabId == null) return;
  try {
    if (browserAPI?.scripting?.executeScript) {
      await browserAPI.scripting.executeScript({
        target: { tabId },
        files: [TOKEN_SYNC_SCRIPT],
      });
    } else if (browserAPI?.tabs?.executeScript) {
      await browserAPI.tabs.executeScript(tabId, { file: TOKEN_SYNC_SCRIPT });
    }
  } catch (e) {
    logDiag("monarchRecovery.inject", e);
  }
}

async function focusTab(browserAPI, tab) {
  if (!tab?.id || !browserAPI?.tabs?.update) return;
  try {
    await browserAPI.tabs.update(tab.id, { active: true });
    if (tab.windowId != null && browserAPI.windows?.update) {
      await browserAPI.windows.update(tab.windowId, { focused: true }).catch(e => logDiag("monarchRecovery.focusWin", e));
    }
  } catch (e) {
    logDiag("monarchRecovery.focusTab", e);
  }
}

async function verifyMonarchLiveSession(monarchClient) {
  await monarchClient.autoDetectToken();
  const cats = await monarchClient.loadCategoriesList();
  return Array.isArray(cats) && cats.length > 0;
}

/**
 * Attempt a one-click background Monarch session recovery.
 */
export async function reconnectMonarchSession({ browserAPI, monarchClient, timeoutMs = 7500 } = {}) {
  const api = browserAPI || globalThis.browser || globalThis.chrome;
  if (!monarchClient) {
    return { reconnected: false, focusedLoginTab: false, tempTabId: null };
  }

  await monarchClient.setToken(null);
  try {
    await api?.storage?.local?.remove?.("monarch_token");
  } catch (e) {
    logDiag("monarchRecovery.clearToken", e);
  }

  let tabs = [];
  try {
    if (api?.tabs?.query) {
      tabs = (await api.tabs.query({ url: MONARCH_TAB_PATTERNS })) || [];
    }
  } catch (e) {
    logDiag("monarchRecovery.queryTabs", e);
    tabs = [];
  }

  // Path A: Existing open Monarch tab(s)
  if (tabs.length > 0) {
    const primaryTab = tabs.find(t => t?.id != null && !isMonarchLoginUrl(t.url)) || tabs[0];
    if (primaryTab?.id != null) {
      if (!isMonarchLoginUrl(primaryTab.url)) {
        await injectMonarchSyncScript(api, primaryTab.id);
        try {
          if (await verifyMonarchLiveSession(monarchClient)) {
            return { reconnected: true, focusedLoginTab: false, tempTabId: null };
          }
        } catch (e) {
          logDiag("monarchRecovery.fastVerify", e);
        }
      }

      if (api?.tabs?.reload) {
        try {
          await api.tabs.reload(primaryTab.id);
          await sleepMs(250);
          const loadedTab = await waitForTabComplete(api, primaryTab.id, timeoutMs);
          if (!isMonarchLoginUrl(loadedTab?.url)) {
            await injectMonarchSyncScript(api, primaryTab.id);
            await sleepMs(150);
            try {
              if (await verifyMonarchLiveSession(monarchClient)) {
                return { reconnected: true, focusedLoginTab: false, tempTabId: null };
              }
            } catch (e) {
              logDiag("monarchRecovery.reloadVerify", e);
            }
          }
        } catch (e) {
          logDiag("monarchRecovery.reload", e);
        }
      }

      await focusTab(api, primaryTab);
      return { reconnected: false, focusedLoginTab: true, tempTabId: null, tabId: primaryTab.id };
    }
  }

  // Path B: No Monarch tab open — try a silent background tab first
  if (api?.tabs?.create) {
    let created = null;
    try {
      created = await api.tabs.create({ url: MONARCH_DASHBOARD_URL, active: false });
    } catch (e) {
      logDiag("monarchRecovery.createTab", e);
      created = null;
    }

    if (created?.id != null) {
      const loadedTab = await waitForTabComplete(api, created.id, timeoutMs);
      let shouldFocusLogin = isMonarchLoginUrl(loadedTab?.url);
      if (!shouldFocusLogin) {
        await injectMonarchSyncScript(api, created.id);
        await sleepMs(150);
        try {
          if (await verifyMonarchLiveSession(monarchClient)) {
            return { reconnected: true, focusedLoginTab: false, tempTabId: created.id };
          }
          shouldFocusLogin = true;
        } catch (e) {
          logDiag("monarchRecovery.bgTabVerify", e);
          if (e?.status === 401 || e?.status === 403 || e?.code === "MONARCH_AUTH_FAILED") {
            shouldFocusLogin = true;
          } else {
            // Do not steal window/tab focus on transient 5xx / offline / rate-limit errors
            try { await api.tabs?.remove?.(created.id); } catch (_) {}
            return { reconnected: false, focusedLoginTab: false, tempTabId: null, transientError: true };
          }
        }
      }

      await focusTab(api, loadedTab || created);
      return { reconnected: false, focusedLoginTab: true, tempTabId: null, tabId: created.id };
    }
  }

  try {
    if (await verifyMonarchLiveSession(monarchClient)) {
      return { reconnected: true, focusedLoginTab: false, tempTabId: null };
    }
  } catch (e) {
    logDiag("monarchRecovery.fallbackVerify", e);
  }

  globalThis.open?.(MONARCH_DASHBOARD_URL, "_blank", "noopener,noreferrer");
  return { reconnected: false, focusedLoginTab: true, tempTabId: null };
}

/**
 * Create a DOM controller for the popup status row and one-click Monarch recovery button.
 */
export function createStatusBannerController({
  browserAPI,
  monarchClient,
  statusRowEl,
  statusMessageEl,
  statusActionBtn,
  monarchStatusEl,
  setStatusPill,
  onEnsureMetadata,
  onRecheckSessions,
  sleepFn = sleepMs,
  nowFn = Date.now,
}) {
  let activeRecoveryGen = 0;
  let activeRecoveryContext = null;
  let consecutiveRateLimits = 0;

  function clearAction() {
    activeRecoveryGen += 1;
    activeRecoveryContext = null;
    if (statusActionBtn) {
      statusActionBtn.hidden = true;
      statusActionBtn.disabled = false;
      statusActionBtn.onclick = null;
      statusActionBtn.textContent = "";
    }
    statusRowEl?.classList.remove("has-alert");
  }

  function setBanner(text) {
    consecutiveRateLimits = 0;
    clearAction();
    if (statusMessageEl) {
      statusMessageEl.textContent = text;
    }
  }

  function markMonarchAuthed() {
    consecutiveRateLimits = 0;
    if (
      statusRowEl?.classList.contains("has-alert") &&
      /Monarch sign-in|Sign in on Monarch/i.test(statusMessageEl?.textContent || "")
    ) {
      if (activeRecoveryContext === "idle") {
        setBanner("Monarch connected.");
      } else if (statusMessageEl) {
        statusMessageEl.textContent = "Monarch connected.";
      }
    }
  }

  function showRecovery({
    err = null,
    kind = null,
    context = "idle",
    completedCount = 0,
    retryFn = null,
  } = {}) {
    const classified = kind ? { kind, retryAfterSeconds: 5 } : classifyMonarchError(err);
    if (!classified.kind) return false;

    const myGen = ++activeRecoveryGen;
    activeRecoveryContext = context;
    if (classified.kind === "rate_limit") {
      consecutiveRateLimits += 1;
    } else {
      consecutiveRateLimits = 0;
    }
    const { message, actionLabel, waitSeconds } = formatMonarchRecoveryBanner({
      kind: classified.kind,
      context,
      completedCount,
      consecutiveHits: consecutiveRateLimits,
      retryAfterSeconds: classified.retryAfterSeconds,
    });

    if (statusMessageEl) {
      statusMessageEl.textContent = message;
    }
    statusRowEl?.classList.add("has-alert");

    if (classified.kind === "auth" && monarchStatusEl) {
      setStatusPill(monarchStatusEl, "Monarch", "dot-alert");
      monarchStatusEl.title = "Monarch sign-in needed — click for auth & debug";
    }

    if (!statusActionBtn) return true;
    statusActionBtn.textContent = actionLabel;
    statusActionBtn.disabled = false;
    statusActionBtn.hidden = false;

    if (classified.kind === "rate_limit") {
      const cooldownUntil = nowFn() + (waitSeconds || classified.retryAfterSeconds || 15) * 1000;
      statusActionBtn.onclick = async () => {
        if (myGen !== activeRecoveryGen) return;
        statusActionBtn.disabled = true;
        while (nowFn() < cooldownUntil) {
          if (myGen !== activeRecoveryGen) return;
          const secs = Math.max(1, Math.ceil((cooldownUntil - nowFn()) / 1000));
          statusActionBtn.textContent = `Waiting ${formatBackoffDuration(secs)}…`;
          await sleepFn(Math.min(1000, cooldownUntil - nowFn()));
        }
        if (myGen !== activeRecoveryGen) return;
        clearAction();
        if (typeof retryFn === "function") {
          await retryFn({ paced: true });
        }
      };
      return true;
    }

    statusActionBtn.onclick = async () => {
      if (myGen !== activeRecoveryGen) return;
      statusActionBtn.disabled = true;
      statusActionBtn.textContent = "Reconnecting…";

      const res = await reconnectMonarchSession({ browserAPI, monarchClient });
      if (myGen !== activeRecoveryGen) {
        if (res.tempTabId != null) {
          browserAPI?.tabs?.remove?.(res.tempTabId)?.catch?.(e => logDiag("monarchRecovery.rmTemp", e));
        }
        return;
      }

      if (res.reconnected) {
        if (monarchStatusEl) {
          setStatusPill(monarchStatusEl, "Monarch", "dot-ready");
          monarchStatusEl.title = "Monarch connected — click for auth & debug";
        }
        clearAction();
        try {
          await onEnsureMetadata?.();
          if (typeof retryFn === "function" && context !== "idle") {
            await retryFn({ paced: false });
          } else {
            setBanner("Monarch connected.");
            await onRecheckSessions?.();
          }
        } finally {
          if (res.tempTabId != null) {
            try {
              await browserAPI?.tabs?.remove?.(res.tempTabId);
            } catch (e) {
              logDiag("monarchRecovery.cleanupTab", e);
            }
          }
        }
        return;
      }

      if (statusMessageEl) {
        statusMessageEl.textContent = "Sign in on Monarch tab, then click Retry.";
      }
      statusActionBtn.disabled = false;
      statusActionBtn.textContent = "Retry";

      const docRef = globalThis.document;
      const onReturnToTab = async () => {
        if (docRef && docRef.visibilityState === "hidden") return;
        globalThis.removeEventListener?.("focus", onReturnToTab);
        docRef?.removeEventListener?.("visibilitychange", onReturnToTab);
        if (myGen !== activeRecoveryGen) return;
        await onRecheckSessions?.();
      };
      globalThis.addEventListener?.("focus", onReturnToTab);
      docRef?.addEventListener?.("visibilitychange", onReturnToTab);
    };

    return true;
  }

  return { clearAction, setBanner, showRecovery, markMonarchAuthed };
}
