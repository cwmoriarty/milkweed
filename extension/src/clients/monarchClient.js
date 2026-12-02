/**
 * Monarch Money GraphQL Client for Browser Extension.
 */

import { Transaction } from "../engine/models.js";

const GRAPHQL_URL = "https://api.monarch.com/graphql";
const MAX_TRANSACTIONS_TO_SCAN = 2000;

const ALL_TRANSACTIONS_QUERY = `
  query GetRetailTransactions(
    $offset: Int
    $limit: Int
    $filters: TransactionFilterInput
    $orderBy: TransactionOrdering
  ) {
    allTransactions(filters: $filters) {
      totalCount
      results(offset: $offset, limit: $limit, orderBy: $orderBy) {
        id
        amount
        date
        pending
        isSplitTransaction
        hasSplitTransactions
        notes
        merchant {
          id
          name
        }
        category {
          id
          name
        }
        account {
          id
          displayName
        }
        tags {
          id
          name
        }
        plaidName
      }
    }
  }
`;

const UPDATE_TRANSACTION_MUTATION = `
  mutation UpdateTransaction(
    $input: UpdateTransactionMutationInput!
  ) {
    updateTransaction(input: $input) {
      transaction {
        id
        notes
        category {
          id
          name
        }
      }
      errors {
        message
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

const SET_TRANSACTION_TAGS_MUTATION = `
  mutation SetTransactionTags($input: SetTransactionTagsInput!) {
    setTransactionTags(input: $input) {
      transaction {
        id
        tags {
          id
          name
        }
      }
      errors {
        message
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

const CREATE_TAG_MUTATION = `
  mutation CreateTag($input: CreateTransactionTagInput!) {
    createTransactionTag(input: $input) {
      tag {
        id
        name
      }
      errors {
        message
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

const UPDATE_TRANSACTION_SPLIT_MUTATION = `
  mutation UpdateTransactionSplit($input: UpdateTransactionSplitMutationInput!) {
    updateTransactionSplit(input: $input) {
      transaction {
        id
        hasSplitTransactions
        splitTransactions {
          id
          amount
          notes
          merchant {
            id
            name
          }
          category {
            id
            name
          }
        }
      }
      errors {
        message
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

const GET_CATEGORIES_QUERY = `
  query GetCategories {
    categories {
      id
      name
      group {
        name
      }
    }
  }
`;

const GET_TAGS_QUERY = `
  query GetHouseholdTransactionTags {
    householdTransactionTags {
      id
      name
      color
    }
  }
`;

const ALL_TRANSACTIONS_MINIMAL_QUERY = `
  query GetRetailTransactionsMinimal(
    $offset: Int
    $limit: Int
    $filters: TransactionFilterInput
  ) {
    allTransactions(filters: $filters) {
      totalCount
      results(offset: $offset, limit: $limit) {
        id
        amount
        date
        pending
        isSplitTransaction
        notes
        merchant {
          id
          name
        }
        category {
          id
          name
        }
        account {
          id
          displayName
        }
        tags {
          id
          name
        }
        plaidName
      }
    }
  }
`;

const INTROSPECT_SCHEMA_QUERY = `
  query IntrospectMonarchSchema {
    queryType: __type(name: "Query") {
      fields {
        name
        args {
          name
          type {
            name
            kind
            ofType { name kind }
          }
        }
        type {
          name
          kind
          fields {
            name
            args {
              name
              type { name kind ofType { name kind } }
            }
          }
          ofType {
            name
            kind
            fields {
              name
              args {
                name
                type { name kind ofType { name kind } }
              }
            }
          }
        }
      }
    }
    allTxConn: __type(name: "TransactionConnection") {
      fields {
        name
        args {
          name
          type { name kind ofType { name kind } }
        }
      }
    }
    txType: __type(name: "Transaction") {
      fields {
        name
      }
    }
    filterInput: __type(name: "TransactionFilterInput") {
      inputFields {
        name
        type { name kind ofType { name kind } }
      }
    }
    updateInput: __type(name: "UpdateTransactionMutationInput") {
      inputFields {
        name
        type { name kind ofType { name kind } }
      }
    }
  }
`;

function extractOperationName(query) {
  const m = String(query || "").match(/(?:query|mutation)\s+([A-Za-z0-9_]+)/);
  return m ? m[1] : null;
}

function pinpointGraphQLErrors(query, responseText) {
  const lines = String(query || "").split("\n");
  const pinpointed = [];
  try {
    const parsed = JSON.parse(responseText || "{}");
    for (const err of parsed?.errors || []) {
      const msg = err?.message || "GraphQL error";
      const locs = Array.isArray(err?.locations) ? err.locations : [];
      if (locs.length === 0) {
        pinpointed.push(msg);
        continue;
      }
      for (const loc of locs) {
        const ln = Number(loc?.line || 0);
        const col = Number(loc?.column || 0);
        const srcLine = ln >= 1 && ln <= lines.length ? lines[ln - 1].trim() : "<out-of-range>";
        pinpointed.push(`L${ln}:${col} [${srcLine}] -> ${msg}`);
      }
    }
  } catch (_) {}
  return pinpointed;
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTransientHttpStatus(status) {
  return status === 0 || status === 429 || status === 502 || status === 503 || status === 504;
}

function formatCompactCount(n) {
  const num = Number(n) || 0;
  if (num >= 10000) return `~${Math.round(num / 1000)}k`;
  if (num >= 1000) return `~${(num / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(num);
}

/**
 * Compute a minimal set of substring search roots from merchant patterns so multi-year
 * Monarch scans can filter server-side instead of paging through tens of thousands of rows.
 */
export function computeMinimalSearchRoots(patterns = []) {
  const cleaned = [];
  for (const raw of patterns || []) {
    const s = String(raw || "")
      .toLowerCase()
      .replace(/[*]/g, "")
      .trim();
    if (s.length < 3) continue;
    cleaned.push(s);
  }
  cleaned.sort((a, b) => a.length - b.length || a.localeCompare(b));

  const roots = [];
  for (const cand of cleaned) {
    if (roots.some(r => cand.includes(r))) continue;
    roots.push(cand);
  }
  return roots;
}

/**
 * Preserve any handwritten user note in Monarch above a `---` divider when syncing a receipt note.
 */
export function mergeReceiptNoteWithExisting(existingNotes = "", receiptNote = "") {
  const existing = String(existingNotes || "").trim();
  const incoming = String(receiptNote || "").trim();
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (existing.includes(incoming)) return existing;

  const dividerIdx = existing.indexOf("\n---\n");
  if (dividerIdx !== -1) {
    const userPrefix = existing.slice(0, dividerIdx).trim();
    return userPrefix ? `${userPrefix}\n---\n${incoming}` : incoming;
  }

  const looksAutoGenerated =
    /^(?:\d+\s*x\s+|Shipment\s+\d+\s+of\s+\d+:|Refund\s*\/\s*Return:|Delivery\s+Tip:)/i.test(existing);
  if (looksAutoGenerated) {
    return incoming;
  }
  return `${existing}\n---\n${incoming}`;
}

export class MonarchClient {
  constructor(token = null) {
    this.token = token;
    this.categoryCache = new Map();
    this.tagCache = new Map();
    this._workingTxVariant = null;
    this._cachedDynamicTxSpec = null;
  }

  async setToken(token) {
    this.token = token;
  }

  /**
   * Auto-detect Monarch session token from storage, open app.monarchmoney.com tabs
   * (localStorage persist:root), or active browser cookies.
   */
  async getCsrfToken() {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!browserAPI?.cookies?.getAll) return null;
    for (const domain of ["monarch.com", "monarchmoney.com"]) {
      try {
        const cookies = await browserAPI.cookies.getAll({ domain });
        const csrf = (cookies || []).find(c => c.name.toLowerCase() === "csrftoken" && c.value);
        if (csrf?.value) return csrf.value;
      } catch (_) {}
    }
    return null;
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
    } catch (_) {}

    // 2. Query any open app.monarch.com / app.monarchmoney.com tab directly via content script message
    try {
      if (browserAPI?.tabs?.query && browserAPI?.tabs?.sendMessage) {
        const tabs = await browserAPI.tabs.query({
          url: ["*://app.monarch.com/*", "*://app.monarchmoney.com/*"],
        });
        diag.tabsFound = (tabs || []).length;
        for (const tab of tabs || []) {
          if (!tab?.id) continue;
          try {
            const res = await browserAPI.tabs.sendMessage(tab.id, { type: "READ_MONARCH_TOKEN" });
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
    if (browserAPI?.cookies?.getAll) {
      for (const domain of ["monarch.com", "monarchmoney.com"]) {
        try {
          const cookies = await browserAPI.cookies.getAll({ domain });
          for (const c of cookies || []) {
            const lower = (c.name || "").toLowerCase();
            diag.cookiesSeen.push({
              domain: c.domain,
              name: c.name,
              httpOnly: Boolean(c.httpOnly),
              sameSite: c.sameSite || null,
              len: (c.value || "").length,
            });
            if (lower.includes("csrf") || lower.includes("xsrf")) continue;
            if ((lower.includes("token") || lower.includes("auth")) && c.value && c.value.length > 20) {
              this.token = c.value;
              await browserAPI.storage?.local?.set({ monarch_token: c.value, monarch_client_diag: diag }).catch?.(() => {});
              return this.token;
            }
          }
        } catch (e) {
          diag.cookiesSeen.push({ domain, err: e?.message || String(e) });
        }
      }
    }

    await browserAPI?.storage?.local?.set({ monarch_client_diag: diag }).catch?.(() => {});
    return null;
  }

  async _gqlViaMonarchTab(query, variables = {}, authHeader = null, operationName = null) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const resolvedOp = operationName || extractOperationName(query);
    const proxyLog = { tabsFound: 0, attempts: [] };
    if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) {
      return { res: null, proxyLog: { ...proxyLog, err: "tabs API unavailable" } };
    }
    try {
      const tabs = await browserAPI.tabs.query({
        url: ["*://app.monarch.com/*", "*://app.monarchmoney.com/*"],
      });
      proxyLog.tabsFound = (tabs || []).length;
      const backoffDelays = [0, 250, 600];

      for (const tab of tabs || []) {
        if (!tab?.id) continue;
        for (let attemptIdx = 0; attemptIdx < backoffDelays.length; attemptIdx++) {
          if (backoffDelays[attemptIdx] > 0) {
            await sleepMs(backoffDelays[attemptIdx]);
          }
          try {
            const res = await browserAPI.tabs.sendMessage(tab.id, {
              type: "MONARCH_GQL_PROXY",
              operationName: resolvedOp,
              query,
              variables,
              authHeader,
            });
            proxyLog.attempts.push({
              tabId: tab.id,
              try: attemptIdx + 1,
              gotResponse: Boolean(res),
              status: res?.status ?? null,
              statusText: res?.statusText ?? null,
              origin: res?.origin ?? null,
              hadCsrf: res?.hadCsrf ?? null,
            });
            if (res && typeof res.status === "number") {
              if (isTransientHttpStatus(res.status) && attemptIdx < backoffDelays.length - 1) {
                continue;
              }
              if (res.status > 0) {
                return { res, proxyLog };
              }
            }
            break;
          } catch (err) {
            proxyLog.attempts.push({ tabId: tab.id, try: attemptIdx + 1, err: err?.message || String(err) });
            break;
          }
        }
      }
    } catch (err) {
      proxyLog.err = err?.message || String(err);
    }
    return { res: null, proxyLog };
  }

  async _gql(query, variables = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const operationName = extractOperationName(query);
    if (!this.token) {
      await this.autoDetectToken();
    }
    const csrfToken = await this.getCsrfToken();

    // If no explicit API token exists (e.g. Sign in with Apple / HttpOnly SameSite=Lax session_id),
    // proxy directly through the open app.monarch.com tab so Safari sends same-site cookies.
    let lastProxyLog = null;
    if (!this.token) {
      const { res: tabRes, proxyLog } = await this._gqlViaMonarchTab(query, variables, null, operationName);
      lastProxyLog = proxyLog;
      if (tabRes) {
        const pinpointedLines = pinpointGraphQLErrors(query, tabRes.text);
        if (tabRes.ok) {
          const parsed = JSON.parse(tabRes.text || "{}");
          if (parsed.errors && parsed.errors.length > 0) {
            await browserAPI?.storage?.local?.set({
              monarch_gql_diag: {
                at: new Date().toISOString(),
                url: GRAPHQL_URL,
                operation: operationName || "unknown",
                hadToken: false,
                hasCsrf: Boolean(csrfToken),
                schemeTried: "TabSameSiteProxy",
                status: tabRes.status,
                pinpointedLines,
                bodySnippet: (tabRes.text || "").slice(0, 600),
                proxyLog,
              },
            }).catch?.(() => {});
            const detail = pinpointedLines[0] || parsed.errors[0].message;
            const err = new Error(`GraphQL Error (${operationName || "query"}): ${detail}`);
            err.status = tabRes.status;
            err.pinpointedLines = pinpointedLines;
            err.bodySnippet = (tabRes.text || "").slice(0, 600);
            throw err;
          }
          return parsed.data;
        }
        await browserAPI?.storage?.local?.set({
          monarch_gql_diag: {
            at: new Date().toISOString(),
            url: GRAPHQL_URL,
            operation: operationName || "unknown",
            hadToken: false,
            hasCsrf: Boolean(csrfToken),
            schemeTried: "TabSameSiteProxy",
            status: tabRes.status,
            pinpointedLines,
            bodySnippet: (tabRes.text || "").slice(0, 600),
            proxyLog,
          },
        }).catch?.(() => {});
        if (tabRes.status === 401 || tabRes.status === 403) {
          throw new Error(
            "Could not authenticate with Monarch. Refresh your open app.monarch.com tab (and in Safari, allow Milkweed on app.monarch.com under Safari → Settings → Extensions)."
          );
        }
        const detail = pinpointedLines.length > 0 ? ` — ${pinpointedLines.join(" | ")}` : "";
        const err = new Error(`Monarch API error: ${tabRes.status} ${tabRes.statusText || ""}${detail}`.trim());
        err.status = tabRes.status;
        err.pinpointedLines = pinpointedLines;
        err.bodySnippet = (tabRes.text || "").slice(0, 600);
        throw err;
      }
    }

    const doFetch = async (authHeader) => {
      const headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Client-Platform": "web",
      };
      if (authHeader) {
        headers["Authorization"] = authHeader;
      }
      if (csrfToken) {
        headers["X-CSRFToken"] = csrfToken;
      }
      const payload = { query, variables };
      if (operationName) payload.operationName = operationName;

      const delays = [0, 250, 600];
      let lastResp = null;
      for (let i = 0; i < delays.length; i++) {
        if (delays[i] > 0) await sleepMs(delays[i]);
        lastResp = await fetch(GRAPHQL_URL, {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify(payload),
        });
        if (!isTransientHttpStatus(lastResp.status) || i === delays.length - 1) {
          return lastResp;
        }
      }
      return lastResp;
    };

    let schemeTried = this.token ? "Token" : "Cookie+CSRF";
    let resp = await doFetch(this.token ? `Token ${this.token}` : null);

    if (resp.status === 401 && this.token && this.token.startsWith("eyJ")) {
      schemeTried = "Bearer";
      resp = await doFetch(`Bearer ${this.token}`);
    }

    // If a stale/invalid token failed with 401, clear it and try same-site tab proxy
    if ((resp.status === 401 || resp.status === 403) && this.token) {
      this.token = null;
      await browserAPI?.storage?.local?.remove?.("monarch_token").catch?.(() => {});
      const { res: tabRes, proxyLog } = await this._gqlViaMonarchTab(query, variables, null, operationName);
      lastProxyLog = proxyLog;
      if (tabRes?.ok) {
        const parsed = JSON.parse(tabRes.text || "{}");
        if (parsed.errors && parsed.errors.length > 0) {
          throw new Error(`GraphQL Error: ${parsed.errors[0].message}`);
        }
        return parsed.data;
      }
      schemeTried = "Cookie+CSRF-Fallback";
      resp = await doFetch(null);
    }

    if (resp.status === 401 || resp.status === 403) {
      let bodySnippet = "";
      try {
        bodySnippet = (await resp.clone().text()).slice(0, 300);
      } catch (_) {}
      await browserAPI?.storage?.local?.set({
        monarch_gql_diag: {
          at: new Date().toISOString(),
          url: GRAPHQL_URL,
          operation: operationName || "unknown",
          hadToken: Boolean(this.token),
          hasCsrf: Boolean(csrfToken),
          schemeTried,
          status: resp.status,
          bodySnippet,
          proxyLog: lastProxyLog,
        },
      }).catch?.(() => {});
      throw new Error(
        "Could not authenticate with Monarch. Refresh your open app.monarch.com tab (and in Safari, allow Milkweed on app.monarch.com under Safari → Settings → Extensions)."
      );
    }

    if (!resp.ok) {
      let bodyText = "";
      try {
        bodyText = await resp.clone().text();
      } catch (_) {}
      const pinpointedLines = pinpointGraphQLErrors(query, bodyText);
      await browserAPI?.storage?.local?.set({
        monarch_gql_diag: {
          at: new Date().toISOString(),
          url: GRAPHQL_URL,
          operation: operationName || "unknown",
          hadToken: Boolean(this.token),
          hasCsrf: Boolean(csrfToken),
          schemeTried,
          status: resp.status,
          pinpointedLines,
          bodySnippet: bodyText.slice(0, 600),
          proxyLog: lastProxyLog,
        },
      }).catch?.(() => {});
      const detail = pinpointedLines.length > 0 ? ` — ${pinpointedLines.join(" | ")}` : "";
      const err = new Error(`Monarch API error: ${resp.status} ${resp.statusText || ""}${detail}`.trim());
      err.status = resp.status;
      err.pinpointedLines = pinpointedLines;
      err.bodySnippet = bodyText.slice(0, 600);
      throw err;
    }

    const data = await resp.json();
    if (data.errors && data.errors.length > 0) {
      const rawJson = JSON.stringify(data);
      const pinpointedLines = pinpointGraphQLErrors(query, rawJson);
      throw new Error(`GraphQL Error: ${pinpointedLines[0] || data.errors[0].message}`);
    }
    return data.data;
  }

  async _introspectLiveSchema() {
    try {
      const data = await this._gql(INTROSPECT_SCHEMA_QUERY, {});
      const allTxField = (data?.queryType?.fields || []).find(f => f.name === "allTransactions");
      const connFields =
        allTxField?.type?.fields ||
        allTxField?.type?.ofType?.fields ||
        data?.allTxConn?.fields ||
        [];
      const resultsField = connFields.find(f => f.name === "results");
      const txFieldNames = (data?.txType?.fields || []).map(f => f.name);
      const filterInputNames = (data?.filterInput?.inputFields || []).map(f => f.name);
      const updateInputNames = (data?.updateInput?.inputFields || []).map(f => f.name);

      return {
        ok: true,
        allTransactionsArgs: (allTxField?.args || []).map(a => a.name),
        connFieldNames: connFields.map(f => f.name),
        resultsArgs: (resultsField?.args || []).map(a => a.name),
        txFieldNames,
        filterInputNames,
        updateInputNames,
      };
    } catch (err) {
      return { ok: false, err: err?.message || String(err) };
    }
  }

  _buildDynamicTransactionsSpec(schema) {
    if (!schema?.ok) return null;
    const allTxArgs = new Set(schema.allTransactionsArgs || []);
    const resArgs = new Set(schema.resultsArgs || []);
    const txFields = new Set(schema.txFieldNames || []);
    const filterFields = new Set(schema.filterInputNames || []);
    const connFields = new Set(schema.connFieldNames || []);

    const varDefs = [];
    const allTxCallArgs = [];
    const resCallArgs = [];

    if (allTxArgs.has("filters")) {
      varDefs.push("$filters: TransactionFilterInput");
      allTxCallArgs.push("filters: $filters");
    } else {
      if (allTxArgs.has("startDate")) {
        varDefs.push("$startDate: Date");
        allTxCallArgs.push("startDate: $startDate");
      }
      if (allTxArgs.has("endDate")) {
        varDefs.push("$endDate: Date");
        allTxCallArgs.push("endDate: $endDate");
      }
    }

    if (resArgs.has("offset")) {
      varDefs.push("$offset: Int");
      resCallArgs.push("offset: $offset");
    } else if (allTxArgs.has("offset")) {
      varDefs.push("$offset: Int");
      allTxCallArgs.push("offset: $offset");
    }

    if (resArgs.has("limit")) {
      varDefs.push("$limit: Int");
      resCallArgs.push("limit: $limit");
    } else if (allTxArgs.has("limit")) {
      varDefs.push("$limit: Int");
      allTxCallArgs.push("limit: $limit");
    }

    const wantedScalars = ["id", "amount", "date", "pending", "isSplitTransaction", "hasSplitTransactions", "notes", "plaidName"];
    const selectedFields = wantedScalars.filter(f => txFields.size === 0 || txFields.has(f));
    if (txFields.size === 0 || txFields.has("merchant")) selectedFields.push("merchant { id name }");
    if (txFields.size === 0 || txFields.has("category")) selectedFields.push("category { id name }");
    if (txFields.size === 0 || txFields.has("account")) selectedFields.push("account { id displayName }");
    if (txFields.size === 0 || txFields.has("tags")) selectedFields.push("tags { id name }");

    const allTxArgStr = allTxCallArgs.length > 0 ? `(${allTxCallArgs.join(", ")})` : "";
    const resArgStr = resCallArgs.length > 0 ? `(${resCallArgs.join(", ")})` : "";
    const totalCountLine = connFields.size === 0 || connFields.has("totalCount") ? "totalCount" : "";

    const query = `
      query GetTransactionsDynamic(${varDefs.join(", ")}) {
        allTransactions${allTxArgStr} {
          ${totalCountLine}
          results${resArgStr} {
            ${selectedFields.join("\n            ")}
          }
        }
      }
    `;

    return {
      query,
      buildVariables: ({ startDate, endDate, limit, offset, search = "" }) => {
        const vars = { limit, offset };
        if (allTxArgs.has("filters")) {
          const filters = {};
          if (filterFields.size === 0 || filterFields.has("startDate")) filters.startDate = startDate;
          if (filterFields.size === 0 || filterFields.has("endDate")) filters.endDate = endDate;
          if (search && (filterFields.size === 0 || filterFields.has("search"))) filters.search = search;
          vars.filters = filters;
        } else {
          vars.startDate = startDate;
          vars.endDate = endDate;
        }
        return vars;
      },
    };
  }

  async _fetchTransactionsPageWithRetry({ startDate, endDate, limit, offset, search = "" }) {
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
        const data = await this._gql(variant.query, variant.variables);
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
        // Do not retry schema variants on pure 401/403 auth failure
        if (err?.status === 401 || err?.status === 403 || /Could not authenticate/i.test(err?.message || "")) {
          throw err;
        }
      }
    }

    // Final self-healing step: introspect Monarch's live GraphQL schema & retry with dynamically generated query
    const liveSchemaDiag = await this._introspectLiveSchema();
    const dynSpec = this._buildDynamicTransactionsSpec(liveSchemaDiag);
    if (dynSpec) {
      try {
        const dynVars = dynSpec.buildVariables({ startDate, endDate, limit, offset, search: cleanSearch });
        const data = await this._gql(dynSpec.query, dynVars);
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
    } catch (_) {}

    throw lastError || new Error("Monarch transaction query failed across all retry variants");
  }

  _throwIfMutationErrors(payload, operationName) {
    const errs = payload?.errors;
    if (!errs) return;
    const items = Array.isArray(errs) ? errs : [errs];
    const parts = [];
    for (const err of items) {
      if (!err) continue;
      if (Array.isArray(err.fieldErrors)) {
        for (const fe of err.fieldErrors) {
          const msgs = Array.isArray(fe?.messages) ? fe.messages.join(", ") : "";
          if (fe?.field && msgs) parts.push(`${fe.field}: ${msgs}`);
          else if (msgs) parts.push(msgs);
        }
      }
      if (err.message) {
        parts.push(err.message);
      } else if (Array.isArray(err.messages) && err.messages.length > 0) {
        const msgs = err.messages.join(", ");
        parts.push(err.field ? `${err.field}: ${msgs}` : msgs);
      }
    }
    if (parts.length === 0) return;
    throw new Error(`${operationName} failed: ${parts.join("; ")}`);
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
    const raw = String(categoryIdOrName).trim();
    const lower = raw.toLowerCase();

    if (this.categoryCache.has(lower)) {
      return this.categoryCache.get(lower);
    }

    // Check if raw is already a known category ID
    for (const id of this.categoryCache.values()) {
      if (id === raw) return id;
    }

    // Fuzzy prefix fallback (e.g. "Electronics & Software" vs "Electronics")
    for (const [name, id] of this.categoryCache.entries()) {
      if (name.startsWith(lower) || lower.startsWith(name)) {
        return id;
      }
    }

    return raw;
  }

  /**
   * Get sorted list of all categories for dropdown selection.
   */
  async loadCategoriesList() {
    const data = await this._gql(GET_CATEGORIES_QUERY);
    const list = data?.categories || [];
    for (const cat of list) {
      this.categoryCache.set(cat.name.toLowerCase(), cat.id);
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get all household tags for custom tag appender and populate tagCache.
   */
  async loadHouseholdTags() {
    try {
      const data = await this._gql(GET_TAGS_QUERY);
      const tags = data?.householdTransactionTags || [];
      for (const tag of tags) {
        if (tag.name && tag.id) {
          this.tagCache.set(tag.name.trim().toLowerCase(), tag.id);
        }
      }
      return tags;
    } catch (_) {
      return [];
    }
  }

  /**
   * Resolve a tag name or ID to a Monarch tag ID, creating the tag if missing.
   */
  async resolveOrCreateTagId(tagNameOrId) {
    if (!tagNameOrId) return null;
    if (this.tagCache.size === 0) {
      await this.loadHouseholdTags();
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
      input: {
        transactionId,
        tagIds: resolvedIds,
      },
    });
    this._throwIfMutationErrors(res?.setTransactionTags, "setTransactionTags");
    return resolvedIds;
  }

  async _fetchRetailViaServerSearch({ startDate, endDate, roots, pageSize = 200, onProgress = null }) {
    const byId = new Map();
    const maxPerRoot = 1200;

    // Probe first root to confirm server-side search filter is respected (not returning full 20k+ household ledger)
    const probeRoot = roots[0];
    const probeData = await this._fetchTransactionsPageWithRetry({
      startDate,
      endDate,
      limit: pageSize,
      offset: 0,
      search: probeRoot,
    });
    const probeBlock = probeData?.allTransactions;
    const probeBatch = probeBlock?.results || [];
    const probeTotal = probeBlock?.totalCount ?? probeBatch.length;
    if (probeTotal > 4000 && roots.length > 1) {
      return null; // Fallback to single-pass pagination if server search wasn't applied
    }

    const ingestRootPages = async (root, initialData = null) => {
      let offset = 0;
      while (offset < maxPerRoot) {
        const data =
          offset === 0 && initialData
            ? initialData
            : await this._fetchTransactionsPageWithRetry({
                startDate,
                endDate,
                limit: pageSize,
                offset,
                search: root,
              });
        const block = data?.allTransactions;
        const batch = block?.results || [];
        const total = block?.totalCount ?? batch.length;
        for (const t of batch) {
          if (t?.id && !byId.has(t.id)) {
            byId.set(t.id, t);
          }
        }
        offset += batch.length;
        if (batch.length === 0 || offset >= total) break;
      }
    };

    let completed = 0;
    await ingestRootPages(probeRoot, probeData);
    completed += 1;
    onProgress?.(
      `Fetched ${Math.round((completed / roots.length) * 100)}% of Monarch retail filters (${byId.size} candidate charges)`
    );

    const remaining = roots.slice(1);
    const concurrency = 3;
    for (let i = 0; i < remaining.length; i += concurrency) {
      const slice = remaining.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (root) => {
          await ingestRootPages(root);
          completed += 1;
          const pct = Math.min(100, Math.round((completed / roots.length) * 100));
          onProgress?.(`Fetched ${pct}% of Monarch retail filters (${byId.size} candidate charges)`);
        })
      );
    }

    return Array.from(byId.values());
  }

  /**
   * Fetch untagged retail transactions for reconciliation across supported merchants.
   * Paginates across the full lookback window (using server-side merchant search roots on
   * multi-year windows) and excludes pending, synced, and user-ignored charges.
   * @param {Object} options
   * @param {number} [options.daysBack=60]
   * @param {string[]} [options.merchantPatterns=[]] - Substrings to filter against merchant/plaidName
   * @param {string[]|Set<string>} [options.ignoredTxIds=null] - Optional ignored transaction IDs
   */
  async fetchUntaggedRetailTransactions({
    daysBack = 60,
    merchantPatterns = [],
    ignoredTxIds = null,
    onProgress = null,
  } = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - daysBack);

    const startDate = start.toISOString().split("T")[0];
    const endDate = end.toISOString().split("T")[0];
    const pageSize = 200;
    const maxTransactions =
      daysBack > 1095 ? 25000 : daysBack > 365 ? 15000 : daysBack > 90 ? 6000 : MAX_TRANSACTIONS_TO_SCAN;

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
      } catch (_) {}
    }

    const searchRoots = computeMinimalSearchRoots(merchantPatterns);
    let allResults = null;

    onProgress?.(`Monarch: querying transactions from ${startDate} to ${endDate}...`);

    // On multi-year lookbacks (> 90 days), filter server-side by minimal merchant search roots
    // so we fetch ~200 retail rows instead of paging through ~22,000 household transactions.
    if (daysBack > 90 && searchRoots.length > 0 && searchRoots.length <= 18) {
      try {
        allResults = await this._fetchRetailViaServerSearch({
          startDate,
          endDate,
          roots: searchRoots,
          pageSize,
          onProgress,
        });
      } catch (_) {
        allResults = null;
      }
    }

    if (!allResults) {
      allResults = [];
      let offset = 0;
      while (offset < maxTransactions) {
        const data = await this._fetchTransactionsPageWithRetry({
          startDate,
          endDate,
          limit: pageSize,
          offset,
        });
        const block = data?.allTransactions;
        const batch = block?.results || [];
        const totalCount = block?.totalCount ?? batch.length;

        allResults.push(...batch);
        offset += batch.length;
        const effectiveTotal = Math.max(totalCount || 0, allResults.length);
        const pct = effectiveTotal > 0 ? Math.min(100, Math.round((allResults.length / effectiveTotal) * 100)) : 100;
        onProgress?.(`Fetched ${pct}% of ${formatCompactCount(effectiveTotal)} Monarch transactions`);

        if (batch.length === 0 || offset >= totalCount) {
          break;
        }
      }
    }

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
        const matchesAny = normalizedPatterns.some(pat => combined.includes(pat));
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
          notes: t.notes || "",
          tags: tagNames,
          hasSplitTransactions: Boolean(t.hasSplitTransactions || t.isSplitTransaction),
        })
      );
    }

    await browserAPI?.storage?.local?.remove?.("monarch_gql_diag")?.catch?.(() => {});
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

    let result;
    try {
      result = await this._gql(UPDATE_TRANSACTION_MUTATION, { input });
    } catch (err) {
      // Fallback retry if Monarch's UpdateTransactionMutationInput expects categoryId instead of category
      if (finalCategoryId && err?.status === 400) {
        const altInput = { id: transactionId, notes: finalNotes, categoryId: finalCategoryId };
        result = await this._gql(UPDATE_TRANSACTION_MUTATION, { input: altInput });
      } else {
        throw err;
      }
    }
    this._throwIfMutationErrors(result?.updateTransaction, "updateTransaction");

    await this.setTransactionTags(transactionId, finalTags);

    return result?.updateTransaction?.transaction;
  }

  /**
   * Split a transaction in Monarch into itemized sub-transactions.
   * @param {Object} params
   * @param {string} params.transactionId
   * @param {Array<{amount: number, categoryId?: string, notes?: string}>} params.splits
   */
  async splitTransaction({ transactionId, splits }) {
    const input = {
      transactionId,
      splitData: splits,
    };
    const result = await this._gql(UPDATE_TRANSACTION_SPLIT_MUTATION, { input });
    this._throwIfMutationErrors(result?.updateTransactionSplit, "updateTransactionSplit");
    return result?.updateTransactionSplit?.transaction;
  }

  /**
   * Remove splits on a transaction (unsplit).
   */
  async unsplitTransaction(transactionId) {
    return this.splitTransaction({ transactionId, splits: [] });
  }

  /**
   * Restore a transaction to its previous state (Undo Last Sync).
   */
  async restoreTransaction({ transactionId, categoryId = null, notes = "", previousTags = null, wasSplit = false }) {
    if (wasSplit) {
      await this.unsplitTransaction(transactionId);
    }
    const input = {
      id: transactionId,
      notes: notes,
    };
    if (categoryId) {
      const resolvedCatId = await this.resolveCategoryId(categoryId);
      if (resolvedCatId) input.category = resolvedCatId;
    }
    const result = await this._gql(UPDATE_TRANSACTION_MUTATION, { input });
    this._throwIfMutationErrors(result?.updateTransaction, "updateTransaction(restore)");

    if (Array.isArray(previousTags)) {
      await this.setTransactionTags(transactionId, previousTags);
    }

    return result?.updateTransaction?.transaction;
  }
}
