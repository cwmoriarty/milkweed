/**
 * Monarch Money GraphQL Client for Browser Extension.
 */

import { Transaction } from "../engine/models.js";
import { logDiag, throwIfAborted, fetchWithTimeout } from "../utils/diag.js";
import {
  ALL_TRANSACTIONS_QUERY,
  UPDATE_TRANSACTION_MUTATION,
  SET_TRANSACTION_TAGS_MUTATION,
  CREATE_TAG_MUTATION,
  UPDATE_TRANSACTION_SPLIT_MUTATION,
  GET_CATEGORIES_QUERY, GET_CATEGORIES_MINIMAL_QUERY, GET_TAGS_QUERY,
  ALL_TRANSACTIONS_MINIMAL_QUERY,
  INTROSPECT_SCHEMA_QUERY,
  OFFICIAL_RETAIL_ORDERS_QUERY,
} from "./monarchQueries.js";
import {
  computeOfficialRetailOrdersMaxPages,
  isOfficialRetailOrderUnmatched,
  normalizeOfficialRetailOrder,
  readReconciledOrdersLedger,
  syncReconciledLedgerFromMonarchTransactions,
} from "../engine/officialRetailSync.js";
import {
  extractOperationName,
  isMutationOperation,
  formatLocalIsoDate,
  parseRetryAfterSeconds,
  pinpointGraphQLErrors,
  isTransientHttpStatus,
  formatCompactCount,
  resolveMonarchTransactionCap,
  computeMinimalSearchRoots,
  matchesRetailMerchantPattern,
  resolveMonarchCategoryFromMap,
  parseMonarchJsonText,
  detectMonarchSessionCookie,
  openSilentMonarchProxyTab,
  inspectMonarchCookiesForToken,
  fetchMonarchCsrfCookie,
  extractLiveSchemaSummary,
  mergeReceiptNoteWithExisting,
  throwIfMutationErrors,
  buildDynamicTransactionsSpec, findCoveringMonarchWindow,
} from "./monarchUtils.js";
import { sendMonarchTabMessage, buildMonarchHttpError, sortTabsByPreference } from "../utils/monarchRecovery.js";
import { sharedMonarchPacer, createShortLivedTxWindowCache } from "../utils/monarchRequestQueue.js";
import { MONARCH_TX_CACHE_TTL_MS, getScanCacheEntry, setScanCacheEntry, listScanCacheEntriesByPrefix, deleteScanCacheByPrefix, formatCacheAge } from "../utils/scanCache.js";

const GRAPHQL_URL = "https://api.monarch.com/graphql";
const MAX_TRANSACTIONS_TO_SCAN = 2000;
const AUTH_CACHE_TTL_MS = 30_000;
const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;

let sharedMutationEpoch = 0;

export function bumpSharedMonarchMutationEpoch() {
  sharedMutationEpoch += 1;
  return sharedMutationEpoch;
}

export class MonarchClient {
  constructor(token = null, { preferredTabId = null } = {}) {
    this.token = token;
    this.preferredTabId = preferredTabId ?? null;
    this.categoryCache = new Map();
    this.tagCache = new Map();
    this._categoriesList = null;
    this._categoriesLoadedAt = 0;
    this._tagsList = null;
    this._tagsLoadedAt = 0;
    this._tagsLoaded = false;
    this._authProbedAt = 0;
    this._tokenFromHttpOnlyCookie = false;
    this._csrfCache = null;
    this._csrfCachedAt = 0;
    this._mutationEpoch = sharedMutationEpoch;
    this._autoProxyTabId = null; this._autoProxyTabPromise = null; this._autoProxyCloseTimer = null;
    this._workingTxVariant = null;
    this._cachedDynamicTxSpec = null;
    this._pacer = sharedMonarchPacer;
    this._txWindowCache = createShortLivedTxWindowCache(90_000);
    this.lastReconciledOrders = null;
  }

  _clearMetadataCaches() {
    this.categoryCache.clear();
    this.tagCache.clear();
    this._categoriesList = null;
    this._categoriesLoadedAt = 0;
    this._tagsList = null;
    this._tagsLoadedAt = 0;
    this._tagsLoaded = false;
  }

  async cleanupAutoProxyTab() {
    if (this._autoProxyCloseTimer) {
      clearTimeout(this._autoProxyCloseTimer);
      this._autoProxyCloseTimer = null;
    }
    const tabId = this._autoProxyTabId;
    this._autoProxyTabId = null;
    if (!tabId) return;
    const browserAPI = globalThis.browser || globalThis.chrome;
    try { await browserAPI?.tabs?.remove?.(tabId); } catch (e) { logDiag("monarchClient.cleanupAutoProxyTab", e); }
  }

  async setToken(token) {
    this.token = token;
    this._authProbedAt = 0;
    this._tokenFromHttpOnlyCookie = false;
    this._csrfCache = null;
    this._csrfCachedAt = 0;
    this._txWindowCache.clear(); this.lastReconciledOrders = null; this._clearMetadataCaches();
  }

  /**
   * Auto-detect Monarch session token from storage, open app.monarchmoney.com tabs
   * (localStorage persist:root), or active browser cookies.
   */
  async getCsrfToken(preferredDomain = "monarch.com") {
    if (this._csrfCachedAt && Date.now() - this._csrfCachedAt < AUTH_CACHE_TTL_MS) {
      return this._csrfCache;
    }
    const browserAPI = globalThis.browser || globalThis.chrome;
    this._csrfCache = await fetchMonarchCsrfCookie(browserAPI, preferredDomain, (e) => logDiag("monarchClient:57", e));
    this._csrfCachedAt = Date.now();
    return this._csrfCache;
  }

  async autoDetectToken() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const csrfValue = await this.getCsrfToken();

    // Purge any previously poisoned csrftoken saved as monarch_token
    if (this.token && csrfValue && this.token === csrfValue) {
      this.token = null;
      await browserAPI?.storage?.local?.remove?.("monarch_token").catch?.(() => {});
    }
    if (this.token) return this.token;

    const diag = {
      checkedAt: new Date().toISOString(),
      storedTokenFound: false,
      purgedPoisonedCsrf: false,
      hasCsrfCookie: Boolean(csrfValue),
      tabsFound: 0,
      tabMessageResults: [],
      cookiesSeen: [],
    };

    // 1. Check token synced into local extension storage by monarchTokenSync.js content script
    try {
      const stored = await browserAPI?.storage?.local?.get("monarch_token");
      const raw = typeof stored?.monarch_token === "string" ? stored.monarch_token.trim() : "";
      if (raw && csrfValue && raw === csrfValue) {
        diag.purgedPoisonedCsrf = true;
        await browserAPI?.storage?.local?.remove?.("monarch_token").catch?.(() => {});
      } else if (raw.length > 15) {
        diag.storedTokenFound = true;
        this.token = raw;
        await browserAPI?.storage?.local?.set({ monarch_client_diag: diag }).catch?.(() => {});
        return this.token;
      }
    } catch (e) { logDiag("monarchClient:96", e); }

    // 2. Query any open app.monarch.com / app.monarchmoney.com tab directly via content script message
    try {
      if (browserAPI?.tabs?.query && browserAPI?.tabs?.sendMessage) {
        const tabs = await browserAPI.tabs.query({
          url: ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"],
        });
        diag.tabsFound = (tabs || []).length;
        for (const tab of tabs || []) {
          if (!tab?.id) continue;
          try {
            const res = await sendMonarchTabMessage(browserAPI, tab.id, { type: "READ_MONARCH_TOKEN" });
            diag.tabMessageResults.push({ tabId: tab.id, ok: true, hasToken: Boolean(res?.token) });
            if (typeof res?.token === "string" && res.token.trim().length > 15) {
              this.token = res.token.trim();
              await browserAPI.storage?.local?.set({ monarch_token: this.token, monarch_client_diag: diag }).catch?.(() => {});
              return this.token;
            }
          } catch (e) {
            diag.tabMessageResults.push({ tabId: tab.id, ok: false, err: e?.message || String(e) });
          }
        }
      }
    } catch (e) {
      diag.tabMessageResults.push({ ok: false, err: e?.message || String(e) });
    }

    // 3. Fallback: inspect monarch.com / monarchmoney.com session cookies (NEVER treat csrftoken as auth token!)
    const cookieToken = await inspectMonarchCookiesForToken(browserAPI, diag);
    if (cookieToken) {
      this.token = cookieToken.value;
      this._tokenFromHttpOnlyCookie = cookieToken.httpOnly;
      const toStore = cookieToken.httpOnly ? { monarch_client_diag: diag } : { monarch_token: cookieToken.value, monarch_client_diag: diag };
      await browserAPI.storage?.local?.set(toStore).catch?.(() => {});
      return this.token;
    }

    await browserAPI?.storage?.local?.set({ monarch_client_diag: diag }).catch?.(() => {});
    return null;
  }

  _retryDelayMs(status, attemptIdx, retryAfterHeader = null) {
    const jitter = (ms) => Math.round(ms * (0.75 + Math.random() * 0.5));
    if (status === 429) {
      if (retryAfterHeader != null && retryAfterHeader !== "") {
        return Math.min(60_000, Math.max(1000, parseRetryAfterSeconds(retryAfterHeader, 2, 60) * 1000));
      }
      return jitter([1200, 2800, 5500][Math.min(attemptIdx, 2)]);
    }
    return jitter([250, 600][Math.min(attemptIdx, 1)]);
  }

  _sendTabMessageWithTimeout(browserAPI, tabId, message, signal = null, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
        return;
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener?.("abort", onAbort);
        fn(val);
      };
      const onAbort = () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        done(reject, err);
      };
      const timer = setTimeout(() => {
        const err = new Error("Monarch tab proxy timed out");
        err.name = "TimeoutError";
        done(reject, err);
      }, timeoutMs);
      if (signal) signal.addEventListener?.("abort", onAbort, { once: true });
      Promise.resolve(sendMonarchTabMessage(browserAPI, tabId, message)).then(
        res => done(resolve, res),
        err => done(reject, err)
      );
    });
  }

  async _gqlViaMonarchTab(query, variables = {}, authHeader = null, operationName = null, signal = null, csrfToken = null) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const resolvedOp = operationName || extractOperationName(query);
    const isMutation = isMutationOperation(query);
    const proxyLog = { tabsFound: 0, attempts: [] };
    if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) {
      return { res: null, proxyLog: { ...proxyLog, err: "tabs API unavailable" } };
    }
    try {
      const rawTabs = await browserAPI.tabs.query({
        url: ["https://app.monarch.com/*", "https://app.monarchmoney.com/*"],
      });
      const tabs = sortTabsByPreference(rawTabs, this.preferredTabId);
      if (this._autoProxyTabId && !tabs.some((t) => t?.id === this._autoProxyTabId)) {
        tabs.push({ id: this._autoProxyTabId, url: "https://app.monarch.com/dashboard" });
      }
      proxyLog.tabsFound = tabs.length;
      const maxAttempts = isMutation ? 2 : 4;
      let lastAuthFailureRes = null;
      for (const tab of tabs) {
        if (!tab?.id) continue;
        for (let attemptIdx = 0; attemptIdx < maxAttempts; attemptIdx++) {
          throwIfAborted(signal);
          try {
            const res = await this._pacer.schedule(
              () => this._sendTabMessageWithTimeout(
                browserAPI,
                tab.id,
                { type: "MONARCH_GQL_PROXY", operationName: resolvedOp, query, variables, authHeader, csrfToken },
                signal
              ),
              { signal }
            );
            proxyLog.attempts.push({ tabId: tab.id, try: attemptIdx + 1, gotResponse: Boolean(res), status: res?.status ?? null, statusText: res?.statusText ?? null, origin: res?.origin ?? null, hadCsrf: res?.hadCsrf ?? null });
            if (res && typeof res.status === "number") {
              if (res.status === 429) this._pacer.noteRateLimitRetryAfter(res.retryAfter);
              const canRetry = isMutation ? res.status === 429 : isTransientHttpStatus(res.status);
              const limitForStatus = res.status === 429 ? maxAttempts : (isMutation ? 1 : 3);
              if (canRetry && attemptIdx < limitForStatus - 1) {
                await this._pacer.sleepWithSignal(this._retryDelayMs(res.status, attemptIdx, res.retryAfter), signal);
                continue;
              }
              if ((res.status === 401 || res.status === 403) && tabs.length > 1) {
                lastAuthFailureRes = res;
                break; // Try next open Monarch tab before failing
              }
              if (res.status > 0) return { res, proxyLog };
            }
            if (isMutation && res && res.status === 0 && !/timed out/i.test(String(res.statusText || ""))) break;
            if (isMutation) return { res: res || null, proxyLog };
            break;
          } catch (err) {
            if (err?.name === "AbortError") throw err;
            const errMsg = err?.message || String(err);
            proxyLog.attempts.push({ tabId: tab.id, try: attemptIdx + 1, err: errMsg });
            if (isMutation && !/receiving end does not exist|could not establish connection|no tab with id/i.test(errMsg)) {
              return { res: null, proxyLog };
            }
            break;
          }
        }
      }
      if (lastAuthFailureRes) return { res: lastAuthFailureRes, proxyLog };
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      proxyLog.err = err?.message || String(err);
    }
    return { res: null, proxyLog };
  }

  async _gql(query, variables = {}, { signal = null } = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const activeSignal = signal || null;
    const operationName = extractOperationName(query);
    const isMutation = isMutationOperation(query);
    if ((!this.token || this._tokenFromHttpOnlyCookie) && (!this._authProbedAt || Date.now() - this._authProbedAt >= AUTH_CACHE_TTL_MS)) {
      if (this._tokenFromHttpOnlyCookie) this.token = null;
      await this.autoDetectToken();
      this._authProbedAt = Date.now();
    }
    const csrfToken = await this.getCsrfToken("monarch.com");

    const saveGqlDiag = (fields) =>
      browserAPI?.storage?.local
        ?.set({
          monarch_gql_diag: {
            at: new Date().toISOString(),
            url: GRAPHQL_URL,
            operation: operationName || "unknown",
            hadToken: Boolean(this.token),
            hasCsrf: Boolean(csrfToken),
            proxyLog: lastProxyLog,
            ...fields,
          },
        })
        ?.catch?.(() => {});

    const unwrapTabProxyRes = async (tabRes, schemeLabel = "TabSameSiteProxy") => {
      const pinpointedLines = pinpointGraphQLErrors(query, tabRes.text);
      if (tabRes.ok) {
        const parsed = parseMonarchJsonText(tabRes.text, operationName);
        if (parsed.errors && parsed.errors.length > 0) {
          await saveGqlDiag({ schemeTried: schemeLabel, status: tabRes.status, pinpointedLines });
          const detail = pinpointedLines[0] || parsed.errors[0].message;
          const err = new Error(`GraphQL Error (${operationName || "query"}): ${detail}`);
          err.status = tabRes.status;
          err.pinpointedLines = pinpointedLines;
          throw err;
        }
        return parsed.data;
      }
      if (tabRes.status === 401 || tabRes.status === 403) this._clearMetadataCaches();
      await saveGqlDiag({ schemeTried: schemeLabel, status: tabRes.status, pinpointedLines });
      throw buildMonarchHttpError(tabRes.status, tabRes.statusText, pinpointedLines, tabRes.retryAfter, tabRes.text || "");
    };

    // If no explicit API token exists (e.g. Sign in with Apple / HttpOnly SameSite=Lax session_id),
    // proxy directly through an open app.monarch.com tab so same-site Origin + cookies are sent.
    let lastProxyLog = null;
    if (!this.token) {
      const { res: tabRes, proxyLog } = await this._gqlViaMonarchTab(query, variables, null, operationName, activeSignal, csrfToken);
      lastProxyLog = proxyLog;
      if (tabRes) {
        return unwrapTabProxyRes(tabRes);
      }
    }

    const doFetch = async (authHeader, activeCsrf = csrfToken) => {
      const headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Client-Platform": "web",
      };
      if (authHeader) headers["Authorization"] = authHeader;
      if (activeCsrf) headers["X-CSRFToken"] = activeCsrf;
      const payload = operationName ? { query, variables, operationName } : { query, variables };

      const maxAttempts = isMutation ? 2 : 4;
      let lastResp = null;
      for (let i = 0; i < maxAttempts; i++) {
        throwIfAborted(activeSignal);
        lastResp = await this._pacer.schedule(
          () => fetchWithTimeout(GRAPHQL_URL, { method: "POST", credentials: "include", headers, body: JSON.stringify(payload), signal: activeSignal || undefined }, 25_000),
          { signal: activeSignal }
        );
        if (lastResp.status === 429) this._pacer.noteRateLimitRetryAfter(lastResp.headers?.get?.("retry-after"));
        const canRetry = isMutation ? lastResp.status === 429 : isTransientHttpStatus(lastResp.status);
        const limitForStatus = lastResp.status === 429 ? maxAttempts : (isMutation ? 1 : 3);
        if (!canRetry || i >= limitForStatus - 1) return lastResp;
        const retryAfter = lastResp.headers?.get?.("retry-after") || null;
        await this._pacer.sleepWithSignal(this._retryDelayMs(lastResp.status, i, retryAfter), activeSignal);
      }
      return lastResp;
    };

    let schemeTried = this.token ? "Token" : "Cookie+CSRF";
    let resp = await doFetch(this.token ? `Token ${this.token}` : null, csrfToken);
    if (resp.status === 401 && this.token && this.token.startsWith("eyJ")) {
      schemeTried = "Bearer";
      resp = await doFetch(`Bearer ${this.token}`, csrfToken);
    }

    // If a stale/invalid token failed with 401/403, clear it, refresh CSRF, and try same-site tab proxy
    if ((resp.status === 401 || resp.status === 403) && this.token) {
      this.token = null;
      this._tokenFromHttpOnlyCookie = false;
      this._authProbedAt = 0;
      this._csrfCachedAt = 0;
      await browserAPI?.storage?.local?.remove?.("monarch_token").catch?.(() => {});
      const freshCsrf = await this.getCsrfToken("monarch.com");
      const { res: tabRes, proxyLog } = await this._gqlViaMonarchTab(query, variables, null, operationName, activeSignal, freshCsrf);
      lastProxyLog = proxyLog;
      if (tabRes?.ok) {
        return unwrapTabProxyRes(tabRes, "TabSameSiteProxy-Recovery");
      }
      if (tabRes && tabRes.status > 0 && tabRes.status !== 401 && tabRes.status !== 403) {
        const pinpointedLines = pinpointGraphQLErrors(query, tabRes.text);
        throw buildMonarchHttpError(tabRes.status, tabRes.statusText, pinpointedLines, tabRes.retryAfter, tabRes.text || "");
      }
      schemeTried = "Cookie+CSRF-Fallback";
      resp = await doFetch(null, freshCsrf);
    }

    // When 0 Monarch tabs are open and Monarch rejects extension Origin with 401/403 CSRF despite
    // an active HttpOnly session_id cookie, route through a silent auto-closed Monarch tab.
    if ((resp.status === 401 || resp.status === 403) && (!lastProxyLog || lastProxyLog.tabsFound === 0)) {
      const hasSessionCookie = await detectMonarchSessionCookie(browserAPI);
      if (hasSessionCookie) {
        if (!this._autoProxyTabId) {
          this._autoProxyTabPromise ||= openSilentMonarchProxyTab(browserAPI, activeSignal).finally(() => { this._autoProxyTabPromise = null; });
          this._autoProxyTabId = await this._autoProxyTabPromise;
        }
        if (this._autoProxyTabId) {
          if (this._autoProxyCloseTimer) clearTimeout(this._autoProxyCloseTimer);
          this._autoProxyCloseTimer = setTimeout(() => { this.cleanupAutoProxyTab(); }, 30_000);
          const freshCsrf = await this.getCsrfToken("monarch.com");
          const { res: autoTabRes, proxyLog } = await this._gqlViaMonarchTab(query, variables, null, operationName, activeSignal, freshCsrf);
          lastProxyLog = proxyLog;
          if (autoTabRes) {
            return unwrapTabProxyRes(autoTabRes, "AutoTabSameSiteProxy");
          }
        }
      }
    }

    if (resp.status === 401 || resp.status === 403) {
      this._clearMetadataCaches();
      let bodyText = "";
      try { bodyText = await resp.clone().text(); } catch (e) { logDiag("monarchClient.authErrBody", e); }
      await saveGqlDiag({ schemeTried, status: resp.status });
      throw buildMonarchHttpError(resp.status, resp.statusText, [], null, bodyText);
    }

    if (!resp.ok) {
      let bodyText = "";
      try { bodyText = await resp.clone().text(); } catch (e) { logDiag("monarchClient:369", e); }
      const pinpointedLines = pinpointGraphQLErrors(query, bodyText);
      await saveGqlDiag({ schemeTried, status: resp.status, pinpointedLines });
      throw buildMonarchHttpError(
        resp.status,
        resp.statusText,
        pinpointedLines,
        resp.headers?.get?.("retry-after") || null
      );
    }

    const data = typeof resp.text === "function"
      ? parseMonarchJsonText(await resp.text(), operationName)
      : await resp.json();
    if (data.errors && data.errors.length > 0) {
      const rawJson = JSON.stringify(data);
      const pinpointedLines = pinpointGraphQLErrors(query, rawJson);
      throw new Error(`GraphQL Error: ${pinpointedLines[0] || data.errors[0].message}`);
    }
    return data.data;
  }

  async _introspectLiveSchema(signal = null) {
    try {
      const data = await this._gql(INTROSPECT_SCHEMA_QUERY, {}, { signal });
      return extractLiveSchemaSummary(data);
    } catch (err) {
      return { ok: false, err: err?.message || String(err) };
    }
  }

  _buildDynamicTransactionsSpec(schema) {
    return buildDynamicTransactionsSpec(schema);
  }

  async _fetchTransactionsPageWithRetry({ startDate, endDate, limit, offset, search = "", signal = null }) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const cleanSearch = String(search || "");
    const variants = [
      {
        name: "GetRetailTransactions",
        query: ALL_TRANSACTIONS_QUERY,
        variables: {
          offset,
          limit,
          orderBy: "date",
          filters: {
            search: cleanSearch,
            categories: [],
            accounts: [],
            tags: [],
            startDate,
            endDate,
          },
        },
      },
      {
        name: "GetRetailTransactionsMinimal",
        query: ALL_TRANSACTIONS_MINIMAL_QUERY,
        variables: {
          offset,
          limit,
          filters: {
            ...(cleanSearch ? { search: cleanSearch } : {}),
            startDate,
            endDate,
          },
        },
      },
    ];

    if (this._cachedDynamicTxSpec) {
      variants.push({
        name: "GetTransactionsDynamic",
        query: this._cachedDynamicTxSpec.query,
        variables: this._cachedDynamicTxSpec.buildVariables({ startDate, endDate, limit, offset, search: cleanSearch }),
      });
    }

    // If a variant already succeeded earlier in this session, run it first!
    if (this._workingTxVariant) {
      variants.sort((a, b) => (a.name === this._workingTxVariant ? -1 : b.name === this._workingTxVariant ? 1 : 0));
    }

    const retryHistory = [];
    let lastError = null;

    for (const variant of variants) {
      try {
        const data = await this._gql(variant.query, variant.variables, { signal });
        this._workingTxVariant = variant.name;
        return data;
      } catch (err) {
        lastError = err;
        retryHistory.push({
          variant: variant.name,
          status: err?.status ?? null,
          error: err?.message || String(err),
          pinpointedLines: err?.pinpointedLines || [],
        });
        // Do not retry schema variants on cancel, timeout, auth failure, rate limit, or server 5xx
        if (
          err?.name === "AbortError" ||
          err?.name === "TimeoutError" ||
          err?.status === 401 ||
          err?.status === 403 ||
          err?.status === 429 ||
          (typeof err?.status === "number" && err.status >= 500) ||
          /Could not authenticate|Monarch sign-in needed/i.test(err?.message || "")
        ) {
          throw err;
        }
      }
    }

    // Final self-healing step: introspect Monarch's live GraphQL schema & retry with dynamically generated query
    const liveSchemaDiag = await this._introspectLiveSchema(signal);
    const dynSpec = this._buildDynamicTransactionsSpec(liveSchemaDiag);
    if (dynSpec) {
      try {
        const dynVars = dynSpec.buildVariables({ startDate, endDate, limit, offset, search: cleanSearch });
        const data = await this._gql(dynSpec.query, dynVars, { signal });
        this._cachedDynamicTxSpec = dynSpec;
        this._workingTxVariant = "GetTransactionsDynamic";
        return data;
      } catch (dynErr) {
        lastError = dynErr;
        retryHistory.push({
          variant: "GetTransactionsDynamic",
          status: dynErr?.status ?? null,
          error: dynErr?.message || String(dynErr),
          pinpointedLines: dynErr?.pinpointedLines || [],
        });
      }
    }

    // Persist comprehensive retry & schema diagnostics so the Debug screen shows everything
    try {
      const existing = await browserAPI?.storage?.local?.get("monarch_gql_diag");
      await browserAPI?.storage?.local?.set({
        monarch_gql_diag: {
          ...(existing?.monarch_gql_diag || {}),
          at: new Date().toISOString(),
          retryHistory,
          liveSchemaDiag,
        },
      });
    } catch (e) { logDiag("monarchClient:617", e); }

    throw lastError || new Error("Monarch transaction query failed across all retry variants");
  }

  _throwIfMutationErrors(payload, operationName) {
    throwIfMutationErrors(payload, operationName);
  }

  /**
   * Load category map: lowercase name -> id
   */
  async loadCategories() {
    if (this.categoryCache.size > 0) return this.categoryCache;
    const data = await this._gql(GET_CATEGORIES_QUERY);
    if (data?.categories) {
      for (const cat of data.categories) {
        this.categoryCache.set(cat.name.toLowerCase(), cat.id);
      }
    }
    return this.categoryCache;
  }

  /**
   * Resolve either a category name (e.g. "Groceries") or a category ID to a valid Monarch category ID.
   */
  async resolveCategoryId(categoryIdOrName) {
    if (!categoryIdOrName) return null;
    await this.loadCategories();
    return resolveMonarchCategoryFromMap(this.categoryCache, categoryIdOrName);
  }

  /**
   * Get sorted list of all categories for dropdown selection.
   */
  async loadCategoriesList({ forceRefresh = false } = {}) {
    if (
      !forceRefresh &&
      Array.isArray(this._categoriesList) &&
      this._categoriesList.length > 0 &&
      Date.now() - this._categoriesLoadedAt < METADATA_CACHE_TTL_MS
    ) {
      return this._categoriesList;
    }
    let data;
    try { data = await this._gql(GET_CATEGORIES_QUERY); } catch (e) { if (e?.status === 401 || e?.status === 403 || e?.status === 429) throw e; data = await this._gql(GET_CATEGORIES_MINIMAL_QUERY); }
    const list = (Array.isArray(data?.categories) ? data.categories : []).filter(c => c && !c.isDisabled);
    this.categoryCache.clear();
    for (const cat of list) {
      const k = String(cat.name || "").toLowerCase();
      if (k && (!this.categoryCache.has(k) || !cat?.group?.type || String(cat.group.type).toLowerCase() === "expense")) this.categoryCache.set(k, cat.id);
    }
    this._categoriesList = list.sort((a, b) => a.name.localeCompare(b.name));
    this._categoriesLoadedAt = Date.now();
    return this._categoriesList;
  }

  /**
   * Get all household tags for custom tag appender and populate tagCache.
   */
  async loadHouseholdTags({ strict = false, forceRefresh = false } = {}) {
    if (
      !forceRefresh &&
      this._tagsLoaded &&
      Array.isArray(this._tagsList) &&
      Date.now() - this._tagsLoadedAt < METADATA_CACHE_TTL_MS
    ) {
      return this._tagsList;
    }
    try {
      const data = await this._gql(GET_TAGS_QUERY);
      const tags = data?.householdTransactionTags || [];
      this.tagCache.clear();
      for (const tag of tags) {
        if (tag.name && tag.id) {
          this.tagCache.set(tag.name.trim().toLowerCase(), tag.id);
        }
      }
      this._tagsList = tags;
      this._tagsLoaded = true;
      this._tagsLoadedAt = Date.now();
      return tags;
    } catch (e) {
      logDiag("monarchClient.loadHouseholdTags", e);
      if (
        strict ||
        e?.name === "AbortError" ||
        e?.status === 401 ||
        e?.status === 403 ||
        e?.status === 429 ||
        e?.code === "MONARCH_AUTH_FAILED" ||
        e?.code === "MONARCH_RATE_LIMIT"
      ) {
        throw e;
      }
      return [];
    }
  }

  /**
   * Resolve a tag name or ID to a Monarch tag ID, creating the tag if missing.
   */
  async resolveOrCreateTagId(tagNameOrId) {
    if (!tagNameOrId) return null;
    if (!this._tagsLoaded || this.tagCache.size === 0) {
      await this.loadHouseholdTags({ strict: true });
    }

    const raw = String(tagNameOrId).trim();
    const lower = raw.toLowerCase();

    if (this.tagCache.has(lower)) {
      return this.tagCache.get(lower);
    }
    for (const id of this.tagCache.values()) {
      if (id === raw) return id;
    }

    const res = await this._gql(CREATE_TAG_MUTATION, {
      input: { name: raw, color: "#e0533c" },
    });
    this._throwIfMutationErrors(res?.createTransactionTag, `createTransactionTag(${raw})`);
    const newTag = res?.createTransactionTag?.tag;
    if (newTag?.id) {
      this.tagCache.set(raw.toLowerCase(), newTag.id);
      if (Array.isArray(this._tagsList) && !this._tagsList.some((t) => t?.id === newTag.id)) {
        this._tagsList.push(newTag);
      }
      return newTag.id;
    }
    return null;
  }

  /**
   * Apply a list of tag names or tag IDs to a transaction via SetTransactionTags.
   */
  async setTransactionTags(transactionId, tagNamesOrIds = []) {
    const resolvedIds = [];
    for (const t of tagNamesOrIds) {
      const id = await this.resolveOrCreateTagId(t);
      if (id && !resolvedIds.includes(id)) {
        resolvedIds.push(id);
      }
    }

    const res = await this._gql(SET_TRANSACTION_TAGS_MUTATION, {
      input: { transactionId, tagIds: resolvedIds },
    });
    this._throwIfMutationErrors(res?.setTransactionTags, "setTransactionTags");
    await this._invalidateMonarchWindowCache();
    return resolvedIds;
  }

  async _fetchAllPages({ startDate, endDate, search = "", pageSize = 200, maxTransactions = 25000, signal = null, onPage = null, initialData = null }) {
    const rows = [];
    let offset = 0;
    let total = null;
    let truncated = false;
    let first = initialData;
    while (true) {
      throwIfAborted(signal);
      if (offset >= maxTransactions) {
        truncated = total === null || offset < total;
        break;
      }
      const reqLimit = Math.min(pageSize, Math.max(1, maxTransactions - offset));
      const data =
        first ||
        (await this._fetchTransactionsPageWithRetry({ startDate, endDate, limit: reqLimit, offset, search, signal }));
      first = null;
      const block = data?.allTransactions;
      const rawBatch = block?.results || [];
      const batch = rawBatch.length > maxTransactions - offset ? rawBatch.slice(0, maxTransactions - offset) : rawBatch;
      if (typeof block?.totalCount === "number" && Number.isFinite(block.totalCount)) {
        total = block.totalCount;
      }
      rows.push(...batch);
      offset += batch.length;
      onPage?.(rows.length, total ?? rows.length);
      if (batch.length === 0) break;
      if (total !== null ? offset >= total : batch.length < reqLimit) break;
    }
    return { rows, total, truncated };
  }

  /**
   * Fetch candidate retail rows using Monarch's server-side `search` filter, one request stream per root.
   * Returns null when the server ignores `search` (probe returns the whole ledger) so callers can fall back.
   */
  async _fetchRetailViaServerSearch({ startDate, endDate, roots, fullTotal, pageSize = 200, maxTransactions = 25000, signal = null, onProgress = null }) {
    const byId = new Map();
    let truncated = false;

    const probeData = await this._fetchTransactionsPageWithRetry({
      startDate,
      endDate,
      limit: pageSize,
      offset: 0,
      search: roots[0],
      signal,
    });
    const probeTotal = probeData?.allTransactions?.totalCount ?? null;
    if (probeTotal !== null && fullTotal > pageSize && probeTotal >= fullTotal) {
      return null; // Server returned the whole ledger for a merchant search: search filter not applied
    }

    let completed = 0;
    const ingestRoot = async (root, initialData = null) => {
      const res = await this._fetchAllPages({ startDate, endDate, search: root, pageSize, maxTransactions, signal, initialData });
      if (res.truncated) truncated = true;
      for (const t of res.rows) {
        if (t?.id && !byId.has(t.id)) byId.set(t.id, t);
      }
      completed += 1;
      const pct = Math.min(100, Math.round((completed / roots.length) * 100));
      onProgress?.(`Fetched ${pct}% of Monarch retail filters (${byId.size} candidate charges)`);
    };

    await ingestRoot(roots[0], probeData);
    for (const root of roots.slice(1)) {
      throwIfAborted(signal);
      await ingestRoot(root);
    }
    return { rows: Array.from(byId.values()), truncated };
  }

  async fetchUntaggedRetailTransactions({
    daysBack = 60,
    merchantPatterns = [],
    ignoredTxIds = null,
    onProgress = null,
    signal = null,
    forceRefresh = false,
    cache = null,
  } = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    this.lastFetchTruncated = false;
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - daysBack);

    const startDate = formatLocalIsoDate(start);
    const endDate = formatLocalIsoDate(end);
    const pageSize = 200;
    const maxTransactions = resolveMonarchTransactionCap(daysBack, MAX_TRANSACTIONS_TO_SCAN);

    let ignoredSet = new Set();
    if (ignoredTxIds instanceof Set) {
      ignoredSet = ignoredTxIds;
    } else if (Array.isArray(ignoredTxIds)) {
      ignoredSet = new Set(ignoredTxIds.map(String));
    } else {
      try {
        const storedIgnored = await browserAPI?.storage?.local?.get?.("ignored_tx_ids");
        if (Array.isArray(storedIgnored?.ignored_tx_ids)) {
          ignoredSet = new Set(storedIgnored.ignored_tx_ids.map(String));
        }
      } catch (e) {
        logDiag("monarchClient.ignoredTxIds", e);
      }
    }

    onProgress?.(`Monarch: querying transactions from ${startDate} to ${endDate}...`);

    const searchRoots = computeMinimalSearchRoots(merchantPatterns);
    const cacheKey = `${startDate}:${endDate}:${maxTransactions}:${searchRoots.join("|")}`;
    const persistentKey = `monarch:${cacheKey}`;
    if (this._mutationEpoch !== sharedMutationEpoch) {
      this._txWindowCache.clear();
      this.lastReconciledOrders = null;
      this._mutationEpoch = sharedMutationEpoch;
    }
    const scanEpoch = sharedMutationEpoch;
    let cachedWin = !forceRefresh ? this._txWindowCache.get(cacheKey) : null;
    if (!cachedWin && !forceRefresh) {
      const idbHit = await getScanCacheEntry(persistentKey, { maxAgeMs: MONARCH_TX_CACHE_TTL_MS, cache });
      if (idbHit?.data && Array.isArray(idbHit.data.rows)) {
        cachedWin = idbHit.data;
        this._txWindowCache.set(cacheKey, cachedWin);
        onProgress?.(`Monarch: cached ${cachedWin.rows.length} transaction(s) (${formatCacheAge(idbHit.ageMs)}, 0 GraphQL calls).`);
      } else {
        const hit = findCoveringMonarchWindow(await listScanCacheEntriesByPrefix("monarch:", { maxAgeMs: MONARCH_TX_CACHE_TTL_MS, cache }), { startDate, endDate, searchRoots });
        if (hit) {
          const sliced = hit.data.rows.filter(r => { const d = String(r?.date || "").slice(0, 10); return d >= startDate && d <= endDate; });
          cachedWin = { rows: sliced, truncated: false, startDate, endDate, filteredByRoots: hit.data.filteredByRoots || null };
          this._txWindowCache.set(cacheKey, cachedWin);
          onProgress?.(`Monarch: reused ${sliced.length} cached transaction(s) from wider window (${formatCacheAge(hit.ageMs)}, 0 GraphQL calls).`);
        }
      }
    }
    let allResults = cachedWin ? cachedWin.rows : null, truncated = cachedWin ? cachedWin.truncated : false, usedServerSearch = false;

    if (!allResults && daysBack > 90 && searchRoots.length > 0) {
      try {
        const countData = await this._fetchTransactionsPageWithRetry({ startDate, endDate, limit: 1, offset: 0, signal });
        const fullTotal = countData?.allTransactions?.totalCount ?? null;
        const pagesNeeded = fullTotal ? Math.ceil(Math.min(fullTotal, maxTransactions) / pageSize) : 0;
        if (fullTotal && searchRoots.length < pagesNeeded) {
          const searched = await this._fetchRetailViaServerSearch({
            startDate,
            endDate,
            roots: searchRoots,
            fullTotal,
            pageSize,
            maxTransactions,
            signal,
            onProgress,
          });
          if (searched) { allResults = searched.rows; truncated = searched.truncated; usedServerSearch = true; }
        }
      } catch (e) {
        if (
          e?.name === "AbortError" ||
          e?.status === 401 ||
          e?.status === 403 ||
          e?.status === 429 ||
          e?.code === "MONARCH_AUTH_FAILED" ||
          e?.code === "MONARCH_RATE_LIMIT"
        ) {
          throw e;
        }
        logDiag("monarchClient.serverSearch", e);
        allResults = null;
      }
    }

    if (!allResults) {
      const res = await this._fetchAllPages({
        startDate,
        endDate,
        pageSize,
        maxTransactions,
        signal,
        onPage: (loaded, total) => {
          const effectiveTotal = Math.max(total || 0, loaded);
          const pct = effectiveTotal > 0 ? Math.min(100, Math.round((loaded / effectiveTotal) * 100)) : 100;
          onProgress?.(`Fetched ${pct}% of ${formatCompactCount(effectiveTotal)} Monarch transactions`);
        },
      });
      allResults = res.rows;
      truncated = res.truncated;
    }

    if (!cachedWin && Array.isArray(allResults) && sharedMutationEpoch === scanEpoch) {
      const entry = { rows: allResults, truncated, startDate, endDate, filteredByRoots: usedServerSearch ? searchRoots : null };
      this._txWindowCache.set(cacheKey, entry);
      await setScanCacheEntry(persistentKey, entry, { cache });
    }
    this.lastFetchMeta = { fetched: Array.isArray(allResults) ? allResults.length : 0, cap: maxTransactions, truncated, startDate, endDate };
    onProgress?.(`Monarch: fetched ${this.lastFetchMeta.fetched} transaction(s) in window.`);
    if (truncated) {
      this.lastFetchTruncated = true;
      onProgress?.(`Warning: stopped at ${maxTransactions.toLocaleString()} Monarch transactions; older charges in this window were not checked.`);
      logDiag("monarchClient.truncated", `Transaction cap ${maxTransactions} reached for ${daysBack}d lookback`);
    }

    this.lastReconciledOrders = await syncReconciledLedgerFromMonarchTransactions(allResults, browserAPI);
    const normalizedPatterns = merchantPatterns.map(p => p.toLowerCase()).filter(Boolean);

    const untagged = [];
    for (const t of allResults) {
      if (t.pending) continue;
      if (ignoredSet.has(String(t.id))) continue;

      const tagNames = (t.tags || []).map(tag => tag.name);
      // Skip already synced or explicitly ignored transactions
      if (tagNames.includes("Retail Sync") || tagNames.includes("Retail Ignored")) continue;

      const merchantName = (t.merchant?.name || "").toLowerCase();
      const plaidName = (t.plaidName || "").toLowerCase();
      const combined = `${merchantName} ${plaidName}`;

      // If patterns provided, verify transaction matches at least one supported retailer
      if (normalizedPatterns.length > 0) {
        const matchesAny = normalizedPatterns.some(pat => matchesRetailMerchantPattern(combined, pat));
        if (!matchesAny) continue;
      }

      untagged.push(
        new Transaction({
          id: t.id,
          date: t.date,
          amount: t.amount,
          merchant: t.merchant?.name || t.plaidName || "Retail",
          description: t.plaidName || "",
          accountName: t.account?.displayName || "",
          categoryId: t.category?.id || "",
          notes: t.notes || "", tags: tagNames,
          tagObjects: (t.tags || []).map(tag => ({ id: tag?.id || null, name: tag?.name || "" })).filter(tag => tag.id || tag.name),
          hasSplitTransactions: Boolean(t.hasSplitTransactions || t.isSplitTransaction),
        })
      );
    }

    await browserAPI?.storage?.local?.remove?.("monarch_gql_diag")?.catch?.(e => logDiag("monarchClient.clearDiag", e));
    return untagged;
  }

  /**
   * Backward compatibility alias for Amazon-specific queries.
   */
  async fetchUntaggedAmazonTransactions(daysBack = 60) {
    return this.fetchUntaggedRetailTransactions({
      daysBack,
      merchantPatterns: ["amazon", "amzn", "prime video", "kindle", "audible", "whole foods", "aws"],
    });
  }

  _invalidateMonarchWindowCache() {
    sharedMutationEpoch += 1;
    this._mutationEpoch = sharedMutationEpoch;
    this._txWindowCache.clear();
    this.lastReconciledOrders = null;
    return deleteScanCacheByPrefix("monarch:");
  }

  async _mutateUpdateTransaction(input, finalCategoryId = null) {
    await this._invalidateMonarchWindowCache();
    try {
      return await this._gql(UPDATE_TRANSACTION_MUTATION, { input });
    } catch (err) {
      // Fallback retry if Monarch's UpdateTransactionMutationInput expects categoryId instead of category
      if (finalCategoryId && (err?.status === 400 || /category/i.test(String(err?.message || "")))) {
        const { category: _omit, ...rest } = input;
        return await this._gql(UPDATE_TRANSACTION_MUTATION, {
          input: { ...rest, categoryId: finalCategoryId },
        });
      }
      throw err;
    }
  }

  /**
   * Update a transaction's category, notes, and tags while preserving user tags and handwritten notes.
   */
  async updateTransaction({
    transactionId,
    categoryId = null,
    categoryName = null,
    notes,
    existingNotes = "",
    preserveExistingNotes = true,
    syncTag = "Retail Sync",
    customTag = null,
    existingTags = [],
  }) {
    const finalCategoryId = await this.resolveCategoryId(categoryId || categoryName);
    const finalNotes = preserveExistingNotes
      ? mergeReceiptNoteWithExisting(existingNotes, notes)
      : notes;

    const tagsToApply = [...existingTags, "Retail Sync", syncTag];
    if (customTag) tagsToApply.push(customTag);
    const finalTags = Array.from(new Set(tagsToApply.filter(Boolean)));

    const input = {
      id: transactionId,
      notes: finalNotes,
    };
    if (finalCategoryId) {
      input.category = finalCategoryId;
    }

    const result = await this._mutateUpdateTransaction(input, finalCategoryId);
    this._throwIfMutationErrors(result?.updateTransaction, "updateTransaction");

    try { await this.setTransactionTags(transactionId, finalTags); } catch (tagErr) { if (tagErr && typeof tagErr === "object") tagErr.partialMutation = true; throw tagErr; }
    await this._invalidateMonarchWindowCache();
    return result?.updateTransaction?.transaction;
  }

  /** Split a transaction in Monarch into itemized sub-transactions. */
  async splitTransaction({ transactionId, splits }) {
    await this._invalidateMonarchWindowCache();
    const result = await this._gql(UPDATE_TRANSACTION_SPLIT_MUTATION, { input: { transactionId, splitData: splits } });
    this._throwIfMutationErrors(result?.updateTransactionSplit, "updateTransactionSplit");
    await this._invalidateMonarchWindowCache();
    return result?.updateTransactionSplit?.transaction;
  }

  /** Remove splits on a transaction (unsplit). */
  async unsplitTransaction(transactionId) { return this.splitTransaction({ transactionId, splits: [] }); }

  /** Restore a transaction to its previous state (Undo Last Sync). */
  async restoreTransaction({ transactionId, categoryId = null, notes = "", previousTags = null, previousTagObjects = null, wasSplit = false }) {
    let unsplitCompleted = false;
    if (wasSplit) { await this.unsplitTransaction(transactionId); unsplitCompleted = true; }
    try {
      const input = { id: transactionId, notes };
      const resolvedCatId = categoryId ? await this.resolveCategoryId(categoryId) : null;
      if (resolvedCatId) input.category = resolvedCatId;
      const result = await this._mutateUpdateTransaction(input, resolvedCatId);
      this._throwIfMutationErrors(result?.updateTransaction, "updateTransaction(restore)");
      if (Array.isArray(previousTagObjects) && previousTagObjects.length > 0) {
        const tagIds = [];
        for (const obj of previousTagObjects) { const id = obj?.id || (obj?.name ? await this.resolveOrCreateTagId(obj.name) : null); if (id) tagIds.push(id); }
        this._throwIfMutationErrors((await this._gql(SET_TRANSACTION_TAGS_MUTATION, { input: { transactionId, tagIds } }))?.setTransactionTags, "setTransactionTags(restore)");
      } else if (Array.isArray(previousTags)) await this.setTransactionTags(transactionId, previousTags);
      await this._invalidateMonarchWindowCache();
      return result?.updateTransaction?.transaction;
    } catch (err) {
      if (unsplitCompleted && err && typeof err === "object") err.unsplitCompleted = true;
      throw err;
    }
  }

  async fetchUnmatchedOfficialRetailOrders({ daysBack = 60, onProgress = null, signal = null } = {}) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - daysBack);
    const cutoffStr = formatLocalIsoDate(cutoff);
    const reconciledLedger = await readReconciledOrdersLedger();
    const receipts = [];
    let after = null;
    const maxPages = computeOfficialRetailOrdersMaxPages(daysBack);

    for (let page = 0; page < maxPages; page++) {
      throwIfAborted(signal);
      let data;
      try {
        data = await this._gql(OFFICIAL_RETAIL_ORDERS_QUERY, { first: 50, after }, { signal });
      } catch (err) {
        if (err?.name === "AbortError" || err?.status === 429 || err?.code === "MONARCH_RATE_LIMIT") throw err;
        logDiag("monarchClient.fetchUnmatchedOfficialRetailOrders", err);
        return null;
      }
      const conn = data?.retailOrdersConnection;
      const edges = Array.isArray(conn?.edges) ? conn.edges : [];
      if (edges.length === 0) break;
      let lastDatedOnPage = "";
      for (const edge of edges) {
        const node = edge?.node;
        if (!node) continue;
        const orderDate = String(node.date || "").slice(0, 10);
        if (orderDate) {
          lastDatedOnPage = orderDate;
          if (orderDate < cutoffStr) continue;
        }
        if (!isOfficialRetailOrderUnmatched(node, reconciledLedger)) continue;
        const normalized = normalizeOfficialRetailOrder(node);
        if (normalized) receipts.push(normalized);
      }
      if ((lastDatedOnPage && lastDatedOnPage < cutoffStr) || !conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
      after = conn.pageInfo.endCursor;
    }
    if (receipts.length > 0) onProgress?.(`Monarch Retail Sync: found ${receipts.length} unmatched official order(s) to reconcile.`);
    return receipts;
  }

  async fetchTransactionsInRange({ startDate, endDate, maxTransactions = 3000, signal = null, onPage = null } = {}) {
    if (!this.token) await this.autoDetectToken();
    return this._fetchAllPages({ startDate, endDate, pageSize: 200, maxTransactions, signal, onPage });
  }
}
