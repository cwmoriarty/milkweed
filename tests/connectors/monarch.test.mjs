import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TargetConnector } from "../../extension/src/connectors/targetConnector.js";
import { ShopAppConnector } from "../../extension/src/connectors/shopAppConnector.js";
import { WalmartConnector } from "../../extension/src/connectors/walmartConnector.js";
import { CostcoConnector } from "../../extension/src/connectors/costcoConnector.js";
import { AmazonConnector } from "../../extension/src/connectors/amazonConnector.js";
import { ConnectorRegistry } from "../../extension/src/connectors/registry.js";
import { NormalizedReceipt, NormalizedItem, Transaction } from "../../extension/src/engine/models.js";
import {
  matchDirect,
  matchSplitShipments,
  matchDeliveryTips,
  matchRefunds,
  findClosestCandidates,
  buildSplitsForOrder,
  findMatchingCategory,
} from "../../extension/src/engine/matcher.js";
import { mapItemToCategory } from "../../extension/src/engine/categoryMapper.js";
import { MonarchClient } from "../../extension/src/clients/monarchClient.js";
import { computeMinimalSearchRoots, mergeReceiptNoteWithExisting } from "../../extension/src/clients/monarchUtils.js";
import { AmazonClient } from "../../extension/src/clients/amazonClient.js";
import { parseLightweightHtml } from "../../extension/src/utils/htmlParser.js";
import { computeQuickActionStores } from "../../extension/src/utils/quickActions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, "../fixtures");

// Restore globals that tests stub (chrome/browser/fetch) so tests cannot leak into each other.
const ORIGINAL_GLOBALS = { chrome: globalThis.chrome, browser: globalThis.browser, fetch: globalThis.fetch };
afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_GLOBALS)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

test("MonarchClient: resolves category names to UUIDs and executes SetTransactionTags on update and restore", async () => {
  const client = new MonarchClient("mock-token-12345678901234567890");
  const executedCalls = [];

  client._gql = async (query, variables) => {
    executedCalls.push({ query, variables });
    if (query.includes("GetCategories")) {
      return {
        categories: [
          { id: "uuid-groceries-111", name: "Groceries" },
          { id: "uuid-shopping-222", name: "Shopping" },
        ],
      };
    }
    if (query.includes("GetHouseholdTransactionTags")) {
      return {
        householdTransactionTags: [
          { id: "tag-uuid-sync", name: "Retail Sync" },
          { id: "tag-uuid-direct", name: "Direct Match" },
          { id: "tag-uuid-user", name: "Tax Deductible" },
        ],
      };
    }
    if (query.includes("UpdateTransaction(")) {
      return { updateTransaction: { transaction: { id: variables.input.id } } };
    }
    if (query.includes("SetTransactionTags(")) {
      return { setTransactionTags: { transaction: { id: variables.input.transactionId } } };
    }
    return {};
  };

  // Passing human-readable categoryName "Groceries" into categoryId parameter
  await client.updateTransaction({
    transactionId: "tx-999",
    categoryId: "Groceries",
    notes: "1 x Organic Coffee - $18.00",
    syncTag: "Direct Match",
    existingTags: ["Tax Deductible"],
  });

  const updateCall = executedCalls.find(c => c.query.includes("UpdateTransaction("));
  assert.ok(updateCall);
  assert.equal(updateCall.variables.input.category, "uuid-groceries-111");
  assert.equal("categoryId" in updateCall.variables.input, false);
  assert.ok(updateCall.query.includes("fieldErrors"));

  const setTagsCall = executedCalls.find(c => c.query.includes("SetTransactionTags("));
  assert.ok(setTagsCall);
  assert.equal(setTagsCall.variables.input.transactionId, "tx-999");
  assert.deepEqual(
    setTagsCall.variables.input.tagIds.sort(),
    ["tag-uuid-direct", "tag-uuid-sync", "tag-uuid-user"].sort()
  );

  // Now test restoreTransaction restores previous tags
  executedCalls.length = 0;
  await client.restoreTransaction({
    transactionId: "tx-999",
    categoryId: "uuid-shopping-222",
    notes: "Original note",
    previousTags: ["Tax Deductible"],
    wasSplit: false,
  });

  const restoreTagsCall = executedCalls.find(c => c.query.includes("SetTransactionTags("));
  assert.ok(restoreTagsCall);
  assert.deepEqual(restoreTagsCall.variables.input.tagIds, ["tag-uuid-user"]);
});

test("MonarchClient: paginates untagged transactions via results(limit, offset), skips pending, and throws on PayloadError", async () => {
  const client = new MonarchClient("mock-token-12345678901234567890");
  let pageRequests = 0;

  client._gql = async (query, variables) => {
    if (query.includes("GetRetailTransactions")) {
      // Regression check: limit & offset MUST be on results(...), NEVER on allTransactions(...)
      assert.match(query, /allTransactions\(\s*filters:\s*\$filters\s*\)/);
      assert.match(query, /results\(\s*offset:\s*\$offset,\s*limit:\s*\$limit,\s*orderBy:\s*\$orderBy\s*\)/);
      assert.ok(variables.filters?.startDate);
      assert.ok(variables.filters?.endDate);
      pageRequests++;
      if (variables.offset === 0) {
        return {
          allTransactions: {
            totalCount: 2,
            results: [
              { id: "tx-p1", date: "2026-11-10", amount: -10.0, pending: true, merchant: { name: "Amazon" }, tags: [] },
            ],
          },
        };
      }
      return {
        allTransactions: {
          totalCount: 2,
          results: [
            { id: "tx-p2", date: "2026-11-09", amount: -15.0, pending: false, merchant: { name: "Amazon" }, tags: [] },
          ],
        },
      };
    }
    if (query.includes("UpdateTransaction(")) {
      return {
        updateTransaction: {
          transaction: null,
          errors: {
            message: null,
            fieldErrors: [{ field: "category", messages: ["Invalid category"] }],
          },
        },
      };
    }
    return {};
  };

  const txs = await client.fetchUntaggedRetailTransactions({
    daysBack: 30,
    merchantPatterns: ["amazon"],
  });
  assert.equal(pageRequests, 2);
  assert.equal(txs.length, 1);
  assert.equal(txs[0].id, "tx-p2");

  await assert.rejects(
    () => client.updateTransaction({ transactionId: "tx-p2", notes: "test" }),
    /updateTransaction failed: category: Invalid category/
  );
});

test("MonarchClient.autoDetectToken: detects token from active app.monarchmoney.com tab via READ_MONARCH_TOKEN", async () => {
  const savedStorage = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: savedStorage[key] }),
        set: async obj => Object.assign(savedStorage, obj),
      },
    },
    tabs: {
      query: async () => [{ id: 42 }],
      sendMessage: async (tabId, msg) => {
        assert.equal(tabId, 42);
        assert.equal(msg.type, "READ_MONARCH_TOKEN");
        return { token: "live_localstorage_monarch_token_abcdef123456" };
      },
    },
  };

  const client = new MonarchClient();
  const detected = await client.autoDetectToken();
  assert.equal(detected, "live_localstorage_monarch_token_abcdef123456");
  assert.equal(savedStorage.monarch_token, "live_localstorage_monarch_token_abcdef123456");
});

test("MonarchClient: retries transient 503s, falls back across query variants and live __type introspection on 400, and pinpoints failing GraphQL lines", async () => {
  const savedStorage = {};
  const proxyCalls = [];
  let transientCount = 0;

  globalThis.chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: savedStorage[key] }),
        set: async obj => Object.assign(savedStorage, obj),
        remove: async key => { delete savedStorage[key]; },
      },
    },
    cookies: {
      getAll: async () => [{ name: "csrftoken", value: "csrf1234567890123456789012345678", domain: ".monarch.com" }],
    },
    tabs: {
      query: async () => [{ id: 68 }],
      sendMessage: async (_tabId, msg) => {
        if (msg.type === "READ_MONARCH_TOKEN") return { token: null };
        if (msg.type === "MONARCH_GQL_PROXY") {
          proxyCalls.push(msg);
          assert.ok(msg.operationName, "Every GraphQL proxy call must include operationName");

          // Simulate one transient 503 on first call to verify transport retry
          if (transientCount === 0) {
            transientCount++;
            return { ok: false, status: 503, statusText: "Service Unavailable", text: "upstream overload", origin: "https://app.monarch.com", hadCsrf: true };
          }

          // Simulate primary & minimal variants failing with 400, then __type introspection succeeding and custom schema query succeeding!
          if (msg.operationName === "IntrospectMonarchSchema") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              origin: "https://app.monarch.com",
              hadCsrf: true,
              text: JSON.stringify({
                data: {
                  queryType: {
                    fields: [
                      {
                        name: "allTransactions",
                        args: [{ name: "filters", type: { name: "TransactionFilterInput", kind: "INPUT_OBJECT", ofType: null } }],
                      },
                    ],
                  },
                  allTxConn: {
                    fields: [
                      { name: "totalCount", args: [] },
                      {
                        name: "results",
                        args: [
                          { name: "limit", type: { name: "Int", kind: "SCALAR", ofType: null } },
                          { name: "offset", type: { name: "Int", kind: "SCALAR", ofType: null } },
                        ],
                      },
                    ],
                  },
                  txType: {
                    fields: [
                      { name: "id" },
                      { name: "amount" },
                      { name: "date" },
                      { name: "pending" },
                      { name: "isSplitTransaction" },
                      { name: "notes" },
                      { name: "plaidName" },
                      { name: "merchant" },
                      { name: "category" },
                      { name: "account" },
                      { name: "tags" },
                    ],
                  },
                  filterInput: {
                    inputFields: [{ name: "startDate" }, { name: "endDate" }],
                  },
                },
              }),
            };
          }

          if (msg.operationName === "GetTransactionsDynamic") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              origin: "https://app.monarch.com",
              hadCsrf: true,
              text: JSON.stringify({
                data: {
                  allTransactions: {
                    totalCount: 1,
                    results: [
                      {
                        id: "tx-dyn-1",
                        amount: -42.5,
                        date: "2026-11-28",
                        pending: false,
                        isSplitTransaction: false,
                        notes: "",
                        plaidName: "AMZN Mktp US",
                        merchant: { name: "Amazon" },
                        category: { id: "cat-1", name: "Shopping" },
                        account: { displayName: "Visa" },
                        tags: [],
                      },
                    ],
                  },
                },
              }),
            };
          }

          // Otherwise simulate 400 with GraphQL locations
          return {
            ok: false,
            status: 400,
            statusText: "Bad Request",
            origin: "https://app.monarch.com",
            hadCsrf: true,
            text: JSON.stringify({
              errors: [{ message: "Something went wrong while processing: None", locations: [{ line: 3, column: 5 }] }],
            }),
          };
        }
        return null;
      },
    },
  };

  const client = new MonarchClient();
  const txs = await client.fetchUntaggedRetailTransactions({ daysBack: 30, merchantPatterns: ["amazon"] });
  assert.equal(txs.length, 1);
  assert.equal(txs[0].id, "tx-dyn-1");
  assert.ok(proxyCalls.some(c => c.operationName === "IntrospectMonarchSchema"));
  assert.ok(proxyCalls.some(c => c.operationName === "GetTransactionsDynamic"));
});

test("MonarchClient & monarchRecovery: auto-injects monarchTokenSync.js, formats concise auth/429 banners, and reconnects in one click", async () => {
  const {
    classifyMonarchError,
    formatMonarchRecoveryBanner,
    reconnectMonarchSession,
  } = await import("../../extension/src/utils/monarchRecovery.js");

  // 1. Error classification & short user-facing words
  const authErr = new Error("Monarch sign-in needed.");
  authErr.status = 401;
  authErr.code = "MONARCH_AUTH_FAILED";
  assert.deepEqual(classifyMonarchError(authErr), { kind: "auth", retryAfterSeconds: 0 });
  assert.deepEqual(formatMonarchRecoveryBanner({ kind: "auth", context: "apply", completedCount: 0 }), {
    message: "Monarch sign-in needed.",
    actionLabel: "Reconnect & retry",
  });
  assert.deepEqual(formatMonarchRecoveryBanner({ kind: "auth", context: "apply", completedCount: 2 }), {
    message: "Applied 2. Monarch sign-in needed.",
    actionLabel: "Reconnect & retry",
  });
  assert.deepEqual(formatMonarchRecoveryBanner({ kind: "auth", context: "scan" }), {
    message: "Monarch sign-in needed.",
    actionLabel: "Reconnect & scan",
  });
  assert.deepEqual(formatMonarchRecoveryBanner({ kind: "auth", context: "idle" }), {
    message: "Monarch sign-in needed.",
    actionLabel: "Connect Monarch",
  });

  const rlErr = new Error("Monarch busy (429).");
  rlErr.status = 429;
  rlErr.code = "MONARCH_RATE_LIMIT";
  rlErr.retryAfterSeconds = 7;
  assert.deepEqual(classifyMonarchError(rlErr), { kind: "rate_limit", retryAfterSeconds: 7 });
  assert.deepEqual(formatMonarchRecoveryBanner({ kind: "rate_limit", context: "apply", completedCount: 1 }), {
    message: "Applied 1. Monarch busy (429). Wait ~15s before refreshing.",
    actionLabel: "Retry",
    waitSeconds: 15,
  });
  assert.deepEqual(
    formatMonarchRecoveryBanner({ kind: "rate_limit", context: "scan", consecutiveHits: 3 }),
    {
      message: "Monarch busy (429). Wait ~1m before refreshing.",
      actionLabel: "Retry",
      waitSeconds: 60,
    }
  );
  assert.deepEqual(
    formatMonarchRecoveryBanner({ kind: "rate_limit", context: "scan", consecutiveHits: 6 }),
    {
      message: "Monarch busy (429). Wait ~5m before refreshing.",
      actionLabel: "Retry",
      waitSeconds: 300,
    }
  );
  assert.deepEqual(classifyMonarchError(new Error("updateTransaction failed: invalid category")), {
    kind: null,
    retryAfterSeconds: 0,
  });

  // 2. MonarchClient dynamically injects monarchTokenSync.js when existing tab lost receiver on extension reload
  const injectedScripts = [];
  let scriptInjected = false;
  globalThis.chrome = {
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    cookies: { getAll: async () => [] },
    scripting: {
      executeScript: async ({ target, files }) => {
        injectedScripts.push({ tabId: target.tabId, files });
        scriptInjected = true;
      },
    },
    tabs: {
      query: async () => [{ id: 77, url: "https://app.monarch.com/dashboard" }],
      sendMessage: async (tabId, msg) => {
        assert.equal(tabId, 77);
        if (!scriptInjected) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        if (msg.type === "READ_MONARCH_TOKEN") return { token: null };
        if (msg.type === "MONARCH_GQL_PROXY") {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            text: JSON.stringify({ data: { categories: [{ id: "c1", name: "Shopping" }] } }),
          };
        }
        return null;
      },
    },
  };

  const client = new MonarchClient();
  const cats = await client.loadCategoriesList();
  assert.equal(cats.length, 1);
  assert.equal(injectedScripts.length, 1);
  assert.deepEqual(injectedScripts[0], { tabId: 77, files: ["src/content/monarchTokenSync.js"] });

  // 3. reconnectMonarchSession: 0 open tabs + signed-in session opens background tab silently & returns tempTabId
  const createdTabs = [];
  const updatedTabs = [];
  const mockApiSignedIn = {
    storage: { local: { remove: async () => {} } },
    scripting: { executeScript: async () => {} },
    tabs: {
      query: async () => [],
      create: async (opts) => {
        createdTabs.push(opts);
        return { id: 91, windowId: 3, url: opts.url, status: "complete" };
      },
      get: async (id) => ({ id, windowId: 3, url: "https://app.monarch.com/dashboard", status: "complete" }),
      update: async (id, opts) => updatedTabs.push({ id, opts }),
    },
  };
  const mockClientOk = {
    setToken: async () => {},
    autoDetectToken: async () => "fresh-token",
    loadCategoriesList: async () => [{ id: "c1", name: "Shopping" }],
  };
  const bgReconnect = await reconnectMonarchSession({ browserAPI: mockApiSignedIn, monarchClient: mockClientOk });
  assert.deepEqual(bgReconnect, { reconnected: true, focusedLoginTab: false, tempTabId: 91 });
  assert.equal(createdTabs[0].active, false, "Background reconnect must not steal focus when session is valid");
  assert.equal(updatedTabs.length, 0);

  // 4. reconnectMonarchSession: redirected to /login focuses the Monarch tab so user can sign in
  const focusedTabs = [];
  const mockApiLoggedOut = {
    storage: { local: { remove: async () => {} } },
    scripting: { executeScript: async () => {} },
    tabs: {
      query: async () => [],
      create: async (opts) => ({ id: 92, windowId: 4, url: opts.url }),
      get: async (id) => ({ id, windowId: 4, url: "https://app.monarch.com/login", status: "complete" }),
      update: async (id, opts) => focusedTabs.push({ id, opts }),
    },
    windows: { update: async () => {} },
  };
  const mockClientFail = {
    setToken: async () => {},
    autoDetectToken: async () => null,
    loadCategoriesList: async () => {
      throw authErr;
    },
  };
  const loginRes = await reconnectMonarchSession({ browserAPI: mockApiLoggedOut, monarchClient: mockClientFail });
  assert.equal(loginRes.reconnected, false);
  assert.equal(loginRes.focusedLoginTab, true);
  assert.deepEqual(focusedTabs, [{ id: 92, opts: { active: true } }]);

  // 5. popup.html keeps #status-message and #status-action-btn as sibling buttons inside #status-row (no nested buttons)
  const popupHtml = fs.readFileSync(path.resolve(__dirname, "../../extension/src/popup/popup.html"), "utf8");
  const recoverySrc = fs.readFileSync(path.resolve(__dirname, "../../extension/src/utils/monarchRecovery.js"), "utf8");
  assert.match(popupHtml, /<div id="status-row" class="status-row">[\s\S]*?<button id="status-message"[\s\S]*?<\/button>\s*<button id="status-action-btn"[^>]*><\/button>\s*<\/div>/);
  assert.doesNotMatch(recoverySrc, /\.innerHTML\b/);

  // 6. createStatusBannerController: one-click Reconnect & retry flips status pill and runs retryFn
  const { createStatusBannerController } = await import("../../extension/src/utils/monarchRecovery.js");
  const classes = new Set();
  const statusRowEl = {
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
  };
  const statusMessageEl = { textContent: "" };
  const statusActionBtn = { hidden: true, disabled: false, textContent: "", onclick: null };
  const monarchStatusEl = { title: "" };
  const pillStates = [];
  let retriedArgs = null;

  let fakeNow = Date.now();
  let totalSleptMs = 0;
  const ctrl = createStatusBannerController({
    browserAPI: mockApiSignedIn,
    monarchClient: mockClientOk,
    statusRowEl,
    statusMessageEl,
    statusActionBtn,
    monarchStatusEl,
    setStatusPill: (_el, label, dot) => pillStates.push({ label, dot }),
    onEnsureMetadata: async () => {},
    onRecheckSessions: async () => {},
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      totalSleptMs += ms;
      fakeNow += ms;
    },
  });

  const shown = ctrl.showRecovery({
    err: authErr,
    context: "apply",
    completedCount: 0,
    retryFn: async (opts) => {
      retriedArgs = opts;
    },
  });
  assert.equal(shown, true);
  assert.equal(statusMessageEl.textContent, "Monarch sign-in needed.");
  assert.equal(statusActionBtn.hidden, false);
  assert.equal(statusActionBtn.textContent, "Reconnect & retry");
  assert.equal(pillStates.at(-1).dot, "dot-alert");

  await statusActionBtn.onclick();
  assert.equal(pillStates.at(-1).dot, "dot-ready");
  assert.equal(statusActionBtn.hidden, true);
  assert.equal(classes.has("has-alert"), false);
  assert.deepEqual(retriedArgs, { paced: false });

  // 429 rate-limit one-click Retry waits cooldown and invokes retryFn({ paced: true })
  const fast429 = new Error("Monarch busy (429).");
  fast429.status = 429;
  fast429.retryAfterSeconds = 1;
  retriedArgs = null;
  ctrl.showRecovery({
    err: fast429,
    context: "apply",
    completedCount: 1,
    retryFn: async (opts) => {
      retriedArgs = opts;
    },
  });
  assert.equal(statusMessageEl.textContent, "Applied 1. Monarch busy (429). Wait ~15s before refreshing.");
  assert.equal(statusActionBtn.textContent, "Retry");
  await statusActionBtn.onclick();
  assert.deepEqual(retriedArgs, { paced: true });
});

test("MonarchClient & monarchRecovery: prefers sender tab, skips dead tab on mutations, and distinguishes CSRF origin 403 from sign-in", async () => {
  const { buildMonarchHttpError, sortTabsByPreference } = await import(
    "../../extension/src/utils/monarchRecovery.js"
  );

  // 1. CSRF Origin error never misreports as "Monarch sign-in needed."
  const csrfOriginErr = buildMonarchHttpError(
    403,
    "Forbidden",
    [],
    null,
    JSON.stringify({
      detail: "CSRF Failed: Origin checking failed - moz-extension://abc123 does not match any trusted origins.",
    })
  );
  assert.equal(csrfOriginErr.code, "MONARCH_CSRF_ORIGIN_BLOCKED");
  assert.equal(csrfOriginErr.status, 403);
  assert.match(csrfOriginErr.message, /CSRF origin check/i);
  assert.doesNotMatch(csrfOriginErr.message, /sign-in needed/i);

  const csrfTokenErr = buildMonarchHttpError(403, "Forbidden", [], null, '{"detail":"CSRF token missing."}');
  assert.equal(csrfTokenErr.code, "MONARCH_CSRF_FAILED");
  assert.doesNotMatch(csrfTokenErr.message, /sign-in needed/i);

  const authErr = buildMonarchHttpError(
    401,
    "Unauthorized",
    [],
    null,
    '{"detail":"Authentication credentials were not provided."}'
  );
  assert.equal(authErr.code, "MONARCH_AUTH_FAILED");
  assert.equal(authErr.message, "Monarch sign-in needed.");

  // 2. Tab ordering prefers senderTabId, then active non-discarded, then non-discarded, then discarded
  const ordered = sortTabsByPreference(
    [
      { id: 1, active: false, discarded: true },
      { id: 2, active: false, discarded: false },
      { id: 3, active: true, discarded: false },
      { id: 4, active: false, discarded: false },
    ],
    4
  );
  assert.deepEqual(
    ordered.map((t) => t.id),
    [4, 3, 2, 1]
  );

  // 3. Mutation skips a dead/unloaded tab and succeeds via preferredTabId with csrfToken forwarded
  const prevBrowser = globalThis.browser;
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  try {
    const proxyOrder = [];
    globalThis.browser = {
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
      cookies: { getAll: async () => [{ name: "csrftoken", value: "csrf_fallback_123" }] },
      tabs: {
        query: async () => [
          { id: 10, active: false, discarded: false },
          { id: 20, active: true, discarded: false },
        ],
        sendMessage: async (tabId, msg) => {
          if (msg.type === "READ_MONARCH_TOKEN") return { token: null };
          proxyOrder.push({ tabId, csrfToken: msg.csrfToken });
          if (tabId === 20) throw new Error("Could not establish connection. Receiving end does not exist.");
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            text: JSON.stringify({ data: { updateTransaction: { transaction: { id: "tx1" }, errors: [] } } }),
          };
        },
      },
    };
    globalThis.chrome = globalThis.browser;
    globalThis.fetch = async () => {
      throw new Error("Should not hit direct background fetch when a live Monarch tab responds");
    };

    const client = new MonarchClient(null, { preferredTabId: 20 });
    const data = await client._gql(
      "mutation UpdateTx($input: UpdateTransactionMutationInput!) { updateTransaction(input: $input) { transaction { id } } }",
      { input: { id: "tx1", notes: "test" } }
    );
    assert.equal(data.updateTransaction.transaction.id, "tx1");
    assert.deepEqual(proxyOrder, [
      { tabId: 20, csrfToken: "csrf_fallback_123" },
      { tabId: 10, csrfToken: "csrf_fallback_123" },
    ]);

    // 4. Direct background fetch 403 CSRF Origin error preserves real diagnostic message
    globalThis.browser.tabs.query = async () => [];
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          detail: "CSRF Failed: Origin checking failed - chrome-extension://xyz does not match any trusted origins.",
        }),
        { status: 403, statusText: "Forbidden", headers: { "Content-Type": "application/json" } }
      );
    const client2 = new MonarchClient(null);
    await assert.rejects(
      client2._gql("query GetCats { categories { id } }"),
      (err) => err.code === "MONARCH_CSRF_ORIGIN_BLOCKED" && !/sign-in needed/i.test(err.message)
    );
  } finally {
    globalThis.browser = prevBrowser;
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});
