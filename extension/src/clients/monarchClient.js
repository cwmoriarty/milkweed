/**
 * Monarch Money GraphQL Client for Browser Extension.
 */

import { Transaction } from "../engine/models.js";

const GRAPHQL_URL = "https://api.monarch.com/graphql";
const MAX_TRANSACTIONS_TO_SCAN = 2000;

const ALL_TRANSACTIONS_QUERY = `
  query GetRetailTransactions($startDate: Date, $endDate: Date, $limit: Int, $offset: Int) {
    allTransactions(
      filters: {
        startDate: $startDate
        endDate: $endDate
      }
      limit: $limit
      offset: $offset
    ) {
      totalCount
      results {
        id
        amount
        date
        pending
        hasSplitTransactions
        notes
        merchant {
          name
        }
        category {
          id
          name
        }
        account {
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
        tags {
          id
          name
        }
      }
      errors {
        field
        messages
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
          category {
            id
            name
          }
        }
      }
      errors {
        message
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

export class MonarchClient {
  constructor(token = null) {
    this.token = token;
    this.categoryCache = new Map();
    this.tagCache = new Map();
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

  async _gql(query, variables = {}) {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!this.token) {
      await this.autoDetectToken();
    }
    const csrfToken = await this.getCsrfToken();

    const doFetch = async (authHeader) => {
      const headers = { "Content-Type": "application/json" };
      if (authHeader) {
        headers["Authorization"] = authHeader;
      }
      if (csrfToken) {
        headers["X-CSRFToken"] = csrfToken;
      }
      return fetch(GRAPHQL_URL, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({ query, variables }),
      });
    };

    let schemeTried = this.token ? "Token" : "Cookie+CSRF";
    let resp = await doFetch(this.token ? `Token ${this.token}` : null);

    if (resp.status === 401 && this.token && this.token.startsWith("eyJ")) {
      schemeTried = "Bearer";
      resp = await doFetch(`Bearer ${this.token}`);
    }

    // If a stale/invalid token failed with 401, clear it and fall back to Cookie + X-CSRFToken session auth
    if ((resp.status === 401 || resp.status === 403) && this.token) {
      this.token = null;
      await browserAPI?.storage?.local?.remove?.("monarch_token").catch?.(() => {});
      schemeTried = "Cookie+CSRF-Fallback";
      resp = await doFetch(null);
    }

    if (resp.status === 401 || resp.status === 403) {
      let bodySnippet = "";
      try {
        bodySnippet = (await resp.clone().text()).slice(0, 160);
      } catch (_) {}
      await browserAPI?.storage?.local?.set({
        monarch_gql_diag: {
          at: new Date().toISOString(),
          url: GRAPHQL_URL,
          hadToken: Boolean(this.token),
          hasCsrf: Boolean(csrfToken),
          schemeTried,
          status: resp.status,
          bodySnippet,
        },
      }).catch?.(() => {});
      throw new Error(
        "Could not authenticate with Monarch. Refresh your open app.monarch.com tab (and in Safari, allow Milkweed on app.monarch.com under Safari → Settings → Extensions)."
      );
    }

    if (!resp.ok) {
      throw new Error(`Monarch API error: ${resp.status} ${resp.statusText}`);
    }

    const data = await resp.json();
    if (data.errors && data.errors.length > 0) {
      throw new Error(`GraphQL Error: ${data.errors[0].message}`);
    }
    return data.data;
  }

  _throwIfMutationErrors(payload, operationName) {
    const errs = payload?.errors;
    if (!Array.isArray(errs) || errs.length === 0) return;
    const formatted = errs
      .map(err => {
        if (err.message) return err.message;
        const msgs = Array.isArray(err.messages) ? err.messages.join(", ") : "";
        return err.field ? `${err.field}: ${msgs}` : msgs;
      })
      .filter(Boolean)
      .join("; ");
    throw new Error(`${operationName} failed: ${formatted || "Unknown GraphQL mutation error"}`);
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

  /**
   * Fetch untagged retail transactions for reconciliation across supported merchants.
   * Paginates across the full lookback window and excludes pending charges.
   * @param {Object} options
   * @param {number} [options.daysBack=60]
   * @param {string[]} [options.merchantPatterns=[]] - Substrings to filter against merchant/plaidName
   */
  async fetchUntaggedRetailTransactions({ daysBack = 60, merchantPatterns = [] } = {}) {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - daysBack);

    const startDate = start.toISOString().split("T")[0];
    const endDate = end.toISOString().split("T")[0];
    const pageSize = 200;

    const allResults = [];
    let offset = 0;

    while (offset < MAX_TRANSACTIONS_TO_SCAN) {
      const data = await this._gql(ALL_TRANSACTIONS_QUERY, {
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

      if (batch.length === 0 || offset >= totalCount) {
        break;
      }
    }

    const normalizedPatterns = merchantPatterns.map(p => p.toLowerCase()).filter(Boolean);

    const untagged = [];
    for (const t of allResults) {
      if (t.pending) continue;

      const tagNames = (t.tags || []).map(tag => tag.name);
      // Skip already synced transactions
      if (tagNames.includes("Retail Sync")) continue;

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
          hasSplitTransactions: Boolean(t.hasSplitTransactions),
        })
      );
    }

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
   * Update a transaction's category, notes, and tags while preserving user tags.
   */
  async updateTransaction({ transactionId, categoryId = null, categoryName = null, notes, syncTag = "Retail Sync", customTag = null, existingTags = [] }) {
    const finalCategoryId = await this.resolveCategoryId(categoryId || categoryName);

    const tagsToApply = [...existingTags, "Retail Sync", syncTag];
    if (customTag) tagsToApply.push(customTag);
    const finalTags = Array.from(new Set(tagsToApply.filter(Boolean)));

    const input = {
      id: transactionId,
      notes: notes,
    };
    if (finalCategoryId) {
      input.categoryId = finalCategoryId;
    }

    const result = await this._gql(UPDATE_TRANSACTION_MUTATION, { input });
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
      if (resolvedCatId) input.categoryId = resolvedCatId;
    }
    const result = await this._gql(UPDATE_TRANSACTION_MUTATION, { input });
    this._throwIfMutationErrors(result?.updateTransaction, "updateTransaction(restore)");

    if (Array.isArray(previousTags)) {
      await this.setTransactionTags(transactionId, previousTags);
    }

    return result?.updateTransaction?.transaction;
  }
}
