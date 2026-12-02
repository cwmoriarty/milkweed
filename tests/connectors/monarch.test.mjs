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
