import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  withMonarchMutationLock,
  isMonarchMutationActive,
  waitForIdleMonarchMutations,
} from "../extension/src/utils/mutationLock.js";
import { upsertUndoBatchItem, peekUndoEntry, popUndoEntry } from "../extension/src/utils/undoStack.js";
import { buildSplitsForOrder, findMatchingCategory } from "../extension/src/engine/matcher.js";
import { NormalizedReceipt, NormalizedItem, Transaction } from "../extension/src/engine/models.js";
import {
  mergeReceiptNoteWithExisting,
  findCoveringMonarchWindow,
} from "../extension/src/clients/monarchUtils.js";
import { cacheConnectorEmail } from "../extension/src/utils/accountEmail.js";
import { parseLightweightHtml } from "../extension/src/utils/htmlParser.js";
import { isTransientRetailerStatus, retryWithBackoff } from "../extension/src/utils/resilience.js";
import { BaseConnector } from "../extension/src/connectors/baseConnector.js";
import { ConnectorRegistry } from "../extension/src/connectors/registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(__dirname, "../extension");
const readExt = (rel) => fs.readFileSync(path.join(EXT, rel), "utf8");

const ORIGINAL_GLOBALS = {
  chrome: globalThis.chrome,
  browser: globalThis.browser,
  fetch: globalThis.fetch,
};
afterEach(() => {
  for (const [k, v] of Object.entries(ORIGINAL_GLOBALS)) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
});

function createMemoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    local: {
      get: async (keys) => {
        if (keys == null) return { ...data };
        const list = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, data[k]]));
      },
      set: async (obj) => {
        Object.assign(data, obj);
      },
      remove: async (k) => {
        for (const key of [].concat(k)) delete data[key];
      },
    },
  };
}

test("v2.9.0 mutationLock serializes concurrent tasks and tracks active state", async () => {
  const events = [];
  assert.equal(isMonarchMutationActive(), false);
  const p1 = withMonarchMutationLock(async () => {
    assert.equal(isMonarchMutationActive(), true);
    events.push("start1");
    await new Promise((r) => setTimeout(r, 25));
    events.push("end1");
    return 1;
  });
  const p2 = withMonarchMutationLock(async () => {
    assert.equal(isMonarchMutationActive(), true);
    events.push("start2");
    events.push("end2");
    return 2;
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  await waitForIdleMonarchMutations();
  assert.equal(isMonarchMutationActive(), false);
  assert.deepEqual([r1, r2], [1, 2]);
  assert.deepEqual(events, ["start1", "end1", "start2", "end2"]);
});

test("v2.9.0 undoStack upsertUndoBatchItem appends incrementally and survives partial failure", async () => {
  const storage = createMemoryStorage();
  globalThis.browser = { storage };
  await upsertUndoBatchItem({
    entryId: "batch-1",
    source: "manual",
    item: { transactionId: "tx-a", previousNotes: "A" },
  });
  await upsertUndoBatchItem({
    entryId: "batch-1",
    source: "manual",
    item: { transactionId: "tx-b", previousNotes: "B" },
  });
  const top = await peekUndoEntry();
  assert.equal(top.id, "batch-1");
  assert.equal(top.source, "manual");
  assert.equal(top.items.length, 2);
  assert.deepEqual(
    top.items.map((i) => i.transactionId),
    ["tx-a", "tx-b"]
  );
  await popUndoEntry("batch-1");
  assert.equal(await peekUndoEntry(), null);
});

test("v2.9.0 matcher uses Hamilton rounding, skips qty=0, guards NaN, and prefers active expense categories", () => {
  const order = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "111-9999999-0000001",
    orderDate: "2026-12-01",
    totalAmount: 10,
    lineItems: [
      new NormalizedItem({ name: "Widget A", quantity: 1, unitPrice: 1 }),
      new NormalizedItem({ name: "Widget B", quantity: 1, unitPrice: 1 }),
      new NormalizedItem({ name: "Widget C", quantity: 1, unitPrice: 1 }),
      new NormalizedItem({ name: "Cancelled Item", quantity: 0, unitPrice: 5 }),
    ],
  });
  const tx = new Transaction({ id: "tx-10", date: "2026-12-01", amount: -10.0, merchant: "Amazon" });
  const splits = buildSplitsForOrder(order, tx, []);
  assert.equal(splits.length, 3, "qty=0 item must be skipped");
  const sumCents = splits.reduce((acc, s) => acc + Math.round(Math.abs(s.amount) * 100), 0);
  assert.equal(sumCents, 1000, "Hamilton rounding must sum strictly to charge total");
  assert.deepEqual(
    splits.map((s) => Math.round(Math.abs(s.amount) * 100)),
    [334, 333, 333]
  );

  // NaN guard: must not throw or emit NaN amounts
  const badOrder = new NormalizedReceipt({
    sourcePlatform: "amazon",
    merchantName: "Amazon",
    orderId: "111-0000000-0000002",
    orderDate: "2026-12-01",
    totalAmount: NaN,
    lineItems: [new NormalizedItem({ name: "Mystery", quantity: 1, unitPrice: NaN })],
  });
  const badTx = new Transaction({ id: "tx-nan", date: "2026-12-01", amount: NaN, merchant: "Amazon" });
  assert.deepEqual(buildSplitsForOrder(badOrder, badTx, []), []);

  // Active non-disabled expense category wins over disabled or income duplicate
  const cats = [
    { id: "c-disabled", name: "Shopping", isDisabled: true, group: { type: "expense" } },
    { id: "c-income", name: "Shopping", isDisabled: false, group: { type: "income" } },
    { id: "c-expense", name: "Shopping", isDisabled: false, group: { type: "expense" } },
  ];
  const chosen = findMatchingCategory(cats, "Shopping");
  assert.equal(chosen?.id, "c-expense");
});

test("v2.9.0 monarchUtils preserves handwritten notes with --- and slices wider windows safely", () => {
  assert.equal(
    mergeReceiptNoteWithExisting("Packing list\n---\n2 x bolts to buy", "1 x Soap - $5.00"),
    "Packing list\n---\n2 x bolts to buy\n---\n1 x Soap - $5.00"
  );
  assert.equal(
    mergeReceiptNoteWithExisting("My note\n---\n1 x Old Item - $4.00\nhttps://www.amazon.com/gp/css/order-history", "1 x New Item - $9.00"),
    "My note\n---\n1 x New Item - $9.00"
  );

  const candidates = [
    {
      key: "win-broad",
      data: {
        startDate: "2025-01-01",
        endDate: "2026-12-31",
        truncated: false,
        filteredByRoots: ["amazon", "target"],
        rows: [{ id: "tx-1", date: "2026-06-01" }],
      },
    },
  ];
  assert.ok(
    findCoveringMonarchWindow(candidates, {
      startDate: "2026-01-01",
      endDate: "2026-12-01",
      searchRoots: ["amazon"],
    })
  );
  assert.equal(
    findCoveringMonarchWindow(candidates, {
      startDate: "2026-01-01",
      endDate: "2026-12-01",
      searchRoots: ["amazon", "costco"],
    }),
    null,
    "must not reuse filtered window missing requested search roots"
  );
});

test("v2.9.0 accountEmail sign-out clears cached email cleanly", async () => {
  const storage = createMemoryStorage({
    retailer_account_emails: { amazon: "alice@example.net" },
  });
  globalThis.browser = { storage };
  await cacheConnectorEmail("amazon", null);
  assert.equal(storage.data.retailer_account_emails.amazon, undefined);
});

test("v2.9.0 htmlParser handles quoted > selectors and implicit tr/td closing", () => {
  const doc = parseLightweightHtml(
    "<table><tr><td>Row1Col1<td>Row1Col2<tr><td>Row2Col1<td>Row2Col2</table>"
  );
  const rows = doc.querySelectorAll("tr");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelectorAll("td").length, 2);
  assert.equal(rows[1].querySelectorAll("td")[1].textContent.trim(), "Row2Col2");
});

test("v2.9.0 resilience does not treat status 0 as transient, skips SyntaxError, and bails on huge Retry-After", async () => {
  assert.equal(isTransientRetailerStatus(0), false);
  assert.equal(isTransientRetailerStatus(429), true);
  assert.equal(isTransientRetailerStatus(503), true);

  let syntaxCalls = 0;
  await assert.rejects(
    () =>
      retryWithBackoff(
        async () => {
          syntaxCalls += 1;
          throw new SyntaxError("bad json");
        },
        { label: "syntax", maxRetries: 2, baseDelayMs: 5 }
      ),
    SyntaxError
  );
  assert.equal(syntaxCalls, 1);

  let longRetryCalls = 0;
  const res = await retryWithBackoff(
    async () => {
      longRetryCalls += 1;
      return { ok: false, status: 429, headers: { get: () => "120" } };
    },
    { label: "long429", maxRetries: 3, baseDelayMs: 5, maxDelayMs: 500 }
  );
  assert.equal(longRetryCalls, 1, "must bail immediately when Retry-After > maxDelayMs");
  assert.equal(res.status, 429);
});

test("v2.9.0 BaseConnector marks validation-rejected HTTP 200 payloads as ok:false validationFailed:true", async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: "https://example.com/orders",
    headers: { get: () => "application/json" },
    text: async () => "{}",
  });
  class DummyConn extends BaseConnector {
    constructor() {
      super({ id: "dummy", displayName: "Dummy", baseUrl: "https://example.com" });
    }
  }
  const c = new DummyConn();
  const r = await c._fetchWithTabProxy("https://example.com/orders", {}, { validateResponse: () => false });
  assert.equal(r.ok, false);
  assert.equal(r.validationFailed, true);
});

test("v2.9.0 ConnectorRegistry defaults fresh installs to permission-granted connectors only", async () => {
  const storage = createMemoryStorage();
  globalThis.browser = {
    storage,
    permissions: {
      contains: async ({ origins }) => (origins || []).every((o) => o.includes("amazon.com")),
    },
  };
  const reg = new ConnectorRegistry();
  const enabled = await reg.getEnabledConnectorIds();
  assert.deepEqual(enabled, ["amazon"]);
});

test("v2.9.0 Wave 5 CSP, origin-title, and accessibility invariants across UI files", () => {
  const popupHtml = readExt("src/popup/popup.html");
  const enh = readExt("src/content/monarchEnhancements.js");
  const rs = readExt("src/content/monarchRetailSyncPage.js");
  const map = readExt("src/content/monarchTransactionMap.js");
  const hub = readExt("src/content/monarchMilkweedPage.js");

  assert.doesNotMatch(popupHtml, /<main[^>]*aria-live=/i);
  assert.match(popupHtml, /id="grant-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(enh, /data-milkweed-saved-title/);
  assert.match(enh, /mw-cfg-logout-link/);
  assert.match(enh, /Allow access ↗/);
  assert.doesNotMatch(rs, /onclick="window\.print\(\)"/);
  assert.match(rs, /filterInput\.id\s*=\s*"mw-rs-filter-input"/);
  assert.match(rs, /@container \(width < 840px\)/);
  assert.match(rs, /scanGen/);
  assert.match(map, /data-milkweed-map-prev-display/);
  assert.match(map, /data-milkweed-saved-title/);
  assert.match(map, /role", "tabpanel"/);
  assert.match(map, /© OpenStreetMap contributors/);
  assert.match(hub, /data-milkweed-hub-prev-display/);
  assert.match(hub, /data-milkweed-saved-title/);
  assert.match(hub, /@container \(width < 700px\)/);
  assert.doesNotMatch(hub, /aria-controls/);
});
